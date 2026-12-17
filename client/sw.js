// The service worker: the browser's side of the proxy, and the only place that
// owns the network.
//
// A request under /sw/<token>/<target> is decoded back to a target the token is
// bound to, carried over a WTP stream through the relay — raw for http://,
// wrapped in TLS 1.3 from wtls.wasm for https:// — and answered with the
// origin's response. Nothing in this file reads a page: the URLs that point at
// the target are mapped instead of copied, and the shell owns the chrome, the
// history and the address bar.
//
// Two things here are not in wayfarer's reference worker, and both exist because
// this one is a product: a relay endpoint the shell can change at runtime, and
// diagnostics — bytes and timings per request — posted back to the shell so the
// settings pane can say what actually happened.

import { RelaySession } from "./wtp.js";
import { decoderFor, bodyType, readBody, concatAll } from "./body.js";
import { createJar } from "./jar.js";
import { plainChannel, secureChannel } from "./channel.js";
import { PREFIX, mapUrl, mapRefresh, mapBody } from "./rewrite.js";
import { BIND, BOUND, TTL_MS, createTokens } from "./token.js";
import { targetFor, refusal } from "./proxy-url.js";
import { findHeadEnd, headLines, isFieldValue } from "./head.js";
import { mayMint } from "./bind-gate.js";
import { REQUEST_CAP, HOP_BY_HOP, isCarryable, notCarried, tooLarge, readRequest, requestHead } from "./request.js";

const BUILD = "0.1.0";
// build.mjs replaces __RELAY_URL__ from RELAY_URL; empty means this Worker's
// own /wtp route, which is the fallback for a deployment with no relay of its
// own (see README, "Production: two paths").
const RELAY_URL = typeof __RELAY_URL__ === "string" ? __RELAY_URL__ : "";
const DEFAULT_RELAY = RELAY_URL || `${self.location.protocol === "https:" ? "wss:" : "ws:"}//${self.location.host}/wtp`;

const encoder = new TextEncoder();
const jar = createJar();
const tokens = createTokens();

let config = { relay: DEFAULT_RELAY };
const configReady = loadConfig();
let session = null;
let sessionRelay = null;
let sequence = 0;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "config") {
    event.waitUntil(applyConfig(data, event.source));
    return;
  }
  if (data.type === "reconnect") {
    resetSession();
    event.source?.postMessage(statusMessage());
    return;
  }
  if (data.type === "status") {
    event.source?.postMessage(statusMessage());
  }
  if (data.type === BIND) {
    const answer = bindOrigin(event.source, data.target ?? data.origin, data.ttl);
    const port = event.ports && event.ports[0];
    if (port) port.postMessage(answer);
    else event.source?.postMessage(answer);
  }
});

// Only the shell asks. A proxied page shares this origin and can create `/sw` and
// `/swx` clients — neither of them under /sw/ — so "not under the prefix" is not
// an identity: bind-gate.js decides which document is the shell, and answers with
// a phase rather than a yes.
function bindOrigin(source, target, ttl) {
  const gate = mayMint(source, self.location.href);
  if (!gate.ok) return { type: BOUND, ok: false, reason: gate.phase };
  let wanted;
  try {
    wanted = new URL(String(target));
  } catch {
    return { type: BOUND, ok: false, reason: "bad-origin" };
  }
  if (wanted.protocol !== "http:" && wanted.protocol !== "https:") {
    return { type: BOUND, ok: false, reason: "bad-origin" };
  }
  // A shell may ask for a shorter window than the default — that is how the
  // expiry answer is reachable in a test instead of an hour later. It can only
  // shorten its own token, and it cannot ask at all from under /sw/.
  const minted = tokens.mint(wanted, Number.isFinite(ttl) ? Math.max(1000, Math.min(ttl, TTL_MS)) : undefined);
  return {
    type: BOUND,
    ok: true,
    token: minted.token,
    origin: minted.origin,
    expires: minted.expires,
  };
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(PREFIX)) return;
  // A handler that throws is a network error to the page, and a network error
  // is the one failure this shell refuses to show: it says nothing. Answer with
  // the reason instead, in the same surface a failed page uses.
  event.respondWith(
    proxy(event.request).catch((error) =>
      failure("relay", `the service worker itself failed: ${error?.stack ?? error}`, null),
    ),
  );
});

// ---- configuration and diagnostics -----------------------------------------

function normalizeRelay(value) {
  const text = String(value ?? "").trim();
  if (text === "") return null;
  try {
    const url = new URL(text);
    if (url.protocol === "http:") url.protocol = "ws:";
    if (url.protocol === "https:") url.protocol = "wss:";
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.toString();
  } catch {}
  return null;
}

async function applyConfig(data, source) {
  const next = normalizeRelay(data.relay) ?? DEFAULT_RELAY;
  if (next !== config.relay) {
    config.relay = next;
    resetSession();
  }
  await saveConfig();
  source?.postMessage(statusMessage());
}

function statusMessage() {
  return {
    type: "status",
    build: BUILD,
    relay: config.relay,
    defaultRelay: DEFAULT_RELAY,
    connected: Boolean(session?.connecting) && !session?.closed,
    arrived: Boolean(session?.core) && !session?.closed,
  };
}

function resetSession() {
  try {
    session?.close();
  } catch {}
  session = null;
  sessionRelay = null;
}

function getSession() {
  if (!session || sessionRelay !== config.relay) {
    session = new RelaySession(config.relay);
    sessionRelay = config.relay;
  }
  return session;
}

async function report(entry, final) {
  try {
    const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
    for (const client of clients) client.postMessage({ type: "stats", final, entry });
  } catch {}
}

function openDatabase() {
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open("demo-proxy-config", 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => request.result.createObjectStore("config");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

async function loadConfig() {
  const db = await openDatabase();
  if (!db) return;
  await new Promise((resolve) => {
    const tx = db.transaction("config", "readonly");
    const get = tx.objectStore("config").get("shell");
    get.onsuccess = () => {
      const relay = normalizeRelay(get.result?.relay);
      if (relay) config.relay = relay;
      resolve();
    };
    get.onerror = () => resolve();
  });
  db.close();
}

async function saveConfig() {
  const db = await openDatabase();
  if (!db) return;
  await new Promise((resolve) => {
    if (!db.objectStoreNames.contains("config")) {
      db.close();
      resolve();
      return;
    }
    const tx = db.transaction("config", "readwrite");
    tx.objectStore("config").put({ relay: config.relay }, "shell");
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });
  db.close();
}

// ---- the proxy itself -------------------------------------------------------

async function proxy(request) {
  await configReady;
  const url = new URL(request.url);
  const parsed = targetFor(url.pathname, url.search, tokens);
  if (!parsed.ok) {
    if (parsed.phase === "bad-url") return failure("address", "That is not a URL this shell can proxy.", null);
    if (parsed.phase === "bad-scheme") {
      return failure("address", `${parsed.scheme} is not a scheme this proxy carries.`, null);
    }
    if (parsed.phase !== "outside") return refusal(parsed.phase);
    return failure("address", "That is not a URL this shell can proxy.", null);
  }
  const { target, prefix, token } = parsed;
  if (!isCarryable(request.method)) return notCarried(request.method);
  // Where the document is, for the URLs it leaves relative. Only a navigation
  // moves it.
  if (request.mode === "navigate") tokens.navigate(token, target);

  const secure = target.protocol === "https:";
  const port = Number(target.port || (secure ? 443 : 80));
  const id = `${Date.now().toString(36)}-${++sequence}`;
  const started = performance.now();
  const counters = { bytesOut: 0, bytesIn: 0, rewrite: null };
  let phase = "relay";
  let stream = 0;
  let channel = null;

  const entry = () => ({
    id,
    target: target.href,
    origin: target.origin,
    relay: config.relay,
    carrier: "websocket",
    secure,
    bytesOut: counters.bytesOut,
    bytesIn: counters.bytesIn,
    rewrite: counters.rewrite,
    connectMs: null,
    firstByteMs: null,
    totalMs: Math.round(performance.now() - started),
    status: null,
    error: null,
  });

  // A body is held whole and bounded before a stream is opened, so an origin
  // never sees a request whose length the worker cannot honour. Read a clone,
  // not the request itself: a browser that re-issues a POST to follow a 307
  // re-sends the request it handed the worker, and WebKit will not re-send a
  // body whose stream this code has already read.
  const carried =
    request.method === "GET" || request.method === "HEAD"
      ? { bytes: null, tooLarge: false }
      : await readRequest(request.clone());
  if (carried.tooLarge) return tooLarge(REQUEST_CAP);

  try {
    const ready = getSession();
    await ready.ready();
    stream = ready.open(target.hostname, port);
    phase = secure ? "tls" : "connect";
    channel = secure ? await secureChannel(ready, stream, target.hostname) : plainChannel(ready, stream);
  } catch (err) {
    // A dial the relay refused during the TLS handshake is a connection
    // failure, not a TLS one: name the phase by what actually went wrong.
    const peer = stream && session ? session.peerError(stream) : null;
    const failedPhase = refusedByRelay(peer) ? "policy" : dialFailure(peer) ? "connect" : phase;
    const reason = describe(err, failedPhase, session, stream);
    report({ ...entry(), error: reason }, true);
    return failure(failedPhase, reason, target, secure, config.relay);
  }

  const counted = {
    secure: channel.secure,
    write(bytes) {
      counters.bytesOut += bytes.length;
      return channel.write(bytes);
    },
    read() {
      return channel.read().then((bytes) => {
        counters.bytesIn += bytes.length;
        return bytes;
      });
    },
    close: () => channel.close(),
  };

  try {
    const body = carried.bytes ?? new Uint8Array(0);
    const head = requestHead(request, target, {
      // The jar answers for the origin the token is bound to — which is this
      // target's origin only because the check above said so.
      cookie: jar.headerFor(target.origin, target.pathname),
      length: body.length,
      userAgent: `wayfarer-demo-proxy/${BUILD}`,
    });
    await counted.write(encoder.encode(head));
    if (body.length > 0) await counted.write(body);
    const { status, statusText, headers, framing, cookies, first } = await readHead(counted, target, prefix);
    jar.store(target.origin, cookies);
    const connectMs = Math.round(performance.now() - started);
    const firstByteMs = Math.round(performance.now() - started);

    // A HEAD response is the head it just read and nothing else: closing here
    // is what keeps the origin from holding a stream open for a body no page
    // asked for.
    if (request.method === "HEAD") {
      counted.close();
      report({ ...entry(), status, connectMs, firstByteMs }, true);
      return new Response(null, { status, statusText, headers });
    }

    if (status === 204 || status === 304) {
      counted.close();
      const done = { ...entry(), status, connectMs, firstByteMs: connectMs, totalMs: connectMs };
      report(done, true);
      return new Response(null, { status, statusText });
    }

    const type = status === 200 ? bodyType(headers) : null;
    if (type) {
      const body = await readBody(counted, framing, first);
      if (body.done) {
        const rewriteStart = performance.now();
        const mapped = await mapBody(type, concatAll(body.queue), target, prefix).catch((err) => {
          console.warn(`${target}: ${err.message}`);
          counters.rewrite = `skipped: ${err.message}`;
          return null;
        });
        if (mapped) {
          counters.rewrite = `${type} ${Math.round(performance.now() - rewriteStart)} ms`;
          // The body is whole and ours: the stream has nothing left to carry,
          // and a stream left open holds one of the six sockets the relay may
          // have. Six pages of that and the seventh waits forever.
          counted.close();
          headers.delete("etag");
          headers.delete("content-md5");
          headers.set("content-length", String(mapped.length));
          const now = performance.now();
          const done = {
            ...entry(),
            status,
            connectMs,
            firstByteMs,
            totalMs: Math.round(now - started),
          };
          report(done, true);
          return new Response(mapped, { status, statusText, headers });
        }
        if (counters.rewrite === null) counters.rewrite = `${type}: no URLs to map`;
      }
      const described = { ...entry(), status, connectMs, firstByteMs };
      report(described, false);
      return new Response(
        streamBody(counted, framing, first, body, () =>
          report({ ...entry(), status, connectMs, firstByteMs }, true),
        ),
        { status, statusText, headers },
      );
    }

    const described = { ...entry(), status, connectMs, firstByteMs };
    report(described, false);
    return new Response(
      streamBody(counted, framing, first, null, () => report({ ...entry(), status, connectMs, firstByteMs }, true)),
      { status, statusText, headers },
    );
  } catch (err) {
    // A stream the relay reset is a dialling failure wearing a body error's
    // clothes: say which destination was refused rather than "the page stopped".
    // A refusal the relay made by policy is neither — nothing reached the
    // origin, and "the page stopped part-way" would be a lie about where.
    const peer = session?.peerError(stream) ?? null;
    const failurePhase = refusedByRelay(peer) ? "policy" : dialFailure(peer) ? "connect" : "body";
    const reason = describe(err, failurePhase, session, stream);
    counted.close();
    report({ ...entry(), error: reason }, true);
    return failure(failurePhase, reason, target, secure, config.relay);
  }
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function readHead(channel, target, prefix) {
  let buf = new Uint8Array(0);
  for (;;) {
    const chunk = await channel.read();
    if (chunk.length === 0) throw new Error("the origin ended the stream before the response headers");
    buf = concat(buf, chunk);
    const end = findHeadEnd(buf);
    if (end) {
      const text = new TextDecoder("latin1").decode(buf.subarray(0, end.at));
      return { ...parseHead(text, target, prefix), first: buf.subarray(end.at + end.skip) };
    }
    if (buf.length > 65_536) throw new Error("the response headers were larger than 64 KiB");
  }
}

function parseHead(text, target, prefix) {
  const lines = headLines(text);
  const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
  if (!m) throw new Error("the origin's status line was not HTTP/1.x");
  const status = Number(m[1]);
  const statusText = m[2] ?? "";
  const headers = new Headers();
  const framing = { chunked: false, contentLength: null };
  const cookies = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    // A field whose value carries a control byte has no meaning this worker can
    // carry: it is a line terminator somewhere, so it is dropped rather than
    // passed on in a shape the next hop reads differently.
    if (!isFieldValue(name) || !isFieldValue(value)) continue;
    if (name === "set-cookie") {
      cookies.push(value);
      continue;
    }
    if (name === "transfer-encoding" && value.toLowerCase().includes("chunked")) framing.chunked = true;
    if (name === "content-length" && /^\d+$/.test(value)) framing.contentLength = Number(value);
    if (HOP_BY_HOP.has(name)) continue;
    headers.append(name, value);
  }
  const location = headers.get("location");
  if (location !== null) headers.set("location", mapUrl(location, target, prefix));
  const refresh = headers.get("refresh");
  if (refresh !== null) headers.set("refresh", mapRefresh(refresh, target, prefix));
  return { status, statusText, headers, framing, cookies };
}

function streamBody(channel, framing, first, pre, onDone) {
  const decoder = pre ? pre.decoder : decoderFor(framing);
  const queue = pre ? pre.queue : [];
  let done = pre ? pre.done : false;

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    done = true;
    try {
      channel.close();
    } catch {}
    onDone?.();
  };
  const pushRaw = (bytes) => {
    if (done || bytes.length === 0) return;
    const r = decoder.push(bytes);
    for (const piece of r.out) if (piece.length > 0) queue.push(piece);
    if (r.done) finish();
  };

  if (!pre) pushRaw(first);

  return new ReadableStream({
    async pull(controller) {
      try {
        while (queue.length === 0 && !done) {
          const bytes = await channel.read();
          if (bytes.length === 0) {
            decoder.end();
            finish();
            break;
          }
          pushRaw(bytes);
        }
      } catch (err) {
        done = true;
        channel.close();
        onDone?.();
        controller.error(err);
        return;
      }
      if (queue.length > 0) controller.enqueue(queue.shift());
      if (done && queue.length === 0) {
        // A body that was buffered and handed back still ends: close the stream
        // so its socket slot is released.
        finish();
        controller.close();
      }
    },
    cancel() {
      finish();
    },
  });
}

// ---- what went wrong --------------------------------------------------------

const RESET_CODES = {
  0x0001: "the relay rejected our frames as malformed",
  0x0002: "the relay speaks a WTP version this client does not",
  0x0004: "a frame was larger than the relay accepts",
  0x0005: "this session already holds all the streams it may",
  0x0006: "the relay did not recognise the stream",
  0x0101: "the relay refused the connection as unauthorised",
  0x0102: "the relay's quota for this session is spent",
  0x0103: "the relay throttled this session",
  0x0104: "the relay's policy refused this destination",
  0x0201: "the destination host was unreachable",
  0x0202: "the destination refused the connection",
  0x0203: "the destination timed out",
  0x0204: "the destination address was not valid",
  0x0205: "the destination's name did not resolve",
};

/**
 * Did the relay fail to reach the destination? Code 0x0007 is what a failed
 * `connect()` reports, the 0x02xx range is the protocol's own destination codes,
 * and the platform's text names the same failure in words.
 */
function dialFailure(peer) {
  if (!peer) return false;
  if (peer.code === 0x0007) return true;
  if (peer.code >= 0x0200 && peer.code <= 0x02ff) return true;
  return /connect|address|resolve|host|socket/i.test(peer.reason ?? "");
}

/**
 * Did the relay itself refuse this stream? The 0x01xx range is the relay's own
 * policy — unauthorised, quota spent, throttled, a destination its policy
 * refuses — and the surface for those is the relay's, not the body's: the
 * origin was never asked. Draft 01 §4.5 is the code list.
 */
function refusedByRelay(peer) {
  return Boolean(peer) && peer.code >= 0x0100 && peer.code <= 0x01ff;
}

// The platform's own socket errors arrive wrapped in a JSG string and end
// mid-sentence; the page should get the sentence, not the wrapper.
function cleanReason(text) {
  return String(text ?? "")
    .replace(/^jsg\.Error:\s*/i, "")
    .replace(/^proxy request failed,?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function describe(error, phase, session, stream) {
  const message = String(error?.message ?? error);
  if (session && stream) {
    const peer = session.peerError(stream);
    if (peer) {
      const detail = cleanReason(peer.reason);
      if (peer.code === 0x0007) {
        return detail
          ? `the relay could not reach the destination: ${detail}`
          : "the relay's socket to the destination failed without a reason";
      }
      const known = RESET_CODES[peer.code] ?? `the relay reset the stream with code 0x${peer.code.toString(16)}`;
      return detail ? `${known} (${detail})` : known;
    }
  }
  if (phase === "relay") return `the relay did not accept a session: ${message}`;
  if (phase === "tls") return `TLS with the origin failed: ${message}`;
  if (phase === "connect") return `the connection to the origin failed: ${message}`;
  return message;
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

const PHASES = {
  address: {
    title: "This address cannot be proxied",
    hint: "The address bar takes http:// and https:// URLs. Anything else — a search phrase, a browser-internal page — has no origin to carry.",
  },
  relay: {
    title: "The relay did not answer",
    hint: "Every page is carried through a WTP relay. Check the relay endpoint in Settings, and whether the Worker is deployed and awake.",
  },
  tls: {
    title: "TLS with the origin failed",
    hint: "This build runs the TLS 1.3 handshake inside the tab, in wtls.wasm. An origin that wants HTTP/2, a client certificate or an older protocol suite will refuse it. This is a known limit, not a fault in the page.",
  },
  connect: {
    title: "The origin could not be reached",
    hint: "The relay dialled the host and the connection was refused, timed out, or was not allowed. The host may be down, or the relay may not dial that port.",
  },
  body: {
    title: "The page stopped part-way",
    hint: "The response headers arrived but the body did not complete. Reload to try again; a long-lived or streaming response may simply have ended.",
  },
  policy: {
    title: "The relay refused this destination",
    hint: "The relay's own policy decides what it dials — the Worker falls back to a pinned host list and ports 443 and 80, a relay of its own to a port list — and it refused this one by name. Nothing was sent to the origin.",
  },
};

function failure(phase, reason, target, secure, relay) {
  const meta = PHASES[phase] ?? { title: "This page could not be loaded", hint: "" };
  const where = target ? escapeHtml(target.href) : "the address you typed";
  const transport = secure === undefined || secure === null ? "unknown" : secure ? "TLS 1.3 in wtls.wasm" : "plain TCP";
  const html = `<!doctype html>
<html lang="en" data-wayfarer-error="${escapeHtml(phase)}">
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(meta.title)}</title>
<style>
  :root { color-scheme: light dark; --ink: #111; --muted: #5b6472; --line: #dfe3ea; --warn: #b42318; --bg: #fff; }
  @media (prefers-color-scheme: dark) { :root { --ink: #e8ecf3; --muted: #9aa4b2; --line: #2a303a; --warn: #ff8f85; --bg: #0f1319; } }
  body { margin: 0; background: var(--bg); color: var(--ink);
         font: 15px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 40rem; margin: 0 auto; padding: clamp(1.5rem, 6vw, 4rem) 1.25rem; }
  .tag { display: inline-block; font: 600 11px/1 ui-monospace, monospace; letter-spacing: .08em;
         text-transform: uppercase; color: var(--warn); border: 1px solid currentColor;
         border-radius: 999px; padding: .35rem .6rem; margin-bottom: 1.1rem; }
  h1 { font-size: clamp(1.25rem, 3.2vw, 1.6rem); line-height: 1.25; margin: 0 0 .5rem; letter-spacing: -.01em; }
  p { margin: 0 0 1rem; color: var(--muted); }
  .where { word-break: break-word; color: var(--ink); font: 13px/1.5 ui-monospace, monospace;
           background: color-mix(in srgb, var(--ink) 6%, transparent); border-radius: 6px; padding: .5rem .65rem; }
  .reason { border-left: 3px solid var(--warn); padding: .1rem 0 .1rem .9rem; margin: 1.4rem 0; color: var(--ink); }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .35rem 1rem; font-size: 13px;
       border-top: 1px solid var(--line); padding-top: 1rem; margin-top: 1.5rem; }
  dt { color: var(--muted); }
  dd { margin: 0; font-family: ui-monospace, monospace; word-break: break-all; }
</style>
<main>
  <span class="tag">${escapeHtml(phase)}</span>
  <h1>${escapeHtml(meta.title)}</h1>
  <p class="where">${where}</p>
  <div class="reason">${escapeHtml(reason)}</div>
  <p>${escapeHtml(meta.hint)}</p>
  <dl>
    <dt>relay</dt><dd>${escapeHtml(relay ?? config.relay)}</dd>
    <dt>carrier</dt><dd>WebSocket, WTP 1</dd>
    <dt>transport</dt><dd>${escapeHtml(transport)}</dd>
  </dl>
</main>`;
  return new Response(html, {
    status: 502,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
