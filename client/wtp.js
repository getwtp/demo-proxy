// The browser's JS face over the translator.
//
// One carrier to the relay, one WTP client in WASM, one stream per HTTP
// request. Nothing here knows what a frame is: the C ABI (`waf_*`) is the whole
// interface, exactly as it is for the C client in wayfarer's c/. The browser
// supplies the carrier and the host drives the state machine.

const WASM = "/wasm/wtp.wasm";
const SCRATCH = 1 << 20;
const WOULD_BLOCK = -11;

// --- breadcrumbs -------------------------------------------------------------
//
// A worker whose thread has stopped cannot be paused and cannot be evaluated, so
// the only way to name the call that never returned is to have written it down
// before it was entered. With `crumbs` on, every wasm ABI call records its entry
// and its exit in a small ring, and — for everything but the pump loop's own
// repeated call — posts the entry to the page the moment it is entered.
//
// The post is synchronous and to a client captured while the thread was still
// alive: `clients.matchAll()` is a promise, and a microtask cannot run on a
// thread that is blocked, so a flush built on it would never leave.
//
// Off by default and off at no cost: without the option the ABI is bound
// directly and no ring, timer, wrapper or message exists.

// Nothing is excluded: the pump's own call has to post too. In the first live
// hang with this instrument the last entry that reached the page was
// `waf_poll`, which measures 0.17 us flat, while the call the worker makes
// immediately after it — `waf_take_output`, in `#pump` — was the one silent
// entry, so it could not be named. Posting every call costs thousands of
// messages a second and that is fine for an instrument that is off by default.
const HOT = new Set();

// What the dispatch loop did, beside what the ring says it was doing. A block
// that the debugger cannot pause is wasm or the embedder, and a loop that keeps
// asking wasm for work costs nothing per turn but never ends: the counts are the
// difference between "one call held the thread" and "the host never stopped
// calling".
export const crumbs = {
  ring: new Array(64).fill(null),
  at: 0,
  seq: 0,
  inside: null,
  since: 0,
  clients: [],
  counts: { polls: 0, pumps: 0, dispatches: 0 },
};

function note(entry) {
  crumbs.seq += 1;
  crumbs.ring[crumbs.at] = { seq: crumbs.seq, ...entry, at: Date.now() };
  crumbs.at = (crumbs.at + 1) % crumbs.ring.length;
}

function post(message) {
  for (const client of crumbs.clients) {
    try {
      client.postMessage(message);
    } catch {}
  }
}

/**
 * The ABI with a breadcrumb before and after each call.
 *
 * A plain object rather than a `Proxy`: a wasm module's exports are read-only,
 * non-configurable data properties, and a proxy that answers a `get` with
 * anything but the property's own value throws. Everything that is not an ABI
 * call — `memory` above all — is carried over by reference.
 */
function crumbed(core) {
  const wrapped = {};
  for (const key of Object.keys(core)) {
    const value = core[key];
    if (typeof value !== "function" || !/^(waf|rwa|wts)_/.test(key)) {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = (...args) => {
      crumbs.inside = key;
      crumbs.since = Date.now();
      note({ enter: key });
      if (!HOT.has(key)) post({ type: "crumbs", enter: key, seq: crumbs.seq });
      try {
        return value.apply(core, args);
      } finally {
        crumbs.inside = null;
        note({ exit: key, ms: Date.now() - crumbs.since });
      }
    };
  }
  return wrapped;
}

/** Keeps the client list fresh and posts the whole ring, once a second. */
function startCrumbs(scope) {
  if (!scope?.clients || globalThis.__crumbsPosted) return;
  globalThis.__crumbsPosted = true;
  setInterval(() => {
    scope.clients
      .matchAll({ includeUncontrolled: true, type: "window" })
      .then((clients) => {
        crumbs.clients = clients;
        for (const client of clients) {
          client.postMessage({
            type: "crumbs",
            inside: crumbs.inside,
            sinceMs: crumbs.inside ? Date.now() - crumbs.since : 0,
            seq: crumbs.seq,
            counts: { ...crumbs.counts },
            ring: crumbs.ring.filter(Boolean).slice(-64),
          });
        }
      })
      .catch(() => {});
  }, 1000);
}

export class RelaySession {
  constructor(relayUrl, options = {}) {
    this.relayUrl = relayUrl;
    this.wasmUrl = options.wasmUrl ?? WASM;
    this.crumbed = options.crumbs === true;
    this.connecting = null;
    this.closed = false;
    this.error = null;
    this.streamWaiters = new Map();
    this.anyWaiters = new Set();
  }

  /** Opens the carrier and finishes the handshake. Idempotent; retries after failure. */
  ready() {
    if (!this.connecting) {
      this.connecting = this.#connect().catch((err) => {
        this.connecting = null;
        throw err;
      });
    }
    return this.connecting;
  }

  async #connect() {
    const response = await fetch(this.wasmUrl);
    if (!response.ok) throw new Error(`the relay engine (${this.wasmUrl}) answered ${response.status}`);
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const core = this.crumbed ? crumbed(instance.exports) : instance.exports;
    this.core = core;
    if (this.crumbed) startCrumbs(typeof self === "undefined" ? null : self);
    this.mem = () => new Uint8Array(core.memory.buffer);
    this.in = core.waf_alloc(SCRATCH);
    this.out = core.waf_alloc(SCRATCH);
    this.handle = core.waf_client_new(64, 262_144, 8_388_608, 65_536, 0, 0);
    if (!this.handle) throw new Error("waf_client_new returned 0");
    this.transport = await openWebSocket({
      relayUrl: this.relayUrl,
      onBytes: (chunk) => this.#onMessage(chunk),
      onClose: () => {
        this.closed = true;
        this.#notifyAll();
      },
      onError: (err) => {
        this.error = err;
        this.#notifyAll();
      },
    });
    this.#pump();
    await this.#waitUntil(() => core.waf_ready(this.handle) === 1, "the handshake with the relay");
  }

  #pump() {
    if (!this.core || !this.transport) return;
    for (;;) {
      if (this.crumbed) crumbs.counts.pumps += 1;
      const n = this.core.waf_take_output(this.handle, this.out, SCRATCH);
      if (n <= 0) break;
      this.transport.send(this.mem().slice(this.out, this.out + n));
    }
  }

  #onMessage(bytes) {
    for (let off = 0; off < bytes.length; off += SCRATCH) {
      const piece = bytes.subarray(off, Math.min(off + SCRATCH, bytes.length));
      this.mem().set(piece, this.in);
      const r = this.core.waf_on_bytes(this.handle, this.in, piece.length);
      if (r !== 0) {
        this.error = new Error(`waf_on_bytes: ${r}`);
        this.closed = true;
      }
    }
    this.#pump();
    this.#dispatch();
    this.#notifyAll();
  }

  #dispatch() {
    if (this.crumbed) crumbs.counts.dispatches += 1;
    for (;;) {
      if (this.crumbed) crumbs.counts.polls += 1;
      const n = this.core.waf_poll(this.handle, this.out, 4096);
      if (n <= 0) break;
      const view = new DataView(this.core.memory.buffer);
      for (let i = 0; i < n; i++) {
        const id = view.getUint32(this.out + i * 4, true);
        const set = this.streamWaiters.get(id);
        if (set) for (const wake of [...set]) wake();
      }
    }
  }

  #waitUntil(test, what) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (test()) {
          this.anyWaiters.delete(check);
          resolve();
          return true;
        }
        if (this.closed || this.error) {
          this.anyWaiters.delete(check);
          reject(this.error ?? new Error(`the carrier closed while waiting for ${what}`));
          return true;
        }
        return false;
      };
      if (!check()) this.anyWaiters.add(check);
    });
  }

  #waitAny() {
    return new Promise((resolve) => {
      const wake = () => {
        this.anyWaiters.delete(wake);
        resolve();
      };
      this.anyWaiters.add(wake);
    });
  }

  #notifyAll() {
    for (const wake of [...this.anyWaiters]) wake();
  }

  open(host, port) {
    const hostBytes = new TextEncoder().encode(host);
    this.mem().set(hostBytes, this.in);
    const id = this.core.waf_open(this.handle, this.in, hostBytes.length, port);
    if (id < 0) throw new Error(`waf_open: ${id}`);
    this.#pump();
    return id;
  }

  async write(stream, bytes) {
    let off = 0;
    while (off < bytes.length) {
      if (this.closed) throw this.error ?? new Error("the carrier closed");
      const chunk = bytes.subarray(off, Math.min(off + SCRATCH, bytes.length));
      this.mem().set(chunk, this.in);
      const n = this.core.waf_write(this.handle, stream, this.in, chunk.length);
      if (n < 0) throw new Error(`waf_write: ${n}`);
      if (n === 0 || n === WOULD_BLOCK) {
        await this.#waitAny();
        continue;
      }
      off += n;
      this.#pump();
    }
  }

  /** Resolves with the next bytes from the stream, or an empty array at EOF. */
  async read(stream, max = 65_536) {
    for (;;) {
      if (this.closed) throw this.error ?? new Error("the carrier closed");
      const n = this.core.waf_read(this.handle, stream, this.out, Math.min(max, SCRATCH));
      if (n > 0) {
        const bytes = this.mem().slice(this.out, this.out + n);
        this.#pump();
        return bytes;
      }
      if (n === 0) return new Uint8Array(0);
      if (n !== WOULD_BLOCK) throw new Error(`waf_read: ${n}`);
      await new Promise((resolve) => {
        const wake = () => {
          this.streamWaiters.get(stream)?.delete(wake);
          this.anyWaiters.delete(wake);
          resolve();
        };
        let set = this.streamWaiters.get(stream);
        if (!set) {
          set = new Set();
          this.streamWaiters.set(stream, set);
        }
        set.add(wake);
        this.anyWaiters.add(wake);
      });
    }
  }

  closeStream(stream) {
    try {
      this.core.waf_fin(this.handle, stream);
      this.#pump();
    } catch {}
  }

  /** Ends the carrier: used when the relay endpoint changes in settings. */
  close() {
    this.closed = true;
    try {
      this.transport?.close?.();
    } catch {}
    this.#notifyAll();
  }

  /**
   * What the peer said when it ended a stream, or the carrier for `stream = 0`:
   * `{ code, reason }`, or null when it said nothing.
   */
  peerError(stream = 0) {
    const cap = 512;
    const at = this.core.waf_alloc(cap);
    try {
      const n = this.core.waf_peer_error(this.handle, stream, at, cap);
      if (n <= 0) return null;
      const view = new DataView(this.core.memory.buffer);
      const len = view.getUint16(at + 6, true);
      return {
        code: view.getUint16(at, true),
        reason: new TextDecoder().decode(this.mem().subarray(at + 8, at + 8 + len)),
      };
    } finally {
      this.core.waf_dealloc(at, cap);
    }
  }
}

async function openWebSocket({ relayUrl, onBytes, onClose, onError }) {
  let ws;
  try {
    ws = new WebSocket(relayUrl, "wayfarer-transport");
  } catch (err) {
    throw new Error(`the relay address ${relayUrl} is not a WebSocket URL`);
  }
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (event) => onBytes(new Uint8Array(event.data)));
  ws.addEventListener("close", () => onClose());
  ws.addEventListener("error", () => onError(new Error("the relay connection failed")));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the relay at ${relayUrl} did not open within 10 s`)),
      10_000,
    );
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`the relay at ${relayUrl} did not answer`));
      },
      { once: true },
    );
  });
  return {
    send(bytes) {
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
    },
    close: () => ws.close(),
  };
}
