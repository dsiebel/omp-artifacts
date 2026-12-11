package collab

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	HostConflictCode = websocket.StatusCode(4009)
	RoomMissingCode  = websocket.StatusCode(4004)
	RoomClosedCode   = websocket.StatusCode(4001)
	RoomFullCode     = websocket.StatusCode(4029)
	RoomCapacityCode = websocket.StatusCode(1013)
	SlowPeerCode     = websocket.StatusCode(1013)

	envelopeSize       = 4
	defaultReadLimit   = 16 << 20
	defaultQueueBytes  = 16 << 20
	defaultQueueFrames = 64
	heartbeatInterval  = 30 * time.Second
	heartbeatTimeout   = 10 * time.Second
)

var roomIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{10,64}$`)

type Config struct {
	MaxRooms       int
	MaxGuests      int
	MaxFrameBytes  int64
	MaxQueueBytes  int64
	WriteTimeout   time.Duration
	OriginPatterns []string
}

type Hub struct {
	mu     sync.RWMutex
	rooms  map[string]*room
	config Config
}

type room struct {
	id       string
	host     *peer
	guests   map[uint32]*peer
	nextPeer uint32
}

type role uint8

const (
	hostRole role = iota + 1
	guestRole
)

type outbound struct {
	kind      websocket.MessageType
	data      []byte
	closeCode websocket.StatusCode
	closeText string
}

type peer struct {
	conn   *websocket.Conn
	hub    *Hub
	roomID string
	role   role
	peerID uint32

	out  chan outbound
	done chan struct{}
	once sync.Once

	mu          sync.Mutex
	queuedBytes int64
	closing     bool
}

// Stats is a snapshot of live room occupancy and configured limits.
type Stats struct {
	Rooms     int `json:"rooms"`
	Peers     int `json:"peers"`
	MaxRooms  int `json:"maxRooms"`
	MaxGuests int `json:"maxGuests"`
}

func New(config Config) *Hub {
	if config.MaxRooms <= 0 {
		config.MaxRooms = 1024
	}
	if config.MaxGuests <= 0 {
		config.MaxGuests = 256
	}
	if config.MaxFrameBytes <= 0 {
		config.MaxFrameBytes = defaultReadLimit
	}
	if config.MaxQueueBytes <= 0 {
		config.MaxQueueBytes = defaultQueueBytes
	}
	if config.WriteTimeout <= 0 {
		config.WriteTimeout = 10 * time.Second
	}
	return &Hub{rooms: make(map[string]*room), config: config}
}

// ServeHTTP implements the protocol used by the TUI and the browser guest:
// GET /r/<roomId>?role=host|guest. Payloads remain encrypted; the relay only
// reads/writes the four-byte big-endian peer routing prefix.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomID")
	if !roomIDPattern.MatchString(roomID) {
		http.NotFound(w, r)
		return
	}
	var peerRole role
	switch r.URL.Query().Get("role") {
	case "host":
		peerRole = hostRole
	case "guest":
		peerRole = guestRole
	default:
		http.Error(w, "role must be host or guest", http.StatusBadRequest)
		return
	}

	p := &peer{
		hub: h, roomID: roomID, role: peerRole,
		out: make(chan outbound, defaultQueueFrames), done: make(chan struct{}),
	}
	accept := func() (*websocket.Conn, error) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			OriginPatterns:  h.config.OriginPatterns,
			CompressionMode: websocket.CompressionDisabled,
		})
		if err == nil {
			conn.SetReadLimit(h.config.MaxFrameBytes)
		}
		return conn, err
	}

	// Reserve a host room before writing the upgrade response. A guest that
	// dials as soon as the host's dial returns would otherwise race room
	// registration and be told the room is missing.
	reserved := false
	if peerRole == hostRole {
		if code, reason := h.reserveHost(p); code != 0 {
			conn, err := accept()
			if err != nil {
				return
			}
			p.conn = conn
			go p.writeLoop()
			p.finish(nil, code, reason)
			<-p.done
			return
		}
		reserved = true
	}

	conn, err := accept()
	if err != nil {
		if reserved {
			h.detach(p)
		}
		return
	}
	p.conn = conn
	go p.writeLoop()
	go p.pingLoop()

	if peerRole == guestRole {
		code, reason := h.attachGuest(p)
		if code != 0 {
			p.finish(nil, code, reason)
			<-p.done
			return
		}
	}

	p.readLoop()
	h.detach(p)
	p.abort()
}

// reserveHost registers the room before the WebSocket upgrade completes so a
// guest dialing immediately after the host sees the room.
func (h *Hub) reserveHost(p *peer) (websocket.StatusCode, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, exists := h.rooms[p.roomID]; exists {
		return HostConflictCode, "a host is already connected for this room"
	}
	if len(h.rooms) >= h.config.MaxRooms {
		return RoomCapacityCode, "relay room capacity reached"
	}
	h.rooms[p.roomID] = &room{id: p.roomID, host: p, guests: make(map[uint32]*peer), nextPeer: 1}
	return 0, ""
}

func (h *Hub) attachGuest(p *peer) (websocket.StatusCode, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[p.roomID]
	if r == nil || r.host == nil {
		return RoomMissingCode, "no such room"
	}
	if len(r.guests) >= h.config.MaxGuests || r.nextPeer == 0 {
		return RoomFullCode, "room is full"
	}
	id := r.nextPeer
	r.nextPeer++
	p.peerID = id
	p.roomID = r.id
	r.guests[id] = p
	if !r.host.sendControl(map[string]any{"t": "peer-joined", "peer": id}) {
		delete(r.guests, id)
		return SlowPeerCode, "host relay backlog exceeded"
	}
	return 0, ""
}

func (h *Hub) detach(p *peer) {
	var closeGuests []*peer
	var notifyHost *peer
	var leftID uint32
	h.mu.Lock()
	r := h.rooms[p.roomID]
	if r != nil {
		switch p.role {
		case hostRole:
			if r.host == p {
				delete(h.rooms, p.roomID)
				for _, guest := range r.guests {
					closeGuests = append(closeGuests, guest)
				}
				r.guests = make(map[uint32]*peer)
			}
		case guestRole:
			if r.guests[p.peerID] == p {
				delete(r.guests, p.peerID)
				notifyHost = r.host
				leftID = p.peerID
			}
		}
	}
	h.mu.Unlock()

	for _, guest := range closeGuests {
		guest.finish([]byte(`{"t":"room-closed"}`), RoomClosedCode, "room closed")
	}
	if notifyHost != nil {
		notifyHost.sendControl(map[string]any{"t": "peer-left", "peer": leftID})
	}
}

func (h *Hub) route(p *peer, message []byte) {
	if len(message) < envelopeSize {
		return
	}
	if p.role == guestRole {
		h.routeGuest(p, message)
		return
	}
	h.routeHost(p, message)
}

func (h *Hub) routeHost(p *peer, message []byte) {
	peerID := binary.BigEndian.Uint32(message[:envelopeSize])
	h.mu.RLock()
	defer h.mu.RUnlock()
	r := h.rooms[p.roomID]
	if r == nil || r.host != p {
		return
	}
	if peerID != 0 {
		if target := r.guests[peerID]; target != nil {
			target.sendBinary(message)
		}
		return
	}
	for _, guest := range r.guests {
		guest.sendBinary(message)
	}
}

func (h *Hub) routeGuest(p *peer, message []byte) {
	frame := append([]byte(nil), message...)
	binary.BigEndian.PutUint32(frame[:envelopeSize], p.peerID)
	h.mu.RLock()
	r := h.rooms[p.roomID]
	var host *peer
	if r != nil && r.guests[p.peerID] == p {
		host = r.host
	}
	h.mu.RUnlock()
	if host != nil {
		host.sendBinary(frame)
	}
}

// Stats returns live room and peer counts plus the configured limits.
func (h *Hub) Stats() Stats {
	h.mu.RLock()
	defer h.mu.RUnlock()
	peers := 0
	for _, r := range h.rooms {
		peers += len(r.guests)
		if r.host != nil {
			peers++
		}
	}
	return Stats{
		Rooms:     len(h.rooms),
		Peers:     peers,
		MaxRooms:  h.config.MaxRooms,
		MaxGuests: h.config.MaxGuests,
	}
}

// CloseAll ends every active room and waits briefly for queued goodbye frames.
func (h *Hub) CloseAll() {
	h.mu.Lock()
	rooms := h.rooms
	h.rooms = make(map[string]*room)
	h.mu.Unlock()
	var peers []*peer
	for _, r := range rooms {
		for _, guest := range r.guests {
			peers = append(peers, guest)
			guest.finish([]byte(`{"t":"room-closed"}`), RoomClosedCode, "room closed")
		}
		if r.host != nil {
			peers = append(peers, r.host)
			r.host.finish(nil, websocket.StatusGoingAway, "relay shutting down")
		}
	}
	if len(peers) == 0 {
		return
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for index, peer := range peers {
		select {
		case <-peer.done:
		case <-timer.C:
			for _, pending := range peers[index:] {
				pending.abort()
			}
			return
		}
	}
}

func (p *peer) readLoop() {
	for {
		kind, data, err := p.conn.Read(context.Background())
		if err != nil {
			return
		}
		if kind != websocket.MessageBinary {
			// Client text is not part of the application protocol; control messages
			// travel from relay to host, not guest to relay.
			continue
		}
		p.hub.route(p, data)
	}
}

func (p *peer) pingLoop() {
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-p.done:
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), heartbeatTimeout)
			err := p.conn.Ping(ctx)
			cancel()
			if err != nil {
				p.abort()
				return
			}
		}
	}
}

func (p *peer) writeLoop() {
	for {
		select {
		case <-p.done:
			return
		case message := <-p.out:
			var err error
			if message.closeCode == 0 || message.data != nil {
				ctx, cancel := context.WithTimeout(context.Background(), p.hub.config.WriteTimeout)
				err = p.conn.Write(ctx, message.kind, message.data)
				cancel()
			}
			p.accountWritten(len(message.data))
			if err != nil {
				p.abort()
				return
			}
			if message.closeCode != 0 {
				_ = p.conn.Close(message.closeCode, message.closeText)
				p.abort()
				return
			}
		}
	}
}

func (p *peer) sendBinary(data []byte) bool {
	return p.enqueue(websocket.MessageBinary, data)
}

func (p *peer) sendControl(value any) bool {
	data, err := json.Marshal(value)
	if err != nil {
		return false
	}
	return p.enqueue(websocket.MessageText, data)
}

func (p *peer) enqueue(kind websocket.MessageType, data []byte) bool {
	copyData := append([]byte(nil), data...)
	p.mu.Lock()
	if p.closing || p.queuedBytes+int64(len(copyData)) > p.hub.config.MaxQueueBytes {
		p.mu.Unlock()
		p.abort()
		return false
	}
	p.queuedBytes += int64(len(copyData))
	select {
	case p.out <- outbound{kind: kind, data: copyData}:
		p.mu.Unlock()
		return true
	default:
		p.queuedBytes -= int64(len(copyData))
		p.mu.Unlock()
		p.abort()
		return false
	}
}

func (p *peer) accountWritten(n int) {
	p.mu.Lock()
	p.queuedBytes -= int64(n)
	if p.queuedBytes < 0 {
		p.queuedBytes = 0
	}
	p.mu.Unlock()
}

func (p *peer) finish(finalText []byte, code websocket.StatusCode, reason string) {
	p.mu.Lock()
	if p.closing {
		p.mu.Unlock()
		return
	}
	p.closing = true
	message := outbound{kind: websocket.MessageBinary, closeCode: code, closeText: reason}
	if finalText != nil {
		message.kind = websocket.MessageText
		message.data = append([]byte(nil), finalText...)
	}
	p.queuedBytes += int64(len(message.data))
	select {
	case p.out <- message:
		p.mu.Unlock()
	default:
		p.queuedBytes -= int64(len(message.data))
		p.mu.Unlock()
		p.abort()
	}
}

func (p *peer) abort() {
	p.once.Do(func() {
		close(p.done)
		if p.conn != nil {
			_ = p.conn.CloseNow()
		}
	})
}
