// The demo's service worker, driven from Node against the live relay.
//
// The defect this exists for (demo-proxy#21, WAYF-172): in a browser the worker's
// JS thread occasionally stops inside the translator — a `waf_poll` that never
// returns — and the instance never answers again, so the page never loads and the
// visitor watchdog reloads it. A blocked thread cannot be paused, cannot be
// evaluated and cannot post, so the browser can only observe it. Here the same
// worker code runs on a thread this process owns: the wasm is the pinned asset
// the demo serves, the carrier is a real WebSocket to the same relay, and every
// counter that names a block is written to shared memory **from inside the ABI
// call**, which is memory the driver can still read after the thread has gone.
//
// What runs is this repository's own `client/` — `sw.js`, `wtp.js`, `channel.js`,
// `tls.js`, `body.js`, `rewrite.js`, unmodified — under a `ServiceWorkerGlobalScope`
// shim: a `self` with `addEventListener`, `clients.matchAll`, `skipWaiting`; a
// `fetch` that serves `/wasm/*.wasm` and `/wtls.wasm` from `public/wasm/`; and a
// `WebSocket` that logs every carrier message in both directions. A navigation is
// a real `fetch` event with a real `Request`; the response body is consumed the
// way a page consumes it.
//
// It is not a browser, and the report (WAYF-172) says exactly what it does not
// model. It is enough to answer one question the browser cannot: after this much
// traffic — the same bytes, the same call order, the same relay — does the
// translator stop inside a call?
//
//   node build.mjs                      # fetches the pinned wasm into public/wasm/
//   node test/block-node.mjs --iterations 20
//   node test/block-node.mjs --iterations 1 --save-logs   # one session, every frame logged
//
// Options (defaults in brackets):
//   --relay <url>        the relay to carry the session [wrangler.toml RELAY_URL]
//   --iterations <n>     fresh worker per iteration [1]
//   --navs <n>           documents per iteration, from client/known-origins.json [6]
//   --subresources <n>   mapped subresources loaded per document [25]
//   --concurrency <n>    subresource fetches in flight [6]
//   --aborts <n>         of those, abandoned mid-body like a page navigated away
//                        from [8]
//   --abandon-ms <n>     how long an abandoned body is left loading [150]
//   --gap-ms <n>         dwell between navigations [200]
//   --hang-ms <n>        a stall this long is a block [6000]
//   --spin-test <ms>     the watchdog's control: stop inside `waf_poll` for this
//                        long after the first navigation, which must be reported
//                        as a block. Proves the driver can see one. [0]
//   --minutes <n>        stop after this long [0, no limit]
//   --out <dir>          where a block's record and the run's summary land
//                        [test/.out/block]
//   --save-logs          write every iteration's carrier log, not only a block's
//
// A block writes `<out>/block-i<n>-<stamp>.{json,bin}`: the last ABI call entered,
// the loop's counters, and every carrier message in and out — enough to replay the
// session into a fresh instance instead of guessing.
//
// What it proves when it finishes clean is what the report says it proves: with
// this much live traffic through this relay, on this machine, the translator did
// not stop. It is a negative, not a fix, and `reports/WAYF-172.md` names the
// browser-side conditions it cannot reproduce.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Worker, isMainThread, workerData } from "node:worker_threads";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const ROOT = path.resolve(HERE, "..");

// ---- shared layout ---------------------------------------------------------
// The runner's thread is the one that stops, so everything the driver needs is
// in a SharedArrayBuffer: a header of counters bumped inside each ABI call, and
// a log of every carrier message with its arrival time.

const HEADER_INTS = 1024;
const LOG_BYTES = 96 * 1024 * 1024;

const H = {
  liveness: 0,
  seq: 1,
  enter: 2,
  polls: 3,
  pumps: 4,
  dispatches: 5,
  nav: 6,
  phase: 7,
  logLen: 8,
  overflow: 9,
  done: 10,
  streams: 11,
  bytesIn: 12,
  bytesOut: 13,
  error: 14,
  ms: 15,
};

const P = { idle: 0, bind: 1, navigate: 2, gap: 3, done: 4, error: 5 };

const ABI = [
  "waf_alloc", "waf_dealloc", "waf_client_new", "waf_client_new_flags", "waf_ready",
  "waf_open", "waf_open_on", "waf_open_udp", "waf_write", "waf_read", "waf_fin",
  "waf_poll", "waf_take_output", "waf_take_closed", "waf_take_resolved",
  "waf_pending_output_len", "waf_readable_pending", "waf_closed_pending",
  "waf_resolved_len", "waf_peer_error", "waf_last_error", "waf_on_bytes",
  "waf_on_carrier_bytes", "waf_attach", "waf_close_carrier", "waf_resolve",
  "waf_close", "waf_client_free", "wts_alloc", "wts_dealloc", "wts_new",
  "wts_handshake", "wts_feed", "wts_take", "wts_write", "wts_read", "wts_close",
  "wts_free", "wts_state", "wts_error", "rwa_rewrite",
];

const abiId = (name) => ABI.indexOf(name) + 1;
const abiName = (id) => (id > 0 && id <= ABI.length ? ABI[id - 1] : String(id));

function views(sab) {
  return {
    ints: new Int32Array(sab, 0, HEADER_INTS),
    log: new Uint8Array(sab, HEADER_INTS * 4, LOG_BYTES),
  };
}

function snapshot(sab) {
  const { ints } = views(sab);
  const out = {};
  for (const [name, at] of Object.entries(H)) out[name] = Atomics.load(ints, at);
  return out;
}

// ---- the worker: one session ----------------------------------------------

async function runSession(data) {
  const { sab, repo, wasm, relay, workerHref, shellUrl, navs, gapMs, iteration, subresources, concurrency, aborts, abandonAfterMs, spinTest } = data;

  const { ints, log } = views(sab);
  const set = (at, v) => Atomics.store(ints, at, v);
  const add = (at, v) => Atomics.add(ints, at, v);

  set(H.phase, P.idle);
  set(H.error, -1);

  // The only thing that distinguishes "waiting on the relay" from "stopped" is
  // this timer: a thread blocked inside wasm never runs it again.
  setInterval(() => add(H.liveness, 1), 100).unref?.();

  const view = new DataView(new ArrayBuffer(12));
  function logFrame(dir, bytes) {
    const at = Atomics.load(ints, H.logLen);
    const need = 12 + bytes.length;
    if (at + need > log.length) {
      set(H.overflow, 1);
      return;
    }
    view.setUint32(0, bytes.length, true);
    view.setUint8(4, dir);
    view.setUint32(8, Date.now() & 0xffffffff, true);
    log.set(new Uint8Array(view.buffer, 0, 12), at);
    log.set(bytes, at + 12);
    Atomics.store(ints, H.logLen, at + need);
    if (dir === 1) add(H.bytesIn, bytes.length);
    else add(H.bytesOut, bytes.length);
  }

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const file = wasm[String(url)];
    if (file) return new Response(fs.readFileSync(file), { status: 200 });
    return realFetch(url, opts);
  };

  const NativeWS = globalThis.WebSocket;
  class TapWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, protocols) {
      this.inner = new NativeWS(url, protocols);
      this.inner.binaryType = "arraybuffer";
      this.binaryType = "arraybuffer";
      this.handlers = { open: [], message: [], close: [], error: [] };
      for (const type of ["open", "close", "error"]) {
        this.inner.addEventListener(type, (event) => {
          for (const fn of [...this.handlers[type]]) fn(event);
        });
      }
      this.inner.addEventListener("message", (event) => {
        const bytes = new Uint8Array(event.data);
        logFrame(1, bytes);
        for (const fn of [...this.handlers.message]) fn({ data: event.data });
      });
    }

    get readyState() {
      return this.inner.readyState;
    }

    addEventListener(type, fn, opts) {
      const list = this.handlers[type];
      if (!list) return;
      if (opts && opts.once) {
        const once = (event) => {
          this.removeEventListener(type, once);
          fn(event);
        };
        list.push(once);
        return;
      }
      list.push(fn);
    }

    removeEventListener(type, fn) {
      const at = this.handlers[type]?.indexOf(fn) ?? -1;
      if (at >= 0) this.handlers[type].splice(at, 1);
    }

    send(bytes) {
      logFrame(2, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      this.inner.send(bytes);
    }

    close() {
      this.inner.close();
    }
  }
  globalThis.WebSocket = TapWebSocket;

  // The crumbs instrument already writes down every ABI call before it is
  // entered — `client/wtp.js`, unmodified. This client is where those entries
  // land, synchronously, so the entry survives the call that never returns.
  const recorder = {
    id: "recorder",
    url: shellUrl,
    frameType: "top-level",
    postMessage(message) {
      if (!message || typeof message !== "object") return;
      if (message.type === "wayfarer-bound") bound.push(message);
      if (message.type === "crumbs" && message.enter) {
        set(H.enter, abiId(message.enter));
        set(H.seq, message.seq ?? 0);
        if (message.enter === "waf_poll") add(H.polls, 1);
        else if (message.enter === "waf_take_output") add(H.pumps, 1);
        else if (message.enter === "waf_on_bytes") add(H.dispatches, 1);
      }
    },
  };
  const shell = {
    id: "shell",
    url: shellUrl,
    frameType: "top-level",
    postMessage(message) {
      if (message && typeof message === "object" && message.type === "wayfarer-bound") bound.push(message);
    },
  };
  const bound = [];

  const listeners = { install: [], activate: [], message: [], fetch: [] };
  globalThis.self = {
    location: { href: workerHref, origin: shellUrl.replace(/\/$/, ""), host: new URL(shellUrl).host },
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn);
    },
    removeEventListener() {},
    skipWaiting() {},
    registration: { scope: shellUrl },
    clients: {
      async matchAll() {
        return [recorder, shell];
      },
      async claim() {},
    },
  };
  globalThis.__RELAY_URL__ = relay;

  const fire = (type, event) => (listeners[type] ?? []).map((fn) => fn(event));

  await import(`file://${path.join(repo, "client/sw.js").replace(/\\/g, "/")}`);
  fire("install", {});
  fire("activate", { waitUntil() {} });

  const ORIGIN = shellUrl.replace(/\/$/, "");

  function bind(target) {
    set(H.phase, P.bind);
    fire("message", { data: { type: "wayfarer-bind", target }, source: shell, ports: [], waitUntil() {} });
    return bound.pop() ?? null;
  }

  // A `Request` cannot be built with `mode: "navigate"` outside a browser; the
  // worker reads three things from it, and this is a real `Request` under a
  // proxy that answers the third.
  function navigationRequest(url) {
    const request = new Request(url, { method: "GET", headers: { accept: "*/*" }, redirect: "manual" });
    return new Proxy(request, {
      get(target, key) {
        if (key === "mode") return "navigate";
        if (key === "clone") return () => navigationRequest(url);
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async function fetchThrough(url, { keepBody = false } = {}) {
    let answered = null;
    fire("fetch", {
      request: navigationRequest(url),
      respondWith(promise) {
        answered = promise;
      },
      waitUntil() {},
    });
    if (!answered) throw new Error("the fetch handler did not answer");
    const response = await answered;
    const body = await response.arrayBuffer();
    return {
      status: response.status,
      bytes: body.byteLength,
      type: response.headers.get("content-type") ?? "",
      location: response.headers.get("location"),
      body: keepBody ? new Uint8Array(body) : null,
    };
  }

  async function fetchUntilAbandoned(url, afterMs) {
    let answered = null;
    fire("fetch", {
      request: navigationRequest(url),
      respondWith(promise) {
        answered = promise;
      },
      waitUntil() {},
    });
    if (!answered) throw new Error("the fetch handler did not answer");
    const response = await answered;
    if (!response.body) return { status: response.status, bytes: 0 };
    const reader = response.body.getReader();
    const timer = new Promise((resolve) => setTimeout(resolve, afterMs));
    let bytes = 0;
    for (;;) {
      const next = await Promise.race([reader.read(), timer.then(() => "abandon")]);
      if (next === "abandon" || next.done) break;
      bytes += next.value?.length ?? 0;
    }
    await reader.cancel().catch(() => {});
    return { status: response.status, bytes };
  }

  function mappedUrls(html, token, limit) {
    const seen = new Set();
    const out = [];
    for (const match of html.matchAll(/["'(](\/sw\/[^"'()\s<>]+)/g)) {
      const found = match[1];
      if (!found.startsWith(`/sw/${token}/`) || seen.has(found)) continue;
      seen.add(found);
      out.push(found);
      if (out.length >= limit) break;
    }
    return out;
  }

  async function pool(items, width, run) {
    const results = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(width, items.length)) }, async () => {
        for (;;) {
          const at = next++;
          if (at >= items.length) return;
          results[at] = await run(items[at], at);
        }
      }),
    );
    return results;
  }

  const errors = [];
  for (const target of navs) {
    set(H.phase, P.navigate);
    add(H.nav, 1);
    set(H.polls, 0);
    set(H.pumps, 0);
    set(H.dispatches, 0);
    const started = Date.now();
    let line = `iter ${iteration} nav ${Atomics.load(ints, H.nav)} ${target}`;
    try {
      const answer = bind(new URL(target).origin);
      if (!answer || !answer.ok) throw new Error(`bind refused: ${answer?.reason ?? "no answer"}`);
      let result = await fetchThrough(`${ORIGIN}/sw/${answer.token}/${encodeURIComponent(target)}`, {
        keepBody: subresources > 0,
      });
      for (let hop = 0; hop < 2 && result.location && result.location.startsWith("/sw/"); hop++) {
        result = await fetchThrough(`${ORIGIN}${result.location}`, { keepBody: subresources > 0 });
      }
      let fetched = 0;
      let abandoned = 0;
      if (subresources > 0 && result.body && /html/i.test(result.type)) {
        const html = new TextDecoder("latin1").decode(result.body);
        const paths = mappedUrls(html, answer.token, subresources);
        await pool(paths, concurrency, async (found, at) => {
          try {
            if (at < aborts) {
              await fetchUntilAbandoned(`${ORIGIN}${found}`, abandonAfterMs);
              return;
            }
            await fetchThrough(`${ORIGIN}${found}`);
            fetched += 1;
          } catch (err) {
            errors.push(`${found}: ${err.message}`);
          }
        });
        abandoned = Math.min(aborts, paths.length);
      }
      set(H.ms, Date.now() - started);
      line += ` -> ${result.status} ${result.bytes} B +${fetched} sub ${abandoned} abandoned ${Date.now() - started} ms`;
    } catch (err) {
      errors.push(`${target}: ${err.message}`);
      line += ` -> ERROR ${err.message}`;
    }
    console.log(line);
    if (spinTest && Atomics.load(ints, H.nav) === 1) {
      // The watchdog's control: a thread that stops inside a call, exactly as the
      // demo's does, so a clean series is a measurement and not a driver that
      // cannot see a stall. `--spin-test 4000` must report
      // `BLOCK in waf_poll` about four seconds in.
      set(H.enter, abiId("waf_poll"));
      add(H.polls, 1);
      const until = Date.now() + spinTest;
      while (Date.now() < until) {
        /* the loop the watchdog is supposed to catch */
      }
    }
    set(H.phase, P.gap);
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
  }

  set(H.error, errors.length);
  set(H.phase, P.done);
  set(H.done, 1);
}

// ---- the driver: one worker per session ------------------------------------

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) args.set(key.slice(2), "1");
    else {
      args.set(key.slice(2), value);
      i += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tester = path.basename(process.argv[1] ?? "");

  const pins = JSON.parse(fs.readFileSync(path.join(ROOT, "wasm-pins.json"), "utf8"));
  const wasmDir = args.get("wasm-dir") ?? path.join(ROOT, "public/wasm");
  const wasm = {};
  for (const asset of pins.assets) {
    const file = path.join(wasmDir, asset.name);
    if (!fs.existsSync(file)) {
      console.error(`${file} is not there; run \`node build.mjs\` first (it fetches the pinned assets).`);
      process.exit(2);
    }
    const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (digest !== asset.sha256) {
      console.error(`${file} is ${digest}, and wasm-pins.json pins ${asset.sha256} (${asset.version}).`);
      process.exit(2);
    }
    wasm[asset.name === "wtls.wasm" ? "/wtls.wasm" : `/wasm/${asset.name}`] = file;
  }

  const wrangler = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const relay = args.get("relay") ?? /RELAY_URL\s*=\s*"([^"]+)"/.exec(wrangler)?.[1];
  if (!relay) {
    console.error("no relay: pass --relay, or set RELAY_URL in wrangler.toml.");
    process.exit(2);
  }

  const { origins } = JSON.parse(fs.readFileSync(path.join(ROOT, "client/known-origins.json"), "utf8"));
  const navCount = Number(args.get("navs") ?? 6);
  const navs = origins.slice(0, navCount).map((o) => o.url);
  const out = args.get("out") ?? path.join(ROOT, "test/.out/block");
  fs.mkdirSync(out, { recursive: true });

  const config = {
    iterations: Number(args.get("iterations") ?? 1),
    minutes: Number(args.get("minutes") ?? 0),
    gapMs: Number(args.get("gap-ms") ?? 200),
    subresources: Number(args.get("subresources") ?? 25),
    concurrency: Number(args.get("concurrency") ?? 6),
    aborts: Number(args.get("aborts") ?? 8),
    abandonAfterMs: Number(args.get("abandon-ms") ?? 150),
    hangMs: Number(args.get("hang-ms") ?? 6000),
    spinTest: Number(args.get("spin-test") ?? 0),
    saveLogs: args.get("save-logs") === "1",
  };
  const workerHref = "https://demo.vaultless.dev/sw.js?shell=%2F&crumbs=1";
  const shellUrl = "https://demo.vaultless.dev/";

  console.log(
    `${tester}: ${config.iterations} iterations x ${navs.length} documents, ${config.subresources} subresources ` +
      `(${config.aborts} abandoned at ${config.abandonAfterMs} ms), ${config.concurrency} in flight, ` +
      `relay ${relay}, wasm pinned at ${pins.assets.map((a) => `${a.name} ${a.version}`).join(", ")}`,
  );

  const started = Date.now();
  const rows = [];
  let blocks = 0;
  let completed = 0;

  for (let n = 1; n <= config.iterations; n++) {
    if (config.minutes && Date.now() - started > config.minutes * 60_000) break;
    const sab = new SharedArrayBuffer(HEADER_INTS * 4 + LOG_BYTES);
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        sab,
        repo: ROOT,
        wasm,
        relay,
        workerHref,
        shellUrl,
        navs,
        iteration: n,
        gapMs: config.gapMs,
        subresources: config.subresources,
        concurrency: config.concurrency,
        aborts: config.aborts,
        abandonAfterMs: config.abandonAfterMs,
        spinTest: config.spinTest,
      },
    });
    const ints = new Int32Array(sab, 0, HEADER_INTS);
    let lastLive = 0;
    let lastChange = Date.now();
    let settled = false;

    const verdict = await new Promise((resolve) => {
      const finish = (what) => {
        if (settled) return;
        settled = true;
        clearInterval(watch);
        const s = snapshot(sab);
        if (what === "ok") {
          completed += 1;
          const row = `iter ${n}: ok, ${s.nav} navigations, polls ${s.polls}, pumps ${s.pumps}, dispatches ${s.dispatches}, in ${s.bytesIn} B out ${s.bytesOut} B`;
          rows.push(row);
          console.log(row);
          if (config.saveLogs) {
            fs.writeFileSync(path.join(out, `iter-${n}.bin`), Buffer.from(views(sab).log.subarray(0, s.logLen)));
          }
        }
        resolve(what);
      };

      const watch = setInterval(() => {
        if (Atomics.load(ints, H.done) === 1) {
          finish("ok");
          worker.terminate();
          return;
        }
        const live = Atomics.load(ints, H.liveness);
        if (live !== lastLive) {
          lastLive = live;
          lastChange = Date.now();
          return;
        }
        if (Date.now() - lastChange < config.hangMs) return;
        const s = snapshot(sab);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const base = path.join(out, `block-i${n}-${stamp}`);
        fs.writeFileSync(`${base}.bin`, Buffer.from(views(sab).log.subarray(0, s.logLen)));
        fs.writeFileSync(
          `${base}.json`,
          JSON.stringify(
            {
              iteration: n,
              phase: s.phase,
              nav: s.nav,
              enter: abiName(s.enter),
              seq: s.seq,
              polls: s.polls,
              pumps: s.pumps,
              dispatches: s.dispatches,
              bytesIn: s.bytesIn,
              bytesOut: s.bytesOut,
              logLen: s.logLen,
              overflow: s.overflow,
              relay,
              workerHref,
              navs,
              config,
            },
            null,
            2,
          ),
        );
        blocks += 1;
        const row = `iter ${n}: BLOCK in ${abiName(s.enter)} after nav ${s.nav}, seq ${s.seq}, polls ${s.polls}, pumps ${s.pumps}, dispatches ${s.dispatches}, log ${s.logLen} B -> ${base}.json`;
        rows.push(row);
        console.log(row);
        finish("block");
        worker.terminate();
      }, 200);

      worker.on("error", (err) => {
        rows.push(`iter ${n}: ERROR ${err.stack ?? err.message}`);
        console.log(rows[rows.length - 1]);
        finish("error");
      });
      worker.on("exit", (code) => {
        if (settled) return;
        rows.push(`iter ${n}: worker exited ${code} before finishing`);
        console.log(rows[rows.length - 1]);
        finish("died");
      });
    });

    if (verdict === "block" && args.get("stop-on-block") === "1") break;
  }

  const summary = {
    iterations: completed,
    blocks,
    wallSeconds: Math.round((Date.now() - started) / 1000),
    relay,
    navs,
    config,
    rows,
  };
  const summaryPath = path.join(out, `summary-${Date.now()}.json`);
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  console.log(`\n${completed} iterations ok, ${blocks} blocks, ${summary.wallSeconds} s — ${summaryPath}`);
}

if (isMainThread) {
  await main();
} else {
  await runSession(workerData);
}
