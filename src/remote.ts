import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const REMOTE_ID = /^[A-Za-z0-9_-]{10,64}$/;
const MAX_REMOTE_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const REMOTE_EXT: Record<string, string> = {
	md: "md", html: "html", svg: "svg", csv: "csv", txt: "txt", json: "json",
	png: "png", jpeg: "jpg", gif: "gif", webp: "webp", zip: "zip",
};

export interface RemoteVersion {
	version: number;
	title: string;
	kind: string;
	bytes: number;
	createdAt: string;
	note?: string;
}
export interface RemoteManifest {
	schema: number;
	id: string;
	title: string;
	kind: string;
	createdAt: string;
	updatedAt: string;
	versions: RemoteVersion[];
}
export interface RemoteListPage {
	artifacts: RemoteManifest[];
	nextCursor: string;
}
export interface RemoteArtifactState {
	schema: 1;
	base: string;
	id: string;
	title: string;
	kind: string;
	version: number;
	key: string;
	writeToken: string;
}
export interface RemotePublishInput {
	base: string;
	root: string;
	title: string;
	kind: string;
	note?: string;
	data: Uint8Array;
	id?: string;
}
export interface RemotePublishResult {
	id: string;
	version: number;
	kind: string;
	bytes: number;
	url: string;
	stateSaved: boolean;
	stateError?: string;
}
export interface RemoteGetResult {
	manifest: RemoteManifest;
	version: RemoteVersion;
	bytes: Uint8Array;
	path: string;
}
export interface RemoteDeleteResult {
	id: string;
	version?: number;
}

export function errMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function encodeHeaderValue(field: string, value: string, header: string): string {
	if (/[\x00-\x1f\x7f]/.test(value)) {
		throw new Error(`${field} contains control characters, which cannot be sent in the ${header} HTTP header`);
	}
	if (/^[\x20-\x7e]*$/.test(value)) return value;
	const encoded = encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `UTF-8''${encoded}`;
}

function isLoopbackHost(hostname: string): boolean {
	return ["localhost", "127.0.0.1", "[::1]"].includes(hostname.toLowerCase());
}

function assertRelayUrlShape(url: URL, source: string): void {
	if (url.username || url.password || url.search || url.hash) {
		throw new Error(`${source} cannot contain credentials, a query, or a fragment`);
	}
}

/** Validate an explicit artifact relay base (…/a) and normalize its trailing slash. */
export function remoteBaseFromUrl(configured: string, source = "OMP_ARTIFACTS_REMOTE_URL"): string {
	let url: URL;
	try {
		url = new URL(configured);
	} catch {
		throw new Error(`${source} must be an absolute HTTPS URL ending in /a`);
	}
	assertRelayUrlShape(url, source);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
		throw new Error(`${source} must use HTTPS (HTTP is allowed for loopback development)`);
	}
	const path = url.pathname.replace(/\/+$/, "") || "/a";
	if (path !== "/a") {
		throw new Error(`${source} must point at the relay /a endpoint`);
	}
	return `${url.origin}/a`;
}

/**
 * Map the relay omp already configures for /share (`…/s`) or /collab (`wss://host`)
 * to the artifact endpoint on the same origin; /a is a fixed root route of the relay.
 */
export function artifactBaseFromRelayUrl(configured: string, source: string): string {
	let url: URL;
	try {
		url = new URL(configured);
	} catch {
		throw new Error(`${source} must be an absolute URL`);
	}
	assertRelayUrlShape(url, source);
	const protocol = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
	if (protocol !== "https:" && !(protocol === "http:" && isLoopbackHost(url.hostname))) {
		throw new Error(`${source} must use HTTPS or wss:// (HTTP/ws:// is allowed for loopback development)`);
	}
	return `${protocol}//${url.host}/a`;
}


export function remoteViewerURL(base: string, id: string, key: string): string {
	return `${base}/${id}#${key}`;
}

export async function publishRemote(input: RemotePublishInput): Promise<RemotePublishResult> {
	const note = input.note?.trim();
	const titleHeader = encodeHeaderValue("title", input.title, "X-Artifact-Title");
	const noteHeader = note ? encodeHeaderValue("note", note, "X-Artifact-Note") : "";
	if (input.data.byteLength > MAX_REMOTE_BYTES) {
		throw new Error(`remote artifact exceeds ${MAX_REMOTE_BYTES} bytes`);
	}
	const keyBytes = input.id ? await loadRemoteKey(input.root, input.base, input.id) : randomBytes(32);
	let state: RemoteArtifactState;
	let response: Response;
	if (input.id) {
		const existing = await loadRemoteState(input.root, input.base, input.id);
		if (!existing) {
			throw new Error(`remote artifact ${input.id} is not owned by this installation; publish a new artifact or use a remote link to read it`);
		}
		const sealed = await sealArtifact(input.data, keyBytes);
		response = await relayRequest(input.base, `/${input.id}`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Artifact-Title": titleHeader,
				"X-Artifact-Kind": input.kind,
				...(noteHeader ? { "X-Artifact-Note": noteHeader } : {}),
				"X-Artifact-Write-Token": existing.writeToken,
			},
			body: Buffer.from(sealed),
		});
		const receipt = await parseUploadReceipt(response);
		if (receipt.id !== input.id || receipt.version <= existing.version) {
			throw new Error("relay returned an inconsistent artifact version receipt");
		}
		state = { ...existing, title: input.title, kind: input.kind, version: receipt.version };
	} else {
		const sealed = await sealArtifact(input.data, keyBytes);
		response = await relayRequest(input.base, "", {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Artifact-Title": titleHeader,
				"X-Artifact-Kind": input.kind,
				...(noteHeader ? { "X-Artifact-Note": noteHeader } : {}),
			},
			body: Buffer.from(sealed),
		});
		const receipt = await parseUploadReceipt(response);
		if (receipt.version !== 1 || !receipt.writeToken) {
			throw new Error("relay did not return a write token for the new artifact");
		}
		state = {
			schema: 1,
			base: input.base,
			id: receipt.id,
			title: input.title,
			kind: input.kind,
			version: receipt.version,
			key: encodeBase64Url(keyBytes),
			writeToken: receipt.writeToken,
		};
	}

	let stateSaved = true;
	let stateError: string | undefined;
	try {
		await saveRemoteState(input.root, state);
	} catch (err) {
		stateSaved = false;
		stateError = err instanceof Error ? err.message : String(err);
	}
	return {
		id: state.id,
		version: state.version,
		kind: input.kind,
		bytes: input.data.byteLength,
		url: remoteViewerURL(input.base, state.id, state.key),
		stateSaved,
		...(stateError ? { stateError } : {}),
	};
}

export async function listRemote(base: string, limit = 100, cursor = ""): Promise<RemoteListPage> {
	if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
		throw new Error("remote list limit must be an integer between 1 and 500");
	}
	const query = new URLSearchParams({ limit: String(limit) });
	if (cursor) query.set("cursor", cursor);
	const response = await relayRequest(base, `?${query.toString()}`, { method: "GET" });
	const value = await response.json().catch(() => null) as unknown;
	const body = record(value);
	if (!body || !Array.isArray(body.artifacts) || typeof body.nextCursor !== "string") {
		throw new Error("relay returned an invalid artifact list response");
	}
	return { artifacts: body.artifacts.map(parseManifest), nextCursor: body.nextCursor };
}

export async function getRemoteArtifact(input: {
	base: string;
	root: string;
	id?: string;
	link?: string;
	version?: number;
}): Promise<RemoteGetResult> {
	let id = input.id?.trim() ?? "";
	let keyBytes: Uint8Array;
	let linkedVersion: number | undefined;
	if (input.link) {
		const parsed = parseRemoteLink(input.base, input.link);
		id = parsed.id;
		keyBytes = parsed.key;
		linkedVersion = parsed.version;
	} else {
		if (!REMOTE_ID.test(id)) throw new Error("remote get requires a valid artifact id or viewer link");
		const state = await loadRemoteState(input.root, input.base, id);
		if (!state) throw new Error(`no local key for remote artifact ${id}; pass its full viewer link to read it`);
		keyBytes = decodeBase64Url(state.key, 32);
	}
	const manifestResponse = await relayRequest(input.base, `/${id}/meta`, { method: "GET" });
	const manifest = parseManifest(await manifestResponse.json().catch(() => null));
	if (manifest.id !== id || manifest.versions.length === 0) throw new Error("relay returned an invalid artifact manifest");
	const requestedVersion = input.version ?? linkedVersion;
	const version = requestedVersion === undefined
		? manifest.versions[manifest.versions.length - 1]
		: manifest.versions.find(v => v.version === requestedVersion);
	if (!version) throw new Error(`remote artifact ${id} has no version ${requestedVersion}`);
	const rawPath = requestedVersion === undefined || requestedVersion === manifest.versions[manifest.versions.length - 1].version
		? `/${id}/raw`
		: `/${id}/v/${version.version}/raw`;
	const rawResponse = await relayRequest(input.base, rawPath, { method: "GET" });
	const sealed = await readBounded(rawResponse, MAX_REMOTE_BYTES + 28);
	const bytes = await openArtifact(sealed, keyBytes);
	if (bytes.byteLength > MAX_REMOTE_BYTES) throw new Error(`remote artifact exceeds ${MAX_REMOTE_BYTES} bytes`);
	const path = await cacheRemoteBytes(input.root, input.base, id, version.version, version.kind, bytes);
	return { manifest, version, bytes, path };
}

export async function deleteRemoteArtifact(input: {
	base: string;
	root: string;
	id: string;
	version?: number;
}): Promise<RemoteDeleteResult> {
	const id = input.id.trim();
	if (!REMOTE_ID.test(id)) throw new Error(`invalid remote artifact id: ${id}`);
	if (input.version !== undefined) {
		if (!Number.isSafeInteger(input.version) || input.version < 1) {
			throw new Error(`invalid version: ${input.version}`);
		}
	}
	const state = await loadRemoteState(input.root, input.base, id);
	if (!state) throw new Error(`remote artifact ${id} is not owned by this installation; delete requires its local write token`);
	const suffix = input.version === undefined ? `/${id}` : `/${id}/v/${input.version}`;
	await relayRequest(input.base, suffix, {
		method: "DELETE",
		headers: { "X-Artifact-Write-Token": state.writeToken },
	});
	if (input.version === undefined) {
		await rm(remoteStatePath(input.root, input.base, id), { force: true });
		await rm(remoteCacheDir(input.root, input.base, id), { recursive: true, force: true });
		return { id };
	}
	let dir: string[];
	try {
		dir = await readdir(remoteCacheDir(input.root, input.base, id));
	} catch (err) {
		if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) throw err;
		dir = [];
	}
	const prefix = `v${input.version}.`;
	for (const name of dir) {
		if (name.startsWith(prefix)) {
			await rm(join(remoteCacheDir(input.root, input.base, id), name), { force: true });
		}
	}
	if (input.version >= state.version) {
		const manifestResponse = await relayRequest(input.base, `/${id}/meta`, { method: "GET" });
		const manifest = parseManifest(await manifestResponse.json().catch(() => null));
		if (manifest.id !== id || manifest.versions.length === 0) {
			throw new Error("relay returned an invalid artifact manifest");
		}
		const latest = manifest.versions[manifest.versions.length - 1];
		await saveRemoteState(input.root, { ...state, title: latest.title, kind: latest.kind, version: latest.version });
	}
	return { id, version: input.version };
}

export async function loadRemoteState(root: string, base: string, id: string): Promise<RemoteArtifactState | undefined> {
	if (!REMOTE_ID.test(id)) throw new Error(`invalid remote artifact id: ${id}`);
	let raw: string;
	try {
		raw = await readFile(remoteStatePath(root, base, id), "utf8");
	} catch (err) {
		if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return undefined;
		throw err;
	}
	const item = record(JSON.parse(raw) as unknown);
	if (!item || item.schema !== 1 || item.base !== base || item.id !== id || typeof item.title !== "string" || typeof item.kind !== "string" || typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1 || typeof item.key !== "string" || typeof item.writeToken !== "string") {
		throw new Error(`remote artifact credentials for ${id} are corrupt`);
	}
	decodeBase64Url(item.key, 32);
	decodeBase64Url(item.writeToken, 16);
	return item as unknown as RemoteArtifactState;
}

async function loadRemoteKey(root: string, base: string, id: string): Promise<Uint8Array> {
	const state = await loadRemoteState(root, base, id);
	if (!state) throw new Error(`remote artifact ${id} is not owned by this installation; publish a new artifact or use a remote link to read it`);
	return decodeBase64Url(state.key, 32);
}

async function saveRemoteState(root: string, state: RemoteArtifactState): Promise<void> {
	const dir = remoteStateDir(root, state.base);
	const path = remoteStatePath(root, state.base, state.id);
	await atomicPrivateWrite(dir, path, `${JSON.stringify(state, null, 2)}\n`);
}

function remoteStateDir(root: string, base: string): string {
	const key = createHash("sha256").update(base).digest("hex");
	return join(root, ".remote", key);
}

function remoteStatePath(root: string, base: string, id: string): string {
	return join(remoteStateDir(root, base), `${id}.json`);
}

function remoteCacheDir(root: string, base: string, id: string): string {
	const serverKey = createHash("sha256").update(base).digest("hex");
	return join(root, ".remote-cache", serverKey, id);
}

async function cacheRemoteBytes(root: string, base: string, id: string, version: number, kind: string, bytes: Uint8Array): Promise<string> {
	const extension = REMOTE_EXT[kind];
	if (!extension) throw new Error(`unsupported remote artifact kind: ${kind}`);
	const dir = remoteCacheDir(root, base, id);
	const path = join(dir, `v${version}.${extension}`);
	await atomicPrivateWrite(dir, path, bytes);
	return path;
}

async function atomicPrivateWrite(dir: string, path: string, content: string | Uint8Array): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	try {
		await writeFile(temp, content, { mode: 0o600 });
		await chmod(temp, 0o600);
		await rename(temp, path);
	} catch (err) {
		await rm(temp, { force: true }).catch(() => {});
		throw err;
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function parseManifest(value: unknown): RemoteManifest {
	const data = record(value);
	if (!data || data.schema !== 1 || typeof data.id !== "string" || !REMOTE_ID.test(data.id) || typeof data.title !== "string" || typeof data.kind !== "string" || typeof data.createdAt !== "string" || typeof data.updatedAt !== "string" || !Array.isArray(data.versions)) {
		throw new Error("relay returned an invalid artifact manifest");
	}
	const versions = data.versions.map(value => {
		const item = record(value);
		if (!item || typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1 || typeof item.title !== "string" || typeof item.kind !== "string" || !Object.hasOwn(REMOTE_EXT, item.kind) || typeof item.bytes !== "number" || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || typeof item.createdAt !== "string") {
			throw new Error("relay returned an invalid artifact version");
		}
		return {
			version: item.version,
			title: item.title,
			kind: item.kind,
			bytes: item.bytes,
			createdAt: item.createdAt,
			...(typeof item.note === "string" ? { note: item.note } : {}),
		};
	});
	return {
		schema: 1,
		id: data.id,
		title: data.title,
		kind: data.kind,
		createdAt: data.createdAt,
		updatedAt: data.updatedAt,
		versions,
	};
}

async function relayRequest(base: string, suffix: string, init: RequestInit): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(`${base}${suffix}`, { ...init, cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	} catch (err) {
		throw new Error(`artifact relay request failed: ${errMessage(err)}`);
	}
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
		throw new Error(`artifact relay returned HTTP ${response.status}${detail ? ` (${detail})` : ""}`);
	}
	return response;
}

async function parseUploadReceipt(response: Response): Promise<{ id: string; version: number; writeToken?: string }> {
	const payload = record(await response.json().catch(() => null));
	if (!payload || typeof payload.id !== "string" || !REMOTE_ID.test(payload.id) || typeof payload.version !== "number" || !Number.isSafeInteger(payload.version) || payload.version < 1) {
		throw new Error("artifact relay returned an invalid upload receipt");
	}
	let writeToken: string | undefined;
	if (typeof payload.writeToken === "string") {
		decodeBase64Url(payload.writeToken, 16);
		writeToken = payload.writeToken;
	}
	return { id: payload.id, version: payload.version, ...(writeToken ? { writeToken } : {}) };
}

async function sealArtifact(data: Uint8Array, rawKey: Uint8Array): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
	const sealed = new Uint8Array(iv.byteLength + encrypted.byteLength);
	sealed.set(iv, 0);
	sealed.set(encrypted, iv.byteLength);
	return sealed;
}

async function openArtifact(sealed: Uint8Array, rawKey: Uint8Array): Promise<Uint8Array> {
	if (sealed.byteLength <= 28) throw new Error("remote artifact ciphertext is truncated");
	const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
	try {
		return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)));
	} catch {
		throw new Error("artifact decryption failed; the viewer link key may be wrong");
	}
}

function decodeBase64Url(value: string, expectedLength: number): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid base64url credential");
	const bytes = new Uint8Array(Buffer.from(value, "base64url"));
	if (bytes.byteLength !== expectedLength || Buffer.from(bytes).toString("base64url") !== value) {
		throw new Error("invalid base64url credential length");
	}
	return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

function parseRemoteLink(base: string, link: string): { id: string; key: Uint8Array; version?: number } {
	let url: URL;
	try { url = new URL(link); } catch { throw new Error("remote artifact link must be an absolute URL"); }
	const configured = new URL(base);
	if (url.origin !== configured.origin || url.search || url.username || url.password) {
		throw new Error("remote artifact link must use the configured relay origin");
	}
	const prefix = configured.pathname.replace(/\/+$/, "") + "/";
	if (!url.pathname.startsWith(prefix)) throw new Error("remote artifact link is outside the configured /a endpoint");
	const segments = url.pathname.slice(prefix.length).split("/");
	const id = segments[0];
	if (!id || !REMOTE_ID.test(id)) throw new Error("remote artifact link has an invalid id");
	let version: number | undefined;
	if (segments.length === 3 && segments[1] === "v") {
		version = Number(segments[2]);
		if (!Number.isSafeInteger(version) || version < 1) throw new Error("remote artifact link has an invalid version");
	} else if (segments.length !== 1) throw new Error("remote artifact link has an invalid path");
	const secret = decodeRemoteSecret(url.hash.slice(1));
	return { id, key: secret.subarray(0, 32), ...(version === undefined ? {} : { version }) };
}

function decodeRemoteSecret(value: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("remote artifact link has an invalid base64url key");
	const secret = new Uint8Array(Buffer.from(value, "base64url"));
	if ((secret.byteLength !== 32 && secret.byteLength !== 48) || Buffer.from(secret).toString("base64url") !== value) {
		throw new Error("remote artifact link key must decode to 32 or 48 bytes");
	}
	return secret;
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`remote artifact exceeds ${humanBytes(maxBytes)}`);
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error(`remote artifact exceeds ${humanBytes(maxBytes)}`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
	return out;
}
