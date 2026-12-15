import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };

export default defineConfig({
	plugins: [sveltekit()],
	// shown in the UI; the Docker build passes the image version as SYNCLOOM_VERSION
	define: { __APP_VERSION__: JSON.stringify((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SYNCLOOM_VERSION || pkg.version) },
	server: {
		// `npm run dev` talks to a server on :8080 (see syncloom-deploy/docker-compose.dev.yml)
		proxy: {
			'/api': 'http://localhost:8080',
			'/health': 'http://localhost:8080',
			'/syncloom.sync.v1.Sync': 'http://localhost:8080'
		}
	},
	build: { target: 'es2022' },
	test: { include: ['src/**/*.test.ts'] }
});
