// The browser's JS face over the translator.
//
// One carrier to the relay, one WTP client in WASM, one stream per HTTP
// request. Nothing here knows what a frame is: the C ABI (`waf_*`) is the whole
// interface, exactly as it is for the C client in wayfarer's c/. The browser
// supplies the carrier and the host drives the state machine.

const WASM = "/wasm/wtp.wasm";
const SCRATCH = 1 << 20;
const WOULD_BLOCK = -11;

export class RelaySession {
  constructor(relayUrl, wasmUrl = WASM) {
    this.relayUrl = relayUrl;
    this.wasmUrl = wasmUrl;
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
    const core = instance.exports;
    this.core = core;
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
    for (;;) {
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
