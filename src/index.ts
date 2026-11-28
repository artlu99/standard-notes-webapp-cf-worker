import {
	API_PROXY_HOST,
	APP_ORIGIN,
	FILES_PROXY_HOST,
	PROXY_ROUTES,
	SOCKETS_PROXY_HOST,
	SOCKETS_PROXY_URL,
	applyHostRewrites,
} from './hosts';

/** The app origin's hostname — the only host that serves static assets. */
const APP_HOSTNAME = new URL(APP_ORIGIN).hostname;

/**
 * The Standard Notes web app is served as immutable static assets (emitted
 * from the audited image by scripts/emit-assets.ts — see HARDENING.md); this
 * Worker only routes: proxy hosts to the upstream proxies, the app origin to
 * the assets binding. The SPA's runtime hosts are rewritten into the emitted
 * bundle at build time, not per request.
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
 * too. The app identifies itself with X-Application-Version and X-SNJS-Version.
 */
const UPSTREAM_USER_AGENT = 'standardnotes-web-proxy';

function proxiedHeaders(request: Request): Headers {
	const headers = new Headers(request.headers);
	// Headers that would reveal (or constrain) the proxying to the upstream.
	headers.delete('origin');
	headers.delete('referer');
	headers.delete('host');
	headers.delete('cookie');
	// Browser identity headers. sec-websocket-* must survive for upgrades.
	for (const name of [...headers.keys()]) {
		if (name === 'user-agent' || name.startsWith('sec-ch-') || name.startsWith('sec-fetch-')) {
			headers.delete(name);
		}
	}
	headers.set('user-agent', UPSTREAM_USER_AGENT);
	return headers;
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
	upstreamSocket.addEventListener('close', (event) => pair[1].close(event.code, event.reason));
	pair[1].addEventListener('close', (event) => upstreamSocket.close(event.code, event.reason));
	return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Passes an HTTP request through to an upstream origin server-side (no CORS
 * applies), then re-applies CORS for the app origin. Optionally rewrites
 * strings in the response body (e.g. host URLs the API injects into JSON).
 */
async function handleHttpProxy(
	request: Request,
	upstreamOrigin: string,
	rewriteResponseBody?: (body: string) => string,
): Promise<Response> {
	const url = new URL(request.url);
	const headers = proxiedHeaders(request);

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

	return handleHttpProxy(
		request,
		upstream,
		// The API tells the app where the files server lives; redirect that to
		// our proxy as well. Same rewrite set the emitted bundle was hashed
		// with.
		host === API_PROXY_HOST ? applyHostRewrites : undefined,
	);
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

		return env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
