// Encrypted file system on top of the REST API. All names, metadata and contents are decrypted here
// in the browser with keys derived from the user's vault; the server only ever sees ciphertext.
import { api, apiGetBytes, apiPutBytes, ApiError, type NodeDto, type VersionDto } from './api';
import { core } from './core';
import { session } from './session.svelte';
import { writeZip, FILE, FOLDER, LINK, type ZipEntry } from './zip';

export interface FsNode {
	id: string;
	parentId: string | null;
	ownerId: string;
	kind: 'file' | 'folder' | 'kv';
	name: string;
	mtime: number;
	executable: boolean;
	/** An app bundle packed into one zip file (see `bundle` in the core). */
	package: boolean;
	/** Target of a symbolic link. */
	link?: string;
	headVersion: string | null;
	size: number;
	deleted: boolean;
	updatedAt: number;
	access: 'owner' | 'rw' | 'ro';
}

export interface FileVersion {
	id: string;
	parentVersion: string | null;
	size: number;
	createdAt: number;
	device: string;
	contentHash: string;
}

const keys = new Map<string, string>();
let sharedRoots: Map<string, string> | null = null;

export function resetFsCache() {
	keys.clear();
	sharedRoots = null;
}

const master = () => session.master!;
const secret = () => session.secret!;

async function loadShared(force = false) {
	if (!force && sharedRoots) return;
	const list = await api<NodeDto[]>('GET', '/shared');
	sharedRoots = new Map(list.map((n) => [n.id, n.wrapped_key]));
}

/** Resolve the key of a node by walking up to the vault master key or a share root. */
export async function nodeKey(id: string): Promise<string> {
	const cached = keys.get(id);
	if (cached) return cached;
	await loadShared();
	let key: string | undefined;
	const sealed = sharedRoots!.get(id);
	if (sealed) {
		key = core.open_shared_key(master(), secret(), sealed, id);
	} else {
		const dto = await api<NodeDto>('GET', `/nodes/${id}`);
		if (dto.parent_id) {
			try {
				key = core.unwrap_node_key(await nodeKey(dto.parent_id), id, dto.wrapped_key);
			} catch (e) {
				if (!(e instanceof ApiError && e.status === 404)) throw e;
				await loadShared(true); // a share we had not seen yet
				const s = sharedRoots!.get(id);
				if (!s) throw e;
				key = core.open_shared_key(master(), secret(), s, id);
			}
		} else if (dto.owner_id === session.user?.id || !session.user) {
			key = core.unwrap_node_key(master(), id, dto.wrapped_key);
		} else {
			throw new ApiError(404, 'not found');
		}
	}
	keys.set(id, key);
	return key;
}

function decrypt(dto: NodeDto, key: string): FsNode {
	let meta = { mtime_ms: 0, executable: false, package: false };
	try {
		meta = JSON.parse(core.decrypt_meta(key, dto.id, dto.enc_meta));
	} catch {}
	return {
		id: dto.id,
		parentId: dto.parent_id,
		ownerId: dto.owner_id,
		kind: dto.kind,
		name: core.decrypt_name(key, dto.id, dto.enc_name),
		mtime: meta.mtime_ms,
		executable: meta.executable,
		package: !!meta.package,
		link: (meta as { link?: string }).link,
		headVersion: dto.head_version,
		size: dto.size,
		deleted: dto.deleted,
		updatedAt: dto.updated_at,
		access: dto.access
	};
}

/** What a downloaded copy is called: a packed app is a zip outside Syncloom. */
export const downloadName = (node: FsNode) => (node.package ? `${node.name}.zip` : node.name);

function decryptList(list: NodeDto[], parentKey: string): FsNode[] {
	return list.map((dto) => {
		const key = core.unwrap_node_key(parentKey, dto.id, dto.wrapped_key);
		keys.set(dto.id, key);
		return decrypt(dto, key);
	});
}

const byName = (a: FsNode, b: FsNode) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

async function listUnchecked(parent: string | null): Promise<FsNode[]> {
	const q = parent ? `?parent=${parent}` : '';
	const list = await api<NodeDto[]>('GET', `/nodes${q}`);
	return decryptList(list, parent ? await nodeKey(parent) : master());
}

/** `name`, or `name (2)` and so on if one of `taken` already has it. Same rule as `names::unique_name` in the core. */
function uniqueName(taken: string[], name: string): string {
	const keys = new Set(taken.map((t) => core.collision_key(t)));
	if (!keys.has(core.collision_key(name))) return name;
	const dot = name.lastIndexOf('.');
	const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
	for (let i = 2; ; i++) {
		const candidate = `${stem} (${i})${ext}`;
		if (!keys.has(core.collision_key(candidate))) return candidate;
	}
}

async function freeName(parent: string | null, name: string, ownId?: string) {
	return uniqueName((await listUnchecked(parent)).filter((n) => n.id !== ownId).map((n) => n.name), name);
}

async function setName(id: string, name: string) {
	const key = await nodeKey(id);
	await api('PATCH', `/nodes/${id}`, { enc_name: core.encrypt_name(key, id, name) });
}

/**
 * Two entries of one folder never keep the same name (same rule as `Client::list` in the core): the server
 * cannot check this, so extra ones are renamed here, on the server, and every client shows the same names.
 */
export async function listFolder(parent: string | null): Promise<FsNode[]> {
	const list = await listUnchecked(parent);
	// who keeps the name: folders, then files with content, then the oldest
	const rank = (n: FsNode) => (n.kind === 'folder' ? 0 : n.headVersion ? 1 : 2);
	const order = [...list].sort((a, b) => rank(a) - rank(b) || a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1));
	const seen = new Set<string>();
	for (const n of order) {
		const k = core.collision_key(n.name);
		if (!seen.has(k) || n.access === 'ro') {
			seen.add(k);
			continue;
		}
		const free = uniqueName(list.map((o) => o.name), n.name);
		try {
			await setName(n.id, free);
			n.name = free;
			seen.add(core.collision_key(free));
		} catch {
			// the next listing tries again
		}
	}
	return list.sort(byName);
}

export async function getNode(id: string): Promise<FsNode> {
	const dto = await api<NodeDto>('GET', `/nodes/${id}`);
	return decrypt(dto, await nodeKey(id));
}

export async function sharedWithMe(): Promise<FsNode[]> {
	const list = await api<NodeDto[]>('GET', '/shared');
	await loadShared(true);
	return list
		.map((dto) => {
			const key = core.open_shared_key(master(), secret(), dto.wrapped_key, dto.id);
			keys.set(dto.id, key);
			return decrypt(dto, key);
		})
		.sort(byName);
}

export async function trashList(): Promise<FsNode[]> {
	const list = await api<NodeDto[]>('GET', '/nodes?trash=true');
	// the listing already has every wrapped key: only parents outside the trash need a request, once each
	const trashed = new Map(list.map((dto) => [dto.id, dto]));
	const keyOf = async (dto: NodeDto): Promise<string> => {
		let key = keys.get(dto.id);
		if (key) return key;
		const above = dto.parent_id ? trashed.get(dto.parent_id) : undefined;
		const parent = !dto.parent_id ? master() : above ? await keyOf(above) : await nodeKey(dto.parent_id);
		key = core.unwrap_node_key(parent, dto.id, dto.wrapped_key);
		keys.set(dto.id, key);
		return key;
	};
	const out: FsNode[] = [];
	for (const dto of list) out.push(decrypt(dto, await keyOf(dto)));
	return out;
}

/** Ancestors from the root down to (and including) `id`, for breadcrumbs. */
export async function pathTo(id: string | null): Promise<FsNode[]> {
	const chain: FsNode[] = [];
	let cur = id;
	while (cur) {
		let n: FsNode;
		try {
			n = await getNode(cur);
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) break; // above a share root
			throw e;
		}
		chain.unshift(n);
		cur = n.parentId;
	}
	return chain;
}

export function validateName(name: string) {
	core.validate_name(name);
}

async function createNode(parent: string | null, kind: 'file' | 'folder' | 'kv', name: string, meta = { mtime_ms: 0, executable: false }): Promise<{ node: FsNode; key: string }> {
	validateName(name);
	name = await freeName(parent, name);
	const id = core.new_uuid();
	const key = core.new_key();
	const parentKey = parent ? await nodeKey(parent) : master();
	const dto = await api<NodeDto>('POST', '/nodes', {
		id,
		parent_id: parent,
		kind,
		enc_name: core.encrypt_name(key, id, name),
		enc_meta: core.encrypt_meta(key, id, JSON.stringify(meta)),
		wrapped_key: core.wrap_node_key(parentKey, id, key)
	});
	keys.set(id, key);
	return { node: decrypt(dto, key), key };
}

export const createFolder = async (parent: string | null, name: string) => (await createNode(parent, 'folder', name)).node;

export async function rename(id: string, name: string) {
	validateName(name);
	const { parent_id } = await api<NodeDto>('GET', `/nodes/${id}`);
	// in a folder shared with us only the folder itself is visible, not what lies next to it
	await setName(id, await freeName(parent_id ?? null, name, id).catch(() => name));
}

export async function moveTo(id: string, newParent: string | null) {
	const key = await nodeKey(id);
	const parentKey = newParent ? await nodeKey(newParent) : master();
	const current = (await getNode(id)).name;
	const free = await freeName(newParent, current, id);
	const enc_name = free !== current ? core.encrypt_name(key, id, free) : undefined;
	await api('PATCH', `/nodes/${id}`, { enc_name, parent_id: newParent, to_root: newParent === null, wrapped_key: core.wrap_node_key(parentKey, id, key) });
}

export const trash = (id: string) => api('DELETE', `/nodes/${id}`);
export const restore = (id: string) => api('POST', `/nodes/${id}/restore`);
export const purge = (id: string) => api('DELETE', `/trash/${id}`);

// ---------- content ----------

const BLOCK = 8 * 1024 * 1024;

export interface Progress {
	done: number;
	total: number;
}

async function pool<T>(items: T[], size: number, fn: (t: T) => Promise<void>) {
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(size, items.length) }, async () => {
			while (i < items.length) await fn(items[i++]);
		})
	);
}

/** Encrypt `blob` into chunks, upload the ones the server lacks, and publish a new version. */
export async function uploadContent(id: string, base: string | null, blob: Blob, onProgress?: (p: Progress) => void, signal?: AbortSignal): Promise<void> {
	const key = await nodeKey(id);
	const enc = new core.BlockEncryptor(key, id);
	try {
		for (let off = 0; off < blob.size || off === 0; off += BLOCK) {
			if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
			const block = new Uint8Array(await blob.slice(off, off + BLOCK).arrayBuffer());
			enc.push_block(block);
			const chunks: { hash: string; data: Uint8Array }[] = [];
			for (let h = enc.next_hash(); h; h = enc.next_hash()) chunks.push({ hash: h, data: enc.take_chunk() });
			if (chunks.length) {
				const { missing } = await api<{ missing: string[] }>('POST', '/chunks/missing', { hashes: chunks.map((c) => c.hash) });
				const need = new Set(missing);
				await pool(
					chunks.filter((c) => need.has(c.hash)),
					4,
					(c) => apiPutBytes(`/chunks/${c.hash}`, c.data)
				);
			}
			onProgress?.({ done: Math.min(off + BLOCK, blob.size), total: blob.size });
			if (blob.size === 0) break;
		}
		const fin = JSON.parse(enc.finish());
		await api('POST', `/nodes/${id}/versions`, { id: core.new_uuid(), base_version: base, size: fin.size, manifest: fin.manifest, chunks: fin.chunks });
	} finally {
		enc.free();
	}
}

export async function uploadFile(parent: string | null, file: File, onProgress?: (p: Progress) => void, signal?: AbortSignal): Promise<FsNode> {
	const meta = { mtime_ms: file.lastModified, executable: false };
	// an interrupted earlier attempt left an entry without content: continue with it, do not add a second one
	const wanted = core.collision_key(file.name);
	const unfinished = (await listFolder(parent)).find((n) => n.kind === 'file' && !n.headVersion && core.collision_key(n.name) === wanted);
	let id = unfinished?.id ?? (await createNode(parent, 'file', file.name, meta)).node.id;
	try {
		try {
			await uploadContent(id, null, file, onProgress, signal);
		} catch (e) {
			if (!unfinished || !(e instanceof ApiError) || e.status !== 409) throw e;
			// someone else finished that entry in the meantime, so this file needs its own
			id = (await createNode(parent, 'file', file.name, meta)).node.id;
			await uploadContent(id, null, file, onProgress, signal);
		}
	} catch (e) {
		// after a lost connection or a server hiccup keep the entry, so that trying again resumes it
		const transient = !signal?.aborted && (e instanceof TypeError || (e instanceof ApiError && (e.status === 0 || e.status >= 500)));
		if (!transient) await trash(id).catch(() => {});
		throw e;
	}
	return getNode(id);
}

/** Replace the content of an existing file with a new version. */
export async function uploadNewVersion(node: FsNode, file: Blob, onProgress?: (p: Progress) => void) {
	const fresh = await api<NodeDto>('GET', `/nodes/${node.id}`);
	await uploadContent(node.id, fresh.head_version, file, onProgress);
}

type Fetcher = (path: string) => Promise<Uint8Array>;

// a file is thousands of small chunks: fetching them one by one would spend most of the time waiting
const PARALLEL = 8;

/** A lost request must not throw away a large download, so try it again a few times. */
async function retrying(fetch: () => Promise<Uint8Array>): Promise<Uint8Array> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await fetch();
		} catch (e) {
			const transient = e instanceof TypeError || (e instanceof ApiError && e.status >= 500);
			if (!transient || attempt >= 4) throw e;
			await new Promise((r) => setTimeout(r, attempt * 1000));
		}
	}
}

async function* readChunks(key: string, nodeId: string, v: { manifest: string }, fetchChunk: Fetcher): AsyncGenerator<Uint8Array> {
	const manifest = JSON.parse(core.open_manifest(key, nodeId, v.manifest)) as { chunks: { hash: string }[]; content_hash: string };
	const hasher = new core.ContentHasher();
	try {
		// download ahead, but decrypt and hand on in file order
		const ahead: Promise<Uint8Array>[] = [];
		let next = 0;
		for (const c of manifest.chunks) {
			while (ahead.length < PARALLEL && next < manifest.chunks.length) {
				const { hash } = manifest.chunks[next++];
				const p = retrying(() => fetchChunk(`/chunks/${hash}`));
				p.catch(() => {}); // reported when its turn comes
				ahead.push(p);
			}
			const plain = core.decrypt_chunk(key, nodeId, await ahead.shift()!, c.hash);
			hasher.update(plain);
			yield plain;
		}
		if (hasher.finalize() !== manifest.content_hash) throw new Error('Downloaded data failed its integrity check.');
	} finally {
		hasher.free();
	}
}

export async function* downloadChunks(node: FsNode, version?: string): AsyncGenerator<Uint8Array> {
	const key = await nodeKey(node.id);
	const vid = version ?? node.headVersion;
	if (!vid) return;
	const v = await api<VersionDto>('GET', `/versions/${vid}`);
	yield* readChunks(key, node.id, v, (p) => apiGetBytes(p));
}

export async function downloadBlob(node: FsNode, version?: string, onProgress?: (p: Progress) => void, mime?: string): Promise<Blob> {
	const parts: BlobPart[] = [];
	let done = 0;
	for await (const c of downloadChunks(node, version)) {
		parts.push(c as unknown as BlobPart);
		done += c.length;
		onProgress?.({ done, total: node.size });
	}
	return new Blob(parts, mime ? { type: mime } : undefined);
}

/** Save to disk. Streams straight to a file where the browser supports it, otherwise via a Blob. */
export async function saveToDisk(node: FsNode, version?: string, onProgress?: (p: Progress) => void) {
	const picker = (window as any).showSaveFilePicker as undefined | ((o: any) => Promise<any>);
	if (picker && node.size > 64 * 1024 * 1024) {
		const handle = await picker({ suggestedName: downloadName(node) });
		const w = await handle.createWritable();
		let done = 0;
		try {
			for await (const c of downloadChunks(node, version)) {
				await w.write(c);
				done += c.length;
				onProgress?.({ done, total: node.size });
			}
			await w.close();
		} catch (e) {
			await w.abort?.();
			throw e;
		}
		return;
	}
	saveAs(await downloadBlob(node, version, onProgress), downloadName(node));
}

// ---------- apps ----------

/** A Mac app is a folder, shown and downloaded as one thing. */
export const isApp = (n: FsNode) => n.kind === 'folder' && n.name.toLowerCase().endsWith('.app');

async function appEntries(folder: FsNode, path: string, out: ZipEntry[]) {
	out.push({ name: `${path}/`, mode: FOLDER | 0o755, mtime: folder.mtime || folder.updatedAt, size: 0 });
	for (const n of (await listUnchecked(folder.id)).sort(byName)) {
		const name = `${path}/${n.name}`;
		const mtime = n.mtime || n.updatedAt;
		if (n.kind === 'folder') await appEntries(n, name, out);
		else if (n.link !== undefined) {
			const target = new TextEncoder().encode(n.link);
			out.push({ name, mode: LINK | 0o755, mtime, size: target.length, data: [target] });
		} else if (n.kind === 'file') {
			if (!n.headVersion) throw new Error(`“${n.name}” in this app has not finished uploading.`);
			// the content is only fetched when the zip gets to it
			const data = { [Symbol.asyncIterator]: () => downloadChunks(n) };
			out.push({ name, mode: FILE | (n.executable ? 0o755 : 0o644), mtime, size: n.size, data });
		}
	}
}

/** Save an app folder as `Name.app.zip`, which unpacks into an app that still starts. */
export async function saveApp(folder: FsNode, onProgress?: (p: Progress) => void) {
	const fileName = `${folder.name}.zip`;
	const picker = (window as any).showSaveFilePicker as undefined | ((o: any) => Promise<any>);
	// must be asked for first, while the click still counts as the user's
	const w = picker ? await (await picker({ suggestedName: fileName })).createWritable() : null;
	const parts: BlobPart[] = [];
	try {
		const entries: ZipEntry[] = [];
		await appEntries(folder, folder.name, entries);
		const total = entries.reduce((n, e) => n + e.size, 0);
		let done = 0;
		await writeZip(entries, async (chunk) => {
			if (w) await w.write(chunk);
			else parts.push(chunk as unknown as BlobPart);
			done += chunk.length;
			onProgress?.({ done: Math.min(done, total), total });
		});
		await w?.close();
	} catch (e) {
		await w?.abort?.();
		throw e;
	}
	if (!w) saveAs(parts, fileName);
}

// ---------- versions ----------

export async function versionsOf(node: FsNode): Promise<FileVersion[]> {
	const key = await nodeKey(node.id);
	const list = await api<VersionDto[]>('GET', `/nodes/${node.id}/versions`);
	return list.map((v) => {
		const m = JSON.parse(core.open_manifest(key, node.id, v.manifest));
		return { id: v.id, parentVersion: v.parent_version, size: m.size, createdAt: v.created_at, device: v.device, contentHash: m.content_hash };
	});
}

export async function restoreVersion(node: FsNode, versionId: string) {
	const head = (await api<NodeDto>('GET', `/nodes/${node.id}`)).head_version;
	const old = await api<VersionDto>('GET', `/versions/${versionId}`);
	await api('POST', `/nodes/${node.id}/versions`, { id: core.new_uuid(), base_version: head, size: old.size, manifest: old.manifest, chunks: old.chunks });
}

// ---------- sharing ----------

export interface Share {
	id: string;
	node_id: string;
	grantee: string;
	permission: 'rw' | 'ro';
}
export interface LinkInfo {
	id: string;
	node_id: string;
	has_password: boolean;
	expires_at: number | null;
	max_downloads: number | null;
	downloads: number;
	/** Running or just ended downloads; missing on older servers. */
	active?: Transfer[];
}

export interface Transfer {
	node_id: string;
	sent: number;
	total: number;
	state: 'active' | 'done' | 'stopped';
}

export const listShares = (nodeId: string) => api<Share[]>('GET', `/shares?node_id=${nodeId}`);
export const removeShare = (id: string) => api('DELETE', `/shares/${id}`);

export async function shareWith(nodeId: string, username: string, permission: 'rw' | 'ro') {
	const { public_key, pq_public_key } = await api<{ public_key: string; pq_public_key?: string }>('GET', `/users/${encodeURIComponent(username.toLowerCase())}/pubkey`).catch((e) => {
		throw e instanceof ApiError && e.status === 404 ? new Error(`There is no user called “${username}”.`) : e;
	});
	const key = await nodeKey(nodeId);
	return api<Share>('POST', '/shares', { node_id: nodeId, grantee: username, permission, sealed_key: core.share_key_with(public_key, pq_public_key ?? '', key, nodeId) });
}

export const listLinks = (nodeId: string) => api<LinkInfo[]>('GET', `/links?node_id=${nodeId}`);
export const removeLink = (id: string) => api('DELETE', `/links/${id}`);

export async function createLink(nodeId: string, opts: { password?: string; expiresAt?: number; maxDownloads?: number }): Promise<string> {
	const key = await nodeKey(nodeId);
	const env = JSON.parse(core.make_link_envelope(key, nodeId));
	const r = await api<{ id: string; token: string }>('POST', '/links', {
		node_id: nodeId,
		password: opts.password || null,
		expires_at: opts.expiresAt ?? null,
		max_downloads: opts.maxDownloads ?? null,
		key_envelope: env.envelope
	});
	return `${location.origin}/s/${r.token}#k=${env.link_key}`;
}

// ---------- key/value ----------

export interface KvEntry {
	key: string;
	value: Uint8Array;
	version: number;
}

export const createNamespace = async (parent: string | null, name: string) => (await createNode(parent, 'kv', name)).node;

export async function kvList(ns: string, prefix = ''): Promise<KvEntry[]> {
	const key = await nodeKey(ns);
	const list = await api<{ key: string; value: string; version: number }[]>('GET', `/kv/${ns}/list?prefix=${encodeURIComponent(prefix)}`);
	return list.map((e) => ({ key: e.key, version: e.version, value: core.decrypt_kv(key, ns, e.key, e.value) }));
}

export async function kvPut(ns: string, k: string, value: Uint8Array, ifVersion?: number): Promise<KvEntry> {
	const key = await nodeKey(ns);
	const e = await api<{ key: string; version: number }>('PUT', `/kv/${ns}/e/${encodeURIComponent(k)}`, { value: core.encrypt_kv(key, ns, k, value), if_version: ifVersion ?? null });
	return { key: e.key, version: e.version, value };
}

export const kvDelete = (ns: string, k: string, ifVersion?: number) => api('DELETE', `/kv/${ns}/e/${encodeURIComponent(k)}${ifVersion !== undefined ? `?if_version=${ifVersion}` : ''}`);

// ---------- public links (no account) ----------

export class PublicLink {
	private keysById = new Map<string, string>();
	root!: FsNode;
	constructor(
		public token: string,
		private linkKey: string,
		private password: string | null
	) {}

	private headers(): Record<string, string> {
		return this.password ? { 'x-link-password': this.password } : {};
	}
	private get<T>(path: string) {
		return api<T>('GET', `/public/${this.token}${path}`, undefined, { token: null, headers: this.headers() });
	}

	async open(): Promise<FsNode> {
		const r = await this.get<{ node: NodeDto; key_envelope: string }>('');
		const key = core.open_link_envelope(this.linkKey, r.node.id, r.key_envelope);
		this.keysById.set(r.node.id, key);
		this.root = decrypt({ ...r.node, access: 'ro' }, key);
		return this.root;
	}

	async list(parent: FsNode): Promise<FsNode[]> {
		const pk = this.keysById.get(parent.id)!;
		const list = await this.get<NodeDto[]>(`/nodes?parent=${parent.id}`);
		return list
			.map((dto) => {
				const k = core.unwrap_node_key(pk, dto.id, dto.wrapped_key);
				this.keysById.set(dto.id, k);
				return decrypt({ ...dto, access: 'ro' }, k);
			})
			.sort(byName);
	}

	async *chunks(node: FsNode): AsyncGenerator<Uint8Array> {
		// lets the owner of the link watch the progress
		const headers = { ...this.headers(), 'x-download-id': core.new_uuid() };
		const v = await api<VersionDto>('GET', `/public/${this.token}/versions/${node.id}`, undefined, { token: null, headers });
		yield* readChunks(this.keysById.get(node.id)!, node.id, v, (p) => apiGetBytes(`/public/${this.token}${p}`, headers, null));
	}

	/** Streams into a file where the browser supports it, so that large files need not fit into memory. */
	async save(node: FsNode, onProgress?: (p: Progress) => void) {
		const picker = (window as any).showSaveFilePicker as undefined | ((o: any) => Promise<any>);
		// must be asked for first, while the click still counts as the user's
		const w = picker && node.size > 64 * 1024 * 1024 ? await (await picker({ suggestedName: downloadName(node) })).createWritable() : null;
		const parts: BlobPart[] = [];
		let done = 0;
		try {
			onProgress?.({ done, total: node.size });
			for await (const c of this.chunks(node)) {
				if (w) await w.write(c);
				else parts.push(c as unknown as BlobPart);
				done += c.length;
				onProgress?.({ done, total: node.size });
			}
			await w?.close();
		} catch (e) {
			await w?.abort?.();
			throw e;
		}
		if (!w) saveAs(parts, downloadName(node));
	}
}

const MIME: Record<string, string> = {
	txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json', yaml: 'application/yaml', yml: 'application/yaml',
	xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
	gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', mp4: 'video/mp4', mov: 'video/quicktime', doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

/**
 * Hand a decrypted file to the browser's download. Browsers decide the saved name from the `download` attribute, but some
 * (Safari) fall back to "Unknown" for a blob without a type, so the type comes from the extension, and the link is
 * attached to the page while it is clicked (Firefox).
 */
export function saveAs(data: BlobPart[] | Blob, name: string) {
	const type = MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
	const blob = data instanceof Blob ? new Blob([data], { type: data.type || type }) : new Blob(data, { type });
	const url = URL.createObjectURL(blob);
	const a = Object.assign(document.createElement('a'), { href: url, download: name, hidden: true });
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
