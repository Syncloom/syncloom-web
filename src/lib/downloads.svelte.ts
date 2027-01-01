// Downloads of the signed-in app, shown with their progress. They keep running while you move around.
import { saveApp, saveToDisk, type FsNode, type Progress } from './fs';
import { fail } from './toast.svelte';

export type DownloadItem = { id: number; name: string; done: number; total: number; started: number; state: 'downloading' | 'done' | 'error' | 'cancelled'; error?: string; ctl: AbortController };
export const downloads = $state<{ items: DownloadItem[]; open: boolean }>({ items: [], open: true });

let seq = 1;

function drop(id: number) {
	const i = downloads.items.findIndex((d) => d.id === id);
	if (i >= 0) downloads.items.splice(i, 1);
}

/** `run` has to be started straight from the click, so that it can still open the save dialog. */
async function track(name: string, total: number, run: (onProgress: (p: Progress) => void) => Promise<void>) {
	const item: DownloadItem = $state({ id: seq++, name, done: 0, total, started: 0, state: 'downloading', ctl: new AbortController() });
	downloads.items.push(item);
	downloads.open = true;
	try {
		await run((p) => {
			// thrown from here, a cancellation ends the download and deletes what was written
			item.ctl.signal.throwIfAborted();
			item.started ||= Date.now();
			item.done = p.done;
			item.total = p.total;
		});
		item.state = 'done';
		item.done = item.total;
	} catch (e) {
		if (item.ctl.signal.aborted) item.state = 'cancelled';
		else if (e instanceof DOMException && e.name === 'AbortError') drop(item.id); // closed the save dialog
		else {
			item.state = 'error';
			item.error = e instanceof Error ? e.message : String(e);
			fail(e);
		}
	}
}

export const download = (node: FsNode, version?: string) => track(node.name, node.size, (p) => saveToDisk(node, version, p));
/** An app folder, saved as a zip. */
export const downloadApp = (folder: FsNode) => track(`${folder.name}.zip`, 0, (p) => saveApp(folder, p));

export function clearFinishedDownloads() {
	for (let i = downloads.items.length - 1; i >= 0; i--) if (downloads.items[i].state !== 'downloading') downloads.items.splice(i, 1);
}

export function cancelDownloads() {
	for (const d of downloads.items) d.ctl.abort();
	downloads.items.length = 0;
}
