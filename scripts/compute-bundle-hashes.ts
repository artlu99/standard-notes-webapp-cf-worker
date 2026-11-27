/**
 * Computes the SHA-256 hash manifest for the web root of an audited
 * standardnotes/web image (extracted with scripts/fetch-image.ts). The Worker
 * pins this manifest in the BUNDLE_HASHES KV namespace under the key
 * "bundle-manifest" and verifies every served .js/.html document against it,
 * failing closed on missing or mismatched entries.
 *
 * Usage:
 *   bun scripts/compute-bundle-hashes.ts <html-dir>            # write bundle-manifest.json
 *   bun scripts/compute-bundle-hashes.ts <html-dir> --upload   # also put into KV
 *
 * The extracted rootfs is untrusted data; this script only reads and hashes.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { applyHostRewrites } from '../src/hosts';

const htmlDir = process.argv[2];
const upload = process.argv.includes('--upload');
if (!htmlDir || !statSync(htmlDir).isDirectory()) {
	console.error('usage: bun scripts/compute-bundle-hashes.ts <html-dir> [--upload]');
	process.exit(1);
}

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) out.push(...walk(path));
		else out.push(path);
	}
	return out;
}

async function sha256Hex(data: string | Buffer): Promise<string> {
	const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// index.html is served at "/", every other .js/.html at its own path. Hashes
// cover the post-rewrite bytes — exactly what the browser executes (see
// src/hosts.ts).
const files = walk(htmlDir).filter((f) => /\.(js|html)$/.test(f));
const manifest: Record<string, string> = {};
for (const file of files) {
	const name = file.slice(htmlDir.length + 1);
	const key = name === 'index.html' ? '/' : `/${name}`;
	manifest[key] = await sha256Hex(applyHostRewrites(readFileSync(file, 'utf8')));
}

const entries = Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b));
const outPath = join(import.meta.dir, '..', 'bundle-manifest.json');
// Tab-indented to match `bun fmt` output, so regenerating the manifest never
// fights the formatter.
await Bun.write(outPath, JSON.stringify(Object.fromEntries(entries), null, '\t') + '\n');
for (const [key, hash] of entries) {
	console.log(`${hash}  ${key}`);
}
console.log(`\n${entries.length} entries -> ${outPath}`);

if (upload) {
	const config = readFileSync(join(import.meta.dir, '..', 'wrangler.jsonc'), 'utf8');
	const namespaceId = config.match(/"id":\s*"([0-9a-f]+)"\s*\n\s*\}\s*\n\s*\]/)?.[1];
	if (!namespaceId) {
		console.error('could not find BUNDLE_HASHES namespace id in wrangler.jsonc');
		process.exit(1);
	}
	const put = Bun.spawnSync([
		'bunx',
		'wrangler',
		'kv',
		'key',
		'put',
		'bundle-manifest',
		'--path',
		outPath,
		'--namespace-id',
		namespaceId,
		'--remote',
	]);
	if (put.exitCode !== 0) {
		console.error(put.stderr.toString().slice(0, 1000));
		throw new Error('kv key put failed');
	}
	console.log("uploaded to KV as key 'bundle-manifest'");
}
