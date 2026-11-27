import { describe, it, expect } from 'vitest';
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
