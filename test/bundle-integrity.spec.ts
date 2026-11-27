import { describe, it, expect, vi } from 'vitest';
// verifyAgainstManifest is pure (no KV cache), so a static import is fine;
// the verifyBundle integration tests re-import the module after
// vi.resetModules() to start from a cold manifest cache.
import { verifyAgainstManifest } from '../src/index';
import {
	API_PROXY_HOST,
	FILES_PROXY_HOST,
	PROXY_ROUTES,
	SOCKETS_PROXY_HOST,
	UPSTREAM_API_ORIGIN,
	UPSTREAM_FILES_ORIGIN,
	UPSTREAM_SOCKETS_URL,
	applyHostRewrites,
} from '../src/hosts';

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

describe('applyHostRewrites', () => {
	it('rewrites the three baked upstream hosts', () => {
		const input = [
			'https://api.standardnotes.com/v3/items',
			'https://files.standardnotes.com/va/ba',
			'wss://sockets.standardnotes.com/ws',
		].join(' ');
		const out = applyHostRewrites(input);
		expect(out).toContain('https://api.sn.artlu.xyz/v3/items');
		expect(out).toContain('https://files.sn.artlu.xyz/va/ba');
		expect(out).toContain('wss://sockets.sn.artlu.xyz/ws');
		expect(out).not.toContain('standardnotes.com');
	});
});

// src/hosts.ts is the single source of truth for the host mapping; these
// assertions pin exactly what it must contain, so a fresh clone (or a
// reconstructed hosts.ts) can be validated against literal expectations.
describe('PROXY_ROUTES (host mapping spec)', () => {
	it('routes exactly the three proxy hosts to the upstream origins', () => {
		expect(Object.keys(PROXY_ROUTES).sort()).toEqual([API_PROXY_HOST, FILES_PROXY_HOST, SOCKETS_PROXY_HOST].sort());
		expect(API_PROXY_HOST).toBe('api.sn.artlu.xyz');
		expect(FILES_PROXY_HOST).toBe('files.sn.artlu.xyz');
		expect(SOCKETS_PROXY_HOST).toBe('sockets.sn.artlu.xyz');
		expect(UPSTREAM_API_ORIGIN).toBe('https://api.standardnotes.com');
		expect(UPSTREAM_FILES_ORIGIN).toBe('https://files.standardnotes.com');
		expect(PROXY_ROUTES[API_PROXY_HOST]).toBe(UPSTREAM_API_ORIGIN);
		expect(PROXY_ROUTES[FILES_PROXY_HOST]).toBe(UPSTREAM_FILES_ORIGIN);
	});

	it('uses the https form of the sockets upstream for the handshake route', () => {
		expect(UPSTREAM_SOCKETS_URL).toBe('wss://sockets.standardnotes.com');
		expect(PROXY_ROUTES[SOCKETS_PROXY_HOST]).toBe('https://sockets.standardnotes.com');
		expect(UPSTREAM_SOCKETS_URL).toBe(PROXY_ROUTES[SOCKETS_PROXY_HOST].replace('https://', 'wss://'));
	});
});

describe('verifyAgainstManifest', () => {
	it('fails closed on a missing manifest', async () => {
		await expect(verifyAgainstManifest('/app.js', 'code', null)).resolves.toBe(false);
	});

	it('accepts pinned content whose hash matches', async () => {
		const content = "console.log('hi')";
		const manifest = { '/app.js': await sha256Hex(content) };
		await expect(verifyAgainstManifest('/app.js', content, manifest)).resolves.toBe(true);
	});

	it('rejects content that does not match the pin', async () => {
		const manifest = { '/app.js': await sha256Hex('original') };
		await expect(verifyAgainstManifest('/app.js', 'tampered', manifest)).resolves.toBe(false);
	});

	it('rejects paths missing from the manifest', async () => {
		const manifest = { '/app.js': await sha256Hex('code') };
		await expect(verifyAgainstManifest('/surprise.js', 'code', manifest)).resolves.toBe(false);
	});

	it('resolves directory URLs to their index.html', async () => {
		const content = '<html></html>';
		const manifest = {
			'/components/editor/index.html': await sha256Hex(content),
		};
		await expect(verifyAgainstManifest('/components/editor', content, manifest)).resolves.toBe(true);
	});

	it("verifies index.html pinned at '/'", async () => {
		const content = '<html></html>';
		const manifest = { '/': await sha256Hex(content) };
		await expect(verifyAgainstManifest('/', content, manifest)).resolves.toBe(true);
	});
});

describe('verifyBundle (KV integration)', () => {
	it('reads the manifest from KV and verifies against it', async () => {
		vi.resetModules();
		const { env } = await import('cloudflare:workers');
		const content = "console.log('pinned')";
		await env.BUNDLE_HASHES.put('bundle-manifest', JSON.stringify({ '/app.js': await sha256Hex(content) }));
		const { verifyBundle } = await import('../src/index');
		await expect(verifyBundle(env, '/app.js', content)).resolves.toBe(true);
	});

	it('fails closed when the KV key is missing', async () => {
		vi.resetModules();
		const { env } = await import('cloudflare:workers');
		await env.BUNDLE_HASHES.delete('bundle-manifest');
		const { verifyBundle } = await import('../src/index');
		await expect(verifyBundle(env, '/app.js', 'anything')).resolves.toBe(false);
	});
});
