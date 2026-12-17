// The token is origin-bound, and the deployment now answers on more than one
// hostname. Two origins mean two service workers, two token tables and two
// sessions; a token minted under one must mean nothing under the other. This
// asserts that at the layer that decides it, without a browser in the way.

import assert from "node:assert/strict";
import test from "node:test";

import { createTokens } from "../client/token.js";

const TARGET = "https://www.wikipedia.org/";
const OTHER = "https://news.ycombinator.com/";

test("a token minted by one shell's worker is unknown to another's", () => {
  const workersDev = createTokens(() => 1_000);
  const customDomain = createTokens(() => 1_000);

  const minted = workersDev.mint(TARGET);
  assert.equal(workersDev.verify(minted.token).ok, true, "the worker that minted it does not accept it");

  const elsewhere = customDomain.verify(minted.token);
  assert.equal(elsewhere.ok, false, "a token minted elsewhere was accepted");
  assert.equal(elsewhere.phase, "token-unknown");
  assert.equal(customDomain.size(), 0, "presenting a foreign token took a slot in the table");
});

test("a token whose encoded origin was edited is a mismatch, not a target", () => {
  const tokens = createTokens(() => 1_000);
  const minted = tokens.mint(TARGET);
  const id = minted.token.slice("wt1_".length, minted.token.indexOf("."));
  const edited = `wt1_${id}.${Buffer.from(OTHER).toString("base64url")}`;

  const checked = tokens.verify(edited);
  assert.equal(checked.ok, false, "an edited token was accepted");
  assert.equal(checked.phase, "token-mismatch");
});

test("a refusal names the phase and never the origin it was bound to", () => {
  const tokens = createTokens(() => 1_000);
  const minted = tokens.mint(TARGET);
  tokens.verify(minted.token);

  const expired = createTokens(() => 1_000).verify(minted.token);
  const unknown = tokens.verify("wt1_" + "0".repeat(32) + "." + Buffer.from(OTHER).toString("base64url"));
  for (const refusal of [expired, unknown]) {
    assert.equal(refusal.ok, false);
    assert.deepEqual(Object.keys(refusal), ["ok", "phase"], "a refusal carried more than its phase");
    assert.ok(!JSON.stringify(refusal).includes("wikipedia.org"), "a refusal named an origin");
  }
});

test("two documents on one origin are two tokens, and each keeps its own base", () => {
  const tokens = createTokens(() => 1_000);
  const first = tokens.mint(TARGET);
  const second = tokens.mint(OTHER);
  assert.notEqual(first.token, second.token, "two documents shared one token");
  assert.equal(tokens.verify(second.token).base, OTHER);
  assert.equal(tokens.verify(first.token).base, TARGET);
});
