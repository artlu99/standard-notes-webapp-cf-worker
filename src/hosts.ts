/**
 * Upstream Standard Notes hosts and the proxied hosts they are rewritten to.
 * Shared between the Worker (runtime rewrites of the served SPA) and
 * scripts/compute-bundle-hashes.ts, which must hash exactly the bytes the
 * browser will execute — i.e. post-rewrite — so both sides import these
 * constants from here. No "cloudflare:" imports allowed in this module.
 */
export const APP_ORIGIN = 'https://sn.artlu.xyz';

export const API_PROXY_HOST = 'api.sn.artlu.xyz';
export const FILES_PROXY_HOST = 'files.sn.artlu.xyz';
export const SOCKETS_PROXY_HOST = 'sockets.sn.artlu.xyz';

export const UPSTREAM_API_ORIGIN = 'https://api.standardnotes.com';
export const UPSTREAM_FILES_ORIGIN = 'https://files.standardnotes.com';
export const UPSTREAM_SOCKETS_URL = 'wss://sockets.standardnotes.com';

export const FILES_PROXY_ORIGIN = `https://${FILES_PROXY_HOST}`;
export const API_PROXY_ORIGIN = `https://${API_PROXY_HOST}`;
export const SOCKETS_PROXY_URL = `wss://${SOCKETS_PROXY_HOST}`;

/**
 * Proxy host -> upstream origin, one route per proxied host (consumed by
 * src/index.ts). Websocket handshakes are opened with fetch, which takes an
 * http(s) URL even though the proxied scheme is wss — hence the https form of
 * the sockets upstream derived from UPSTREAM_SOCKETS_URL. Notes stay
 * end-to-end encrypted; the proxies only ever see metadata.
 */
export const PROXY_ROUTES: Record<string, string> = {
	[API_PROXY_HOST]: UPSTREAM_API_ORIGIN,
	[FILES_PROXY_HOST]: UPSTREAM_FILES_ORIGIN,
	[SOCKETS_PROXY_HOST]: UPSTREAM_SOCKETS_URL.replace('wss://', 'https://'),
};

/**
 * Rewrites the baked-in upstream Standard Notes hosts to their proxies. The
 * order and exact set of replacements must stay in sync with the manifest
 * generation script (which hashes the rewritten output).
 */
export function applyHostRewrites(text: string): string {
	return text
		.replaceAll(UPSTREAM_API_ORIGIN, API_PROXY_ORIGIN)
		.replaceAll(UPSTREAM_FILES_ORIGIN, FILES_PROXY_ORIGIN)
		.replaceAll(UPSTREAM_SOCKETS_URL, SOCKETS_PROXY_URL);
}
