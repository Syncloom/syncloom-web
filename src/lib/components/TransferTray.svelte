<script lang="ts">
	import { formatBytes, transferRate } from '$lib/format';
	import Icon from './Icon.svelte';

	type Item = { id: number; name: string; done: number; total: number; started?: number; state: string; error?: string; ctl: AbortController };
	let { store, kind, clear }: { store: { items: Item[]; open: boolean }; kind: 'upload' | 'download'; clear: () => void } = $props();

	const words = $derived(kind === 'upload' ? { plural: 'Uploads', running: 'Uploading' } : { plural: 'Downloads', running: 'Downloading' });
	const running = (i: Item) => i.state === 'queued' || i.state === 'uploading' || i.state === 'downloading';
	const active = $derived(store.items.filter(running).length);
	const total = $derived(store.items.reduce((a, i) => a + i.total, 0));
	const done = $derived(store.items.reduce((a, i) => a + (i.state === 'done' ? i.total : i.done), 0));
	const failed = $derived(store.items.filter((i) => i.state === 'error').length);
	const percent = (i: Item) => (i.total ? Math.floor((i.done / i.total) * 100) : 0);

	// a finished batch disappears by itself after a few seconds; failures stay until dismissed
	$effect(() => {
		if (!store.items.length || active || failed) return;
		const t = setTimeout(clear, 4000);
		return () => clearTimeout(t);
	});
</script>

{#if store.items.length}
	<section class="tray card" aria-label={words.plural}>
		<header>
			<button class="title" onclick={() => (store.open = !store.open)} aria-expanded={store.open}>
				<span class="ring" style="--p:{total ? (done / total) * 100 : 100}"><i></i></span>
				<span>
					<b>{active ? `${words.running} ${active} item${active > 1 ? 's' : ''}` : failed ? `${failed} failed` : `${words.plural} complete`}</b>
					<small class="muted">{formatBytes(done)} of {formatBytes(total)}</small>
				</span>
			</button>
			<button class="btn ghost icon sm" onclick={clear} aria-label="Clear finished" title="Clear finished"><Icon name="check" size={16} /></button>
			<button class="btn ghost icon sm" onclick={() => (store.open = !store.open)} aria-label="Toggle"><Icon name={store.open ? 'chevdown' : kind} size={16} /></button>
		</header>
		{#if store.open}
			<ul>
				{#each store.items as it (it.id)}
					<li class={it.state}>
						<span class="name" title={it.name}>{it.name}</span>
						{#if running(it)}
							<div class="bar"><i style="width:{it.total ? (it.done / it.total) * 100 : 5}%"></i></div>
							<button class="btn ghost icon sm" onclick={() => it.ctl.abort()} aria-label="Cancel {kind}"><Icon name="x" size={14} /></button>
							{#if kind === 'download'}
								<small class="muted">{percent(it)} % · {formatBytes(it.done)} of {formatBytes(it.total)} · {transferRate(it.done, it.total, it.started ?? 0)}</small>
							{/if}
						{:else if it.state === 'done'}
							<span class="state ok"><Icon name="check" size={15} /></span>
						{:else}
							<span class="state bad" title={it.error}>{it.state === 'cancelled' ? 'Cancelled' : 'Failed'}</span>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/if}

<style>
	.tray {
		pointer-events: auto;
		box-shadow: var(--shadow-lg);
		overflow: hidden;
		animation: pop 0.25s var(--ease);
	}
	header {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 10px 10px 10px 14px;
	}
	.title {
		flex: 1;
		display: flex;
		align-items: center;
		gap: 12px;
		background: none;
		border: 0;
		text-align: left;
		padding: 0;
	}
	.title small {
		display: block;
	}
	.ring {
		width: 30px;
		height: 30px;
		border-radius: 50%;
		background: conic-gradient(var(--accent) calc(var(--p) * 1%), var(--border) 0);
		display: grid;
		place-items: center;
	}
	.ring i {
		width: 22px;
		height: 22px;
		border-radius: 50%;
		background: var(--surface);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0 8px 8px;
		max-height: 260px;
		overflow: auto;
		border-top: 1px solid var(--border);
	}
	li {
		display: grid;
		grid-template-columns: 1fr 90px auto;
		align-items: center;
		gap: 10px;
		padding: 8px 6px;
		font-size: 13px;
	}
	li.done,
	li.error,
	li.cancelled {
		grid-template-columns: 1fr auto;
	}
	li small {
		grid-column: 1 / -1;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.bar {
		height: 5px;
		border-radius: 9px;
		background: var(--border);
		overflow: hidden;
	}
	.bar i {
		display: block;
		height: 100%;
		background: var(--accent-grad);
		transition: width 0.2s;
	}
	.state.ok {
		color: var(--ok);
	}
	.state.bad {
		color: var(--danger);
		font-weight: 600;
		font-size: 12px;
	}
</style>
