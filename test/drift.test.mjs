// The drift guard between the two workers.
//
// This shell ships a copy of wayfarer's service worker. A copy is fine; a copy
// nobody checks is how the two diverged twice already — a fix in one and not the
// other, and a page that described a stack the shipped file did not have.
//
// So the copy is pinned by digest, file by file, in client/worker-pin.json:
//
//   shared  byte-identical to getwtp/wayfarer at `upstream.commit`, digest
//           checked here, and re-fetched from GitHub when the network is there
//           (DRIFT_NETWORK=1, which CI sets)
//   shells  allowed to differ, each difference named with a probe that proves it
//           still exists — a stale name fails as loudly as a changed byte
//   anything else is not allowed to differ at all
//
// The point is not ceremony: the token check, the URL decode and the jar are the
// three files a security fix lands in, and this test is what makes "it is in
// both copies" a fact rather than a claim.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, "..", "client");
const pin = JSON.parse(readFileSync(path.join(CLIENT, "worker-pin.json"), "utf8"));

const read = (name) => readFileSync(path.join(CLIENT, name), "utf8");
const digest = (text) => createHash("sha256").update(text).digest("hex");
const raw = (name) =>
  `https://raw.githubusercontent.com/${pin.upstream.repo}/${pin.upstream.commit}/browser/${name}`;

test("every shared file is the one the pin names, byte for byte", () => {
  for (const [name, want] of Object.entries(pin.shared)) {
    assert.equal(digest(read(name)), want, `${name} is not the pinned copy; if this is deliberate, bump the pin`);
  }
});

test("a shell does not grow a copy of the code the pin says is shared", () => {
  for (const name of Object.keys(pin.shells)) {
    const text = read(name);
    for (const forbidden of pin.forbidden_in_shells) {
      assert.ok(!text.includes(forbidden), `${name} defines ${forbidden}: that belongs in a shared file`);
    }
  }
});

test("each named difference still exists", () => {
  for (const [name, entry] of Object.entries(pin.shells)) {
    const text = read(name);
    for (const difference of entry.differs) {
      assert.ok(text.includes(difference.probe), `${name} no longer differs by "${difference.what}" — update the pin`);
    }
  }
});

/** The text of `function <name>(...) { ... }`, braces balanced. */
function sliceFunction(text, name) {
  const at = text.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `no function ${name} in this file`);
  let depth = 0;
  let seen = false;
  for (let i = at; i < text.length; i += 1) {
    if (text[i] === "{") {
      depth += 1;
      seen = true;
    } else if (text[i] === "}") {
      depth -= 1;
      if (seen && depth === 0) return text.slice(at, i + 1);
    }
  }
  throw new Error(`function ${name} is not closed`);
}

test("the functions both shells must hold are the same function", async (t) => {
  if (!process.env.DRIFT_NETWORK) {
    t.skip("set DRIFT_NETWORK=1 to fetch the pinned upstream (CI does)");
    return;
  }
  const response = await fetch(raw("sw.js"));
  assert.equal(response.status, 200);
  const upstream = await response.text();
  const worker = read("sw.js");
  for (const name of pin.duplicated_in_both_shells ?? []) {
    assert.equal(
      sliceFunction(worker, name),
      sliceFunction(upstream, name),
      `${name} in client/sw.js is not the one in wayfarer's browser/sw.js`,
    );
  }
});

test("the pinned upstream still has the bytes this copy claims", async (t) => {
  if (!process.env.DRIFT_NETWORK) {
    t.skip("set DRIFT_NETWORK=1 to fetch the pinned upstream (CI does)");
    return;
  }
  for (const [name, want] of Object.entries(pin.shared)) {
    const response = await fetch(raw(name));
    assert.equal(response.status, 200, `${raw(name)} answered ${response.status}`);
    assert.equal(digest(await response.text()), want, `${name} at ${pin.upstream.commit} is not the pinned digest`);
  }
});

test("the shipped worker's request line carries the target, never the token", async () => {
  // The invariant Marlowe asked to see asserted rather than reasoned about. The
  // shipped request builder and the shipped URL decoder are the pair in question,
  // and the token they are given here is a real one.
  const { createTokens } = await import("../client/token.js");
  const { targetFor } = await import("../client/proxy-url.js");
  const { requestHead } = await import("../client/request.js");
  const tokens = createTokens();
  const { token } = tokens.mint("http://127.0.0.1:8080/dir/page");
  const at = `/sw/${token}/${encodeURIComponent("http://127.0.0.1:8080/a/b?q=1")}`;
  const parsed = targetFor(at, "", tokens);
  assert.equal(parsed.ok, true);
  const head = requestHead(new Request(`https://shell.test${at}`), parsed.target, {
    cookie: null,
    length: 0,
    userAgent: "demo-proxy/0.1",
  });
  assert.equal(head.split("\r\n")[0], "GET /a/b?q=1 HTTP/1.1");
  assert.ok(!head.includes(token), "the token reached the origin");
  assert.ok(!head.includes("wt1_"), "some form of the token reached the origin");
});

test("the shipped worker verifies a token before the jar answers", () => {
  const worker = read("sw.js");
  const verified = worker.indexOf("targetFor(url.pathname");
  const cookie = worker.indexOf("jar.headerFor(");
  assert.ok(verified > 0, "the worker never asks proxy-url.js to decode and verify");
  assert.ok(cookie > verified, "the jar is consulted before the token is verified");
});
