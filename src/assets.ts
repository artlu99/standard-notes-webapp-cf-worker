/**
 * Asset-emission rules, shared between scripts/emit-assets.ts (which applies
 * them at build time when emitting the static-assets directory) and the tests
 * that pin them. Like src/hosts.ts: pure, no "cloudflare:" or node imports.
 */

/** True if a file in the image's web root should become a served asset. */
export function shouldServePath(name: string): boolean {
	// Source maps are publicly downloadable app source and are not needed at
	// runtime.
	return !name.endsWith('.map');
}

/** The manifest key / URL path an emitted file is served under. */
export function manifestKeyFor(name: string): string {
	return name === 'index.html' ? '/' : `/${name}`;
}
