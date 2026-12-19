// The Worker entry: static assets, one WebSocket route, the routes that answer
// who it is (`/version`, `/api/info`), and the account ticket the relay verifies
// (`/ticket`).
//
// `connect()` from `cloudflare:sockets` is the entire server-side network
// stack. TLS is not terminated here — the browser's service worker runs the
// handshake in wtls.wasm — so this process carries bytes it cannot read.

import { connect } from "cloudflare:sockets";

import { database } from "./db.js";

import { BUILD } from "./build-stamp.js";
import { Relay } from "./relay.js";
import { denyList } from "./deny.js";
import { accounts as accountRoutes, state as accountState } from "./signin.js";
import { state as mailState } from "./mail.js";
import { published as quotas } from "./quota.js";
import { published as retentionNumbers, sweep } from "./retention.js";
import { TTL_SECONDS, config, ticket } from "./ticket.js";
import { usage } from "./usage.js";
import { version as termsVersion } from "./terms.js";
import { LIMITS } from "./wire.js";

const NAME = "demo-proxy";
const PROTOCOL = 1;
const CARRIERS = ["websocket"];

function list(value, fallback) {
  const text = String(value ?? "").trim();
  if (text === "") return fallback;
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function policy(env) {
  const ports = list(env.ALLOWED_PORTS, ["443", "80"])
    .map(Number)
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  const hosts = list(env.ALLOWED_HOSTS, []).map((host) => host.toLowerCase());
  // Six is the platform's own ceiling on simultaneous outbound connections.
  const maxStreams = Math.min(Number(env.MAX_STREAMS) || 6, 6);
  const maxConnects = Number(env.MAX_CONNECTS) || 256;
  // Test-only waiver, for the browser gate's loopback fixtures. Never set on a
  // deployment; /api/info reports it so a mistake is visible.
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "1";
  return { ports, hosts, maxStreams, maxConnects, allowPrivate };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/wtp") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("demo-proxy: /wtp carries WTP over a WebSocket\n", {
          status: 426,
          headers: { upgrade: "websocket", connection: "Upgrade" },
        });
      }
      return relay(request, env);
    }

    // The account ticket (accounts-and-quotas.md §1). The relay verifies it
    // locally, so this is the only half that holds the key. It mints for the
    // signed-in account and refuses one that is unverified, un-termsed or
    // suspended (§2).
    if (url.pathname === "/ticket") {
      return ticket(request, env);
    }

    // The relay's signed 60 s usage rollup (accounts-and-quotas.md §3). It is
    // the one route here that a machine calls: the relay posts what it carried,
    // signed with the ticket key, and this folds it into the daily ledger the
    // mint reads. An unsigned post is refused by name.
    if (url.pathname === "/api/usage") {
      return usage(request, env);
    }

    // The account deny list (accounts-and-quotas.md §4). The relay does not call
    // this: it reads a file, and `scripts/deny-list.sh` is what writes it. This
    // is the one place that file can come from, derived from the same
    // `suspended_at` field the mint refuses on, and signed with the ticket key
    // so the list itself is not public.
    if (url.pathname === "/deny-list") {
      return denyList(request, env);
    }

    // Accounts, sign-in and the terms record (accounts-and-quotas.md §2). These
    // are the only pages this Worker renders rather than serves, because they
    // carry what the deployment is configured with.
    if (
      url.pathname === "/signin" ||
      url.pathname.startsWith("/signin/") ||
      url.pathname === "/terms" ||
      url.pathname === "/signout" ||
      url.pathname === "/close"
    ) {
      return accountRoutes(request, env, url);
    }

    // Which commit this Worker is. `build.mjs` stamps it from the tree it
    // bundled, and the deploy job reads it back from the live site and fails when
    // it names a different commit than the one it just built — a stale worker
    // cannot answer this one.
    if (url.pathname === "/version") {
      return Response.json(BUILD, {
        headers: { "access-control-allow-origin": "*", "cache-control": "no-store" },
      });
    }

    if (url.pathname === "/api/info") {
      const rules = policy(env);
      return Response.json(
        {
          name: NAME,
          protocol: PROTOCOL,
          carriers: CARRIERS,
          build: BUILD,
          limits: {
            maxStreams: rules.maxStreams,
            streamWindow: LIMITS.streamWindow,
            sessionWindow: LIMITS.sessionWindow,
            maxFrame: LIMITS.maxFrame,
          },
          // Whether this deployment can mint at all: a ticket route that answers
          // 503 is a misconfiguration, and a reader who cannot see it from here
          // would go looking at the relay.
          // Which kid this Worker mints with, published because the relay
          // refuses an unknown one silently: a mismatch between the two sides is
          // invisible in a refusal, so the card on each side has to agree.
          ticket: { configured: config(env).secret !== "", kid: config(env).kid, ttlSeconds: TTL_SECONDS },
          // §3: the class budgets this Worker enforces at issuance, published
          // from the same table the gate reads (`worker/quota.js`). One value,
          // published and used — a card that quoted a budget from anywhere else
          // would be a number that drifts from the one refusing tickets.
          quota: quotas(env),
          // Whether a person can actually sign in here: the database, the
          // secrets it needs and the mail transport. A deployment that answers 503
          // on /signin says which half is missing here rather than looking like a
          // broken page.
          // §5: what this deployment keeps and for how long, from the one copy
          // of those numbers (`worker/retention.js`). `usage_line_days` is the
          // relay's window, published here so `scripts/verify-deploy.mjs
          // --relay-card` can fail a deploy whose page and relay disagree;
          // `account_grace_days` is this Worker's, and `sweep()` deletes at it.
          retention: retentionNumbers(),
          accounts: {
            configured: accountState(env).ready,
            missing: accountState(env).missing ?? null,
            mail: mailState(env).configured,
            mailTransport: mailState(env).transport,
            mailMissing: mailState(env).missing,
            termsVersion: termsVersion(env),
          },
          policy: {
            ports: rules.ports,
            hosts: rules.hosts,
            hostListPinned: rules.hosts.length > 0,
            allowsPrivateHosts: rules.allowPrivate,
            maxConnects: rules.maxConnects,
          },
        },
        { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } },
      );
    }

    if (url.pathname === "/healthz") {
      return new Response("ok\n", { headers: { "content-type": "text/plain" } });
    }

    // A /sw/ request that reached the network means the service worker was not
    // in control yet — a first visit, a private window, or a browser that
    // dropped it. Say so rather than serving a 404 that looks like a broken app.
    if (url.pathname.startsWith("/sw/")) {
      return new Response(noWorkerPage(), {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const served = await env.ASSETS.fetch(request);
    // The asset layer answers an unknown path with an empty 404 and no content
    // type, and a browser shows that as its own network-error page rather than as
    // a document on this origin. Say what happened instead, in this product's
    // words — the same reason the /sw/ answer above exists.
    if (served.status === 404) {
      return new Response(notFoundPage(url.pathname), {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    return served;
  },

  // §5: the retention the terms page promises, executed. A closed account's
  // record is deleted `ACCOUNT_GRACE_DAYS` after it was closed; this is the cron
  // that does it (`[triggers] crons` in `wrangler.toml`), and it is deliberately
  // the only thing on a schedule: a sweep that ran on a request would let a
  // quiet deployment keep a record forever.
  async scheduled(controller, env) {
    const db = database(env);
    if (!db) {
      console.log("retention: no D1 binding, nothing swept");
      return;
    }
    const now = Number(controller?.scheduledTime ?? Date.now());
    const gone = await sweep(db, now);
    // One line, counts only: an id here would be a record of who was deleted in
    // a log kept longer than the account was.
    console.log(`retention: swept ${JSON.stringify(gone)}`);
  },
};

function notFoundPage(pathname) {
  const shown = pathname.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  return `<!doctype html>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>demo-proxy: nothing at this address</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; margin: 0; display: grid; place-items: center;
         min-height: 100vh; background: Canvas; color: CanvasText; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.15rem; margin: 0 0 .75rem; }
  code { background: color-mix(in srgb, CanvasText 8%, Canvas); padding: .1rem .3rem; border-radius: 4px; }
  a { color: inherit; }
</style>
<main>
  <h1>Nothing is served at this address.</h1>
  <p><code>${shown}</code> is not a page this Worker serves. A proxied page lives under
  <code>/sw/</code>, and the shell is <code>/</code>.</p>
  <p><a href="/">Open the shell</a></p>
</main>`;
}

async function asBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data?.arrayBuffer === "function") return new Uint8Array(await data.arrayBuffer());
  return null;
}

function relay(request, env) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const rules = policy(env);
  const session = new Relay({
    policy: rules,
    // `secureTransport: "off"` is deliberate: the browser terminates TLS in
    // wasm, so a TLS session here would be a second, unrequested handshake.
    dial: (host, port) => connect({ hostname: host, port, secureTransport: "off" }),
    send: (bytes) => {
      try {
        server.send(bytes);
      } catch {
        // The carrier is already gone; `close` reports it.
      }
    },
    close: () => {
      try {
        server.close(1000, "session ended");
      } catch {}
    },
    log: (event, detail) => console.log(event, JSON.stringify(detail)),
  });

  // Workers hands binary messages over as Blobs, so every message is decoded
  // into bytes first. Chained so a slow decode cannot reorder frames.
  let queue = Promise.resolve();
  server.addEventListener("message", (event) => {
    queue = queue.then(async () => {
      const bytes = await asBytes(event.data);
      if (!bytes) {
        session.shutdown();
        return;
      }
      session.accept(bytes);
    });
  });
  server.addEventListener("close", () => session.shutdown());
  server.addEventListener("error", () => session.shutdown());

  session.start();

  // The client asks for the `wayfarer-transport` subprotocol, and a browser
  // discards a 101 that does not echo it. Workers returns the raw swwitch, so
  // the echo is ours to add.
  const requested = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const headers = requested.length ? { "Sec-WebSocket-Protocol": requested[0] } : undefined;
  return new Response(null, { status: 101, webSocket: client, headers });
}

function noWorkerPage() {
  return `<!doctype html>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>demo-proxy: the service worker is not running</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; margin: 0; display: grid; place-items: center;
         min-height: 100vh; background: Canvas; color: CanvasText; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.15rem; margin: 0 0 .75rem; }
  code { background: color-mix(in srgb, CanvasText 8%, Canvas); padding: .1rem .3rem; border-radius: 4px; }
  a { color: inherit; }
</style>
<main>
  <h1>This page needs the service worker, and it is not running.</h1>
  <p>A proxied page is a request under <code>/sw/</code> that only the service
  worker can answer. This one reached the Worker instead, which happens on a
  first visit before the worker has claimed the page, or in a private window
  where service workers are disallowed.</p>
  <p><a href="/">Open the shell again</a> — it registers the worker and waits
  before opening any page.</p>
</main>`;
}
