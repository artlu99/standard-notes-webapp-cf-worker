/**
 * The request headers a proxy forwards upstream. An allowlist: a header a
 * client sends that is not listed here is dropped, so nothing a client
 * invents (X-Forwarded-For, X-Original-URL, Forwarded, …) reaches the
 * upstream in this deployment's name. Like src/hosts.ts: pure (no
 * "cloudflare:" imports), so the tests can pin the list against what the
 * emitted app actually sends.
 *
 * The list is the app's own request code, read from the emitted bundle
 * (snjs's HttpRequest in public/app.js). It sets X-SNJS-Version,
 * X-Application-Version, Authorization and Content-Type on its requests and
 * attaches, per call: X-Valet-Token (files), X-Chunk-Id and X-Chunk-Size
 * (chunked file transfer), X-Offline-Token (offline features),
 * X-Server-Password (endpoints that ask for the account password again:
 * recovery codes, settings, account deletion), X-Shared-Vault-Owner-Context,
 * and the Range of a chunk. Content-Length is the browser's. A new image that
 * makes the app send more must extend this list; test/request-headers.spec.ts
 * fails when it does.
 */
export const FORWARDED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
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
	// With the family below, the websocket handshake: both are the browser's.
	'upgrade',
]);

/** Header families forwarded by prefix. */
export const FORWARDED_REQUEST_HEADER_PREFIXES: readonly string[] = ['sec-websocket-'];
