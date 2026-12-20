import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipBuildEntry {
	path: string;
	data: string | Uint8Array;
	method?: number;
	uncompressedSize?: number;
}

export interface ZipReadEntry {
	path: string;
	data: Uint8Array;
	method: number;
	flags: number;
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

export function makeZip(entries: ZipBuildEntry[]): Uint8Array {
	const encoder = new TextEncoder();
	const locals: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = encoder.encode(entry.path);
		const raw = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
		const method = entry.method ?? 0;
		let payload = raw;
		if (method === 8) payload = new Uint8Array(deflateRawSync(raw));
		const crc = crc32(raw);
		const compressedSize = payload.byteLength;
		const uncompressedSize = entry.uncompressedSize ?? raw.byteLength;
		const local = new Uint8Array(30 + name.byteLength + payload.byteLength);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(6, 0x0800, true);
		lv.setUint16(8, method, true);
		lv.setUint16(10, 0, true);
		lv.setUint16(12, 0x21, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, compressedSize, true);
		lv.setUint32(22, uncompressedSize, true);
		lv.setUint16(26, name.byteLength, true);
		lv.setUint16(28, 0, true);
		local.set(name, 30);
		local.set(payload, 30 + name.byteLength);
		locals.push(local);

		const cen = new Uint8Array(46 + name.byteLength);
		const cv = new DataView(cen.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 0x031e, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(8, 0x0800, true);
		cv.setUint16(10, method, true);
		cv.setUint16(12, 0, true);
		cv.setUint16(14, 0x21, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, compressedSize, true);
		cv.setUint32(24, uncompressedSize, true);
		cv.setUint16(28, name.byteLength, true);
		cv.setUint16(30, 0, true);
		cv.setUint16(32, 0, true);
		cv.setUint16(34, 0, true);
		cv.setUint16(36, 0, true);
		cv.setUint32(38, 0, true);
		cv.setUint32(42, offset, true);
		cen.set(name, 46);
		central.push(cen);
		offset += local.byteLength;
	}
	const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);
	const archive = new Uint8Array(offset + centralSize + end.byteLength);
	let pos = 0;
	for (const part of [...locals, ...central, end]) {
		archive.set(part, pos);
		pos += part.byteLength;
	}
	return archive;
}

export function readZip(bytes: Uint8Array): ZipReadEntry[] {
	if (bytes.byteLength < 22) throw new Error("test zip reader: archive is too short");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = -1;
	for (let i = bytes.byteLength - 22; i >= 0; i--) {
		if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("test zip reader: end of central directory not found");
	const count = view.getUint16(eocd + 10, true);
	const cdOffset = view.getUint32(eocd + 16, true);
	const decoder = new TextDecoder();
	const entries: ZipReadEntry[] = [];
	let pos = cdOffset;
	for (let index = 0; index < count; index++) {
		if (view.getUint32(pos, true) !== 0x02014b50) throw new Error("test zip reader: invalid central directory entry");
		const flags = view.getUint16(pos + 8, true);
		const method = view.getUint16(pos + 10, true);
		const crc = view.getUint32(pos + 16, true);
		const compressedSize = view.getUint32(pos + 20, true);
		const uncompressedSize = view.getUint32(pos + 24, true);
		const nameLen = view.getUint16(pos + 28, true);
		const extraLen = view.getUint16(pos + 30, true);
		const commentLen = view.getUint16(pos + 32, true);
		const localOffset = view.getUint32(pos + 42, true);
		const path = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
		pos += 46 + nameLen + extraLen + commentLen;
		const localNameLen = view.getUint16(localOffset + 26, true);
		const localExtraLen = view.getUint16(localOffset + 28, true);
		const dataStart = localOffset + 30 + localNameLen + localExtraLen;
		const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
		let data: Uint8Array;
		if (method === 0) data = compressed.slice();
		else if (method === 8) data = new Uint8Array(inflateRawSync(compressed));
		else throw new Error(`test zip reader: unsupported method ${method}`);
		if (data.byteLength !== uncompressedSize) throw new Error(`test zip reader: size mismatch for ${path}`);
		if (crc32(data) !== crc) throw new Error(`test zip reader: crc mismatch for ${path}`);
		entries.push({ path, data, method, flags });
	}
	return entries;
}
