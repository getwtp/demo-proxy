# demo-proxy

A browser shell over a [Wayfarer](../wayfarer) WTP relay, both on one Cloudflare Worker. Type an
address, get a real page: tabs, back/forward, history, bookmarks, settings and diagnostics, with the
proxied page rendered in the main area.

It exists so a stranger can touch the transport in ten seconds instead of reading a protocol
document. It is honest about what it carries — a published list of origins that actually load, and a
named failure surface, never a white tab — because a proxy that lies about one bank login is worse
than one that says what it does.

![the shell on a new tab](docs/screenshots/01-new-tab.png)

|  |  |
|---|---|
| ![Wikipedia through the proxy](docs/screenshots/03-wikipedia.png) | ![settings and diagnostics](docs/screenshots/04-settings.png) |
| ![a page the proxy refused](docs/screenshots/07-failure.png) | ![the phone layout](docs/screenshots/08-phone.png) |

## What runs where

```mermaid
flowchart LR
  subgraph tab["the browser tab"]
    shell["shell<br/>chrome, tabs, history"] -->|"iframe /sw/&lt;url&gt;"| sw["service worker<br/>wtp.wasm, wtls.wasm, rewriter.wasm"]
  end
  sw -->|"WTP over one WebSocket"| worker["Cloudflare Worker<br/>/wtp: WTP relay"]
  worker -->|"cloudflare:sockets connect()"| origin["the origin"]
```

- **The shell** is static assets: `index.html`, `app.js`, `style.css`. It knows nothing about WTP.
- **The service worker** owns the network. It decodes `/sw/<absolute url>`, opens one WTP stream per
  request, runs the TLS 1.3 handshake in `wtls.wasm` for `https://`, rewrites URLs with
  `rewriter.wasm`, and answers with the origin's response. It is bundled into one classic script so it
  also installs on iOS Safari, which still has no module service workers.
- **The Worker** is the relay and nothing else: `connect()` from `cloudflare:sockets` on one side, a
  WebSocket carrying WTP on the other, bytes in the middle. It cannot read a page — for `https://`
  it only ever carries ciphertext.
- **The engine is the wasm we already ship.** `wtp.wasm`, `wtls.wasm` and `rewriter.wasm` come from
  their own repositories' releases, pinned by tag and recorded with a SHA-256 in
  `public/wasm/manifest.json` at build time. Nothing here builds a sibling checkout.

## What it is not

- **Not a general-purpose web proxy.** The rewriter maps HTML attributes and CSS `url()`. A URL built
  in JavaScript, a sign-in, a third origin — all of those break, and the pages that break that way are
  named below rather than hidden.
- **Not an anonymity tool.** The Worker sees every host you connect to and could log it; this build
  logs dials to `console.log` for exactly that reason, so an operator cannot pretend otherwise.
- **Not isolated.** The proxied page runs on the shell's own origin, because a service worker can only
  answer requests the shell's origin makes. The JavaScript sandbox is v2 work and is not here, so a
  page's scripts can reach the shell's DOM and storage. Do not sign into anything through it.
- **Not posthouse.** The production relay is a Rust server. This is the Worker relay from
  [getwtp/wayfarer-webssh](../wayfarer-webssh) — right for a single small app or a fallback endpoint,
  wrong for many users: one Worker request holds at most six outbound sockets.
- **Not WebTransport or UDP.** Workers has no WebTransport server and the browser face has no
  `openUdp`. The carrier is always the WebSocket.

## Run it locally, no Cloudflare account

```sh
npm install
npm run dev            # builds public/ (fetches the pinned wasm), then wrangler dev
# open http://127.0.0.1:8787/
```

`wrangler dev` runs the Worker, its `connect()` and the static assets on your machine, so the whole
path — shell, service worker, relay, TLS, origin — is exercised without an account.

To develop against a **local relay** instead of the Worker's `/wtp`:

```sh
# a reference relay (getwtp/wayfarer) on 8081
(cd ../wayfarer/relay && npm install && node src/relay.mjs 8081 --allow-private)
```

then open Settings → Relay and set `ws://127.0.0.1:8081`. A `posthouse` endpoint works the same way
(`ws://host:port/wtp`); the shell treats any WTP relay as interchangeable, and only the default
endpoint is this Worker's own.

```sh
npm test               # wire + policy tests, then the browser gate (needs Chrome or Edge)
npm run test:wire      # just the relay's codec and policy
BASE=http://127.0.0.1:8787 npm run test:e2e   # against a server you already started
```

The browser gate starts its own `wrangler dev` on port 8790, drives real Chrome over the DevTools
protocol, and writes screenshots to `test/.out/`. Twenty checks: a page renders, the tab takes its
title, back and forward work, a second tab loads another origin, a reload restores both tabs and the
active one, diagnostics carry real byte counts, the theme applies, more pages than the relay has
sockets still load, a dead origin shows a named failure, the phone layout renders, and no uncaught
exception is left in the shell.

## Deploy

One command, after a one-time setup:

```sh
npx wrangler login          # or set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
npm install
npm run deploy
```

The deploy checklist, exactly:

1. **A Cloudflare account with Workers enabled.** This is built for **Workers Paid**: the free plan
   allows 10 ms of CPU per request, and a TLS handshake plus a wasm client does not reliably fit in
   that. Paid gives 30 s of CPU per request by default and 10,000 subrequests. I have not measured
   free-plan CPU, so I will not claim it fails — I claim it is not the plan this was written for.
2. **One of:** `wrangler login` (opens a browser), or `CLOUDFLARE_API_TOKEN` with *Workers Scripts:
   Edit* (add *Workers Routes: Edit* if you want a custom domain, and *Account Settings: Read* if you
   pass `account_id` explicitly). Put the account id in `wrangler.toml` under `account_id`, or let
   wrangler infer it from the logged-in account.
3. **`npm run deploy`.** It builds `public/` — fetching the three pinned wasm assets and recording
   their digests — then uploads the Worker and the assets. First deploy takes about a minute.
4. **Check it:** `curl https://<name>.<subdomain>.workers.dev/healthz` → `ok`, then
   `curl .../api/info` → the relay's policy, then open the root URL and load `example.com`.
5. **Optional:** a custom domain, via `routes = [{ pattern = "proxy.example.com", custom_domain =
   true }]` in `wrangler.toml` (the zone must be in the same account), and `ALLOWED_HOSTS` to pin the
   deployment to the origins the shell advertises.

There is no database, no KV, no Durable Object and no secret in this deployment. Nothing to migrate,
nothing to rotate.

## What the Worker limits actually cost

These are the platform's numbers, from Cloudflare's own limits page, and what each one does to this
app:

| Limit | Value | What it costs us |
|---|---|---|
| CPU per request | 10 ms free / 30 s paid (5 min max) | Per **request**: a Worker WebSocket session lasts as long as the tab and is not a series of invocations, so the clock that matters is CPU inside frame handling, which is a few hundred microseconds per frame. The plan that matters is the free plan's 10 ms, which a TLS handshake can exceed. |
| Simultaneous outbound connections | **6 per request** | The sharpest limit. One WTP session may hold six origin sockets at once, so `MAX_STREAMS` defaults to 6 and the relay **queues** further `CONNECT`s (15 s, then `DEST_TIMEOUT`) instead of failing them. The browser's own pool is six over HTTP/1.1 and far higher over HTTP/2, so this is the real ceiling on a page with many assets. |
| Memory | 128 MB per isolate | The relay holds at most a stream window (256 KiB) of unread bytes per stream plus its buffers; six streams is well under 2 MB. Nothing buffers a body in the Worker. |
| Subrequests | 50 free / 10,000 paid | `connect()` sockets count. A page with more than 50 assets can exceed the free allowance; the paid allowance is far above what six sockets can use. |
| Worker size | 64 MiB | We ship 42 KiB of bundled service worker and ~840 KiB of wasm as static assets; nowhere near. |
| Static asset file size | 25 MiB | `wtls.wasm` is 613 KiB. |
| Request duration | No wall-clock limit while a WebSocket is active | A tab can stay open all day. An idle session is closed by the client when the tab unloads, not by the platform. |

Two things follow. First, the six-socket ceiling is why the relay queues rather than refusing: a page
that asks for twelve images should get them in two batches, not six failures. Second, a Worker is not
a relay for many users — for that, run `posthouse` and point the shell's settings at it.

## Coverage: what loads, and what does not

`client/known-origins.json` is the shell's new-tab list, and every entry in it was loaded through
this shell on 2026-12-16 and read back from the frame (title, text, images). It is nine origins, not
a catalogue:

| Origin | Why it is on the list |
|---|---|
| `example.com` | the minimal page: nothing else to blame |
| `berkshirehathaway.com` | a 1990s table layout, no framework |
| `gov.uk` | relative URLs, self-hosted fonts, a strict CSP |
| `wikipedia.org` | session cookies, many root-absolute links |
| `news.ycombinator.com` | a form-post login page, no JavaScript at all |
| `web.dev` | ten subresources, preloads, fonts |
| `w3schools.com` | twenty-eight images and a form |
| `httpbingo.org/forms/post` | a form that posts and echoes |
| `jsonplaceholder.typicode.com` | a JSON body that never changes |

**Checked on 2026-12-16 and not on the list**, because they do not work here yet:

- `developer.mozilla.org`, `bbc.com/news`, `scotthelme.co.uk` — the page navigates itself with a
  JavaScript-built URL, leaves `/sw/`, and becomes a cross-origin document the shell can no longer
  read. This is the JS-string gap, and it is the one that will keep the list short until the sandbox
  lands. BBC additionally throws client-side because its Next.js app cannot resolve what it fetched.
- `squoosh.app`, `webglreport.com`, `hlsjs.video-dev.org`, `shaka-project.github.io` — the TLS 1.3
  handshake from `wtls.wasm` is refused by these origins, and the shell says so with a `tls` failure
  page rather than an empty tab. Media demos need MSE over many small range requests, so they are
  also the case the six-socket ceiling treats worst.
- `github.com`, `accounts.google.com` — CAPTCHA, WebAuthn and sign-in are refused on purpose.

The address bar still takes any URL. A page that fails gets a surface that names the phase the failure
came from — `relay`, `tls`, `connect`, `body` or `address` — with the relay's own reason, the target,
and the transport, so a reader can tell a broken delegate from a broken page.

## The shell, concretely

- Tabs with per-tab title, favicon and close; back/forward/reload/stop; history and bookmarks;
  a new-tab screen with the verified origins and recent history.
- `Ctrl`/`⌘` + `T` (new tab), `W` (close), `L` (address bar), `R` (reload), `Shift+R` (reload and
  reopen the relay session), `D` (bookmark), `,` (settings), `Shift+T` (reopen closed), `1`–`9`
  (switch), `Alt+←/→` (back/forward). Tabs are a real tablist: arrows move, Delete closes.
- Settings is a side drawer, never a modal: the address bar stays usable and in the focus order.
- Diagnostics show the carrier, the protocol version, the status, bytes up and down, connect time,
  first byte, completion and what the rewriter did, for the current page. The numbers come from the
  service worker's own accounting, not from a guess.
- History, bookmarks, open tabs and settings live in IndexedDB under `demo-proxy`; the relay endpoint
  lives in `demo-proxy-config` so the worker can read it before the page exists. A reload restores the
  session, including which tab was active.
- Light and dark, the system setting by default, and a phone layout below 720 px.
- The shell is interactive before any wasm loads: the wasm is fetched inside the service worker, on
  the first proxied request, not on boot.

## Layout

| Path | What |
|---|---|
| `worker/index.js` | The Worker entry: `/wtp` (WebSocket), `/api/info`, `/healthz`, `/sw/` fallback, static assets. |
| `worker/relay.js` | The WTP server: dial, pump, flow control, the connection queue, the destination policy. |
| `worker/wire.js` | WTP draft 01 framing, server side. Pure bytes; no sockets. |
| `client/sw.js` | The service worker: `/sw/<url>`, TLS, rewriting, cookie jar, diagnostics, failure pages. |
| `client/{wtp,tls,channel,body,jar,rewrite}.js` | The browser's wasm faces and the request path, from `getwtp/wayfarer`'s `browser/`. |
| `client/{index.html,app.js,style.css}` | The shell. |
| `client/known-origins.json` | The verified origin list. |
| `build.mjs` | Fetches the pinned wasm, bundles the service worker, copies the shell into `public/`. |
| `test/wire.test.mjs` | Codec, policy and queue tests. `node --test`. |
| `test/e2e.mjs` | The browser gate, with screenshots. |
| `test/cdp.mjs` | Headless Chrome over the DevTools protocol, no dependencies. |

## Security and abuse surface

- The relay dials only ports in `ALLOWED_PORTS` (default 443 and 80) and refuses loopback, private,
  link-local, metadata and `.internal`/`.local` names, so it is not a way into the network its operator
  runs on. It does not resolve names itself; the platform does.
- `ALLOWED_HOSTS` pins a deployment to a list (suffix matching, `*.example.com` for a wildcard). A
  public demo should pin it.
- There is no authentication. Rate limiting belongs to Cloudflare: a WAF rate-limiting rule on `/wtp`
  per IP, or a Workers rate-limiting binding, is the intended place for it. This app does not pretend
  to have one.
- The page is not sandboxed from the shell (see "What it is not"). The iframe carries
  `referrerpolicy="no-referrer"` and a sandbox that blocks top navigation, but that is a guard rail,
  not isolation.

## Licence

AGPL-3.0-only, the same as the rest of getwtp's code, and for the same reason: this is a network
service, and a modified version offered to others over a network should stay open. The protocol and
its vectors remain CC BY 4.0.

The service worker and its wasm faces are derived from `getwtp/wayfarer`'s `browser/` directory; the
relay is derived from `getwtp/wayfarer-webssh`'s Worker relay. Both are AGPL-3.0-only.
