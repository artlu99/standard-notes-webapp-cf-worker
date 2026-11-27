import { describe, it, expect } from 'vitest';
import worker, { StandardNotesWebContainer } from '../src/index';

// The container-backed Durable Object cannot run under the vitest workers
// pool, so these tests cover the module surface only. Verify end-to-end
// behavior with `wrangler dev` (which supports containers locally) or after
// `wrangler deploy`.
describe('standard-notes-webapp-docker', () => {
	it('exports the container-backed Durable Object class', () => {
		expect(typeof StandardNotesWebContainer).toBe('function');
	});

	it('exposes a fetch handler', () => {
		expect(typeof worker.fetch).toBe('function');
	});
});
