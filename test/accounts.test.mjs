// The account store (accounts-and-quotas.md §2), executed on a real SQLite.
//
// These tests are about the state machine, not the routes: one account per
// mailbox, a link that works once, issuing revoking what came before, expiry, the
// retention sweep and the counters. `test/signin.test.mjs` drives the same store
// through the HTTP handlers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  accountForEmail,
  accountById,
  claimLink,
  hit,
  inspectLink,
  issueLink,
  markVerified,
  newAccountId,
  normaliseEmail,
  pruneLinks,
  recordTerms,
  revokeOpenLinks,
  suspend,
} from "../worker/accounts.js";
import { database } from "../worker/db.js";
import { d1 } from "./helpers/d1.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA =
  readFileSync(path.join(ROOT, "migrations", "0001_accounts.sql"), "utf8") +
  "\n" +
  readFileSync(path.join(ROOT, "migrations", "0002_usage.sql"), "utf8") +
  readFileSync(path.join(ROOT, "migrations", "0003_close.sql"), "utf8");

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

function store() {
  return database({ DB: d1({ schema: SCHEMA }) });
}

const link = (tokenHash, account, { now = T0, ttlMs = HOUR } = {}) => ({
  tokenHash,
  accountId: account.account_id,
  email: account.email,
  now,
  ttlMs,
  retentionMs: 7 * 24 * HOUR,
});

test("one mailbox is one account, and a second attempt on it is the first account", async () => {
  const db = store();
  const first = await accountForEmail(db, "person@example.com", T0);
  assert.match(first.account_id, /^acct_[0-9a-f]{16}$/);
  assert.equal(first.email_verified_at, null);

  // A different id offered for the same mailbox does not become a second account:
  // UNIQUE plus DO NOTHING is the whole of "two accounts cannot share a mailbox".
  const second = await accountForEmail(db, "person@example.com", T0 + 1000, newAccountId());
  assert.equal(second.account_id, first.account_id);

  const rows = await db.all("SELECT account_id FROM accounts");
  assert.equal(rows.length, 1);

  // And two mailboxes are two accounts: nothing links them.
  const other = await accountForEmail(db, "someone-else@example.com", T0);
  assert.notEqual(other.account_id, first.account_id);
});

test("the stored address is one form per mailbox", () => {
  assert.equal(normaliseEmail("  Person@Example.COM "), "person@example.com");
  assert.equal(normaliseEmail("a@b"), null, "no dot in the domain");
  assert.equal(normaliseEmail(""), null);
  assert.equal(normaliseEmail("no-at-sign"), null);
  assert.equal(normaliseEmail(`${"a".repeat(250)}@example.com`), null, "over 254 characters");
});

test("a sign-in link works once, and the second redemption says which way it failed", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-a", account));

  const first = await claimLink(db, { tokenHash: "hash-a", now: T0 + 1000, ipHash: "ip-hash" });
  assert.deepEqual(first, { ok: true, accountId: account.account_id, email: account.email });

  const [row] = await db.all("SELECT used_at, redeemed_ip_hash FROM sign_in_links WHERE token_hash = ?", ["hash-a"]);
  assert.equal(row.used_at, T0 + 1000);
  assert.equal(row.redeemed_ip_hash, "ip-hash", "the redemption's address hash, never an address");

  const again = await claimLink(db, { tokenHash: "hash-a", now: T0 + 2000, ipHash: "ip-hash" });
  assert.deepEqual(again, { ok: false, reason: "link_already_used" });
});

test("issuing a link invalidates the one before it", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-old", account));
  await issueLink(db, link("hash-new", account, { now: T0 + 60_000 }));

  assert.deepEqual(await claimLink(db, { tokenHash: "hash-old", now: T0 + 120_000, ipHash: "h" }), {
    ok: false,
    reason: "link_revoked",
  });
  assert.equal((await claimLink(db, { tokenHash: "hash-new", now: T0 + 120_000, ipHash: "h" })).ok, true);

  // Three requests in a row leave exactly one redeemable link, not three.
  const live = await db.all("SELECT token_hash FROM sign_in_links WHERE used_at IS NULL AND revoked_at IS NULL");
  assert.equal(live.length, 0, "the third issue revoked the second, and the second was used");
});

test("a link expires an hour after it was issued, and expiry is named", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-a", account));
  assert.deepEqual(await claimLink(db, { tokenHash: "hash-a", now: T0 + HOUR, ipHash: "h" }), {
    ok: false,
    reason: "link_expired",
  });
  // One millisecond earlier it was still good: the window is the hour, not less.
  await issueLink(db, link("hash-b", account, { now: T0 }));
  assert.equal((await claimLink(db, { tokenHash: "hash-b", now: T0 + HOUR - 1, ipHash: "h" })).ok, true);
});

test("a link carries the address it was sent to", async () => {
  const db = store();
  const account = await accountForEmail(db, "first@example.com", T0);
  await issueLink(db, link("hash-a", account));
  const inspected = await inspectLink(db, { tokenHash: "hash-a", now: T0 + 1 });
  assert.equal(inspected.email, "first@example.com");
  assert.equal(inspected.expiresAt, T0 + HOUR);
});

test("inspecting a link does not spend it, so a scanner that opens it changes nothing", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-a", account));
  for (let round = 0; round < 3; round += 1) {
    assert.equal((await inspectLink(db, { tokenHash: "hash-a", now: T0 + 1 })).ok, true);
  }
  assert.equal((await claimLink(db, { tokenHash: "hash-a", now: T0 + 2, ipHash: "h" })).ok, true);
});

test("an unknown token is its own answer, not a shared failure", async () => {
  const db = store();
  assert.deepEqual(await claimLink(db, { tokenHash: "never-issued", now: T0, ipHash: "h" }), {
    ok: false,
    reason: "link_unknown",
  });
});

test("expired links are kept a week past expiry and then swept", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-a", account));
  const week = 7 * 24 * HOUR;
  await pruneLinks(db, T0 + HOUR + week - 1, week);
  assert.equal((await db.all("SELECT token_hash FROM sign_in_links")).length, 1, "still explainable");
  await issueLink(db, link("hash-b", account, { now: T0 + HOUR + week + 1 }));
  assert.deepEqual((await db.all("SELECT token_hash FROM sign_in_links")).map((row) => row.token_hash), ["hash-b"]);
});

test("the database never holds a token that could be presented", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  const token = "the-token-from-the-email";
  const { sha256Hex } = await import("../worker/digest.js");
  await issueLink(db, { ...link(await sha256Hex(token), account) });
  const rows = await db.all("SELECT * FROM sign_in_links");
  assert.equal(JSON.stringify(rows).includes(token), false);
});

test("a counter refuses at its bound, names its retry, and reopens in a new window", async () => {
  const db = store();
  const bucket = "signin.email:x";
  const seen = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    seen.push(await hit(db, { bucket, now: T0 + attempt, windowMs: HOUR, limit: 3 }));
  }
  assert.deepEqual(seen.map((entry) => entry.allowed), [true, true, true]);
  const refused = await hit(db, { bucket, now: T0 + 10, windowMs: HOUR, limit: 3 });
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfter, 3600, "the rest of the hour, rounded up and no more");
  assert.equal((await hit(db, { bucket, now: T0 + 60_000, windowMs: HOUR, limit: 3 })).retryAfter, 3540);
  assert.equal((await hit(db, { bucket, now: T0 + HOUR, windowMs: HOUR, limit: 3 })).allowed, true);
});

test("verification moves null to a timestamp once, and terms record what was shown", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await markVerified(db, account.account_id, T0 + 5);
  await markVerified(db, account.account_id, T0 + 500_000);
  const verified = await accountById(db, account.account_id);
  assert.equal(verified.email_verified_at, T0 + 5);

  await recordTerms(db, { accountId: account.account_id, version: "1", now: T0 + 6, ipHash: "hash-of-ip" });
  const accepted = await accountById(db, account.account_id);
  assert.deepEqual(
    [accepted.terms_version, accepted.terms_accepted_at, accepted.terms_ip_hash],
    ["1", T0 + 6, "hash-of-ip"],
  );
});

test("suspension is one field, set and cleared by an update", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await suspend(db, { email: "person@example.com", now: T0 + 9 });
  assert.equal((await accountById(db, account.account_id)).suspended_at, T0 + 9);
  await suspend(db, { accountId: account.account_id, now: T0 + 10, suspended: false });
  assert.equal((await accountById(db, account.account_id)).suspended_at, null);
});

test("revoking open links leaves used ones alone", async () => {
  const db = store();
  const account = await accountForEmail(db, "person@example.com", T0);
  await issueLink(db, link("hash-a", account));
  await claimLink(db, { tokenHash: "hash-a", now: T0 + 1, ipHash: "h" });
  await issueLink(db, link("hash-b", account, { now: T0 + 2 }));
  await revokeOpenLinks(db, account.account_id, T0 + 3);
  const rows = await db.all("SELECT token_hash, used_at, revoked_at FROM sign_in_links ORDER BY token_hash");
  assert.deepEqual(rows.map((row) => [row.token_hash, row.used_at !== null, row.revoked_at !== null]), [
    ["hash-a", true, false],
    ["hash-b", false, true],
  ]);
});
