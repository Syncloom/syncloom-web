// Getting a decrypted download onto the disk. In order of preference:
//  1. write straight into a file the user picks (Chrome and Edge on a computer),
//  2. stream it into an ordinary download through a service worker (Safari, Firefox; static/download-sw.js),
//  3. collect it in the browser's private storage on disk and hand that file to the browser,
//  4. collect it in memory, which only works for files that are not too large.

import type { WriterReply, WriterRequest } from './opfs.worker';
import { formatBytes } from './format';

/** Below this, holding the file in memory is the simplest and asks the user nothing. */
const SMALL = 64 * 1024 * 1024;
/** Without disk storage, anything larger is likely to crash the tab. */
const MEMORY_LIMIT = 1024 * 1024 * 1024;
/** How long a finished copy stays: the browser reads it after we hand it over and does not say when it is done. */
const KEEP = 60 * 60 * 1000;

export type Sink = {
	write(chunk: Uint8Array): Promise<void>;
	/** Finish and, if not already on disk where the user wants it, hand the file to the browser. */
	close(): Promise<void>;
	abort(): Promise<void>;
};

const MIME: Record<string, string> = {
	txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json', yaml: 'application/yaml', yml: 'application/yaml',
	xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
	gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', mp4: 'video/mp4', mov: 'video/quicktime', doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
const mimeOf = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

function click(blob: Blob, name: string, revokeAfter: number) {
	const url = URL.createObjectURL(blob);
	const a = Object.assign(document.createElement('a'), { href: url, download: name, hidden: true });
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), revokeAfter);
}

/**
 * Hand a decrypted file to the browser's download. Browsers decide the saved name from the `download` attribute, but some
 * (Safari) fall back to "Unknown" for a blob without a type, so the type comes from the extension, and the link is
 * attached to the page while it is clicked (Firefox).
 */
export function saveAs(data: BlobPart[] | Blob, name: string) {
	const type = mimeOf(name);
	const blob = data instanceof Blob ? new Blob([data], { type: data.type || type }) : new Blob(data, { type });
	click(blob, name, 60_000);
}

function tooLarge(size: number, why: string) {
	return new Error(`${why} Downloading ${formatBytes(size)} here is not possible: free some disk space, leave private browsing, or use Chrome or Edge on a computer.`);
}

const downloads = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });

/** Delete copies that are no longer needed: abandoned ones at once, finished ones after a while. */
export async function cleanUpDownloads() {
	try {
		const dir = await downloads();
		const names: string[] = [];
		for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
		for (const name of names.filter((n) => !n.endsWith('.done'))) {
			if (names.includes(`${name}.done`)) {
				const marker = await (await dir.getFileHandle(`${name}.done`)).getFile();
				if (Date.now() - marker.lastModified < KEEP) continue;
			}
			// a copy still being written, in another tab, is locked and stays
			await dir.removeEntry(name).then(
				() => dir.removeEntry(`${name}.done`),
				() => {}
			).catch(() => {});
		}
	} catch {
		// no private storage in this browser
	}
}

async function diskSink(name: string, size: number): Promise<Sink | null> {
	if (!navigator.storage?.getDirectory || typeof Worker === 'undefined') return null;
	await cleanUpDownloads();
	const { quota, usage } = (await navigator.storage.estimate?.()) ?? {};
	if (quota !== undefined && quota - (usage ?? 0) < size) throw tooLarge(size, 'Your browser does not have enough room for this file.');

	const worker = new Worker(new URL('./opfs.worker.ts', import.meta.url), { type: 'module' });
	let answer: { resolve(): void; reject(e: Error): void } | undefined;
	worker.onmessage = (e: MessageEvent<WriterReply>) => {
		const { error } = e.data;
		if (error) answer?.reject(new DOMException(error.message, error.name));
		else answer?.resolve();
	};
	worker.onerror = (e) => answer?.reject(new Error(e.message || 'The download could not be written.'));
	const send = (m: WriterRequest, transfer: Transferable[] = []) =>
		new Promise<void>((resolve, reject) => {
			answer = { resolve, reject };
			worker.postMessage(m, transfer);
		});

	const file = crypto.randomUUID();
	const remove = async () => {
		worker.terminate();
		const dir = await downloads();
		await dir.removeEntry(file).catch(() => {});
		await dir.removeEntry(`${file}.done`).catch(() => {});
	};
	const full = (e: unknown) => (e instanceof DOMException && e.name === 'QuotaExceededError' ? tooLarge(size, 'There is not enough disk space for this file.') : e);
	try {
		await send({ op: 'open', file, size });
	} catch (e) {
		await remove().catch(() => {});
		if (e instanceof DOMException && e.name === 'QuotaExceededError') throw full(e);
		return null; // storage exists but cannot be used, as in some private windows
	}
	return {
		async write(chunk) {
			const data = chunk.slice(); // the caller keeps using its own copy
			await send({ op: 'write', data }, [data.buffer]).catch((e) => Promise.reject(full(e)));
		},
		async close() {
			const dir = await downloads();
			await dir.getFileHandle(`${file}.done`, { create: true });
			await send({ op: 'close' });
			worker.terminate();
			const saved = await (await dir.getFileHandle(file)).getFile();
			// a slice only refers to the file on disk, it does not read it into memory
			click(saved.slice(0, saved.size, mimeOf(name)), name, KEEP);
			setTimeout(() => remove().catch(() => {}), KEEP);
		},
		abort: remove
	};
}

/** The service worker, or null where the browser has none (some private windows) or it does not come up. */
async function downloadWorker(): Promise<ServiceWorker | null> {
	try {
		const registration = await navigator.serviceWorker.register('/download-sw.js', { scope: '/dl/' });
		const until = Date.now() + 10_000;
		while (!registration.active && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
		return registration.active;
	} catch {
		return null;
	}
}

async function streamSink(name: string, length: number | undefined): Promise<Sink | null> {
	const worker = await downloadWorker();
	if (!worker) return null;
	const id = crypto.randomUUID();
	const { port1: port, port2 } = new MessageChannel();
	let wanted = false;
	let cancelled = false;
	let wake: (() => void) | undefined;
	let started!: () => void;
	let closed!: () => void;
	const start = new Promise<boolean>((resolve) => {
		started = () => resolve(true);
		setTimeout(() => resolve(false), 10_000);
	});
	const end = new Promise<void>((resolve) => (closed = resolve));
	port.onmessage = ({ data }) => {
		if (data.type === 'started') started();
		else if (data.type === 'closed') closed();
		else {
			if (data.type === 'pull') wanted = true;
			else cancelled = true;
			wake?.();
		}
	};
	worker.postMessage({ type: 'download', id, name, length }, [port2]);

	// a frame, not a link: navigating the page itself would ask whether to leave it
	const frame = Object.assign(document.createElement('iframe'), { hidden: true, src: `/dl/${id}` });
	document.body.append(frame);
	if (!(await start)) {
		frame.remove();
		port.close();
		return null;
	}
	const awake = setInterval(() => worker.postMessage({ type: 'ping' }), 10_000);
	const finish = () => {
		clearInterval(awake);
		// the browser goes on writing after the last piece, so the frame stays for a while
		setTimeout(() => frame.remove(), KEEP);
	};
	const stopped = () => new Error('The download was stopped in the browser.');
	return {
		async write(chunk) {
			while (!wanted && !cancelled) await new Promise<void>((r) => (wake = r));
			if (cancelled) throw stopped();
			wanted = false;
			const data = chunk.slice(); // the caller keeps using its own copy
			port.postMessage({ type: 'chunk', chunk: data }, [data.buffer]);
		},
		async close() {
			if (cancelled) throw stopped();
			port.postMessage({ type: 'close' });
			await end;
			finish();
		},
		async abort() {
			port.postMessage({ type: 'abort' });
			finish();
		}
	};
}

function memorySink(name: string): Sink {
	let parts: BlobPart[] = [];
	return {
		async write(chunk) {
			parts.push(chunk as unknown as BlobPart);
		},
		async close() {
			saveAs(parts, name);
		},
		async abort() {
			parts = [];
		}
	};
}

/**
 * Where to put a download of about `size` bytes. Call it directly from the click: the save dialog may only be
 * opened then. `length` is the exact number of bytes, where it is known: the browser then shows how far it is.
 */
export async function openSink(name: string, size: number, length?: number): Promise<Sink> {
	const picker = (window as any).showSaveFilePicker as undefined | ((o: any) => Promise<any>);
	if (picker && size > SMALL) {
		const w = await (await picker({ suggestedName: name })).createWritable();
		return { write: (c) => w.write(c), close: () => w.close(), abort: async () => w.abort?.() };
	}
	if (size > SMALL) {
		const sink = (await streamSink(name, length)) ?? (await diskSink(name, size));
		if (sink) return sink;
		if (size > MEMORY_LIMIT) throw tooLarge(size, 'Your browser does not allow storing this file while it is downloaded.');
	}
	return memorySink(name);
}
