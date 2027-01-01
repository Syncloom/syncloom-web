// Large downloads in browsers that cannot write into a file the user picks (Safari, Firefox): the file is
// collected in the browser's private storage instead of in memory. Needs a fresh stack.
//   npx playwright test bigdownload.spec.ts
import { test, expect, chromium, firefox, webkit, type Page, type BrowserType } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PASSWORD = 'correct horse battery staple';
const SOURCE = '/tmp/large.bin';
const SIZE = 80 * 1024 * 1024; // above the 64 MB that are held in memory

function base32(s: string): Buffer {
	let bits = '';
	for (const ch of s.replace(/[\s=]/g, '').toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
	return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}
function totp(secret: string): string {
	const buf = Buffer.alloc(8);
	buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
	const h = crypto.createHmac('sha1', base32(secret)).update(buf).digest();
	return String((h.readUInt32BE(h[19] & 0xf) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const hashOf = (path: string) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/** What is left in the private storage. */
const stored = (page: Page) =>
	page.evaluate(async () => {
		const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
		const out: { name: string; size: number }[] = [];
		for await (const [name, handle] of (dir as any).entries()) out.push({ name, size: (await handle.getFile()).size });
		return out;
	});

/** A browser with a profile on disk (private windows have no storage) and without the save dialog. */
async function profile(type: BrowserType, without: 'serviceWorker'[] = []) {
	const ctx = await type.launchPersistentContext(fs.mkdtempSync('/tmp/profile-'), { acceptDownloads: true, baseURL: 'http://localhost:8088' });
	await ctx.addInitScript((without) => {
		delete (window as any).showSaveFilePicker;
		for (const name of without) Object.defineProperty(navigator, name, { value: undefined });
	}, without);
	const page = await ctx.newPage();
	page.on('pageerror', (e) => console.log('PAGE ERROR:', e.message));
	page.on('console', (m) => m.type() === 'error' && console.log('CONSOLE ERROR:', m.text()));
	return { ctx, page };
}

test.describe.serial('large downloads', () => {
	let owner: Awaited<ReturnType<typeof profile>>;
	let linkUrl = '';
	let expected = '';

	test.beforeAll(async () => {
		fs.writeFileSync(SOURCE, crypto.randomBytes(SIZE));
		expected = hashOf(SOURCE);
		owner = await profile(chromium);
	});
	test.afterAll(() => owner.ctx.close());

	test('set up an account, upload a large file and share it', async () => {
		const page = owner.page;
		await page.goto('/');
		await page.getByLabel('Username').fill('admin');
		await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
		await page.getByLabel('Repeat password').fill(PASSWORD);
		await page.getByRole('button', { name: 'Continue' }).click();
		await page.getByLabel('I have stored it somewhere safe').check({ timeout: 30_000 });
		await page.getByRole('button', { name: 'Continue' }).click();
		await page.getByRole('button', { name: /Authenticator app/ }).click();
		await page.locator('#totp-code').fill(totp((await page.locator('.secret').innerText()).replace(/\s/g, '')));
		await page.getByRole('button', { name: 'Verify and add' }).click();
		await page.getByRole('button', { name: 'Open my files' }).click();

		await page.locator('input[type=file]').first().setInputFiles(SOURCE);
		await expect(page.getByText('Uploads complete')).toBeVisible({ timeout: 90_000 });
		await page.getByRole('row', { name: /large\.bin/ }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Share…' }).click();
		await page.getByRole('tab', { name: /Public link/ }).click();
		await page.getByRole('button', { name: 'Create link' }).click();
		linkUrl = (await page.locator('.fresh code').innerText()).trim();
		await page.keyboard.press('Escape');
	});

	for (const type of [chromium, firefox, webkit]) {
		test(`public link in ${type.name()}: streamed into the download, byte for byte`, async () => {
			const { ctx, page } = await profile(type);
			await page.goto(linkUrl);
			const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download/ }).click()]);
			expect(d.suggestedFilename()).toBe('large.bin');
			expect(hashOf((await d.path())!)).toBe(expected);
			await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
			await ctx.close();
		});
	}

	test('a streamed download that fails is reported as failed, not saved half', async () => {
		const { ctx, page } = await profile(chromium);
		await page.goto(linkUrl);
		await page.route('**/public/*/chunks/*', (route) => route.fulfill({ status: 404, body: '{}' }));
		const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download/ }).click()]);
		expect(await d.failure()).toBeTruthy();
		await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
		await ctx.close();
	});

	test('without a service worker the file is collected on disk', async () => {
		for (const type of [chromium, firefox]) {
			const { ctx, page } = await profile(type, ['serviceWorker']);
			await page.goto(linkUrl);
			const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download/ }).click()]);
			expect(hashOf((await d.path())!)).toBe(expected);
			expect((await stored(page)).map((f) => f.size).sort((a, b) => a - b)).toEqual([0, SIZE]); // the copy and its "done" marker
			// a finished copy stays for a while (the browser may still be reading it)
			await page.reload();
			await expect(page.getByRole('heading', { name: 'large.bin' })).toBeVisible();
			expect(await stored(page)).toHaveLength(2);
			await ctx.close();
		}
	});

	// the WebKit build for Linux has no private storage, which makes it the browser to test the fallback in
	test('without either, a file of moderate size is still downloaded from memory', async () => {
		const { ctx, page } = await profile(webkit, ['serviceWorker']);
		await page.goto(linkUrl);
		expect(await page.evaluate(() => !!navigator.storage?.getDirectory)).toBe(false);
		const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download/ }).click()]);
		expect(hashOf((await d.path())!)).toBe(expected);
		await ctx.close();
	});

	test('signed-in download is streamed too and shows its progress', async () => {
		const page = owner.page;
		const chunks = /\/api\/.*\/chunks\/[0-9a-f]+$/;
		const hold = async () => {
			let release!: () => void;
			const held = new Promise<void>((r) => (release = r));
			await page.route(chunks, async (route) => (await held, route.continue()));
			return async () => (release(), await page.unrouteAll({ behavior: 'wait' }));
		};
		const tray = page.getByRole('region', { name: 'Downloads' });
		const button = page.getByRole('button', { name: 'Download large.bin' });

		let release = await hold();
		const downloading = page.waitForEvent('download');
		await button.click({ force: true });
		await expect(tray).toContainText('Downloading 1 item');
		await expect(tray).toContainText('0 %');
		// it keeps running, and stays in view, on another page
		await page.getByRole('link', { name: 'Trash' }).click();
		await expect(tray).toContainText('large.bin');
		await page.screenshot({ path: '/e2e/shots/21-download-progress.png' });
		await release();
		expect(hashOf((await (await downloading).path())!)).toBe(expected);
		await expect(tray).toContainText('Downloads complete');
		await expect(tray).toBeHidden({ timeout: 10_000 });

		// cancelling stops it and leaves no half copy
		await page.getByRole('link', { name: 'Files' }).click();
		release = await hold();
		await button.click({ force: true });
		await tray.getByRole('button', { name: 'Cancel download' }).click();
		await release();
		await expect(tray).toContainText('Cancelled');
		await expect(tray).toBeHidden({ timeout: 10_000 });
	});

	test('a large app is zipped into the download', async () => {
		const page = owner.page;
		await page.getByRole('button', { name: 'Folder', exact: true }).click();
		await page.getByRole('dialog').locator('input').fill('Big.app');
		await page.getByRole('button', { name: 'Create' }).click();
		await page.getByRole('row', { name: /Big\.app/ }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Show contents' }).click();
		await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
		await page.locator('input[type=file]').first().setInputFiles(SOURCE);
		await expect(page.getByText('Uploads complete')).toBeVisible({ timeout: 90_000 });
		await page.getByRole('button', { name: /My files/ }).click();

		const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download Big.app' }).click({ force: true })]);
		expect(d.suggestedFilename()).toBe('Big.app.zip');
		const zip = fs.readFileSync((await d.path())!);
		expect(zip.includes('Big.app/large.bin') && zip.includes(fs.readFileSync(SOURCE))).toBe(true);
	});

	test('a failed download leaves nothing behind, and abandoned copies are deleted', async () => {
		const { ctx, page } = await profile(firefox, ['serviceWorker']);
		await page.goto(linkUrl);
		await page.route('**/public/*/chunks/*', (route) => route.fulfill({ status: 404, body: '{}' }));
		await page.getByRole('button', { name: /Download/ }).click();
		await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled({ timeout: 30_000 });
		await expect.poll(() => stored(page)).toEqual([]);

		// as left behind by a tab that was closed half way
		await page.evaluate(async () => {
			const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
			await dir.getFileHandle('abandoned', { create: true });
		});
		await page.reload();
		// names only: in Firefox a file that is being read cannot be deleted
		const names = () =>
			page.evaluate(async () => {
				const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
				const out: string[] = [];
				for await (const name of (dir as any).keys()) out.push(name);
				return out;
			});
		await expect.poll(names).toEqual([]);
		await ctx.close();
	});

	test('not enough room: says so before fetching anything', async () => {
		const { ctx, page } = await profile(firefox, ['serviceWorker']);
		await page.addInitScript(() => (navigator.storage.estimate = async () => ({ quota: 1024 * 1024, usage: 0 })));
		let fetched = 0;
		page.on('request', (r) => /\/public\/[^/]+\/(chunks|versions)\//.test(r.url()) && fetched++);
		await page.goto(linkUrl);
		await page.getByRole('button', { name: /Download/ }).click();
		await expect(page.getByText(/does not have enough room/)).toBeVisible();
		await page.screenshot({ path: '/e2e/shots/20-no-room.png' });
		expect(fetched).toBe(0);
		await ctx.close();
	});
});
