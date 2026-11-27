# standard-notes-webapp-docker

The official [Standard Notes](https://standardnotes.com) web app Docker image
(`standardnotes/web`), mounted in a Cloudflare Container behind a Worker, with
edge proxies that make the hosted sync infrastructure reachable from a custom
domain.

Serves the app at a custom domain (see `src/hosts.ts`; kept out of prose intentionally).

## How it works

- **Container** — the `standardnotes/web` image (nginx serving the SPA) runs
  in a Cloudflare Container, managed by the `StandardNotesWebContainer`
  Durable Object (`src/index.ts`), which lazily starts it, waits for nginx to
  answer, and serves the app at the configured origin.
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

- **Hardening** — pinned-bundle integrity verification (fail closed), public
  proxy rate limiting, source-map blocking. See [HARDENING.md](HARDENING.md).

## Reproducing / deploying

Requires a Workers Paid plan (Containers) and `wrangler login`.

```shell
bun install
bun run cf-typegen      # regenerate worker-configuration.d.ts after config edits
bun test
bunx wrangler deploy    # creates the container app, routes, and bindings
```

On a fresh account, recreate the `BUNDLE_HASHES` KV namespace
(`bunx wrangler kv namespace create`) and update its `id` in
[wrangler.jsonc](wrangler.jsonc), then populate the hash manifest with
`bun scripts/compute-bundle-hashes.ts <html-dir> --upload` (see
[HARDENING.md](HARDENING.md)) before the first deploy — verification fails
closed while the manifest is missing.

## Repository layout

| Path                               | Purpose                                                |
| ---------------------------------- | ------------------------------------------------------ |
| `src/index.ts`                     | Worker + container Durable Object                      |
| `src/hosts.ts`                     | Upstream/proxy host constants, shared rewrite function |
| `scripts/fetch-image.ts`           | Daemonless Docker Hub image extractor (for audits)     |
| `scripts/compute-bundle-hashes.ts` | Bundle hash manifest generator                         |
| `bundle-manifest.json`             | Pinned hashes of the currently audited image           |
| `wrangler.test.jsonc`              | Test config (no Containers — vitest needs no Docker)   |
