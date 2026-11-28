import { API_PROXY_ORIGIN, FILES_PROXY_ORIGIN, SOCKETS_PROXY_URL } from './hosts';

/**
 * Content-Security-Policy headers for documents on the app origin. Like
 * src/assets.ts: pure (no "cloudflare:" imports), so the tests can pin it
 * against the emitted assets.
 *
 * Two headers are sent, because the two halves carry different risk:
 *
 * - ENFORCED is in force now. It cannot break the app: the app is a top-level
 *   document, its editor iframes are same-origin (which 'self' covers), and no
 *   emitted document has a <base> other than a same-origin one.
 * - REPORT_ONLY is upstream's policy, adjusted to what the emitted documents
 *   were measured to need at load. Browsers only log its violations. It stays
 *   report-only because enforcing it is expected to break one editor: the
 *   spreadsheet component calls eval (see HARDENING.md for what to do about
 *   that and how to enforce).
 */

/**
 * Enforced: only a page on the app origin may embed an app document, and a
 * document may not be rebased onto another origin.
 */
const ENFORCED = "frame-ancestors 'self'; base-uri 'self'";

/**
 * The inline <script> bodies of this emission's HTML documents. With hashes
 * present, browsers ignore 'unsafe-inline', so an inline script runs only if
 * it is one of these — the browser then enforces, for scripts, that only the
 * audited bytes run. The tests compute these from public/ and fail when an
 * emission changes them.
 */
const INLINE_SCRIPT_HASHES = [
	// index.html: the window.* runtime config (upstream's own hash in the
	// comment above it no longer applies: the hosts in it are rewritten).
	'sha256-5dPjxBmYetcYgRTiTR2uFRYcBFfB3tx3hS0J364NDKA=',
	// components/…/code-editor/dist/codemirror/mode/rpm/changes/index.html.
	'sha256-WHZ++8HvfK7NtBp+n09qpCEm/BGuwQltSwyfnM45FIY=',
];

/** A CSP hash source keeps its quotes; the list above holds the digests bare. */
const quoted = (hashes: string[]) => hashes.map((hash) => `'${hash}'`).join(' ');

/**
 * Report-only. Starts from upstream's production policy (app.standardnotes.com)
 * and departs from it where this build differs:
 *
 * - the three proxied upstream hosts are the proxy hosts, and frame-ancestors
 *   admits only this origin (upstream also admits its marketing site and
 *   desktop-app and extension frames);
 * - default-src falls back to 'self' rather than to any https: origin;
 * - connect-src admits data: because this build embeds libsodium's WebAssembly
 *   as a data: URL and fetches it (no .wasm file is emitted);
 * - style-src is 'unsafe-inline' rather than upstream's hashes: this build
 *   creates <style> elements at run time (the token vault) and note HTML
 *   carries style attributes. Inline style cannot run script.
 */
const REPORT_ONLY = [
	"default-src 'self'",
	"base-uri 'self'",
	'child-src * blob:',
	// Where the app may make requests. Nothing else: in particular not the
	// upstream api/files/sockets hosts, and not the CDN the bundle's
	// spell-checker fetches dictionaries from.
	`connect-src 'self' ${[
		API_PROXY_ORIGIN,
		FILES_PROXY_ORIGIN,
		SOCKETS_PROXY_URL,
		'https://assets.standardnotes.com',
		'https://sync.standardnotes.org',
		'https://raw.githubusercontent.com',
		'https://listed.to',
		'blob:',
		'data:',
	].join(' ')}`,
	'font-src * data:',
	"form-action 'self'",
	"frame-ancestors 'self'",
	'frame-src * blob:',
	"img-src 'self' * data: blob:",
	"manifest-src 'self'",
	"media-src 'self' blob: *.standardnotes.com",
	"object-src 'self' blob: *.standardnotes.com",
	// 'wasm-unsafe-eval' for libsodium. No 'unsafe-eval': the spreadsheet
	// component calls eval, and that is what keeps this policy report-only.
	`script-src 'self' ${quoted(INLINE_SCRIPT_HASHES)} 'wasm-unsafe-eval'`,
	"style-src * 'unsafe-inline'",
].join('; ');

/** [header name, value], sent with every app-origin document. */
export const APP_CSP_HEADERS: ReadonlyArray<readonly [string, string]> = [
	['content-security-policy', ENFORCED],
	['content-security-policy-report-only', REPORT_ONLY],
];
