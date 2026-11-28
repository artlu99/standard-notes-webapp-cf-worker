# Hardening

The Worker serves the Standard Notes web app (`standardnotes/web`) as static
assets whose bytes we do not build ourselves, and proxies its three runtime
hosts at the edge (see [src/hosts.ts](src/hosts.ts)). The hardening goal: only
audited content ever reaches a browser.

## Why there is no runtime verification

The app is **not** served from the upstream image at runtime. At update time
the image is audited, its web root is emitted into `public/` with the host
rewrites applied ([scripts/emit-assets.ts](scripts/emit-assets.ts)), and that
directory is committed and uploaded as immutable static assets on deploy.
Nothing unaudited can flow through at serve time — the bytes deployed are the
bytes audited — so there is no runtime hash check. [bundle-manifest.json](bundle-manifest.json)
is the committed audit record: the image reference the emission came from
(its `image` field) plus the SHA-256 of the post-rewrite `.js`/`.html` bytes
the deploy contains. The gate is machine-checked:
[scripts/verify-emission.ts](scripts/verify-emission.ts) re-hashes `public/`
against the manifest and runs automatically before every `bun run deploy`.

## What is enforced

1. **Build-time audit gate.** Assets only exist if the ritual below was run:
   the emitted directory is the audit product, verified against the manifest
   before deploy. Source maps are never emitted (and 404 in the Worker
   regardless) — they are publicly downloadable app source and not needed at
   runtime. The emission is all-or-nothing: the web root is fully read and
   validated before anything is written.
2. **Rate limiting.** The public proxy hosts (`api.`, `files.`,
   `sockets.<app>`, configured in `src/hosts.ts`) are rate limited per client
   IP via a Workers rate limiting binding (`150 req / 60 s`), see
   [wrangler.jsonc](wrangler.jsonc).
3. **Proxied scope.** Proxy hosts forward to exactly one upstream each,
   same-path only, strip `origin`/`referer`/`host` plus the browser
   `user-agent` and `sec-ch-*`/`sec-fetch-*` client hints (replaced with a
   fixed non-browser `user-agent`), and never follow redirects server-side
   (so bearer tokens cannot leak mid-redirect). No cookie is forwarded except
   the API's own session cookies (`access_token_*`/`refresh_token_*`), which
   the web app's cookie-based sessions require: they are re-scoped to the
   proxy host on the way out, and both attached to requests and handed back
   on responses only when the request comes from the app — including the
   token refresh, which the API authenticates by cookie alone. See
   `SESSION_COOKIE_NAME` and `isFromApp` in [src/index.ts](src/index.ts).
4. **Hostname gating.** Asset routing is path-based and the same Worker
   serves the proxy hosts, so the Worker runs first
   (`run_worker_first: true`) and serves assets only on the app origin;
   proxy-host paths always proxy.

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

2. **Emit.** Apply the host rewrites and emit the static assets plus the
   audit record:

   ```shell
   bun scripts/emit-assets.ts /tmp/image-audit/rootfs/usr/share/nginx/html \
     --digest "$(cat /tmp/image-audit/image-digest.txt)"
   ```

   This regenerates `public/` (wiped first, so nothing stale survives; all
   read-validated before anything is written) and writes
   [bundle-manifest.json](bundle-manifest.json) — the image reference plus
   the post-rewrite hashes. Commit both: `public/` in git is the deployed
   audit bytes themselves, and the manifest diff shows exactly which bundle
   bytes changed.

3. **Verify.** Type-check, format, and test before deploying:

   ```shell
   bun check
   bun fmt
   bunx vitest run
   bun scripts/verify-emission.ts   # re-hash public/ vs the manifest
   ```

4. **Deploy.** Run `bun run deploy` (the predeploy hook re-runs the emission
   check, then wrangler uploads exactly the emitted assets; serving switches
   atomically and needs no container boot).

Rollback = revert the last emission commit (`public/` + `bundle-manifest.json`

- the previous manifest's `image` reference are all in git history) and
  `bun run deploy`.

## Development checks

Run before deploying (step 4 of the ritual includes these). CI
([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the same four
gates on every push/PR to `main`.

- `bun check` — type-checks `src/` and `scripts/` (bun's typechecker).
- `bun fmt` — formats the repo (`bun fmt --check` to verify without writing).
- `bunx vitest run` — unit tests via the wrangler-aligned vitest workers pool
  (host mapping in [test/hosts.spec.ts](test/hosts.spec.ts), emission rules in
  [test/assets-emit.spec.ts](test/assets-emit.spec.ts), routing in
  [test/index.spec.ts](test/index.spec.ts)). Never use `bun test` for this:
  it runs its own runner over the whole repo including `public/`, executing
  files taken from the untrusted audited image.
- `bun scripts/verify-emission.ts` — re-hashes `public/` against
  [bundle-manifest.json](bundle-manifest.json); runs automatically as the
  `predeploy` hook of `bun run deploy`.
- `bun run dev` — end-to-end local run (proxies, assets, host gating) via
  [wrangler.dev.jsonc](wrangler.dev.jsonc), which omits the custom-domain
  routes: local dev is route-aware in a way production is not and would
  otherwise bypass the Worker entirely (see that file). Select the origin
  with `curl -H 'Host: sn.artlu.xyz' localhost:8788/`.

## What is not enforced

- The proxies see traffic metadata (IPs, timing, token usage) by design;
  note content is end-to-end encrypted client-side.
- Non-`.js`/`.html` assets are copied verbatim from the image; the rewrite
  set and manifest cover only `.js`/`.html` (same scope as the audit).
