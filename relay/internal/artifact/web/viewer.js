/*
 * Shared artifact viewer application. Both the relay (embedded and served at
 * /a/viewer.js) and the local extension serve this file, so publishing locally
 * previews exactly what a shared relay artifact looks like.
 *
 * Encrypted mode (relay): /raw serves ciphertext; the AES-GCM key is in the URL
 * fragment and decryption happens here. Plaintext mode (local preview) is
 * selected by <meta name="artifact-mode" content="plaintext">.
 */
(() => {
  "use strict";
  const plaintext = document.querySelector('meta[name="artifact-mode"]')?.content === "plaintext";
  const status = document.getElementById("status");
  const content = document.getElementById("content");
  const source = document.getElementById("source");
  const base64url = value => {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Artifact key is not valid base64url.");
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const bin = atob(b64);
    return Uint8Array.from(bin, ch => ch.charCodeAt(0));
  };
  const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  const mime = { svg: "image/svg+xml", png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    md: "text/markdown;charset=utf-8", html: "text/html;charset=utf-8", csv: "text/csv;charset=utf-8",
    txt: "text/plain;charset=utf-8", json: "application/json;charset=utf-8" };
  const ext = { md: "md", html: "html", svg: "svg", csv: "csv", txt: "txt", json: "json", png: "png", jpeg: "jpg", gif: "gif", webp: "webp" };
  const fmtDate = iso => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = n => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  };
  const humanBytes = n => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
  function inline(parent, text) {
    const pattern = /(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\*[^*]+\*|_([^_\s][^_]*?)_(?![\w_])|\[[^\]]+\]\((?:https?:\/\/|\/|\.\/)[^)]+\))/g;
    let from = 0, match;
    while ((match = pattern.exec(text))) {
      if (match.index > from) parent.appendChild(document.createTextNode(text.slice(from, match.index)));
      const token = match[0];
      let node;
      if (token.startsWith("**")) { node = el("strong", token.slice(2, -2)); }
      else if (token.startsWith("~~")) { node = el("del", token.slice(2, -2)); }
      else if (token.startsWith("`")) { node = el("code", token.slice(1, -1)); }
      else if (token.startsWith("*")) { node = el("em", token.slice(1, -1)); }
      else if (token.startsWith("_")) { node = el("em", token.slice(1, -1)); }
      else {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
        node = el("a", link[1]); node.href = link[2]; node.rel = "noopener noreferrer";
      }
      parent.appendChild(node); from = pattern.lastIndex;
    }
    if (from < text.length) parent.appendChild(document.createTextNode(text.slice(from)));
  }
  function renderMarkdown(container, text) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const fence = /^```(\w*)\s*$/.exec(line);
      if (fence) {
        const pre = el("pre"), code = el("code"); if (fence[1]) code.className = "lang-" + fence[1];
        i++;
        const parts = [];
        while (i < lines.length && !/^```\s*$/.test(lines[i])) parts.push(lines[i++]);
        i++; code.textContent = parts.join("\n"); pre.appendChild(code); container.appendChild(pre); continue;
      }
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) { container.appendChild(el("hr")); i++; continue; }
      const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) { const node = el("h" + heading[1].length); inline(node, heading[2]); container.appendChild(node); i++; continue; }
      if (/^\s*[-*+]\s+/.test(line)) {
        const list = el("ul");
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { const li = el("li"); inline(li, lines[i++].replace(/^\s*[-*+]\s+/, "")); list.appendChild(li); }
        container.appendChild(list); continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const list = el("ol");
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { const li = el("li"); inline(li, lines[i++].replace(/^\s*\d+[.)]\s+/, "")); list.appendChild(li); }
        container.appendChild(list); continue;
      }
      if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const cells = row => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(x => x.trim());
        const table = el("table"), thead = el("thead"), tr = el("tr");
        for (const cell of cells(line)) { const th = el("th"); inline(th, cell); tr.appendChild(th); }
        thead.appendChild(tr); table.appendChild(thead); i += 2;
        const tbody = el("tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) { const rowEl = el("tr"); for (const cell of cells(lines[i++])) { const td = el("td"); inline(td, cell); rowEl.appendChild(td); } tbody.appendChild(rowEl); }
        table.appendChild(tbody); container.appendChild(table); continue;
      }
      if (/^\s*>\s?/.test(line)) { const quote = el("blockquote"), p = el("p"); inline(p, line.replace(/^\s*>\s?/, "")); quote.appendChild(p); container.appendChild(quote); i++; continue; }
      const paragraph = [];
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*[-*+]\s|\s*\d+[.)]\s|>\s?)/.test(lines[i])) paragraph.push(lines[i++]);
      const p = el("p"); inline(p, paragraph.join(" ")); container.appendChild(p);
    }
  }
  function renderCsv(container, text) {
    const rows = text.replace(/\r\n/g, "\n").split("\n").filter(Boolean).slice(0, 2000).map(line => line.split(","));
    if (!rows.length) { container.appendChild(el("p", "empty csv")); return; }
    const table = el("table"), thead = el("thead"), tr = el("tr");
    for (const cell of rows[0]) tr.appendChild(el("th", cell));
    thead.appendChild(tr); table.appendChild(thead);
    const tbody = el("tbody");
    for (const row of rows.slice(1)) { const tr = el("tr"); for (const cell of row.slice(0, 200)) tr.appendChild(el("td", cell)); tbody.appendChild(tr); }
    table.appendChild(tbody); container.appendChild(table);
  }
  function show(node, cls) { content.replaceChildren(node); content.className = "content " + cls; }
  function showSource(text) {
    const pre = el("pre", text); pre.className = "source"; show(pre, "is-source");
  }
  function renderHtml(text, title) {
    // srcdoc keeps the decrypted document inside a sandboxed frame. A blob: URL
    // would inherit the relay origin, so it is never used as a top-level document.
    const frame = el("iframe"); frame.setAttribute("sandbox", "allow-scripts"); frame.title = title; frame.srcdoc = text; show(frame, "is-frame");
  }
  function renderImage(bytes, kind, title) {
    const image = el("img"); image.alt = title; image.src = URL.createObjectURL(new Blob([bytes], { type: mime[kind] })); show(image, "is-media");
  }
  function showDoc(block) {
    const doc = el("div"); doc.className = "doc"; doc.appendChild(block); show(doc, "is-doc");
  }
  function render(kind, title, text, bytes) {
    switch (kind) {
      case "md": { const doc = el("article"); doc.className = "doc"; renderMarkdown(doc, text); show(doc, "is-doc"); break; }
      case "csv": { const wrap = el("div"); wrap.className = "table-wrap"; renderCsv(wrap, text); show(wrap, "is-doc"); break; }
      case "json": {
        let body = text;
        try { body = JSON.stringify(JSON.parse(text), null, 2); } catch {}
        const pre = el("pre"), code = el("code", body); pre.appendChild(code); showDoc(pre); break;
      }
      case "html": renderHtml(text, title); break;
      case "svg": case "png": case "jpeg": case "gif": case "webp": renderImage(bytes, kind, title); break;
      default: showDoc(el("pre", text)); break;
    }
  }
  function renderInfo(entry, id, versions) {
    const info = document.getElementById("info");
    const row = (name, value) => { info.appendChild(el("dt", name)); const dd = el("dd"); dd.appendChild(typeof value === "string" ? document.createTextNode(value) : value); info.appendChild(dd); };
    const code = el("code", id);
    row("id", code);
    row("size", humanBytes(entry.bytes));
    row("created", fmtDate(entry.createdAt));
    if (entry.note) row("note", entry.note);
    row("versions", versions.length + (versions.length === 1 ? " version" : " versions"));
    if (plaintext) row("storage", "Plaintext files on this machine. This is the shared viewer previewing a local artifact; shared relay artifacts are encrypted end to end.");
    else row("encryption", "Encrypted before upload. The relay stores ciphertext only; the key stays in this URL fragment.");
  }
  function setupMenu() {
    const menu = document.getElementById("menu");
    const wide = window.matchMedia("(min-width: 641px)");
    const sync = () => { menu.open = wide.matches; };
    sync();
    wide.addEventListener("change", sync);
    document.addEventListener("click", event => {
      for (const pop of document.querySelectorAll(".tb-pop[open]")) {
        if (!pop.contains(event.target)) pop.open = false;
      }
      if (!wide.matches && menu.open && !menu.contains(event.target)) menu.open = false;
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      for (const pop of document.querySelectorAll(".tb-pop[open]")) pop.open = false;
      if (menu.open && !wide.matches) menu.open = false;
    });
  }
  function setupCopy() {
    const copy = document.getElementById("copy");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(location.href);
      } catch {
        const field = el("textarea"); field.value = location.href; field.style.position = "fixed"; field.style.opacity = "0";
        document.body.appendChild(field); field.select();
        try { document.execCommand("copy"); } finally { field.remove(); }
      }
      copy.textContent = "copied";
      setTimeout(() => { copy.textContent = "copy link"; }, 1500);
    });
  }
  async function load() {
    const route = /^\/a\/([A-Za-z0-9_-]{1,64})(?:\/v\/(\d+))?\/?$/.exec(location.pathname);
    if (!route) throw new Error("Expected an /a/<id> artifact URL.");
    const id = route[1], requested = route[2] ? Number(route[2]) : null;
    let encryptionKey;
    if (!plaintext) {
      const keyBytes = base64url(location.hash.slice(1));
      if (keyBytes.byteLength !== 32 && keyBytes.byteLength !== 48) throw new Error("Artifact key must decode to 32 (view) or 48 (full) bytes.");
      encryptionKey = keyBytes.subarray(0, 32);
    }
    const metaResponse = await fetch("/a/" + id + "/meta", { cache: "no-store" });
    if (!metaResponse.ok) throw new Error("Artifact metadata fetch failed: HTTP " + metaResponse.status);
    const manifest = await metaResponse.json();
    const versions = manifest.versions || [];
    if (!versions.length) throw new Error("Artifact has no versions.");
    const version = requested || versions[versions.length - 1].version;
    const entry = versions.find(v => v.version === version);
    if (!entry) throw new Error("Artifact version does not exist.");
    const title = entry.title || manifest.title || "artifact";
    const kind = entry.kind || manifest.kind || "txt";

    document.title = title + " — omp artifact";
    document.getElementById("title").textContent = title;
    document.getElementById("title").title = title;
    const kindBadge = document.getElementById("kind"); kindBadge.textContent = kind; kindBadge.hidden = false;
    document.getElementById("version-label").textContent = "v" + entry.version;

    const menu = document.getElementById("versions");
    const latest = versions[versions.length - 1].version;
    const item = (label, href, current) => { const a = el("a", label); a.href = href; a.className = "tb-item" + (current ? " current" : ""); menu.appendChild(a); };
    item("latest", "/a/" + id + location.hash, entry.version === latest);
    for (const v of versions) item("v" + v.version, "/a/" + id + "/v/" + v.version + location.hash, v.version === entry.version);

    const rawPath = "/a/" + id + (requested ? "/v/" + version : "") + "/raw";
    const response = await fetch(rawPath, { cache: "no-store" });
    if (!response.ok) throw new Error("Artifact fetch failed: HTTP " + response.status);
    const sealed = new Uint8Array(await response.arrayBuffer());
    let bytes;
    if (plaintext) {
      bytes = sealed;
    } else {
      if (sealed.byteLength <= 12) throw new Error("Encrypted artifact is truncated.");
      const key = await crypto.subtle.importKey("raw", encryptionKey, "AES-GCM", false, ["decrypt"]);
      try { bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12))); }
      catch { throw new Error("Decryption failed: wrong or corrupted artifact key."); }
    }
    const text = new TextDecoder().decode(bytes);

    render(kind, title, text, bytes);
    renderInfo(entry, id, versions);

    const raw = document.getElementById("raw");
    const filename = title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || id;
    raw.href = plaintext ? rawPath : URL.createObjectURL(new Blob([bytes], { type: mime[kind] || "application/octet-stream" }));
    raw.download = filename + "." + (ext[kind] || "bin");
    raw.textContent = "download";
    raw.hidden = false;

    if (!["png", "jpeg", "gif", "webp"].includes(kind)) {
      let rendered = true;
      source.hidden = false;
      source.addEventListener("click", () => {
        rendered = !rendered;
        if (rendered) render(kind, title, text, bytes); else showSource(text);
        source.textContent = rendered ? "source" : "rendered";
      });
    }
  }
  setupMenu();
  setupCopy();
  load().catch(error => { status.classList.add("error"); status.textContent = error instanceof Error ? error.message : String(error); });
})();
