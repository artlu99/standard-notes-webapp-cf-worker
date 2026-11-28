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

## Browser policy

The app origin sends a Content-Security-Policy with each document.
One policy is in force. Only a page on the app origin can show an app document in a frame. A document cannot use a different base address.
A second policy is in report-only mode. The browser reports a violation of this policy. The browser does not stop the violation.
This policy permits scripts from the app origin only. It permits the inline scripts of the audited files only. It permits WebAssembly. It does not permit `eval`.
This policy permits requests to the hosts on a list. The list is in `src/csp.ts`. The proxy hosts are on the list. The upstream `api`, `files`, and `sockets` hosts are not on the list.
This policy is not yet in force. One editor, the spreadsheet editor, calls `eval`. Do the procedure in [HARDENING.md](HARDENING.md) to put the policy in force.

## Transport

All four hosts use TLS.
Plain HTTP requests get a redirect to HTTPS.
All responses send HSTS with a 180-day max age. Subdomains are included.
Trust for transport depends on the certificate authorities and on Cloudflare.

## Proxies

Each proxy host talks to exactly one upstream host.
A person cannot use a proxy to reach a different host.
The proxies forward one request path to the same path at the upstream.
The proxies are public. A person does not need an account to use a proxy. Any program can send a request to a proxy host.
The proxies forward only the request headers on a list. The list is in `src/request-headers.ts`. The list has the app credentials, the content headers, the `x-*` headers of the app, and the websocket handshake headers.
The proxies drop each request header that is not on the list. Thus they drop `origin`, `referer`, `host`, the browser `user-agent`, and headers such as `x-forwarded-for` or `x-original-url`.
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
The limit is approximate. Cloudflare counts it separately in each of its data centers. A person can thus send more than 150 requests in a minute.
The proxy answers browser preflight requests itself. These are not counted.
The CORS headers let only the app origin read a response in a browser. These headers do not stop a program that is not a browser.
A websocket passes through the proxy. Frame content stays encrypted.

## What this design does not protect

These attacks stay possible. Know them.

- A person with deploy access can deploy old, valid app files. The checks cannot see the age of the files.
- The proxies are open. Any person can use them to send requests to the upstream hosts. These requests use the quota of this deployment. Cloudflare adds a header to each request that tells the upstream which zone sent it. The upstream can thus find this deployment and can block it.
- The second Content-Security-Policy is report-only. The browser reports a violation. The browser does not stop it.
- The upstream sync server can withhold updates. It can also send old versions of items. The encryption detects changed content. It does not detect withheld content.
- Cloudflare terminates TLS. Cloudflare sees all metadata. Cloudflare sees decrypted traffic on both sides.
- A compromised certificate authority defeats TLS. A compromised Cloudflare account defeats all controls here.

## Report a security problem

Use GitHub private vulnerability reporting for this repository.
Open the "Security" tab of the repository. Select "Report a vulnerability".
Do not report a security problem in a public issue.

## The update procedure

New app versions need a new audit. Do the full procedure in [HARDENING.md](HARDENING.md).
Read the diff of `public/` and of `bundle-manifest.json` before you commit.
The diff shows each byte that changed. The commit records what you audited.
