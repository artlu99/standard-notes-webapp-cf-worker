import { describe, expect, it } from 'vitest';
import { FORWARDED_REQUEST_HEADER_PREFIXES, FORWARDED_REQUEST_HEADERS } from '../src/request-headers';

// The app bundle, as text. It is read, never run: the app's own request code
// is the evidence for the allowlist, and this fails when a new emission makes
// the app send a header the proxies would then drop.
const appBundle = import.meta.glob('../public/app.js', { query: '?raw', import: 'default', eager: true })['../public/app.js'];

/** The headers the app attaches per call (`customHeaders: [{ key: … }]` in snjs). */
function attachedHeaders(bundle: string): string[] {
	const names = new Set<string>();
	for (const match of bundle.matchAll(/\bkey:(["'])([A-Za-z0-9-]+)\1/g)) {
		const name = match[2].toLowerCase();
		// Only names shaped like a header: `key:` also keys unrelated maps
		// (by single letters, words such as "root").
		if (name.includes('-') || name === 'range') names.add(name);
	}
	return [...names].sort();
}

describe('FORWARDED_REQUEST_HEADERS (what a proxy forwards)', () => {
	it('is exactly the headers the app sets', () => {
		expect([...FORWARDED_REQUEST_HEADERS].sort()).toEqual(
			[
				'authorization',
				'content-type',
				'content-length',
				'range',
				'x-snjs-version',
				'x-application-version',
				'x-valet-token',
				'x-server-password',
				'x-chunk-id',
				'x-chunk-size',
				'x-offline-token',
				'x-shared-vault-owner-context',
				'upgrade',
			].sort(),
		);
		expect([...FORWARDED_REQUEST_HEADER_PREFIXES]).toEqual(['sec-websocket-']);
	});

	it('holds nothing that speaks for the client or for the proxy itself', () => {
		for (const name of [
			'cookie',
			'host',
			'origin',
			'referer',
			'user-agent',
			'connection',
			'forwarded',
			'x-forwarded-for',
			'x-forwarded-host',
			'x-forwarded-proto',
			'x-real-ip',
			'cf-connecting-ip',
			'x-original-url',
			'x-rewrite-url',
			'x-requested-with',
			'via',
		]) {
			expect(FORWARDED_REQUEST_HEADERS.has(name), name).toBe(false);
			expect(
				FORWARDED_REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix)),
				name,
			).toBe(false);
		}
	});

	it('covers every header the emitted app attaches to a request', () => {
		expect(attachedHeaders(appBundle)).toEqual([
			'content-type',
			'range',
			'x-chunk-id',
			'x-chunk-size',
			'x-offline-token',
			'x-server-password',
			'x-shared-vault-owner-context',
			'x-valet-token',
		]);
		for (const name of attachedHeaders(appBundle)) {
			expect(FORWARDED_REQUEST_HEADERS.has(name), name).toBe(true);
		}
		// And the ones its request code sets on every request (the bundle
		// spells them capitalized, e.g. "X-SNJS-Version").
		const bundle = appBundle.toLowerCase();
		for (const name of ['authorization', 'content-type', 'x-snjs-version', 'x-application-version']) {
			expect(bundle, name).toContain(`"${name}"`);
			expect(FORWARDED_REQUEST_HEADERS.has(name), name).toBe(true);
		}
	});
});
