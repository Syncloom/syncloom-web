// Turns the decrypted pieces a page produces into an ordinary download, so that no file has to be built inside
// the page (Safari fails to save large ones). The page announces a download and gets a port; the browser then
// asks for /dl/<id>, and this answers with a stream that the page fills one piece at a time. Its scope is
// /dl/, so it never sees any other request, and nothing it handles leaves the computer.
const waiting = new Map();

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('message', (e) => {
	const m = e.data;
	if (m.type === 'download') waiting.set(m.id, { name: m.name, length: m.length, port: e.ports[0] });
	// (a "ping" needs no answer: receiving it is what keeps this script running)
});

self.addEventListener('fetch', (e) => {
	const id = new URL(e.request.url).pathname.split('/').pop();
	const download = waiting.get(id);
	if (!download) return e.respondWith(new Response('This download is no longer available.', { status: 404 }));
	waiting.delete(id);
	const { name, length, port } = download;

	const body = new ReadableStream({
		start(controller) {
			port.onmessage = ({ data }) => {
				try {
					if (data.type === 'chunk') controller.enqueue(data.chunk);
					else if (data.type === 'close') {
						controller.close();
						port.postMessage({ type: 'closed' });
					} else controller.error(new Error('The download was stopped.'));
				} catch {
					port.postMessage({ type: 'cancelled' });
				}
			};
			port.postMessage({ type: 'started' });
		},
		pull() {
			port.postMessage({ type: 'pull' });
		},
		cancel() {
			port.postMessage({ type: 'cancelled' });
		}
	});

	const headers = {
		'Content-Type': 'application/octet-stream',
		'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
		'X-Content-Type-Options': 'nosniff'
	};
	if (length !== undefined) headers['Content-Length'] = String(length);
	e.respondWith(new Response(body, { headers }));
});
