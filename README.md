# standard-notes-webapp-cf-worker

The official [Standard Notes](https://standardnotes.com) web app Docker image
(`standardnotes/web`), served as Cloudflare static assets behind a Worker,
with edge proxies that make the hosted sync infrastructure reachable from a
custom domain. (The image is pulled and audited at update time; nothing runs
in it.)

Serves the app at a custom domain (see `src/hosts.ts`; kept out of prose intentionally).

## How it works

- **Static assets** — the SPA is emitted from the audited image's web root
  into `public/` by [scripts/emit-assets.ts](scripts/emit-assets.ts) and
  served via Workers Static Assets. Unknown paths return the image's own
  404 page, mirroring the image's stock nginx. See [HARDENING.md](HARDENING.md).
- **Host proxies** — the upstream bundle is baked against Standard Notes'
  hosted API, which CORS-allowlists only their own web origins. The Worker
  therefore proxies the three runtime hosts under this domain and rewrites
  the bundle, the HTML config, and the API-returned `filesServerUrl` to point
  at them (constants in [src/hosts.ts](src/hosts.ts)):
  - `<app>` → the deployment origin (APP_ORIGIN in `src/hosts.ts`)
  - `api.<app>` → `api.standardnotes.com`
  - `files.<app>` → `files.standardnotes.com` (attachments)
  - `sockets.<app>` → `sockets.standardnotes.com` (websocket passthrough)

  Notes are end-to-end encrypted client-side; the proxies only see metadata.

- **Hardening** — build-time audit gate (emitted assets + pinned hash
  manifest, no runtime verification needed), an allowlist of forwarded request
  headers on the proxies, public proxy rate limiting, a Content Security
  Policy on app documents (one part enforced, one report-only), source-map
  blocking. See [HARDENING.md](HARDENING.md).

## Reproducing / deploying

Requires `wrangler login`. The emitted assets in `public/` are committed; on
a new image update, regenerate them per [HARDENING.md](HARDENING.md).

```shell
bun install
bun run dev            # local dev via wrangler.dev.jsonc (no routes — see that file)
bunx wrangler types    # regenerate worker-configuration.d.ts after binding edits
bun check              # type-check (bun's typechecker; reads tsconfig.json)
bun fmt --check        # formatting (config in bunfig.toml)
bunx vitest run        # tests, from test/ only (not `bun test`, which would run files from public/)
bun run deploy         # verifies the emission first (predeploy hook), then deploys
```

For a fresh emission from an audited image:

```shell
# the out-dir must be new or empty
bun scripts/fetch-image.ts docker.io/standardnotes/web@sha256:<DIGEST> /tmp/image-audit
bun scripts/emit-assets.ts /tmp/image-audit/rootfs/usr/share/nginx/html \
  --digest "$(cat /tmp/image-audit/image-digest.txt)"
```

## Repository layout

| Path                         | Purpose                                                                  |
| ---------------------------- | ------------------------------------------------------------------------ |
| `src/index.ts`               | Worker: proxy routing + assets serving                                   |
| `src/hosts.ts`               | Upstream/proxy host constants, shared rewrite function                   |
| `src/assets.ts`              | Asset-emission rules (shared with the emit script and tests)             |
| `src/csp.ts`                 | Content-Security-Policy headers for app documents (pinned by tests)      |
| `src/request-headers.ts`     | The request headers a proxy forwards upstream (an allowlist)             |
| `scripts/fetch-image.ts`     | Daemonless Docker Hub image extractor (for audits)                       |
| `scripts/emit-assets.ts`     | Emits `public/` + bundle manifest from the audited image                 |
| `scripts/verify-emission.ts` | Re-hashes `public/` against the manifest, checks NOTICE (predeploy gate) |
| `public/`                    | The emitted, served assets (committed — the audited bytes itself)        |
| `bundle-manifest.json`       | Audit record: image reference + hashes of the served `.js`/`.html`       |
| `wrangler.dev.jsonc`         | Local-dev config (no routes — see the file for why)                      |
| `wrangler.test.jsonc`        | Minimal test config (no bindings — tests need none)                      |

## License

The code of this repository — the Worker (`src/`) and the scripts — is under
the MIT License ([LICENSE](LICENSE)). `public/` is not: it is Standard Notes'
web app build, under AGPL-3.0, with this deployment's hostnames rewritten
into two of its files. [NOTICE](NOTICE) says what it is, how it differs from
the image, and where its source is; [LICENSE-AGPL-3.0](LICENSE-AGPL-3.0) is
its license. This project is not affiliated with Standard Notes.
