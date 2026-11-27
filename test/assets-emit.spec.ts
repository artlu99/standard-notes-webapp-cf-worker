import { describe, it, expect } from 'vitest';
import { manifestKeyFor, shouldServePath } from '../src/assets';

// The emission rules decide which bytes of the audited image become served
// assets (scripts/emit-assets.ts); these tests pin them.
describe('shouldServePath', () => {
	it('serves scripts, documents, and everything else except source maps', () => {
		expect(shouldServePath('app.js')).toBe(true);
		expect(shouldServePath('index.html')).toBe(true);
		expect(shouldServePath('favicon.ico')).toBe(true);
		expect(shouldServePath('assets/vendor.js.map')).toBe(false);
		expect(shouldServePath('app.js.map')).toBe(false);
	});
});

describe('manifestKeyFor', () => {
	it('serves the root index.html at "/"', () => {
		expect(manifestKeyFor('index.html')).toBe('/');
	});

	it('serves every other file at its own path', () => {
		expect(manifestKeyFor('app.js')).toBe('/app.js');
		expect(manifestKeyFor('assets/vendor.js')).toBe('/assets/vendor.js');
		// Directory URLs resolve to the index.html next to them via the assets
		// layer (html_handling: auto-trailing-slash); the manifest keys stay
		// file-relative.
		expect(manifestKeyFor('components/editor/index.html')).toBe('/components/editor/index.html');
	});
});
