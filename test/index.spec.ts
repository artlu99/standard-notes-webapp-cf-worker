import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { API_PROXY_HOST, APP_ORIGIN } from '../src/hosts';

// The vitest plugin's global Request type differs from the generated handler
// parameter type (CfProperties vs IncomingRequestCfProperties); alias once.
const route = worker.fetch as (request: Request, env: Env) => Promise<Response>;

// The Worker only routes: proxy hosts to the upstream proxies, the app origin
// to the assets binding. These tests exercise the routing decisions that need
// no bindings (OPTIONS short-circuits before the rate limiter; the 404
// paths run before the assets fetch). End-to-end asset serving: `wrangler dev`
// or after `wrangler deploy`.
describe('standard-notes-webapp-docker', () => {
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

	it('treats explicit-FQDN trailing dots as the bare hostname', async () => {
		const res = await route(new Request(`https://${API_PROXY_HOST}./v3/items`, { method: 'OPTIONS' }), {} as Env);
		expect(res.status).toBe(204);
		expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
	});

	it('replaces the browser identity and keeps the app credentials', async () => {
		const seen: Headers[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(new Headers(init?.headers));
				return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
			}),
		);
		const request = new Request(`https://${API_PROXY_HOST}/v2/login`, {
			method: 'POST',
			headers: {
				'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0',
				'sec-ch-ua': '"Chromium";v="131"',
				'sec-ch-ua-platform': '"Linux"',
				'sec-fetch-mode': 'cors',
				'sec-fetch-site': 'same-site',
				'sec-websocket-key': 'keep-me',
				authorization: 'Bearer secret',
				'x-application-version': 'Web-3.203.3',
				'x-snjs-version': '2.212.11',
				origin: APP_ORIGIN,
				cookie: 'session=1',
				referer: `${APP_ORIGIN}/`,
			},
			body: '{}',
		});
		const env = { API_PROXY_RATE_LIMITER: { limit: async () => ({ success: true }) } } as Env;
		const res = await route(request, env);
		expect(res.status).toBe(200);
		expect(seen).toHaveLength(1);
		const upstream = seen[0];
		expect(upstream.get('user-agent')).toBe('standardnotes-web-proxy');
		expect(upstream.get('sec-ch-ua')).toBeNull();
		expect(upstream.get('sec-ch-ua-platform')).toBeNull();
		expect(upstream.get('sec-fetch-mode')).toBeNull();
		expect(upstream.get('sec-fetch-site')).toBeNull();
		expect(upstream.get('sec-websocket-key')).toBe('keep-me');
		expect(upstream.get('authorization')).toBe('Bearer secret');
		expect(upstream.get('x-application-version')).toBe('Web-3.203.3');
		expect(upstream.get('x-snjs-version')).toBe('2.212.11');
		expect(upstream.get('origin')).toBeNull();
		expect(upstream.get('cookie')).toBeNull();
		expect(upstream.get('referer')).toBeNull();
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});
