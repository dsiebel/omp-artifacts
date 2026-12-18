/*
 * Artifact viewer application, served by the relay at /a/viewer.js. /raw serves
 * ciphertext; the AES-GCM key is in the URL fragment and decryption happens here.
 * ZIP bundles are parsed and unpacked in this browser, rendered inside the
 * sandboxed iframe with relative asset references rewritten to data: URLs and
 * multi-page navigation routed through validated postMessage requests.
 * The extension no longer serves a viewer: run the relay locally to preview.
 */
(() => {
  "use strict";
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
    txt: "text/plain;charset=utf-8", json: "application/json;charset=utf-8", zip: "application/zip" };
  const ext = { md: "md", html: "html", svg: "svg", csv: "csv", txt: "txt", json: "json", png: "png", jpeg: "jpg", gif: "gif", webp: "webp", zip: "zip" };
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

  const ZIP_MAX_ENTRIES = 2000;
  const ZIP_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
  const ZIP_RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "plaintext"]);
  const ZIP_URL_ATTRS = {
    a: ["href"], area: ["href"], link: ["href"], script: ["src"], img: ["src", "srcset"],
    source: ["src", "srcset"], video: ["src", "poster"], audio: ["src"], track: ["src"],
    iframe: ["src"], embed: ["src"], object: ["data"], input: ["src"],
    image: ["href", "xlink:href"], use: ["href", "xlink:href"]
  };
  const ZIP_MIME = {
    html: "text/html;charset=utf-8", htm: "text/html;charset=utf-8", css: "text/css;charset=utf-8",
    js: "text/javascript;charset=utf-8", mjs: "text/javascript;charset=utf-8", json: "application/json;charset=utf-8",
    txt: "text/plain;charset=utf-8", md: "text/markdown;charset=utf-8", xml: "application/xml;charset=utf-8",
    svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", avif: "image/avif", ico: "image/x-icon", bmp: "image/bmp",
    woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", eot: "application/vnd.ms-fontobject",
    mp4: "video/mp4", webm: "video/webm", ogv: "video/ogg", mp3: "audio/mpeg", ogg: "audio/ogg",
    wav: "audio/wav", m4a: "audio/mp4", pdf: "application/pdf", wasm: "application/wasm", zip: "application/zip"
  };
  function mimeForZipPath(path) {
    const slash = path.lastIndexOf("/");
    const base = slash >= 0 ? path.slice(slash + 1) : path;
    const dot = base.lastIndexOf(".");
    if (dot < 0) return "application/octet-stream";
    return ZIP_MIME[base.slice(dot + 1).toLowerCase()] || "application/octet-stream";
  }
  function isHtmlZipPath(path) { return /\.html?$/i.test(path); }
  function validateZipPath(rawName) {
    if (!rawName) throw new Error("ZIP archive contains an entry with an empty name.");
    if (rawName.includes("\0") || rawName.includes("\\")) throw new Error('ZIP entry "' + rawName + '" has an invalid path.');
    const isDir = rawName.endsWith("/");
    const body = isDir ? rawName.slice(0, -1) : rawName;
    if (!body) throw new Error('ZIP entry "' + rawName + '" has an invalid path.');
    if (body.startsWith("/") || /^[A-Za-z]:/.test(body)) throw new Error('ZIP entry "' + rawName + '" has an absolute path.');
    const segments = body.split("/");
    if (segments.some(segment => segment === "..")) throw new Error('ZIP entry "' + rawName + '" contains a parent-directory traversal segment.');
    if (segments.some(segment => segment === "" || segment === ".")) throw new Error('ZIP entry "' + rawName + '" has an invalid path.');
    return { path: body, isDir };
  }
  function parseZip(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) {
      throw new Error("ZIP archive is malformed: end of central directory not found.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = bytes.byteLength;
    const minOffset = Math.max(0, len - 22 - 0xffff);
    let eocd = -1;
    for (let i = len - 22; i >= minOffset; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        const commentLength = view.getUint16(i + 20, true);
        if (i + 22 + commentLength === len) { eocd = i; break; }
      }
    }
    if (eocd < 0) throw new Error("ZIP archive is malformed: end of central directory not found.");
    const diskNumber = view.getUint16(eocd + 4, true);
    const cdDisk = view.getUint16(eocd + 6, true);
    const entriesOnDisk = view.getUint16(eocd + 8, true);
    const totalEntries = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (entriesOnDisk === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error("ZIP64 archives are not supported.");
    }
    if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new Error("ZIP archive is malformed: multi-disk archives are not supported.");
    }
    if (totalEntries > ZIP_MAX_ENTRIES) {
      throw new Error("ZIP archive has too many entries (" + totalEntries + "); the limit is " + ZIP_MAX_ENTRIES + ".");
    }
    if (cdOffset + cdSize > len) throw new Error("ZIP archive is malformed: central directory is out of bounds.");
    const decoder = new TextDecoder("utf-8");
    const entries = new Map();
    const cdEnd = cdOffset + cdSize;
    let pos = cdOffset;
    let totalUncompressed = 0;
    for (let index = 0; index < totalEntries; index++) {
      if (pos + 46 > cdEnd) throw new Error("ZIP archive is malformed: central directory entry is truncated.");
      if (view.getUint32(pos, true) !== 0x02014b50) throw new Error("ZIP archive is malformed: invalid central directory entry.");
      const flags = view.getUint16(pos + 8, true);
      const method = view.getUint16(pos + 10, true);
      const compressedSize = view.getUint32(pos + 20, true);
      const uncompressedSize = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const diskStart = view.getUint16(pos + 34, true);
      const localOffset = view.getUint32(pos + 42, true);
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new Error("ZIP64 archives are not supported.");
      }
      if (flags & 0x1) throw new Error("ZIP archive contains an encrypted entry, which is not supported.");
      if (diskStart !== 0) throw new Error("ZIP archive is malformed: multi-disk archives are not supported.");
      const next = pos + 46 + nameLen + extraLen + commentLen;
      if (next > cdEnd) throw new Error("ZIP archive is malformed: central directory entry is truncated.");
      const rawName = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      pos = next;
      const nameInfo = validateZipPath(rawName);
      if (nameInfo.isDir) continue;
      if (method !== 0 && method !== 8) {
        throw new Error('ZIP entry "' + nameInfo.path + '" uses unsupported compression method ' + method + "; only STORE and DEFLATE are supported.");
      }
      if (method === 0 && compressedSize !== uncompressedSize) {
        throw new Error('ZIP entry "' + nameInfo.path + '" is malformed: stored size mismatch.');
      }
      if (entries.has(nameInfo.path)) throw new Error('ZIP archive contains duplicate entry "' + nameInfo.path + '".');
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > ZIP_MAX_TOTAL_BYTES) {
        throw new Error("ZIP archive expands beyond the " + ZIP_MAX_TOTAL_BYTES / (1024 * 1024) + " MB limit.");
      }
      if (localOffset + 30 > len) throw new Error('ZIP archive is malformed: local header for "' + nameInfo.path + '" is out of bounds.');
      if (view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error('ZIP archive is malformed: invalid local header for "' + nameInfo.path + '".');
      }
      const localFlags = view.getUint16(localOffset + 6, true);
      const localMethod = view.getUint16(localOffset + 8, true);
      if (localMethod !== method) throw new Error('ZIP archive is malformed: compression method mismatch for "' + nameInfo.path + '".');
      if (localFlags & 0x1) throw new Error("ZIP archive contains an encrypted entry, which is not supported.");
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compressedSize > len) {
        throw new Error('ZIP archive is malformed: data for "' + nameInfo.path + '" is truncated.');
      }
      entries.set(nameInfo.path, { path: nameInfo.path, method, compressedSize, uncompressedSize, dataStart });
    }
    const cache = new Map();
    return {
      bytes,
      files: entries,
      async read(path) {
        const entry = entries.get(path);
        if (!entry) throw new Error('ZIP archive has no entry "' + path + '".');
        if (cache.has(path)) return cache.get(path);
        const compressed = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
        let output;
        if (entry.method === 0) {
          output = compressed.slice();
        } else {
          if (typeof DecompressionStream !== "function") {
            throw new Error("This browser cannot decompress DEFLATE ZIP entries.");
          }
          const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
          const chunks = [];
          let total = 0;
          while (true) {
            let step;
            try { step = await reader.read(); }
            catch { throw new Error('ZIP entry "' + entry.path + '" could not be decompressed.'); }
            if (step.done) break;
            const chunk = step.value;
            total += chunk.byteLength;
            if (total > entry.uncompressedSize || total > ZIP_MAX_TOTAL_BYTES) {
              try { await reader.cancel(); } catch {}
              throw new Error('ZIP entry "' + entry.path + '" expands beyond its declared size or the 32 MB limit.');
            }
            chunks.push(chunk);
          }
          if (total !== entry.uncompressedSize) {
            throw new Error('ZIP archive is malformed: size mismatch for "' + entry.path + '".');
          }
          output = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
        }
        cache.set(path, output);
        return output;
      }
    };
  }
  function splitReference(ref) {
    const hashIndex = ref.indexOf("#");
    const beforeHash = hashIndex >= 0 ? ref.slice(0, hashIndex) : ref;
    const hashRaw = hashIndex >= 0 ? ref.slice(hashIndex + 1) : "";
    const queryIndex = beforeHash.indexOf("?");
    const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    // data: asset URLs embed the payload directly, so drop query strings and
    // only preserve a fragment (e.g. SVG sprite identifiers).
    return { pathPart, hashRaw, suffix: hashIndex >= 0 ? "#" + hashRaw : "" };
  }
  function resolveZipPath(fromFile, target) {
    const slash = fromFile.lastIndexOf("/");
    const base = slash >= 0 ? fromFile.slice(0, slash) : "";
    const combined = target.startsWith("/") ? target.slice(1) : (base ? base + "/" + target : target);
    const parts = [];
    for (const segment of combined.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (!parts.length) return null;
        parts.pop();
        continue;
      }
      parts.push(segment);
    }
    return parts.join("/");
  }
  function parseArchiveReference(rawRef, fromFile, archive) {
    const trimmed = rawRef.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return { kind: "passthrough" };
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return { kind: "passthrough" };
    const parts = splitReference(trimmed);
    if (!parts.pathPart) return { kind: "passthrough" };
    let decodedPath = parts.pathPart;
    try { decodedPath = decodeURIComponent(parts.pathPart); } catch {}
    const path = resolveZipPath(fromFile, decodedPath);
    if (!path || !archive.files.has(path)) return { kind: "missing" };
    let hash = parts.hashRaw;
    if (hash) { try { hash = decodeURIComponent(hash); } catch {} }
    return { kind: "found", path, hash, suffix: parts.suffix };
  }
  function decodeAttr(value) {
    return value
      .replace(/&quot;/gi, '"').replace(/&#0*34;/g, '"').replace(/&#x0*22;/gi, '"')
      .replace(/&#0*39;/g, "'").replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
  }
  function escapeAttr(value) {
    return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function findTagEnd(html, from) {
    let quote = "";
    for (let i = from; i < html.length; i++) {
      const ch = html[i];
      if (quote) { if (ch === quote) quote = ""; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === ">") return i;
    }
    return -1;
  }
  function findClosingTag(lower, from, tag) {
    const needle = "</" + tag;
    let search = from;
    while (true) {
      const idx = lower.indexOf(needle, search);
      if (idx < 0) return { start: lower.length, end: lower.length };
      const after = lower[idx + needle.length];
      if (after === ">" || after === " " || after === "\t" || after === "\n" || after === "\r") {
        const end = lower.indexOf(">", idx + needle.length);
        if (end < 0) return { start: lower.length, end: lower.length };
        return { start: idx, end: end + 1 };
      }
      search = idx + needle.length;
    }
  }
  async function rewriteSrcset(value, pagePath, site) {
    if (/^\s*data:/i.test(value)) return value;
    const out = [];
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const space = trimmed.search(/\s/);
      const ref = space < 0 ? trimmed : trimmed.slice(0, space);
      const descriptor = space < 0 ? "" : trimmed.slice(space);
      const parsed = parseArchiveReference(ref, pagePath, site.archive);
      if (parsed.kind !== "found") { out.push(trimmed); continue; }
      const url = await site.assetUrl(parsed.path);
      out.push((url ? url + parsed.suffix : ref) + descriptor);
    }
    return out.join(", ");
  }
  async function rewriteStartTag(rawTag, site, pagePath) {
    const nameMatch = /^([A-Za-z][^\s/>]*)/.exec(rawTag);
    if (!nameMatch) return rawTag;
    const tagName = nameMatch[1];
    const lowerTag = tagName.toLowerCase();
    let pos = tagName.length;
    let selfClosing = false;
    const attrs = [];
    while (pos < rawTag.length) {
      while (pos < rawTag.length && /\s/.test(rawTag[pos])) pos++;
      if (pos >= rawTag.length) break;
      if (rawTag[pos] === "/") { selfClosing = true; pos++; continue; }
      const nameStart = pos;
      while (pos < rawTag.length && !/[\s=/>]/.test(rawTag[pos])) pos++;
      if (pos === nameStart) { pos++; continue; }
      const name = rawTag.slice(nameStart, pos);
      let cursor = pos;
      while (cursor < rawTag.length && /\s/.test(rawTag[cursor])) cursor++;
      if (rawTag[cursor] !== "=") {
        attrs.push({ name, lower: name.toLowerCase(), hasValue: false, quote: "", rawValue: "" });
        pos = cursor;
        continue;
      }
      cursor++;
      while (cursor < rawTag.length && /\s/.test(rawTag[cursor])) cursor++;
      let quote = "";
      let rawValue;
      if (rawTag[cursor] === '"' || rawTag[cursor] === "'") {
        quote = rawTag[cursor];
        cursor++;
        const valueStart = cursor;
        while (cursor < rawTag.length && rawTag[cursor] !== quote) cursor++;
        rawValue = rawTag.slice(valueStart, cursor);
        if (rawTag[cursor] === quote) cursor++;
      } else {
        const valueStart = cursor;
        while (cursor < rawTag.length && !/[\s>]/.test(rawTag[cursor])) cursor++;
        rawValue = rawTag.slice(valueStart, cursor);
      }
      attrs.push({ name, lower: name.toLowerCase(), hasValue: true, quote, rawValue });
      pos = cursor;
    }
    const parts = [];
    const extras = [];
    for (const attr of attrs) {
      if (!attr.hasValue) { parts.push(attr.name); continue; }
      let newValue = null;
      if (attr.lower === "style") {
        const css = decodeAttr(attr.rawValue);
        const rewritten = await site.rewriteCss(css, pagePath);
        if (rewritten !== css) newValue = rewritten;
      } else if (ZIP_URL_ATTRS[lowerTag] && ZIP_URL_ATTRS[lowerTag].includes(attr.lower)) {
        if ((lowerTag === "a" || lowerTag === "area") && attr.lower === "href") {
          const parsed = parseArchiveReference(decodeAttr(attr.rawValue), pagePath, site.archive);
          if (parsed.kind === "found") {
            if (isHtmlZipPath(parsed.path)) {
              const target = encodeURIComponent(parsed.path) + (parsed.hash ? "#" + encodeURIComponent(parsed.hash) : "");
              extras.push('data-omp-zip-nav="' + escapeAttr(target) + '"');
            } else {
              const url = await site.assetUrl(parsed.path);
              if (url) newValue = url + parsed.suffix;
            }
          }
        } else if (attr.lower === "srcset") {
          const decoded = decodeAttr(attr.rawValue);
          const rewritten = await rewriteSrcset(decoded, pagePath, site);
          if (rewritten !== decoded) newValue = rewritten;
        } else {
          const parsed = parseArchiveReference(decodeAttr(attr.rawValue), pagePath, site.archive);
          if (parsed.kind === "found") {
            const url = await site.assetUrl(parsed.path);
            if (url) newValue = url + parsed.suffix;
          }
        }
      }
      if (newValue !== null) parts.push(attr.name + '="' + escapeAttr(newValue) + '"');
      else if (attr.quote) parts.push(attr.name + "=" + attr.quote + attr.rawValue + attr.quote);
      else parts.push(attr.name + "=" + attr.rawValue);
    }
    if (extras.length) parts.push(...extras);
    return tagName + (parts.length ? " " + parts.join(" ") : "") + (selfClosing ? " /" : "");
  }
  async function rewriteHtmlPage(html, pagePath, site) {
    const lower = html.toLowerCase();
    let out = "";
    let i = 0;
    while (i < html.length) {
      const lt = html.indexOf("<", i);
      if (lt < 0) { out += html.slice(i); break; }
      out += html.slice(i, lt);
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        if (end < 0) { out += html.slice(lt); break; }
        out += html.slice(lt, end + 3);
        i = end + 3;
        continue;
      }
      if (html.startsWith("<![CDATA[", lt)) {
        const end = html.indexOf("]]>", lt + 9);
        if (end < 0) { out += html.slice(lt); break; }
        out += html.slice(lt, end + 3);
        i = end + 3;
        continue;
      }
      const next = html[lt + 1];
      if (next === "!" || next === "?") {
        const end = html.indexOf(">", lt + 2);
        if (end < 0) { out += html.slice(lt); break; }
        out += html.slice(lt, end + 1);
        i = end + 1;
        continue;
      }
      if (next === "/") {
        const end = html.indexOf(">", lt + 2);
        if (end < 0) { out += html.slice(lt); break; }
        out += html.slice(lt, end + 1);
        i = end + 1;
        continue;
      }
      if (!next || !/[A-Za-z]/.test(next)) {
        out += "<";
        i = lt + 1;
        continue;
      }
      const end = findTagEnd(html, lt + 1);
      if (end < 0) { out += html.slice(lt); break; }
      const rawTag = html.slice(lt + 1, end);
      out += "<" + await rewriteStartTag(rawTag, site, pagePath) + ">";
      i = end + 1;
      const tagMatch = /^([A-Za-z][^\s/>]*)/.exec(rawTag);
      const tagName = tagMatch ? tagMatch[1].toLowerCase() : "";
      if (tagName === "style") {
        const close = findClosingTag(lower, i, "style");
        out += await site.rewriteCss(html.slice(i, close.start), pagePath);
        if (close.start < html.length) { out += html.slice(close.start, close.end); i = close.end; }
        else i = html.length;
      } else if (ZIP_RAW_TEXT_TAGS.has(tagName)) {
        const close = findClosingTag(lower, i, tagName);
        out += html.slice(i, close.start);
        if (close.start < html.length) { out += html.slice(close.start, close.end); i = close.end; }
        else i = html.length;
      }
    }
    return out;
  }
  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  function createZipSite(archive) {
    const assetUrls = new Map();
    const pending = new Set();
    async function assetUrl(path) {
      if (pending.has(path)) return null;
      if (assetUrls.has(path)) return assetUrls.get(path);
      pending.add(path);
      const promise = (async () => {
        const bytes = await archive.read(path);
        let payload = bytes;
        if (/\.css$/i.test(path)) {
          const css = new TextDecoder().decode(bytes);
          payload = new TextEncoder().encode(await rewriteCss(css, path));
        }
        // data: URLs work inside the opaque-origin sandboxed iframe, unlike
        // parent-origin blob: URLs which the sandbox origin cannot fetch.
        return "data:" + mimeForZipPath(path) + ";base64," + bytesToBase64(payload);
      })();
      assetUrls.set(path, promise);
      try { return await promise; }
      catch (error) { assetUrls.delete(path); throw error; }
      finally { pending.delete(path); }
    }
    async function rewriteCss(text, basePath) {
      const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
      let out = "";
      let last = 0;
      let match;
      while ((match = pattern.exec(text))) {
        out += text.slice(last, match.index);
        const isBareImport = match[4] !== undefined || match[5] !== undefined;
        const ref = match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2]
          : match[3] !== undefined ? match[3] : match[4] !== undefined ? match[4] : match[5];
        const parsed = parseArchiveReference(ref, basePath, archive);
        let replacement = null;
        if (parsed.kind === "found") {
          const url = await assetUrl(parsed.path);
          if (url) replacement = url + parsed.suffix;
        }
        if (replacement) out += isBareImport ? '@import url("' + replacement + '")' : 'url("' + replacement + '")';
        else out += match[0];
        last = pattern.lastIndex;
      }
      return out + text.slice(last);
    }
    return { archive, assetUrl, rewriteCss };
  }
  function injectZipNavigation(html, fragment, token) {
    const hashJson = JSON.stringify(fragment || "").replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const tokenJson = JSON.stringify(token || "").replace(/</g, "\\u003c");
    const script = "<script>(function(){var h=" + hashJson + ";var t=" + tokenJson + ";" +
      "function find(node){while(node){if(node.nodeType===1&&node.hasAttribute&&node.hasAttribute('data-omp-zip-nav'))return node;node=node.parentNode;}return null;}" +
      "document.addEventListener('click',function(event){var node=find(event.target);if(!node)return;var target=node.getAttribute('data-omp-zip-nav');if(!target)return;event.preventDefault();parent.postMessage({type:'omp-artifact-zip-navigate',target:target,token:t},'*');},true);" +
      "function scrollToHash(){if(!h)return;var raw=h;try{raw=decodeURIComponent(h);}catch(e){}var el=document.getElementById(raw)||document.getElementsByName(raw)[0];if(el&&el.scrollIntoView)el.scrollIntoView();}" +
      "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',scrollToHash);}else{scrollToHash();}" +
      "})();</script>";
    const match = /<\/body\s*>/i.exec(html);
    const index = match ? match.index : html.length;
    return html.slice(0, index) + script + html.slice(index);
  }
  function parseZipNavigationTarget(target, archive) {
    const hashIndex = target.indexOf("#");
    const pathPart = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
    const hashPart = hashIndex >= 0 ? target.slice(hashIndex + 1) : "";
    let path;
    try { path = decodeURIComponent(pathPart); } catch { return null; }
    if (!path || !isHtmlZipPath(path) || !archive.files.has(path)) return null;
    let fragment = "";
    if (hashPart) { try { fragment = decodeURIComponent(hashPart); } catch { fragment = hashPart; } }
    return { path, fragment };
  }
  async function renderZipArtifact(title, bytes) {
    const archive = parseZip(bytes);
    if (!archive.files.has("index.html")) throw new Error("ZIP bundle is missing a root index.html page.");
    const site = createZipSite(archive);
    const frame = el("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.title = title;
    const tokenBytes = crypto.getRandomValues(new Uint8Array(16));
    const navigationToken = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, "0")).join("");
    let navigation = 0;
    const showPage = async (path, fragment) => {
      const ticket = ++navigation;
      const pageBytes = await archive.read(path);
      const pageHtml = new TextDecoder().decode(pageBytes);
      const rewritten = await rewriteHtmlPage(pageHtml, path, site);
      if (ticket !== navigation) return;
      frame.srcdoc = injectZipNavigation(rewritten, fragment || "", navigationToken);
    };
    window.addEventListener("message", event => {
      if (!event || !event.source) return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.type !== "omp-artifact-zip-navigate" || typeof data.target !== "string") return;
      // Sandboxed srcdoc frames can produce a distinct cross-origin WindowProxy
      // for event.source, so accept the frame's per-load capability token as well.
      if (event.source !== frame.contentWindow && data.token !== navigationToken) return;
      const target = parseZipNavigationTarget(data.target, archive);
      if (!target) return;
      showPage(target.path, target.fragment).catch(error => {
        status.classList.add("error");
        status.textContent = error instanceof Error ? error.message : String(error);
      });
    });
    await showPage("index.html", "");
    show(frame, "is-frame");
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
    row("encryption", "Encrypted before upload. The relay stores ciphertext only; the key stays in this URL fragment.");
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
    const keyBytes = base64url(location.hash.slice(1));
    if (keyBytes.byteLength !== 32 && keyBytes.byteLength !== 48) throw new Error("Artifact key must decode to 32 (view) or 48 (full) bytes.");
    const encryptionKey = keyBytes.subarray(0, 32);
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
    if (sealed.byteLength <= 12) throw new Error("Encrypted artifact is truncated.");
    const key = await crypto.subtle.importKey("raw", encryptionKey, "AES-GCM", false, ["decrypt"]);
    let bytes;
    try { bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12))); }
    catch { throw new Error("Decryption failed: wrong or corrupted artifact key."); }
    const text = kind === "zip" ? "" : new TextDecoder().decode(bytes);

    if (kind === "zip") await renderZipArtifact(title, bytes);
    else render(kind, title, text, bytes);
    renderInfo(entry, id, versions);

    const raw = document.getElementById("raw");
    const filename = title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || id;
    raw.href = URL.createObjectURL(new Blob([bytes], { type: mime[kind] || "application/octet-stream" }));
    raw.download = filename + "." + (ext[kind] || "bin");
    raw.textContent = "download";
    raw.hidden = false;

    if (!["png", "jpeg", "gif", "webp", "zip"].includes(kind)) {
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
