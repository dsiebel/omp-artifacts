import type { Server } from "bun";
import { randomBytes } from "node:crypto";

export interface FakeVersion {
	version: number;
	title: string;
	kind: string;
	bytes: number;
	createdAt: string;
	note?: string;
}

export interface FakeArtifact {
	schema: 1;
	id: string;
	title: string;
	kind: string;
	createdAt: string;
	updatedAt: string;
	versions: FakeVersion[];
	writeToken: string;
	blobs: Map<number, Uint8Array>;
}

export interface RecordedRequest {
	method: string;
	path: string;
	headers: Record<string, string>;
	body?: Uint8Array;
}

const ALLOWED_KINDS: Record<string, true> = {
	md: true, html: true, svg: true, csv: true, txt: true, json: true,
	png: true, jpeg: true, gif: true, webp: true, zip: true,
};

function decodeHeaderValue(value: string): string {
	if (!value.startsWith("UTF-8''")) return value;
	return decodeURIComponent(value.slice("UTF-8''".length));
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

export class FakeRelay {
	private server: Server | undefined;
	private artifacts = new Map<string, FakeArtifact>();
	private order: string[] = [];
	requests: RecordedRequest[] = [];
	base = "";

	async start(): Promise<this> {
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => this.handle(request),
		});
		this.base = `http://127.0.0.1:${this.server.port}/a`;
		return this;
	}

	stop(): void {
		this.server?.stop(true);
		this.server = undefined;
	}

	artifact(id: string): FakeArtifact | undefined {
		return this.artifacts.get(id);
	}

	async deleteVersion(id: string, version: number): Promise<void> {
		const artifact = this.artifacts.get(id);
		if (!artifact) throw new Error(`missing artifact ${id}`);
		if (artifact.versions.length === 1) throw new Error("cannot delete the only version");
		artifact.versions = artifact.versions.filter((entry) => entry.version !== version);
		artifact.blobs.delete(version);
		const latest = artifact.versions[artifact.versions.length - 1];
		artifact.title = latest.title;
		artifact.kind = latest.kind;
		artifact.updatedAt = new Date().toISOString();
	}

	private record(request: Request, path: string, body?: Uint8Array): void {
		const headers: Record<string, string> = {};
		request.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		this.requests.push({ method: request.method, path, headers, ...(body ? { body } : {}) });
	}

	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const body = request.method === "GET" || request.method === "HEAD"
			? undefined
			: new Uint8Array(await request.arrayBuffer());
		this.record(request, path + url.search, body);
		if (!path.startsWith("/a")) return new Response("not found", { status: 404 });
		const rest = path.slice(2);

		if (rest === "" && request.method === "GET") {
			const limitText = url.searchParams.get("limit") ?? "100";
			if (!/^\d+$/.test(limitText)) return new Response("invalid limit", { status: 400 });
			const limit = Number(limitText);
			if (limit < 1 || limit > 500) return new Response("invalid limit", { status: 400 });
			const offsetText = url.searchParams.get("cursor") ?? "";
			let offset = 0;
			if (offsetText) {
				if (!/^\d+$/.test(offsetText)) return new Response("invalid cursor", { status: 400 });
				offset = Number(offsetText);
			}
			const selected = this.order.slice(offset, offset + limit).map((id) => this.manifest(id));
			const next = offset + limit < this.order.length ? String(offset + limit) : "";
			return json({ artifacts: selected, nextCursor: next });
		}

		if (rest === "" && request.method === "POST") {
			const metadata = this.readMetadata(request, body);
			if (metadata instanceof Response) return metadata;
			const id = randomBytes(12).toString("base64url");
			const now = new Date().toISOString();
			const writeToken = randomBytes(16).toString("base64url");
			const version: FakeVersion = {
				version: 1,
				title: metadata.title,
				kind: metadata.kind,
				bytes: body!.byteLength,
				createdAt: now,
				...(metadata.note ? { note: metadata.note } : {}),
			};
			const artifact: FakeArtifact = {
				schema: 1,
				id,
				title: metadata.title,
				kind: metadata.kind,
				createdAt: now,
				updatedAt: now,
				versions: [version],
				writeToken,
				blobs: new Map([[1, body!]]),
			};
			this.artifacts.set(id, artifact);
			this.order.push(id);
			return json({ id, version: 1, url: `/a/${id}`, writeToken }, 201);
		}

		const segments = rest.split("/").filter(Boolean);
		const id = segments[0];
		if (!id) return new Response("not found", { status: 404 });
		const artifact = this.artifacts.get(id);
		if (!artifact) return new Response("not found", { status: 404 });

		if (segments.length === 1 && request.method === "PUT") {
			if (request.headers.get("x-artifact-write-token") !== artifact.writeToken) {
				return new Response("invalid artifact authorization token", { status: 403 });
			}
			const metadata = this.readMetadata(request, body);
			if (metadata instanceof Response) return metadata;
			const versionNumber = Math.max(...artifact.versions.map((entry) => entry.version)) + 1;
			const now = new Date().toISOString();
			const version: FakeVersion = {
				version: versionNumber,
				title: metadata.title,
				kind: metadata.kind,
				bytes: body!.byteLength,
				createdAt: now,
				...(metadata.note ? { note: metadata.note } : {}),
			};
			artifact.versions.push(version);
			artifact.blobs.set(versionNumber, body!);
			artifact.title = metadata.title;
			artifact.kind = metadata.kind;
			artifact.updatedAt = now;
			return json({ id, version: versionNumber, url: `/a/${id}` }, 201);
		}

		if (segments.length === 1 && request.method === "DELETE") {
			if (request.headers.get("x-artifact-write-token") !== artifact.writeToken) {
				return new Response("invalid artifact authorization token", { status: 403 });
			}
			this.artifacts.delete(id);
			this.order = this.order.filter((entry) => entry !== id);
			return new Response(null, { status: 204 });
		}

		if (segments.length === 1 && request.method === "GET") {
			return new Response("<!doctype html><title>artifact</title>", { headers: { "Content-Type": "text/html" } });
		}

		if (segments.length === 2 && segments[1] === "meta" && request.method === "GET") {
			return json(this.manifest(id));
		}

		if (segments.length === 2 && segments[1] === "raw" && request.method === "GET") {
			const latest = artifact.versions[artifact.versions.length - 1];
			return this.rawResponse(artifact.blobs.get(latest.version)!);
		}

		if (segments.length === 4 && segments[1] === "v" && segments[3] === "raw" && request.method === "GET") {
			const version = Number(segments[2]);
			const blob = artifact.blobs.get(version);
			if (!blob) return new Response("not found", { status: 404 });
			return this.rawResponse(blob);
		}

		if (segments.length === 3 && segments[1] === "v" && request.method === "DELETE") {
			if (request.headers.get("x-artifact-write-token") !== artifact.writeToken) {
				return new Response("invalid artifact authorization token", { status: 403 });
			}
			const version = Number(segments[2]);
			if (!artifact.blobs.has(version)) return new Response("not found", { status: 404 });
			if (artifact.versions.length === 1) return new Response("cannot delete the only version", { status: 409 });
			artifact.versions = artifact.versions.filter((entry) => entry.version !== version);
			artifact.blobs.delete(version);
			return new Response(null, { status: 204 });
		}

		return new Response("not found", { status: 404 });
	}

	private readMetadata(
		request: Request,
		body: Uint8Array | undefined,
	): { title: string; kind: string; note: string } | Response {
		if (request.headers.get("content-type") !== "application/octet-stream") {
			return new Response("Content-Type must be application/octet-stream", { status: 415 });
		}
		if (!body || body.byteLength < 28) return new Response("encrypted artifact is truncated", { status: 400 });
		let title: string;
		let note: string;
		try {
			title = decodeHeaderValue(request.headers.get("x-artifact-title") ?? "").trim();
			note = decodeHeaderValue(request.headers.get("x-artifact-note") ?? "").trim();
		} catch {
			return new Response("malformed header encoding", { status: 400 });
		}
		if (!title) return new Response("X-Artifact-Title required", { status: 400 });
		const kind = (request.headers.get("x-artifact-kind") ?? "").trim().toLowerCase();
		if (!Object.hasOwn(ALLOWED_KINDS, kind)) return new Response("X-Artifact-Kind invalid", { status: 400 });
		return { title, kind, note };
	}

	private manifest(id: string) {
		const artifact = this.artifacts.get(id)!;
		return {
			schema: artifact.schema,
			id: artifact.id,
			title: artifact.title,
			kind: artifact.kind,
			createdAt: artifact.createdAt,
			updatedAt: artifact.updatedAt,
			versions: artifact.versions,
		};
	}

	private rawResponse(blob: Uint8Array): Response {
		return new Response(blob, {
			status: 200,
			headers: {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(blob.byteLength),
			},
		});
	}
}
