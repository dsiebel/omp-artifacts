import { readFile } from "node:fs/promises";
import { join } from "node:path";

export class FakeNode {
	tag: string;
	children: FakeNode[] = [];
	attrs: Record<string, string> = {};
	className = "";
	hidden = false;
	id = "";
	href = "";
	download = "";
	title = "";
	srcdoc = "";
	contentWindow: unknown = null;
	open = true;
	value = "";
	rel = "";
	style: Record<string, string> = {};
	private ownText = "";
	private listeners = new Map<string, Array<(event?: unknown) => void>>();
	private parent: FakeNode | null = null;
	readonly classList = {
		add: (name: string) => {
			const tokens = new Set(this.className.split(/\s+/).filter(Boolean));
			tokens.add(name);
			this.className = [...tokens].join(" ");
		},
	};

	constructor(tag: string, text?: string) {
		this.tag = tag;
		if (text !== undefined) this.ownText = text;
	}

	set textContent(value: string) {
		this.ownText = value;
		this.children = [];
	}

	get textContent(): string {
		return this.ownText + this.children.map((child) => child.textContent).join("");
	}

	appendChild(child: FakeNode): FakeNode {
		child.parent = this;
		this.children.push(child);
		return child;
	}

	replaceChildren(...nodes: FakeNode[]): void {
		this.children = [];
		this.ownText = "";
		for (const node of nodes) this.appendChild(node);
	}

	setAttribute(name: string, value: string): void {
		this.attrs[name] = value;
	}

	addEventListener(type: string, listener: (event?: unknown) => void): void {
		const existing = this.listeners.get(type) ?? [];
		existing.push(listener);
		this.listeners.set(type, existing);
	}

	click(event?: unknown): void {
		for (const listener of this.listeners.get("click") ?? []) listener(event);
	}

	contains(node: FakeNode | null): boolean {
		return this === node || this.children.some((child) => child.contains(node));
	}
}

export class FakeDocument {
	title = "";
	readonly nodes = new Map<string, FakeNode>();
	private readonly templates: Record<string, Partial<FakeNode>> = {
		status: { className: "status" },
		kind: { hidden: true },
		raw: { hidden: true },
		source: { hidden: true },
	};

	constructor(ids: string[]) {
		for (const id of ids) {
			const node = new FakeNode("div");
			node.id = id;
			Object.assign(node, this.templates[id] ?? {});
			this.nodes.set(id, node);
		}
	}

	getElementById(id: string): FakeNode | null {
		return this.nodes.get(id) ?? null;
	}

	createElement(tag: string): FakeNode {
		const node = new FakeNode(tag);
		if (tag.toLowerCase() === "iframe") node.contentWindow = { iframe: node };
		return node;
	}

	createTextNode(text: string): FakeNode {
		return new FakeNode("#text", text);
	}

	addEventListener(): void {}
	querySelectorAll(): FakeNode[] {
		return [];
	}
}

export class FakeWindow {
	private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

	matchMedia(): { matches: boolean; addEventListener(): void } {
		return { matches: true, addEventListener() {} };
	}

	addEventListener(type: string, listener: (event?: unknown) => void): void {
		const existing = this.listeners.get(type) ?? [];
		existing.push(listener);
		this.listeners.set(type, existing);
	}

	dispatchMessage(data: unknown, source: unknown, origin = "null"): void {
		for (const listener of [...(this.listeners.get("message") ?? [])]) {
			listener({ data, source, origin });
		}
	}
}

export interface ViewerFixture {
	pathname: string;
	hash: string;
	manifest: unknown;
	raw: Record<string, Uint8Array>;
}

export interface ViewerResult {
	document: FakeDocument;
	nodes: Record<string, FakeNode>;
	fetches: string[];
	window: FakeWindow;
	blobs: Map<string, Blob>;
}

const VIEWER_IDS = [
	"status",
	"content",
	"source",
	"title",
	"kind",
	"menu",
	"version-label",
	"versions",
	"raw",
	"copy",
	"info",
];

export async function runViewer(fixture: ViewerFixture): Promise<ViewerResult> {
	const document = new FakeDocument(VIEWER_IDS);
	const nodes = Object.fromEntries(VIEWER_IDS.map((id) => [id, document.nodes.get(id)!]));
	const location = {
		pathname: fixture.pathname,
		hash: fixture.hash,
		href: `https://relay.example${fixture.pathname}${fixture.hash}`,
	};
	const window = new FakeWindow();
	const navigator = { clipboard: { writeText: async () => {} } };
	const fetches: string[] = [];
	const fetchStub = async (input: string | URL | Request): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		fetches.push(url);
		if (url.endsWith("/meta")) {
			return new Response(JSON.stringify(fixture.manifest), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		const raw = fixture.raw[url];
		if (!raw) return new Response("not found", { status: 404 });
		return new Response(raw, {
			status: 200,
			headers: { "Content-Type": "application/octet-stream" },
		});
	};
	const blobs = new Map<string, Blob>();
	const blobUrls = {
		createObjectURL: (blob: Blob) => {
			const url = blobs.size === 0 ? "blob:test" : `blob:test-${blobs.size + 1}`;
			blobs.set(url, blob);
			return url;
		},
		revokeObjectURL: () => {},
	};
	const script = await readFile(
		join(import.meta.dir, "../../relay/internal/artifact/web/viewer.js"),
		"utf8",
	);
	const run = new Function(
		"document",
		"window",
		"location",
		"navigator",
		"fetch",
		"crypto",
		"URL",
		"Blob",
		"TextDecoder",
		"setTimeout",
		script,
	);
	run(
		document,
		window,
		location,
		navigator,
		fetchStub,
		crypto,
		blobUrls,
		Blob,
		TextDecoder,
		setTimeout,
	);

	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		if (nodes.status.className.split(/\s+/).includes("error") || !nodes.raw.hidden) {
			return { document, nodes, fetches, window, blobs };
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 2);
		await promise;
	}
	throw new Error(`viewer did not settle; status=${nodes.status.textContent}`);
}

export async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (predicate()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 2);
		await promise;
	}
	throw new Error("condition was not met before timeout");
}

export function findByTag(root: FakeNode, tag: string): FakeNode[] {
	const matches = root.tag === tag ? [root] : [];
	for (const child of root.children) matches.push(...findByTag(child, tag));
	return matches;
}
