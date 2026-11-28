/**
 * Emits the Worker's static-assets directory from the web root of an audited
 * standardnotes/web image (extracted with scripts/fetch-image.ts):
 *
 * - `.js`/`.html` files get the baked-in upstream hosts rewritten to the
 *   proxies (src/hosts.ts) — the rewrite is applied once here, at build time;
 * - `*.map` files are dropped: source maps are app source and never served;
 * - everything else is copied verbatim;
 * - bundle-manifest.json (written beside the emitted directory) records the
 *   SHA-256 of the post-rewrite `.js`/`.html` bytes — exactly what the
 *   browser executes — plus the image reference the emission came from.
 *
 * There is no runtime verification: the emitted directory is uploaded as
 * immutable static assets on deploy, so no unaudited bytes can flow through.
 * The audit gate is this script, run once per image update (see HARDENING.md);
 * scripts/verify-emission.ts re-checks emitted assets against the manifest
 * (wired as the `predeploy` hook of `bun run deploy`).
 *
 * Usage:
 *   bun scripts/emit-assets.ts <html-dir> [--digest <image-ref>] [--out <dir>] [--dry-run]
 *
 * The extracted rootfs is untrusted data; this script only reads it. It
 * refuses a web root whose path contains a symlink, and it refuses to write
 * anything unless the entire web root is read and validated first (no partial
 * emissions).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, parse, relative, resolve, sep } from 'node:path';
import { manifestKeyFor, shouldServePath } from '../src/assets';
import { applyHostRewrites } from '../src/hosts';

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
	const eq = args.find((a) => a.startsWith(`${flag}=`));
	if (eq) return eq.slice(flag.length + 1);
	const i = args.indexOf(flag);
	return i !== -1 ? args[i + 1] : undefined;
}

const htmlDirArg = args[0];
const outArg = argValue('--out');
const digestArg = argValue('--digest');
const dryRun = args.includes('--dry-run');

if (!htmlDirArg) {
	console.error('usage: bun scripts/emit-assets.ts <html-dir> [--digest <image-ref>] [--out <dir>] [--dry-run]');
	process.exit(1);
}
const htmlDir = resolve(htmlDirArg);

/**
 * The first symlink on the way down to `dir`, or null when there is none.
 * Every component is lstat'ed: the extracted rootfs is untrusted data, and a
 * layer can leave a symlink anywhere below the extraction directory — the web
 * root itself included, which would make this script read (and emit, and you
 * commit) whatever directory it points at. walk() below only guards what is
 * inside the web root, so the path to it is guarded here. A missing component
 * ends the walk; the directory check after it reports that as before.
 */
function firstSymlinkOnPath(dir: string): string | null {
	const { root } = parse(dir);
	let current = root;
	for (const part of dir.slice(root.length).split(sep)) {
		current = join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return current;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		}
	}
	return null;
}
const symlink = firstSymlinkOnPath(htmlDir);
if (symlink !== null) {
	// Deliberately not printing where it points: that is a path of this
	// machine, not image content.
	console.error(
		[
			`${symlink} is a symlink: the web root's path must be real directories only.`,
			'A layer can plant a symlink below the extraction directory, and this script would then emit — and you would commit — whatever it points at.',
			'(Where the system itself links a directory, /tmp on macOS, pass the physical path of the extraction instead.)',
		].join(' '),
	);
	process.exit(1);
}
if (!existsSync(htmlDir) || !statSync(htmlDir).isDirectory()) {
	console.error(`${htmlDir} is not a directory`);
	process.exit(1);
}
const outDir = resolve(outArg ?? join(import.meta.dir, '..', 'public'));

// Safety: refuse to wipe anything that could hold the source, the repo, or
// the working tree — the wipe below is unconditional once validation passes.
// resolve() is lexical, so also compare real paths when both exist.
function refuseIfUnsafe(label: string, resolved: string): void {
	if (resolved === htmlDir) throw new Error(`${label} is the source directory`);
	if (existsSync(resolved) && existsSync(htmlDir) && realpathSync(resolved) === realpathSync(htmlDir)) {
		throw new Error(`${label} resolves to the source directory`);
	}
	for (const inner of [htmlDir, process.cwd()]) {
		const rel = relative(resolved, inner);
		if (rel !== '' && !rel.startsWith('..')) {
			throw new Error(`${label} contains ${inner} — refusing to wipe it`);
		}
	}
	if (resolved === resolve(import.meta.dir, '..')) throw new Error(`${label} is the repository root`);
}
refuseIfUnsafe('--out directory', outDir);

/** Walks htmlDir strictly: regular files only; symlinks, FIFOs, etc. abort. */
function walk(dir: string): { path: string; name: string }[] {
	const out: { path: string; name: string }[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...walk(path));
		} else if (entry.isFile()) {
			out.push({ path, name: relative(htmlDir, path) });
		} else {
			throw new Error(`unexpected non-regular file in the web root (refusing to guess): ${path}`);
		}
	}
	return out;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Read and validate the ENTIRE web root before touching anything on disk: a
// mid-read failure must never leave a wiped or partial emission behind.
const staged: { name: string; outPath: string; bytes: string | Buffer; hash?: string }[] = [];
let sawRootIndex = false;
for (const { path, name } of walk(htmlDir)) {
	if (!shouldServePath(name)) {
		continue;
	}
	if (name === 'index.html') {
		sawRootIndex = true;
	}
	const outPath = join(outDir, name);
	if (/\.(js|html)$/.test(name)) {
		const bytes = readFileSync(path);
		const text = bytes.toString('utf8');
		// toString() silently replaces invalid UTF-8 with U+FFFD; re-encode
		// and byte-compare so a corrupted file aborts the emission instead of
		// being served and pinned as canonical.
		if (Buffer.from(text, 'utf8').compare(bytes) !== 0) {
			throw new Error(`not valid UTF-8, refusing to serve a silently-corrupted copy: ${path}`);
		}
		const rewritten = applyHostRewrites(text);
		staged.push({ name, outPath, bytes: rewritten, hash: await sha256Hex(rewritten) });
	} else {
		staged.push({ name, outPath, bytes: readFileSync(path) });
	}
}
if (staged.length === 0 || !sawRootIndex) {
	throw new Error(`${htmlDir} does not look like the image web root (no index.html / no servable files)`);
}

// Provenance: the committed manifest records which image the emission came
// from. --digest sets it; without the flag the previous reference is kept.
const manifestPath = join(outDir, '..', 'bundle-manifest.json');
const existingManifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>) : {};
const imageRef = digestArg ?? existingManifest['image'] ?? '';
if (!imageRef && !dryRun) {
	console.error('warning: no --digest given and no previous image reference — the emission has no recorded provenance');
}

const entries = Object.fromEntries(
	staged
		.filter((s): s is typeof s & { hash: string } => s.hash !== undefined)
		.map((s) => [manifestKeyFor(s.name), s.hash])
		.sort(([a], [b]) => a.localeCompare(b)),
);
const manifest = JSON.stringify({ image: imageRef, ...entries }, null, '\t') + '\n';

if (dryRun) {
	console.log(
		`dry run: would wipe ${outDir} and write ${staged.length} files, manifest with ${Object.keys(entries).length} entries -> ${manifestPath}`,
	);
	process.exit(0);
}

// Everything validated — now wipe and write.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const s of staged) {
	await Bun.write(s.outPath, s.bytes);
}
await Bun.write(manifestPath, manifest);

const rewrittenCount = staged.filter((s) => s.hash !== undefined).length;
console.log(`${rewrittenCount} files rewritten (hosts), ${staged.length - rewrittenCount} copied verbatim -> ${outDir}`);
console.log(`${Object.keys(entries).length} manifest entries, image ${imageRef || '(none recorded)'} -> ${manifestPath}`);
