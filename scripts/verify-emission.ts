/**
 * Machine check for the build-time audit gate: re-hashes every emitted
 * .js/.html asset in the assets directory and requires an exact match with
 * bundle-manifest.json (the committed audit record), including that no
 * manifest entry is missing and no untracked file is present. Wired as the
 * `predeploy` hook of `bun run deploy`, so a stale or hand-edited emission
 * cannot be deployed. It also requires that NOTICE, which says where public/
 * comes from, names the image the manifest records: a new image is built from
 * a new upstream commit, and a notice still pointing at the old one is false.
 *
 * Usage: bun scripts/verify-emission.ts [assets-dir]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const outDir = resolve(process.argv[2] ?? join(import.meta.dir, '..', 'public'));
if (!statSync(outDir).isDirectory()) {
	console.error(`${outDir} is not a directory — run scripts/emit-assets.ts first`);
	process.exit(1);
}

const manifestPath = join(outDir, '..', 'bundle-manifest.json');
if (!statSync(manifestPath).isFile()) {
	console.error(`missing ${manifestPath} — run scripts/emit-assets.ts first`);
	process.exit(1);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
const imageRef = manifest['image'];
const pathEntries = Object.entries(manifest).filter(([key]) => key.startsWith('/'));

async function sha256Hex(bytes: Buffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** File on disk for a manifest path key ('/' -> index.html). */
function fileFor(key: string): string {
	return join(outDir, key === '/' ? 'index.html' : key.slice(1));
}

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(path));
		else out.push(path);
	}
	return out;
}

const errors: string[] = [];
for (const [key, expected] of pathEntries) {
	const path = fileFor(key);
	if (!existsSync(path)) {
		errors.push(`manifest entry missing on disk: ${key}`);
		continue;
	}
	const actual = await sha256Hex(readFileSync(path));
	if (actual !== expected) {
		errors.push(`hash mismatch: ${key}`);
	}
}

// The manifest's scope is .js/.html only (the rest is copied verbatim, out
// of audit scope — same as the audit itself), so only those must be exactly
// accounted for.
const untracked = walk(outDir)
	.map((path) => relative(outDir, path))
	.filter((rel) => /\.(js|html)$/.test(rel))
	.filter((rel) => !(rel === 'index.html' ? manifest['/'] : manifest[`/${rel}`]));
for (const rel of untracked) {
	errors.push(`.js/.html asset on disk but not in the manifest: /${rel}`);
}

const noticePath = join(outDir, '..', 'NOTICE');
if (!existsSync(noticePath)) {
	errors.push('NOTICE is missing');
} else if (imageRef && !readFileSync(noticePath, 'utf8').includes(imageRef)) {
	errors.push(`NOTICE does not name the emitted image (${imageRef}) — update its date, version and source`);
}

if (!imageRef) {
	console.error('warning: manifest records no image reference');
}
if (errors.length > 0) {
	console.error(`emission does NOT match the audit manifest (${errors.length} problems):`);
	for (const e of errors) console.error(`  ${e}`);
	process.exit(1);
}
console.log(`emission matches the audit manifest: ${pathEntries.length} entries, image ${imageRef ?? '(none recorded)'}`);
