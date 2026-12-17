// Who may mint, at the level of the decision rather than the browser.
//
// `test/mint-gate.mjs` drives the shapes a page can create; this holds the rule
// they are answered by, including the one shape the demo cannot reach: a worker
// that was never told which document is its shell mints for nobody, and says so
// with a phase of its own.

import assert from "node:assert/strict";
import test from "node:test";

import { mayMint, shellOf } from "../client/bind-gate.js";

const SHELL = "https://demo.vaultless.dev/";
const WORKER = "https://demo.vaultless.dev/sw.js?shell=%2F";
const client = (url, frameType = "top-level") => ({ url, frameType });

test("the shell's own document may mint", () => {
  assert.deepEqual(mayMint(client(SHELL), WORKER), { ok: true });
});

test("a worker that was not told its shell mints for nobody", () => {
  assert.deepEqual(mayMint(client(SHELL), "https://demo.vaultless.dev/sw.js"), { ok: false, phase: "no-shell" });
  // A declaration pointing into the prefix it grants permission for is not one.
  assert.deepEqual(shellOf("https://demo.vaultless.dev/sw.js?shell=%2Fsw%2Fpage"), { ok: false, phase: "no-shell" });
  assert.deepEqual(shellOf("https://demo.vaultless.dev/sw.js?shell=%2Fsw"), { ok: false, phase: "no-shell" });
});

test("the clients a proxied page can create are not the shell", () => {
  for (const path of ["/swx", "/sw", "/sw.js", "/index.html"]) {
    const answer = mayMint(client(`https://demo.vaultless.dev${path}?shell=%2F`), WORKER);
    assert.deepEqual(answer, { ok: false, phase: "not-the-shell" }, `${path} may not mint`);
  }
});

test("a nested frame is refused even at the shell's path", () => {
  assert.deepEqual(mayMint(client(SHELL, "nested"), WORKER), { ok: false, phase: "not-the-shell" });
});

test("a refusal names a phase and never an origin", () => {
  const refusals = [
    mayMint(client("https://demo.vaultless.dev/swx"), WORKER),
    mayMint(null, WORKER),
    mayMint(client(SHELL), "https://demo.vaultless.dev/sw.js"),
  ];
  for (const answer of refusals) {
    assert.equal(answer.ok, false);
    assert.match(answer.phase, /^[a-z-]+$/, `a phase was not a name: ${answer.phase}`);
    assert.ok(!answer.phase.includes("."), `a phase leaked an origin: ${answer.phase}`);
  }
});
