# Security

## Scope

This project serves the Standard Notes web app.
It also proxies three sync hosts: `api`, `files`, and `sockets`.
This document lists the protections and the limits of these protections.

## Note content

The app encrypts your notes in your browser.
The app decrypts your notes in your browser.
The server stores encrypted note content. It cannot read it.
The server sees this data: sign-in times, item counts, item numbers, item dates, upload sizes.
This data is metadata. The proxies see it by design.

## App files

The app files come from the official Standard Notes Docker image.
A script extracts the files from the image. It reads the files. It does not run them.
The audit step inspects the files for unknown hosts, trackers, and beacons.
A script then rewrites three upstream hosts to the proxy hosts.
The script records a SHA-256 hash of each rewritten `.js` and `.html` file.
The hashes and the image name go into `bundle-manifest.json`.
The emitted files and the manifest are committed to git.
Before each deploy, a script re-computes the hashes.
The deploy stops if a hash does not match.
Source maps are not served. Source maps contain app source code.

## Transport

All four hosts use TLS.
Plain HTTP requests get a redirect to HTTPS.
All responses send HSTS with a 180-day max age. Subdomains are included.
Trust for transport depends on the certificate authorities and on Cloudflare.

## Proxies

Each proxy host talks to exactly one upstream host.
The proxies forward one request path to the same path at the upstream.
The proxies do not forward these headers: `origin`, `referer`, `host`, `user-agent`, or headers that start with `sec-ch-` or `sec-fetch-`.
The proxies set `user-agent` to `standardnotes-web-proxy`.
A browser user-agent on the server-side call makes the upstream edge show a bot challenge.
The app cannot complete that challenge.
The proxies do not forward cookies, with one exception.
The sync server identifies a login with two cookies: `access_token_*` and `refresh_token_*`.
The `api` proxy forwards only these two cookies, on each request to the sync server. The browser does the same when it talks to the sync server directly. A login does not work without them.
The proxy attaches these cookies only when the request comes from the app. The sync server refuses a request from a different origin. The proxy does the same, thus a different site cannot use these cookies.
These cookies are credentials. A person who gets one can use the login until it ends.
The proxy sees them when a request passes. Cloudflare sees them too.
The `api` proxy ties these cookies to the proxy host. The browser sends them to no other host.
The proxy gives these cookies back only when the request comes from the app. No other site can put a login on the proxy host.
The proxies do not follow redirects. This protects bearer tokens.
Each client IP gets a limit of 150 requests per minute.
The proxy answers browser preflight requests itself. These are not counted.
A websocket passes through the proxy. Frame content stays encrypted.

## What this design does not protect

These attacks stay possible. Know them.

- A person with deploy access can deploy old, valid app files. The checks cannot see the age of the files.
- The upstream sync server can withhold updates. It can also send old versions of items. The encryption detects changed content. It does not detect withheld content.
- Cloudflare terminates TLS. Cloudflare sees all metadata. Cloudflare sees decrypted traffic on both sides.
- A compromised certificate authority defeats TLS. A compromised Cloudflare account defeats all controls here.

## The update procedure

New app versions need a new audit. Do the full procedure in [HARDENING.md](HARDENING.md).
Read the diff of `public/` and of `bundle-manifest.json` before you commit.
The diff shows each byte that changed. The commit records what you audited.

## Report a problem

This is a private repository. There is no public issue tracker.
Contact the repository owner directly.
