import { describe, expect, it } from 'vitest';
import { API_PROXY_ORIGIN, FILES_PROXY_ORIGIN, SOCKETS_PROXY_URL } from '../src/hosts';
import { APP_CSP_HEADERS } from '../src/csp';

// src/csp.ts is what the browser is told about the app; these assertions pin
// it. The emitted documents are read as text (nothing from public/ runs) to
// tie the policy's script hashes to the bytes actually served.
const documents = import.meta.glob('../public/**/*.html', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

/** A policy string as `directive -> value`. */
function directives(policy: string): Record<string, string> {
	return Object.fromEntries(
		policy
			.split(';')
			.map((directive) => directive.trim())
			.filter(Boolean)
			.map((directive) => {
				const split = directive.indexOf(' ');
				return split === -1 ? [directive, ''] : [directive.slice(0, split), directive.slice(split + 1)];
			}),
	);
}

/** A directive's sources as an array (`'self'`, `https://…`, `blob:`, …). */
const sources = (policy: Record<string, string>, name: string): string[] => policy[name]?.split(' ') ?? [];

const [enforcedHeader, reportOnlyHeader] = APP_CSP_HEADERS;
const enforced = directives(enforcedHeader[1]);
const reportOnly = directives(reportOnlyHeader[1]);

describe('APP_CSP_HEADERS', () => {
	it('enforces, now, only what cannot break the app', () => {
		expect(enforcedHeader[0]).toBe('content-security-policy');
		expect(Object.keys(enforced).sort()).toEqual(['base-uri', 'frame-ancestors']);
		expect(enforced['frame-ancestors']).toBe("'self'");
		expect(enforced['base-uri']).toBe("'self'");
	});

	it('sends the full policy report-only, not enforced', () => {
		expect(reportOnlyHeader[0]).toBe('content-security-policy-report-only');
		expect(Object.keys(reportOnly).sort()).toEqual([
			'base-uri',
			'child-src',
			'connect-src',
			'default-src',
			'font-src',
			'form-action',
			'frame-ancestors',
			'frame-src',
			'img-src',
			'manifest-src',
			'media-src',
			'object-src',
			'script-src',
			'style-src',
		]);
	});

	// With a hash present, 'unsafe-inline' is ignored, so the emitted inline
	// scripts must be hashed in or they stop running: a new emission that
	// changes one fails here until the hash follows.
	it('runs scripts from this origin, the emitted inline scripts, and nothing else', async () => {
		expect(Object.keys(documents)).toContain('../public/index.html');
		const inlineScripts = new Set<string>();
		for (const html of Object.values(documents)) {
			for (const match of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
				inlineScripts.add(`'sha256-${await sha256(match[1])}'`);
			}
		}
		expect(inlineScripts.size).toBeGreaterThan(0);
		expect([...sources(reportOnly, 'script-src')].sort()).toEqual(["'self'", "'wasm-unsafe-eval'", ...inlineScripts].sort());
	});

	it('lets the app connect to this origin, the proxies, and no upstream host', () => {
		const connect = sources(reportOnly, 'connect-src');
		for (const needed of ["'self'", API_PROXY_ORIGIN, FILES_PROXY_ORIGIN, SOCKETS_PROXY_URL, 'blob:', 'data:']) {
			expect(connect, needed).toContain(needed);
		}
		for (const upstream of [
			'https://api.standardnotes.com',
			'https://files.standardnotes.com',
			'wss://sockets.standardnotes.com',
			'https://cdn.jsdelivr.net',
		]) {
			expect(connect, upstream).not.toContain(upstream);
		}
		// No wildcards: every host the app may talk to is named.
		expect(connect.filter((source) => source.includes('*'))).toEqual([]);
	});

	it('may be framed by this origin only', () => {
		expect(sources(reportOnly, 'frame-ancestors')).toEqual(["'self'"]);
	});

	it('falls back to this origin where a directive is not listed', () => {
		expect(sources(reportOnly, 'default-src')).toEqual(["'self'"]);
	});
});
