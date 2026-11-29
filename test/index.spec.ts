import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { APP_CSP_HEADERS } from '../src/csp';
import { API_PROXY_HOST, APP_ORIGIN, FILES_PROXY_HOST, SOCKETS_PROXY_HOST } from '../src/hosts';

// The vitest plugin's global Request type differs from the generated handler
// parameter type (CfProperties vs IncomingRequestCfProperties); alias once.
const route = worker.fetch as (request: Request, env: Env) => Promise<Response>;

// The Worker routes — proxy hosts to the upstream proxies, the app origin to
// the assets binding with the Content-Security-Policy headers on documents —
// and forwards only an allowlisted set of request headers. These tests
// exercise those decisions against stubs for the bindings the decisions touch
// (the 404 paths need none at all; OPTIONS short-circuits before the rate
// limiter). End-to-end asset serving: `wrangler dev` or after `wrangler
// deploy`.
describe('standard-notes-webapp-cf-worker', () => {
	/** Stubs the upstream fetch; returns what the upstream request headers were. */
	function stubUpstream(responseHeaders?: Headers): Headers[] {
		const seen: Headers[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(new Headers(init?.headers));
				return new Response('{}', { status: 200, headers: responseHeaders ?? { 'content-type': 'application/json' } });
			}),
		);
		return seen;
	}

	/** An env whose asset layer answers every request with `response`. */
	const assetsAnswering = (response: Response): Env => ({ ASSETS: { fetch: async () => response } }) as Env;

	const env = { API_PROXY_RATE_LIMITER: { limit: async () => ({ success: true }) } } as Env;
	const SESSION = '5b8e0d1c-2a3f-4c5b-9d6e-7f8091a2b3c4';
	// The request-side Cookie header value carrying both session cookies.
	const SESSION_PAIR = `access_token_${SESSION}=Tk9U; refresh_token_${SESSION}=Tk9U`;

	// Exactly how the API sets them (CookieFactory in standardnotes/server).
	const UPSTREAM_SET_COOKIE = [
		`access_token_${SESSION}=Tk9U; HttpOnly;Secure; Path=/;Partitioned; SameSite=None; Domain=standardnotes.com; Expires=Wed, 25 Nov 2026 00:00:00 GMT;`,
		`refresh_token_${SESSION}=Tk9U; HttpOnly;Secure; Path=/v1/sessions/refresh;Partitioned; SameSite=None; Domain=standardnotes.com; Expires=Wed, 25 Nov 2026 00:00:00 GMT;`,
	];

	function upstreamResponseHeaders(): Headers {
		const headers = new Headers({ 'content-type': 'application/json' });
		for (const cookie of [...UPSTREAM_SET_COOKIE, 'theme=dark; Path=/; Domain=standardnotes.com;']) {
			headers.append('set-cookie', cookie);
		}
		return headers;
	}
	it('exposes a fetch handler', () => {
		expect(typeof worker.fetch).toBe('function');
	});

	it('answers CORS preflights on the proxy hosts', async () => {
		const request = new Request(`https://${API_PROXY_HOST}/v3/items`, { method: 'OPTIONS' });
		const res = await route(request, {} as Env);
		expect(res.status).toBe(204);
		expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
	});

	it('404s hosts that are neither the app origin nor a proxy host', async () => {
		const res = await route(new Request('https://unrelated.example/'), {} as Env);
		expect(res.status).toBe(404);
	});

	it('never serves source maps on the app origin', async () => {
		const res = await route(new Request(`${APP_ORIGIN}/app.js.map`), {} as Env);
		expect(res.status).toBe(404);
	});

	// The asset layer sends no Content-Security-Policy; the Worker adds the
	// headers of src/csp.ts to the responses that can be opened as a document.
	it('sends the Content-Security-Policy headers with app-origin documents', async () => {
		for (const contentType of ['text/html; charset=utf-8', 'image/svg+xml']) {
			const res = await route(
				new Request(`${APP_ORIGIN}/`),
				assetsAnswering(new Response('<html></html>', { headers: { 'content-type': contentType, etag: '"abc"' } })),
			);
			for (const [name, value] of APP_CSP_HEADERS) {
				expect(res.headers.get(name), contentType).toBe(value);
			}
			// The asset layer's own response passes through otherwise unchanged.
			expect(res.status).toBe(200);
			expect(res.headers.get('etag')).toBe('"abc"');
			expect(res.headers.get('content-type')).toBe(contentType);
			expect(await res.text()).toBe('<html></html>');
		}
	});

	it('keeps a document status, such as the 404 page, and its policy headers', async () => {
		const res = await route(
			new Request(`${APP_ORIGIN}/no-such-page`),
			assetsAnswering(new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } })),
		);
		expect(res.status).toBe(404);
		expect(res.headers.get('content-security-policy')).toBe(APP_CSP_HEADERS[0][1]);
		expect(await res.text()).toBe('<html>404</html>');
	});

	it('adds nothing to assets that are not documents', async () => {
		for (const contentType of ['text/javascript; charset=utf-8', 'application/json', '']) {
			const headers: Record<string, string> = { etag: '"abc"' };
			// Only a bodiless response really has no content type: a string
			// body would make the constructor add text/plain.
			if (contentType) headers['content-type'] = contentType;
			const res = await route(new Request(`${APP_ORIGIN}/app.js`), assetsAnswering(new Response(null, { headers })));
			for (const [name] of APP_CSP_HEADERS) {
				expect(res.headers.has(name), contentType || '(no content type)').toBe(false);
			}
			expect(res.headers.get('etag')).toBe('"abc"');
			expect(res.headers.get('content-type')).toBe(contentType || null);
		}
	});

	it('treats explicit-FQDN trailing dots as the bare hostname', async () => {
		const res = await route(new Request(`https://${API_PROXY_HOST}./v3/items`, { method: 'OPTIONS' }), {} as Env);
		expect(res.status).toBe(204);
		expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
	});

	it('replaces the browser identity and keeps the app credentials', async () => {
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v2/login`, {
			method: 'POST',
			headers: {
				'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0',
				'sec-ch-ua': '"Chromium";v="131"',
				'sec-ch-ua-platform': '"Linux"',
				'sec-fetch-mode': 'cors',
				'sec-fetch-site': 'same-site',
				'sec-websocket-key': 'keep-me',
				'sec-websocket-version': '13',
				'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
				connection: 'Upgrade',
				authorization: 'Bearer secret',
				'x-application-version': 'Web-3.203.3',
				'x-snjs-version': '2.212.11',
				origin: APP_ORIGIN,
				cookie: 'session=1',
				referer: `${APP_ORIGIN}/`,
			},
			body: '{}',
		});
		const res = await route(request, env);
		expect(res.status).toBe(200);
		expect(seen).toHaveLength(1);
		const upstream = seen[0];
		expect(upstream.get('user-agent')).toBe('standardnotes-web-proxy');
		expect(upstream.get('sec-ch-ua')).toBeNull();
		expect(upstream.get('sec-ch-ua-platform')).toBeNull();
		expect(upstream.get('sec-fetch-mode')).toBeNull();
		expect(upstream.get('sec-fetch-site')).toBeNull();
		// The websocket handshake family survives; the hop-by-hop Connection does not.
		expect(upstream.get('sec-websocket-key')).toBe('keep-me');
		expect(upstream.get('sec-websocket-version')).toBe('13');
		expect(upstream.get('sec-websocket-extensions')).toBe('permessage-deflate; client_max_window_bits');
		expect(upstream.get('connection')).toBeNull();
		expect(upstream.get('authorization')).toBe('Bearer secret');
		expect(upstream.get('x-application-version')).toBe('Web-3.203.3');
		expect(upstream.get('x-snjs-version')).toBe('2.212.11');
		expect(upstream.get('origin')).toBeNull();
		expect(upstream.get('cookie')).toBeNull();
		expect(upstream.get('referer')).toBeNull();
	});

	// The list itself is pinned in test/request-headers.spec.ts, against what
	// the emitted app sends. This pins the behaviour: what is not on it never
	// reaches the upstream, however plausible it looks.
	it('forwards exactly the allowlisted request headers and nothing else', async () => {
		const seen = stubUpstream();
		const appSends = {
			authorization: 'Bearer file-token',
			'content-type': 'application/octet-stream',
			'content-length': '2',
			range: 'bytes=0-',
			'x-snjs-version': '2.212.11',
			'x-application-version': 'Web-3.203.3',
			'x-valet-token': 'valet',
			'x-server-password': 'password',
			'x-chunk-id': '3',
			'x-chunk-size': '1024',
			'x-offline-token': 'offline',
			'x-shared-vault-owner-context': 'owner',
		};
		const clientInvents = {
			'x-forwarded-for': '203.0.113.9',
			'x-forwarded-host': 'internal.standardnotes.com',
			'x-forwarded-proto': 'http',
			forwarded: 'for=203.0.113.9;host=internal.standardnotes.com',
			'x-real-ip': '203.0.113.9',
			'true-client-ip': '203.0.113.9',
			'cf-connecting-ip': '203.0.113.9',
			'x-original-url': '/internal',
			'x-rewrite-url': '/internal',
			'x-requested-with': 'XMLHttpRequest',
			'x-http-method-override': 'DELETE',
			via: '1.0 edge',
			'cdn-loop': 'cloudflare',
			accept: '*/*',
			'accept-language': 'en-US,en;q=0.9',
			'accept-encoding': 'gzip, deflate, br',
			'cache-control': 'no-cache',
			pragma: 'no-cache',
			'x-arbitrary': 'x',
		};
		await route(
			new Request(`https://${FILES_PROXY_HOST}/v1/files/chunk`, { method: 'PUT', headers: { ...appSends, ...clientInvents }, body: '{}' }),
			env,
		);
		expect([...seen[0].keys()].sort()).toEqual([...Object.keys(appSends), 'user-agent'].sort());
		for (const [name, value] of Object.entries(appSends)) {
			expect(seen[0].get(name)).toBe(value);
		}
	});

	// The API's cookie-based sessions (see SESSION_COOKIE_NAME in src/index.ts).
	it("forwards only the API's session cookies to the API", async () => {
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v1/items`, {
			method: 'POST',
			headers: {
				origin: APP_ORIGIN,
				authorization: `Bearer 2:${SESSION}`,
				// theme's value merely contains a session cookie name: it must not be taken for one.
				cookie: `theme=xaccess_token_${SESSION}=1; access_token_${SESSION}=Tk9U;  refresh_token_${SESSION}=Tk9U ;session=1`,
			},
			body: '{}',
		});
		const res = await route(request, env);
		expect(res.status).toBe(200);
		expect(seen[0].get('cookie')).toBe(SESSION_PAIR);
	});

	// As the browser sends them: the app is on the app origin, the API proxy host on another.
	it('attaches the session cookies to the app itself', async () => {
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v1/items`, {
			method: 'POST',
			headers: { origin: APP_ORIGIN, 'sec-fetch-site': 'same-site', cookie: `access_token_${SESSION}=Tk9U` },
			body: '{}',
		});
		await route(request, env);
		expect(seen[0].get('cookie')).toBe(`access_token_${SESSION}=Tk9U`);
	});

	it('never attaches the session cookies to a request from elsewhere', async () => {
		// Another site's page (it always sends its own Origin), a cross-site or
		// user-initiated navigation (Sec-Fetch-Site instead), a page on a
		// sibling subdomain (same-site, and a no-cors request sends no Origin),
		// and a client that sends no metadata at all.
		const foreign = [
			{ origin: 'https://evil.example' },
			{ origin: 'null' },
			{ 'sec-fetch-site': 'cross-site' },
			{ 'sec-fetch-site': 'same-site' },
			{ 'sec-fetch-site': 'none' },
			{},
			{ origin: 'https://evil.example', 'sec-fetch-site': 'same-site' },
		];
		for (const headers of foreign) {
			const seen = stubUpstream();
			const request = new Request(`https://${API_PROXY_HOST}/v1/items`, {
				method: 'POST',
				headers: { cookie: `access_token_${SESSION}=Tk9U`, ...headers },
				body: '{}',
			});
			await route(request, env);
			expect(seen[0].get('cookie'), JSON.stringify(headers)).toBeNull();
		}
	});

	// The only no-Origin request the proxy trusts: an app-origin navigation.
	it('attaches the session cookies to a same-origin request without an Origin header', async () => {
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v1/items`, {
			method: 'POST',
			headers: { 'sec-fetch-site': 'same-origin', cookie: `access_token_${SESSION}=Tk9U` },
			body: '{}',
		});
		await route(request, env);
		expect(seen[0].get('cookie')).toBe(`access_token_${SESSION}=Tk9U`);
	});

	// Duplicate Cookie headers arrive comma-joined (fetch spec); a cookie
	// value never contains a comma (RFC 6265), so both separators split.
	it('reads duplicate Cookie headers, which arrive comma-joined', async () => {
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v1/items`, {
			method: 'POST',
			headers: [
				['origin', APP_ORIGIN],
				['cookie', `access_token_${SESSION}=Tk9U`],
				['cookie', `refresh_token_${SESSION}=Tk9U; session=1`],
			],
			body: '{}',
		});
		await route(request, env);
		expect(seen[0].get('cookie')).toBe(SESSION_PAIR);
	});

	it('forwards the session cookies to a token refresh, which carries no session token header', async () => {
		// The app posts /v1/sessions/refresh with the tokens in the body only; the server then authenticates by cookie.
		const seen = stubUpstream();
		const request = new Request(`https://${API_PROXY_HOST}/v1/sessions/refresh`, {
			method: 'POST',
			headers: { origin: APP_ORIGIN, 'content-type': 'application/json', cookie: SESSION_PAIR },
			body: '{}',
		});
		await route(request, env);
		expect(seen[0].get('cookie')).toBe(SESSION_PAIR);
	});

	it('drops every cookie for the proxies that authenticate by header', async () => {
		for (const host of [FILES_PROXY_HOST, SOCKETS_PROXY_HOST]) {
			const seen = stubUpstream();
			const request = new Request(`https://${host}/v1/files`, {
				headers: { cookie: `access_token_${SESSION}=Tk9U; session=1` },
			});
			await route(request, env);
			expect(seen[0].get('cookie'), host).toBeNull();
		}
	});

	it("re-scopes the API's session cookies to the proxy host", async () => {
		stubUpstream(upstreamResponseHeaders());
		const res = await route(
			new Request(`https://${API_PROXY_HOST}/v2/login`, { method: 'POST', headers: { origin: APP_ORIGIN }, body: '{}' }),
			env,
		);
		// The browser refuses a cookie whose Domain is not the responding host.
		expect(res.headers.getSetCookie()).toEqual([
			`access_token_${SESSION}=Tk9U; HttpOnly;Secure; Path=/;Partitioned; SameSite=None; Expires=Wed, 25 Nov 2026 00:00:00 GMT;`,
			`refresh_token_${SESSION}=Tk9U; HttpOnly;Secure; Path=/v1/sessions/refresh;Partitioned; SameSite=None; Expires=Wed, 25 Nov 2026 00:00:00 GMT;`,
			// Not a session cookie: passed through untouched.
			'theme=dark; Path=/; Domain=standardnotes.com;',
		]);
		// And it only accepts cookies on this cross-origin response with credentials allowed.
		expect(res.headers.get('access-control-allow-credentials')).toBe('true');
		expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
	});

	it('leaves the cookies of the header-authenticated proxies untouched', async () => {
		stubUpstream(upstreamResponseHeaders());
		const request = new Request(`https://${FILES_PROXY_HOST}/v1/files`, { method: 'POST', body: '{}' });
		const res = await route(request, env);
		expect(res.headers.getSetCookie()).toEqual([...UPSTREAM_SET_COOKIE, 'theme=dark; Path=/; Domain=standardnotes.com;']);
	});

	// A login through a foreign page must not plant the attacker's session on
	// the proxy host: the re-scoped cookies are handed to the app only.
	it('gives no cookies back to a request from elsewhere', async () => {
		stubUpstream(upstreamResponseHeaders());
		const res = await route(
			new Request(`https://${API_PROXY_HOST}/v2/login`, {
				method: 'POST',
				headers: { origin: 'https://evil.example' },
				body: '{}',
			}),
			env,
		);
		expect(res.headers.getSetCookie()).toEqual([]);
	});

	it('relays websocket opens, messages, and closes', async () => {
		const upstream = new WebSocketPair();
		upstream[1].accept(); // plays the upstream sync server
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(null, { status: 101, webSocket: upstream[0] })),
		);
		const request = new Request(`https://${SOCKETS_PROXY_HOST}/`, { headers: { upgrade: 'websocket' } });
		const res = await route(request, env);
		expect(res.status).toBe(101);
		const client = res.webSocket!;
		client.accept();

		const relayed = new Promise((resolve) => client.addEventListener('message', (event) => resolve(event.data)));
		upstream[1].send('from the server');
		expect(await relayed).toBe('from the server');

		const echoed = new Promise((resolve) => upstream[1].addEventListener('message', (event) => resolve(event.data)));
		client.send('from the app');
		expect(await echoed).toBe('from the app');

		// An unclean upstream close reports code 1005, which close() rejects —
		// the relay must still close the app's socket. A close sent with no
		// code is received as 1005 ("no status code present"), which is the
		// faithful relay of what happened.
		const closed = new Promise((resolve) => client.addEventListener('close', (event) => resolve(event.code)));
		upstream[1].close();
		expect(await closed).toBe(1005);
	});

	it('rate-limits with retry-after and CORS', async () => {
		const limited = { API_PROXY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as Env;
		const res = await route(new Request(`https://${API_PROXY_HOST}/v1/items`), limited);
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('60');
		expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});
