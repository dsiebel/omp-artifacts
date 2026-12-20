import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRelay } from "./helpers/fake-relay";
import { makeZip, readZip } from "./helpers/zip";

interface ConfigEntry {
	configured: boolean;
	value: string;
}

interface ToolResult {
	isError?: boolean;
	content: Array<{ type: string; text: string }>;
	details?: {
		id?: string;
		version?: number;
		kind?: string;
		bytes?: number;
		url?: string;
		writeTokenSaved?: boolean;
		count?: number;
		nextCursor?: string;
		path?: string;
	};
}

interface RegisteredTool {
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	): Promise<ToolResult>;
}

interface RegisteredCommand {
	handler(args: string, ctx: unknown): Promise<void>;
}

const settings = new Map<string, ConfigEntry>();
mock.module("@oh-my-pi/pi-coding-agent/config/registry", () => ({
	lookup: (key: string) => {
		const entry = settings.get(key);
		if (!entry) return undefined;
		return { isConfigured: () => entry.configured, get: () => entry.value };
	},
}));

const root = await mkdtemp(join(tmpdir(), "omp-artifacts-extension-"));
process.env.OMP_ARTIFACTS_DIR = root;
delete process.env.OMP_ARTIFACTS_REMOTE_URL;
// Static import would run before mock.module and OMP_ARTIFACTS_DIR setup, baking in the host defaults.
const extensionModule = await import("../src/index.ts");
const artifactsExtension = extensionModule.default;
const { relayBase, publishCore } = extensionModule.__internals;

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
	settings.clear();
	delete process.env.OMP_ARTIFACTS_REMOTE_URL;
});

function makeField() {
	const field: Record<string, unknown> = {};
	field.optional = () => field;
	return field;
}

function captureExtension() {
	const calls: { tool?: RegisteredTool; command?: RegisteredCommand } = {};
	const pi = {
		pi: { settings: {} },
		setLabel() {},
		zod: {
			string: makeField,
			boolean: makeField,
			number: makeField,
			object: (shape: unknown) => shape,
		},
		registerTool(def: RegisteredTool) {
			calls.tool = def;
		},
		registerCommand(name: string, def: RegisteredCommand) {
			if (name === "artifact") calls.command = def;
		},
	} as unknown as Parameters<typeof artifactsExtension>[0];
	artifactsExtension(pi);
	if (!calls.tool || !calls.command) throw new Error("extension did not register its tool and command");
	return { pi, tool: calls.tool, command: calls.command };
}

function makeCtx(cwd: string, mode = "non-tui") {
	const notices: string[] = [];
	return {
		notices,
		ctx: { cwd, mode, ui: { notify: (message: string) => notices.push(message) } },
	};
}

async function runTool(tool: RegisteredTool, params: Record<string, unknown>, ctx: unknown = makeCtx(root).ctx) {
	return tool.execute("test-call", params, undefined, undefined, ctx);
}

test("relay config resolves env, then share.serverUrl, then collab.relayUrl", async () => {
	const { pi, tool } = captureExtension();
	process.env.OMP_ARTIFACTS_REMOTE_URL = "https://env.example/a";
	settings.set("share.serverUrl", { configured: true, value: "https://share.example/s" });
	settings.set("collab.relayUrl", { configured: true, value: "wss://collab.example" });
	expect(relayBase(pi)).toBe("https://env.example/a");

	delete process.env.OMP_ARTIFACTS_REMOTE_URL;
	expect(relayBase(pi)).toBe("https://share.example/a");

	settings.set("share.serverUrl", { configured: false, value: "https://ignored.example/s" });
	expect(relayBase(pi)).toBe("https://collab.example/a");

	settings.set("collab.relayUrl", { configured: false, value: "wss://ignored.example" });
	expect(relayBase(pi)).toBeUndefined();

	const result = await runTool(tool, {
		action: "publish",
		title: "No relay",
		content: "text",
	});
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toContain("No artifact relay configured");
	expect(result.content[0].text).toContain("share.serverUrl");
});

test("artifacts tool publishes, updates, lists, and gets through the configured relay", async () => {
	const relay = await new FakeRelay().start();
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();

		const first = await runTool(tool, {
			action: "publish",
			title: "Report",
			kind: "md",
			content: "# Hello\n\nfirst body",
			note: "initial",
		});
		expect(first.isError).toBeUndefined();
		const details = first.details!;
		const id = details.id!;
		expect(id).toMatch(/^[A-Za-z0-9_-]{10,64}$/);
		expect(details).toMatchObject({ version: 1, kind: "md", writeTokenSaved: true });
		expect(details.bytes).toBe(19);
		expect(first.content[0].text).toContain(`Remote ID: ${id}`);
		expect(first.content[0].text).toContain("Viewer:");
		expect(details.url).toBe(`${relay.base}/${id}#${details.url!.split("#")[1]}`);

		const second = await runTool(tool, {
			action: "publish",
			title: "Report",
			kind: "md",
			content: "# Hello\n\nsecond body",
			id,
		});
		expect(second.isError).toBeUndefined();
		expect(second.details).toMatchObject({ id, version: 2, kind: "md" });
		expect(relay.artifact(id)!.versions).toHaveLength(2);

		const other = await runTool(tool, {
			action: "publish",
			title: "Other",
			kind: "txt",
			content: "other artifact",
		});
		expect(other.isError).toBeUndefined();
		const otherId = other.details!.id!;

		const pageOne = await runTool(tool, { action: "list", limit: 1 });
		expect(pageOne.isError).toBeUndefined();
		expect(pageOne.details!.count).toBe(1);
		expect(pageOne.details!.nextCursor).not.toBe("");
		expect(pageOne.content[0].text).toContain("Next cursor:");
		const pageTwo = await runTool(tool, { action: "list", limit: 1, cursor: pageOne.details!.nextCursor });
		expect(pageTwo.isError).toBeUndefined();
		expect(pageTwo.details!.count).toBe(1);
		const listedIds = `${pageOne.content[0].text}\n${pageTwo.content[0].text}`;
		expect(listedIds).toContain(id);
		expect(listedIds).toContain(otherId);
		expect(listedIds).toContain("[md] v2");
		expect(listedIds).toContain("[txt] v1");

		const latest = await runTool(tool, { action: "get", id });
		expect(latest.isError).toBeUndefined();
		expect(latest.details).toMatchObject({ id, version: 2 });
		expect(latest.content[0].text).toContain('"Report" md v2');
		expect(latest.content[0].text).toContain("# Hello\n\nsecond body");
		expect(await readFile(latest.details!.path!, "utf8")).toBe("# Hello\n\nsecond body");

		const older = await runTool(tool, { action: "get", id, version: 1 });
		expect(older.isError).toBeUndefined();
		expect(older.content[0].text).toContain('"Report" md v1');
		expect(older.content[0].text).toContain("— initial");
		expect(older.content[0].text).toContain("# Hello\n\nfirst body");
		expect(await readFile(older.details!.path!, "utf8")).toBe("# Hello\n\nfirst body");

		const viaLink = await runTool(tool, { action: "get", link: details.url!, version: 1 });
		expect(viaLink.isError).toBeUndefined();
		expect(viaLink.content[0].text).toContain("# Hello\n\nfirst body");
	} finally {
		relay.stop();
	}
});

test("artifacts tool publishes non-ASCII titles and notes", async () => {
	const relay = await new FakeRelay().start();
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const result = await runTool(tool, {
			action: "publish",
			title: "季度报告",
			kind: "md",
			content: "# 季度报告",
			note: "café — 初版",
		});
		expect(result.isError).toBeUndefined();
		const id = result.details!.id!;
		expect(result.content[0].text).toContain('Published "季度报告" v1');
		expect(relay.artifact(id)!.title).toBe("季度报告");
		expect(relay.artifact(id)!.versions[0].note).toBe("café — 初版");

		const fetched = await runTool(tool, { action: "get", id });
		expect(fetched.isError).toBeUndefined();
		expect(fetched.content[0].text).toContain('"季度报告" md v1');
		expect(fetched.content[0].text).toContain("— café — 初版");
	} finally {
		relay.stop();
	}
});

test("artifacts tool validation errors do not contact the relay", async () => {
	const relay = await new FakeRelay().start();
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const before = relay.requests.length;
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ action: "publish", title: "x", content: "a", source: "b" }, /exactly one of/],
			[{ action: "publish", title: "x", content: "a", kind: "exe" }, /unknown kind/],
			[{ action: "publish", title: "x", content: "a", kind: "png" }, /requires `source`/],
			[{ action: "publish", title: "x", content: "a", update: true }, /updates require/],
			[{ action: "publish", title: "x\nInjected", content: "a" }, /title contains control characters/],
			[{ action: "get" }, /requires an id/],
			[{ action: "get", id: "aaaaaaaaaaaaaaaa", version: 0 }, /invalid version/],
			[{ action: "nope" }, /unknown action/],
		];
		for (const [params, pattern] of cases) {
			const result = await runTool(tool, params);
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toMatch(pattern);
		}
		expect(relay.requests.length).toBe(before);
	} finally {
		relay.stop();
	}
});

test("/artifact command publishes a quoted file path, lists it, and reports the viewer URL", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-cwd-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { command } = captureExtension();
		const sourcePath = join(workspace, "notes with spaces.md");
		await writeFile(sourcePath, "# From file\n\nbody");
		const { ctx, notices } = makeCtx(workspace);
		await command.handler(`"${sourcePath}" --title "File Report" --kind md --note "from command"`, ctx);

		expect(notices).toHaveLength(1);
		const published = notices[0];
		expect(published).toContain('Published "File Report" v1 (md, 17 B)');
		const id = /Remote ID: (\S+)/.exec(published)?.[1];
		expect(id).toBeDefined();
		const url = /Viewer: (\S+)/.exec(published)?.[1];
		expect(url).toBe(`${relay.base}/${id}#${url!.split("#")[1]}`);
		const artifact = relay.artifact(id!)!;
		expect(artifact.title).toBe("File Report");
		expect(artifact.kind).toBe("md");
		expect(artifact.versions[0].note).toBe("from command");
		const post = relay.requests.find((entry) => entry.method === "POST")!;
		expect(Buffer.from(post.body!).includes(Buffer.from("# From file\n\nbody"))).toBe(false);

		await command.handler("list", ctx);
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain(id!);
		expect(notices[1]).toContain('"File Report"');
		expect(notices[1]).toContain("[md] v1");

		await command.handler(`open ${id}`, ctx);
		expect(notices).toHaveLength(3);
		expect(notices[2]).toContain(`${relay.base}/${id}`);
		expect(notices[2]).toContain("#");
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});

test("artifacts tool deletes versions and whole artifacts with validation", async () => {
	const relay = await new FakeRelay().start();
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const first = await runTool(tool, {
			action: "publish",
			title: "Deletable",
			kind: "md",
			content: "# v1",
		});
		expect(first.isError).toBeUndefined();
		const id = first.details!.id!;
		const second = await runTool(tool, {
			action: "publish",
			title: "Deletable",
			kind: "md",
			content: "# v2",
			id,
		});
		expect(second.isError).toBeUndefined();
		expect(second.details).toMatchObject({ id, version: 2 });

		const cached = await runTool(tool, { action: "get", id, version: 1 });
		expect(cached.isError).toBeUndefined();
		const cachedPath = cached.details!.path!;

		const missingId = await runTool(tool, { action: "delete" });
		expect(missingId.isError).toBe(true);
		expect(missingId.content[0].text).toMatch(/delete requires an artifact `id`/);
		const badVersion = await runTool(tool, { action: "delete", id, version: 0 });
		expect(badVersion.isError).toBe(true);
		expect(badVersion.content[0].text).toMatch(/invalid version/);

		const deletedVersion = await runTool(tool, { action: "delete", id, version: 1 });
		expect(deletedVersion.isError).toBeUndefined();
		expect(deletedVersion.content[0].text).toBe(`Deleted remote artifact version v1 ${id}`);
		expect(deletedVersion.details).toEqual({ id, version: 1 });
		expect(relay.artifact(id)!.versions.map((entry) => entry.version)).toEqual([2]);
		await expect(readFile(cachedPath)).rejects.toThrow();

		const deleted = await runTool(tool, { action: "delete", id });
		expect(deleted.isError).toBeUndefined();
		expect(deleted.content[0].text).toBe(`Deleted remote artifact ${id}`);
		expect(deleted.details).toEqual({ id });
		expect(relay.artifact(id)).toBeUndefined();

		const again = await runTool(tool, { action: "delete", id });
		expect(again.isError).toBe(true);
		expect(again.content[0].text).toMatch(/not owned by this installation/);
	} finally {
		relay.stop();
	}
});

test("/artifact delete removes versions and artifacts and reports errors", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-delete-cwd-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool, command } = captureExtension();
		const sourcePath = join(workspace, "report.md");
		await writeFile(sourcePath, "# v1");
		const { ctx, notices } = makeCtx(workspace);
		await command.handler(`"${sourcePath}" --title "Command Delete"`, ctx);
		const id = /Remote ID: (\S+)/.exec(notices[0])?.[1];
		expect(id).toBeDefined();
		await command.handler(`"${sourcePath}" --title "Command Delete" --id ${id}`, ctx);
		expect(notices).toHaveLength(2);

		const cached = await runTool(tool, { action: "get", id, version: 1 });
		expect(cached.isError).toBeUndefined();
		const cachedPath = cached.details!.path!;

		await command.handler("delete", ctx);
		expect(notices[notices.length - 1]).toMatch(/requires an artifact id/);
		await command.handler(`delete ${id} --version 0`, ctx);
		expect(notices[notices.length - 1]).toMatch(/invalid version/);
		await command.handler(`delete ${id} --version`, ctx);
		expect(notices[notices.length - 1]).toMatch(/invalid version/);

		await command.handler(`delete ${id} --version 1`, ctx);
		expect(notices[notices.length - 1]).toBe(`Deleted remote artifact version v1 ${id}`);
		expect(relay.artifact(id)!.versions.map((entry) => entry.version)).toEqual([2]);
		await expect(readFile(cachedPath)).rejects.toThrow();

		await command.handler(`delete ${id}`, ctx);
		expect(notices[notices.length - 1]).toBe(`Deleted remote artifact ${id}`);
		expect(relay.artifact(id)).toBeUndefined();
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});


async function decryptSealed(sealed: Uint8Array, rawKey: Uint8Array): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
	return new Uint8Array(
		await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)),
	);
}

async function makeSiteDir(parent: string, name: string): Promise<string> {
	const dir = join(parent, name);
	await mkdir(join(dir, "assets"), { recursive: true });
	await mkdir(join(dir, "docs"), { recursive: true });
	await writeFile(join(dir, "index.html"), "<h1>Root</h1>");
	await writeFile(join(dir, "docs", "study.html"), '<a href="../index.html">Back</a>');
	await writeFile(join(dir, "assets", "style.css"), "body{color:#222}");
	await writeFile(join(dir, "assets", "logo.bin"), Buffer.from([1, 2, 3, 4, 5]));
	return dir;
}

test("publishCore bundles a directory with sorted zip entries and defaults to kind zip", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-zip-core-"));
	try {
		const dir = await makeSiteDir(workspace, "site");
		const out = await publishCore({ title: "Core Site", source: dir }, makeCtx(workspace).ctx, relay.base);
		expect(out.details).toMatchObject({ kind: "zip", version: 1 });
		const artifact = relay.artifact(out.id)!;
		expect(artifact.kind).toBe("zip");
		const post = relay.requests.find((entry) => entry.method === "POST")!;
		expect(post.headers["x-artifact-kind"]).toBe("zip");
		const zipBytes = await decryptSealed(post.body!, new Uint8Array(Buffer.from(out.url.split("#")[1], "base64url")));
		expect(zipBytes.byteLength).toBe(out.details.bytes);
		const entries = readZip(zipBytes);
		expect(entries.map((entry) => entry.path)).toEqual([
			"assets/logo.bin",
			"assets/style.css",
			"docs/study.html",
			"index.html",
		]);
		expect(entries.every((entry) => (entry.flags & 0x0800) !== 0)).toBe(true);
		expect(new TextDecoder().decode(entries.find((entry) => entry.path === "index.html")!.data)).toBe("<h1>Root</h1>");
		expect(new TextDecoder().decode(entries.find((entry) => entry.path === "docs/study.html")!.data)).toContain(
			'../index.html',
		);
		expect(entries.find((entry) => entry.path === "assets/logo.bin")!.data).toEqual(
			new Uint8Array([1, 2, 3, 4, 5]),
		);
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});

test("artifacts tool publishes a directory as zip and get caches the bundle with .zip extension", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-zip-tool-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const dir = await makeSiteDir(workspace, "tool-site");
		const result = await runTool(tool, { action: "publish", title: "Tool Site", source: dir });
		expect(result.isError).toBeUndefined();
		expect(result.details).toMatchObject({ kind: "zip", version: 1 });
		const id = result.details!.id!;
		expect(result.content[0].text).toContain("(zip,");
		expect(relay.artifact(id)!.kind).toBe("zip");
		const post = relay.requests.find((entry) => entry.method === "POST")!;
		const zipBytes = await decryptSealed(post.body!, new Uint8Array(Buffer.from(result.details!.url!.split("#")[1], "base64url")));
		expect(readZip(zipBytes).map((entry) => entry.path)).toContain("index.html");

		const got = await runTool(tool, { action: "get", id });
		expect(got.isError).toBeUndefined();
		expect(got.content[0].text).toContain("(binary zip)");
		expect(got.details!.path!.endsWith(".zip")).toBe(true);
		expect(await readFile(got.details!.path!)).toEqual(Buffer.from(zipBytes));
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});

test("/artifact command publishes a directory with explicit kind zip", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-zip-command-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { command } = captureExtension();
		const dir = await makeSiteDir(workspace, "command-site");
		const { ctx, notices } = makeCtx(workspace);
		await command.handler(`"${dir}" --title "Command Site" --kind zip`, ctx);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain('Published "Command Site" v1 (zip,');
		const id = /Remote ID: (\S+)/.exec(notices[0])?.[1];
		expect(id).toBeDefined();
		expect(relay.artifact(id!)!.kind).toBe("zip");
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});

test("directory publishing rejects missing index, non-zip kinds, symlinks, inline content, and excess entries", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-zip-errors-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const before = relay.requests.length;

		const noIndex = join(workspace, "no-index");
		await mkdir(noIndex);
		await writeFile(join(noIndex, "page.html"), "<h1>No index</h1>");
		const missing = await runTool(tool, { action: "publish", title: "Missing", source: noIndex });
		expect(missing.isError).toBe(true);
		expect(missing.content[0].text).toContain("root index.html");

		const site = await makeSiteDir(workspace, "site");
		const wrongKind = await runTool(tool, { action: "publish", title: "Wrong", source: site, kind: "md" });
		expect(wrongKind.isError).toBe(true);
		expect(wrongKind.content[0].text).toContain('kind "zip"');

		const inline = await runTool(tool, { action: "publish", title: "Inline", content: "hello", kind: "zip" });
		expect(inline.isError).toBe(true);
		expect(inline.content[0].text).toMatch(/requires `source`/);

		if (process.platform !== "win32") {
			const linked = join(workspace, "linked");
			await mkdir(linked);
			await writeFile(join(linked, "index.html"), "<h1>Root</h1>");
			await symlink(join(site, "index.html"), join(linked, "linked.html"));
			const symlinkResult = await runTool(tool, { action: "publish", title: "Link", source: linked });
			expect(symlinkResult.isError).toBe(true);
			expect(symlinkResult.content[0].text).toContain("symlink");
		}

		const tooMany = join(workspace, "too-many");
		await mkdir(tooMany);
		await writeFile(join(tooMany, "index.html"), "<h1>Root</h1>");
		for (let i = 0; i < 2000; i++) {
			await writeFile(join(tooMany, `f${String(i).padStart(4, "0")}.txt`), "x");
		}
		const limit = await runTool(tool, { action: "publish", title: "Too Many", source: tooMany });
		expect(limit.isError).toBe(true);
		expect(limit.content[0].text).toContain("maximum of 2000 files");

		expect(relay.requests.length).toBe(before);
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});

test("a plain .zip file source publishes as-is with auto or explicit zip kind", async () => {
	const relay = await new FakeRelay().start();
	const workspace = await mkdtemp(join(tmpdir(), "omp-artifacts-zip-file-"));
	try {
		process.env.OMP_ARTIFACTS_REMOTE_URL = relay.base;
		const { tool } = captureExtension();
		const zipBytes = makeZip([{ path: "index.html", data: "<h1>Raw Zip</h1>", method: 8 }]);
		const path = join(workspace, "bundle.zip");
		await writeFile(path, zipBytes);

		const auto = await runTool(tool, { action: "publish", title: "Auto Zip", source: path });
		expect(auto.isError).toBeUndefined();
		expect(auto.details).toMatchObject({ kind: "zip", version: 1 });
		const explicit = await runTool(tool, { action: "publish", title: "Explicit Zip", source: path, kind: "zip" });
		expect(explicit.isError).toBeUndefined();
		expect(explicit.details).toMatchObject({ kind: "zip", version: 1 });

		for (const result of [auto, explicit]) {
			const id = result.details!.id!;
			const got = await runTool(tool, { action: "get", id });
			expect(got.isError).toBeUndefined();
			expect(await readFile(got.details!.path!)).toEqual(Buffer.from(zipBytes));
		}
	} finally {
		relay.stop();
		await rm(workspace, { recursive: true, force: true });
	}
});
