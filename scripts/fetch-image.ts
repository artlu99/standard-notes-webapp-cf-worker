/**
 * Daemonless Docker Hub image fetcher: downloads an image by digest and
 * extracts its filesystem with the system `tar`. Used by the bundle-audit and
 * hash-manifest steps of the hardening ritual (see HARDENING.md) so that image
 * inspection does not depend on a local Docker daemon or on third-party
 * extraction tooling.
 *
 * Usage: bun scripts/fetch-image.ts <image-ref@sha256:digest> <out-dir>
 *
 * The extracted rootfs is untrusted data; never execute anything from it.
 */
export {}; // mark as a module so top-level await type-checks

const ref = process.argv[2];
const outDir = process.argv[3];
if (!ref?.includes('@sha256:') || !outDir) {
	console.error('usage: bun scripts/fetch-image.ts <repo@sha256:digest> <out-dir>');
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

const fs = await import('node:fs');
fs.mkdirSync(`${outDir}/layers`, { recursive: true });
fs.mkdirSync(`${outDir}/rootfs`, { recursive: true });
let i = 0;
for (const layer of manifest.layers!) {
	const path = `${outDir}/layers/${String(i).padStart(2, '0')}.tar.gz`;
	await Bun.write(path, await getBlob(layer.digest));
	const extracted = Bun.spawnSync(['tar', '-xzf', path, '-C', `${outDir}/rootfs`, '--no-same-owner'], { stderr: 'pipe' });
	if (extracted.exitCode !== 0) {
		console.error(`layer ${i} (${layer.digest}): tar exited ${extracted.exitCode}`);
		throw new Error(extracted.stderr.toString().slice(0, 500));
	}
	console.log(`layer ${i}: ${layer.size} bytes ok`);
	i++;
}
console.log(`done: ${i} layers extracted to ${outDir}/rootfs`);
