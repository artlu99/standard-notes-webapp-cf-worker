/**
 * Daemonless Docker Hub image fetcher: downloads an image by digest and
 * extracts its filesystem with the system `tar`. Used by the bundle-audit and
 * hash-manifest steps of the hardening ritual (see HARDENING.md) so that image
 * inspection does not depend on a local Docker daemon or on third-party
 * extraction tooling.
 *
 * Usage: bun scripts/fetch-image.ts <image-ref@sha256:digest> <out-dir>
 *
 * The out-dir must be new or empty: it then holds this extraction only.
 *
 * The extracted rootfs is untrusted data; never execute anything from it. Its
 * symlinks are recorded as the image defines them, absolute targets included,
 * so do not follow them with tools that write.
 */
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

const ref = process.argv[2];
const outDir = process.argv[3];
if (!ref?.includes('@sha256:') || !outDir) {
	console.error('usage: bun scripts/fetch-image.ts <repo@sha256:digest> <out-dir>');
	process.exit(1);
}

// The out-dir holds this extraction only. It must be new or empty, so that
// nothing from an earlier run sits where the layers unpack and gets mistaken
// for image content — or written through.
mkdirSync(outDir, { recursive: true });
if (readdirSync(outDir).length > 0) {
	console.error(`${outDir} is not empty — remove it, or pass a new directory`);
	process.exit(1);
}

const [repoFull, digest] = ref.split('@');
// Registry API paths and token scopes use the bare repository path, without
// the registry host prefix.
const repo = repoFull.replace(/^docker\.io\//, '');
const registry = 'https://registry-1.docker.io';
const mediaTypes = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const tokenRes = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`);
if (!tokenRes.ok) throw new Error(`token: ${tokenRes.status}`);
const { token } = (await tokenRes.json()) as { token: string };
const auth = { authorization: `Bearer ${token}`, accept: mediaTypes };

async function getBlob(d: string): Promise<ArrayBuffer> {
	const res = await fetch(`${registry}/v2/${repo}/blobs/${d}`, { headers: auth });
	if (!res.ok) throw new Error(`blob ${d}: ${res.status}`);
	return res.arrayBuffer();
}

const manifest = JSON.parse(Buffer.from(await getBlob(digest)).toString()) as {
	manifests?: { digest: string; platform: { os: string; architecture: string } }[];
	config?: { digest: string };
	layers?: { digest: string; size: number }[];
};

let imageDigest = digest;
if (manifest.manifests) {
	const amd64 = manifest.manifests.find((m) => m.platform.os === 'linux' && m.platform.architecture === 'amd64');
	if (!amd64) throw new Error('no linux/amd64 image in index');
	imageDigest = amd64.digest;
	console.log(`multi-arch index; picked linux/amd64 -> ${imageDigest}`);
	Object.assign(manifest, JSON.parse(Buffer.from(await getBlob(imageDigest)).toString()));
}

const config = JSON.parse(Buffer.from(await getBlob(manifest.config!.digest)).toString()) as {
	config: { Entrypoint?: string[]; Cmd?: string[]; Env?: string[]; WorkingDir?: string };
};
console.log('image config:', JSON.stringify(config.config, null, 2));
await Bun.write(`${outDir}/image-config.json`, JSON.stringify(config, null, 2));
// The resolved digest, for --digest in scripts/emit-assets.ts (provenance
// recorded in bundle-manifest.json).
await Bun.write(`${outDir}/image-digest.txt`, `${imageDigest}\n`);

const layersDir = join(outDir, 'layers');
const rootfsDir = join(outDir, 'rootfs');
mkdirSync(layersDir);
mkdirSync(rootfsDir);
let i = 0;
for (const layer of manifest.layers!) {
	const name = String(i).padStart(2, '0');
	const tarball = join(layersDir, `${name}.tar.gz`);
	const unpacked = join(layersDir, name);
	await Bun.write(tarball, await getBlob(layer.digest));
	// Each layer is unpacked alone, into a directory that did not exist. tar
	// refuses `..` member names, and within one archive GNU tar does not write
	// through a symlink of that archive (it refuses the file below it). Across
	// layers is where that protection ends — the base layer legitimately
	// defines symlinks, and unpacking every layer into one shared rootfs lets
	// a later layer write through them, anywhere the user can write. So the
	// layers are merged by applyLayerTo, which never follows a symlink.
	mkdirSync(unpacked);
	const extracted = Bun.spawnSync(['tar', '-xzf', tarball, '-C', unpacked, '--no-same-owner'], { stderr: 'pipe' });
	if (extracted.exitCode !== 0) {
		console.error(`layer ${i} (${layer.digest}): tar exited ${extracted.exitCode}`);
		throw new Error(extracted.stderr.toString().slice(0, 500));
	}
	applyLayerTo(unpacked, rootfsDir, i);
	console.log(`layer ${i}: ${layer.size} bytes ok`);
	i++;
}
console.log(`done: ${i} layers extracted to ${rootfsDir}`);

type Existing = 'missing' | 'directory' | 'file' | 'symlink' | 'other';

/** What already sits at `path` in the merged rootfs, by lstat: a symlink is a symlink. */
function existingType(path: string): Existing {
	try {
		const stats = lstatSync(path);
		return stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other';
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
		throw error;
	}
}

/**
 * Copies one unpacked layer over the merged rootfs, in image order. Nothing is
 * ever written through a symlink: an entry is created only below a directory
 * that this function made itself, and whatever an entry replaces at its own
 * path — a symlink included — is unlinked first. What is refused, rather than
 * guessed at, is an entry that in a container would resolve somewhere else: a
 * directory over a symlink of an earlier layer (a container would create it
 * where the symlink points), and anything over a directory. Modes are not
 * copied; the rootfs is for reading. `layerRoot` is the layer's top directory,
 * for naming an entry by its full path within the layer.
 */
function applyLayerTo(layerDir: string, rootfsDir: string, layer: number, layerRoot: string = layerDir): void {
	for (const entry of readdirSync(layerDir, { withFileTypes: true })) {
		const source = join(layerDir, entry.name);
		const target = join(rootfsDir, entry.name);
		const existing = existingType(target);
		const refused = (what: string) =>
			new Error(`layer ${layer}: ${relative(layerRoot, source)} is ${what} — refusing to guess; inspect this layer by hand`);
		if (entry.isDirectory()) {
			if (existing !== 'missing' && existing !== 'directory') {
				throw refused(`a directory over a ${existing} of an earlier layer`);
			}
			mkdirSync(target, { recursive: true });
			applyLayerTo(source, target, layer, layerRoot);
		} else if (entry.isSymbolicLink()) {
			if (existing === 'directory' || existing === 'other') throw refused(`a symlink over a ${existing}`);
			if (existing !== 'missing') unlinkSync(target);
			symlinkSync(readlinkSync(source), target);
		} else if (entry.isFile()) {
			if (existing === 'directory' || existing === 'other') throw refused(`a file over a ${existing}`);
			if (existing !== 'missing') unlinkSync(target);
			copyFileSync(source, target);
		} else {
			throw new Error(`layer ${layer}: unexpected file type, refusing to guess: ${relative(layerRoot, source)}`);
		}
	}
}
