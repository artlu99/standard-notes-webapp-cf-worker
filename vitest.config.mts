import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.test.jsonc' },
		}),
	],
	test: {
		// Only this repository's own specs. Vitest's default pattern matches
		// `*.spec.*` and `*.test.*` anywhere in the project, public/ included —
		// and public/ is content taken from an untrusted image, which no test
		// run may pick up and execute.
		include: ['test/**/*.spec.ts'],
	},
});
