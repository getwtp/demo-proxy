// The relay's own two pieces: the wire codec and the policy that decides what a
// stranger may dial. Both are pure, so this runs without a Worker or a browser.

import assert from "node:assert/strict";
import test from "node:test";

import { allowedHost, Relay } from "../worker/relay.js";
import {
  CODE,
  FRAME,
  FrameReader,
  PREFACE,
  decodeConnect,
  decodeHello,
  decodeReset,
  encodeFrame,
  encodeHello,
  encodeReset,
  ProtocolError,
  Reader,
  Writer,
} from "../worker/wire.js";

const concat = (...parts) => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

test("a HELLO advertises v1 with a v1 capability list", () => {
  const payload = encodeHello({
    caps: [
      { id: 0x01, value: new Uint8Array([1]) },
      { id: 0x04, value: new Uint8Array(0) },
    ],
  });
  const hello = decodeHello(payload);
  assert.equal(hello.version, 1);
  assert.equal(hello.maxStreams, 64);
  assert.equal(hello.streamWindow, 262144);
  assert.equal(hello.sessionWindow, 8388608);
  assert.equal(hello.maxFrame, 65536);

  const r = new Reader(payload);
  r.u16();
  r.raw(r.u8());
  r.raw(r.u16());
  r.u32();
  r.u32();
  r.u32();
  r.u32();
  r.u16();
  const caps = r.raw(r.varint());
  assert.equal(caps.length, 5, "two caps: id, len, value each, and the second value is empty");
  assert.deepEqual([...caps], [0x01, 1, 1, 0x04, 0]);
});

test("frames round-trip, and the reader waits for the rest of one", () => {
  const reader = new FrameReader();
  const frame = encodeFrame(FRAME.DATA, 7, new TextEncoder().encode("hello"));
  assert.deepEqual(reader.push(PREFACE), [], "the preface alone is not a frame");
  assert.deepEqual(reader.push(frame.subarray(0, 4)), [], "a partial frame yields nothing");
  const frames = reader.push(frame.subarray(4));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, FRAME.DATA);
  assert.equal(frames[0].stream, 7);
  assert.equal(new TextDecoder().decode(frames[0].payload), "hello");
});

test("a bad preface and a non-minimal varint are both refusals", () => {
  assert.throws(() => new FrameReader().push(new TextEncoder().encode("WFAR/2\r\n")), ProtocolError);
  const bad = concat(PREFACE, new Uint8Array([FRAME.PING, 0, 0x80, 0x00, 0x00]));
  assert.throws(() => new FrameReader().push(bad), ProtocolError);
});

test("CONNECT decodes the host and port it was given", () => {
  const w = new Writer();
  w.u8(1);
  w.u16(443);
  w.string("example.com");
  w.varint(0);
  const connect = decodeConnect(w.bytes());
  assert.equal(connect.proto, 1);
  assert.equal(connect.port, 443);
  assert.equal(connect.host, "example.com");
});

test("a reset carries its code and reason", () => {
  const reset = decodeReset(encodeReset(CODE.BLOCKED_BY_POLICY, "port 25"));
  assert.equal(reset.code, CODE.BLOCKED_BY_POLICY);
  assert.equal(reset.reason, "port 25");
});

test("the host policy refuses a way back into the network it runs on", () => {
  assert.equal(allowedHost("example.com", []), true);
  assert.equal(allowedHost("127.0.0.1", []), false);
  assert.equal(allowedHost("localhost", []), false);
  assert.equal(allowedHost("10.0.0.1", []), false);
  assert.equal(allowedHost("192.168.1.1", []), false);
  assert.equal(allowedHost("172.20.3.4", []), false);
  assert.equal(allowedHost("169.254.169.254", []), false);
  assert.equal(allowedHost("::1".replace(/(.*)/, "[$1]"), []), false);
  assert.equal(allowedHost("metadata.internal", []), false);
});

test("the loopback waiver is opt-in, and off by default", () => {
  assert.equal(allowedHost("127.0.0.1", [], true), true);
  assert.equal(allowedHost("localhost", [], true), true);
  assert.equal(allowedHost("127.0.0.1", [], false), false);
  assert.equal(allowedHost("localhost", []), false);
});

test("a pinned host list matches suffixes and wildcards only", () => {
  const list = ["example.com", "*.wikipedia.org"];
  assert.equal(allowedHost("example.com", list), true);
  assert.equal(allowedHost("www.example.com", list), true);
  assert.equal(allowedHost("en.wikipedia.org", list), true);
  assert.equal(allowedHost("wikipedia.org", list), true, "the bare domain of a wildcard is admitted");
  assert.equal(allowedHost("evil-example.com", list), false);
  assert.equal(allowedHost("notwikipedia.org", list), false);
});

/** A relay over a scripted dial, so policy answers without a socket. */
function harness({ policy = {}, bytes = [] } = {}) {
  const sent = [];
  const written = [];
  const relay = new Relay({
    policy: { ports: [443], hosts: [], maxStreams: 8, maxConnects: 4, ...policy },
    dial: async () => ({
      readable: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          for (const chunk of bytes) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
      writable: new WritableStream({
        write(chunk) {
          written.push(new Uint8Array(chunk));
        },
      }),
      close() {},
    }),
    send: (frame) => sent.push(frame),
    close: () => {},
  });
  const frames = () => {
    const reader = new FrameReader();
    const all = [];
    for (const chunk of sent) all.push(...reader.push(chunk));
    return all;
  };
  // The preface belongs to the carrier, not to every frame: a second one is a
  // second carrier's bytes, which is exactly what the reader must reject.
  relay.accept(PREFACE);
  const say = (type, stream, payload) => relay.accept(encodeFrame(type, stream, payload));
  return { relay, sent, written, frames, say };
}

const hello = (extra = {}) =>
  encodeHello({ caps: [{ id: 0x04, value: new Uint8Array(0) }], ...extra });

test("the relay sends its preface and HELLO before it hears anything", () => {
  const h = harness();
  h.relay.start();
  assert.deepEqual([...h.sent[0]], [...PREFACE]);
  const frames = h.frames();
  assert.equal(frames[0].type, FRAME.HELLO);
  assert.equal(decodeHello(frames[0].payload).version, 1);
});

test("a port outside the policy is reset, not dialled", async () => {
  const h = harness();
  h.relay.start();
  h.say(FRAME.HELLO, 0, hello());
  const w = new Writer();
  w.u8(1);
  w.u16(25);
  w.string("example.com");
  w.varint(0);
  h.say(FRAME.CONNECT, 1, w.bytes());
  await new Promise((r) => setTimeout(r, 20));
  const reset = h.frames().find((f) => f.type === FRAME.RESET && f.stream === 1);
  assert.ok(reset, "expected a RESET for the stream");
  assert.equal(decodeReset(reset.payload).code, CODE.BLOCKED_BY_POLICY);
  assert.equal(h.written.length, 0, "nothing was written to a socket");
});

test("an allowed CONNECT carries bytes both ways", async () => {
  // The socket answers only when the test says so, so "the client's bytes
  // reached the origin" is observed before the origin has said anything.
  const sent = [];
  const written = [];
  const encoder = new TextEncoder();
  let reply = () => {};
  const relay = new Relay({
    policy: { ports: [443], hosts: [], maxStreams: 8, maxConnects: 4 },
    dial: async () => ({
      readable: new ReadableStream({
        start(controller) {
          reply = (bytes) => {
            controller.enqueue(bytes);
            controller.close();
          };
        },
      }),
      writable: new WritableStream({
        write(chunk) {
          written.push(new Uint8Array(chunk));
        },
      }),
      close() {},
    }),
    send: (frame) => sent.push(frame),
    close: () => {},
  });
  relay.accept(PREFACE);
  relay.start();
  relay.accept(encodeFrame(FRAME.HELLO, 0, hello()));
  const w = new Writer();
  w.u8(1);
  w.u16(443);
  w.string("example.com");
  w.varint(0);
  relay.accept(encodeFrame(FRAME.CONNECT, 1, w.bytes()));
  await new Promise((r) => setTimeout(r, 20));

  relay.accept(encodeFrame(FRAME.DATA, 1, encoder.encode("GET / HTTP/1.1\r\n\r\n")));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(new TextDecoder().decode(written[0]), "GET / HTTP/1.1\r\n\r\n");

  reply(encoder.encode("HTTP/1.1 200 OK\r\n"));
  await new Promise((r) => setTimeout(r, 40));

  const reader = new FrameReader();
  const frames = [];
  for (const chunk of sent) frames.push(...reader.push(chunk));
  assert.ok(frames.some((f) => f.type === FRAME.WINDOW && f.stream === 1), "credit came back for the bytes");
  assert.ok(frames.some((f) => f.type === FRAME.DATA && f.stream === 1), "the origin's bytes were carried");
  assert.ok(frames.some((f) => f.type === FRAME.FIN && f.stream === 1), "the close was carried");
});

test("streams past the socket ceiling wait in a queue instead of failing", async () => {
  const dials = [];
  const sockets = [];
  const relay = new Relay({
    policy: { ports: [443], hosts: [], maxStreams: 1, maxConnects: 8 },
    dial: async (host) => {
      dials.push(host);
      let end;
      const socket = {
        readable: new ReadableStream({
          start(controller) {
            end = () => {
              controller.close();
            };
          },
        }),
        writable: new WritableStream({ write() {} }),
        close() {},
      };
      sockets.push({ socket, end });
      return socket;
    },
    send: () => {},
    close: () => {},
  });
  relay.accept(PREFACE);
  relay.start();
  relay.accept(encodeFrame(FRAME.HELLO, 0, hello()));
  const connect = (stream) => {
    const w = new Writer();
    w.u8(1);
    w.u16(443);
    w.string(`host${stream}.example`);
    w.varint(0);
    relay.accept(encodeFrame(FRAME.CONNECT, stream, w.bytes()));
  };
  connect(1);
  connect(2);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(dials, ["host1.example"], "the second waits for a slot");

  sockets[0].end();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(dials, ["host1.example", "host2.example"], "the queued CONNECT dials when the slot frees");
  relay.shutdown();
});

test("CONNECT before HELLO is a protocol violation", async () => {
  const h = harness();
  h.relay.start();
  const w = new Writer();
  w.u8(1);
  w.u16(443);
  w.string("example.com");
  w.varint(0);
  h.say(FRAME.CONNECT, 1, w.bytes());
  await new Promise((r) => setTimeout(r, 20));
  const error = h.frames().find((f) => f.type === FRAME.ERROR);
  assert.ok(error);
  assert.equal(decodeReset(error.payload).code, CODE.PROTOCOL_VIOLATION);
});

test("a session that exhausts its CONNECT budget is told why", async () => {
  const h = harness({ policy: { maxConnects: 1 } });
  h.relay.start();
  h.say(FRAME.HELLO, 0, hello());
  const connect = (stream) => {
    const w = new Writer();
    w.u8(1);
    w.u16(443);
    w.string("example.com");
    w.varint(0);
    h.say(FRAME.CONNECT, stream, w.bytes());
  };
  connect(1);
  await new Promise((r) => setTimeout(r, 40));
  connect(2);
  await new Promise((r) => setTimeout(r, 40));
  const reset = h.frames().find((f) => f.type === FRAME.RESET && f.stream === 2);
  assert.ok(reset);
  assert.equal(decodeReset(reset.payload).code, CODE.QUOTA_EXCEEDED);
});

// The gate this exists for: a page with more subresources than the relay has
// sockets. Workers allows six outbound sockets, so the seventh CONNECT waits —
// and the page writes on that stream the moment it opens it, because it was
// told the stream is open. On the parent those bytes were answered with
// `INVALID_STREAM` ("no such stream"), which is a lie about a stream this relay
// had accepted, and the page died on the first TLS record.
test("bytes written on a queued stream are held and delivered, not refused", async () => {
  const sockets = [];
  const written = [];
  const sent = [];
  const reader = new FrameReader();
  const relay = new Relay({
    policy: { ports: [443], hosts: [], maxStreams: 1, maxConnects: 8 },
    dial: async (host) => {
      let end;
      const socket = {
        readable: new ReadableStream({
          start(controller) {
            end = () => controller.close();
          },
        }),
        writable: new WritableStream({
          write(chunk) {
            written.push({ host, bytes: [...new Uint8Array(chunk)] });
          },
        }),
        close() {},
      };
      sockets.push({ socket, end });
      return socket;
    },
    send: (frame) => sent.push(...reader.push(frame)),
    close: () => {},
  });
  relay.accept(PREFACE);
  relay.start();
  relay.accept(encodeFrame(FRAME.HELLO, 0, hello()));
  const connect = (stream, host) => {
    const w = new Writer();
    w.u8(1);
    w.u16(443);
    w.string(host);
    w.varint(0);
    relay.accept(encodeFrame(FRAME.CONNECT, stream, w.bytes()));
  };
  const data = (stream, text) => relay.accept(encodeFrame(FRAME.DATA, stream, new TextEncoder().encode(text)));

  connect(1, "first.example");
  connect(2, "second.example");
  await new Promise((r) => setTimeout(r, 40));
  // The page does not wait for the slot: what it writes first is a ClientHello.
  data(2, "hello-from-a-queued-stream");
  await new Promise((r) => setTimeout(r, 40));

  const refused = sent.filter((f) => f.type === FRAME.RESET && f.stream === 2);
  assert.deepEqual(refused, [], "an accepted stream is not told it never existed");

  sockets[0].end();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    written.filter((w) => w.host === "second.example").map((w) => String.fromCharCode(...w.bytes)),
    ["hello-from-a-queued-stream"],
    "the queued stream's bytes reach its socket, in the order they came",
  );
  assert.ok(
    sent.some((f) => f.type === FRAME.WINDOW && f.stream === 2),
    "and the client is given its credit back only once the socket took the bytes",
  );
  relay.shutdown();
});
