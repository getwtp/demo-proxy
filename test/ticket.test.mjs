// The account ticket this Worker mints (accounts-and-quotas.md §1 and §2).
//
// Two halves of one format, and this file is the test that they meet. The relay
// verifies with RustCrypto's HMAC-SHA256 and this Worker signs with
// `crypto.subtle`'s; the vector below is asserted in both repositories, so either
// side moving its encoding fails here or in getwtp/posthouse's `tests/ticket.rs`.
//
// The route is driven directly rather than through `wrangler dev`, because what
// is under test is the mint — the bytes, the key's handling, the account's state
// and the rate — and a workerd round trip would add a build to every assertion
// without adding a fact. The wiring into the Worker is asserted by reading the
// entry point. `test/accounts-workerd.mjs` is the run that drives the same mint
// over HTTP against a real local D1.
//
// §2 is what the refusals at the bottom are about: a ticket is minted for a real
// account, and refused by name when that account has not proved its mailbox, has
// not accepted the terms in force, or is suspended. Every one of them carries a
// positive control, because a mint that refused everything would pass them all.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { accountForEmail, markVerified, recordTerms, suspend } from "../worker/accounts.js";
import { database } from "../worker/db.js";
import { base64url } from "../worker/digest.js";
import * as session from "../worker/session.js";
import { MINT_LIMIT, TTL_SECONDS, config, mint, ticket } from "../worker/ticket.js";
import { d1 } from "./helpers/d1.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = readFileSync(path.join(ROOT, "migrations", "0001_accounts.sql"), "utf8");
const SECRET = "a shared test vector key, 32 bytes!";
const SESSION_KEY = "a session key that is comfortably over 32 bytes";
const T0 = 1_800_000_000_000;

/** The same string getwtp/posthouse asserts in `tests/ticket.rs`. */
const VECTOR = "v1.k1.acct-1.free.1700000600.IU0Y0wHP61hfdF0qEOFGKS-sdaF02B_LP2uluSN9wXI";

const POST = (cookie) =>
  new Request("https://demo.example/ticket", {
    method: "POST",
    headers: cookie ? { cookie: `${session.COOKIE}=${cookie}` } : {},
  });

/** A deployment with a database, the secrets it needs and nothing else. */
function harness({ termsVersion = "1" } = {}) {
  const DB = d1({ schema: SCHEMA });
  return { DB, db: database({ DB }), env: { DB, TICKET_KEY: SECRET, SESSION_KEY, TERMS_VERSION: termsVersion } };
}

/** An account in the state a real one reaches: mailbox proved, terms accepted
 * with the version in force. Each caller breaks exactly one of those. */
async function verified(db, { email = "person@example.com", terms = "1", now = T0 } = {}) {
  const account = await accountForEmail(db, email, now);
  await markVerified(db, account.account_id, now);
  if (terms !== null) await recordTerms(db, { accountId: account.account_id, version: terms, now, ipHash: "ip-hash" });
  return account;
}

const cookieFor = (account, now = T0) => session.issue(SESSION_KEY, account.account_id, now);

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

test("the route mints for the signed-in account with a ten minute life", async () => {
  const { db, env } = harness();
  const account = await verified(db);
  const count = await db.all("SELECT account_id FROM accounts");
  assert.equal(count.length, 1);

  const response = await ticket(POST(await cookieFor(account)), env, T0);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.account, account.account_id, "the account row, not a fixed test id");
  assert.equal(body.quota_class, "free");
  assert.equal(body.expires_unix, T0 / 1000 + TTL_SECONDS);
  assert.equal(body.ttl_seconds, 600);
  assert.equal(body.minted, true);
  const [version, kid, mintedFor, quotaClass, expires, signature] = body.ticket.split(".");
  assert.deepEqual([version, kid, mintedFor, quotaClass, Number(expires)], [
    "v1",
    "k1",
    account.account_id,
    "free",
    T0 / 1000 + TTL_SECONDS,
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

test("a deployment with no key, or no database, refuses and never echoes a key", async () => {
  for (const env of [{}, { TICKET_KEY: "" }, { TICKET_KEY: "\n" }]) {
    const response = await ticket(POST(null), env, T0);
    assert.equal(response.status, 503);
    const body = await response.text();
    assert.match(body, /minting is not configured/);
    assert.equal(body.includes(SECRET), false);
  }
  const noDatabase = await ticket(POST(null), { TICKET_KEY: SECRET, SESSION_KEY }, T0);
  assert.equal(noDatabase.status, 503);
  assert.match(await noDatabase.text(), /"reason":"accounts_not_configured"/);
});

test("no session cookie is a refusal that names itself and mints nothing", async () => {
  const { db, env } = harness();
  await verified(db);
  for (const cookie of [null, "v1.acct_0123456789abcdef.9999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]) {
    const response = await ticket(POST(cookie), env, T0);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.reason, "not_signed_in");
    assert.equal(body.minted, false);
    assert.equal("ticket" in body, false);
  }
});

test("an account whose mailbox is not proved is refused, and the same account proved is minted", async () => {
  const { db, env } = harness();
  const account = await accountForEmail(db, "person@example.com", T0);
  await recordTerms(db, { accountId: account.account_id, version: "1", now: T0, ipHash: "ip" });
  const cookie = await cookieFor(account);

  const refused = await ticket(POST(cookie), env, T0);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).reason, "email_not_verified");

  // Positive control: the same cookie, the same terms, one column changed.
  await markVerified(db, account.account_id, T0 + 1);
  assert.equal((await ticket(POST(cookie), env, T0 + 2)).status, 200);
});

test("an account that has not accepted the terms in force is refused until it does", async () => {
  const { db, env } = harness({ termsVersion: "2" });
  const account = await verified(db, { terms: "1" });
  const cookie = await cookieFor(account);

  const refused = await ticket(POST(cookie), env, T0);
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("x-terms-version-required"), "2");
  const body = await refused.json();
  assert.equal(body.reason, "terms_not_accepted");
  assert.equal(body.minted, false);

  // The version bump is what did it: the same row, the same cookie, new terms in
  // force. Accepting them is what makes the mint work again, and the row records
  // which version was accepted at which moment.
  await recordTerms(db, { accountId: account.account_id, version: "2", now: T0 + 10, ipHash: "ip-hash" });
  assert.equal((await ticket(POST(cookie), env, T0 + 11)).status, 200);

  // Raising it again re-closes the door for every account that has not re-accepted,
  // including this one, without touching a cookie.
  const later = { ...env, TERMS_VERSION: "3" };
  assert.equal((await ticket(POST(cookie), later, T0 + 12)).status, 403);
});

test("a suspended account is refused, and clearing the field restores it", async () => {
  const { db, env } = harness();
  const account = await verified(db);
  const cookie = await cookieFor(account);
  await suspend(db, { email: "person@example.com", now: T0 });

  const refused = await ticket(POST(cookie), env, T0);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).reason, "account_suspended");

  await suspend(db, { accountId: account.account_id, now: T0, suspended: false });
  assert.equal((await ticket(POST(cookie), env, T0 + 1)).status, 200);
});

test("three tickets an hour per account, counted in the database and not this isolate", async () => {
  const { db, env } = harness();
  const account = await verified(db);
  const cookie = await cookieFor(account);
  for (let n = 0; n < MINT_LIMIT; n += 1) {
    assert.equal((await ticket(POST(cookie), env, T0 + n)).status, 200, `mint ${n + 1} of ${MINT_LIMIT}`);
  }
  const refused = await ticket(POST(cookie), env, T0 + 1000);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "3599", "the rest of the hour window, to the second");
  assert.equal((await refused.json()).reason, "rate_limited");

  // The count is a row, not a variable: a fresh isolate — a new call with no
  // module state in between — reads the same three.
  const [counter] = await db.all("SELECT count FROM counters WHERE bucket = ?", [`ticket.account:${account.account_id}`]);
  assert.equal(counter.count, MINT_LIMIT + 1, "refused attempts count too, so a flood cannot slide its own window");

  // Another account has its own budget from the same connection.
  const other = await verified(db, { email: "other@example.com" });
  assert.equal((await ticket(POST(await cookieFor(other)), env, T0 + 1000)).status, 200);

  // And the window is an hour: the same account mints again once it has passed.
  assert.equal((await ticket(POST(cookie), env, T0 + 3_600_000)).status, 200);
});

test("only a POST mints", async () => {
  const { db, env } = harness();
  await verified(db);
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await ticket(new Request("https://demo.example/ticket", { method }), env, T0);
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
  }
});

test("the kid is a configured name, and /api/info publishes the one this Worker mints with", () => {
  // A kid mismatch is silent by design — the relay answers an unknown kid exactly
  // as it answers a bad signature — so the only defence is that both sides publish
  // which one they use. This is the Worker's side of that.
  assert.equal(config({ TICKET_KID: "k7" }).kid, "k7");
  assert.equal(config({}).kid, "k1", "the default, for a deployment that sets nothing");
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /ticket: \{ configured: config\(env\)\.secret !== "", kid: config\(env\)\.kid,/);
});

test("the Worker routes /ticket to this handler", () => {
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /import \{[^}]*\bticket\b[^}]*\} from "\.\/ticket\.js"/);
  assert.match(source, /url\.pathname === "\/ticket"[\s\S]{0,80}return ticket\(request, env\)/);
});
