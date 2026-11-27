# Hardening

The Worker serves a third-party SPA (`standardnotes/web`) whose bytes we do
not build ourselves, and it rewrites that bundle at the edge (see
[src/hosts.ts](src/hosts.ts)). The hardening goal: only audited, pinned
content ever reaches a browser.

## What is enforced at runtime

1. **Bundle integrity (fail closed).** Every served `.js`/`.html` document is
   verified against SHA-256 hashes pinned in the `BUNDLE_HASHES` KV namespace
   (key `bundle-manifest`). Missing entries, directory-URL mismatches, and
   hash mismatches all return `503`. Source maps are never served (`404`) and
   cannot wake the container.
   - Manifest hashes cover the **post-rewrite** bytes — exactly what the
     browser executes. Both the Worker and the manifest script import the
     rewrite set from [src/hosts.ts](src/hosts.ts) so they cannot drift.
   - The manifest is cached per Worker isolate; it refreshes when instances
     are evicted (idle inactivity timeout), so allow a few minutes after
     updating it.
2. **Rate limiting.** The public proxy hosts (`api.`, `files.`,
   `sockets.<app>`, configured in `src/hosts.ts`) are rate limited per client IP via a Workers rate
   limiting binding (`150 req / 60 s`), see [wrangler.jsonc](wrangler.jsonc).
3. **Proxied scope.** Proxy hosts forward to exactly one upstream each,
   same-path only, strip `origin`/`referer`/`host`/`cookie`, and never follow
   redirects server-side (so bearer tokens cannot leak mid-redirect).

## The update ritual (new image)

When Standard Notes publishes a new image digest:

1. **Audit.** Extract the new image without executing any of it and inspect
   the bundle (hosts, beacons, trackers, sourcemaps, config):

   ```shell
   bun scripts/fetch-image.ts \
     docker.io/standardnotes/web@sha256:<DIGEST> /tmp/image-audit
   # inspect /tmp/image-audit/rootfs/usr/share/nginx/html — untrusted data:
   # read only, never execute anything from it
   ```

2. **Pin.** Compute the post-rewrite hash manifest and upload it to KV:

   ```shell
   bun scripts/compute-bundle-hashes.ts \
     /tmp/image-audit/rootfs/usr/share/nginx/html --upload
   ```

   This writes [bundle-manifest.json](bundle-manifest.json) (committed, as an
   audit trail) and puts it in KV as key `bundle-manifest`. Keep the committed
   file byte-identical to the KV value — it is the record of exactly what the
   Worker serves.

3. **Verify.** Type-check, format, and test before deploying:

   ```shell
   bun check
   bun fmt
   bunx vitest run
   ```

4. **Deploy.** Point `wrangler.jsonc` at the new digest and run
   `bunx wrangler deploy`. The first request after the rollout may briefly
   serve from a stale isolate; if a legitimate bundle is rejected with 503,
   wait for instance eviction or redeploy.

Rollback = redeploy the previous digest; its manifest can be restored from
git history (`bundle-manifest.json`).

## Development checks

Run before deploying (step 3 of the ritual includes these):

- `bun check` — type-checks the Worker project (bun's typechecker).
- `bun fmt` — formats the repo (`bun fmt --check` to verify without writing).
- `bunx vitest run` — unit tests via the wrangler-aligned vitest workers pool
  (integrity logic in [test/bundle-integrity.spec.ts](test/bundle-integrity.spec.ts),
  module surface in `test/index.spec.ts`).

## What is not enforced

- The container runs the upstream image verbatim; nginx inside it is
  upstream's config, not ours.
- The proxies see traffic metadata (IPs, timing, token usage) by design;
  note content is end-to-end encrypted client-side.
