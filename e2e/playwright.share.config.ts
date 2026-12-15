import { defineConfig } from '@playwright/test';

// Runs the share-dialog layout test in one browser engine: BROWSER=chromium|webkit|firefox
const browserName = (process.env.BROWSER ?? 'chromium') as 'chromium' | 'webkit' | 'firefox';
export default defineConfig({
	testDir: '.',
	testMatch: 'sharedialog.spec.ts',
	timeout: 120_000,
	workers: 1,
	reporter: [['list']],
	globalSetup: './proxy.ts',
	use: { baseURL: 'http://localhost:8088', browserName, headless: true, viewport: { width: 1100, height: 800 }, trace: 'off' }
});
