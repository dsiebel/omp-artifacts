/**
 * omp artifacts — local-first published documents (reports, markdown, HTML, SVG, CSV, images).
 *
 * Tools:    `publish` (create/new version), `artifacts` (list/get).
 * Commands: /publish <path|local://name> [--title T] [--kind K] [--id slug] [--note N] [--update]
 *           /artifacts [open [id]|list|serve|stop]
 * Store:    ~/.omp/artifacts/<id>/{manifest.json, v<n>.<ext>}  (OMP_ARTIFACTS_DIR overrides)
 * Viewer:   http://127.0.0.1:7490 (OMP_ARTIFACTS_PORT overrides), bound in-process,
 *           reused across concurrent omp sessions; dies with the last omp process.
 *           OMP_ARTIFACTS_AUTOSTART=1 binds at extension load (works in --mode rpc hosts).
 *
 * Publishing to an existing id (or `update: true` with a matching slug) adds a version;
 * every version has a stable URL and file. All files are plain disk files, so read/grep/
 * glob/bash work on them directly in any session.
 */
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, type Dirent } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Server } from "bun";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { artifactBaseFromRelayUrl, getRemoteArtifact, listRemote, loadRemoteState, publishRemote, remoteBaseFromUrl, remoteViewerURL } from "./remote";

// ---------------------------------------------------------------- config

function expandTilde(p: string): string {
	// tilde expansion is not self-explaining inline; used for env value and probed roots
	return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

const ROOT =
	expandTilde(process.env.OMP_ARTIFACTS_DIR ?? "").trim() || join(homedir(), ".omp", "artifacts");
const parsedPort = Number.parseInt(process.env.OMP_ARTIFACTS_PORT ?? "", 10);
const PORT = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 7490;
const HOST = process.env.OMP_ARTIFACTS_HOST?.trim() || "127.0.0.1";
const VIEWER_BASE = `http://${HOST}:${PORT}`;

// ---------------------------------------------------------------- kinds

export const KINDS = ["md", "html", "svg", "csv", "txt", "json", "png", "jpeg", "gif", "webp"] as const;
export type Kind = (typeof KINDS)[number];

interface RemoteVersion {
	version: number;
	title: string;
	kind: Kind;
	bytes: number;
	createdAt: string;
	note?: string;
}

interface RemoteManifest {
	schema: number;
	id: string;
	title: string;
	kind: Kind;
	createdAt: string;
	updatedAt: string;
	versions: RemoteVersion[];
}

interface RemoteArtifactState {
	schema: 1;
	base: string;
	id: string;
	title: string;
	kind: Kind;
	version: number;
	key: string;
	writeToken: string;
}

interface RemoteListPage {
	artifacts: RemoteManifest[];
	nextCursor: string;
}
const TEXT_KINDS: Record<string, true> = { md: true, html: true, svg: true, csv: true, txt: true, json: true };
const isTextKind = (kind: string) => Object.hasOwn(TEXT_KINDS, kind);

const EXT: Record<Kind, string> = {
	md: "md",
	html: "html",
	svg: "svg",
	csv: "csv",
	txt: "txt",
	json: "json",
	png: "png",
	jpeg: "jpg",
	gif: "gif",
	webp: "webp",
};
const MIME: Record<Kind, string> = {
	md: "text/markdown; charset=utf-8",
	html: "text/html; charset=utf-8",
	svg: "image/svg+xml",
	csv: "text/csv; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	json: "application/json; charset=utf-8",
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};
const EXT_TO_KIND: Record<string, Kind> = {
	".md": "md",
	".markdown": "md",
	".html": "html",
	".htm": "html",
	".svg": "svg",
	".csv": "csv",
	".txt": "txt",
	".json": "json",
	".png": "png",
	".jpg": "jpeg",
	".jpeg": "jpeg",
	".gif": "gif",
	".webp": "webp",
};

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const REMOTE_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
const MAX_VERSION_BYTES = 32 * 1024 * 1024;
const MAX_INLINE_BYTES = 2 * 1024 * 1024;
const MAX_RENDER_CHARS = 1_000_000;
const MAX_GET_INLINE = 64 * 1024;

export class ArtifactError extends Error {}

function errMessage(err: unknown): string {
	// single error-formatting contract for every catch in this file
	if (err instanceof Error) return err.message;
	return String(err);
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

export function slugify(input: string): string {
	const s = input
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/g, "");
	return s || "artifact";
}

function humanBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function escapeHtml(s: string): string {
	// the one escaping path every interpolation goes through; security-critical to keep uniform
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

// ---------------------------------------------------------------- store

export interface ArtifactVersion {
	version: number;
	file: string;
	kind: Kind;
	bytes: number;
	createdAt: string;
	note?: string;
}
export interface ArtifactManifest {
	schema: 1;
	id: string;
	title: string;
	kind: Kind;
	createdAt: string;
	updatedAt: string;
	versions: ArtifactVersion[];
}

export class ArtifactStore {
	constructor(readonly root: string) {}

	private dir(id: string): string {
		return join(this.root, id);
	}
	private manifestPath(id: string): string {
		return join(this.dir(id), "manifest.json");
	}
	validId(id: string): boolean {
		return ID_RE.test(id);
	}

	async list(): Promise<ArtifactManifest[]> {
		let entries: Dirent[];
		try {
			entries = await readdir(this.root, { withFileTypes: true });
		} catch {
			return [];
		}
		const out: ArtifactManifest[] = [];
		for (const e of entries) {
			if (!e.isDirectory() || !this.validId(e.name)) continue;
			try {
				const m = await this.#readManifest(e.name);
				if (m) out.push(m);
			} catch {
				// corrupt manifest: skip, keep the listing usable
			}
		}
		out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
		return out;
	}

	async get(id: string): Promise<ArtifactManifest | undefined> {
		if (!this.validId(id)) throw new ArtifactError(`Invalid artifact id: ${id}`);
		try {
			return await this.#readManifest(id);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
			throw new ArtifactError(`Corrupt manifest for ${id}: ${errMessage(err)}`);
		}
	}

	async publish(opts: {
		id?: string;
		title: string;
		kind: Kind;
		data: Uint8Array;
		note?: string;
		update?: boolean;
	}): Promise<{ id: string; version: number; path: string; manifest: ArtifactManifest }> {
		const title = opts.title.trim().slice(0, 200) || "Untitled";
		let id = opts.id ? slugify(opts.id) : slugify(title);
		if (!opts.id) {
			const existing = await this.get(id).catch(() => undefined);
			if (existing && !opts.update) {
				// slug taken by a different doc: allocate slug-2, slug-3, ... (agent-output convention)
				let n = 2;
				while (existsSync(this.manifestPath(`${id}-${n}`))) n++;
				id = `${id}-${n}`;
			}
		}

		return this.#withLock(id, async () => {
			await mkdir(this.dir(id), { recursive: true });
			let m: ArtifactManifest | undefined;
			try {
				m = await this.#readManifest(id);
			} catch {
				m = undefined; // missing or corrupt: version numbering starts fresh
			}
			const version = m ? Math.max(...m.versions.map((v) => v.version)) + 1 : 1;
			const file = `v${version}.${EXT[opts.kind]}`;
			const path = join(this.dir(id), file);
			await this.#atomicWrite(path, opts.data);
			const entry: ArtifactVersion = {
				version,
				file,
				kind: opts.kind,
				bytes: opts.data.byteLength,
				createdAt: new Date().toISOString(),
				...(opts.note?.trim() ? { note: opts.note.trim().slice(0, 300) } : {}),
			};
			if (m) {
				m.versions.push(entry);
				m.kind = opts.kind;
				m.title = title;
				m.updatedAt = entry.createdAt;
			} else {
				m = {
					schema: 1,
					id,
					title,
					kind: opts.kind,
					createdAt: entry.createdAt,
					updatedAt: entry.createdAt,
					versions: [entry],
				};
			}
			await this.#atomicWrite(
				this.manifestPath(id),
				new TextEncoder().encode(`${JSON.stringify(m, null, 2)}\n`),
			);
			return { id, version, path, manifest: m };
		});
	}

	async readBytes(
		id: string,
		version?: number,
	): Promise<{ bytes: Uint8Array; version: ArtifactVersion; manifest: ArtifactManifest } | undefined> {
		const m = await this.get(id);
		if (!m) return undefined;
		const v =
			version === undefined
				? m.versions[m.versions.length - 1]
				: m.versions.find((x) => x.version === version);
		if (!v) return undefined;
		return { bytes: await this.readVersionFile(id, v), version: v, manifest: m };
	}

	async readVersionFile(id: string, v: ArtifactVersion): Promise<Uint8Array> {
		return new Uint8Array(await readFile(join(this.dir(id), v.file)));
	}

	async #readManifest(id: string): Promise<ArtifactManifest | undefined> {
		const raw = await readFile(this.manifestPath(id), "utf8");
		const m = JSON.parse(raw) as ArtifactManifest;
		if (m?.schema !== 1 || !Array.isArray(m.versions) || !m.versions.length) {
			throw new ArtifactError(`Unexpected manifest schema for ${id}`);
		}
		return m;
	}

	async #atomicWrite(path: string, data: Uint8Array): Promise<void> {
		const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
		await writeFile(tmp, data);
		await rename(tmp, path);
	}

	async #withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const lock = join(this.dir(id), ".lock");
		await mkdir(this.dir(id), { recursive: true });
		let acquired = false;
		for (let i = 0; i < 40 && !acquired; i++) {
			try {
				await mkdir(lock);
				acquired = true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
				try {
					const st = await stat(lock);
					if (Date.now() - st.ctimeMs > 10_000) {
						await rm(lock, { recursive: true, force: true });
						continue;
					}
				} catch {
					// lock vanished between mkdir and stat: retry immediately
				}
				await sleep(50);
			}
		}
		if (!acquired) throw new ArtifactError(`Artifact store lock busy for ${id} (try again)`);
		try {
			return await fn();
		} finally {
			await rmdir(lock).catch(() => {});
		}
	}
}

export const store = new ArtifactStore(ROOT);

// ---------------------------------------------------------------- markdown

function safeUrl(url: string, isImage: boolean): string | null {
	const u = url.trim();
	if (/^(https?:|mailto:)/i.test(u)) return u;
	if (u.startsWith("#") || u.startsWith("/")) return u;
	if (/^[a-z0-9._~-]+(\/[^\s]*)?$/i.test(u)) return u; // relative
	if (isImage && /^data:image\//i.test(u)) return u;
	return null;
}

function inlineMd(escaped: string): string {
	let out = escaped;
	// inline code first so markup inside it is not transformed
	out = out.replace(/`([^`]+)`/g, (_m, code: string) => `<code>${code}</code>`);
	out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
		const u = safeUrl(url, true);
		return u ? `<img alt="${alt}" src="${u}">` : escapeHtml(`![${alt}](${url})`);
	});
	out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
		const u = safeUrl(url, false);
		return u ? `<a href="${u}">${text}</a>` : `${text} (${escapeHtml(url)})`;
	});
	out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	out = out.replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, "$1<em>$2</em>");
	out = out.replace(/(^|[^\w_])_([^_\s][^_]*?)_(?![\w_])/g, "$1<em>$2</em>");
	return out;
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}[-\s:|]*\|/;

export function markdownToHtml(src: string): string {
	const lines = src.replaceAll("\r\n", "\n").split("\n");
	const out: string[] = [];
	let para: string[] = [];
	const flushPara = () => {
		if (para.length) {
			out.push(`<p>${inlineMd(escapeHtml(para.join("\n")))}</p>`);
			para = [];
		}
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^```(\w*)\s*$/.exec(line);
		if (fence) {
			flushPara();
			const lang = fence[1] ? ` class="lang-${escapeHtml(fence[1])}"` : "";
			const buf: string[] = [];
			i++;
			for (; i < lines.length && !/^```\s*$/.test(lines[i]); i++) buf.push(lines[i]);
			out.push(`<pre><code${lang}>${escapeHtml(buf.join("\n"))}</code></pre>`);
			continue;
		}
		const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (h) {
			flushPara();
			const n = h[1].length;
			out.push(`<h${n}>${inlineMd(escapeHtml(h[2]))}</h${n}>`);
			continue;
		}
		if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
			flushPara();
			out.push("<hr>");
			continue;
		}
		if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
			flushPara();
			const cells = (l: string) =>
				l
					.replace(/^\s*\|/, "")
					.replace(/\|\s*$/, "")
					.split("|")
					.map((c) => c.trim());
			const head = cells(line);
			i += 2; // skip separator
			const rows: string[][] = [];
			for (; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) {
				rows.push(cells(lines[i]));
			}
			i--;
			out.push(
				"<table><thead><tr>" + head.map((c) => `<th>${inlineMd(escapeHtml(c))}</th>`).join("") + "</tr></thead>",
			);
			out.push(
				"<tbody>" +
					rows
						.map((r) => "<tr>" + r.map((c) => `<td>${inlineMd(escapeHtml(c))}</td>`).join("") + "</tr>")
						.join("") +
					"</tbody></table>",
			);
			continue;
		}
		if (/^\s*[-*+]\s+/.test(line)) {
			flushPara();
			const items: string[] = [];
			for (; i < lines.length && /^\s*[-*+]\s+/.test(lines[i]); i++) {
				items.push(`<li>${inlineMd(escapeHtml(lines[i].replace(/^\s*[-*+]\s+/, "")))}</li>`);
			}
			i--;
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}
		if (/^\s*\d+[.)]\s+/.test(line)) {
			flushPara();
			const items: string[] = [];
			for (; i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]); i++) {
				items.push(`<li>${inlineMd(escapeHtml(lines[i].replace(/^\s*\d+[.)]\s+/, "")))}</li>`);
			}
			i--;
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}
		if (/^\s*>\s?/.test(line)) {
			flushPara();
			const buf: string[] = [];
			for (; i < lines.length && /^\s*>\s?/.test(lines[i]); i++) {
				buf.push(lines[i].replace(/^\s*>\s?/, ""));
			}
			i--;
			out.push(`<blockquote><p>${inlineMd(escapeHtml(buf.join("\n")))}</p></blockquote>`);
			continue;
		}
		if (!line.trim()) {
			flushPara();
			continue;
		}
		para.push(line);
	}
	flushPara();
	return out.join("\n");
}

// ---------------------------------------------------------------- csv

export function csvToHtmlTable(src: string): string {
	const rows = parseCsv(src, 2000);
	if (!rows.length) return "<p class='dim'>empty csv</p>";
	const [head, ...body] = rows;
	const th = head.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
	const trs = body
		.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`)
		.join("\n");
	return `<table><thead><tr>${th}</tr></thead><tbody>\n${trs}\n</tbody></table>`;
}

function parseCsv(src: string, maxRows: number): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	const s = src.replaceAll("\r\n", "\n");
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quoted) {
			if (ch === '"') {
				if (s[i + 1] === '"') {
					cell += '"';
					i++;
				} else quoted = false;
			} else cell += ch;
		} else if (ch === '"') {
			quoted = true;
		} else if (ch === ",") {
			row.push(cell);
			cell = "";
		} else if (ch === "\n") {
			row.push(cell);
			rows.push(row.slice(0, 200));
			row = [];
			cell = "";
			if (rows.length >= maxRows) break;
		} else cell += ch;
	}
	if (cell || row.length) {
		row.push(cell);
		rows.push(row.slice(0, 200));
	}
	return rows;
}

// ---------------------------------------------------------------- pages

// One shared chrome stylesheet for both viewers: the relay inlines the same file
// (relay/internal/artifact/web/chrome.css) into its embedded viewer. Loaded lazily
// so a missing relay checkout breaks only the viewer, not publishing.
let viewerChrome: string | undefined;
function chromeCss(): string {
	viewerChrome ??= readFileSync(new URL("../relay/internal/artifact/web/chrome.css", import.meta.url), "utf8");
	return viewerChrome;
}

const LOCAL_CSS = `body{padding:2rem 1rem}main{max-width:56rem;margin:0 auto}h1{font-size:1.6rem;border-bottom:1px solid var(--line);padding-bottom:.4rem}.meta{color:var(--muted);font-size:.9rem;margin:.2rem 0 1rem}footer{margin-top:2rem;border-top:1px solid var(--line);padding-top:.6rem;color:var(--muted);font-size:.85rem}`;

function page(title: string, body: string): string {
	// index/not-found skeleton; viewer pages carry a nonce-bound script, so they use viewerHtml
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${chromeCss()}${LOCAL_CSS}</style></head><body><main>${body}</main></body></html>`;
}

function indexHtml(list: ArtifactManifest[], root: string, host: string): string {
	const rows = list
		.map((m) => {
			const latest = m.versions[m.versions.length - 1];
			return `<tr><td><a href="/a/${m.id}">${escapeHtml(m.title)}</a></td><td><code>${m.id}</code></td><td><span class="badge">${m.kind}</span></td><td><a href="/a/${m.id}">v${latest.version}</a> <span class="dim">(${m.versions.length})</span></td><td class="dim">${fmtDate(m.updatedAt)}</td><td class="dim">${humanBytes(latest.bytes)}</td></tr>`;
		})
		.join("\n");
	const body = `<h1>omp artifacts</h1>
<p class="meta">${list.length} artifact${list.length === 1 ? "" : "s"}</p>
${list.length ? `<table><thead><tr><th>Title</th><th>Id</th><th>Kind</th><th>Latest</th><th>Updated</th><th>Size</th></tr></thead><tbody>\n${rows}\n</tbody></table>` : "<p class='dim'>No artifacts yet. Publish one with the omp <code>publish</code> tool or <code>/publish</code>.</p>"}
<footer>store: <code>${escapeHtml(root)}</code> &middot; serving on <code>${escapeHtml(host)}</code> &middot; JSON: <a href="/api/artifacts">/api/artifacts</a></footer>`;
	return page("omp artifacts", body);
}

// Viewer chrome: the bar markup mirrors relay/internal/artifact/web/viewer.html and
// both viewers load the same chrome.css; keep the structure and class names in sync.
const VIEWER_SCRIPT = `(() => {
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
  const copy = document.getElementById("copy");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
    } catch {
      const field = document.createElement("textarea");
      field.value = location.href;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.appendChild(field);
      field.select();
      try { document.execCommand("copy"); } finally { field.remove(); }
    }
    copy.textContent = "copied";
    setTimeout(() => { copy.textContent = "copy link"; }, 1500);
  });
})();`;

interface ViewerView {
	html: string;
	nonce: string;
}

async function viewerHtml(artifacts: ArtifactStore, m: ArtifactManifest, v: ArtifactVersion): Promise<ViewerView> {
	const isLatest = v.version === m.versions[m.versions.length - 1].version;
	const versionItems = [
		`<a class="tb-item${isLatest ? " current" : ""}" href="/a/${m.id}">latest</a>`,
		...m.versions.map(
			(x) =>
				`<a class="tb-item${x.version === v.version ? " current" : ""}" href="/a/${m.id}/v/${x.version}">v${x.version}</a>`,
		),
	].join("");
	const info = [
		`<dt>id</dt><dd><code>${m.id}</code></dd>`,
		`<dt>size</dt><dd>${humanBytes(v.bytes)}</dd>`,
		`<dt>created</dt><dd>${fmtDate(v.createdAt)}</dd>`,
		...(v.note ? [`<dt>note</dt><dd>${escapeHtml(v.note)}</dd>`] : []),
		`<dt>versions</dt><dd>${m.versions.length} version${m.versions.length === 1 ? "" : "s"}</dd>`,
	].join("");
	const title = escapeHtml(m.title);
	const bar = `<header class="topbar">
<div class="tb-left"><span class="tb-title" id="title" title="${title}">${title}</span><span class="badge" id="kind">${m.kind}</span></div>
<details class="tb-menu" id="menu" open>
<summary class="tb-btn tb-more" aria-label="Artifact actions">&#8943;</summary>
<div class="tb-right">
<details class="tb-pop" id="version-pop">
<summary class="tb-btn" id="version-label">v${v.version}</summary>
<div class="tb-panel">${versionItems}</div>
</details>
<a class="tb-btn" id="raw" href="/a/${m.id}/v/${v.version}/raw">raw</a>
<button class="tb-btn" id="copy" type="button">copy link</button>
<details class="tb-pop">
<summary class="tb-btn">info</summary>
<div class="tb-panel"><dl class="tb-info" id="info">${info}</dl></div>
</details>
</div>
</details>
</header>`;
	const body = await renderBody(artifacts, m.id, v, m.title);
	const nonce = randomBytes(16).toString("base64");
	return {
		nonce,
		html:
			`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(`${m.title} — omp artifacts`)}</title><style>${chromeCss()}</style></head><body class="viewer">${bar}<main class="content ${body.cls}" id="content">${body.html}</main><script nonce="${nonce}">${VIEWER_SCRIPT}</script></body></html>`,
	};
}

async function renderBody(
	artifacts: ArtifactStore,
	id: string,
	v: ArtifactVersion,
	title: string,
): Promise<{ html: string; cls: string }> {
	const raw = `/a/${id}/v/${v.version}/raw`;
	if (v.bytes > MAX_RENDER_CHARS && isTextKind(v.kind)) {
		return {
			cls: "is-doc",
			html: `<div class="doc"><p class="dim">Document too large to render inline (${humanBytes(v.bytes)}). <a href="${raw}">Open raw</a>.</p></div>`,
		};
	}
	const bytes = await artifacts.readVersionFile(id, v);
	const text = () => new TextDecoder().decode(bytes);
	switch (v.kind) {
		case "md":
			return { cls: "is-doc", html: `<article class="doc">${markdownToHtml(text())}</article>` };
		case "html":
			return {
				cls: "is-frame",
				html: `<iframe sandbox="allow-scripts" src="${raw}" title="${escapeHtml(title)}"></iframe>`,
			};
		case "svg":
		case "png":
		case "jpeg":
		case "gif":
		case "webp":
			return { cls: "is-media", html: `<img src="${raw}" alt="${escapeHtml(title)}">` };
		case "csv":
			return { cls: "is-doc", html: `<div class="table-wrap">${csvToHtmlTable(text())}</div>` };
		case "json":
			try {
				return {
					cls: "is-doc",
					html: `<div class="doc"><pre><code>${escapeHtml(JSON.stringify(JSON.parse(text()), null, 2))}</code></pre></div>`,
				};
			} catch {
				return {
					cls: "is-doc",
					html: `<div class="doc"><pre><code>${escapeHtml(text())}</code></pre></div>`,
				};
			}
		default:
			return {
				cls: "is-doc",
				html: `<div class="doc"><pre><code>${escapeHtml(text())}</code></pre></div>`,
			};
	}
}

function viewerResponse(view: ViewerView): Response {
	// the bar's copy/menu script is the only page script; nonce-bound so artifact
	// content can never inject one
	return new Response(view.html, {
		status: 200,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"x-content-type-options": "nosniff",
			"content-security-policy": `default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'nonce-${view.nonce}'; frame-src 'self'; object-src 'none'; base-uri 'none'`,
		},
	});
}

function notFoundHtml(what: string): string {
	return page(
		"Not found — omp artifacts",
		`<h1>Not found</h1><p class="dim">${escapeHtml(what)}</p><p><a href="/">&larr; all artifacts</a></p>`,
	);
}

// ---------------------------------------------------------------- http

const HTML_HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"x-content-type-options": "nosniff",
	"content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'",
};

function htmlResponse(body: string, status = 200): Response {
	// index and not-found pages carry no scripts; viewer pages use viewerResponse
	return new Response(body, { status, headers: HTML_HEADERS });
}
function jsonResponse(obj: unknown, status = 200): Response {
	return new Response(JSON.stringify(obj, null, 2), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" },
	});
}

export async function handleArtifactsRequest(req: Request, artifacts: ArtifactStore): Promise<Response> {
	try {
		if (req.method !== "GET") {
			return jsonResponse({ error: "method not allowed" }, 405);
		}
		const url = new URL(req.url);
		const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

		if (seg.length === 0) {
			return htmlResponse(indexHtml(await artifacts.list(), artifacts.root, `${HOST}:${PORT}`));
		}
		if (seg[0] === "healthz") {
			return jsonResponse({ ok: true, service: "omp-artifacts", version: 1 });
		}
		if (seg[0] === "favicon.ico") {
			return new Response(null, { status: 204 });
		}
		if (seg[0] === "api" && seg[1] === "artifacts") {
			if (seg.length === 2) {
				const list = await artifacts.list();
				return jsonResponse({
					version: 1,
					artifacts: list.map((m) => ({
						id: m.id,
						title: m.title,
						kind: m.kind,
						versions: m.versions.length,
						latest: m.versions[m.versions.length - 1].version,
						createdAt: m.createdAt,
						updatedAt: m.updatedAt,
					})),
				});
			}
			if (seg.length === 3) {
				const m = await artifacts.get(seg[2]).catch(() => undefined);
				return m ? jsonResponse(m) : jsonResponse({ error: `not found: ${seg[2]}` }, 404);
			}
		}
		if (seg[0] === "a" && seg.length >= 2) {
			const id = seg[1];
			if (!artifacts.validId(id)) return htmlResponse(notFoundHtml(`invalid artifact id: ${id}`), 404);
			const m = await artifacts.get(id).catch(() => undefined);
			if (!m) {
				const others = (await artifacts.list())
					.map((x) => x.id)
					.slice(0, 10)
					.join(", ");
				return htmlResponse(notFoundHtml(`artifact "${id}"${others ? ` — available: ${others}` : ""}`), 404);
			}
			if (seg[2] === "v" && seg.length >= 4) {
				const n = Number(seg[3]);
				if (!Number.isInteger(n) || n < 1 || String(n) !== seg[3]) {
					return htmlResponse(notFoundHtml(`invalid version: ${seg[3]}`), 404);
				}
				if (seg[4] === "raw" && seg.length === 5) return rawResponse(artifacts, id, n);
				const v = m.versions.find((x) => x.version === n);
				if (!v) return htmlResponse(notFoundHtml(`version ${n} of ${id}`), 404);
				if (seg.length === 4) return viewerResponse(await viewerHtml(artifacts, m, v));
			} else if (seg[2] === "raw" && seg.length === 3) {
				return rawResponse(artifacts, id, undefined);
			} else if (seg.length === 2) {
				return viewerResponse(await viewerHtml(artifacts, m, m.versions[m.versions.length - 1]));
			}
		}
		return htmlResponse(notFoundHtml(url.pathname), 404);
	} catch (err) {
		return new Response(`internal error: ${errMessage(err)}`, { status: 500 });
	}
}

async function rawResponse(
	artifacts: ArtifactStore,
	id: string,
	version: number | undefined,
): Promise<Response> {
	const r = await artifacts.readBytes(id, version);
	if (!r) return htmlResponse(notFoundHtml(`version ${version ?? "latest"} of ${id}`), 404);
	const headers: Record<string, string> = {
		"content-type": MIME[r.version.kind],
		"x-content-type-options": "nosniff",
		"content-disposition": `inline; filename="${r.version.file}"`,
	};
	// agent-authored html/svg can carry scripts: sandbox when opened as a top-level document
	if (r.version.kind === "html") headers["content-security-policy"] = "sandbox allow-scripts";
	if (r.version.kind === "svg") headers["content-security-policy"] = "sandbox";
	return new Response(r.bytes satisfies BodyInit, { headers });
}

// ---------------------------------------------------------------- server lifecycle

interface BoundViewer {
	url: string;
	server: Server;
}
export type ServerResult = { ok: true; url: string; reused: boolean } | { ok: false; error: string };

let bound: BoundViewer | null = null;
let pending: Promise<ServerResult> | null = null;

export async function probeViewer(): Promise<boolean> {
	try {
		const r = await fetch(`${VIEWER_BASE}/healthz`, { signal: AbortSignal.timeout(700) });
		if (!r.ok) return false;
		const j = (await r.json()) as { service?: string };
		return j?.service === "omp-artifacts";
	} catch {
		return false;
	}
}

export async function ensureServer(): Promise<ServerResult> {
	if (bound) return { ok: true, url: bound.url, reused: false };
	if (pending) return pending;
	pending = (async (): Promise<ServerResult> => {
		if (await probeViewer()) return { ok: true, url: VIEWER_BASE, reused: true };
		try {
			const server = Bun.serve({
				hostname: HOST,
				port: PORT,
				fetch: (req: Request) => handleArtifactsRequest(req, store),
			});
			bound = { url: VIEWER_BASE, server };
			return { ok: true, url: VIEWER_BASE, reused: false };
		} catch (err) {
			if (await probeViewer()) return { ok: true, url: VIEWER_BASE, reused: true }; // lost a bind race
			return { ok: false, error: errMessage(err) };
		}
	})();
	try {
		return await pending;
	} finally {
		pending = null;
	}
}

export function stopServer(): boolean {
	if (!bound) return false;
	try {
		bound.server.stop(true);
	} finally {
		bound = null;
	}
	return true;
}

function openBrowser(url: string): void {
	const cmd =
		process.platform === "darwin"
			? ["open", url]
			: process.platform === "win32"
				? ["cmd", "/c", "start", "", url]
				: ["xdg-open", url];
	try {
		Bun.spawn({ cmd, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
	} catch {
		// opener missing: the URL was already reported
	}
}

// ---------------------------------------------------------------- source resolution

interface CtxLike {
	ui?: { notify: (message: string, level?: string) => void };
	cwd?: string;
	mode?: string;
	localProtocolOptions?: unknown;
	sessionManager?: unknown;
}

function asCtx(ctx: unknown): CtxLike | undefined {
	// opaque host-provided ctx; only optional member access follows, so an object check suffices
	return ctx !== null && typeof ctx === "object" ? (ctx as CtxLike) : undefined;
}

function collectLocalRoots(ctx: unknown): string[] {
	const roots: string[] = [];
	const push = (v: unknown) => {
		if (typeof v === "string" && v.trim()) {
			let s = expandTilde(v.trim());
			if (s.endsWith(".jsonl")) s = dirname(s); // session file -> its artifact directory
			roots.push(s);
		}
	};
	const c = asCtx(ctx);
	const lo = c?.localProtocolOptions;
	if (typeof lo === "string") push(lo);
	else if (lo !== null && typeof lo === "object") {
		const view = lo as Record<string, unknown>; // shape-probed host value; push() re-checks types
		for (const key of ["root", "roots", "dir", "basePath", "path", "base"]) {
			const v = view[key];
			if (Array.isArray(v)) v.forEach(push);
			else push(v);
		}
	}
	const sm = c?.sessionManager;
	if (sm !== null && typeof sm === "object") {
		const view = sm as Record<string, unknown>; // property probing on an opaque host object
		for (const key of ["sessionFile", "sessionFilePath"]) push(view[key]);
		for (const key of ["getSessionFilePath", "sessionFile", "sessionDir", "artifactsDir", "getArtifactsDir"]) {
			const fn = view[key];
			if (typeof fn === "function") {
				try {
					push((fn as (this: unknown) => unknown).call(sm));
				} catch {
					// accessor threw: skip this candidate
				}
			}
		}
	}
	return roots;
}

async function resolveSourcePath(source: string, ctx: unknown): Promise<string> {
	if (!source.startsWith("local://")) {
		return isAbsolute(source) ? source : resolve(asCtx(ctx)?.cwd ?? process.cwd(), source);
	}
	const rest = decodeURIComponent(source.slice("local://".length)).split(":")[0].replace(/^\/+/, "");
	if (!rest) throw new ArtifactError("local:// URL has no file name");
	const roots = collectLocalRoots(ctx);
	for (const root of roots) {
		for (const cand of [join(root, rest), join(root, "local", rest)]) {
			if (existsSync(cand)) return cand;
		}
	}
	throw new ArtifactError(
		`could not resolve ${source} (probed roots: ${roots.map((r) => `"${r}"`).join(", ") || "none"}) — pass a plain filesystem path or inline content instead`,
	);
}

// ---------------------------------------------------------------- publish core

export interface PublishInput {
	title?: string;
	content?: string;
	source?: string;
	kind?: string;
	id?: string;
	note?: string;
	update?: boolean;
}
export interface PublishOutcome {
	id: string;
	version: number;
	path: string | null;
	url: string | null;
	text: string;
	details: Record<string, unknown>;
}

function kindOrThrow(kind: string | undefined): Kind {
	if (kind === undefined || kind === "") return "md";
	const k = kind.trim().toLowerCase();
	if (!(KINDS as readonly string[]).includes(k)) {
		throw new ArtifactError(`unknown kind "${kind}" — supported: ${KINDS.join(", ")}`);
	}
	return k as Kind;
}

function relayBase(pi: ExtensionAPI): string | undefined {
	const env = process.env.OMP_ARTIFACTS_REMOTE_URL?.trim();
	if (env) return remoteBaseFromUrl(env);
	const settings = pi.pi.settings;
	const share = lookup("share.serverUrl");
	const shareUrl = share?.isConfigured(settings) ? share.get(settings) : undefined;
	if (typeof shareUrl === "string" && shareUrl.trim()) return artifactBaseFromRelayUrl(shareUrl, "share.serverUrl");
	const collab = lookup("collab.relayUrl");
	const collabUrl = collab?.isConfigured(settings) ? collab.get(settings) : undefined;
	if (typeof collabUrl === "string" && collabUrl.trim()) return artifactBaseFromRelayUrl(collabUrl, "collab.relayUrl");
	return undefined;
}

function rejectBackendOverride(flags: Record<string, string | boolean>): void {
	if (Object.hasOwn(flags, "remote") || Object.hasOwn(flags, "destination")) {
		throw new ArtifactError("backend is selected automatically: set OMP_ARTIFACTS_REMOTE_URL or configure a relay (share.serverUrl / collab.relayUrl) for remote artifacts, or unset them for local artifacts");
	}
}

export async function publishCore(input: PublishInput, ctx: unknown, configuredBase?: string): Promise<PublishOutcome> {
	const title = typeof input.title === "string" ? input.title.trim() : "";
	if (!title) throw new ArtifactError("a non-empty `title` is required");
	const hasContent = input.content !== undefined && input.content !== null;
	const hasSource = input.source !== undefined && input.source !== null;
	if (hasContent === hasSource) {
		throw new ArtifactError("provide exactly one of `content` (inline text) or `source` (file path or local:// URL)");
	}

	let data: Uint8Array;
	let kind: Kind;
	if (hasContent) {
		const content = input.content as string;
		if (content.length === 0) throw new ArtifactError("`content` must be non-empty text");
		if (content.length > MAX_INLINE_BYTES) {
			throw new ArtifactError(`content exceeds ${humanBytes(MAX_INLINE_BYTES)} — write a file and publish it via \`source\``);
		}
		kind = kindOrThrow(input.kind);
		if (!isTextKind(kind)) throw new ArtifactError(`kind "${kind}" requires \`source\` (binary kinds cannot be inlined)`);
		data = new TextEncoder().encode(content);
	} else {
		const source = String(input.source);
		const path = await resolveSourcePath(source, ctx);
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(await readFile(path));
		} catch (err) {
			throw new ArtifactError(`cannot read source ${source}${source.startsWith("local://") ? "" : ` (${path})`}: ${errMessage(err)}`);
		}
		if (bytes.byteLength > MAX_VERSION_BYTES) throw new ArtifactError(`source exceeds ${humanBytes(MAX_VERSION_BYTES)}`);
		kind = input.kind ? kindOrThrow(input.kind) : (EXT_TO_KIND[extname(path).toLowerCase()] ?? "md");
		data = bytes;
	}

	const env = process.env.OMP_ARTIFACTS_REMOTE_URL?.trim();
	const base = configuredBase ?? (env ? remoteBaseFromUrl(env) : undefined);
	if (base) {
		if (input.update && !input.id) {
			throw new ArtifactError("remote updates require the remote artifact id returned by its first publish");
		}
		const remote = await publishRemote({
			base,
			root: ROOT,
			title,
			kind,
			note: input.note,
			data,
			...(input.id ? { id: input.id } : {}),
		});
		return {
			id: remote.id,
			version: remote.version,
			path: null,
			url: remote.url,
			text:
				`Published "${title}" v${remote.version} to remote (${kind}, ${humanBytes(data.byteLength)})` +
				`\nRemote ID: ${remote.id}\nViewer: ${remote.url}` +
				(remote.stateSaved
					? "\nEdit credentials saved locally; the viewer link is read-only."
					: `\nWARNING: published, but local update credentials could not be saved: ${remote.stateError}`),
			details: {
				destination: "remote",
				id: remote.id,
				version: remote.version,
				kind,
				bytes: data.byteLength,
				url: remote.url,
				writeTokenSaved: remote.stateSaved,
			},
		};
	}

	const res = await store.publish({
		...(input.id ? { id: input.id } : {}),
		title,
		kind,
		data,
		...(input.note ? { note: input.note } : {}),
		...(input.update ? { update: true } : {}),
	});
	const srv = await ensureServer();
	const url = srv.ok ? `${srv.url}/a/${res.id}` : null;
	const text =
		`Published "${title}" v${res.version} (${kind}, ${humanBytes(data.byteLength)})` +
		(url ? `\nViewer: ${url}` : `\nViewer unavailable (${srv.ok ? "" : srv.error}); the file below is still the source of truth.`) +
		`\nFile: ${res.path}` +
		(res.manifest.versions.length > 1
			? `\n${res.manifest.versions.length} versions — republish with \`id: "${res.id}"\` to add v${res.version + 1}`
			: "");
	return {
		id: res.id,
		version: res.version,
		path: res.path,
		url,
		text,
		details: {
			destination: "local",
			id: res.id,
			version: res.version,
			kind,
			bytes: data.byteLength,
			path: res.path,
			url,
			versions: res.manifest.versions.length,
		},
	};
}


async function remoteArtifactListText(base: string, limit: number | undefined, cursor: string | undefined) {
	const page = await listRemote(base, limit ?? 100, cursor ?? "");
	const lines = page.artifacts.map(manifest => {
		const latest = manifest.versions[manifest.versions.length - 1];
		return `- ${manifest.id}  "${manifest.title}"  [${manifest.kind}] v${latest.version} (${manifest.versions.length} versions, updated ${fmtDate(manifest.updatedAt)})`;
	});
	const text =
		(lines.length ? lines.join("\n") : "No remote artifacts on this relay.") +
		`\nRelay: ${base} (global public metadata)` +
		(page.nextCursor ? `\nNext cursor: ${page.nextCursor}` : "");
	return { text, details: { destination: "remote", count: page.artifacts.length, nextCursor: page.nextCursor, base } };
}

async function remoteArtifactGetText(base: string, input: {
	id?: string;
	link?: string;
	version?: number;
}): Promise<{ text: string; details: Record<string, unknown> }> {
	const remote = await getRemoteArtifact({ base, root: ROOT, ...input });
	const filePath = remote.path;
	const header =
		`"${remote.version.title}" ${remote.version.kind} v${remote.version.version} (${humanBytes(remote.version.bytes)})${remote.version.note ? ` — ${remote.version.note}` : ""}\n` +
		`remote id: ${remote.manifest.id}\nlocal cache: ${filePath}\n`;
	let body: string;
	if (isTextKind(remote.version.kind)) {
		const content = new TextDecoder().decode(remote.bytes);
		body = content.length <= MAX_GET_INLINE
			? content
			: `${content.slice(0, MAX_GET_INLINE)}\n… truncated (${humanBytes(remote.version.bytes)} total) — read the cached file for the rest`;
	} else {
		body = `(binary ${remote.version.kind}) — read the cached file with the ordinary file tools`;
	}
	return {
		text: header + body,
		details: { destination: "remote", id: remote.manifest.id, version: remote.version.version, path: filePath },
	};
}
// ---------------------------------------------------------------- command arg parsing

export function tokenize(s: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: string | null = null;
	for (const ch of s) {
		if (quote) {
			if (ch === quote) quote = null;
			else cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (cur) {
				out.push(cur);
				cur = "";
			}
		} else cur += ch;
	}
	if (cur) out.push(cur);
	return out;
}

export function parseCommandArgs(raw: string): { pos: string[]; flags: Record<string, string | boolean> } {
	const tokens = tokenize(raw);
	const pos: string[] = [];
	const flags: Record<string, string | boolean> = {};
	const valueFlags = ["title", "kind", "id", "note", "destination", "limit", "cursor", "link"];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			if (eq > 2) {
				flags[t.slice(2, eq)] = t.slice(eq + 1);
			} else {
				const name = t.slice(2);
				if (valueFlags.includes(name) && i + 1 < tokens.length) flags[name] = tokens[++i];
				else flags[name] = true;
			}
		} else pos.push(t);
	}
	return { pos, flags };
}

// ---------------------------------------------------------------- extension

export default function artifactsExtension(pi: ExtensionAPI): void {
	pi.setLabel("Artifacts");
	const z = pi.zod;

	pi.registerTool({
		name: "publish",
		label: "Publish artifact",
		description:
			`Publish using the configured artifacts backend: local when no relay is configured; encrypted remote when OMP_ARTIFACTS_REMOTE_URL, share.serverUrl, or collab.relayUrl is configured. ` +
			`Pass inline content or a source path. Kinds: ${KINDS.join(", ")}. For remote updates, pass the remote id returned by its first publish. ` +
			`The remote viewer link is read-only; edit credentials are stored locally. Returns id, version, URL, and a local file path only for local publishes.`,
		parameters: z.object({
			title: z.string().optional(),
			content: z.string().optional(),
			source: z.string().optional(),
			kind: z.string().optional(),
			id: z.string().optional(),
			note: z.string().optional(),
			update: z.boolean().optional(),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], isError: true };
			}
			try {
				// params passed schema validation; cast restores the field names omptype inference loses
				const out = await publishCore(params as PublishInput, ctx, relayBase(pi));
				return { content: [{ type: "text", text: out.text }], details: out.details };
			} catch (err) {
				return { content: [{ type: "text", text: `Error: ${errMessage(err)}` }], isError: true };
			}
		},
	});

	pi.registerTool({
		name: "artifacts",
		label: "Artifacts",
		description:
			`List or read artifacts using the configured backend: local when no relay is configured; relay when OMP_ARTIFACTS_REMOTE_URL, share.serverUrl, or collab.relayUrl is configured. ` +
			`Remote listing exposes public metadata for all artifacts on the relay; remote get decrypts only when this installation has the key or you provide the viewer link. ` +
			`Text content is returned inline (bounded); binary and large artifacts return a local cached file path.`,
		parameters: z.object({
			action: z.string().optional(),
			id: z.string().optional(),
			version: z.number().optional(),
			link: z.string().optional(),
			cursor: z.string().optional(),
			limit: z.number().optional(),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], isError: true };
			}
			try {
				const action = params.action ?? "list";
				const base = relayBase(pi);
				if (action === "list") {
					if (base) {
						const result = await remoteArtifactListText(base, params.limit, params.cursor);
						return { content: [{ type: "text", text: result.text }], details: result.details };
					}
					const list = await store.list();
					if (!list.length) {
						return {
							content: [{ type: "text", text: `No artifacts yet — publish one with the publish tool. Store: ${ROOT}` }],
						};
					}
					const up = await probeViewer();
					const lines = list.map(
						(m) =>
							`- ${m.id}  "${m.title}"  [${m.kind}] v${m.versions[m.versions.length - 1].version} (${m.versions.length} versions, updated ${fmtDate(m.updatedAt)})`,
					);
					const text =
						lines.join("\n") +
						`\nStore: ${ROOT}` +
						(up ? `\nViewer: ${VIEWER_BASE}` : "\nViewer not running — start it with /artifacts serve");
					return { content: [{ type: "text", text }], details: { destination: "local", count: list.length } };
				}
				if (action === "get") {
					let version: number | undefined;
					if (params.version !== undefined && params.version !== null) {
						const n = Number(params.version);
						if (!Number.isInteger(n) || n < 1) throw new ArtifactError(`invalid version: ${params.version}`);
						version = n;
					}
					if (base) {
						if (typeof params.id !== "string" && typeof params.link !== "string") {
							throw new ArtifactError('remote get requires an id previously published here or a full remote viewer `link`');
						}
						const result = await remoteArtifactGetText(base, {
							...(typeof params.id === "string" ? { id: params.id } : {}),
							...(typeof params.link === "string" ? { link: params.link } : {}),
							...(version === undefined ? {} : { version }),
						});
						return { content: [{ type: "text", text: result.text }], details: result.details };
					}
					if (typeof params.id !== "string" || !params.id.trim()) {
						throw new ArtifactError('`id` is required for local action "get"');
					}
					const r = await store.readBytes(params.id.trim(), version);
					if (!r) {
						const known = (await store.list()).map((m) => m.id);
						throw new ArtifactError(`artifact "${params.id}" not found — known ids: ${known.join(", ") || "(none)"}`);
					}
					const filePath = join(ROOT, r.manifest.id, r.version.file);
					const head =
						`"${r.manifest.title}" ${r.version.kind} v${r.version.version} (${humanBytes(r.version.bytes)})${r.version.note ? ` — ${r.version.note}` : ""}\n` +
						`file: ${filePath}\n`;
					let body: string;
					if (isTextKind(r.version.kind)) {
						const content = new TextDecoder().decode(r.bytes);
						body = content.length <= MAX_GET_INLINE
							? content
							: `${content.slice(0, MAX_GET_INLINE)}\n… truncated (${humanBytes(r.version.bytes)} total) — read the file above directly for the rest`;
					} else {
						body = `(binary ${r.version.kind}) — read the file above with the ordinary file tools`;
					}
					return {
						content: [{ type: "text", text: head + body }],
						details: { destination: "local", id: r.manifest.id, version: r.version.version, path: filePath },
					};
				}
				throw new ArtifactError(`unknown action "${action}" — use "list" or "get"`);
			} catch (err) {
				return { content: [{ type: "text", text: `Error: ${errMessage(err)}` }], isError: true };
			}
		},
	});

	pi.registerCommand("publish", {
		description: "Publish a file using the configured backend: /publish <path|local://name> [--title T] [--kind K] [--id ID] [--note N] [--update]",
		handler: async (args: string, ctx: CtxLike) => {
			const { pos, flags } = parseCommandArgs(args ?? "");
			const source = pos[0];
			if (!source) {
				ctx.ui?.notify(
					"Usage: /publish <path|local://name> [--title T] [--kind K] [--id ID] [--note N] [--update]",
					"info",
				);
				return;
			}
			const title =
				typeof flags.title === "string" && flags.title.trim()
					? flags.title
					: basename(source).replace(/\.[^.]+$/, "") || "Untitled";
			try {
				rejectBackendOverride(flags);
				const out = await publishCore(
					{
						title,
						source,
						...(typeof flags.kind === "string" ? { kind: flags.kind } : {}),
						...(typeof flags.id === "string" ? { id: flags.id } : {}),
						...(typeof flags.note === "string" ? { note: flags.note } : {}),
						...(flags.update === true ? { update: true } : {}),
					},
					ctx,
					relayBase(pi),
				);
				ctx.ui?.notify(out.text, "info");
				if (out.url && ctx.mode === "tui") openBrowser(out.url);
			} catch (err) {
				ctx.ui?.notify(`Error: ${errMessage(err)}`, "info");
			}
		},
	});

	pi.registerCommand("artifacts", {
		description: "Artifacts: /artifacts [open [id]|list [--limit N] [--cursor C]|serve|stop]",
		handler: async (args: string, ctx: CtxLike) => {
			const { pos, flags } = parseCommandArgs(args ?? "");
			const sub = (pos[0] ?? "open").toLowerCase();
			const notify = (message: string) => ctx.ui?.notify(message, "info");
			try {
				rejectBackendOverride(flags);
				if (sub === "list") {
					const base = relayBase(pi);
					if (base) {
						const limit = typeof flags.limit === "string" ? Number(flags.limit) : 100;
						const page = await remoteArtifactListText(base, limit, typeof flags.cursor === "string" ? flags.cursor : undefined);
						notify(page.text);
						return;
					}
					const list = await store.list();
					notify(
						list.length
							? `${list
									.map(
										(m) =>
											`${m.id}  "${m.title}"  [${m.kind}] v${m.versions[m.versions.length - 1].version} (${m.versions.length} versions)`,
									)
									.join("\n")}\nStore: ${ROOT}`
							: `No artifacts yet. Store: ${ROOT}`,
					);
					return;
				}
				if (sub === "serve") {
					const r = await ensureServer();
					notify(r.ok ? `Artifacts viewer: ${r.url}${r.reused ? " (reused)" : ""}` : `Artifacts viewer failed: ${r.error}`);
					return;
				}
				if (sub === "stop") {
					notify(stopServer() ? "Artifacts viewer stopped" : "Not serving from this process (it may be served by another omp session)");
					return;
				}
				if (sub === "open" || sub === "view") {
					const id = pos[1];
					const base = relayBase(pi);
					if (base) {
						if (!id) throw new ArtifactError("/artifacts open <remote-id> requires an id when the remote backend is configured");
						const remoteState = await loadRemoteState(ROOT, base, id);
						if (!remoteState) throw new ArtifactError(`no locally saved view key for remote artifact ${id}; use the artifacts tool with its viewer link`);
						const url = remoteViewerURL(base, id, remoteState.key);
						if (ctx.mode === "tui") openBrowser(url);
						else notify(url);
						return;
					}
					if (id && !(await store.get(id).catch(() => undefined))) {
						notify(`No artifact "${id}" — try /artifacts list`);
						return;
					}
					const r = await ensureServer();
					if (!r.ok) {
						notify(`Artifacts viewer failed: ${r.error}`);
						return;
					}
					const url = id ? `${r.url}/a/${id}` : `${r.url}/`;
					if (ctx.mode === "tui") openBrowser(url);
					else notify(url);
					return;
				}
				notify("Usage: /artifacts [open [id]|list [--limit N] [--cursor C]|serve|stop]");
			} catch (err) {
				notify(`Error: ${errMessage(err)}`);
			}
		},
	});

	if (process.env.OMP_ARTIFACTS_AUTOSTART === "1") {
		void ensureServer(); // bind as early as load allows (works in --mode rpc hosts)
		pi.on("session_start", async (_event, evtCtx) => {
			const r = await ensureServer();
			evtCtx.ui.notify(
				r.ok ? `Artifacts viewer: ${r.url}` : `Artifacts viewer unavailable: ${r.error}`,
				"info",
			);
		});
	}
}

// ---------------------------------------------------------------- test hooks

export const __internals = {
	slugify,
	tokenize,
	parseCommandArgs,
	markdownToHtml,
	csvToHtmlTable,
	ArtifactStore,
	handleArtifactsRequest,
	publishCore,
	ensureServer,
	probeViewer,
	stopServer,
	VIEWER_BASE,
	KINDS,
	ROOT,
	PORT,
	HOST,
};
