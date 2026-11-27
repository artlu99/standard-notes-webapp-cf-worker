import { describe, it, expect } from 'vitest';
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
});
