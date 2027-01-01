// Writes a download into the browser's private storage (OPFS). It runs in a worker because only a worker can
// write a file in place, and that is also what Safari before version 26 supports.

export type WriterRequest =
	| { op: 'open'; file: string; size: number }
	| { op: 'write'; data: Uint8Array }
	| { op: 'close' };
export type WriterReply = { error?: { name: string; message: string } };

// not in TypeScript's DOM types, which describe the page rather than a worker
type AccessHandle = {
	write(data: Uint8Array, options: { at: number }): number;
	truncate(size: number): void;
	flush(): void;
	close(): void;
};

let access: AccessHandle | undefined;
let at = 0;

async function handle(m: WriterRequest) {
	if (m.op === 'open') {
		const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
		const file = await dir.getFileHandle(m.file, { create: true });
		access = await (file as unknown as { createSyncAccessHandle(): Promise<AccessHandle> }).createSyncAccessHandle();
		await access.truncate(m.size); // fails now rather than hours in if the browser will not give that much
		at = 0;
	} else if (m.op === 'write') {
		for (let off = 0; off < m.data.length; ) {
			const n = access!.write(m.data.subarray(off), { at: at + off });
			if (!n) throw new DOMException('Nothing could be written.', 'QuotaExceededError');
			off += n;
		}
		at += m.data.length;
	} else {
		await access!.truncate(at);
		await access!.flush();
		await access!.close();
		access = undefined;
	}
}

onmessage = async (e: MessageEvent<WriterRequest>) => {
	let reply: WriterReply = {};
	try {
		await handle(e.data);
	} catch (err) {
		// let go of the file so that it can be deleted
		try {
			await access?.close();
		} catch {
			/* already closed */
		}
		access = undefined;
		reply = { error: { name: (err as Error).name, message: (err as Error).message } };
	}
	postMessage(reply);
};
