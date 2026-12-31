// A streaming zip writer (stored, not compressed) that keeps Unix permissions and symbolic links, so that
// a downloaded app still starts. Sizes need not be known in advance; zip64 is used where 32 bits are too few.

export type ZipEntry = {
	/** Path inside the archive; folders end with "/". */
	name: string;
	/** Unix mode including the file type, such as 0o100755. */
	mode: number;
	mtime: number;
	/** Expected length of the data, to choose the record format. */
	size: number;
	data?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
};

export const FILE = 0o100000;
export const FOLDER = 0o040000;
export const LINK = 0o120000;

const BIG = 0xffffffff;

const table = new Uint32Array(256).map((_, n) => {
	for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
	return n;
});
function crc32(crc: number, data: Uint8Array): number {
	let c = ~crc;
	for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
	return ~c >>> 0;
}

/** Little-endian record: pairs of byte width and value. */
function record(...fields: [number, number][]): Uint8Array {
	const out = new Uint8Array(fields.reduce((n, [w]) => n + w, 0));
	let at = 0;
	for (const [width, value] of fields) {
		let v = value;
		for (let i = 0; i < width; i++) {
			out[at++] = v % 256;
			v = Math.floor(v / 256);
		}
	}
	return out;
}

function dosTime(ms: number): [number, number] {
	const d = new Date(Math.max(ms, 315532800000)); // zip cannot say anything before 1980
	return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

export async function writeZip(entries: Iterable<ZipEntry>, write: (chunk: Uint8Array) => Promise<void> | void) {
	const central: Uint8Array[] = [];
	let offset = 0;
	const put = async (b: Uint8Array) => {
		await write(b);
		offset += b.length;
	};
	const flags = 0x0808; // sizes follow the data; names are UTF-8

	for (const e of entries) {
		const name = new TextEncoder().encode(e.name);
		const [time, date] = dosTime(e.mtime);
		const start = offset;
		const big = e.size >= BIG;
		const extra = big ? record([2, 1], [2, 16], [8, 0], [8, 0]) : new Uint8Array();
		await put(record([4, 0x04034b50], [2, big ? 45 : 20], [2, flags], [2, 0], [2, time], [2, date], [4, 0], [4, big ? BIG : 0], [4, big ? BIG : 0], [2, name.length], [2, extra.length]));
		await put(name);
		await put(extra);
		let crc = 0;
		let size = 0;
		for await (const chunk of e.data ?? []) {
			crc = crc32(crc, chunk);
			size += chunk.length;
			await put(chunk);
		}
		const width = big ? 8 : 4;
		await put(record([4, 0x08074b50], [4, crc], [width, size], [width, size]));

		const wide: [number, number][] = [];
		if (size >= BIG) wide.push([8, size], [8, size]);
		if (start >= BIG) wide.push([8, start]);
		const more = wide.length ? record([2, 1], [2, wide.length * 8], ...wide) : new Uint8Array();
		const attributes = e.mode * 65536 + ((e.mode & 0o170000) === FOLDER ? 0x10 : 0);
		const version = big || wide.length ? 45 : 20;
		const head = record(
			[4, 0x02014b50], [2, (3 << 8) | version], [2, version], [2, flags], [2, 0], [2, time], [2, date], [4, crc],
			[4, Math.min(size, BIG)], [4, Math.min(size, BIG)], [2, name.length], [2, more.length], [2, 0], [2, 0], [2, 0],
			[4, attributes], [4, Math.min(start, BIG)]
		);
		central.push(head, name, more);
	}

	const count = central.length / 3;
	const directory = offset;
	for (const part of central) await put(part);
	const length = offset - directory;
	if (count >= 0xffff || directory >= BIG || length >= BIG) {
		const at = offset;
		await put(record([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, length], [8, directory]));
		await put(record([4, 0x07064b50], [4, 0], [8, at], [4, 1]));
	}
	await put(record([4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(count, 0xffff)], [2, Math.min(count, 0xffff)], [4, Math.min(length, BIG)], [4, Math.min(directory, BIG)], [2, 0]));
}
