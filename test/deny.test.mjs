// The account deny list the relay reads (accounts-and-quotas.md §4).
//
// One suspension has to mean the same thing on both sides of the seam: the mint
// refuses to issue (`worker/ticket.js`), and the relay refuses to admit a ticket
// minted a moment earlier. This route is where the second half gets its list
// from, and it is derived from the same `suspended_at` field the first half
// reads — so the two cannot disagree about who is suspended.
//
// Two properties are asserted below and each has a control: the list is exactly
// the suspended accounts and nothing else, and it is only readable by an
// operator holding the ticket key. An unsigned request learns nothing, not even
// how many accounts are listed.
//
// The format is `test/deny.test.mjs`'s other half: the bytes here are what
// `posthouse --deny-file` parses and what `scripts/deny-list.sh` writes, and the
// script signs with this same scheme.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { accountForEmail, markVerified, recordTerms, refusedAccounts, suspend } from "../worker/accounts.js";
import { closeAccount } from "../worker/retention.js";
import { database } from "../worker/db.js";
import { MAX_AHEAD_S, SIGNATURE_HEADER, denyList, signedText } from "../worker/deny.js";
import * as sessionModule from "../worker/session.js";
import { ticket } from "../worker/ticket.js";
import { d1 } from "./helpers/d1.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA =
  readFileSync(path.join(ROOT, "migrations", "0001_accounts.sql"), "utf8") +
  "\n" +
  readFileSync(path.join(ROOT, "migrations", "0002_usage.sql"), "utf8") +
  readFileSync(path.join(ROOT, "migrations", "0003_close.sql"), "utf8");
const SECRET = "a shared test vector key, 32 bytes!";
const SESSION_KEY = "a session key that is comfortably over 32 bytes";
const T0 = 1_800_000_000_000;
const KID = "k1";

function harness() {
  const DB = d1({ schema: SCHEMA });
  return { DB, db: database({ DB }), env: { DB, TICKET_KEY: SECRET, SESSION_KEY, TERMS_VERSION: "1" } };
}

async function verified(db, email) {
  const account = await accountForEmail(db, email, T0);
  await markVerified(db, account.account_id, T0);
  await recordTerms(db, { accountId: account.account_id, version: "1", now: T0, ipHash: "ip-hash" });
  return account;
}

/** The operator's signature, written here the way `scripts/deny-list.sh` writes
 * it: base64url of HMAC-SHA256 over `deny.v1.<kid>.<exp>`, unpadded. */
function signature(secret, expires, kid = KID) {
  return createHmac("sha256", secret)
    .update(signedText(kid, expires))
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function call(env, { exp = Math.floor(T0 / 1000) + 60, signed = true, kid = KID, secret = SECRET, method = "GET" } = {}, now = T0) {
  const headers = {};
  if (signed) headers[SIGNATURE_HEADER] = `v1.${kid}.${signature(secret, exp, kid)}`;
  const request = new Request(`https://demo.example/deny-list?exp=${exp}`, { method, headers });
  return denyList(request, env, now);
}

test("the list is the suspended accounts, one id per line, and nothing else", async () => {
  const { db, env } = harness();
  const one = await verified(db, "one@example.com");
  const two = await verified(db, "two@example.com");
  await verified(db, "three@example.com");

  const empty = await call(env);
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), "", "nobody suspended is an empty list, not an error");

  await suspend(db, { accountId: two.account_id, now: T0 });
  await suspend(db, { accountId: one.account_id, now: T0 });
  const listed = await call(env);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(listed.headers.get("cache-control"), "no-store");
  // Sorted and newline-terminated: a file the operator can diff, and one the
  // relay's parser reads without a special case for the last line.
  assert.equal(await listed.text(), `${[one.account_id, two.account_id].sort().join("\n")}\n`);

  // Lifting one restores the other's presence and removes only that id.
  await suspend(db, { accountId: one.account_id, now: T0, suspended: false });
  assert.equal(await (await call(env)).text(), `${two.account_id}\n`);
});

test("an unsigned or forged request reads nothing, and says which check failed", async () => {
  const { db, env } = harness();
  const account = await verified(db, "one@example.com");
  await suspend(db, { accountId: account.account_id, now: T0 });

  const unsigned = await call(env, { signed: false });
  assert.equal(unsigned.status, 401);
  const unsignedBody = await unsigned.text();
  assert.equal(JSON.parse(unsignedBody).reason, "unsigned");
  // A signature under a kid this deployment does not mint with is its own
  // refusal, so an operator's stale config names itself.
  const unknownKid = await call(env, { kid: "k9" });
  assert.equal(unknownKid.status, 401);
  assert.equal(JSON.parse(await unknownKid.text()).reason, "unknown_kid");
  // And a signature that names the right kid but was made with another key.
  const wrong = await call(env, { secret: "another key of the same length!!" });
  assert.equal(wrong.status, 401);
  const wrongBody = await wrong.text();
  assert.equal(JSON.parse(wrongBody).reason, "bad_signature");

  // None of them leaked an account id.
  for (const body of [unsignedBody, wrongBody]) {
    assert.equal(body.includes(account.account_id), false);
  }
});

test("a signature is good for a moment and not forever", async () => {
  const { env } = harness();
  const now = Math.floor(T0 / 1000);
  // Signed for a moment a minute in the past: still honoured (a clock may run a
  // little behind), but not ten minutes behind.
  assert.equal((await call(env, { exp: now - 30 })).status, 200);
  assert.equal((await (await call(env, { exp: now - 600 })).json()).reason, "expired");
  // And not for a day ahead: a signature that outlived the process would be a
  // bearer token sitting in a shell history.
  assert.equal((await call(env, { exp: now + MAX_AHEAD_S + 10 })).status, 401);
  assert.equal((await (await call(env, { exp: "soon" })).json()).reason, "bad_expiry");
  assert.equal((await (await call(env, { exp: -1 })).json()).reason, "bad_expiry");
});

test("a deployment without a key or a database refuses rather than inventing a list", async () => {
  const { DB } = harness();
  assert.equal((await call({ DB })).status, 503);
  assert.equal((await (await call({ DB })).json()).reason, "deny_not_configured");
  const noDb = await call({ TICKET_KEY: SECRET });
  assert.equal(noDb.status, 503);
  assert.equal((await noDb.json()).reason, "accounts_not_configured");
});

test("the route is a GET, and the Worker routes it", async () => {
  const { env } = harness();
  const posted = await call(env, { method: "POST" });
  assert.equal(posted.status, 405);
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /if \(url\.pathname === "\/deny-list"\)/);
  assert.match(source, /return denyList\(request, env\)/);
});

test("a suspended account can still sign in, and is told why nothing works", async () => {
  const { db, env } = harness();
  const account = await verified(db, "one@example.com");
  const cookie = await sessionModule.issue(SESSION_KEY, account.account_id, T0);
  await suspend(db, { accountId: account.account_id, now: T0 });

  // The mint refuses by name (accounts §2) ...
  const refused = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${sessionModule.COOKIE}=${cookie}` } }),
    env,
    T0,
  );
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).reason, "account_suspended");

  // ... and the account is on the list the relay reads, so a ticket minted
  // before the suspension stops working too.
  const listed = (await (await call(env)).text()).trim().split("\n");
  assert.deepEqual(listed, [account.account_id]);
  const listedAccounts = await refusedAccounts(db);
  assert.deepEqual(listedAccounts.map((row) => row.account_id), [account.account_id]);

  // §5: a closed account is refused by the mint and named on the same list, so
  // the relay stops admitting it too rather than waiting for its ticket to run
  // out. It leaves that list only by being deleted after the grace window.
  await db.run(`UPDATE accounts SET suspended_at = NULL WHERE account_id = ?`, [account.account_id]);
  await closeAccount(db, { accountId: account.account_id, now: T0 + 1000 });
  const closedMint = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${sessionModule.COOKIE}=${cookie}` } }),
    env,
    T0 + 2000,
  );
  assert.equal(closedMint.status, 403);
  assert.equal((await closedMint.json()).reason, "account_closed");
  const closedList = (await (await call(env)).text()).trim().split("\n");
  assert.deepEqual(closedList, [account.account_id]);
});
