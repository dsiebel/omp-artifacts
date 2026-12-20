import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRelay } from "./helpers/fake-relay";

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
const { relayBase } = extensionModule.__internals;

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
