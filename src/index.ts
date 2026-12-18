/**
 * omp artifacts — versioned artifact publishing to a configured relay.
 *
 * Tool:     `artifacts` (publish/list/get/delete).
 * Command:  /artifact <path|local://name> [flags] | list | open <id> | delete <id> [--version N]
 * Config:   relay from OMP_ARTIFACTS_REMOTE_URL, share.serverUrl, or collab.relayUrl;
 *           with none configured, publishing reports how to configure one.
 * State:    ~/.omp/artifacts/.remote/ (view keys + write tokens) and .remote-cache/
 *           (decrypted downloads); OMP_ARTIFACTS_DIR overrides the root.
 * Bundles:  a directory source containing root index.html is zipped as kind `zip`;
 *           plain .zip files publish as-is and are validated by the viewer.
 * Viewer:   served by the relay; run it locally with `cd relay && go run ./cmd/omp-relay`.
 */
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { artifactBaseFromRelayUrl, deleteRemoteArtifact, errMessage, getRemoteArtifact, listRemote, loadRemoteState, publishRemote, remoteBaseFromUrl, remoteViewerURL } from "./remote";
import { createDirectoryZip } from "./zip";

// ---------------------------------------------------------------- config

function expandTilde(p: string): string {
	// tilde expansion is not self-explaining inline; used for env value and probed roots
	return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

const ROOT =
	expandTilde(process.env.OMP_ARTIFACTS_DIR ?? "").trim() || join(homedir(), ".omp", "artifacts");

// ---------------------------------------------------------------- kinds

export const KINDS = ["md", "html", "svg", "csv", "txt", "json", "png", "jpeg", "gif", "webp", "zip"] as const;
export type Kind = (typeof KINDS)[number];

const TEXT_KINDS: Record<string, true> = { md: true, html: true, svg: true, csv: true, txt: true, json: true };
const isTextKind = (kind: string) => Object.hasOwn(TEXT_KINDS, kind);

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
	".zip": "zip",
};

const MAX_VERSION_BYTES = 32 * 1024 * 1024;
const MAX_INLINE_BYTES = 2 * 1024 * 1024;
const MAX_GET_INLINE = 64 * 1024;

export class ArtifactError extends Error {}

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
	url: string;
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

const RELAY_CONFIG_HELP =
	"No artifact relay configured. Set OMP_ARTIFACTS_REMOTE_URL or configure share.serverUrl / collab.relayUrl. " +
	"For local testing run `cd relay && go run ./cmd/omp-relay` from the repository and point one of them at it.";

function requireRelayBase(pi: ExtensionAPI): string {
	const base = relayBase(pi);
	if (!base) throw new ArtifactError(RELAY_CONFIG_HELP);
	return base;
}

export async function publishCore(
	input: PublishInput,
	ctx: unknown,
	base: string,
): Promise<PublishOutcome> {
	if (!base) throw new ArtifactError(RELAY_CONFIG_HELP);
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
		let sourceIsDirectory = false;
		try {
			sourceIsDirectory = (await stat(path)).isDirectory();
		} catch {
			// let readFile report a consistent missing/unreadable source error below
		}
		if (sourceIsDirectory) {
			const requested = input.kind ? kindOrThrow(input.kind) : "zip";
			if (requested !== "zip") {
				throw new ArtifactError(
					`source ${source} is a directory; directories can only be published as kind "zip" (omit kind or pass kind "zip")`,
				);
			}
			kind = "zip";
			try {
				data = await createDirectoryZip(path);
			} catch (err) {
				throw new ArtifactError(
					`cannot bundle directory ${source}${source.startsWith("local://") ? "" : ` (${path})`}: ${errMessage(err)}`,
				);
			}
			if (data.byteLength > MAX_VERSION_BYTES) throw new ArtifactError(`source exceeds ${humanBytes(MAX_VERSION_BYTES)}`);
		} else {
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
	}

	if (input.update && !input.id) {
		throw new ArtifactError("updates require the remote artifact id returned by its first publish");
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
		url: remote.url,
		text:
			`Published "${title}" v${remote.version} (${kind}, ${humanBytes(data.byteLength)})` +
			`\nRemote ID: ${remote.id}\nViewer: ${remote.url}` +
			(remote.stateSaved
				? "\nEdit credentials saved locally; the viewer link is read-only."
				: `\nWARNING: published, but local update credentials could not be saved: ${remote.stateError}`),
		details: {
			id: remote.id,
			version: remote.version,
			kind,
			bytes: data.byteLength,
			url: remote.url,
			writeTokenSaved: remote.stateSaved,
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
	return { text, details: { count: page.artifacts.length, nextCursor: page.nextCursor, base } };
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
		details: { id: remote.manifest.id, version: remote.version.version, path: filePath },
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
	const valueFlags = ["title", "kind", "id", "note", "limit", "cursor", "version"];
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
		name: "artifacts",
		label: "Artifacts",
		description:
			`Publish, list, or read artifacts on the configured relay (OMP_ARTIFACTS_REMOTE_URL, share.serverUrl, or collab.relayUrl); fails with the configuration options when none is set. ` +
			`action "publish" encrypts inline content or a source path and returns the id, version, and viewer URL; "list" (default) shows public relay metadata; "get" decrypts an artifact this installation has the key for, or one named by a viewer link. ` +
			`Supported kinds: ${KINDS.join(", ")}. For updates, pass the remote id returned by the first publish. The viewer link is read-only; edit credentials are stored locally.`,
		parameters: z.object({
			action: z.string().optional(),
			title: z.string().optional(),
			content: z.string().optional(),
			source: z.string().optional(),
			kind: z.string().optional(),
			id: z.string().optional(),
			note: z.string().optional(),
			update: z.boolean().optional(),
			version: z.number().optional(),
			link: z.string().optional(),
			cursor: z.string().optional(),
			limit: z.number().optional(),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], isError: true };
			}
			try {
				const action = params.action ?? "list";
				const base = requireRelayBase(pi);
				if (action === "publish") {
					// params passed schema validation; cast restores the field names omptype inference loses
					const out = await publishCore(params as PublishInput, ctx, base);
					return { content: [{ type: "text", text: out.text }], details: out.details };
				}
				if (action === "list") {
					const result = await remoteArtifactListText(base, params.limit, params.cursor);
					return { content: [{ type: "text", text: result.text }], details: result.details };
				}
				if (action === "get") {
					let version: number | undefined;
					if (params.version !== undefined && params.version !== null) {
						const n = Number(params.version);
						if (!Number.isInteger(n) || n < 1) throw new ArtifactError(`invalid version: ${params.version}`);
						version = n;
					}
					if (typeof params.id !== "string" && typeof params.link !== "string") {
						throw new ArtifactError("get requires an id previously published here or a full remote viewer `link`");
					}
					const result = await remoteArtifactGetText(base, {
						...(typeof params.id === "string" ? { id: params.id } : {}),
						...(typeof params.link === "string" ? { link: params.link } : {}),
						...(version === undefined ? {} : { version }),
					});
					return { content: [{ type: "text", text: result.text }], details: result.details };
				}
				if (action === "delete") {
					if (typeof params.id !== "string" || !params.id.trim()) {
						throw new ArtifactError("delete requires an artifact `id` previously published here");
					}
					let version: number | undefined;
					if (params.version !== undefined && params.version !== null) {
						const n = Number(params.version);
						if (!Number.isSafeInteger(n) || n < 1) throw new ArtifactError(`invalid version: ${params.version}`);
						version = n;
					}
					const deleted = await deleteRemoteArtifact({
						base,
						root: ROOT,
						id: params.id,
						...(version === undefined ? {} : { version }),
					});
					const label = deleted.version === undefined ? "artifact" : `artifact version v${deleted.version}`;
					return {
						content: [{ type: "text", text: `Deleted remote ${label} ${deleted.id}` }],
						details: { id: deleted.id, ...(deleted.version === undefined ? {} : { version: deleted.version }) },
					};
				}
				throw new ArtifactError(`unknown action "${action}" — use "publish", "list", "get", or "delete"`);
			} catch (err) {
				return { content: [{ type: "text", text: `Error: ${errMessage(err)}` }], isError: true };
			}
		},
	});

	const ARTIFACT_USAGE =
		"Usage: /artifact <path|local://name> [--title T] [--kind K] [--id ID] [--note N] [--update]\n" +
		"       /artifact list [--limit N] [--cursor C]\n" +
		"       /artifact open <id>\n" +
		"       /artifact delete <id> [--version N]";

	pi.registerCommand("artifact", {
		description: "Publish to the configured relay, or list/open/delete artifacts",
		handler: async (args: string, ctx: CtxLike) => {
			const { pos, flags } = parseCommandArgs(args ?? "");
			const sub = (pos[0] ?? "").toLowerCase();
			const notify = (message: string) => ctx.ui?.notify(message, "info");
			try {
				const base = requireRelayBase(pi);
				if (sub === "list") {
					const limit = typeof flags.limit === "string" ? Number(flags.limit) : 100;
					const page = await remoteArtifactListText(base, limit, typeof flags.cursor === "string" ? flags.cursor : undefined);
					notify(page.text);
					return;
				}
				if (sub === "open" || sub === "view") {
					const id = pos[1];
					if (!id) throw new ArtifactError("/artifact open <id> requires an artifact id");
					const remoteState = await loadRemoteState(ROOT, base, id);
					if (!remoteState) throw new ArtifactError(`no locally saved view key for remote artifact ${id}; use the artifacts tool with its viewer link`);
					const url = remoteViewerURL(base, id, remoteState.key);
					if (ctx.mode === "tui") openBrowser(url);
					else notify(url);
					return;
				}
				if (sub === "delete") {
					const id = pos[1];
					if (!id) throw new ArtifactError("/artifact delete <id> [--version N] requires an artifact id");
					let version: number | undefined;
					if (flags.version !== undefined) {
						const parsed = typeof flags.version === "string" ? Number(flags.version) : Number.NaN;
						if (!Number.isSafeInteger(parsed) || parsed < 1) throw new ArtifactError(`invalid version: ${String(flags.version)}`);
						version = parsed;
					}
					const deleted = await deleteRemoteArtifact({
						base,
						root: ROOT,
						id,
						...(version === undefined ? {} : { version }),
					});
					const label = deleted.version === undefined ? "artifact" : `artifact version v${deleted.version}`;
					notify(`Deleted remote ${label} ${deleted.id}`);
					return;
				}
				const source = sub === "publish" ? pos[1] : pos[0];
				if (!source) {
					notify(ARTIFACT_USAGE);
					return;
				}
				const title =
					typeof flags.title === "string" && flags.title.trim()
						? flags.title
						: basename(source).replace(/\.[^.]+$/, "") || "Untitled";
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
					base,
				);
				notify(out.text);
				if (ctx.mode === "tui") openBrowser(out.url);
			} catch (err) {
				notify(`Error: ${errMessage(err)}`);
			}
		},
	});
}

// ---------------------------------------------------------------- test hooks

export const __internals = {
	tokenize,
	parseCommandArgs,
	publishCore,
	relayBase,
	KINDS,
	ROOT,
};
