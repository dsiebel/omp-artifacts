import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	artifactBaseFromRelayUrl,
	deleteRemoteArtifact,
	getRemoteArtifact,
	loadRemoteState,
	publishRemote,
	remoteBaseFromUrl,
} from "../src/remote";
import { FakeRelay } from "./helpers/fake-relay";

async function tempRoot(): Promise<string> {
	return mkdtemp(join(tmpdir(), "omp-artifacts-remote-"));
}

async function openSealed(sealed: Uint8Array, rawKey: Uint8Array): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
	return new Uint8Array(
		await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)),
	);
}

test("relay base validation accepts only safe HTTPS and endpoint shapes", () => {
	const valid: Array<[string, string]> = [
		["https://relay.example.com/a", "https://relay.example.com/a"],
		["https://relay.example.com/a/", "https://relay.example.com/a"],
		["http://127.0.0.1:7475/a", "http://127.0.0.1:7475/a"],
		["http://localhost:7475/a", "http://localhost:7475/a"],
	];
	for (const [input, want] of valid) {
		expect(remoteBaseFromUrl(input)).toBe(want);
	}
	const invalid = [
		["http://relay.example.com/a", /HTTPS/],
		["https://relay.example.com/s", /must point at the relay \/a endpoint/],
		["https://user:pass@relay.example.com/a", /credentials/],
		["https://relay.example.com/a?x=1", /query/],
		["https://relay.example.com/a#frag", /fragment/],
		["not-a-url", /absolute HTTPS URL/],
	];
	for (const [input, pattern] of invalid) {
		expect(() => remoteBaseFromUrl(String(input))).toThrow(pattern as RegExp);
	}

	const mapped: Array<[string, string]> = [
		["https://relay.example.com/s", "https://relay.example.com/a"],
		["https://relay.example.com/s/session-id", "https://relay.example.com/a"],
		["wss://relay.example.com", "https://relay.example.com/a"],
		["ws://127.0.0.1:7475/r/room", "http://127.0.0.1:7475/a"],
	];
	for (const [input, want] of mapped) {
		expect(artifactBaseFromRelayUrl(input, "share.serverUrl")).toBe(want);
	}
	const invalidMapped = [
		["ws://relay.example.com", /HTTPS or wss/],
		["https://user@relay.example.com/s", /credentials/],
		["relative/path", /absolute URL/],
	];
	for (const [input, pattern] of invalidMapped) {
		expect(() => artifactBaseFromRelayUrl(String(input), "share.serverUrl")).toThrow(pattern as RegExp);
	}
});

test("publishRemote encrypts uploads, persists owner-only state, and updates versions", async () => {
	const relay = await new FakeRelay().start();
	const root = await tempRoot();
	try {
		const v1Data = new TextEncoder().encode("# Quarterly report\n\nsecret-v1");
		const created = await publishRemote({
			base: relay.base,
			root,
			title: "Quarterly report",
			kind: "md",
			note: "first version",
			data: v1Data,
		});
		expect(created.version).toBe(1);
		expect(created.stateSaved).toBe(true);
		expect(created.url).toBe(`${relay.base}/${created.id}#${created.url.split("#")[1]}`);

		const artifact = relay.artifact(created.id)!;
		const sealedV1 = artifact.blobs.get(1)!;
		expect(sealedV1.byteLength).toBe(v1Data.byteLength + 28);
		expect(Buffer.from(sealedV1).includes(Buffer.from(v1Data))).toBe(false);
		const viewerKey = created.url.split("#")[1];
		const decodedKey = new Uint8Array(Buffer.from(viewerKey, "base64url"));
		expect(decodedKey.byteLength).toBe(32);
		expect(await openSealed(sealedV1, decodedKey)).toEqual(v1Data);

		const post = relay.requests.find((entry) => entry.method === "POST")!;
		expect(post.headers["content-type"]).toBe("application/octet-stream");
		expect(post.headers["x-artifact-title"]).toBe("Quarterly report");
		expect(post.headers["x-artifact-kind"]).toBe("md");
		expect(post.headers["x-artifact-note"]).toBe("first version");
		expect(post.headers["x-artifact-write-token"]).toBeUndefined();

		const state = await loadRemoteState(root, relay.base, created.id);
		expect(state).toBeDefined();
		expect(state!.key).toBe(viewerKey);
		expect(state!.writeToken).toBe(artifact.writeToken);
		expect(state!.version).toBe(1);
		const serverDirs = await readdir(join(root, ".remote"));
		expect(serverDirs).toHaveLength(1);
		const stateFile = join(root, ".remote", serverDirs[0], `${created.id}.json`);
		if (process.platform !== "win32") {
			expect((await stat(join(root, ".remote"))).mode & 0o777).toBe(0o700);
			expect((await stat(dirname(stateFile))).mode & 0o777).toBe(0o700);
			expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
		}

		const v2Data = new TextEncoder().encode("<h1>Updated report</h1>");
		const updated = await publishRemote({
			base: relay.base,
			root,
			id: created.id,
			title: "Updated report",
			kind: "html",
			data: v2Data,
		});
		expect(updated.version).toBe(2);
		expect(updated.id).toBe(created.id);
		expect(updated.url.split("#")[1]).toBe(viewerKey);
		const artifactAfter = relay.artifact(created.id)!;
		expect(artifactAfter.versions).toHaveLength(2);
		expect(await openSealed(artifactAfter.blobs.get(2)!, decodedKey)).toEqual(v2Data);
		const put = relay.requests.find((entry) => entry.method === "PUT")!;
		expect(put.headers["x-artifact-write-token"]).toBe(artifact.writeToken);
		expect(put.headers["x-artifact-title"]).toBe("Updated report");
		expect(put.headers["x-artifact-kind"]).toBe("html");
		expect(put.headers["x-artifact-note"]).toBeUndefined();
		const updatedState = await loadRemoteState(root, relay.base, created.id);
		expect(updatedState!.version).toBe(2);
		expect(updatedState!.title).toBe("Updated report");
		expect(updatedState!.writeToken).toBe(artifact.writeToken);

		const otherBase = "https://other.example/a";
		const otherRoot = await tempRoot();
		try {
			await expect(
				publishRemote({
					base: otherBase,
					root: otherRoot,
					id: created.id,
					title: "Hijack",
					kind: "md",
					data: new TextEncoder().encode("nope"),
				}),
			).rejects.toThrow(/not owned by this installation/);
		} finally {
			await rm(otherRoot, { recursive: true, force: true });
		}
	} finally {
		relay.stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("getRemoteArtifact decrypts viewer links, versions, holes, and caches files privately", async () => {
	const relay = await new FakeRelay().start();
	const ownerRoot = await tempRoot();
	const readerRoot = await tempRoot();
	try {
		const v1Data = new TextEncoder().encode("# Version one");
		const created = await publishRemote({
			base: relay.base,
			root: ownerRoot,
			title: "History",
			kind: "md",
			data: v1Data,
		});
		const v2Data = new TextEncoder().encode("# Version two");
		await publishRemote({
			base: relay.base,
			root: ownerRoot,
			id: created.id,
			title: "History",
			kind: "md",
			data: v2Data,
		});
		const v3Data = new TextEncoder().encode("# Version three");
		await publishRemote({
			base: relay.base,
			root: ownerRoot,
			id: created.id,
			title: "History",
			kind: "md",
			data: v3Data,
		});
		await relay.deleteVersion(created.id, 2);

		const latest = await getRemoteArtifact({ base: relay.base, root: readerRoot, link: created.url });
		expect(latest.manifest.versions.map((entry) => entry.version)).toEqual([1, 3]);
		expect(latest.version.version).toBe(3);
		expect(latest.bytes).toEqual(v3Data);
		expect(await readFile(latest.path)).toEqual(Buffer.from(v3Data));
		if (process.platform !== "win32") {
			expect((await stat(latest.path)).mode & 0o777).toBe(0o600);
			expect((await stat(dirname(latest.path))).mode & 0o777).toBe(0o700);
		}

		const versionLink = new URL(created.url);
		versionLink.pathname = `${versionLink.pathname}/v/1`;
		const explicit = await getRemoteArtifact({
			base: relay.base,
			root: readerRoot,
			link: versionLink.toString(),
		});
		expect(explicit.version.version).toBe(1);
		expect(explicit.bytes).toEqual(v1Data);

		const byId = await getRemoteArtifact({ base: relay.base, root: ownerRoot, id: created.id, version: 1 });
		expect(byId.bytes).toEqual(v1Data);
		await expect(
			getRemoteArtifact({ base: relay.base, root: ownerRoot, id: created.id, version: 2 }),
		).rejects.toThrow(/has no version 2/);
	} finally {
		relay.stop();
		await rm(ownerRoot, { recursive: true, force: true });
		await rm(readerRoot, { recursive: true, force: true });
	}
});

test("publishRemote reports the underlying request error instead of masking it", async () => {
	const root = await tempRoot();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => {
		throw new Error("getaddrinfo ENOTFOUND relay.example");
	}) as typeof fetch;
	try {
		let caught: unknown;
		try {
			await publishRemote({
				base: "https://relay.example/a",
				root,
				title: "Report",
				kind: "md",
				data: new TextEncoder().encode("# Report"),
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toBe("artifact relay request failed: getaddrinfo ENOTFOUND relay.example");
		expect(String(caught)).not.toContain("errMessage is not defined");
	} finally {
		globalThis.fetch = originalFetch;
		await rm(root, { recursive: true, force: true });
	}
});

test("publishRemote encodes non-ASCII titles and notes and round-trips UTF-8 metadata", async () => {
	const relay = await new FakeRelay().start();
	const ownerRoot = await tempRoot();
	const readerRoot = await tempRoot();
	try {
		const title = "季度报告";
		const note = "café — v1";
		const data = new TextEncoder().encode("# Report");
		const created = await publishRemote({
			base: relay.base,
			root: ownerRoot,
			title,
			kind: "md",
			note,
			data,
		});
		const post = relay.requests.find((entry) => entry.method === "POST")!;
		expect(post.headers["x-artifact-title"]).toBe(`UTF-8''${encodeURIComponent(title)}`);
		expect(post.headers["x-artifact-note"]).toBe(`UTF-8''${encodeURIComponent(note)}`);
		expect(relay.artifact(created.id)!.title).toBe(title);
		expect(relay.artifact(created.id)!.versions[0].note).toBe(note);
		const fetched = await getRemoteArtifact({ base: relay.base, root: readerRoot, link: created.url });
		expect(fetched.manifest.title).toBe(title);
		expect(fetched.version.title).toBe(title);
		expect(fetched.version.note).toBe(note);

		const updatedTitle = "季度报告 v2";
		const updatedNote = "café — v2";
		await publishRemote({
			base: relay.base,
			root: ownerRoot,
			id: created.id,
			title: updatedTitle,
			kind: "md",
			note: updatedNote,
			data: new TextEncoder().encode("# Updated"),
		});
		const put = relay.requests.find((entry) => entry.method === "PUT")!;
		expect(put.headers["x-artifact-title"]).toBe(`UTF-8''${encodeURIComponent(updatedTitle)}`);
		expect(put.headers["x-artifact-note"]).toBe(`UTF-8''${encodeURIComponent(updatedNote)}`);
		const latest = await getRemoteArtifact({ base: relay.base, root: readerRoot, link: created.url });
		expect(latest.manifest.title).toBe(updatedTitle);
		expect(latest.version.title).toBe(updatedTitle);
		expect(latest.version.note).toBe(updatedNote);
	} finally {
		relay.stop();
		await rm(ownerRoot, { recursive: true, force: true });
		await rm(readerRoot, { recursive: true, force: true });
	}
});

test("publishRemote rejects control characters in title and note headers", async () => {
	const relay = await new FakeRelay().start();
	const root = await tempRoot();
	try {
		const before = relay.requests.length;
		const data = new TextEncoder().encode("# Report");
		await expect(
			publishRemote({ base: relay.base, root, title: "Report\nInjected", kind: "md", data }),
		).rejects.toThrow(/title contains control characters.*X-Artifact-Title/);
		await expect(
			publishRemote({ base: relay.base, root, title: "Report", kind: "md", note: "note\r\nInjected", data }),
		).rejects.toThrow(/note contains control characters.*X-Artifact-Note/);
		await expect(
			publishRemote({ base: relay.base, root, title: "Report\x7f", kind: "md", data }),
		).rejects.toThrow(/title contains control characters.*X-Artifact-Title/);
		expect(relay.requests.length).toBe(before);
	} finally {
		relay.stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("getRemoteArtifact rejects foreign links, wrong keys, and missing local state", async () => {
	const relay = await new FakeRelay().start();
	const ownerRoot = await tempRoot();
	const readerRoot = await tempRoot();
	try {
		const data = new TextEncoder().encode("# Private");
		const created = await publishRemote({
			base: relay.base,
			root: ownerRoot,
			title: "Private",
			kind: "md",
			data,
		});
		const key = created.url.split("#")[1];
		await expect(
			getRemoteArtifact({ base: relay.base, root: readerRoot, id: created.id }),
		).rejects.toThrow(/no local key/);

		const wrongKey = randomBytes(32).toString("base64url");
		const shareBase = relay.base.replace(/\/a$/, "/s");
		const badLinks: Array<[string, RegExp]> = [
			[`https://evil.example/a/${created.id}#${key}`, /configured relay origin/],
			[`${shareBase}/${created.id}#${key}`, /outside the configured \/a endpoint/],
			[`${relay.base}/${created.id}/extra#${key}`, /invalid path/],
			[`${relay.base}/${created.id}#abc`, /32 or 48 bytes/],
			[`${relay.base}/${created.id}#${wrongKey}`, /decryption failed/],
		];
		for (const [link, pattern] of badLinks) {
			await expect(
				getRemoteArtifact({ base: relay.base, root: readerRoot, link }),
			).rejects.toThrow(pattern);
		}
	} finally {
		relay.stop();
		await rm(ownerRoot, { recursive: true, force: true });
		await rm(readerRoot, { recursive: true, force: true });
	}
});

test("deleteRemoteArtifact deletes artifacts and versions with local cleanup and clear errors", async () => {
	const relay = await new FakeRelay().start();
	const root = await tempRoot();
	const foreignRoot = await tempRoot();
	try {
		const data = (text: string) => new TextEncoder().encode(text);
		const created = await publishRemote({
			base: relay.base,
			root,
			title: "Deletable",
			kind: "md",
			data: data("# v1"),
		});
		const id = created.id;
		await publishRemote({ base: relay.base, root, id, title: "Deletable", kind: "md", data: data("# v2") });
		await publishRemote({ base: relay.base, root, id, title: "Deletable", kind: "md", data: data("# v3") });

		await expect(
			deleteRemoteArtifact({ base: relay.base, root: foreignRoot, id }),
		).rejects.toThrow(/not owned by this installation/);
		expect(relay.artifact(id)).toBeDefined();

		const beforeInvalid = relay.requests.length;
		for (const version of [0, -1, 1.5]) {
			await expect(
				deleteRemoteArtifact({ base: relay.base, root, id, version }),
			).rejects.toThrow(/invalid version/);
		}
		expect(relay.requests.length).toBe(beforeInvalid);

		const cachedV1 = await getRemoteArtifact({ base: relay.base, root, id, version: 1 });
		const cachedV2 = await getRemoteArtifact({ base: relay.base, root, id, version: 2 });
		const cachedV3 = await getRemoteArtifact({ base: relay.base, root, id, version: 3 });
		const cacheDir = dirname(cachedV1.path);

		const artifact = relay.artifact(id)!;
		const savedToken = artifact.writeToken;
		artifact.writeToken = randomBytes(16).toString("base64url");
		await expect(
			deleteRemoteArtifact({ base: relay.base, root, id, version: 1 }),
		).rejects.toThrow(/HTTP 403/);
		expect(await loadRemoteState(root, relay.base, id)).toBeDefined();
		expect(await readFile(cachedV1.path)).toEqual(Buffer.from("# v1"));
		artifact.writeToken = savedToken;

		await expect(
			deleteRemoteArtifact({ base: relay.base, root, id, version: 99 }),
		).rejects.toThrow(/HTTP 404/);
		expect((await loadRemoteState(root, relay.base, id))!.version).toBe(3);

		const deletedV1 = await deleteRemoteArtifact({ base: relay.base, root, id, version: 1 });
		expect(deletedV1).toEqual({ id, version: 1 });
		expect(relay.artifact(id)!.versions.map((entry) => entry.version)).toEqual([2, 3]);
		await expect(readFile(cachedV1.path)).rejects.toThrow();
		expect(await readFile(cachedV2.path)).toEqual(Buffer.from("# v2"));
		expect(await readFile(cachedV3.path)).toEqual(Buffer.from("# v3"));
		expect((await loadRemoteState(root, relay.base, id))!.version).toBe(3);
		expect((await readdir(cacheDir)).sort()).toEqual(["v2.md", "v3.md"]);

		const deletedV3 = await deleteRemoteArtifact({ base: relay.base, root, id, version: 3 });
		expect(deletedV3).toEqual({ id, version: 3 });
		expect(relay.artifact(id)!.versions.map((entry) => entry.version)).toEqual([2]);
		await expect(readFile(cachedV3.path)).rejects.toThrow();
		expect(await readFile(cachedV2.path)).toEqual(Buffer.from("# v2"));
		const stateAfterLatest = await loadRemoteState(root, relay.base, id);
		expect(stateAfterLatest).toBeDefined();
		expect(stateAfterLatest!.version).toBe(2);

		await expect(
			deleteRemoteArtifact({ base: relay.base, root, id, version: 2 }),
		).rejects.toThrow(/HTTP 409/);
		expect(await loadRemoteState(root, relay.base, id)).toBeDefined();
		expect(await readFile(cachedV2.path)).toEqual(Buffer.from("# v2"));

		const deleted = await deleteRemoteArtifact({ base: relay.base, root, id });
		expect(deleted).toEqual({ id });
		expect(relay.artifact(id)).toBeUndefined();
		expect(await loadRemoteState(root, relay.base, id)).toBeUndefined();
		await expect(readdir(cacheDir)).rejects.toThrow();
		await expect(readdir(join(root, ".remote-cache"))).resolves.toHaveLength(1);

		await expect(
			deleteRemoteArtifact({ base: relay.base, root, id }),
		).rejects.toThrow(/not owned by this installation/);

		const second = await publishRemote({
			base: relay.base,
			root,
			title: "Gone remotely",
			kind: "md",
			data: data("# gone"),
		});
		const secondState = await loadRemoteState(root, relay.base, second.id);
		const removed = await fetch(`${relay.base}/${second.id}`, {
			method: "DELETE",
			headers: { "X-Artifact-Write-Token": secondState!.writeToken },
		});
		expect(removed.status).toBe(204);
		await expect(
			deleteRemoteArtifact({ base: relay.base, root, id: second.id }),
		).rejects.toThrow(/HTTP 404/);
		expect(await loadRemoteState(root, relay.base, second.id)).toBeDefined();
	} finally {
		relay.stop();
		await rm(root, { recursive: true, force: true });
		await rm(foreignRoot, { recursive: true, force: true });
	}
});
