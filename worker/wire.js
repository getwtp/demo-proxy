// WTP draft 01 framing, as the relay reads and writes it.
//
// Four fields per frame — type, flags, stream id, length — little-endian, with
// stream ids and lengths as LEB128 varints. This module knows no sockets: it
// turns bytes into frames and back, and nothing else.

export const PREFACE = new TextEncoder().encode("WFAR/1\r\n");

export const FRAME = {
  HELLO: 0x01,
  CONNECT: 0x02,
  DATA: 0x03,
  WINDOW: 0x04,
  FIN: 0x05,
  RESET: 0x06,
  PING: 0x08,
  PONG: 0x09,
  GOAWAY: 0x0a,
  ERROR: 0x0b,
  RESOLVE: 0x0c,
  RESOLVED: 0x0d,
  EXT: 0x0e,
};

export const CODE = {
  PROTOCOL_VIOLATION: 0x0001,
  UNSUPPORTED_VERSION: 0x0002,
  FLOW_CONTROL_ERROR: 0x0003,
  FRAME_TOO_LARGE: 0x0004,
  STREAM_LIMIT: 0x0005,
  INVALID_STREAM: 0x0006,
  INTERNAL: 0x0007,
  NO_COMMON_CAPABILITY: 0x0008,
  UNAUTHORIZED: 0x0101,
  QUOTA_EXCEEDED: 0x0102,
  THROTTLED: 0x0103,
  BLOCKED_BY_POLICY: 0x0104,
  DEST_UNREACHABLE: 0x0201,
  DEST_REFUSED: 0x0202,
  DEST_TIMEOUT: 0x0203,
  DEST_INVALID: 0x0204,
  DNS_FAILURE: 0x0205,
};

export const CAPS = {
  CARRIER: 0x01,
  PRIORITY: 0x03,
  RESOLVE: 0x04,
  QUOTA: 0x05,
};

export const LIMITS = {
  version: 1,
  maxStreams: 64,
  streamWindow: 262144,
  sessionWindow: 8388608,
  maxFrame: 65536,
};

export class ProtocolError extends Error {}

export function varint(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function readVarint(buf, at) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (at + i >= buf.length) return null;
    const byte = buf[at + i];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (i > 0 && byte === 0) throw new ProtocolError("non-minimal varint");
      return { value, next: at + i + 1 };
    }
    shift += 7;
  }
  throw new ProtocolError("varint too long");
}

function readFrame(buf) {
  if (buf.length < 2) return null;
  const type = buf[0];
  const flags = buf[1];
  const stream = readVarint(buf, 2);
  if (!stream) return null;
  const length = readVarint(buf, stream.next);
  if (!length) return null;
  if (length.value > LIMITS.maxFrame) throw new ProtocolError("frame too large");
  const start = length.next;
  if (buf.length < start + length.value) return null;
  return {
    frame: {
      type,
      flags,
      stream: stream.value,
      payload: buf.subarray(start, start + length.value),
    },
    consumed: start + length.value,
  };
}

export function encodeFrame(type, stream, payload = new Uint8Array(0), flags = 0) {
  const head = [type, flags, ...varint(stream), ...varint(payload.length)];
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

export function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export class Writer {
  constructor() {
    this.parts = [];
  }

  u8(v) {
    this.parts.push(new Uint8Array([v & 0xff]));
    return this;
  }

  u16(v) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.parts.push(b);
    return this;
  }

  u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.parts.push(b);
    return this;
  }

  string(text) {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    if (bytes.length > 255) throw new ProtocolError("string too long");
    this.u8(bytes.length);
    this.parts.push(bytes);
    return this;
  }

  varint(v) {
    this.parts.push(new Uint8Array(varint(v)));
    return this;
  }

  bytes() {
    return concat(this.parts);
  }
}

export class Reader {
  constructor(payload) {
    this.view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    this.bytes_ = payload;
    this.at = 0;
  }

  u8() {
    if (this.at + 1 > this.bytes_.length) throw new ProtocolError("short read");
    return this.bytes_[this.at++];
  }

  u16() {
    if (this.at + 2 > this.bytes_.length) throw new ProtocolError("short read");
    const v = this.view.getUint16(this.at, true);
    this.at += 2;
    return v;
  }

  u32() {
    if (this.at + 4 > this.bytes_.length) throw new ProtocolError("short read");
    const v = this.view.getUint32(this.at, true);
    this.at += 4;
    return v;
  }

  string() {
    return this.raw(this.u8());
  }

  raw(n) {
    if (this.at + n > this.bytes_.length) throw new ProtocolError("short read");
    const out = this.bytes_.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  varint() {
    const got = readVarint(this.bytes_, this.at);
    if (!got) throw new ProtocolError("short varint");
    this.at = got.next;
    return got.value;
  }

  get done() {
    return this.at >= this.bytes_.length;
  }
}

/** A resumable parser: the preface first, then frames as they complete. */
export class FrameReader {
  constructor() {
    this.buffer = new Uint8Array(0);
    this.preface = false;
  }

  push(chunk) {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;

    if (!this.preface) {
      if (this.buffer.length < PREFACE.length) {
        for (let i = 0; i < this.buffer.length; i++) {
          if (this.buffer[i] !== PREFACE[i]) throw new ProtocolError("bad preface");
        }
        return [];
      }
      for (let i = 0; i < PREFACE.length; i++) {
        if (this.buffer[i] !== PREFACE[i]) throw new ProtocolError("bad preface");
      }
      this.buffer = this.buffer.subarray(PREFACE.length);
      this.preface = true;
    }

    const frames = [];
    for (;;) {
      const frame = readFrame(this.buffer);
      if (!frame) break;
      frames.push(frame.frame);
      this.buffer = this.buffer.subarray(frame.consumed);
    }
    return frames;
  }
}

// Draft 01 §4.1: version, session id, auth token, four limits, max datagram,
// then the capability list. A v1 capability entry is `id, len, value`.
export function encodeHello({ version = LIMITS.version, caps = [] } = {}) {
  const w = new Writer();
  w.u16(version);
  w.u8(0);
  w.u16(0);
  w.u32(LIMITS.maxStreams);
  w.u32(LIMITS.streamWindow);
  w.u32(LIMITS.sessionWindow);
  w.u32(LIMITS.maxFrame);
  w.u16(0);
  const capBytes = new Writer();
  for (const { id, value = new Uint8Array(0) } of caps) {
    capBytes.u8(id);
    capBytes.u8(value.length);
    capBytes.parts.push(value);
  }
  const encoded = capBytes.bytes();
  w.varint(encoded.length);
  w.parts.push(encoded);
  return w.bytes();
}

export function decodeHello(payload) {
  const r = new Reader(payload);
  const version = r.u16();
  const session = r.raw(r.u8());
  const token = r.raw(r.u16());
  return {
    version,
    session,
    token,
    maxStreams: r.u32(),
    streamWindow: r.u32(),
    sessionWindow: r.u32(),
    maxFrame: r.u32(),
    maxDatagram: r.u16(),
  };
}

export function decodeConnect(payload) {
  const r = new Reader(payload);
  const proto = r.u8();
  const port = r.u16();
  const host = new TextDecoder().decode(r.string());
  const opts = decodeOptions(r.done ? new Uint8Array(0) : r.raw(r.varint()));
  return { proto, port, host, opts };
}

function decodeOptions(bytes) {
  const opts = [];
  const r = new Reader(bytes);
  while (!r.done) {
    const type = r.u8();
    opts.push({ type, value: r.raw(r.u8()) });
  }
  return opts;
}

export function encodeReset(code, reason = "") {
  const w = new Writer();
  w.u16(code);
  w.string(String(reason).slice(0, 128));
  return w.bytes();
}

export function decodeReset(payload) {
  const r = new Reader(payload);
  const code = r.u16();
  return { code, reason: r.done ? "" : new TextDecoder().decode(r.string()) };
}
