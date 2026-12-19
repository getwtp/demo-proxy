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
  default when nothing else is configured. A `posthouse` relay on your own server is the same wire and
  is what the production section below recommends.
- **The engine is the wasm we already ship.** `wtp.wasm`, `wtls.wasm` and `rewriter.wasm` come from
  their own repositories' releases, pinned by tag and by SHA-256 in `wasm-pins.json`. The build fetches
  only those bytes and fails closed on anything else. Nothing here builds a sibling checkout.

## Gates: what runs where, and when

Seven commands. Four are the gates; two decide the generated coverage page; one is the direct-drive of
the app; the last two go to the public web — once before a release, and once after a deploy to count
what the deployment actually did.

| Command | What it drives | Network | Runs |
|---|---|---|---|
| `npm run test:wire` | the relay's codec, policy and queue — 14 tests, pure bytes | none | CI, every push and pull request |
| `npm run test:gate` | the whole path in a real browser against **origins the gate serves itself on 127.0.0.1**: shell, service worker, `wtp.wasm`, `wtls.wasm`, `rewriter.wasm`, the Worker's 101 and relay | loopback only | CI, every push and pull request |
| `npm run test:mint-gate` | who may mint a token, and what a bare LF in a header field does: a proxied page's `/sw`, `/swx`, `/sw.js` and shell-document clients, then the origin's own copy of the request head | loopback only | CI, every push and pull request |
| `npm run test:accounts` | accounts, sign-in, the mint and the usage ledger: one account per mailbox, a link that works once and revoking what came before, the terms record, the rate limits, the four mint refusals with a positive control each, and every rollup refusal beside its acceptance — on a real SQLite, through the D1 request surface | none | CI, every push and pull request |
| `node test/accounts-workerd.mjs` | the same routes and the same database **under workerd over HTTP**, against a local D1: redemption, the cookie, assent, the mint and a suspension, end to end | none | by hand, when the D1 path changes |
| `npm run test:coverage:sources` | every sentence on the generated coverage page has a source, and the gate rejects a hand-added one | none | CI, every push and pull request |
| `npm run test:coverage:render` | the page's own rendering: row counts, failures, aggregates and the latency figure read from a real browser | none | CI, every push and pull request |
| `npm test` | the wire tests and the browser gate | loopback only | locally, the same thing CI runs |
| `npm run test:sweep` | the 20-check sweep against **seven real public origins** and a real dead one | the public internet | before a release, by hand |
| `npm run test:series` | the same seven origins, **N iterations with a fresh browser each**, against a deployment that is already up: passes, and a block stops the series at the iteration and the page it died on | the public internet | after a deploy, by hand |
| `npm run test:block` | **the shipped worker without the browser**: this repository's own `client/` under a service-worker shim in Node, the pinned `wtp.wasm`/`wtls.wasm`/`rewriter.wasm`, a real WebSocket to the live relay — every ABI call is written to shared memory before it is entered, so a call that never returns is named by the driver's thread after the worker's thread has stopped | the live relay and public origins | by hand, when a block is reported |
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
- a refused connection is a named `connect` surface, and an untrusted TLS chain is a named `tls`
  surface — never a white tab;
- the raw-TCP console carries a destination's bytes, and switching destination with Connect instead of
  Disconnect leaves the new destination's badge and log alone: the superseded session's ending is
  dropped, while a switch to a port the relay refuses still shows the relay's own sentence;
- no uncaught exception in the shell.

**The block harness.** `npm run test:block` exists for one defect: a worker whose JS thread stops inside the translator and never answers again, so the page never loads. A blocked browser thread cannot be paused, evaluated or asked anything, which leaves the browser able to observe the block but not to name it. Here the same `client/sw.js` and `client/wtp.js` run in Node under a `ServiceWorkerGlobalScope` shim — `self`, `clients.matchAll`, `skipWaiting`, a `fetch` that serves `/wasm/*.wasm` from `public/wasm/`, a `WebSocket` that logs every carrier message in and out — against the same relay the deployment uses. `client/wtp.js`'s own crumbs instrument (the one it enables with `?crumbs=1`) writes every ABI call's name into shared memory **before** the call is entered, so the driver can still read the last call when the worker's thread has stopped: a stall of its liveness counter is the block, and the record it writes names the call, the loop's counters and every frame that led there. It checks its wasm against `wasm-pins.json` and refuses anything else, so it drives the bytes this commit would deploy. It is not a browser and does not claim a block rate; `reports/WAYF-172.md` in the Captain's artifacts names what it does not model.

**Recorded wall time.** 44 checks, green. On the development machine (Windows, Chrome headless) the
run takes **14 s** with the `wrangler dev` boot included. In Actions the job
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

**The sweep.** `npm run test:sweep` starts its own `wrangler dev`, drives real Chrome, and checks the
same twenty things against `example.com`, `berkshirehathaway.com`, `wikipedia.org` and a `.invalid`
name. It is a pre-release command on `main`, not a gate: a public origin having a bad afternoon is not
a reason to block a pull request. Its last full run is recorded in
[`client/known-origins.json`](client/known-origins.json) under `checked` — **2026-12-16**, 20/20 — and
that list is the same list the sweep drives.

## Run it locally, no Cloudflare account

```sh
npm install
npm run dev            # builds public/ (verifying the pinned wasm), then wrangler dev
# open http://127.0.0.1:8787/
```

`wrangler dev` runs the Worker, its `connect()` and the static assets on your machine, so the whole
path — shell, service worker, relay, TLS, origin — is exercised without an account.

`npm run dev` builds with `--own-relay`, which is the one way to say "this shell defaults to this
Worker's own `/wtp`". A bare `node build.mjs` is the *deployment* shape and carries the relay from
`wrangler.toml`; the browser gate refuses a build that carries one, rather than dialing a public relay
with fixture ports and failing somewhere confusing.

To point the shell at a **relay of your own** instead of this Worker's `/wtp`, either save it in
Settings → Relay (per browser), or bake it into the build:

```sh
RELAY_URL=wss://relay.example.com/wtp node build.mjs
```

The environment setting overrides `[vars] RELAY_URL` in `wrangler.toml` for that one build, and
whatever it resolves to is baked into the bundle and recorded in the build's stamp. It is never read
by the Worker at request time.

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
| Relay codec, policy and queue | 14/14 tests | `npm run test:wire`, 0.9 s |
| The whole path in a browser, against local fixtures | **44/44 checks, 14 s** | `npm run test:gate`, this machine, 2026-12-18 (boot included) |
| The same path against seven real origins | 20/20 checks | `npm run test:sweep`, this machine, 2026-12-17; the list is `client/known-origins.json` |
| Six outbound sockets per request | **6** | Cloudflare's documented Workers limit, not an estimate. The relay queues the seventh `CONNECT` for up to 15 s and then fails it as `DEST_TIMEOUT`; the browser gate proves the queue drains. |
| Wasm this build ships | `wtp.wasm` 185 KiB, `wtls.wasm` 613 KiB, `rewriter.wasm` 41 KiB | `public/wasm/manifest.json` after a build; the digests are pinned in `wasm-pins.json` |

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

### Path B — the relay is yours (recommended)

The shell is static files and the relay is a WebSocket endpoint anywhere, so the production shape is:

1. Run [`posthouse`](https://github.com/getwtp/posthouse) on your own server, behind a TLS-terminating
   proxy (Caddy or nginx) at `wss://relay.example.com/wtp`.
2. Build the shell with that endpoint as its default:
   `RELAY_URL=wss://relay.example.com/wtp npm run build`
3. Publish `public/` anywhere static — a Worker's static assets, object storage, or the same server.

Why it is the recommendation: it takes the six-socket ceiling out of the picture (that limit is the
Worker's, not the protocol's), it puts rate limiting and origin policy where you already run
infrastructure, and it costs nothing per page. The Worker's `/wtp` route stays in this repository as
the fallback for a deployment with no relay of its own, which is also what makes `npm run dev` work
with no account.

With `RELAY_URL` set, the shell and the service worker both default to it; the Settings drawer still
takes a per-browser override, and "Use this deployment's relay" clears it back to the configured one.
`/api/info` on any relay still describes that relay's own policy.

### Path A — free Workers, measured

One free-plan Worker carries the relay and serves the shell, which is the cheapest possible demo: no
server, no certificate, no DNS. It is plausible because the expensive work is in the browser — TLS 1.3
in `wtls.wasm`, the rewriting in `rewriter.wasm` — and the Worker only relays bytes over one
long-lived WebSocket.

It is **not yet known to fit**, and the free plan's 10 ms CPU per invocation is the reason to check
rather than assume. Run the procedure in "Measured, and not measured" above; if the p95 does not pass,
Path B is the answer. **Status: not measured** — the deployment is live on Path B, so the Worker is not
carrying the relay and this number has not been taken. The procedure is written down so it is one run.

## Deploy

`https://demo.vaultless.dev` is live on **Path B**: this Worker serves the shell and its assets, and the
relay is the `posthouse` on the Nest box at `wss://relay.oliverbigbee.hackclub.app`. The operator runs
one command:

```sh
gh workflow run deploy.yml --repo getwtp/demo-proxy --ref main
```

With the account token in their own shell, the equivalent is
`CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npm run deploy` from a clean checkout of `main`.
Both run `node build.mjs` first, and that build is where the deployment's identity is decided.

### The relay is in version control

`wrangler.toml`, `[vars] RELAY_URL`, is the single setting. `build.mjs` reads it and bakes it into
`sw.js` and `app.js`, so **a deploy from `main` carries the relay without anyone setting a shell
variable** — which is exactly the failure this file now has a guard against, because a deploy that
omitted it shipped the Worker's own `/wtp` while looking correct. `RELAY_URL=... node build.mjs`
overrides it for one build; `--own-relay` asks for the Worker's own `/wtp` on purpose (local dev, the
browser gate).

**A build with no relay is refused**, and so is a deployment whose `/version` reports one. An empty
relay does not fail: it silently serves the Worker's own `/wtp`, a different product at the same
address.

### Every deployment names its commit

`build.mjs` writes the commit, whether the tree was clean and the relay it baked into
`worker/build-stamp.js`, which the Worker answers on `/version` and `/api/info`:

```sh
curl -sS https://demo.vaultless.dev/version
# {"sha":"e3ebe69...","dirty":false,"builtAt":"...","relay":"wss://relay.oliverbigbee.hackclub.app"}
```

The deploy job prints that record before publishing (`scripts/deploy-stamp.mjs`, which refuses a dirty
tree or an empty relay), then reads it back from the live site and fails the job when it disagrees
(`scripts/verify-deploy.mjs`, which also requires the served `/sw.js` to carry the same sha — a Worker
answering the right stamp beside an asset layer from another build is still not the build that was
tested). That single assertion is what a live Worker built from a tree nobody could name cannot
survive.

The check is not decoration, so it is tested failing as well as passing, with no Cloudflare account
involved:

```sh
node --test test/provenance.test.mjs                  # a match passes; a stale sha, a different relay,
                                                     # a dirty build, a foreign /sw.js, a 404 and a build
                                                     # with no relay each fail
node scripts/verify-deploy.mjs --url https://demo.vaultless.dev --sha 0000000000000000000000000000000000000000
# verify-deploy: ... is not the build this job made, after 6 attempt(s).
```

### The relay's policy card is the authority

The demo is two deployments: this Worker, and the relay it carries. `wrangler.toml` pins the Worker's
own `ALLOWED_HOSTS`, but the relay's policy is the relay's, and the relay publishes it as a card
generated from the values its own binary enforces — [the live
card](https://policy.oliverbigbee.hackclub.app/policy) is that page. **The card is the authority, not
our config.** The deploy job reads it before anything is published (`node scripts/policy-gate.mjs`,
also `npm run verify:policy`) and stops the deploy unless the card itself says `hosts.policy:
"allowlist"`, `hosts.source: "configured"`, a non-empty list of exact host names in `hosts.allow`,
`logging.destinations` `"on"`, and a `limits.session_byte_limit` published with a value and a source —
a number of bytes or an explicit `"off"`, never `"unset"`. An unreachable card is a failure, not a
skip: a policy you cannot read is a policy you cannot claim. The rule behind the check is that a flag
which changes policy is enforced or refused by version, never accepted and ignored — the reference
relay at tag `v1.2.0` parses `[port]`, `--allow-private` and `--ports=` and silently ignores
`--allow-hosts`, so a config naming a policy the running binary cannot enforce has to fail the deploy
rather than start the service. A mismatch is not a warning next to a green build; it is a red job.

### What the workflow guarantees

- **Fail closed on the bytes.** `build.mjs` refuses an asset whose SHA-256 or version is not the one in
  `wasm-pins.json`, so a deploy from a commit is the same bytes every time and a replaced upstream
  release is a deliberate commit changing the pin.
- **Fail closed on the relay.** No relay in `wrangler.toml` and none in the environment is a failed
  build, not a fallback.
- **Fail closed on provenance.** A checkout with uncommitted changes fails before the upload
  ("the tree this job deploys is the commit it names"), and a deployment whose `/version` or `/sw.js`
  disagrees with the build fails after it.
- **Fail closed on the relay's own policy.** Before the upload, the relay's published policy card is
  read and must say `hosts.policy: "allowlist"` with `hosts.source: "configured"`. A card that says
  otherwise, a card that cannot be parsed and a card that cannot be reached all stop the deploy.
- **Never deploy without credentials.** If `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
  absent, the job builds, verifies, writes "deploy skipped: no credentials" into the run summary and
  ends green. It never falls back to `wrangler login`, a local profile, or an unauthenticated guess.
- **A pull request gets the preview, not production.** `wrangler deploy --env preview` publishes
  `demo-proxy-preview`, the job reads the stamp back from that URL, and the URL is posted on the PR.

The manual equivalent, for a person with the token in their shell:

```sh
npm install
node scripts/policy-gate.mjs
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npm run deploy
node scripts/verify-deploy.mjs --url https://demo.vaultless.dev
```

The policy read is first because it is a preflight, not an autopsy: a relay whose card does not say
what this demo claims is not made good by a deployment that serves pages. The last line is not optional
politically: it is the only step that proves the bytes on the live site are the bytes you just built.

The demo apps the coverage page lists are not hosted here: both are real and merged, and both run
locally from their own repositories, because neither can live on the Worker's path.

### Still open

1. **The free-plan CPU measurement** for Path A, above. It needs the drive, not a decision.
2. **The repository secrets.** Nothing deploys from CI until `CLOUDFLARE_API_TOKEN` (*Workers Scripts:
   Edit*) and `CLOUDFLARE_ACCOUNT_ID` exist as repository secrets; the workflow says so in the run
   summary instead of failing. `gh secret set CLOUDFLARE_API_TOKEN --repo getwtp/demo-proxy` then
   `... CLOUDFLARE_ACCOUNT_ID`.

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
| Static asset file size | 25 MiB | `wtls.wasm` is 613 KiB. |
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

## Two pages that are not the shell

- **`/landing.html`**, one self-contained file, inline CSS and no script: what the thing is, what it
  does for a reader, the counted result (20 of 20 iterations, 140 of 140 origin visits, 0 blocks) and
  the limits with their numbers, linking the guide, the demo and the relay's policy card. It is served beside the shell rather
  than at `/`, because `/` is the product and `client/_headers` gives it its `COOP` header.
- **`/tcp.html`**, the raw-TCP console: one WTP stream to one destination, and every byte on the page
  is either the destination's or the one you typed. Pick `ssh.github.com:443` and you read an SSH
  version string and its KEXINIT — a socket no web page can open — or `httpbingo.org:80` and type the
  request yourself. The third destination, plaintext IRC, is refused by the relay's port policy and
  the page shows the relay's own code and sentence, which is the point: a refusal is a state, not a
  spinner. Destinations are pinned in `client/tcp-targets.json`, each with the first bytes it actually
  returned; `?target=host:port` and `?relay=wss://…` point the page somewhere else, and the relay's
  policy is still what decides. The checks in `test/gate.mjs` drive a loopback TCP fixture through it
  (greeting, echo, and a port the policy refuses) and `test/tcp-targets.test.mjs` refuses a list entry
  that claims a port the relay does not dial.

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
| `worker/index.js` | The Worker entry: `/wtp` (WebSocket), `/version` and `/api/info` (who it is), `/api/usage` (the relay's signed rollup), `/healthz`, `/sw/` fallback, static assets. |
| `worker/build-stamp.js` | Generated by `build.mjs` and not committed: the commit, its cleanliness and the relay baked into the bundle. What `/version` answers. |
| `worker/relay.js` | The WTP server: dial, pump, flow control, the connection queue, the destination policy. |
| `worker/wire.js` | WTP draft 01 framing, server side. Pure bytes; no sockets. |
| `client/sw.js` | The service worker: `/sw/<url>`, TLS, rewriting, cookie jar, diagnostics, failure pages. |
| `client/{wtp,tls,channel,body,jar,rewrite,request}.js` | The browser's wasm faces and the request path, from `getwtp/wayfarer`'s `browser/`. |
| `client/{head,bind-gate}.js` | What one header field is (one rule for both readers), and which client may be minted for. Pinned to the reference worker, like `jar.js`. |
| `client/_headers` | `Cross-Origin-Opener-Policy: same-origin` on the shell document: the half of the mint gate that the worker cannot enforce by path. |
| `client/{index.html,app.js,style.css}` | The shell. |
| `client/known-origins.json` | The verified origin list, and when it was last checked. |
| `client/landing.html` | The one-page explainer a stranger reads first. |
| `client/{tcp.html,tcp.js,tcp-targets.json}` | The raw-TCP console: the page, its wiring over `wtp.js`, and the pinned destinations with the bytes each returned. |
| `test/tcp-targets.test.mjs` | What the console's destination list may claim: an open entry is on a dialled port and was measured answering; a refused one carries the relay's own code. |
| `wasm-pins.json` | The three wasm assets, pinned by release tag and SHA-256. The build's fail-closed input. |
| `build.mjs` | Verifies and fetches the pinned wasm, bundles the worker and the shell, applies the relay, and stamps the commit it built. |
| `scripts/deploy-config.mjs` | Where the relay comes from: `--own-relay`, `RELAY_URL`, then `wrangler.toml`. No answer is an error. |
| `scripts/deploy-stamp.mjs` | Prints what a deploy is about to publish, and refuses a dirty tree or a build with no relay. |
| `scripts/verify-deploy.mjs` | Reads a deployment's stamp back from `/version` and `/sw.js` and fails on any disagreement. |
| `test/provenance.test.mjs` | Both directions of that check, against a server the test owns: a match passes, every disagreement fails. |
| `test/fixtures.mjs` | The origins the browser gate serves itself, on 127.0.0.1: plain, TLS and refused. |
| `test/gate.mjs` | The CI browser gate: the whole path against those fixtures. Deterministic. |
| `test/mint-gate.mjs` | The mint gate and the bare-LF read, over this repository's own copy, with an origin that keeps the request head it was sent. |
| `worker/accounts.js` | The account store: the SQL, the single-use claim, the rate windows. One account per mailbox. |
| `worker/signin.js` | The four routes: request a link, confirm and spend it, accept the terms, sign out. |
| `worker/session.js` | The `wf_account` cookie: signed, and nothing else — every route re-reads the row. |
| `worker/mail.js` | The one mail transport: one HTTPS request to Resend, and a refusal when its key or sender is absent. |
| `worker/terms.js`, `worker/pages.js` | The terms document with its version, and the pages that render what the deployment is configured with. |
| `migrations/0001_accounts.sql` | The three account tables. Applied with `wrangler d1 migrations apply`. |
| `migrations/0002_usage.sql` | `usage_windows` (what the relay posted) and `usage_ledger` (the durable day the mint reads). |
| `worker/quota.js` | The class table: one copy of the numbers `/api/info` publishes and the mint enforces. |
| `worker/usage.js` | The rollup route: signature, window, replay, and the fold into the day. |
| `test/accounts.test.mjs` | The store on a real SQLite: single use, revocation on issue, expiry, retention, counters. |
| `test/retention.test.mjs` | §5’s windows: the sweep deleting a closed account’s record at the boundary and not a second earlier, the close route’s refusals, and the deploy gate failing when the relay’s card and the terms page disagree. |
| `test/signin.test.mjs` | The routes: the mail, the confirm step, the cookie, assent, and every refusal by name. |
| `test/accounts-workerd.mjs` | The D1 path for real, over HTTP, under workerd. Not in CI: it starts a server and kills it by pid. |
| `test/helpers/d1.mjs` | D1's request surface over `node:sqlite`, so the adapter in `worker/db.js` is what every gate executes. |
| `test/bind-gate.test.mjs` | The same decision at unit level, including the phase for a worker that was never told its shell. |
| `test/e2e.mjs` | The pre-release sweep: the same path against the seven advertised origins. |
| `test/cdp.mjs` | Headless Chrome over the DevTools protocol, no dependencies. |
| `.github/workflows/ci.yml` | Three jobs: `relay-and-build`, `accounts`, and `browser-gate`. |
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

### Accounts and sign-in

Accounts-and-quotas §2. One row per mailbox in D1, a sign-in link that is also the verification, a
record of which terms were accepted and when, and one field that suspends.

| Route | What it does |
|---|---|
| `GET /signin` | The form. One email address. |
| `POST /signin` | Stores a link and mails it. Answers the same page for an address with an account and one without. |
| `GET /signin/<token>` | Shows a confirm button. **Does not spend the link** — a mail scanner fetching it must not sign anyone out of their own mail. |
| `POST /signin/<token>` | Spends the link, proves the address, sets the cookie, sends you to `/terms` if you have not accepted them. |
| `GET /terms` | The terms in force, with the version the mint will check. |
| `POST /terms` | Records acceptance of the version the page showed, with a keyed hash of the address it came from. |
| `POST /signout` | Clears the cookie. |
| `GET /close` | The confirmation page for closing an account. Closes nothing. |
| `POST /close` | Closes the account — `deleted_at`, set once — and clears the cookie. Needs the word `close` typed. |
| `GET /deny-list?exp=…` | The suspended and closed account ids the relay reads, signed with the ticket key. Operator only. |

The session cookie (`wf_account`) is a signed statement of *which account this browser proved* —
`HttpOnly`, `Secure`, `SameSite=Lax`, 30 days — and it deliberately carries nothing else. Every route
that acts on an account re-reads the row, so clearing `email_verified_at`, raising `TERMS_VERSION` or
setting `suspended_at` takes effect on the next request, whatever cookie the browser holds.

**What is stored, and for how long.**

| Table | Columns | Kept |
|---|---|---|
| `accounts` | `account_id`, `email`, `email_verified_at`, `terms_version`, `terms_accepted_at`, `terms_ip_hash`, `suspended_at`, `deleted_at`, `created_at`, `last_signin_at` | Life of the account plus 30 days |
| `usage_ledger` | the day’s total per account | Life of the account plus 30 days |
| `usage_windows` | the relay’s 60 s windows, per account | Seven days |
| `sign_in_links` | SHA-256 of the token, `account_id`, `email`, `issued_at`, `expires_at`, `used_at`, `redeemed_ip_hash`, `revoked_at` | Seven days past expiry, then deleted |
| `counters` | keyed-hashed bucket, window start, count | 24 hours |

The two 30-day windows are code, not a policy sentence: `worker/retention.js` holds both numbers, and
`sweep()` — run daily by the `[triggers] crons` entry in `wrangler.toml` — deletes a closed account’s
row, its link hashes, its usage windows and its ledger once its grace window is over, and deletes
nothing about an account nobody closed. `POST /close` is what starts that clock, and
`test/retention.test.mjs` proves the boundary in both directions. The relay’s own window — one line per
connection, kept 30 days — is that relay’s number and not this Worker’s; `/api/info` publishes it here so
`scripts/verify-deploy.mjs --relay-card` fails a deploy whose terms page and live relay disagree.

No raw address is stored anywhere: `terms_ip_hash` and `redeemed_ip_hash` are HMAC-SHA-256 under
`IP_HASH_KEY`, because an unsalted hash of an IPv4 address is a lookup table away from the address.
The token in the mail is never stored at all — only its hash — so a copy of the database cannot be
turned into a live link. Nothing else is kept about a person: no user agent, no page content.

**Rate limits**, all in D1 so the number is true across isolates rather than true per isolate:

| Bucket | Bound |
|---|---|
| Sign-in requests per mailbox | 3 per hour |
| Sign-in requests per client address | 10 per hour |
| Redemptions per mailbox | 6 per hour |
| Redemptions per client address | 30 per hour |
| Tickets minted per account | 3 per hour |

Refused attempts count against their window, so a flood cannot slide its own. A refusal is a **429**
with `retry-after`, and the page says which limit and how long.

**One mailbox is one account.** `accounts.email` is `UNIQUE` and the insert is `DO NOTHING` on the
conflict, so a second sign-in attempt for an address signs the first account in rather than creating a
second identity. Two mailboxes are two accounts; nothing links them, and account merging is not built.

**Sign-in is the verification.** There is no password, no second factor and no recovery flow: a mailbox
you lose is an account you lose, and the sign-in page says so. A link is single-use (the claim is one
`UPDATE` whose `used_at IS NULL` predicate is read back as a row count, so two racing redemptions cannot
both win), lasts one hour, and is bound to the address it was sent to. Issuing a link **revokes the
previous one**, because two live links is a replay window.

**Suspension** is one field and one action, and there is no admin UI this round. The operator
commands are these three, and nothing else changes:

```sh
# suspend: issuance refuses from the next request, by name (403 account_suspended)
npx wrangler d1 execute wayfarer-accounts --remote   --command "UPDATE accounts SET suspended_at = unixepoch() * 1000 WHERE email = 'someone@example.com'"

# write the list the relay reads, from the relay host, with the key it already holds
# (0600 by default on the temp file, renamed in as 0640 — the group is the unit's to set)
./scripts/deny-list.sh --key /etc/posthouse/ticket.key --out /etc/posthouse/deny.txt

# lift: clear the field and rewrite the list, with no deploy and no relay restart
npx wrangler d1 execute wayfarer-accounts --remote   --command "UPDATE accounts SET suspended_at = NULL WHERE email = 'someone@example.com'"
./scripts/deny-list.sh --key /etc/posthouse/ticket.key --out /etc/posthouse/deny.txt
```

A suspended account can still **sign in**, and lands on a page that says it is suspended and names the
abuse address: the door that closes is the ticket, not the mailbox, and a person whose proxy stopped
working is owed the reason. The cookie is set either way — what refuses is the row, so lifting the
suspension does not also need the browser to sign in again.

Suspension is two halves of one decision (accounts-and-quotas §4): the mint refuses to issue, and the
relay refuses to admit a ticket minted a moment before it. The relay gets its list from this Worker —
see below — so there is one source of truth and no second list to drift from it.

### Revocation: `GET /deny-list`

`GET /deny-list?exp=<unix>` answers the suspended account ids, one per line, sorted, which is exactly
what `posthouse --deny-file` parses. It is signed with the ticket key both halves already hold, so
there is no new secret and the list is not public:

```sh
# on the relay host; scripts/deny-list.sh does this and writes the file atomically
exp=$(( $(date +%s) + 300 ))
key=$(tr -d '\r\n' </etc/posthouse/ticket.key)
sig=$(printf %s "deny.v1.k1.$exp" | openssl dgst -sha256 -hmac "$key" -binary \
        | openssl base64 -A | tr '+/' '-_' | tr -d '=')
curl -fsS -H "x-wayfarer-signature: v1.k1.$sig" "https://demo.vaultless.dev/deny-list?exp=$exp"
```

- The signature is over `deny.v1.<kid>.<exp>`, the same shape as the relay's rollup signature and with a
  purpose prefix of its own, so a signature made for a ticket or a rollup cannot be replayed here.
- `exp` is good for five minutes either side of now: one fetch, one retry, and not a bearer token left
  in a shell history.
- Every refusal is named and carries no account: `401 unsigned`, `401 bad_signature`, `401 unknown_kid`,
  `401 expired`, `401 bad_expiry`, `503 deny_not_configured`, `503 accounts_not_configured`, `405
  method_not_allowed`. An unsigned request learns nothing, not even how many accounts are listed.
- The list is derived from `accounts.suspended_at`, the same column the mint refuses on, so what this
  route publishes and what `/ticket` refuses cannot disagree.
- `scripts/deny-list.sh` writes the file **0640** (`--mode` changes it) with the same rename, because
  the list names the accounts this deployment has suspended and a block list every account on the box
  can read is a leak nobody notices later. The group is the unit's to set; a unit that `chmod`s or
  `chown`s after the rename is consistent with this, not a replacement for it.
- **A live session is not cut by a suspension.** The relay checks the list at admission, so a session
  already carrying streams ends at its ticket's expiry or its session cap — never with its streams
  dropped without a `RESET`. The relay half, including why the immediate kill is deliberately unbuilt,
  is documented in `getwtp/posthouse`'s README under `--deny-file`.

**Bindings.** Named here, values not: `DB` (D1, `migrations_dir = "migrations"`), and the secrets
`TICKET_KEY`, `SESSION_KEY`, `IP_HASH_KEY`, `RESEND_API_KEY` and `MAIL_FROM`. Vars: `TICKET_KID`,
`TICKET_CLASS`, `TERMS_VERSION`, `ABUSE_EMAIL`. The secrets are **deployment values, not code** and are set
with `wrangler secret put` (they name keys and a mailbox, and none of them belongs in this repository).
`ABUSE_EMAIL` is a var and **public on purpose**: it is the address a report goes to, the relay's policy
card publishes the same one, and the sign-in and terms pages name it so a reader never has to read source
to find it. Clearing it is the other honest state — the pages then say nothing rather than name a
placeholder — and both are asserted in `test/signin.test.mjs`. With `DB` absent the
account routes answer 503 `accounts_not_configured`; with `RESEND_API_KEY` or `MAIL_FROM` absent,
`POST /signin` answers 503 `mail_not_configured` and stores nothing. `/api/info` reports
`accounts.configured`, `accounts.missing`, `accounts.mail`, `accounts.mailTransport`,
`accounts.mailMissing` and `accounts.termsVersion`.

Applying the schema and running the gates:

```sh
npx wrangler d1 create wayfarer-accounts           # prints the id for wrangler.toml
npx wrangler d1 migrations apply wayfarer-accounts --remote
node --test test/accounts.test.mjs test/signin.test.mjs test/ticket.test.mjs   # needs Node 24
node test/accounts-workerd.mjs                     # the D1 path, over HTTP, under workerd
```

**Mail is not a stub.** The only transport is Resend, one `POST https://api.resend.com/emails` carrying
the link, with the key in the `Authorization` header — there is no API key in this repository and no
code path that claims to have sent a message it did not. The domain the sender is on has to be verified
in Resend first; the Worker cannot tell you whether it is, and a send from an unverified domain is
refused by the API (a 403 that reaches the visitor as `mail_failed`, with the link withdrawn). Check
before you deploy, with the same key the deployment holds:

```sh
curl -s -H "Authorization: Bearer $RESEND_API_KEY" https://api.resend.com/domains
```

And **"did it arrive" is Resend's answer, not this Worker's**: a 200 from the API means it was accepted
for delivery. `curl -s -H "Authorization: Bearer $RESEND_API_KEY" https://api.resend.com/emails/<id>`
is where the delivery status of one message lives — the Worker does not store the id, so the id comes
from Resend's dashboard or its events list.

### `POST /ticket`: the account ticket the relay verifies

Accounts-and-quotas §1, in two halves that never call each other: this Worker signs a ticket and the
relay verifies it locally, so a relay that cannot reach this Worker is still a relay. It mints for the
signed-in account (§2 above) and refuses, by name in the body, an account that is not signed in (`401
not_signed_in`), not verified (`403 email_not_verified`), has not accepted the terms in force (`403
terms_not_accepted`, with `x-terms-version-required`), or is suspended (`403 account_suspended`). It
always answers `minted: false` and no ticket when it refuses.

```sh
wrangler secret put TICKET_KEY          # the same bytes as the relay's --ticket-key file, 0600
# relay: posthouse --ticket-key=k1:/etc/posthouse/ticket.key ...
curl -XPOST --cookie 'wf_account=v1.…' https://demo.vaultless.dev/ticket
# {"ticket":"v1.k1.acct_9f2c….free.1797…","account":"acct_9f2c…","quota_class":"free",
#  "expires_unix":1797…,"ttl_seconds":600,"minted":true}
```

- The format is `v1.<kid>.<account>.<class>.<exp>.<base64url(hmac_sha256(key, fields))>`, signed with
  `crypto.subtle` so the bundle grows nothing for it. `test/ticket.test.mjs` holds it to the same vector
  as getwtp/posthouse's `tests/ticket.rs`: if either side's encoding moves, one of the two fails.
- `TICKET_KID` (default `k1`) and `TICKET_CLASS` (default `free`) are vars; `TICKET_KEY` is a secret and
  is never echoed, logged or returned. Without it the route answers **503** rather than minting
  something nothing will verify, and `/api/info` says `ticket.configured: false`.
- Three tickets an hour per account and a daily byte budget, both counted in D1 and both refused **at
  issuance** (see "Quotas" below). The relay's own per-session byte limit is still the wall that holds
  against a session run flat out; the ledger is what makes the day.
- A key pasted with a trailing newline works: both halves trim trailing line endings, so the secret the
  Worker holds and the file the relay reads are the same key rather than one that verifies nothing.

### Quotas: the daily ledger and the relay's rollup

Accounts-and-quotas §3, split by what each side can see. The front never sees traffic, so it owns the
numbers that need a durable total; the relay sees every byte, so it owns the ceiling.

| Where | What | Enforced by |
|---|---|---|
| Front, at issuance | the day's byte budget for the account's class | reading `usage_ledger` before minting, refusing `429 quota_exhausted` |
| Front, at issuance | three tickets per account per hour | `counters`, refusing `429 ticket_rate_limited` |
| Relay, at admission | carriers per account, streams per carrier | the relay's `QUOTA_CLASSES`, published on its `/policy` card |
| Relay, per session | bytes inbound before `ERROR`/`THROTTLED` | the same class table, `session_bytes` |

The budgets themselves are in `worker/quota.js` and nowhere else: `/api/info` publishes that table as
`quota` and the mint reads it. `node scripts/verify-deploy.mjs --url … --relay-card
https://policy.oliverbigbee.hackclub.app/policy` compares the live Worker's numbers with the live
relay's, field by field, because a class that means one thing at issuance and another at admission is a
quota nobody can predict.

`free` is **1 GiB a day of both directions** (in plus out — a budget that counted one side is a budget a
download walks around), 2 carriers, 8 streams per carrier, 512 MiB per session, 3 tickets an hour. The
per-session and per-carrier numbers are the relay's, restated on this card so one reading gives the
whole class.

`POST /api/usage` is where the day comes from. The relay posts one signed row per account per 60 s:

```sh
# what the relay sends (posthouse --usage-url=https://demo.vaultless.dev/api/usage, signed with the
# ticket key, so no second secret exists)
curl -XPOST https://demo.vaultless.dev/api/usage \
  -H 'x-wayfarer-signature: v1.k1.<base64url(hmac-sha256(key, "rollup.v1.k1." + body))>' \
  -d '{"account_id":"acct_…","bytes_in":812,"bytes_out":4096,"connects":1,"refusals":0,
       "window_start":1797646800,"window_end":1797646860}'
# {"accepted":true,"account":"acct_…","day":1797638400000,"bytes_today":4908,
#  "budget_bytes":1073741824}
```

It refuses, by name, an **unsigned** body, a **bad_signature**, an **unknown_kid**, a body over
`MAX_BODY`, a **bad_window** (not two seconds, or wider than an hour), an **unknown_account**, and a
**window_replayed** / **window_out_of_order** — the window is the primary key, so a second post for one
window cannot double a day, and an older window cannot arrive after a newer one. Every one of those is
a test in `test/usage.test.mjs`, including the positive control beside it.

**Fail closed.** A ledger that cannot be read refuses the mint (`503 quota_unavailable`) rather than
answering zero: issuing on an unreadable total is issuing without a budget, during exactly the incident
that made the read fail. Windows are kept a week; the ledger is kept for the life of the account.

### Pinned origins

`wrangler.toml` pins `ALLOWED_HOSTS` to the seven origins `client/known-origins.json` advertises, and to
nothing else. The list is the complete set of hosts observed being dialed while all seven were loaded
through this Worker in a fresh browser each: none of those pages fetched a subresource from a host of
its own, so there is no subresource entry to add and no wildcard to widen.

In practice pinning is a posture, not a filter anyone tunes at runtime. Adding an origin later is an
edit to `wrangler.toml` and a redeploy; until that ships, a page that reaches for a host off the list
gets a refusal with a name on it — the relay answers the `CONNECT` with `BLOCKED_BY_POLICY` and
"`<host>` is not on this relay's host list", which the shell renders as that sentence rather than as a
half-loaded page. Check the live list with `curl https://<worker>/api/info`: `policy.hosts` is what the
running Worker believes, not what the repository says.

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
advertised list and out of the pin, so the demo does not offer a page its own relay cannot fetch. This
is a limit of the Workers relay rather than of the proxy: a self-hosted relay such as `posthouse`
(Path B, above) dials from its own network and is not subject to it.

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
