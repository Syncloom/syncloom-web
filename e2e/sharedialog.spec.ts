import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';

// Layout regression test for the Share dialog: a very long public link and several existing links
// must neither widen the dialog nor push the per-link delete buttons out of view.
// Needs a FRESH stack (it creates the first account). Run once per engine, see playwright.share.config.ts.

const SHOTS = '/e2e/shots';
fs.mkdirSync(SHOTS, { recursive: true });
const PASSWORD = 'correct horse battery staple';

function base32(s: string): Buffer {
	const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	let bits = '';
	for (const ch of s.replace(/[\s=]/g, '').toUpperCase()) bits += A.indexOf(ch).toString(2).padStart(5, '0');
	const out: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
	return Buffer.from(out);
}
function totp(secret: string): string {
	const buf = Buffer.alloc(8);
	buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
	const h = crypto.createHmac('sha1', base32(secret)).update(buf).digest();
	const o = h[19] & 0xf;
	return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0');
}

test('share dialog stays inside its panel with a long link and several links', async ({ page, browserName }) => {
	await page.goto('/');
	await page.getByLabel('Username').fill('admin');
	await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
	await page.getByLabel('Repeat password').fill(PASSWORD);
	await page.getByRole('button', { name: 'Continue' }).click();
	await expect(page.getByRole('heading', { name: 'Save your recovery key' })).toBeVisible({ timeout: 30_000 });
	await page.getByLabel('I have stored it somewhere safe').check();
	await page.getByRole('button', { name: 'Continue' }).click();
	await page.getByLabel(/^Name/).fill('Pixel');
	await page.getByRole('button', { name: /Authenticator app/ }).click();
	const secret = (await page.locator('.secret').innerText()).replace(/\s/g, '');
	await page.locator('#totp-code').fill(totp(secret));
	await page.getByRole('button', { name: 'Verify and add' }).click();
	await expect(page.getByRole('heading', { name: 'You are protected' })).toBeVisible();
	await page.getByRole('button', { name: 'Open my files' }).click();
	await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible({ timeout: 30_000 });

	// the installed versions are visible, and the web build and the server agree
	const ver = page.getByRole('link', { name: /^Syncloom \d/ });
	await expect(ver).toHaveText(/^Syncloom \d+\.\d+\.\d+$/);
	await expect(ver).not.toHaveClass(/warn/);

	await page.locator('input[type=file]').first().setInputFiles({ name: 'Herz_Ultraschall_Bilder_mit_Reader.zip', mimeType: 'application/zip', buffer: Buffer.from('zip') });
	const row = page.getByRole('row', { name: /Herz_Ultraschall/ });
	await expect(row).toBeVisible({ timeout: 30_000 });
	await row.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Share…' }).click();
	await page.getByRole('tab', { name: /Public link/ }).click();

	const dialog = page.getByRole('dialog');
	// three links: one that expires, one with a limit, one with neither
	for (const [days, max] of [['3', ''], ['', '5'], ['', '']]) {
		await dialog.getByLabel(/Expires after/).fill(days);
		await dialog.getByLabel(/Download limit/).fill(max);
		await dialog.getByRole('button', { name: 'Create link' }).click();
		await expect(dialog.locator('.fresh code')).toBeVisible();
	}
	await expect(dialog.getByRole('button', { name: 'Delete link' })).toHaveCount(3);
	await page.waitForTimeout(400);
	await page.screenshot({ path: `${SHOTS}/share-${browserName}.png` });

	const panel = (await dialog.boundingBox())!;
	// nothing may be wider than the panel, and every delete button must be fully inside it
	expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), 'panel has no horizontal overflow').toBe(true);
	expect(await dialog.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth), 'body has no horizontal overflow').toBe(true);
	for (const b of await dialog.getByRole('button', { name: 'Delete link' }).all()) {
		const r = (await b.boundingBox())!;
		expect(r.x + r.width, 'delete button inside the panel').toBeLessThanOrEqual(panel.x + panel.width);
		await expect(b).toBeInViewport({ ratio: 1 });
	}
	const copy = (await dialog.getByRole('button', { name: /Copy/ }).boundingBox())!;
	expect(copy.x + copy.width).toBeLessThanOrEqual(panel.x + panel.width);

	// a future expiry must not read "just now"
	await expect(dialog.getByText('expires just now')).toHaveCount(0);
	await expect(dialog.getByText(/expires in 3 days|expires in 2 days/)).toHaveCount(1);
});
