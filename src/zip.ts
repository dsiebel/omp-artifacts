import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

export const MAX_ZIP_ENTRIES = 2000;
export const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;

interface ZipEntry {
	path: string;
	data: Uint8Array;
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(data: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function collectEntries(root: string): Promise<ZipEntry[]> {
	let rootInfo;
	try {
		rootInfo = await lstat(root);
	} catch (err) {
		throw new Error(`cannot stat directory ${root}: ${errorMessage(err)}`);
	}
	if (rootInfo.isSymbolicLink()) throw new Error(`refusing to bundle symlink directory: ${root}`);
	if (!rootInfo.isDirectory()) throw new Error(`${root} is not a directory`);

	const entries: ZipEntry[] = [];
	let totalBytes = 0;
	let hasIndex = false;

	const walk = async (dir: string, prefix: string): Promise<void> => {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch (err) {
			throw new Error(`cannot read directory ${prefix || "."}: ${errorMessage(err)}`);
		}
		for (const name of names) {
			if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
				throw new Error(`directory contains an unsupported file name: ${JSON.stringify(name)}`);
			}
			const full = join(dir, name);
			const rel = prefix ? `${prefix}/${name}` : name;
			let info;
			try {
				info = await lstat(full);
			} catch (err) {
				throw new Error(`cannot stat ${rel}: ${errorMessage(err)}`);
			}
			if (info.isSymbolicLink()) throw new Error(`refusing to bundle symlink: ${rel}`);
			if (info.isDirectory()) {
				await walk(full, rel);
				continue;
			}
			if (!info.isFile()) throw new Error(`refusing to bundle non-regular file: ${rel}`);
			if (entries.length >= MAX_ZIP_ENTRIES) {
				throw new Error(`directory exceeds the maximum of ${MAX_ZIP_ENTRIES} files for a zip artifact`);
			}
			if (totalBytes + info.size > MAX_ZIP_TOTAL_BYTES) {
				throw new Error(`directory exceeds the ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB uncompressed limit for a zip artifact`);
			}
			let data: Uint8Array;
			try {
				data = new Uint8Array(await readFile(full));
			} catch (err) {
				throw new Error(`cannot read ${rel}: ${errorMessage(err)}`);
			}
			totalBytes += data.byteLength;
			if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
				throw new Error(`directory exceeds the ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB uncompressed limit for a zip artifact`);
			}
			if (rel === "index.html") hasIndex = true;
			entries.push({ path: rel, data });
		}
	};

	await walk(root, "");
	if (!hasIndex) throw new Error(`directory must contain a root index.html to publish as a zip artifact`);
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return entries;
}

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
	new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(offset, value, true);
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
	new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value, true);
}

export async function createDirectoryZip(root: string): Promise<Uint8Array> {
	const entries = await collectEntries(root);
	const encoder = new TextEncoder();
	const locals: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let localOffset = 0;

	// Fixed DOS timestamp (1980-01-01 00:00:00) keeps archives deterministic.
	const dosTime = 0;
	const dosDate = 0x0021;
	const utf8Flag = 0x0800;

	for (const entry of entries) {
		const name = encoder.encode(entry.path);
		if (name.byteLength > 0xffff) throw new Error(`file name is too long for a zip entry: ${entry.path}`);
		const crc = crc32(entry.data);
		const deflated = new Uint8Array(deflateRawSync(entry.data));
		const useDeflate = deflated.byteLength < entry.data.byteLength;
		const method = useDeflate ? 8 : 0;
		const payload = useDeflate ? deflated : entry.data;
		if (entry.data.byteLength > 0xffffffff || payload.byteLength > 0xffffffff) {
			throw new Error(`file is too large for a zip entry: ${entry.path}`);
		}

		const local = new Uint8Array(30 + name.byteLength);
		writeU32(local, 0, 0x04034b50);
		writeU16(local, 4, 20);
		writeU16(local, 6, utf8Flag);
		writeU16(local, 8, method);
		writeU16(local, 10, dosTime);
		writeU16(local, 12, dosDate);
		writeU32(local, 14, crc);
		writeU32(local, 18, payload.byteLength);
		writeU32(local, 22, entry.data.byteLength);
		writeU16(local, 26, name.byteLength);
		writeU16(local, 28, 0);
		local.set(name, 30);
		locals.push(local, payload);

		const cen = new Uint8Array(46 + name.byteLength);
		writeU32(cen, 0, 0x02014b50);
		writeU16(cen, 4, 0x031e);
		writeU16(cen, 6, 20);
		writeU16(cen, 8, utf8Flag);
		writeU16(cen, 10, method);
		writeU16(cen, 12, dosTime);
		writeU16(cen, 14, dosDate);
		writeU32(cen, 16, crc);
		writeU32(cen, 20, payload.byteLength);
		writeU32(cen, 24, entry.data.byteLength);
		writeU16(cen, 28, name.byteLength);
		writeU16(cen, 30, 0);
		writeU16(cen, 32, 0);
		writeU16(cen, 34, 0);
		writeU16(cen, 36, 0);
		writeU32(cen, 38, 0);
		writeU32(cen, 42, localOffset);
		cen.set(name, 46);
		central.push(cen);

		localOffset += local.byteLength + payload.byteLength;
	}

	const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
	const end = new Uint8Array(22);
	writeU32(end, 0, 0x06054b50);
	writeU16(end, 4, 0);
	writeU16(end, 6, 0);
	writeU16(end, 8, entries.length);
	writeU16(end, 10, entries.length);
	writeU32(end, 12, centralSize);
	writeU32(end, 16, localOffset);
	writeU16(end, 20, 0);

	const total = localOffset + centralSize + end.byteLength;
	if (total > MAX_ZIP_TOTAL_BYTES) {
		throw new Error(`zip archive exceeds the ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB limit`);
	}
	const archive = new Uint8Array(total);
	let pos = 0;
	for (const part of locals) {
		archive.set(part, pos);
		pos += part.byteLength;
	}
	for (const part of central) {
		archive.set(part, pos);
		pos += part.byteLength;
	}
	archive.set(end, pos);
	return archive;
}
