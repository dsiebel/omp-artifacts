package collab_test

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"omp-artifacts-extension/relay/internal/collab"
)

func TestOpaquePeerRoutingAndControlMessages(t *testing.T) {
	hub := collab.New(collab.Config{MaxGuests: 4})
	server := newHubServer(hub)
	defer server.Close()
	defer hub.CloseAll()
	wsBase := "ws" + server.URL[len("http"):]
	roomID := "relay_room_12345"
	host := dial(t, wsBase+"/r/"+roomID+"?role=host")
	defer host.CloseNow()
	guest := dial(t, wsBase+"/r/"+roomID+"?role=guest")
	defer guest.CloseNow()

	kind, control := read(t, host)
	if kind != websocket.MessageText {
		t.Fatalf("peer-joined frame kind = %v, want text", kind)
	}
	var joined struct {
		Type string `json:"t"`
		Peer uint32 `json:"peer"`
	}
	if err := json.Unmarshal(control, &joined); err != nil || joined.Type != "peer-joined" || joined.Peer != 1 {
		t.Fatalf("peer-joined message = %s, err=%v", control, err)
	}

	guest.Write(context.Background(), websocket.MessageBinary, envelope(0, []byte("guest encrypted bytes")))
	kind, frame := read(t, host)
	if kind != websocket.MessageBinary || binary.BigEndian.Uint32(frame[:4]) != 1 || string(frame[4:]) != "guest encrypted bytes" {
		t.Fatalf("guest frame was not peer-rewritten: kind=%v frame=%x", kind, frame)
	}

	host.Write(context.Background(), websocket.MessageBinary, envelope(0, []byte("broadcast ciphertext")))
	kind, frame = read(t, guest)
	if kind != websocket.MessageBinary || binary.BigEndian.Uint32(frame[:4]) != 0 || string(frame[4:]) != "broadcast ciphertext" {
		t.Fatalf("broadcast frame changed: kind=%v frame=%x", kind, frame)
	}

	host.Write(context.Background(), websocket.MessageBinary, envelope(1, []byte("target ciphertext")))
	kind, frame = read(t, guest)
	if kind != websocket.MessageBinary || string(frame[4:]) != "target ciphertext" {
		t.Fatalf("target frame was not forwarded: kind=%v frame=%x", kind, frame)
	}

	guest.Close(websocket.StatusNormalClosure, "leaving")
	kind, control = read(t, host)
	var left struct {
		Type string `json:"t"`
		Peer uint32 `json:"peer"`
	}
	if kind != websocket.MessageText || json.Unmarshal(control, &left) != nil || left.Type != "peer-left" || left.Peer != 1 {
		t.Fatalf("peer-left message = %s", control)
	}
}

func TestRoomAdmissionAndHostTeardownCodes(t *testing.T) {
	hub := collab.New(collab.Config{MaxGuests: 1})
	server := newHubServer(hub)
	defer server.Close()
	defer hub.CloseAll()
	wsBase := "ws" + server.URL[len("http"):]

	missing := dial(t, wsBase+"/r/missing_room_123?role=guest")
	assertCloseCode(t, missing, collab.RoomMissingCode)

	roomID := "room_close_12345"
	host := dial(t, wsBase+"/r/"+roomID+"?role=host")
	defer host.CloseNow()
	duplicate := dial(t, wsBase+"/r/"+roomID+"?role=host")
	assertCloseCode(t, duplicate, collab.HostConflictCode)

	guest := dial(t, wsBase+"/r/"+roomID+"?role=guest")
	defer guest.CloseNow()
	_, _ = read(t, host) // peer-joined
	full := dial(t, wsBase+"/r/"+roomID+"?role=guest")
	assertCloseCode(t, full, collab.RoomFullCode)

	host.CloseNow()
	kind, message := read(t, guest)
	if kind != websocket.MessageText || string(message) != `{"t":"room-closed"}` {
		t.Fatalf("host teardown message = kind %v %s", kind, message)
	}
	assertCloseCode(t, guest, collab.RoomClosedCode)
}

func TestRoomCountLimitRejectsNewHosts(t *testing.T) {
	hub := collab.New(collab.Config{MaxRooms: 1})
	server := newHubServer(hub)
	defer server.Close()
	defer hub.CloseAll()
	wsBase := "ws" + server.URL[len("http"):]
	host := dial(t, wsBase+"/r/room_capacity_one?role=host")
	defer host.CloseNow()
	full := dial(t, wsBase+"/r/room_capacity_two?role=host")
	assertCloseCode(t, full, collab.RoomCapacityCode)
}

func TestInvalidRoomPathRejectedBeforeUpgrade(t *testing.T) {
	hub := collab.New(collab.Config{})
	server := newHubServer(hub)
	defer server.Close()
	defer hub.CloseAll()
	response, err := http.Get(server.URL + "/r/short?role=host")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != 404 {
		t.Fatalf("invalid room path status = %d, want 404", response.StatusCode)
	}
}

func dial(t *testing.T, address string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, response, err := websocket.Dial(ctx, address, nil)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		t.Fatalf("websocket dial %s: %v", address, err)
	}
	return conn
}

func read(t *testing.T, conn *websocket.Conn) (websocket.MessageType, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	kind, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("websocket read: %v", err)
	}
	return kind, data
}

func assertCloseCode(t *testing.T, conn *websocket.Conn, want websocket.StatusCode) {
	t.Helper()
	defer conn.CloseNow()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, err := conn.Read(ctx)
	if got := websocket.CloseStatus(err); got != want {
		t.Fatalf("close status = %d (%v), want %d", got, err, want)
	}
}

func envelope(peer uint32, payload []byte) []byte {
	frame := make([]byte, 4+len(payload))
	binary.BigEndian.PutUint32(frame[:4], peer)
	copy(frame[4:], payload)
	return frame
}

func newHubServer(hub *collab.Hub) *httptest.Server {
	mux := http.NewServeMux()
	mux.Handle("GET /r/{roomID}", hub)
	return httptest.NewServer(mux)
}

func TestStatsReportLiveRoomsAndPeers(t *testing.T) {
	hub := collab.New(collab.Config{MaxRooms: 8, MaxGuests: 2})
	server := newHubServer(hub)
	defer server.Close()
	defer hub.CloseAll()

	if stats := hub.Stats(); stats.Rooms != 0 || stats.Peers != 0 || stats.MaxRooms != 8 || stats.MaxGuests != 2 {
		t.Fatalf("empty hub stats = %+v", stats)
	}
	wsBase := "ws" + server.URL[len("http"):]
	host := dial(t, wsBase+"/r/stats_room_12345?role=host")
	defer host.CloseNow()
	if stats := hub.Stats(); stats.Rooms != 1 || stats.Peers != 1 {
		t.Fatalf("host-only stats = %+v", stats)
	}
	guest := dial(t, wsBase+"/r/stats_room_12345?role=guest")
	defer guest.CloseNow()
	// peer-joined is queued after the guest is attached, so it orders Stats.
	read(t, host)
	if stats := hub.Stats(); stats.Rooms != 1 || stats.Peers != 2 {
		t.Fatalf("host and guest stats = %+v", stats)
	}
}
