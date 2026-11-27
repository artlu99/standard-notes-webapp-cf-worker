import { DurableObject } from 'cloudflare:workers';
import {
	API_PROXY_HOST,
	API_PROXY_ORIGIN,
	APP_ORIGIN,
	FILES_PROXY_HOST,
	FILES_PROXY_ORIGIN,
	SOCKETS_PROXY_HOST,
	SOCKETS_PROXY_URL,
	UPSTREAM_API_ORIGIN,
	UPSTREAM_FILES_ORIGIN,
	UPSTREAM_SOCKETS_URL,
	applyHostRewrites,
} from './hosts';

/**
 * The Standard Notes web app image runs nginx serving the SPA on port 80:
 * https://standardnotes.com/help/self-hosting/web-app
 */
const CONTAINER_PORT = 80;
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const READINESS_ATTEMPTS = 100;
const READINESS_DELAY_MS = 300;

/**
 * The upstream SPA bundle and its runtime config are baked against Standard
 * Notes' hosted infrastructure, whose hosts CORS-allowlist only their own web
 * origins — so the browser cannot call them from the app origin. We
 * therefore proxy the three runtime hosts (api, files, websockets) under it
 * (hosts in src/hosts.ts) and rewrite the baked hosts (bundle, index.html
 * config, and API-returned filesServerUrl) to point at the proxies. Notes stay end-to-end encrypted;
 * the proxies only ever see metadata.
 */
const PROXY_ROUTES: Record<string, string> = {
	[API_PROXY_HOST]: 'https://api.standardnotes.com',
	[FILES_PROXY_HOST]: 'https://files.standardnotes.com',
	// Upstream target for websocket handshakes; used as an http(s) URL in fetch.
	[SOCKETS_PROXY_HOST]: 'https://sockets.standardnotes.com',
};

/**
 * Bundle integrity: every served .js/.html document is verified against
 * SHA-256 hashes pinned in the BUNDLE_HASHES KV namespace (key
 * "bundle-manifest", populated by scripts/compute-bundle-hashes.ts after
 * auditing a new image — see HARDENING.md). Missing or mismatched entries
 * fail closed (503).
 */
const BUNDLE_MANIFEST_KEY = 'bundle-manifest';

// Cached per isolate; refreshes when the DO is evicted (inactivity timeout).
let bundleManifest: Record<string, string> | null | undefined;

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Pure verification logic, exported for tests: `pathname` (or the index.html
 * next to it, for directory URLs) must be present in the manifest and the
 * post-rewrite `content` must hash to the pinned value. Fails closed on a
 * missing manifest or unpinned paths.
 */
export async function verifyAgainstManifest(pathname: string, content: string, manifest: Record<string, string> | null): Promise<boolean> {
	if (!manifest) {
		return false;
	}
	// Directory URLs resolve to the index.html next to them in the image.
	const candidates = [pathname, pathname.replace(/\/?$/, '/') + 'index.html'];
	const expected = candidates.map((p) => manifest[p]).find(Boolean);
	if (!expected) {
		return false;
	}
	return expected === (await sha256Hex(content));
}

export async function verifyBundle(env: Env, pathname: string, content: string): Promise<boolean> {
	if (bundleManifest === undefined) {
		const raw = await env.BUNDLE_HASHES.get(BUNDLE_MANIFEST_KEY);
		bundleManifest = raw ? (JSON.parse(raw) as Record<string, string>) : null;
	}
	return verifyAgainstManifest(pathname, content, bundleManifest);
}

/**
 * Rewrites a request so it is addressed to the container's TCP port, per the
 * documented pattern (https://developers.cloudflare.com/containers/).
 */
function rewriteRequestForContainer(request: Request): Request {
	const url = new URL(request.url);
	url.protocol = 'http:';
	url.host = 'container';
	url.port = '';
	const forwarded = new Request(url, request);
	forwarded.headers.delete('host');
	return forwarded;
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

function proxiedHeaders(request: Request): Headers {
	const headers = new Headers(request.headers);
	// Headers that would reveal (or constrain) the proxying to the upstream.
	headers.delete('origin');
	headers.delete('referer');
	headers.delete('host');
	headers.delete('cookie');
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

	const host = new URL(request.url).hostname;
	const upstream = PROXY_ROUTES[host];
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
		// our proxy as well. Same rewrite set the manifest hashes.
		host === API_PROXY_HOST ? applyHostRewrites : undefined,
	);
}

export class StandardNotesWebContainer extends DurableObject<Env> {
	async fetch(request: Request): Promise<Response> {
		// Never serve source maps: they are publicly downloadable app source and
		// are not needed at runtime. Handled before any container start so map
		// requests cannot even wake the container.
		if (new URL(request.url).pathname.endsWith('.map')) {
			return new Response('Not Found', { status: 404 });
		}

		const container = this.ctx.container;
		if (!container) {
			return new Response('Container binding is not configured', { status: 500 });
		}

		if (!container.running) {
			container.start();
		}
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

		// start() returns before the container accepts traffic, so poll until
		// nginx answers on port 80 before forwarding the request.
		const port = container.getTcpPort(CONTAINER_PORT);
		let ready = false;
		for (let attempt = 0; attempt < READINESS_ATTEMPTS; attempt++) {
			try {
				const health = await port.fetch('http://container/');
				if (health.ok) {
					ready = true;
					break;
				}
			} catch {
				// Retry until the readiness attempts are exhausted.
			}
			await scheduler.wait(READINESS_DELAY_MS);
		}
		if (!ready) {
			return new Response('Standard Notes web app container failed to start', {
				status: 503,
				headers: { 'content-type': 'text/plain' },
			});
		}

		const response = await port.fetch(rewriteRequestForContainer(request));

		// Verify against the pinned hash manifest, then rewrite the baked-in
		// upstream hosts in the SPA to our proxies.
		const url = new URL(request.url);
		const isScript = url.pathname.endsWith('.js');
		const isDocument = url.pathname === '/' || url.pathname.endsWith('.html');
		if (response.ok && (isScript || isDocument)) {
			const text = await response.text();
			// Hash and verify the post-rewrite bytes — exactly what the browser
			// will execute (see src/hosts.ts and HARDENING.md).
			const rewritten = applyHostRewrites(text);
			const verified = await verifyBundle(this.env, url.pathname, rewritten);
			if (!verified) {
				return new Response('Served content does not match the audited bundle', {
					status: 503,
					headers: { 'content-type': 'text/plain' },
				});
			}
			const headers = new Headers(response.headers);
			headers.delete('content-length');
			headers.delete('content-encoding');
			return new Response(rewritten, { status: response.status, headers });
		}
		return response;
	}
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		if (new URL(request.url).hostname in PROXY_ROUTES) {
			return handleProxyRequest(request, env);
		}

		// A single shared instance serves the stateless SPA; scale via
		// `max_instances` in wrangler.jsonc if needed.
		const id = env.STANDARD_NOTES_WEB.idFromName('webapp');
		return env.STANDARD_NOTES_WEB.get(id).fetch(request);
	},
} satisfies ExportedHandler<Env>;
