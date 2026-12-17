# demo-proxy

A browser shell over a [Wayfarer](../wayfarer) WTP relay. Type an address, get a real page: tabs,
back/forward, history, bookmarks, settings and diagnostics, with the proxied page rendered in the main
area.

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
  sw -->|"WTP over one WebSocket"| relay["a WTP relay<br/>this Worker's /wtp, or posthouse behind WSS"]
  relay -->|"TCP connect()"| origin["the origin"]
```

- **The shell** is static assets: `index.html`, `app.js`, `style.css`. It knows nothing about WTP.
- **The service worker** owns the network. It decodes `/sw/<absolute url>`, opens one WTP stream per
  request, runs the TLS 1.3 handshake in `wtls.wasm` for `https://`, rewrites URLs with
  `rewriter.wasm`, and answers with the origin's response. It is bundled into one classic script so it
  also installs on iOS Safari, which still has no module service workers.
- **The relay** carries bytes and nothing else: one TCP connection on one side, WTP over one
  WebSocket on the other. This repository ships a Cloudflare Worker relay at `/wtp`, which is the
  fallback when nothing else is configured, and the deployment this README describes defaults to a
  `posthouse` relay of its own: the same wire, on a server that is not a Worker. `RELAY_URL` is what
  chooses between them, and it is baked in at build time.
- **The engine is the wasm we already ship.** `wtp.wasm`, `wtls.wasm` and `rewriter.wasm` come from
  their own repositories' releases, pinned by tag and by SHA-256 in `wasm-pins.json`. The build fetches
  only those bytes and fails closed on anything else. Nothing here builds a sibling checkout.

## Gates: what runs where, and when

Six commands. Two are the gates; two decide the generated coverage page; one is the direct-drive of
the app; the last is a pre-release sweep of the public web.

| Command | What it drives | Network | Runs |
|---|---|---|---|
| `npm run test:wire` | the relay's codec, policy and queue — 14 tests, pure bytes | none | CI, every push and pull request |
| `npm run test:gate` | the whole path in a real browser against **origins the gate serves itself on 127.0.0.1**: shell, service worker, `wtp.wasm`, `wtls.wasm`, `rewriter.wasm`, the Worker's 101 and relay | loopback only | CI, every push and pull request |
| `npm run test:mint-gate` | who may mint a token, and what a bare LF in a header field does: a proxied page's `/sw`, `/swx`, `/sw.js` and shell-document clients, then the origin's own copy of the request head | loopback only | CI, every push and pull request |
| `npm run test:coverage:sources` | every sentence on the generated coverage page has a source, and the gate rejects a hand-added one | none | CI, every push and pull request |
| `npm run test:coverage:render` | the page's own rendering: row counts, failures, aggregates and the latency figure read from a real browser | none | CI, every push and pull request |
| `npm test` | the wire tests and the browser gate | loopback only | locally, the same thing CI runs |
| `npm run test:sweep` | the 22-check sweep against **seven real public origins**, a dead name and a port the relay does not dial | the public internet | before a release, by hand |
| `npm run test:live` | the **deployed** shell through the **deployed** relay: all seven origins, an unpinned host, a policy refusal and `/api/info` | the public internet | after a deploy, by hand |
| `npm run dev` | `wrangler dev` on 8787, for looking at it | as you use it | when you are working on it |

The browser gate is deterministic because it never leaves the machine: `test/fixtures.mjs` serves the
origins, so there is no DNS to fail, no third-party TLS to expire, no rate limit, and no origin that
can change shape between runs. What it asserts, all of it things a stranger would notice:

- the shell boots on a new tab, and the service worker controls it;
- the Worker's `101` echoes `wayfarer-transport`, or a browser would discard the socket;
- a page renders through the relay, takes its title, and the address bar shows the target;
- a root-absolute link, a CSS `url()` and an image are mapped into `/sw/` and still work when clicked,
  while an external link and a relative one are left exactly as the origin sent them;
- eight subresources through the relay's six-socket ceiling all load, because the relay queues the
  seventh instead of hanging it;
- a streamed body arrives whole and closes its WTP stream, and the next page still gets a socket;
- a POST lands with its body intact and the origin echoes it, a HEAD answers the head alone, and a body
  past 1 MiB is refused with `413 wayfarer: request body over 1048576 bytes`;
- a second tab, back/forward, a reload that restores both tabs, diagnostics with real byte counts, and
  the theme control;
- a refused connection is a named `connect` surface, an untrusted TLS chain is a named `tls`
  surface, and a port outside the relay's policy is a named `policy` surface carrying the relay's own
  `BLOCKED_BY_POLICY` sentence — never a white tab;
- no uncaught exception in the shell.

**Recorded wall time.** 36 checks, green. On the development machine (Windows, Chrome headless) the
run takes **16-18 s** with the `wrangler dev` boot included. In Actions the job
has an 18-minute timeout and each run writes its own wall time into the job summary, so the number is
read from the latest run rather than asserted here. The browser there is the runner image's own
Google Chrome: installing Playwright's chromium with its apt dependencies took ten minutes on this
runner once, which is not a trade a gate that must fit a timeout can make. The cost is that the
browser build follows `ubuntu-latest` rather than this repository's lockfile, so a browser-specific
failure is checked by hand with `CHROME=/path/to/chrome npm run test:gate`.

**What the fixtures do not cover, and where it is covered instead.** A successful TLS 1.3 handshake
with a *trusted* chain, and a third party's own quirks (a real `content-type`, a real redirect, a real
CSP). `wtls.wasm` validates against `webpki-roots`, so a fixture certificate can never be trusted; the
gate proves the handshake runs and rejects a self-signed chain as a named `tls` failure, and the sweep
covers the successful case against real origins. That is the one assertion deliberately left out of
the CI gate.

The self-signed certificate and key in `test/fixtures/` are a **throwaway pair for 127.0.0.1
fixtures**: nothing deployed uses them, no trust store contains them, and they exist only so the gate
can exercise a TLS refusal offline. The key is committed on purpose.

**The sweep.** `npm run test:sweep` starts its own `wrangler dev` on the Worker's own relay, drives
real Chrome, and checks 22 things against the seven advertised origins, a name that does not resolve
and a port the relay does not dial. It is a pre-release command on `main`, not a gate: a public origin
having a bad afternoon is not a reason to block a pull request. Its last full run — **2026-12-17,
22/22**, this machine — is weaker evidence than it looks, because it drives the *Worker's* relay and
not the deployed one; that gap is what `npm run test:live` closes.

**The live gate.** `npm run test:live` drives a deployed shell through whichever relay that deployment
defaults to, so it is the only check that can tell the two relays apart from the outside. Against
[demo.vaultless.dev](https://demo.vaultless.dev) on **2026-12-17** it passed **13/13**: the deployed
service worker controls the shell, the shell names `wss://relay.oliverbigbee.hackclub.app` as the
relay it defaults to, all seven advertised origins render with a title and real byte counts, an
unpinned host (`example.com`) is carried — which the Worker's own pinned route would have refused — a
port no relay here dials is a named `policy` refusal carrying `BLOCKED_BY_POLICY`, and `/api/info`
answers from the Worker's route. It is not a CI gate: it needs the internet and a deployment.

## Run it locally, no Cloudflare account

```sh
npm install
npm run dev            # builds public/ (verifying the pinned wasm), then wrangler dev
# open http://127.0.0.1:8787/
```

`wrangler dev` runs the Worker, its `connect()` and the static assets on your machine, so the whole
path — shell, service worker, relay, TLS, origin — is exercised without an account.

To point the shell at a **relay of your own** instead of this Worker's `/wtp`, either save it in
Settings → Relay (per browser), or bake it into the build:

```sh
RELAY_URL=wss://relay.example.com/wtp npm run build
```

```sh
# a reference relay (getwtp/wayfarer) on 8081, for developing against a local relay
(cd ../wayfarer/relay && npm install && node src/relay.mjs 8081 --allow-private)
```

then set `ws://127.0.0.1:8081` in Settings → Relay. A `posthouse` endpoint works the same way
(`wss://host/wtp`); the shell treats any WTP relay as interchangeable, and only the default endpoint is
this Worker's own.

Screenshots from a gate run land in `test/.out/`.

## Measured, and not measured

The distinction matters more than any adjective in this file.

**Measured, with the number and where it comes from:**

| Fact | Number | Where it comes from |
|---|---|---|
| Relay codec, policy and queue | 18/18 tests | `npm run test:wire` + `node --test test/token.test.mjs`, 0.5 s |
| The whole path in a browser, against local fixtures | **36/36 checks, 16-18 s** | `npm run test:gate`, this machine, 2026-12-17 (boot included) |
| The same path against seven real origins, through the Worker's own relay | 22/22 checks | `npm run test:sweep`, this machine, 2026-12-17; the list is `client/known-origins.json` |
| **The deployed site through the deployed relay** | **13/13 checks** | `npm run test:live` against https://demo.vaultless.dev, this machine, 2026-12-17. Per origin: berkshire 6.0 KiB, gov.uk 86.9 KiB, wikipedia 120.9 KiB, HN 31.5 KiB, web.dev 131.2 KiB, w3schools 248.0 KiB, httpbingo 1.7 KiB down |
| Six outbound sockets per request | **6** | Cloudflare's documented Workers limit, not an estimate. The relay queues the seventh `CONNECT` for up to 15 s and then fails it as `DEST_TIMEOUT`; the browser gate proves the queue drains. This bounds the Worker's fallback route only: the deployed default relay is a `posthouse`. |
| Wasm this build ships | `wtp.wasm` 212,759 B (208 KiB), `wtls.wasm` 629,595 B (615 KiB), `rewriter.wasm` 79,099 B (77 KiB) | `public/wasm/manifest.json` after a build; the digests are pinned in `wasm-pins.json` |

**Not measured, with the procedure.** Worker CPU time on the free plan — and therefore whether this
Worker can stay the relay at all:

- **The number that decides it** is CPU time **per invocation**, against the free plan's **10 ms CPU
  per invocation**. A WebSocket invocation is long-lived: it starts when the socket opens and ends when
  it closes, so CPU accrues across the whole session rather than per page. That is the metric.
- **Drive:** with `ALLOWED_HOSTS` pinned to the seven listed origins, load each of them once through the
  shell in a fresh browser, letting each page's subresources finish, in one continuous relay session.
  Note the start and end of the drive.
- **Read:** Cloudflare dashboard → Workers & Pages → `demo-proxy` → Metrics → *CPU time per request*
  (p50/p95/p99 and max) for the window around the drive, and the same numbers from the GraphQL
  `workersInvocationsAdaptive` dataset (`quantiles.cpuTimeP50/75/99`, `sum.cpuTime`, `count`) if you
  want them as a series. Read *errors* in the same window for `1102` (CPU exceeded).
- **Pass line:** p95 CPU per invocation **at or below 5 ms**, i.e. half the ceiling with headroom, no
  single invocation at 10 ms, and no `1102` in the window. State the measured p95 either way: "fits with
  headroom" means *this* number against *that* ceiling, never a feeling.
- **Also answered by the same run:** whether the free plan holds a long-lived relay at all — watch
  whether the WebSocket invocation is cut off mid-drive and read the invocation's duration and status
  for it.
- **Status: not measured.** The Cloudflare account and its API token do not exist yet, so there is
  nothing to measure. Nothing in this repository is deployed, and no number above is invented. The
  procedure is written down so the measurement is one run when the account exists.

## Production: two paths

Both are supported by the same build; they differ in where the relay runs. **Pick one before
deploying**, because it decides what to measure and what to configure.

### Path B — the relay is yours (what ships)

The shell is static files and the relay is a WebSocket endpoint anywhere, so the production shape is:

1. Run [`posthouse`](https://github.com/getwtp/posthouse) on your own server, behind a TLS-terminating
   proxy (Caddy or nginx) at `wss://relay.example.com/wtp`.
2. Build the shell with that endpoint as its default:
   `RELAY_URL=wss://relay.example.com/wtp npm run build`
3. Publish `public/` anywhere static — a Worker's static assets, object storage, or the same server.

This is the shipped shape: [demo.vaultless.dev](https://demo.vaultless.dev) serves `public/` from a
Worker, and its default relay is `wss://relay.oliverbigbee.hackclub.app`, a `posthouse` built from
release v0.1.4 on its own container. The endpoint is set once, as `RELAY_URL` in
`.github/workflows/deploy.yml`, so a deploy cannot ship a shell whose default relay is a guess.

Why it is the recommendation: it takes the six-socket ceiling out of the picture (that limit is the
Worker's, not the protocol's), it puts rate limiting and origin policy where you already run
infrastructure, and it costs nothing per page. The Worker's `/wtp` route stays in this repository as
the fallback for a deployment with no relay of its own, which is also what makes `npm run dev` work
with no account.

With `RELAY_URL` set, the shell and the service worker both default to it; the Settings drawer still
takes a per-browser override, and "Use this deployment's relay" clears it back to the configured one.

`/api/info` is the Worker's own route and describes the Worker's policy — it is not a property of the
relay the shell uses. A `posthouse` speaks no HTTP at all: a plain `GET` to
`https://relay.oliverbigbee.hackclub.app/api/info` is a socket that closes with an empty reply, and
Caddy in front of it renders that as `502`. The Settings drawer asks the configured relay for
`/api/info` anyway and, when it does not answer but the WTP session is up, says exactly that:
"Session open. This relay does not answer /api/info." Check the Worker's policy with
`curl https://demo.vaultless.dev/api/info`, and the relay's behaviour by loading a page.

### Path A — free Workers, measured

One free-plan Worker carries the relay and serves the shell, which is the cheapest possible demo: no
server, no certificate, no DNS. It is plausible because the expensive work is in the browser — TLS 1.3
in `wtls.wasm`, the rewriting in `rewriter.wasm` — and the Worker only relays bytes over one
long-lived WebSocket.

It is **not yet known to fit**, and the free plan's 10 ms CPU per invocation is the reason to check
rather than assume. Run the procedure in "Measured, and not measured" above. **Status: not measured,
and no longer the gate it was** — Path B shipped, so the free plan's ceiling decides only what the
fallback route could carry, not whether the demo works.

## Deploy

Production is deployed: [demo.vaultless.dev](https://demo.vaultless.dev), from `main`, by the deploy
workflow on every push. The Workers custom domain is the canonical address; the `workers.dev` hostname
stays published as the rollback path.

A push to `main` is the deploy, and the workflow can also be run by hand:

```sh
gh workflow run deploy.yml --repo getwtp/demo-proxy --ref main
```

That runs `.github/workflows/deploy.yml` on `main`: `npm ci`, `node build.mjs` (which verifies the
pinned wasm, fails closed, and bakes in `RELAY_URL`), then `npx wrangler deploy`. The same file deploys
`wrangler deploy --env preview` on a pull request and posts the preview URL on the PR.

What the deploy workflow guarantees:

- **Fail closed on the bytes.** `build.mjs` refuses an asset whose SHA-256 or version is not the one in
  `wasm-pins.json`, so a deploy from a commit is the same bytes every time and a replaced upstream
  release is a deliberate commit changing the pin.
- **One relay endpoint, named once.** `RELAY_URL=wss://relay.oliverbigbee.hackclub.app` is job-level
  `env` in the workflow, so the shell that ships and the service worker that serves it take the same
  endpoint, and a deploy log prints it (`relay wss://…`). Nothing else in the repository sets it.
- **Never deploy without credentials.** If `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
  absent, the job builds, verifies, writes "deploy skipped: no credentials" into the run summary and
  ends green. It never falls back to `wrangler login`, a local profile, or an unauthenticated guess.
- **Nothing else.** No secret is stored in this repository, and nothing here runs `wrangler login`.

The manual equivalent, for a person with the token in their shell:

```sh
npm install
RELAY_URL=wss://relay.oliverbigbee.hackclub.app CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npm run deploy
```

Then check it: `curl https://demo.vaultless.dev/healthz` → `ok`, then `/api/info` for the Worker's own
policy (that route is still the fallback, so it still answers), then open the root URL, confirm the
Settings drawer names the relay this build defaults to, and load a page.

### What Oliver answered

1. **The Cloudflare account and the token.** Done: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
   are repository secrets, and the deploy workflow has run on `main` since 2026-12-17.
2. **Which path — B or A.** **B.** A `posthouse` relay on his own container is the deployment's default
   relay; the free Worker's CPU ceiling is no longer on the critical path.
3. **Pinned or open.** The Worker's `/wtp` fallback stays pinned to the curated origins in
   `wrangler.toml`. The default relay is a `posthouse`, whose policy is a port list (443, 80) and the
   private/link-local refusal — not a host list, because `posthouse` has no such knob. That difference
   is stated in "Pinned origins" below rather than papered over.
4. **The Workers plan.** Free, and it only carries static assets and the fallback route now.

## Worker limits

These are the platform's numbers, as documented by Cloudflare for Workers (checked December 2026), and
what each one means for this app. Nothing in this table is an estimate of our own; where a number has
not been measured against this app, it says so.

| Limit | Value | What it means here |
|---|---|---|
| CPU per invocation | **10 ms free**, 30 s paid, 5 min max | The sharpest free-plan number, and **not measured for this app** — see the procedure above. A Worker WebSocket session is one invocation, so CPU accrues across its life rather than per page. Free-plan 10 ms is why Path B exists. |
| Simultaneous outbound connections | **6 per request** | The other sharp number, and a documented platform fact. One WTP session may hold six origin sockets at once, so `MAX_STREAMS` defaults to 6 and the relay **queues** further `CONNECT`s (15 s, then `DEST_TIMEOUT`) instead of failing them. The browser gate proves eight subresources drain through it. This is the limit Path B removes. |
| Memory | 128 MB per isolate | The relay holds at most a stream window (256 KiB) of unread bytes per stream plus its buffers; six streams is well under 2 MB. Nothing buffers a whole response body in the Worker. The browser service worker holds a request body whole, bounded at 1 MiB, before it opens the stream. |
| Subrequests | 50 free / more on paid | `connect()` sockets count. A page with more than 50 assets can exceed the free allowance; the paid allowance is far above what six sockets can use. |
| Worker size | 64 MiB | We ship 42 KiB of bundled service worker and ~840 KiB of wasm as static assets; nowhere near. |
| Static asset file size | 25 MiB | `wtls.wasm` is 615 KiB. |
| Request duration | No wall-clock limit while a WebSocket is active | A tab can stay open all day. An idle session is closed by the client when the tab unloads, not by the platform. |

Two things follow. First, the six-socket ceiling is why the relay queues rather than refusing: a page
that asks for twelve images should get them in two batches, not six failures. Second, a Worker is not a
relay for many users — that is Path B, and it is why the shell says so in its settings drawer rather
than burying it here.

## Coverage: what loads, and what does not

`client/known-origins.json` is the shell's new-tab list, and every entry in it was loaded through
this shell on 2026-12-16 and read back from the frame (title, text, images). It is seven origins, not
a catalogue:

| Origin | Why it is on the list |
|---|---|
| `berkshirehathaway.com` | a 1990s table layout, no framework |
| `gov.uk` | relative URLs, self-hosted fonts, a strict CSP |
| `wikipedia.org` | session cookies, many root-absolute links |
| `news.ycombinator.com` | a form-post login page, no JavaScript at all |
| `web.dev` | ten subresources, preloads, fonts |
| `w3schools.com` | twenty-eight images and a form |
| `httpbingo.org/forms/post` | a form that posts and echoes |

Two more were on this list and are not any more, because they do not work through a Worker's relay:
`example.com` (the minimal page) and `jsonplaceholder.typicode.com` (a JSON body that never changes).
Both are Cloudflare-proxied, and Cloudflare does not allow a Worker to open outbound TCP to Cloudflare's
own ranges — see "Pinned origins" below. They load through any other relay, and
`client/known-origins.json` keeps them under `notCarriedByAWorkersRelay`, with the addresses and the
failure measured on 2026-12-17, rather than dropping the evidence.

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

## The coverage page

`/coverage.html` is the page a stranger reads before trying: the seven verified origins and the dates
they were read back, the live corpus's `34 of 51` with its run date and provenance, the rewriter's
grammar from the rewriter's own source, what the proxy refuses and why, the platform limits, and an
honest split between what this Worker serves and what runs locally from the demos' repositories.

It is **generated, never hand-written**. `node build.mjs` runs `scripts/coverage.mjs`, which reads
`data/corpus.json`, `data/rewriter.json`, `data/failures.json`, `data/demos.json` and
`client/known-origins.json`, and writes two files: the page and `coverage.sources.json`, a per-claim
map of the text displayed, the source file, the quote, and the date of the run.

Two gates decide it, and both are runnable locally:

```sh
node build.mjs                     # generates public/coverage.html + public/coverage.sources.json
node test/coverage-sources.mjs     # no claim without a source (and the gate rejects a hand-added one)
node test/coverage-render.mjs      # the rendered page against the data (and rejects a mutilated copy)
```

`test/coverage-sources.mjs` walks every statement on the page and fails when one has no map entry,
when the displayed text differs from the map, or when a quote is gone from its source. It also edits
a copy of the page — one sentence added with no source, one claim's text drifted — and fails if the
checker accepts either. `test/coverage-render.mjs` opens the built page in headless Chrome and counts
what a reader sees: seven origin rows, twelve named failures, four refusals, nine rewriter attributes,
and aggregates recomputed from the corpus rows; it lints out a bare millisecond figure and fails if
the same checks pass a page with half its origin rows deleted.

Fresher data makes a fresher page, and the commands are:

```sh
node scripts/import-corpus.mjs ../wayfarer      # recompute from corpus/origins.json + its commit
node scripts/import-rewriter.mjs ../rewriter    # re-read the grammar from src/html.rs and src/css.rs
```

An external source (a sibling repository) is verified against its checkout when one is present, and
recorded with `repo@commit` when it is not, which is how CI stays hermetic without pretending the
quote was checked there.

## The shell, concretely

- Tabs with per-tab title, favicon and close; back/forward/reload/stop; history and bookmarks;
  a new-tab screen with the verified origins and recent history.
- `Ctrl`/`⌘` + `T` (new tab), `W` (close), `L` (address bar), `R` (reload), `Shift+R` (reload and
  reopen the relay session), `D` (bookmark), `,` (settings), `Shift+T` (reopen closed), `1`–`9`
  (switch), `Alt+←/→` (back/forward). Tabs are a real tablist: arrows move, Delete closes.
- Settings is a side drawer, never a modal: the address bar stays usable and in the focus order. It
  names the relay this build defaults to, takes an override, and says in one sentence what the
  Worker's CPU and socket ceilings mean for this endpoint.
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
| `client/{wtp,tls,channel,body,jar,rewrite,request}.js` | The browser's wasm faces and the request path, from `getwtp/wayfarer`'s `browser/`. |
| `client/{head,bind-gate}.js` | What one header field is (one rule for both readers), and which client may be minted for. Pinned to the reference worker, like `jar.js`. |
| `client/_headers` | `Cross-Origin-Opener-Policy: same-origin` on the shell document: the half of the mint gate that the worker cannot enforce by path. |
| `client/{index.html,app.js,style.css}` | The shell. |
| `client/known-origins.json` | The verified origin list, and when it was last checked. |
| `wasm-pins.json` | The three wasm assets, pinned by release tag and SHA-256. The build's fail-closed input. |
| `build.mjs` | Verifies and fetches the pinned wasm, bundles the worker and the shell, applies `RELAY_URL`. |
| `test/fixtures.mjs` | The origins the browser gate serves itself, on 127.0.0.1: plain, TLS and refused. |
| `test/gate.mjs` | The CI browser gate: the whole path against those fixtures. Deterministic. |
| `test/mint-gate.mjs` | The mint gate and the bare-LF read, over this repository's own copy, with an origin that keeps the request head it was sent. |
| `test/bind-gate.test.mjs` | The same decision at unit level, including the phase for a worker that was never told its shell. |
| `test/e2e.mjs` | The pre-release sweep: the same path against the seven advertised origins. |
| `test/cdp.mjs` | Headless Chrome over the DevTools protocol, no dependencies. |
| `.github/workflows/ci.yml` | Two jobs: `relay-and-build`, and `browser-gate`. |
| `.github/workflows/deploy.yml` | Deploy on push, preview on a pull request, skip without credentials. |

## Security and abuse surface

- The relay dials only ports in `ALLOWED_PORTS` (default 443 and 80) and refuses loopback, private,
  link-local, metadata and `.internal`/`.local` names, so it is not a way into the network its operator
  runs on. It does not resolve names itself; the platform does.
  `ALLOW_PRIVATE_HOSTS` waives that refusal for the browser gate's loopback fixtures only; a deployed
  Worker must never set it, and `/api/info` reports it if one does.
- `ALLOWED_HOSTS` pins a deployment to a list (suffix matching, `*.example.com` for a wildcard). A
  public demo should pin it.

### Who may ask for a token

A token binds one origin to one document, and the jar answers under the origin the token names — so a
token somebody else's page did not ask for is that origin's content, with its cookies, handed to a page
the Worker was only carrying. The shell asks for one per page it opens; every other client is refused.

The refusal is by document, not by URL shape: the shell declares its own path when it registers the
worker (`/sw.js?shell=/`), and `client/bind-gate.js` mints only for a top-level client at exactly that
path. A proxied page runs on this origin, so `/sw`, `/swx`, `/sw.js` and `about:blank` are all clients
it can create; none of them is the shell, and each is answered with a phase (`no-shell` when the worker
was never told its shell, `not-the-shell` otherwise) rather than with an origin. `npm run test:mint-gate`
drives those shapes in a real browser and spends whatever comes back.

A path cannot stop the last shape — a proxied page opening the shell itself — so the shell document is
served with `Cross-Origin-Opener-Policy: same-origin` (`client/_headers`). Both halves ship together: a
host that vendors `client/sw.js` without the header has the refusal and not the separation.

### Pinned origins

`wrangler.toml` pins `ALLOWED_HOSTS` to the seven origins `client/known-origins.json` advertises, and to
nothing else. The list is the complete set of hosts observed being dialed while all seven were loaded
through this Worker in a fresh browser each: none of those pages fetched a subresource from a host of
its own, so there is no subresource entry to add and no wildcard to widen.

That pin is the **fallback route's** policy, not the default relay's. The published demo defaults to a
`posthouse`, which has no host-list knob: its policy is `--ports=443,80` plus the refusal to dial
loopback, private, link-local and metadata addresses, so it carries any public host on those two ports
rather than the seven. Both relays refuse the same way and by name — `BLOCKED_BY_POLICY`, with the port
or the host in the sentence — and the sweep checks that refusal through whichever relay the build
names.

In practice pinning is a posture, not a filter anyone tunes at runtime. Adding an origin later is an
edit to `wrangler.toml` and a redeploy; until that ships, a page that reaches for a host off the list
gets a refusal with a name on it — the relay answers the `CONNECT` with `BLOCKED_BY_POLICY` and
"`<host>` is not on this relay's host list", which the shell renders as that sentence rather than as a
half-loaded page. Check the live list with `curl https://demo.vaultless.dev/api/info`: `policy.hosts`
is what the running Worker believes, not what the repository says.

### Destinations a Workers relay cannot carry

A Worker may not open an outbound TCP socket to Cloudflare's own IP ranges, and that is not a setting
this repository can change. Any destination that is Cloudflare-proxied is therefore unreachable from
the relay on `/wtp`, however public it is: `example.com` and `jsonplaceholder.typicode.com` both resolve
to Cloudflare anycast (`104.20.23.154`, `172.66.147.243` and `172.67.167.151`, `104.21.59.19` at the
last check on 2026-12-17), the dial returns a socket, and the first read or write ends it with `Stream
was cancelled`.

That message is not a dial failure, which is why it misleads: it arrives after a successful `connect` —
`wrangler tail` shows the dial logged for that host and no `dial-failed` line — so anyone who chases the
socket finds nothing wrong with it. It is not TLS and not the host list either: `http://example.com/` on
port 80 fails identically with the shell reporting `transport: plain TCP`, and the same page renders
through a local `wrangler dev`, which dials from Node where the block does not exist. That difference
between the two runtimes is what hid it. The shell reports a `connect` failure rather than a policy
refusal because the host list is not what stopped it.

Both entries are kept in `client/known-origins.json` under `notCarriedByAWorkersRelay`, out of the
advertised list and out of the pin, so the fallback does not offer a page it cannot fetch. This is a
limit of the Workers relay rather than of the proxy: a self-hosted relay such as `posthouse` (Path B,
above) dials from its own network and is not subject to it. Through the default relay both pages load
(measured 2026-12-17, `test/sweep` run with `RELAY_URL` pointing at it); they stay off the advertised
list until that list is re-verified as a whole, because the page counts rows and dates and this
repository does not move one without the other.

- There is no authentication. Rate limiting belongs to Cloudflare: a WAF rate-limiting rule on `/wtp`
  per IP, or a Workers rate-limiting binding, is the intended place for it. This app does not pretend
  to have one — and Path B puts that control on your own server, which is one more reason to prefer it.
- The page is not sandboxed from the shell (see "What it is not"). The iframe carries
  `referrerpolicy="no-referrer"` and a sandbox that blocks top navigation, but that is a guard rail,
  not isolation.

## What it is not

- **Not a general-purpose web proxy.** The rewriter maps HTML attributes and CSS `url()`. A URL built
  in JavaScript, a sign-in, a third origin — all of those break, and the pages that break that way are
  named above rather than hidden.
- **Not an anonymity tool.** The relay sees every host you connect to and could log it; this build
  logs dials to `console.log` for exactly that reason, so an operator cannot pretend otherwise.
- **Not isolated.** The proxied page runs on the shell's own origin, because a service worker can only
  answer requests the shell's origin makes. The JavaScript sandbox is v2 work and is not here, so a
  page's scripts can reach the shell's DOM and storage. Do not sign into anything through it.
- **Not WebTransport or UDP.** Workers has no WebTransport server and the browser face has no
  `openUdp`. The carrier is always the WebSocket.

## Licence

AGPL-3.0-only, the same as the rest of getwtp's code, and for the same reason: this is a network
service, and a modified version offered to others over a network should stay open. The protocol and
its vectors remain CC BY 4.0.

The service worker and its wasm faces are derived from `getwtp/wayfarer`'s `browser/` directory; the
relay is derived from `getwtp/wayfarer-webssh`'s Worker relay. Both are AGPL-3.0-only.
