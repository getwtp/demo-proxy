// The relay: WTP on one side, a TCP socket on the other, bytes in the middle.
//
// It never looks inside a stream. It does not parse HTTP, does not terminate
// TLS, and cannot see a page: for https:// the browser's service worker runs
// the handshake in wtls.wasm and this process only ever carries ciphertext.
//
// `dial` is the only platform piece, so the same class runs on Workers
// (`cloudflare:sockets`) and under `node:net` in the local harness.

import {
  CODE,
  FRAME,
  FrameReader,
  LIMITS,
  PREFACE,
  Writer,
  decodeConnect,
  decodeHello,
  decodeReset,
  encodeFrame,
  encodeHello,
  encodeReset,
  ProtocolError,
} from "./wire.js";

export class Relay {
  /**
   * `policy` is what the relay refuses before it dials:
   *   ports        — the only ports a CONNECT may name
   *   hosts        — empty for any public host, else an allowlist (suffix match)
   *   maxStreams   — concurrent streams one session may hold
   *   maxConnects  — total CONNECTs one session may ever make
   */
  constructor({ dial, send, close, policy, log = () => {} }) {
    this.dial = dial;
    this.send = send;
    this.closeTransport = close;
    this.policy = policy;
    this.log = log;
    this.reader = new FrameReader();
    this.chain = Promise.resolve();
    this.helloDone = false;
    this.streams = new Map();
    // A Workers request may hold six outbound sockets at once, so a page that
    // asks for more waits here rather than being refused. The browser's own
    // per-origin pool is six over HTTP/1.1 and far higher over HTTP/2, which is
    // why this queue exists at all.
    this.connectQueue = [];
    // A queued stream is still an open stream: the bytes the client writes on it
    // before a socket exists are held here, not refused.
    this.parked = new Map();
    this.connects = 0;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.closed = false;
    this.peerMaxFrame = LIMITS.maxFrame;
  }

  /** Sends our preface and HELLO as soon as the carrier is accepted. */
  start() {
    this.send(PREFACE);
    // draft 02 §3.5: the relay says which carrier it carries and that it can
    // resolve names. Both are what a v1 client already sees; a v1 HELLO carries
    // the v1 capability encoding (id, length, value).
    this.sendFrame(
      FRAME.HELLO,
      0,
      encodeHello({
        caps: [
          { id: 0x01, value: new Uint8Array([1]) },
          { id: 0x04, value: new Uint8Array(0) },
        ],
      }),
    );
  }

  accept(bytes) {
    this.bytesIn += bytes.length;
    let frames;
    try {
      frames = this.reader.push(bytes);
    } catch (error) {
      this.fatal(CODE.PROTOCOL_VIOLATION, error.message);
      return;
    }
    for (const frame of frames) this.chain = this.chain.then(() => this.handle(frame));
  }

  async handle(frame) {
    if (this.closed) return;
    switch (frame.type) {
      case FRAME.HELLO: {
        if (this.helloDone) return this.fatal(CODE.PROTOCOL_VIOLATION, "second HELLO");
        this.helloDone = true;
        const hello = decodeHello(frame.payload);
        if (hello.version < 1) {
          return this.fatal(CODE.UNSUPPORTED_VERSION, "this relay speaks WTP 1");
        }
        this.peerMaxFrame = Math.min(hello.maxFrame || LIMITS.maxFrame, LIMITS.maxFrame);
        return;
      }
      case FRAME.CONNECT:
        return this.connect(frame);
      case FRAME.DATA:
        return this.onData(frame);
      case FRAME.WINDOW:
        return this.onWindow(frame);
      case FRAME.FIN:
        return this.onFin(frame);
      case FRAME.RESET:
        return this.onReset(frame);
      case FRAME.PING:
        this.sendFrame(FRAME.PONG, 0, frame.payload);
        return;
      case FRAME.GOAWAY:
      case FRAME.ERROR:
        return this.shutdown();
      default:
        return;
    }
  }

  async connect(frame) {
    if (!this.helloDone) return this.fatal(CODE.PROTOCOL_VIOLATION, "CONNECT before HELLO");
    if (++this.connects > this.policy.maxConnects) {
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(CODE.QUOTA_EXCEEDED, "this session has opened all the connections it may"),
      );
      return;
    }

    let wanted;
    try {
      wanted = decodeConnect(frame.payload);
    } catch (error) {
      this.sendFrame(FRAME.RESET, frame.stream, encodeReset(CODE.PROTOCOL_VIOLATION, error.message));
      return;
    }
    const { proto, host, port } = wanted;
    if (proto !== 1) {
      this.sendFrame(FRAME.RESET, frame.stream, encodeReset(CODE.BLOCKED_BY_POLICY, "this relay carries TCP only"));
      return;
    }
    if (!this.policy.ports.includes(port)) {
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(CODE.BLOCKED_BY_POLICY, `port ${port} is not one this relay dials`),
      );
      return;
    }
    if (!allowedHost(host, this.policy.hosts, this.policy.allowPrivate)) {
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(CODE.BLOCKED_BY_POLICY, `${host} is not on this relay's host list`),
      );
      return;
    }
    if (this.streams.size >= this.policy.maxStreams) {
      if (this.connectQueue.length >= this.policy.maxStreams * 4) {
        this.sendFrame(
          FRAME.RESET,
          frame.stream,
          encodeReset(CODE.THROTTLED, `${this.connectQueue.length} connections are already waiting`),
        );
        return;
      }
      this.enqueue(frame);
      return;
    }

    let socket;
    try {
      socket = await this.dial(host, port);
    } catch (error) {
      const message = String(error?.message ?? error);
      const refused = /refus|not found|getaddrinfo|dns|resolve|no such host/i.test(message);
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(refused ? CODE.DEST_REFUSED : CODE.DEST_UNREACHABLE, message),
      );
      this.log("dial-failed", { host, port, message });
      return;
    }

    const stream = {
      id: frame.stream,
      socket,
      writer: socket.writable.getWriter(),
      credit: LIMITS.streamWindow,
      pending: [],
      closed: false,
    };
    this.streams.set(frame.stream, stream);
    this.log("connect", { host, port, stream: frame.stream });
    // What the client wrote while this CONNECT waited goes out first, in order,
    // before anything the socket now reads comes back.
    const held = this.parked.get(frame.stream);
    if (held) {
      this.parked.delete(frame.stream);
      await this.flushParked(stream, held);
      if (stream.closed) return;
    }
    this.pump(stream).catch((error) =>
      this.resetStream(stream, CODE.INTERNAL, String(error?.message ?? error)),
    );
  }

  /**
   * Holds a CONNECT until a socket slot is free, or gives up after 15 s.
   *
   * A queued stream is still a stream: it was opened within the `maxStreams`
   * this relay advertised, so the client may write on it at once, and it does —
   * a TLS ClientHello or an HTTP request head leaves the moment `CONNECT` does.
   * Those bytes are held here, bounded by the stream window the same `HELLO`
   * promised, and handed to the socket when the slot opens. Refusing them would
   * tell the client its own open stream never existed.
   */
  enqueue(frame) {
    const timer = setTimeout(() => {
      const at = this.connectQueue.findIndex((entry) => entry.frame === frame);
      if (at < 0) return;
      this.connectQueue.splice(at, 1);
      this.parked.delete(frame.stream);
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(CODE.DEST_TIMEOUT, "no connection slot opened within 15 s"),
      );
    }, 15_000);
    this.connectQueue.push({ frame, timer });
    this.parked.set(frame.stream, { chunks: [], bytes: 0, fin: false });
    this.log("queued", { stream: frame.stream, waiting: this.connectQueue.length });
  }

  /** The stream window the `HELLO` advertised: how much a queued stream may hold. */
  parkedLimit() {
    return LIMITS.streamWindow;
  }

  /**
   * Holds bytes for a stream whose CONNECT is queued, up to the window the
   * `HELLO` granted. Past that the client has spent credit it was never given,
   * which is flow control's own answer rather than a wait.
   */
  park(frame) {
    const held = this.parked.get(frame.stream);
    if (!held) return false;
    if (frame.payload.length === 0) return true;
    if (held.bytes + frame.payload.length > this.parkedLimit()) {
      this.unpark(frame.stream);
      this.sendFrame(
        FRAME.RESET,
        frame.stream,
        encodeReset(CODE.FLOW_CONTROL_ERROR, "the stream window was already spent while queued"),
      );
      return true;
    }
    held.chunks.push(frame.payload.slice());
    held.bytes += frame.payload.length;
    return true;
  }

  /** Forgets a parked stream and the CONNECT that would have carried it. */
  unpark(stream) {
    this.parked.delete(stream);
    const at = this.connectQueue.findIndex((entry) => entry.frame.stream === stream);
    if (at >= 0) {
      clearTimeout(this.connectQueue[at].timer);
      this.connectQueue.splice(at, 1);
    }
  }

  /** Hands a queued stream's held bytes to the socket, in the order they came. */
  async flushParked(stream, held) {
    for (const chunk of held.chunks) {
      try {
        await stream.writer.write(chunk);
      } catch (error) {
        this.resetStream(stream, CODE.INTERNAL, String(error?.message ?? error));
        return;
      }
      this.sendFrame(FRAME.WINDOW, stream.id, u32(chunk.length));
    }
    if (held.fin) {
      try {
        await stream.writer.close();
      } catch {}
      this.finish(stream);
    }
  }

  drainQueue() {
    while (!this.closed && this.streams.size < this.policy.maxStreams && this.connectQueue.length > 0) {
      const next = this.connectQueue.shift();
      clearTimeout(next.timer);
      this.chain = this.chain.then(() => this.connect(next.frame));
    }
  }

  async onData(frame) {
    const stream = this.streams.get(frame.stream);
    if (!stream) {
      if (this.park(frame)) return;
      this.sendFrame(FRAME.RESET, frame.stream, encodeReset(CODE.INVALID_STREAM, "no such stream"));
      return;
    }
    if (frame.payload.length === 0) return;
    try {
      await stream.writer.write(frame.payload);
      this.sendFrame(FRAME.WINDOW, frame.stream, u32(frame.payload.length));
    } catch (error) {
      this.resetStream(stream, CODE.INTERNAL, String(error?.message ?? error));
    }
  }

  onWindow(frame) {
    const stream = this.streams.get(frame.stream);
    if (!stream) return;
    stream.credit += new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0, true);
    stream.pending.splice(0).forEach((resolve) => resolve());
  }

  async onFin(frame) {
    const stream = this.streams.get(frame.stream);
    if (!stream) {
      const held = this.parked.get(frame.stream);
      if (held) held.fin = true;
      return;
    }
    try {
      await stream.writer.close();
    } catch {}
    this.finish(stream);
  }

  async onReset(frame) {
    const stream = this.streams.get(frame.stream);
    if (!stream) {
      this.unpark(frame.stream);
      return;
    }
    const { code, reason } = decodeReset(frame.payload);
    this.log("reset", { stream: frame.stream, code, reason });
    this.resetStream(stream, CODE.INTERNAL, "closed by the client");
  }

  /** Reads the socket and forwards it, spending the client's credit. */
  async pump(stream) {
    const reader = stream.socket.readable.getReader();
    for (;;) {
      if (stream.closed) {
        reader.cancel().catch(() => {});
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        this.sendFrame(FRAME.FIN, stream.id, new Uint8Array(0));
        this.finish(stream);
        return;
      }
      let at = 0;
      while (at < value.length) {
        await this.waitForCredit(stream);
        if (stream.closed) return;
        const take = Math.min(value.length - at, stream.credit, this.peerMaxFrame, 16384);
        this.sendFrame(FRAME.DATA, stream.id, value.subarray(at, at + take));
        stream.credit -= take;
        at += take;
      }
    }
  }

  waitForCredit(stream) {
    if (stream.credit > 0) return Promise.resolve();
    return new Promise((resolve) => stream.pending.push(resolve));
  }

  finish(stream) {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream.id);
    stream.socket.close?.();
    this.drainQueue();
  }

  resetStream(stream, code, reason) {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream.id);
    if (!this.closed) this.sendFrame(FRAME.RESET, stream.id, encodeReset(code, reason));
    stream.writer.abort?.(reason)?.catch?.(() => {});
    stream.socket.close?.();
    this.drainQueue();
  }

  sendFrame(type, stream, payload) {
    if (this.closed) return;
    const frame = encodeFrame(type, stream, payload);
    this.bytesOut += frame.length;
    this.send(frame);
  }

  fatal(code, reason) {
    if (this.closed) return;
    this.sendFrame(FRAME.ERROR, 0, encodeReset(code, reason));
    this.shutdown();
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.connectQueue.splice(0)) clearTimeout(waiting.timer);
    this.parked.clear();
    for (const stream of [...this.streams.values()]) {
      this.resetStream(stream, CODE.INTERNAL, "relay closed");
    }
    this.closeTransport?.();
  }
}

function u32(n) {
  const w = new Writer();
  w.u32(n);
  return w.bytes();
}

/**
 * Which hosts a CONNECT may name. Empty policy admits any host that is not an
 * obvious way back into the platform's own network: loopback, a private range,
 * a link-local or metadata address, or a name that only resolves internally.
 * DNS rebinding is not modelled here — the platform resolves the name, and a
 * public relay is not a trust boundary for its operator's network anyway; see
 * README, "Abuse surface".
 */
export function allowedHost(host, allowlist, allowPrivate = false) {
  const name = String(host).trim().toLowerCase().replace(/\.$/, "");
  if (name === "") return false;
  // `allowPrivate` is the one waiver: a relay that is not a public relay (the
  // browser gate's loopback fixtures, the reference relay's --allow-private).
  // A deployment must never set it.
  if (!allowPrivate && isPrivateName(name)) return false;
  if (!allowlist || allowlist.length === 0) return true;
  const bare = name.startsWith("www.") ? name.slice(4) : name;
  return allowlist.some((entry) => {
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      return name.endsWith(`.${suffix}`) || name === suffix;
    }
    return bare === entry || name === entry || name.endsWith(`.${entry}`);
  });
}

export function isPrivateName(name) {
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (name.endsWith(".local") || name.endsWith(".internal") || name.endsWith(".home.arpa")) return true;
  if (/^\[[0-9a-f:]+\]$/.test(name)) {
    const inner = name.slice(1, -1);
    if (inner === "::1" || inner === "::") return true;
    if (/^f[cd]/.test(inner) || /^fe[89ab]/.test(inner)) return true;
    if (inner.startsWith("::ffff:")) return isPrivateV4(inner.slice(7));
    return false;
  }
  return isPrivateV4(name);
}

function isPrivateV4(name) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export { ProtocolError };
