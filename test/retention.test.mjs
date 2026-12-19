// §5's retention, from the numbers to the deletion (accounts-and-quotas.md §5).
//
// The claim this file holds up is the one the section exists for: a published
// number that no code enforces is a promise. Three things are asserted here,
// each against what runs rather than what is written down:
//
//   * the page and `/api/info` take their days from `worker/retention.js`, and
//     the sentence on the terms page names the four fields and no content;
//   * `sweep()` deletes a closed account's row, mailbox, link hashes, windows
//     and ledger exactly when the grace window is over, and a second earlier it
//     does not — the boundary, in both directions;
//   * the deploy gate fails when the relay's own card publishes a different
//     number from the one the page promises, which is the only place both halves
//     can be seen at once.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { database } from "../worker/db.js";
import { retentionProblems } from "../scripts/deploy-config.mjs";
import { accounts } from "../worker/signin.js";
import {
  ACCOUNT_GRACE_DAYS,
  DAY_MS,
  USAGE_LINE_DAYS,
  closeAccount,
  closed,
  published,
  sweep,
} from "../worker/retention.js";
import * as mailer from "../worker/mail.js";
import * as session from "../worker/session.js";
import { PARAGRAPHS } from "../worker/terms.js";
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
const ADDRESS = "203.0.113.9";

const platformFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith(mailer.ENDPOINT)) return platformFetch(input, init);
  return new Response(JSON.stringify({ id: "message_test" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

function harness() {
  const env = {
    SESSION_KEY,
    IP_HASH_KEY,
    TICKET_KEY,
    TERMS_VERSION: "2",
    MAIL_FROM: "no-reply@demo.example",
    RESEND_API_KEY: RESEND_KEY,
    ABUSE_EMAIL: "abuse@example.com",
    DB: d1({ schema: SCHEMA }),
  };
  return { env, db: env.DB };
}

function call(env, pathname, { method = "GET", body = null, cookie = null } = {}, now = T0) {
  const headers = { "cf-connecting-ip": ADDRESS };
  if (cookie) headers.cookie = `${session.COOKIE}=${cookie}`;
  if (body !== null) headers["content-type"] = "application/x-www-form-urlencoded";
  const request = new Request(`https://demo.example${pathname}`, { method, headers, body });
  return accounts(request, env, new URL(request.url), now);
}

async function rows(db, sql, params = []) {
  const out = await db.prepare(sql).bind(...params).all();
  return out.results ?? [];
}

/** One account, verified and assented, with a link, a window and a ledger row —
 * everything §5 says is kept for the life of the account plus the window. */
async function account(db, { id = "acct_0123456789abcdef", email = "person@example.com", deletedAt = null } = {}) {
  await db
    .prepare(
      `INSERT INTO accounts (account_id, email, email_verified_at, terms_version, terms_accepted_at, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, email, T0, "2", T0, T0, deletedAt)
    .all();
  await db
    .prepare(
      `INSERT INTO sign_in_links (token_hash, account_id, email, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(`hash-${id}`, id, email, T0, T0 + 3_600_000)
    .all();
  await db
    .prepare(
      `INSERT INTO usage_windows (account_id, window_start, window_end, bytes_in, bytes_out, connects, refusals, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, T0, T0 + 60, 1000, 2000, 1, 0, T0)
    .all();
  await db
    .prepare(
      `INSERT INTO usage_ledger (account_id, day, bytes_in, bytes_out, connects, refusals, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, T0, 1000, 2000, 1, 0, T0)
    .all();
  await db
    .prepare(`INSERT INTO counters (bucket, window_start, count) VALUES (?, ?, ?)`)
    .bind(`ticket.account:${id}`, T0, 1)
    .all();
  return id;
}

async function present(db, id) {
  const found = await rows(db, "SELECT account_id FROM accounts WHERE account_id = ?", [id]);
  const links = await rows(db, "SELECT token_hash FROM sign_in_links WHERE account_id = ?", [id]);
  const windows = await rows(db, "SELECT window_start FROM usage_windows WHERE account_id = ?", [id]);
  const ledger = await rows(db, "SELECT day FROM usage_ledger WHERE account_id = ?", [id]);
  return {
    account: found.length,
    links: links.length,
    windows: windows.length,
    ledger: ledger.length,
  };
}

test("the page and /api/info take their days from one copy, and the sentence names the fields", () => {
  assert.deepEqual(published(), { usage_line_days: 30, account_grace_days: 30 });
  assert.equal(USAGE_LINE_DAYS, 30);
  assert.equal(ACCOUNT_GRACE_DAYS, 30);

  const text = PARAGRAPHS.map((lines) => lines.join(" ")).join("\n");
  // §5's sentence, in the design's terms: the four fields and the window, and
  // the absence of content stated rather than implied.
  assert.match(text, /account, the destination, the bytes carried in each direction and whether the connection was refused/);
  assert.match(text, new RegExp(`for ${USAGE_LINE_DAYS} days`));
  assert.match(text, /no page content/);
  assert.match(text, new RegExp(`for ${ACCOUNT_GRACE_DAYS} days after you close it`));
  // The template, not a second copy of the number: a page that typed "30" would
  // agree with the code until one of them was edited.
  assert.match(text, new RegExp(`for ${ACCOUNT_GRACE_DAYS} days after you close it`));
  assert.doesNotMatch(text, new RegExp(`for ${USAGE_LINE_DAYS + 1} days`));
});

test("the sweep deletes a closed account exactly when the window is over", async () => {
  const { env, db } = harness();
  const past = await account(db, { id: "acct_aaaaaaaaaaaaaaaa", email: "past@example.com", deletedAt: T0 });
  const inside = await account(db, { id: "acct_bbbbbbbbbbbbbbbb", email: "inside@example.com", deletedAt: T0 });
  const open = await account(db, { id: "acct_cccccccccccccccc", email: "open@example.com" });

  // One second inside the window: nothing goes, for either of the two closed.
  const early = await sweep(database(env), T0 + ACCOUNT_GRACE_DAYS * DAY_MS - 1000);
  assert.deepEqual(early, { due: 0, accounts: 0, links: 0, windows: 0, ledger: 0, counters: 0 });
  assert.deepEqual(await present(db, past), { account: 1, links: 1, windows: 1, ledger: 1 });

  // The second the window is over, the record goes — all of it, not a tombstone.
  const onTime = await sweep(database(env), T0 + ACCOUNT_GRACE_DAYS * DAY_MS);
  assert.equal(onTime.due, 2, "both closed accounts are due at once");
  assert.equal(onTime.accounts, 2);
  assert.equal(onTime.links, 2);
  assert.equal(onTime.windows, 2);
  assert.equal(onTime.ledger, 2);
  assert.equal(onTime.counters, 2);
  assert.deepEqual(await present(db, past), { account: 0, links: 0, windows: 0, ledger: 0 });
  assert.deepEqual(await present(db, inside), { account: 0, links: 0, windows: 0, ledger: 0 });

  // An account nobody closed is not touched, however long it has existed: the
  // window starts at the close, not at the creation.
  const later = await sweep(database(env), T0 + 400 * DAY_MS);
  assert.equal(later.due, 0);
  assert.deepEqual(await present(db, open), { account: 1, links: 1, windows: 1, ledger: 1 });
});

test("closing an account is one field, set once, and the mint refuses it by name", async () => {
  const { env, db } = harness();
  const id = await account(db, { id: "acct_dddddddddddddddd", email: "closed@example.com" });
  const cookie = await session.issue(SESSION_KEY, id, T0);

  // A press without the word closes nothing: the one irreversible action here
  // is not a button a stray click can reach.
  const refused = await call(env, "/close", { method: "POST", body: "confirm=yes", cookie }, T0 + 1000);
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /close_not_confirmed/);
  const [before] = await rows(db, "SELECT deleted_at FROM accounts WHERE account_id = ?", [id]);
  assert.equal(before.deleted_at, null);

  const closedNow = await call(env, "/close", { method: "POST", body: "confirm=close", cookie }, T0 + 2000);
  assert.equal(closedNow.status, 200);
  assert.match(closedNow.headers.get("set-cookie") ?? "", /Max-Age=0|max-age=0/);
  const [after] = await rows(db, "SELECT deleted_at FROM accounts WHERE account_id = ?", [id]);
  assert.equal(Number(after.deleted_at), T0 + 2000);
  assert.equal(closed(after), true);

  // A second close keeps the first timestamp: pressing twice must not be a way
  // to hold a record for longer.
  await closeAccount(database(env), { accountId: id, now: T0 + 90 * DAY_MS });
  const [again] = await rows(db, "SELECT deleted_at FROM accounts WHERE account_id = ?", [id]);
  assert.equal(Number(again.deleted_at), T0 + 2000);

  // The cookie in the browser no longer mints, and the account is named on the
  // deny list the relay reads.
  const minted = await ticket(
    new Request("https://demo.example/ticket", { method: "POST", headers: { cookie: `${session.COOKIE}=${cookie}` } }),
    env,
    T0 + 3000,
  );
  assert.equal(minted.status, 403);
  assert.equal((await minted.json()).reason, "account_closed");

  const signedInAgain = await call(env, "/signin", { method: "POST", body: "email=closed%40example.com" }, T0 + 4000);
  assert.equal(signedInAgain.status, 403);
  assert.match(await signedInAgain.text(), /account_closed/);
});

test("the deploy gate fails when the relay's window is not the one the page promises", () => {
  const info = { retention: published() };
  const agree = {
    logging: { usage: { value: "on" }, retention: { value: `${USAGE_LINE_DAYS} days` } },
  };
  assert.deepEqual(retentionProblems(info, agree), []);

  // A relay that keeps a different number is a page that lies about it.
  const shorter = { logging: { usage: { value: "on" }, retention: { value: "7 days" } } };
  const wrong = retentionProblems(info, shorter);
  assert.equal(wrong.length, 1);
  assert.match(wrong[0], /7 days/);
  assert.match(wrong[0], new RegExp(`${USAGE_LINE_DAYS} days`));

  // A relay that keeps nothing at all cannot be described as keeping it.
  const off = { logging: { usage: { value: "off" }, retention: { value: "none" } } };
  assert.match(retentionProblems(info, off)[0], /usage line is "off"/);

  // And a Worker that publishes no number cannot be held to one.
  assert.match(retentionProblems({}, agree)[0], /usage_line_days/);
});

test("the Worker publishes the retention and runs the sweep on a schedule", () => {
  const entry = readFileSync(path.join(ROOT, "worker", "index.js"), "utf8");
  // The identifier is read out of the import rather than typed here: the first
  // version of this assertion named a function nothing imported, and every gate
  // that parses source stayed green while /api/info threw at request time. The
  // entry point cannot be imported under `node --test` (`cloudflare:sockets`),
  // so the pair — import and call — is what is checked, and
  // `test/accounts-workerd.mjs` is the run that executes it for real.
  const imported = /import \{ published as (\w+), sweep \} from "\.\/retention\.js";/.exec(entry);
  assert.ok(imported, "the retention module is imported by the entry point");
  assert.match(
    entry,
    new RegExp(`retention: ${imported[1]}\(\)`),
    "/api/info publishes the numbers from the import it names",
  );
  assert.match(entry, /async scheduled\(/, "the sweep has a scheduled handler");
  assert.match(entry, /const gone = await sweep\(db, now\)/);
  const toml = readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  assert.match(toml, /\[triggers\]/, "wrangler.toml holds the cron the sweep runs on");
  assert.match(toml, /crons = \[/);
});
