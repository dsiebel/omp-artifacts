import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { findByTag, runViewer } from "./helpers/viewer-harness";

async function sealArtifact(data: string, rawKey: Uint8Array): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
	const iv = randomBytes(12);
	const encrypted = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(data)),
	);
	const sealed = new Uint8Array(iv.byteLength + encrypted.byteLength);
	sealed.set(iv, 0);
	sealed.set(encrypted, iv.byteLength);
	return sealed;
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
