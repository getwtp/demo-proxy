// Sign-in, terms acceptance and sign-out through the handlers the Worker serves
// (accounts-and-quotas.md §2).
//
// No workerd here: the routes are driven directly, because what is under test is
// the state machine, the cookies, the refusals and the mail — and a round trip
// through a local server would add a build to every assertion without adding a
// fact. The wiring into the Worker is asserted by reading the entry point, and
// `test/accounts-workerd.mjs` is the run that proves the D1 path for real.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { suspend } from "../worker/accounts.js";
import { database } from "../worker/db.js";
import { accounts, LIMITS } from "../worker/signin.js";
import { keyedHex } from "../worker/digest.js";
import * as mailer from "../worker/mail.js";
import * as session from "../worker/session.js";
import { ticket } from "../worker/ticket.js";
import { d1 } from "./helpers/d1.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA =
  readFileSync(path.join(ROOT, "migrations", "0001_accounts.sql"), "utf8") +
  "\n" +
  readFileSync(path.join(ROOT, "migrations", "0002_usage.sql"), "utf8") +
  readFileSync(path.join(ROOT, "migrations", "0003_close.sql"), "utf8");

const T0 = 1_800_000_000_000;
const SESSION_KEY = "a session key that is comfortably over 32 bytes";
const IP_HASH_KEY = "an ip hash key, over sixteen bytes";
const TICKET_KEY = "a shared test vector key, 32 bytes!";
const RESEND_KEY = "re_test_only_not_a_live_key_0000";
const ADDRESS = "203.0.113.7";

// Mail leaves the Worker as one HTTP request to Resend, so what the harness
// intercepts is the platform's `fetch` — the same call a deployment makes. Each
// entry in `sent` is the request as it went out: url, headers and parsed body.
const platformFetch = globalThis.fetch;
let delivery = { mode: "ok", requests: [] };
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith(mailer.ENDPOINT)) return platformFetch(input, init);
  const request = {
    url,
    headers: new Headers(init.headers ?? {}),
    body: JSON.parse(String(init.body)),
    method: init.method,
  };
  const current = delivery;
  current.requests.push(request);
  if (current.mode === "refused") {
    return new Response(JSON.stringify({ statusCode: 403, name: "validation_error", message: "The domain is not verified" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  }
  if (current.mode === "throws") throw new TypeError("fetch failed");
  return new Response(JSON.stringify({ id: "message_test" }), { status: 200, headers: { "content-type": "application/json" } });
};

function harness({ termsVersion = "1", abuse = "", mail = "ok", database = true } = {}) {
  delivery = { mode: mail === "ok" ? "ok" : mail, requests: [] };
  const env = {
    SESSION_KEY,
    IP_HASH_KEY,
    TICKET_KEY,
    TERMS_VERSION: termsVersion,
    MAIL_FROM: "no-reply@demo.example",
    ...(abuse ? { ABUSE_EMAIL: abuse } : {}),
    ...(database ? { DB: d1({ schema: SCHEMA }) } : {}),
    // A key of the shape Resend issues, so a test can look for it in everything
    // the deployment writes and prove it is in no page, no row and no mail body.
    ...(mail === "none" ? {} : { RESEND_API_KEY: RESEND_KEY }),
  };
  if (mail === "no-sender") delete env.MAIL_FROM;
  return { env, sent: delivery.requests, db: env.DB, now: T0 };
}

function call(env, pathname, { method = "GET", body = null, address = ADDRESS, cookie = null } = {}, now = T0) {
  const headers = {};
  if (address) headers["cf-connecting-ip"] = address;
  if (cookie) headers.cookie = `${session.COOKIE}=${cookie}`;
  if (body !== null) headers["content-type"] = "application/x-www-form-urlencoded";
  const request = new Request(`https://demo.example${pathname}`, { method, headers, body });
  return accounts(request, env, new URL(request.url), now);
}

const form = (fields) => new URLSearchParams(fields).toString();

function linkFrom(message) {
  const match = /https:\/\/demo\.example\/signin\/([A-Za-z0-9_-]+)/.exec(message.body.text);
  assert.ok(match, "the mail carries a sign-in link");
  return match[1];
}

/** A whole sign-in, returning the cookie and the token that was spent. */
async function signIn(env, sent, { email = "person@example.com", now = T0, address = ADDRESS } = {}) {
  const asked = await call(env, "/signin", { method: "POST", body: form({ email }), address }, now);
  assert.equal(asked.status, 200);
  const value = linkFrom(sent.at(-1));
  const spent = await call(env, `/signin/${value}`, { method: "POST", address }, now + 1000);
  assert.equal(spent.status, 303);
  return { token: value, cookie: session.read(spent.headers.get("set-cookie"), session.COOKIE), response: spent };
}

async function rows(db, sql, params = []) {
  const out = await db.prepare(sql).all(...params);
  return out.results;
}

test("a suspended account still signs in, and the page says why nothing works", async () => {
  const { env, sent, db } = harness({ abuse: "abuse@example.com" });
  await signIn(env, sent);
  const [account] = await rows(db, "SELECT account_id FROM accounts");
  await suspend(database(env), { accountId: account.account_id, now: T0 });

  // The door that closes for a suspended account is the ticket, not the
  // mailbox: a person whose proxy stopped working is owed the reason, and that
  // only reaches them if signing in still works.
  const asked = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) }, T0 + 60_000);
  assert.equal(asked.status, 200);
  const token = linkFrom(sent.at(-1));
  const spent = await call(env, `/signin/${token}`, { method: "POST" }, T0 + 61_000);
  assert.equal(spent.status, 403);
  const page = await spent.text();
  assert.match(page, /This account is suspended/);
  assert.match(page, /data-reason="account_suspended"/);
  assert.match(page, /abuse@example\.com/, "the page names where to ask about it");
  assert.ok(spent.headers.get("set-cookie"), "the cookie is set: the row refuses, not the browser");
  // And the mint still refuses, so the page is not describing a state that has
  // been quietly lifted.
  const cookie = session.read(spent.headers.get("set-cookie"), session.COOKIE);
  const refused = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${session.COOKIE}=${cookie}` } }),
    env,
    T0 + 62_000,
  );
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).reason, "account_suspended");
});

test("one mail, one link, one use, then a cookie and the terms", async () => {
  const { env, sent, db } = harness();
  const asked = await call(env, "/signin", { method: "POST", body: form({ email: "  Person@Example.com " }) });
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /person@example\.com/);
  assert.equal(sent.length, 1);
  // Addressed as Resend's own API takes it, from the sender the deployment was
  // given, with the key in the header and nowhere in the message.
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].url, mailer.ENDPOINT);
  assert.equal(sent[0].headers.get("authorization"), `Bearer ${RESEND_KEY}`);
  assert.equal(sent[0].body.from, "no-reply@demo.example");
  assert.deepEqual(sent[0].body.to, ["person@example.com"]);
  assert.equal(JSON.stringify(sent[0].body).includes(RESEND_KEY), false, "the key is not in the message");

  const token = linkFrom(sent[0]);
  // The token is in the mail and nowhere else: a copy of the database cannot be
  // turned into a sign-in link.
  const stored = JSON.stringify(await rows(db, "SELECT * FROM sign_in_links"));
  assert.equal(stored.includes(token), false);
  assert.equal(stored.includes(await keyedHex(IP_HASH_KEY, ADDRESS)), false, "no address hash until a redemption");

  // Opening the link shows a confirm button and does not spend it: a mail
  // scanner fetching this must not sign the person out of their own mail.
  const shown = await call(env, `/signin/${token}`);
  assert.equal(shown.status, 200);
  assert.match(await shown.text(), /Sign me in/);
  assert.equal((await rows(db, "SELECT used_at FROM sign_in_links"))[0].used_at, null);

  const spent = await call(env, `/signin/${token}`, { method: "POST" });
  assert.equal(spent.status, 303);
  assert.equal(spent.headers.get("location"), "/terms", "the terms are not accepted yet");
  const setCookie = spent.headers.get("set-cookie");
  assert.match(setCookie, /^wf_account=v1\.acct_[0-9a-f]{16}\./);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  const cookie = session.read(setCookie, session.COOKIE);
  assert.ok(cookie);

  const [link] = await rows(db, "SELECT used_at, redeemed_ip_hash FROM sign_in_links");
  assert.equal(link.used_at, T0);
  assert.equal(link.redeemed_ip_hash, await keyedHex(IP_HASH_KEY, ADDRESS));
  assert.equal(link.redeemed_ip_hash.includes(ADDRESS), false, "a hash, never the address");

  const [account] = await rows(db, "SELECT account_id, email, email_verified_at, terms_version FROM accounts");
  assert.equal(account.email, "person@example.com", "stored in one form");
  assert.equal(account.email_verified_at, T0);
  assert.equal(account.terms_version, null);

  // The terms page, then acceptance, which records the version that was shown.
  const page = await call(env, "/terms", { cookie });
  const body = await page.text();
  assert.match(body, /Terms version <code>1<\/code>/);
  assert.match(body, /I accept version 1/);

  const accepted = await call(env, "/terms", { method: "POST", cookie, body: form({ version: "1", accept: "1" }) });
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("location"), "/");
  const [recorded] = await rows(db, "SELECT terms_version, terms_accepted_at, terms_ip_hash FROM accounts");
  assert.equal(recorded.terms_version, "1");
  assert.equal(recorded.terms_accepted_at, T0);
  assert.equal(recorded.terms_ip_hash, await keyedHex(IP_HASH_KEY, ADDRESS));

  // And now the account may have a ticket.
  const minted = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${session.COOKIE}=${cookie}` } }),
    env,
    T0 + 5000,
  );
  assert.equal(minted.status, 200);
  assert.equal((await minted.json()).account, account.account_id);
});

test("a deployed address never receives a second account for the same mailbox", async () => {
  const { env, sent, db } = harness();
  await signIn(env, sent);
  await signIn(env, sent, { now: T0 + 120_000 });
  assert.equal((await rows(db, "SELECT account_id FROM accounts")).length, 1);
});

test("no mail transport means no link, no account and a refusal that says so", async () => {
  for (const mail of ["none", "no-sender"]) {
    const { env, sent, db } = harness({ mail });
    const answered = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) });
    assert.equal(answered.status, 503, mail);
    const body = await answered.text();
    assert.match(body, /sign-in mail is not configured/i);
    assert.match(body, /data-reason="mail_not_configured"/);
    // Which half is missing is named where an operator looks for it, so "not
    // configured" is not a dead end.
    assert.match(mailer.state(env).missing, new RegExp(mail === "none" ? "RESEND_API_KEY" : "MAIL_FROM"));
    assert.equal(sent.length, 0, "nothing was sent");
    assert.equal((await rows(db, "SELECT account_id FROM accounts")).length, 0, "nothing was stored");
    assert.equal((await rows(db, "SELECT token_hash FROM sign_in_links")).length, 0, "no live link exists");
  }
});

// Both ways a send can fail: Resend answers with a refusal (an unverified
// domain, a bad key) and the request itself fails. Neither may leave a live link
// behind for a mail that was never delivered.
for (const [mode, what] of [
  ["refused", "Resend answers 403"],
  ["throws", "the request itself fails"],
]) {
  test(`a mail that ${what} withdraws the link it cannot deliver`, async () => {
    const { env, sent, db } = harness({ mail: mode });
    const answered = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) });
    assert.equal(answered.status, 502);
    assert.match(await answered.text(), /data-reason="mail_failed"/);
    assert.equal((await rows(db, "SELECT token_hash FROM sign_in_links")).length, 1);
    const token = linkFrom(sent[0]);
    const spent = await call(env, `/signin/${token}`, { method: "POST" });
    assert.equal(spent.status, 410);
    assert.match(await spent.text(), /data-reason="link_revoked"/);
  });
}

test("the answer for an address with an account is the answer for one without", async () => {
  const { env, sent } = harness();
  await signIn(env, sent);
  const known = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) }, T0 + 3_600_000);
  const unknown = await call(env, "/signin", { method: "POST", body: form({ email: "nobody@example.com" }) }, T0 + 3_600_000);
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  const [a, b] = [await known.text(), await unknown.text()];
  assert.equal(a.replace("person@example.com", "X"), b.replace("nobody@example.com", "X"));
});

test("a form field that is not an address is refused before anything is stored", async () => {
  const { env, db } = harness();
  for (const email of ["", "not-an-address", "a@b"]) {
    const answered = await call(env, "/signin", { method: "POST", body: form({ email }) });
    assert.equal(answered.status, 400, email);
    assert.match(await answered.text(), /data-reason="invalid_email"/);
  }
  assert.equal((await rows(db, "SELECT account_id FROM accounts")).length, 0);
});

test("a link that is spent, revoked, expired or absent fails by name", async () => {
  const { env, sent } = harness();
  const spentLink = await signIn(env, sent);

  // A second link, issued and never used; a third revokes it.
  const ask = async (offset) => {
    assert.equal((await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) }, T0 + offset)).status, 200);
    return linkFrom(sent.at(-1));
  };
  const superseded = await ask(2000);
  const live = await ask(3000);

  const used = await call(env, `/signin/${spentLink.token}`, { method: "POST" }, T0 + 4000);
  assert.equal(used.status, 410);
  assert.match(await used.text(), /data-reason="link_already_used"/);

  const revoked = await call(env, `/signin/${superseded}`, { method: "POST" }, T0 + 4000);
  assert.equal(revoked.status, 410);
  assert.match(await revoked.text(), /data-reason="link_revoked"/);

  const missing = await call(env, "/signin/not-a-real-token", { method: "POST" }, T0 + 4000);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /data-reason="link_unknown"/);

  // The newest link is live up to the hour and not a millisecond past it.
  assert.equal((await call(env, `/signin/${live}`, { method: "POST" }, T0 + 3000 + 3_600_000)).status, 410);
  assert.match(
    await (await call(env, `/signin/${live}`, { method: "POST" }, T0 + 3000 + 3_600_000)).text(),
    /data-reason="link_expired"/,
  );
});

test("asking for links is bounded per mailbox and per connection", async () => {
  const { env } = harness();
  const at = (offset) => T0 + offset;
  for (let attempt = 0; attempt < LIMITS.signinPerEmail; attempt += 1) {
    const answered = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) }, at(attempt));
    assert.equal(answered.status, 200, `request ${attempt + 1}`);
  }
  const refused = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) }, at(5));
  assert.equal(refused.status, 429);
  assert.match(await refused.text(), /data-reason="rate_limited"/);
  assert.equal(refused.headers.get("retry-after"), "3600");
  // Another mailbox from the same connection is unaffected: the bound is per
  // mailbox, not per deployment.
  assert.equal((await call(env, "/signin", { method: "POST", body: form({ email: "other@example.com" }) }, at(5))).status, 200);

  // And one connection cannot walk the mailbox space: the per-address window
  // refuses the eleventh distinct address in the hour.
  const fresh = harness().env;
  for (let attempt = 0; attempt < LIMITS.signinPerAddress; attempt += 1) {
    const answered = await call(fresh, "/signin", { method: "POST", body: form({ email: `person${attempt}@example.com` }) }, at(attempt));
    assert.equal(answered.status, 200, `address ${attempt + 1}`);
  }
  const flood = await call(fresh, "/signin", { method: "POST", body: form({ email: "one-more@example.com" }) }, at(11));
  assert.equal(flood.status, 429);
  assert.equal(flood.headers.get("retry-after"), "3600");
});

test("redemptions are bounded per mailbox, and that bound is reachable", async () => {
  const { env, sent } = harness();
  await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) });
  const token = linkFrom(sent[0]);
  // One real redemption, then attempts on the spent link count against the same
  // mailbox budget: this is the bound that stops one account's tokens being
  // hammered, and it is reachable rather than merely present.
  assert.equal((await call(env, `/signin/${token}`, { method: "POST" }, T0 + 1000)).status, 303);
  for (let attempt = 1; attempt < LIMITS.redeemPerEmail; attempt += 1) {
    const answered = await call(env, `/signin/${token}`, { method: "POST" }, T0 + 2000 + attempt);
    assert.equal(answered.status, 410, `attempt ${attempt + 1} of ${LIMITS.redeemPerEmail} is allowed and refused by name`);
    assert.match(await answered.text(), /data-reason="link_already_used"/);
  }
  const refused = await call(env, `/signin/${token}`, { method: "POST" }, T0 + 3000);
  assert.equal(refused.status, 429);
  assert.match(await refused.text(), /data-reason="rate_limited"/);
});

test("accepting terms needs a session, and records the version the page showed", async () => {
  const { env, sent, db } = harness({ termsVersion: "2" });
  const anonymous = await call(env, "/terms", { method: "POST", body: form({ version: "2", accept: "1" }) });
  assert.equal(anonymous.status, 401);
  assert.match(await anonymous.text(), /data-reason="not_signed_in"/);

  const { cookie } = await signIn(env, sent);
  const stale = await call(env, "/terms", { method: "POST", cookie, body: form({ version: "1", accept: "1" }) });
  assert.equal(stale.status, 303);
  assert.equal(stale.headers.get("location"), "/terms", "a stale tab accepts stale terms and is sent back to the current text");
  const [row] = await rows(db, "SELECT terms_version FROM accounts");
  assert.equal(row.terms_version, "1", "what was shown, not what is in force");

  const withoutAccept = await call(env, "/terms", { method: "POST", cookie, body: form({ version: "2" }) });
  assert.equal(withoutAccept.status, 400);
  assert.match(await withoutAccept.text(), /data-reason="terms_not_accepted"/);

  const current = await call(env, "/terms", { method: "POST", cookie, body: form({ version: "2", accept: "1" }) });
  assert.equal(current.headers.get("location"), "/");
});

test("the abuse address is rendered when configured and absent when not", async () => {
  const unset = await call(harness().env, "/terms");
  assert.equal((await unset.text()).includes("report abuse"), false);
  const unsetSignIn = await call(harness().env, "/signin");
  assert.equal((await unsetSignIn.text()).includes("report abuse"), false);

  const set = harness({ abuse: "abuse@example.com" });
  const page = await call(set.env, "/terms");
  const body = await page.text();
  assert.match(body, /To report abuse of this deployment, write to abuse@example\.com\./);
});

test("a deployment with no database refuses rather than keeping accounts in memory", async () => {
  const { env } = harness({ database: false });
  const answered = await call(env, "/signin", { method: "POST", body: form({ email: "person@example.com" }) });
  assert.equal(answered.status, 503);
  assert.match(await answered.text(), /data-reason="accounts_not_configured"/);
});

test("signing out clears the cookie", async () => {
  const { env, sent } = harness();
  const { cookie } = await signIn(env, sent);
  const out = await call(env, "/signout", { method: "POST", cookie });
  assert.equal(out.status, 303);
  assert.match(out.headers.get("set-cookie"), /^wf_account=;.*Max-Age=0/);
});

test("a cookie this deployment did not sign is not a session", async () => {
  const { env } = harness();
  const forged = "v1.acct_0123456789abcdef.9999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const page = await call(env, "/terms", { cookie: forged });
  assert.equal((await page.text()).includes("signed in as"), false);
  const minted = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${session.COOKIE}=${forged}` } }),
    env,
    T0,
  );
  assert.equal(minted.status, 401);
});

test("the Worker routes the account pages to this handler", () => {
  const source = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  assert.match(source, /import \{ accounts as accountRoutes/);
  for (const route of ['"/signin"', '"/signin/"', '"/terms"', '"/signout"']) {
    assert.ok(source.includes(route), `${route} is routed`);
  }
  assert.match(source, /return accountRoutes\(request, env, url\)/);
});
