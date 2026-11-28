import { APP_CSP_HEADERS } from './csp';
import {
	API_PROXY_HOST,
	APP_ORIGIN,
	FILES_PROXY_HOST,
	PROXY_ROUTES,
	SOCKETS_PROXY_HOST,
	SOCKETS_PROXY_URL,
	applyHostRewrites,
} from './hosts';
import { FORWARDED_REQUEST_HEADER_PREFIXES, FORWARDED_REQUEST_HEADERS } from './request-headers';

/** The app origin's hostname — the only host that serves static assets. */
const APP_HOSTNAME = new URL(APP_ORIGIN).hostname;

/**
 * Asset content types that can be opened as a document and so run script:
 * the app and its editor iframes (HTML), and an SVG opened as a page. These
 * are the responses that get the Content-Security-Policy headers; the asset
 * layer sends none of its own (see src/csp.ts).
 */
const DOCUMENT_CONTENT_TYPES = ['text/html', 'image/svg+xml'];

/**
 * The Standard Notes web app is served as immutable static assets (emitted
 * from the audited image by scripts/emit-assets.ts — see HARDENING.md); this
 * Worker only routes: proxy hosts to the upstream proxies, the app origin to
 * the assets binding — adding the Content-Security-Policy headers to
 * documents, which the asset layer does not send. The SPA's runtime hosts are
 * rewritten into the emitted bundle at build time, not per request.
 */

/**
 * The upstream SPA bundle and its runtime config are baked against Standard
 * Notes' hosted infrastructure, whose hosts CORS-allowlist only their own web
 * origins — so the browser cannot call them from the app origin. We therefore
 * proxy the three runtime hosts (api, files, websockets) under it and rewrite
 * the baked hosts (bundle, index.html config, and API-returned
 * filesServerUrl) to point at the proxies. Notes stay end-to-end encrypted;
 * the proxies only ever see metadata. The mapping itself lives in
 * src/hosts.ts (single source of truth, shared with the asset emission
 * script).
 */

/**
 * Upstream origin for a proxy hostname, or undefined if the hostname is not
 * a proxy host. Object.hasOwn, not `in`/brackets: prototype-chain names like
 * 'constructor' are valid URL hostnames and must not resolve to anything.
 * The trailing dot of an explicit FQDN ("sn.artlu.xyz.") is stripped — the
 * WHATWG URL parser preserves it and it must compare equal to the bare form.
 */
function proxyUpstreamFor(hostname: string): string | undefined {
	const bare = hostname.replace(/\.+$/, '');
	return Object.hasOwn(PROXY_ROUTES, bare) ? PROXY_ROUTES[bare] : undefined;
}

function corsHeaders(request: Request): Record<string, string> {
	return {
		'access-control-allow-origin': APP_ORIGIN,
		'access-control-allow-credentials': 'true',
		'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
		'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? 'content-type, authorization',
		'access-control-expose-headers': 'x-captcha-required, content-range, accept-range',
	};
}

async function checkRateLimit(request: Request, env: Env): Promise<Response | null> {
	// Per-client-IP anti-abuse for these public proxies. IP is the only stable
	// identifier available for anonymous visitors.
	const { success } = await env.API_PROXY_RATE_LIMITER.limit({
		key: request.headers.get('cf-connecting-ip') ?? 'unknown',
	});
	if (success) {
		return null;
	}
	return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded. Retry shortly.' } }), {
		status: 429,
		headers: {
			'content-type': 'application/json',
			'retry-after': '60',
			...corsHeaders(request),
		},
	});
}

/**
 * User-Agent on upstream fetches. A browser User-Agent on this server-side
 * call is bot-challenged by the upstream edge (the Worker cannot solve that
 * challenge, so sign-in never completes). Omitting the header is challenged
 * too. The app identifies itself with X-Application-Version and X-SNJS-Version;
 * the API uses the User-Agent for nothing but labelling the session and the
 * sign-in email, so nothing is lost by not forwarding the browser's.
 */
const UPSTREAM_USER_AGENT = 'standardnotes-web-proxy';

/**
 * The web app hard-codes API version 20240226, whose sessions are cookie-based
 * (auth/.../Session/SessionService.ts in standardnotes/server): sign-in
 * answers with the access and refresh tokens as HttpOnly cookies, and the
 * JSON body carries only an identifier — `access_token` and `refresh_token`
 * being equal there ("2:<id>") is by design, not a broken response. Every
 * later request must bring the `access_token_<session>` cookie back; the
 * gateway rejects the session without it. The upstream scopes those cookies
 * to its own Domain, which a browser refuses on the proxy host, so they are
 * re-scoped to the proxy host itself (host-only) on the way out, and only
 * they are forwarded on the way in, on every API request — as the browser
 * would send them to the origin itself. (Not only on token-bearing requests:
 * the token refresh posts its tokens in the body, sends no Authorization, and
 * is authenticated by cookie alone.) Only requests from the app get them
 * (see isFromApp). The files and sockets hosts authenticate by header and
 * never see a cookie.
 */
const SESSION_COOKIE_NAME = /^(?:access_token|refresh_token)_/;
const COOKIE_DOMAIN_ATTRIBUTE = /;\s*Domain=[^;]*/i;

/**
 * Whether a request comes from the app. The upstream gateway refuses API
 * calls from other origins (it checks Origin); the proxy drops that header,
 * so it must not attach credentials to such a request itself. The browser
 * sets these headers, not the page: every CORS request — everything the app
 * fetches — carries its own Origin, so an Origin header must be the app's
 * own. Without one, only Fetch Metadata marked same-origin counts. That
 * shuts out cross-site pages, pages on sibling subdomains (Sec-Fetch-Site:
 * same-site), and clients that send no metadata at all.
 */
function isFromApp(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (origin !== null) {
		return origin === APP_ORIGIN;
	}
	return request.headers.get('sec-fetch-site') === 'same-origin';
}

function cookieName(cookie: string): string {
	return cookie.slice(0, cookie.indexOf('='));
}

/** The API session cookies on an incoming request, as a Cookie header value. */
function sessionCookieHeader(request: Request): string | null {
	const sessionCookies = (request.headers.get('cookie') ?? '')
		// Duplicate Cookie headers arrive comma-joined (fetch spec); a cookie
		// value never contains either separator (RFC 6265).
		.split(/[,;]/)
		.map((cookie) => cookie.trim())
		.filter((cookie) => SESSION_COOKIE_NAME.test(cookieName(cookie)));
	return sessionCookies.length > 0 ? sessionCookies.join('; ') : null;
}

/** The response's Set-Cookie values, with the API session cookies made host-only. */
function proxiedSetCookies(response: Response): string[] {
	return response.headers
		.getSetCookie()
		.map((cookie) => (SESSION_COOKIE_NAME.test(cookieName(cookie)) ? cookie.replace(COOKIE_DOMAIN_ATTRIBUTE, '') : cookie));
}

/**
 * The request's headers, reduced to what a proxy forwards upstream: the
 * allowlist in src/request-headers.ts and the websocket handshake family.
 * Everything else a client sends is dropped — not enumerated as unsafe, so
 * origin, referer, host, the browser's user-agent and client hints, and
 * whatever a client invents (X-Forwarded-*, X-Original-URL, ...) all stay
 * behind. Cookies are dropped here too; the session cookies are attached
 * apart, below.
 */
function proxiedHeaders(request: Request, withSessionCookies = false): Headers {
	const headers = new Headers();
	for (const name of new Set(request.headers.keys())) {
		if (FORWARDED_REQUEST_HEADERS.has(name) || FORWARDED_REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
			headers.set(name, request.headers.get(name)!);
		}
	}
	headers.set('user-agent', UPSTREAM_USER_AGENT);
	if (withSessionCookies && isFromApp(request)) {
		const cookies = sessionCookieHeader(request);
		if (cookies !== null) {
			headers.set('cookie', cookies);
		}
	}
	return headers;
}

/**
 * Relays a close to the peer socket. Codes 1005 and 1006 mean "closed with
 * no code" and "closed abnormally" — they describe an observed close, and
 * close() rejects them (it accepts only 1000 and 3000–4999), which would
 * leave the peer hanging with no close at all. Pass no code instead, and cap
 * the reason at the 123 bytes the wire allows.
 */
function forwardClose(socket: WebSocket, event: CloseEvent): void {
	const code = event.code === 1000 || (event.code >= 3000 && event.code <= 4999) ? event.code : undefined;
	// workerd rejects a reason without a code, so without one, send neither.
	if (code === undefined) {
		socket.close();
	} else {
		socket.close(code, event.reason.slice(0, 123));
	}
}

/**
 * Handles an upgrade handshake destined for a proxied websocket host by
 * opening the upstream websocket and piping frames both ways.
 */
async function handleWebSocketProxy(request: Request, upstreamUrl: string): Promise<Response> {
	const upstream = await fetch(upstreamUrl + new URL(request.url).search, {
		headers: proxiedHeaders(request),
	});
	if (!upstream.webSocket) {
		return new Response(upstream.body, {
			status: upstream.status,
			headers: upstream.headers,
		});
	}

	const upstreamSocket = upstream.webSocket;
	upstreamSocket.accept();
	const pair = new WebSocketPair();
	pair[1].accept();
	upstreamSocket.addEventListener('message', (event) => pair[1].send(event.data));
	pair[1].addEventListener('message', (event) => upstreamSocket.send(event.data));
	upstreamSocket.addEventListener('close', (event) => forwardClose(pair[1], event));
	pair[1].addEventListener('close', (event) => forwardClose(upstreamSocket, event));
	return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Passes an HTTP request through to an upstream origin server-side (no CORS
 * applies), then re-applies CORS for the app origin. On the API it also
 * carries the session cookies in (see proxiedHeaders) and out (re-scoped to
 * the proxy host), and rewrites strings in the response body (host URLs the
 * API injects into JSON).
 */
async function handleHttpProxy(request: Request, upstreamOrigin: string, isApi = false): Promise<Response> {
	const url = new URL(request.url);
	const headers = proxiedHeaders(request, isApi);
	// The API tells the app where the files server lives; redirect that to
	// our proxy as well. Same rewrite set the emitted bundle was hashed
	// with.
	const rewriteResponseBody = isApi ? applyHostRewrites : undefined;

	const response = await fetch(upstreamOrigin + url.pathname + url.search, {
		method: request.method,
		headers,
		body: request.body,
		// "follow" makes fetch silently strip Authorization on cross-origin
		// redirects, which would break bearer auth; pass redirects through and
		// let the browser re-issue them with its own credentials.
		redirect: 'manual',
	});

	let body: BodyInit | null = response.body;
	if (rewriteResponseBody && response.ok) {
		const contentType = response.headers.get('content-type') ?? '';
		if (contentType.includes('application/json') || contentType.includes('text/')) {
			body = rewriteResponseBody(await response.text());
		}
	}

	const out = new Headers(response.headers);
	if (isApi) {
		// Set-Cookie is credential state: the re-scoped session cookies go
		// back to the app only. Any other response could plant an upstream
		// session on the proxy host — a login CSRF that the upstream's own
		// Domain attribute used to make impossible.
		out.delete('set-cookie');
		if (isFromApp(request)) {
			for (const cookie of proxiedSetCookies(response)) {
				out.append('set-cookie', cookie);
			}
		}
	}
	for (const [name, value] of Object.entries(corsHeaders(request))) {
		out.set(name, value);
	}
	if (body !== response.body) {
		out.delete('content-length');
		out.delete('content-encoding');
	}
	return new Response(body, { status: response.status, headers: out });
}

async function handleProxyRequest(request: Request, env: Env): Promise<Response> {
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: 204, headers: corsHeaders(request) });
	}

	const limited = await checkRateLimit(request, env);
	if (limited) {
		return limited;
	}

	const host = new URL(request.url).hostname.replace(/\.+$/, '');
	const upstream = proxyUpstreamFor(host);
	if (!upstream) {
		return new Response('Unknown proxy host', { status: 500 });
	}

	if (host === SOCKETS_PROXY_HOST && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
		return handleWebSocketProxy(request, upstream);
	}

	// Only the API authenticates by cookie (see SESSION_COOKIE_NAME); it is
	// also the only upstream whose bodies carry hosts to rewrite.
	const isApi = host === API_PROXY_HOST;

	return handleHttpProxy(request, upstream, isApi);
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		// Strip the trailing dot of explicit FQDNs; see proxyUpstreamFor.
		const hostname = url.hostname.replace(/\.+$/, '');

		if (proxyUpstreamFor(hostname)) {
			return handleProxyRequest(request, env);
		}

		// Fail closed: only the app origin serves assets.
		if (hostname !== APP_HOSTNAME) {
			return new Response('Not Found', { status: 404 });
		}

		// Never serve source maps: they are publicly downloadable app source
		// and are not needed at runtime (emit-assets.ts also omits them from
		// the assets, so this can only ever 404).
		if (url.pathname.endsWith('.map')) {
			return new Response('Not Found', { status: 404 });
		}

		const asset = await env.ASSETS.fetch(request);
		const contentType = asset.headers.get('content-type') ?? '';
		if (!DOCUMENT_CONTENT_TYPES.some((type) => contentType.startsWith(type))) {
			return asset;
		}
		const headers = new Headers(asset.headers);
		for (const [name, value] of APP_CSP_HEADERS) {
			headers.set(name, value);
		}
		return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
	},
} satisfies ExportedHandler<Env>;
