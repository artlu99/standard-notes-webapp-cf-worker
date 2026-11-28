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
   same-path only, and forward only the request headers on an allowlist
   ([src/request-headers.ts](src/request-headers.ts)): the app's credentials,
   its content headers and its own `x-*` headers, and the websocket handshake
   headers. Everything else a client sends is dropped — `origin`, `referer`,
   `host`, the browser `user-agent` and client hints, and anything a client
   invents such as `x-forwarded-*` or `x-original-url` — and the `user-agent`
   sent upstream is a fixed non-browser one. Redirects are never followed
   server-side (so bearer tokens cannot leak mid-redirect). No cookie is
   forwarded except the API's own session cookies
   (`access_token_*`/`refresh_token_*`), which the web app's cookie-based
   sessions require: they are re-scoped to the proxy host on the way out, and
   both attached to requests and handed back on responses only when the
   request comes from the app — including the token refresh, which the API
   authenticates by cookie alone. See `SESSION_COOKIE_NAME` and `isFromApp` in
   [src/index.ts](src/index.ts).
4. **Hostname gating.** Asset routing is path-based and the same Worker
   serves the proxy hosts, so the Worker runs first
   (`run_worker_first: true`) and serves assets only on the app origin;
   proxy-host paths always proxy.
5. **Content Security Policy.** Documents on the app origin (the app, its
   editor iframes, SVGs) carry two policies from [src/csp.ts](src/csp.ts). One
   is enforced: only the app origin may frame an app document, and a document
   may not be rebased onto another origin. The other is report-only: scripts
   from this origin, the emitted inline scripts (by hash) and WebAssembly;
   requests to a named list of hosts; nothing else. Browsers report its
   violations without stopping them, because enforcing it is expected to
   break the spreadsheet editor. See [Enforcing the policy](#enforcing-the-policy).

## Enforcing the policy

The report-only policy was measured, not guessed: every HTML document of the
current emission was loaded in a browser with the policy enforced, and the
violations collected. Fifteen of the seventeen load clean. The spreadsheet
editor's document reports two at load — its bundle calls `eval`, and one of
its libraries sets an inline event handler — and with those two refused the
editor cannot be assumed to work. Nothing after sign-in can be measured that
way, so the policy stays report-only until it has been seen through real use:

1. Use the app with the browser console open: sign in, sync, edit in each
   editor you use, attach a file, open the token vault. A violation shows in
   the console as a Content Security Policy error.
2. If the only reports are the spreadsheet editor's, enforce the policy:
   change the second header in `APP_CSP_HEADERS` to
   `content-security-policy`, delete the first entry (the full policy carries
   its two directives), and update `test/csp.spec.ts`. Decide about the
   spreadsheet editor first: accept that the editor may not work, or give its
   document a policy of its own that admits `eval`.
3. If anything else reports, the policy is missing a source that use needs:
   add it to `src/csp.ts` and repeat from step 1.

The tests keep the policy true to the emission. An emission that changes an
inline script changes its hash: `test/csp.spec.ts` fails until `src/csp.ts`
follows, or the app's own inline configuration would stop running under the
enforced policy.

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

   The out-dir must be new or empty. Each layer is unpacked alone and merged
   into `rootfs/` without ever following a symlink, so a hostile layer cannot
   write outside the out-dir; one that tries to write below another layer's
   symlink is refused. The rootfs's own symlinks are the image's, absolute
   targets included: read around them, and do not follow them with anything
   that writes.

2. **Emit.** Apply the host rewrites and emit the static assets plus the
   audit record:

   ```shell
   bun scripts/emit-assets.ts /tmp/image-audit/rootfs/usr/share/nginx/html \
     --digest "$(cat /tmp/image-audit/image-digest.txt)"
   ```

   This regenerates `public/` (wiped first, so nothing stale survives; all
   read-validated before anything is written; a web root reached through a
   symlink refused, since that would emit whatever it points at) and writes
   [bundle-manifest.json](bundle-manifest.json) — the image reference plus
   the post-rewrite hashes. Commit both: `public/` in git is the deployed
   audit bytes themselves, and the manifest diff shows exactly which bundle
   bytes changed.

   Then bring [NOTICE](NOTICE) up to date — the date, the version, and the
   source: a new image is built from a new upstream commit. `public/` is
   Standard Notes' AGPL-3.0 code with this deployment's hostnames rewritten
   into two files ([LICENSE-AGPL-3.0](LICENSE-AGPL-3.0)), and the notice is
   what says so. `scripts/verify-emission.ts` refuses to deploy while the
   notice does not name the emitted image.

3. **Verify.** Type-check, format, and test before deploying:

   ```shell
   bun check
   bun fmt
   bunx vitest run
   bun scripts/verify-emission.ts   # re-hash public/ vs the manifest
   ```

   The tests read the new emission, not only this repository's code: they
   fail if it changed an inline script (the CSP hash must follow, above) or
   makes the app send a header the proxies do not forward (the allowlist in
   [src/request-headers.ts](src/request-headers.ts) must grow).

4. **Deploy.** Run `bun run deploy` (the predeploy hook re-runs the emission
   check, then wrangler uploads exactly the emitted assets; serving switches
   atomically and needs no container boot).

Rollback = revert the last emission commit (`public/` + `bundle-manifest.json`

- the previous manifest's `image` reference are all in git history) and
  `bun run deploy`.

## Development checks

Run before deploying (step 4 of the ritual includes these). Nothing runs them
for you.

- `bun check` — type-checks `src/` and `scripts/` (bun's typechecker).
- `bun fmt` — formats the repo (`bun fmt --check` to verify without writing).
- `bunx vitest run` — unit tests via the wrangler-aligned vitest workers pool
  (host mapping in [test/hosts.spec.ts](test/hosts.spec.ts), emission rules in
  [test/assets-emit.spec.ts](test/assets-emit.spec.ts), routing, forwarded
  headers and policy headers in [test/index.spec.ts](test/index.spec.ts), the
  policies in [test/csp.spec.ts](test/csp.spec.ts), the forwarded-header
  allowlist in
  [test/request-headers.spec.ts](test/request-headers.spec.ts)). Never use
  `bun test` for this: it runs its own runner over the whole repo including
  `public/`, executing files taken from the untrusted image. Vitest is told to
  look at `test/` only for the same reason.
- `bun scripts/verify-emission.ts` — re-hashes `public/` against
  [bundle-manifest.json](bundle-manifest.json) and fails while
  [NOTICE](NOTICE) does not name the emitted image; runs automatically as the
  `predeploy` hook of `bun run deploy`.
- `bun run dev` — end-to-end local run (proxies, assets, host gating) via
  [wrangler.dev.jsonc](wrangler.dev.jsonc), which omits the custom-domain
  routes: local dev is route-aware in a way production is not and would
  otherwise bypass the Worker entirely (see that file). Select the origin
  with `curl -H 'Host: sn.artlu.xyz' localhost:8788/`.

## What is not enforced

- The proxies see traffic metadata (IPs, timing, token usage) by design;
  note content is end-to-end encrypted client-side.
- The proxies are open: anyone can send requests through them to the three
  upstream hosts, and those requests count against this deployment. The rate
  limit is approximate and per Cloudflare location, not a strict 150 per
  minute.
- The report-only Content Security Policy is reported, not enforced, until
  [it is enforced](#enforcing-the-policy).
- Non-`.js`/`.html` assets are copied verbatim from the image; the rewrite
  set and manifest cover only `.js`/`.html` (same scope as the audit).
