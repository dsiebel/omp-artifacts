import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { findByTag, runViewer, waitFor } from "./helpers/viewer-harness";
import { makeZip } from "./helpers/zip";

async function sealArtifact(data: string | Uint8Array, rawKey: Uint8Array): Promise<Uint8Array> {
	const plain = typeof data === "string" ? new TextEncoder().encode(data) : data;
	const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
	const iv = randomBytes(12);
	const encrypted = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain),
	);
	const sealed = new Uint8Array(iv.byteLength + encrypted.byteLength);
	sealed.set(iv, 0);
	sealed.set(encrypted, iv.byteLength);
	return sealed;
}

function decodeDataUrl(url: string): Uint8Array {
	const comma = url.indexOf(",");
	if (comma < 0 || !url.slice(0, comma).endsWith(";base64")) throw new Error(`not a base64 data URL: ${url.slice(0, 60)}`);
	return new Uint8Array(Buffer.from(url.slice(comma + 1), "base64"));
}

function artifactManifest(
	id: string,
	title: string,
	kind: string,
	versions: Array<{ version: number; title?: string; kind?: string; note?: string }>,
) {
	const createdAt = "2026-01-01T00:00:00.000Z";
	const latest = versions[versions.length - 1];
	return {
		schema: 1,
		id,
		title,
		kind,
		createdAt,
		updatedAt: createdAt,
		versions: versions.map((entry) => ({
			version: entry.version,
			title: entry.title ?? title,
			kind: entry.kind ?? kind,
			bytes: 100,
			createdAt,
			...(entry.note ? { note: entry.note } : {}),
		})),
	};
}

test("viewer renders markdown safely, exposes source toggle and download, and links versions", async () => {
	const id = "abcdefghijk";
	const key = randomBytes(32);
	const keyText = key.toString("base64url");
	const markdown = [
		"# Quarterly Report",
		"",
		"Hello **bold**, [good](https://example.com) and [bad](javascript:alert(1)).",
		"<img src=x onerror=alert(1)>",
		"",
		"- first",
		"- second",
	].join("\n");
	const sealed = await sealArtifact(markdown, key);
	const result = await runViewer({
		pathname: `/a/${id}`,
		hash: `#${keyText}`,
		manifest: artifactManifest(id, "Quarterly Report", "md", [{ version: 1, note: "draft" }]),
		raw: { [`/a/${id}/raw`]: sealed },
	});

	expect(result.fetches).toEqual([`/a/${id}/meta`, `/a/${id}/raw`]);
	expect(result.document.title).toBe("Quarterly Report — omp artifact");
	expect(result.nodes.title.textContent).toBe("Quarterly Report");
	expect(result.nodes.kind.textContent).toBe("md");
	expect(result.nodes.kind.hidden).toBe(false);
	expect(result.nodes["version-label"].textContent).toBe("v1");

	const article = findByTag(result.nodes.content, "article")[0];
	expect(article).toBeDefined();
	expect(findByTag(article, "h1")[0].textContent).toBe("Quarterly Report");
	expect(findByTag(article, "strong")[0].textContent).toBe("bold");
	expect(findByTag(article, "li").map((item) => item.textContent)).toEqual(["first", "second"]);
	expect(findByTag(article, "img")).toHaveLength(0);
	expect(article.textContent).toContain("<img src=x onerror=alert(1)>");
	expect(article.textContent).toContain("[bad](javascript:alert(1))");
	const links = findByTag(article, "a");
	expect(links).toHaveLength(1);
	expect(links[0].textContent).toBe("good");
	expect(links[0].href).toBe("https://example.com");
	expect(links[0].rel).toBe("noopener noreferrer");

	const versionLinks = result.nodes.versions.children;
	expect(versionLinks.map((entry) => entry.textContent)).toEqual(["latest", "v1"]);
	expect(versionLinks.map((entry) => entry.href)).toEqual([`/a/${id}#${keyText}`, `/a/${id}/v/1#${keyText}`]);
	expect(versionLinks.every((entry) => entry.className.includes("current"))).toBe(true);
	expect(result.nodes.info.textContent).toContain(id);
	expect(result.nodes.info.textContent).toContain("1 version");
	expect(result.nodes.info.textContent).toContain("draft");

	expect(result.nodes.raw.hidden).toBe(false);
	expect(result.nodes.raw.href).toBe("blob:test");
	expect(result.nodes.raw.download).toBe("Quarterly-Report.md");
	expect(result.nodes.source.hidden).toBe(false);

	result.nodes.source.click();
	expect(result.nodes.source.textContent).toBe("rendered");
	expect(findByTag(result.nodes.content, "pre")[0].textContent).toBe(markdown);
	result.nodes.source.click();
	expect(result.nodes.source.textContent).toBe("source");
	expect(findByTag(result.nodes.content, "article")).toHaveLength(1);
});

test("viewer renders HTML in a sandboxed frame and honors the requested version", async () => {
	const id = "htmlartifact";
	const key = randomBytes(32);
	const keyText = key.toString("base64url");
	const html = "<h1>Version one</h1><script>parent.pwn()</script>";
	const sealed = await sealArtifact(html, key);
	const result = await runViewer({
		pathname: `/a/${id}/v/1`,
		hash: `#${keyText}`,
		manifest: artifactManifest(id, "Versioned HTML", "html", [{ version: 1 }, { version: 2 }]),
		raw: { [`/a/${id}/v/1/raw`]: sealed },
	});

	expect(result.fetches).toEqual([`/a/${id}/meta`, `/a/${id}/v/1/raw`]);
	const frame = findByTag(result.nodes.content, "iframe")[0];
	expect(frame).toBeDefined();
	expect(frame.attrs.sandbox).toBe("allow-scripts");
	expect(frame.srcdoc).toBe(html);
	expect(frame.title).toBe("Versioned HTML");
	expect(result.nodes.content.className).toBe("content is-frame");

	expect(result.nodes["version-label"].textContent).toBe("v1");
	const versionLinks = result.nodes.versions.children;
	expect(versionLinks.map((entry) => entry.textContent)).toEqual(["latest", "v1", "v2"]);
	expect(versionLinks.map((entry) => entry.href)).toEqual([
		`/a/${id}#${keyText}`,
		`/a/${id}/v/1#${keyText}`,
		`/a/${id}/v/2#${keyText}`,
	]);
	expect(versionLinks[0].className).not.toContain("current");
	expect(versionLinks[1].className).toContain("current");
	expect(versionLinks[2].className).not.toContain("current");
	expect(result.nodes.info.textContent).toContain("2 versions");
	expect(result.nodes.raw.download).toBe("Versioned-HTML.html");
});

test("viewer rejects malformed keys and reports wrong decryption keys", async () => {
	const id = "wrongkeyartifact";
	const key = randomBytes(32);
	const sealed = await sealArtifact("secret content", key);
	const manifest = artifactManifest(id, "Secret", "txt", [{ version: 1 }]);

	const malformed = await runViewer({
		pathname: `/a/${id}`,
		hash: "#abc",
		manifest,
		raw: { [`/a/${id}/raw`]: sealed },
	});
	expect(malformed.fetches).toEqual([]);
	expect(malformed.nodes.status.className).toContain("error");
	expect(malformed.nodes.status.textContent).toContain("32 (view) or 48 (full) bytes");

	const wrongKey = randomBytes(32);
	const wrong = await runViewer({
		pathname: `/a/${id}`,
		hash: `#${wrongKey.toString("base64url")}`,
		manifest,
		raw: { [`/a/${id}/raw`]: sealed },
	});
	expect(wrong.fetches).toEqual([`/a/${id}/meta`, `/a/${id}/raw`]);
	expect(wrong.nodes.status.className).toContain("error");
	expect(wrong.nodes.status.textContent).toContain("Decryption failed");
	expect(wrong.nodes.raw.hidden).toBe(true);
});

test("viewer renders zip bundles in a sandboxed frame, rewrites nested assets, and navigates between pages", async () => {
	const id = "zipbundleabc";
	const key = randomBytes(32);
	const keyText = key.toString("base64url");
	const indexHtml = `<!doctype html>
<html><head>
<link rel="stylesheet" href="assets/style.css">
<style>.inline { background: url("./img/bg.png"); }</style>
</head><body>
<h1>Index Page</h1>
<img src="assets/logo.png" alt="logo">
<div style="background-image:url(assets/logo.png)"></div>
<a href="docs/study.html#results" id="study">Study</a>
<a href="https://example.com">External</a>
<a href="#top">Top</a>
<script src="scripts/app.js"></script>
</body></html>`;
	const studyHtml = `<!doctype html><html><head>
<link rel="stylesheet" href="../assets/style.css">
</head><body>
<h1 id="results">Study Results</h1>
<img src="../img/bg.png" alt="bg">
<a href="../index.html">Back</a>
</body></html>`;
	const styleCss = `@import "theme.css"; body { background: url("../img/bg.png"); }`;
	const themeCss = `.theme { background: url(../img/logo.png#icon); }`;
	const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
	const bgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
	const zip = makeZip([
		{ path: "index.html", data: indexHtml, method: 8 },
		{ path: "docs/study.html", data: studyHtml, method: 8 },
		{ path: "assets/style.css", data: styleCss, method: 8 },
		{ path: "assets/theme.css", data: themeCss, method: 0 },
		{ path: "assets/logo.png", data: logoBytes, method: 8 },
		{ path: "img/bg.png", data: bgBytes, method: 8 },
		{ path: "scripts/app.js", data: 'console.log("app");', method: 8 },
	]);
	const sealed = await sealArtifact(zip, key);
	const result = await runViewer({
		pathname: `/a/${id}/v/1`,
		hash: `#${keyText}`,
		manifest: artifactManifest(id, "Bundle", "zip", [{ version: 1 }, { version: 2 }]),
		raw: { [`/a/${id}/v/1/raw`]: sealed },
	});

	const frame = findByTag(result.nodes.content, "iframe")[0];
	expect(frame).toBeDefined();
	expect(frame.attrs.sandbox).toBe("allow-scripts");
	expect(frame.title).toBe("Bundle");
	expect(result.nodes.content.className).toBe("content is-frame");
	expect(result.nodes.source.hidden).toBe(true);
	expect(result.nodes.raw.hidden).toBe(false);
	expect(result.nodes.raw.download).toBe("Bundle.zip");
	expect(result.blobs.get(result.nodes.raw.href)!.type).toBe("application/zip");
	expect(result.nodes["version-label"].textContent).toBe("v1");
	expect(result.nodes.versions.children.map((entry) => entry.href)).toEqual([
		`/a/${id}#${keyText}`,
		`/a/${id}/v/1#${keyText}`,
		`/a/${id}/v/2#${keyText}`,
	]);

	const page = frame.srcdoc;
	expect(page).toContain("<h1>Index Page</h1>");
	expect(page).toContain('data-omp-zip-nav="docs%2Fstudy.html#results"');
	expect(page).toContain("omp-artifact-zip-navigate");
	expect(page).toContain('href="https://example.com"');
	expect(page).toContain('href="#top"');
	expect(page).not.toContain("assets/style.css");
	expect(page).not.toContain("assets/logo.png");
	expect(page).not.toContain("img/bg.png");
	expect(page).not.toContain("scripts/app.js");

	const cssUrl = /<link[^>]+href="(data:[^"]+)"/.exec(page)?.[1];
	const imgUrl = /<img[^>]+src="(data:[^"]+)"/.exec(page)?.[1];
	const scriptUrl = /<script[^>]+src="(data:[^"]+)"/.exec(page)?.[1];
	expect(cssUrl).toContain("data:text/css");
	expect(imgUrl).toContain("data:image/png");
	expect(scriptUrl).toContain("data:text/javascript");
	const cssText = new TextDecoder().decode(decodeDataUrl(cssUrl!));
	expect(cssText).toContain('@import url("data:text/css');
	expect(cssText).toContain('url("data:image/png');
	expect(cssText).not.toContain("theme.css");
	expect(cssText).not.toContain("bg.png");
	expect(cssText).not.toContain("logo.png");
	expect(decodeDataUrl(imgUrl!)).toEqual(logoBytes);
	expect(new TextDecoder().decode(decodeDataUrl(scriptUrl!))).toBe('console.log("app");');
	expect(page).toContain(`style="background-image:url(&quot;${imgUrl}&quot;)"`);

	const before = frame.srcdoc;
	result.window.dispatchMessage({ type: "omp-artifact-zip-navigate", target: "docs%2Fstudy.html" }, { wrong: true });
	result.window.dispatchMessage({ type: "omp-artifact-zip-navigate", target: "..%2Fsecret.html" }, frame.contentWindow);
	result.window.dispatchMessage({ type: "omp-artifact-zip-navigate", target: "missing.html" }, frame.contentWindow);
	result.window.dispatchMessage({ type: "other", target: "docs%2Fstudy.html" }, frame.contentWindow);
	expect(frame.srcdoc).toBe(before);

	result.window.dispatchMessage(
		{ type: "omp-artifact-zip-navigate", target: "docs%2Fstudy.html#results" },
		frame.contentWindow,
	);
	await waitFor(() => frame.srcdoc.includes("Study Results"));
	expect(frame.srcdoc).toContain('var h="results"');
	expect(frame.srcdoc).not.toContain("../img/bg.png");
	expect(frame.srcdoc).not.toContain("../assets/style.css");
	const studyImgUrl = /<img[^>]+src="(data:[^"]+)"/.exec(frame.srcdoc)?.[1];
	expect(studyImgUrl).toContain("data:image/png");
	expect(decodeDataUrl(studyImgUrl!)).toEqual(bgBytes);
	expect(frame.srcdoc).toContain(`href="${cssUrl}"`);
	expect(frame.srcdoc).toContain('data-omp-zip-nav="index.html"');

	result.window.dispatchMessage({ type: "omp-artifact-zip-navigate", target: "index.html" }, frame.contentWindow);
	await waitFor(() => frame.srcdoc.includes("Index Page"));
	expect(frame.srcdoc).toContain('data-omp-zip-nav="docs%2Fstudy.html#results"');
});

test("viewer rejects malformed, unsafe, and unsupported zip bundles", async () => {
	const id = "zipbadartifact";
	const key = randomBytes(32);
	const keyText = key.toString("base64url");
	const manifest = artifactManifest(id, "Bad Bundle", "zip", [{ version: 1 }]);

	async function runBad(data: Uint8Array) {
		const sealed = await sealArtifact(data, key);
		return runViewer({
			pathname: `/a/${id}`,
			hash: `#${keyText}`,
			manifest,
			raw: { [`/a/${id}/raw`]: sealed },
		});
	}

	const missingIndex = await runBad(makeZip([{ path: "docs/index.html", data: "<h1>nested</h1>" }]));
	expect(missingIndex.nodes.status.className).toContain("error");
	expect(missingIndex.nodes.status.textContent).toContain("root index.html");
	expect(findByTag(missingIndex.nodes.content, "iframe")).toHaveLength(0);
	expect(missingIndex.nodes.raw.hidden).toBe(true);

	const traversal = await runBad(makeZip([
		{ path: "index.html", data: "<h1>ok</h1>" },
		{ path: "../evil.html", data: "evil" },
	]));
	expect(traversal.nodes.status.textContent).toContain("traversal");
	expect(findByTag(traversal.nodes.content, "iframe")).toHaveLength(0);

	const absolute = await runBad(makeZip([{ path: "/index.html", data: "<h1>abs</h1>" }]));
	expect(absolute.nodes.status.textContent).toContain("absolute");

	const duplicate = await runBad(makeZip([
		{ path: "index.html", data: "<h1>one</h1>" },
		{ path: "index.html", data: "<h1>two</h1>" },
	]));
	expect(duplicate.nodes.status.textContent).toContain("duplicate");

	const unsupported = await runBad(makeZip([{ path: "index.html", data: "<h1>x</h1>", method: 99 }]));
	expect(unsupported.nodes.status.textContent).toContain("unsupported compression method 99");

	const oversized = await runBad(makeZip([
		{ path: "index.html", data: "<h1>x</h1>", method: 8, uncompressedSize: 33 * 1024 * 1024 },
	]));
	expect(oversized.nodes.status.textContent).toContain("32 MB");

	const malformed = await runBad(new Uint8Array(32).fill(7));
	expect(malformed.nodes.status.textContent).toContain("malformed");
	expect(malformed.nodes.raw.hidden).toBe(true);
});
