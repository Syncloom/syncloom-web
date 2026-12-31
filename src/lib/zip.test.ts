import { expect, test } from 'vitest';
import { writeZip, FILE, FOLDER, LINK } from './zip';

test('writes folders, permissions and links', async () => {
	const text = (s: string) => new TextEncoder().encode(s);
	const chunks: Uint8Array[] = [];
	const mtime = Date.UTC(2026, 0, 2, 3, 4, 6);
	await writeZip(
		[
			{ name: 'Tool.app/', mode: FOLDER | 0o755, mtime, size: 0 },
			{ name: 'Tool.app/run', mode: FILE | 0o755, mtime, size: 20, data: [text('#!/bin/sh\n'), text('echo zipped\n')] },
			{ name: 'Tool.app/ünï', mode: FILE | 0o644, mtime, size: 0 },
			{ name: 'Tool.app/current', mode: LINK | 0o755, mtime, size: 3, data: [text('run')] }
		],
		(c) => void chunks.push(c.slice())
	);
	const zip = new Uint8Array(await new Blob(chunks as unknown as BlobPart[]).arrayBuffer());
	const view = new DataView(zip.buffer);
	expect(view.getUint32(0, true)).toBe(0x04034b50);
	expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50);
	expect(view.getUint16(zip.length - 12, true)).toBe(4);
});
