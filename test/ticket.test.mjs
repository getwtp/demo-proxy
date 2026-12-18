// The account ticket this Worker mints (accounts-and-quotas.md §1).
//
// Two halves of one format, and this file is the test that they meet. The relay
// verifies with RustCrypto's HMAC-SHA256 and this Worker signs with
// `crypto.subtle`'s; the vector below is asserted in both repositories, so either
// side moving its encoding fails here or in getwtp/posthouse's `tests/ticket.rs`.
//
// The route is driven directly rather than through `wrangler dev`, because what
// is under test is the mint — the bytes, the key's handling, the rate — and a
// workerd round trip would add a build to every assertion without adding a fact.
// The wiring into the Worker is asserted by reading the entry point.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MINT_LIMIT, TTL_SECONDS, base64url, config, forget, mint, take, ticket } from "../worker/ticket.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "a shared test vector key, 32 bytes!";

/** The same string getwtp/posthouse asserts in `tests/ticket.rs`. */
const VECTOR = "v1.k1.acct-1.free.1700000600.IU0Y0wHP61hfdF0qEOFGKS-sdaF02B_LP2uluSN9wXI";

const request = (address, { method = "POST" } = {}) =>
  new Request("https://demo.example/ticket", {
    method,
    headers: address ? { "cf-connecting-ip": address } : {},
  });

test("the relay verifies the bytes this front mints", async () => {
  const ticket = await mint(SECRET, { kid: "k1", account: "acct-1", quotaClass: "free", expires: 1_700_000_600 });
  assert.equal(ticket, VECTOR);
});

test("the signature is HMAC-SHA256 over every field before it, unpadded base64url", async () => {
  const signed = "v1.k2.acct-9.paid.1800000000";
  const tag = createHmac("sha256", SECRET).update(signed).digest();
  const expected = tag.toString("base64url");
  const minted = await mint(SECRET, { kid: "k2", account: "acct-9", quotaClass: "paid", expires: 1_800_000_000 });
  assert.equal(minted, `${signed}.${expected}`);
  // No padding, and the URL-safe alphabet: a `+` or a `=` here is a ticket the
  // relay's decoder refuses.
  assert.match(minted.split(".").at(-1), /^[A-Za-z0-9_-]{43}$/);
});

test("base64url is the unpadded encoding, and its length follows the bytes", () => {
  assert.equal(base64url(new Uint8Array([])), "");
  assert.equal(base64url(new Uint8Array([0])), "AA");
  assert.equal(base64url(new Uint8Array([0, 0])), "AAA");
  assert.equal(base64url(new Uint8Array([0xff, 0xff, 0xff])), "____");
});

test("the route mints for the fixed test account with a ten minute life", async () => {
  forget();
  const at = 1_700_000_000_000;
  const response = await ticket(request("203.0.113.7"), { TICKET_KEY: SECRET }, at);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.account, "test-account");
  assert.equal(body.quota_class, "free");
  assert.equal(body.expires_unix, at / 1000 + TTL_SECONDS);
  assert.equal(body.ttl_seconds, 600);
  const [version, kid, account, quotaClass, expires, signature] = body.ticket.split(".");
  assert.deepEqual([version, kid, account, quotaClass, Number(expires)], [
    "v1",
    "k1",
    "test-account",
    "free",
    at / 1000 + TTL_SECONDS,
  ]);
  assert.equal(
    signature,
    createHmac("sha256", SECRET).update(body.ticket.split(".").slice(0, 5).join(".")).digest("base64url"),
  );
  // The answer carries the ticket and nothing of the key it was signed with.
  const raw = JSON.stringify(body);
  assert.equal(raw.includes(SECRET), false);
  assert.equal(raw.includes(base64url(new TextEncoder().encode(SECRET))), false);
});

test("a deployment with no key refuses, and never echoes one", async () => {
  forget();
  for (const env of [{}, { TICKET_KEY: "" }, { TICKET_KEY: "\n" }]) {
    const response = await ticket(request("203.0.113.8"), env);
    assert.equal(response.status, 503);
    const body = await response.text();
    assert.match(body, /not configured/);
    assert.equal(body.includes(SECRET), false);
  }
  // A key pasted with a trailing newline is the key the relay holds, which trims
  // the same way; the mint above proves the trimming, this proves it is non-empty.
  assert.equal(config({ TICKET_KEY: `${SECRET}\n` }).secret, SECRET);
});

test("three tickets an hour per address, then a refusal that says when", async () => {
  forget();
  const at = 1_700_000_000_000;
  for (let n = 0; n < MINT_LIMIT; n += 1) {
    const response = await ticket(request("198.51.100.4"), { TICKET_KEY: SECRET }, at);
    assert.equal(response.status, 200, `mint ${n + 1} of ${MINT_LIMIT}`);
  }
  const refused = await ticket(request("198.51.100.4"), { TICKET_KEY: SECRET }, at + 1000);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "3599");
  const body = await refused.json();
  assert.equal(body.retry_after, 3599);

  // Another address has its own window: the limit is per client, not per Worker.
  assert.equal((await ticket(request("198.51.100.5"), { TICKET_KEY: SECRET }, at + 1000)).status, 200);

  // And the window is an hour: the same address mints again once it has passed.
  assert.equal((await ticket(request("198.51.100.4"), { TICKET_KEY: SECRET }, at + 3_600_000)).status, 200);
});

test("the rate's own window is what it counts, not a lifetime total", () => {
  forget();
  const at = 1_700_000_000_000;
  const taken = [0, 1, 2].map(() => take("192.0.2.1", at));
  assert.deepEqual(taken.map((entry) => entry.allowed), [true, true, true]);
  assert.deepEqual(taken.map((entry) => entry.remaining), [2, 1, 0]);
  assert.equal(take("192.0.2.1", at).allowed, false);
  assert.equal(take("192.0.2.1", at - 1).allowed, false, "a clock that steps back keeps the window");
  assert.equal(take("192.0.2.1", at + 3_600_000 - 1).allowed, false);
  assert.equal(take("192.0.2.1", at + 3_600_000).allowed, true);
});

test("only a POST mints", async () => {
  forget();
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await ticket(request("203.0.113.9", { method }), { TICKET_KEY: SECRET });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
  }
});

test("the Worker routes /ticket to this handler", () => {
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /import \{[^}]*\bticket\b[^}]*\} from "\.\/ticket\.js"/);
  assert.match(source, /url\.pathname === "\/ticket"[\s\S]{0,80}return ticket\(request, env\)/);
});
