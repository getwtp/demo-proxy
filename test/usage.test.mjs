// The relay's usage rollup and the daily ledger it feeds
// (accounts-and-quotas.md §3).
//
// Every case here is the route driven directly, over the same D1 stand-in the
// accounts suite uses, so the SQL that runs in the test is the SQL the Worker
// sends. The signature is made with `node:crypto` — not with `worker/digest.js`
// — so what is tested is the format both sides agreed on rather than one
// implementation agreeing with itself.
//
// The refusal paths are the point of the file. A ledger that accepts what it
// should refuse is a ledger any stranger can fill, and a refusal that is only
// prose has never been tested at all.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { accountForEmail, markVerified, recordTerms } from "../worker/accounts.js";
import { database } from "../worker/db.js";
import { CLASSES, DAY_MS, dayStart } from "../worker/quota.js";
import { MAX_BODY, SIGNATURE_HEADER, record, signedText, spent, usage } from "../worker/usage.js";
import { d1 } from "./helpers/d1.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA =
  readFileSync(path.join(ROOT, "migrations", "0001_accounts.sql"), "utf8") +
  "\n" +
  readFileSync(path.join(ROOT, "migrations", "0002_usage.sql"), "utf8") +
  readFileSync(path.join(ROOT, "migrations", "0003_close.sql"), "utf8");

const SECRET = "a shared test vector key, 32 bytes!";
const SESSION_KEY = "a session key that is comfortably over 32 bytes";
const KID = "k1";
// 2027-01-15T08:00:00Z, mid-day: a day boundary is not what most of these test.
const T0 = 1_800_000_000_000;
const END = Math.floor(T0 / 1000);
const START = END - 60;

function sign(secret, body, kid = KID) {
  return `v1.${kid}.${createHmac("sha256", secret).update(signedText(kid, body)).digest("base64url")}`;
}

function post(body, { signature, kid = KID } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const headers = { "content-type": "application/json" };
  const value = signature === undefined ? sign(SECRET, text, kid) : signature;
  if (value !== null) headers[SIGNATURE_HEADER] = value;
  return new Request("https://demo.example/api/usage", { method: "POST", headers, body: text });
}

function harness() {
  const DB = d1({ schema: SCHEMA });
  return { DB, db: database({ DB }), env: { DB, TICKET_KEY: SECRET, SESSION_KEY } };
}

async function account(db, email = "person@example.com") {
  const row = await accountForEmail(db, email, T0);
  await markVerified(db, row.account_id, T0);
  await recordTerms(db, { accountId: row.account_id, version: "1", now: T0, ipHash: "ip-hash" });
  return row;
}

const row = (accountId, over = {}) => ({
  account_id: accountId,
  bytes_in: 1000,
  bytes_out: 2000,
  connects: 3,
  refusals: 1,
  window_start: START,
  window_end: END,
  ...over,
});

test("a signed rollup folds into the day's ledger and answers with the total", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  const response = await usage(post(row(acct.account_id)), env, T0);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.equal(body.accepted, true);
  assert.equal(body.day, dayStart(T0));
  assert.equal(body.bytes_today, 3000);
  assert.equal(body.budget_bytes, CLASSES.free.dailyBytes);

  const total = await spent(db, acct.account_id, T0);
  assert.deepEqual(
    { bytes: total.bytes, bytesIn: total.bytesIn, bytesOut: total.bytesOut, connects: total.connects, refusals: total.refusals },
    { bytes: 3000, bytesIn: 1000, bytesOut: 2000, connects: 3, refusals: 1 },
  );

  // A second window the same day adds to the same row: the ledger is a total,
  // not a list of windows.
  const later = await usage(post(row(acct.account_id, { window_start: END, window_end: END + 60, bytes_in: 5, bytes_out: 7 })), env, T0);
  assert.equal(later.status, 200);
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 3012);
  const [days] = await db.all("SELECT COUNT(*) AS n FROM usage_ledger WHERE account_id = ?", [acct.account_id]);
  assert.equal(days.n, 1, "one row per account per day");

  // And a window in the next day starts a new row rather than inflating today's.
  const tomorrow = END + 24 * 60 * 60;
  const next = await usage(post(row(acct.account_id, { window_start: tomorrow, window_end: tomorrow + 60 })), env, T0);
  assert.equal(next.status, 200);
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 3012, "today is unchanged by tomorrow's window");
  assert.equal((await spent(db, acct.account_id, tomorrow * 1000)).bytes, 3000);
});

test("an unsigned body is refused, and the same body signed is accepted", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  const refused = await usage(post(row(acct.account_id), { signature: null }), env, T0);
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).reason, "unsigned");
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 0, "a refused post folds nothing");

  // The control: the identical body with its signature is accepted, so the
  // refusal above is about the signature and not about the body.
  assert.equal((await usage(post(row(acct.account_id)), env, T0)).status, 200);
});

test("a forged signature, an unknown kid, and a body edited after signing are refused by name", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  const body = JSON.stringify(row(acct.account_id));

  const forged = `v1.${KID}.${Buffer.alloc(32).toString("base64url")}`;
  const forgedResponse = await usage(post(body, { signature: forged }), env, T0);
  assert.equal(forgedResponse.status, 401);
  assert.equal((await forgedResponse.json()).reason, "bad_signature");

  // Signed under another deployment's key: a valid HMAC and not this
  // deployment's, which is what a stranger's signature looks like.
  const otherKey = await usage(post(body, { signature: sign("another deployment's key, 32 bytes", body) }), env, T0);
  assert.equal((await otherKey.json()).reason, "bad_signature");

  const unknownKid = await usage(post(body, { signature: sign(SECRET, body, "k9"), kid: "k9" }), env, T0);
  assert.equal(unknownKid.status, 401);
  assert.equal((await unknownKid.json()).reason, "unknown_kid");

  // Signature covers the bytes as sent: one byte more in the body and the
  // signature is over something else.
  const edited = JSON.stringify(row(acct.account_id, { bytes_in: 1001 }));
  const editedResponse = await usage(post(edited, { signature: sign(SECRET, body) }), env, T0);
  assert.equal(editedResponse.status, 401);
  assert.equal((await editedResponse.json()).reason, "bad_signature");
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 0);
});

test("a signed body for an account this deployment does not have is refused", async () => {
  const { db, env } = harness();
  const response = await usage(post(row("acct_0000000000000000")), env, T0);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).reason, "unknown_account");
  assert.equal((await spent(db, "acct_0000000000000000", T0)).bytes, 0);
});

test("the same window twice is refused, and so is an older window after a newer one", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  assert.equal((await usage(post(row(acct.account_id)), env, T0)).status, 200);

  const replay = await usage(post(row(acct.account_id)), env, T0);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).reason, "window_replayed");

  // A second, later window is fine…
  assert.equal(
    (await usage(post(row(acct.account_id, { window_start: END, window_end: END + 60 })), env, T0)).status,
    200,
  );
  // …and the window that arrived before it is now an out-of-order post, even
  // though nothing about it is otherwise wrong: folding it would double a day.
  const stale = await usage(post(row(acct.account_id, { window_start: START - 60, window_end: START })), env, T0);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).reason, "window_replayed", "an older window ends at or before the newest folded one");

  // Half an hour later, an overlapping window is its own refusal rather than a
  // double fold: it ends after the newest window but starts before it.
  const overlap = await usage(post(row(acct.account_id, { window_start: END + 30, window_end: END + 90 })), env, T0);
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json()).reason, "window_out_of_order");
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 6000, "two windows folded, each once");
});

test("a window that is not a window refuses before anything is folded", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  const cases = [
    { window_start: END, window_end: END, reason: "bad_window" },
    { window_start: END, window_end: END - 60, reason: "bad_window" },
    { window_start: END, window_end: END + 7200, reason: "bad_window" },
    { window_start: -1, window_end: END, reason: "bad_window" },
    { bytes_in: 1.5, reason: "bad_body" },
    { connects: -1, reason: "bad_body" },
    { account_id: "", reason: "bad_body" },
    { account_id: 7, reason: "bad_body" },
  ];
  for (const { reason, ...over } of cases) {
    const body = JSON.stringify(row(acct.account_id, over));
    const response = await usage(post(body), env, T0);
    assert.equal(response.status, 400, body);
    assert.equal((await response.json()).reason, reason, body);
  }
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 0);
});

test("a body that is not JSON, a body over the bound, and a GET are refused", async () => {
  const { db, env } = harness();
  const acct = await account(db);
  const notJson = await usage(post("not json at all"), env, T0);
  assert.equal(notJson.status, 400);
  assert.equal((await notJson.json()).reason, "bad_body");

  const huge = JSON.stringify(row(acct.account_id, { pad: "x".repeat(MAX_BODY) }));
  const tooLarge = await usage(post(huge), env, T0);
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).reason, "body_too_large");

  const get = await usage(new Request("https://demo.example/api/usage"), env, T0);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
});

test("a deployment with no key or no database refuses instead of folding", async () => {
  const { DB } = harness();
  const keyless = await usage(post(row("acct_1")), { DB }, T0);
  assert.equal(keyless.status, 503);
  assert.equal((await keyless.json()).reason, "usage_not_configured");

  const databaseless = await usage(post(row("acct_1")), { TICKET_KEY: SECRET }, T0);
  assert.equal(databaseless.status, 503);
  assert.equal((await databaseless.json()).reason, "accounts_not_configured");
});

test("the ledger row is what `record` writes, for a fold driven directly", async () => {
  // `record` is the half a future caller (a backfill, a test fixture) would use,
  // so it is held to the same shape the route produces.
  const { db } = harness();
  const acct = await account(db);
  const first = await record(db, {
    accountId: acct.account_id,
    bytesIn: 10,
    bytesOut: 20,
    connects: 1,
    refusals: 0,
    windowStart: START,
    windowEnd: END,
    now: T0,
  });
  assert.equal(first.folded, true);
  const twice = await record(db, {
    accountId: acct.account_id,
    bytesIn: 10,
    bytesOut: 20,
    connects: 1,
    refusals: 0,
    windowStart: START,
    windowEnd: END,
    now: T0,
  });
  assert.equal(twice.folded, false, "the window's primary key is what refuses the second fold");
  assert.equal((await spent(db, acct.account_id, T0)).bytes, 30);
});

test("the Worker routes /api/usage to this handler and publishes the budget it enforces", () => {
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /import \{ usage \} from "\.\/usage\.js"/);
  assert.match(source, /url\.pathname === "\/api\/usage"[\s\S]{0,80}return usage\(request, env\)/);
  // The card publishes the same table the gate reads, not a second copy of the
  // numbers: `quota: quotas(env)` is the one line that makes that true.
  assert.match(source, /quota: quotas\(env\)/);
});

test("the day is UTC-aligned and a day is a day", () => {
  assert.equal(DAY_MS, 86_400_000);
  assert.equal(dayStart(DAY_MS * 20_000 + 1234), DAY_MS * 20_000);
  assert.equal(dayStart(DAY_MS * 20_000 + 1234) % DAY_MS, 0);
});
