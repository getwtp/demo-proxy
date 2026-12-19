// The relay's usage rollup, and the daily ledger it feeds
// (accounts-and-quotas.md §3).
//
// Usage flows relay → front, never the other way: the relay posts what it
// carried, signed, every 60 s, and this route folds it into one durable row per
// account per day. The relay's admission path never waits on this Worker — a
// post that fails is a logged fact at the relay, and this side simply sees a
// gap. That is the intended cost: the *wall* is the relay's per-session byte
// limit, and this ledger is what makes the *day*.
//
// Four refusals, and each is a test rather than a sentence, because a ledger that
// accepts unauthenticated numbers is a ledger any stranger can fill:
//
//   unsigned           no signature header at all
//   bad_signature      a signature that does not verify under the ticket key
//   unknown_kid        a kid this deployment does not mint with
//   unknown_account    a signed, well-formed post for an account that is not here
//   window_replayed    the same window twice, or an older window after a newer one
//
// The signature is over the request body *as sent* — the exact bytes, not a
// re-serialisation of the parsed object — so the relay signs one thing and this
// route verifies that same thing. The message carries a purpose prefix
// (`rollup.v1.<kid>.`) that a ticket never contains, so a signature made for a
// ticket cannot be replayed as a rollup or the other way round.

import { accountById } from "./accounts.js";
import { database } from "./db.js";
import { dayStart, quotaFor } from "./quota.js";
import { verifyB64url } from "./digest.js";
import { config } from "./keys.js";

/** Where the relay's signature travels. */
export const SIGNATURE_HEADER = "x-wayfarer-signature";

/** The most a rollup body may be, and the most this route will read. One account
 * per window is a few hundred bytes; anything past a few kilobytes is either a
 * bug at the relay or not a rollup. */
export const MAX_BODY = 4096;

/** The longest window this route will believe. The relay posts every 60 s; a
 * window wider than an hour is a client choosing how much of the day to claim in
 * one fold, and the ledger's own arithmetic is what would suffer. */
export const MAX_WINDOW_S = 3600;

/** Windows are kept a week so a report can be answered and a replay window has a
 * bounded shelf life; the ledger is the durable total and is never pruned here. */
export const WINDOW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** What the relay signs and this route verifies, from the kid and the body's own
 * bytes. */
export function signedText(kid, body) {
  return `rollup.v1.${kid}.${body}`;
}

const HEADER = /^v1\.([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)$/;

/**
 * Whether `header` is this deployment's signature over `body`.
 *
 * Returns a reason rather than a boolean because the caller has to answer with
 * one: "unsigned" and "forged" are the same refusal to a stranger, but a relay
 * operator reading the log needs to know which of its own mistakes it made.
 */
export async function verify(env, body, header) {
  const { secret, kid } = config(env);
  if (secret === "") return { ok: false, reason: "usage_not_configured" };
  if (!header) return { ok: false, reason: "unsigned" };
  const parts = HEADER.exec(String(header).trim());
  if (!parts) return { ok: false, reason: "bad_signature" };
  const [, namedKid, signature] = parts;
  if (namedKid !== kid) return { ok: false, reason: "unknown_kid" };
  const good = await verifyB64url(secret, signedText(namedKid, body), signature);
  return good ? { ok: true, kid: namedKid } : { ok: false, reason: "bad_signature" };
}

/** What the day's ledger says this account has spent, in both directions. */
export async function spent(db, accountId, now) {
  const [row] = await db.all(
    `SELECT bytes_in, bytes_out, connects, refusals FROM usage_ledger WHERE account_id = ? AND day = ?`,
    [accountId, dayStart(now)],
  );
  const bytesIn = Number(row?.bytes_in ?? 0);
  const bytesOut = Number(row?.bytes_out ?? 0);
  return {
    day: dayStart(now),
    bytesIn,
    bytesOut,
    bytes: bytesIn + bytesOut,
    connects: Number(row?.connects ?? 0),
    refusals: Number(row?.refusals ?? 0),
  };
}

/** The newest window end this account has had folded, or null for a new one. */
export async function lastWindow(db, accountId) {
  const [row] = await db.all(`SELECT MAX(window_end) AS latest FROM usage_windows WHERE account_id = ?`, [accountId]);
  const latest = row?.latest;
  return latest === null || latest === undefined ? null : Number(latest);
}

/**
 * Fold one verified rollup into the ledger.
 *
 * The window row is written first and its `changes` is the concurrency check: the
 * primary key is (account, window_start), so two posts for one window cannot both
 * land, and a reply of zero rows means the window was already folded. Only then
 * does the ledger move, so a replayed post cannot double a day.
 */
export async function record(db, { accountId, bytesIn, bytesOut, connects, refusals, windowStart, windowEnd, now }) {
  const inserted = await db.run(
    `INSERT INTO usage_windows
       (account_id, window_start, window_end, bytes_in, bytes_out, connects, refusals, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, window_start) DO NOTHING`,
    [accountId, windowStart, windowEnd, bytesIn, bytesOut, connects, refusals, now],
  );
  if (inserted !== 1) return { folded: false };

  await db.run(
    `INSERT INTO usage_ledger (account_id, day, bytes_in, bytes_out, connects, refusals, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, day) DO UPDATE SET
       bytes_in = bytes_in + excluded.bytes_in,
       bytes_out = bytes_out + excluded.bytes_out,
       connects = connects + excluded.connects,
       refusals = refusals + excluded.refusals,
       updated_at = excluded.updated_at`,
    [accountId, dayStart(windowEnd * 1000), bytesIn, bytesOut, connects, refusals, now],
  );
  await db.run(`DELETE FROM usage_windows WHERE window_start < ?`, [
    Math.floor((now - WINDOW_RETENTION_MS) / 1000),
  ]);
  return { folded: true };
}

function answer(status, body, extra = {}) {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function refuse(status, reason, detail, extra = {}) {
  return answer(status, { accepted: false, reason, error: detail }, extra);
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const unix = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * `POST /api/usage` — the relay's 60 s rollup.
 *
 * Every refusal names the check that failed and nothing about the account's
 * contents: this endpoint is reachable by anyone, and an answer that said which
 * account ids exist would be a way to enumerate them.
 */
export async function usage(request, env = {}, now = Date.now()) {
  if (request.method !== "POST") {
    return answer(405, { accepted: false, reason: "method_not_allowed", error: "POST a usage rollup; this route reads nothing on a GET" }, { allow: "POST" });
  }
  const { secret } = config(env);
  if (secret === "") {
    return refuse(503, "usage_not_configured", "usage reporting is not configured on this deployment");
  }
  const db = database(env);
  if (!db) {
    return refuse(503, "accounts_not_configured", "accounts are not configured on this deployment");
  }

  // A declared length over the bound is refused before the body is read; an
  // undeclared one is read and then bounded, because the signature covers the
  // bytes and there is nothing to verify until they are here.
  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_BODY) {
    return refuse(413, "body_too_large", `a rollup body is at most ${MAX_BODY} bytes`);
  }
  const body = await request.text();
  if (body.length > MAX_BODY) {
    return refuse(413, "body_too_large", `a rollup body is at most ${MAX_BODY} bytes`);
  }

  const checked = await verify(env, body, request.headers.get(SIGNATURE_HEADER));
  if (!checked.ok) {
    return refuse(checked.reason === "usage_not_configured" ? 503 : 401, checked.reason, "this rollup is not signed by this deployment's ticket key");
  }

  let posted;
  try {
    posted = JSON.parse(body);
  } catch {
    return refuse(400, "bad_body", "a rollup body is one JSON object");
  }
  if (!posted || typeof posted !== "object" || Array.isArray(posted)) {
    return refuse(400, "bad_body", "a rollup body is one JSON object");
  }
  const accountId = posted.account_id;
  const windowStart = posted.window_start;
  const windowEnd = posted.window_end;
  if (typeof accountId !== "string" || accountId.length === 0 || accountId.length > 64) {
    return refuse(400, "bad_body", "a rollup names one account id");
  }
  if (!unix(windowStart) || !unix(windowEnd)) {
    return refuse(400, "bad_window", "a rollup's window is two Unix seconds");
  }
  if (windowEnd <= windowStart || windowEnd - windowStart > MAX_WINDOW_S) {
    return refuse(400, "bad_window", `a rollup's window is at least a second and at most ${MAX_WINDOW_S}`);
  }
  const bytesIn = posted.bytes_in;
  const bytesOut = posted.bytes_out;
  const connects = posted.connects;
  const refusals = posted.refusals;
  if (![bytesIn, bytesOut, connects, refusals].every(count)) {
    return refuse(400, "bad_body", "a rollup's counters are non-negative integers");
  }

  const account = await accountById(db, accountId);
  if (!account) {
    return refuse(404, "unknown_account", "no such account on this deployment");
  }

  // Order, not equality: a window that ends at or before the newest folded one is
  // a replay if it is the same window and an out-of-order post if it is older.
  // Both would double-count a day, so neither is accepted.
  const latest = await lastWindow(db, accountId);
  if (latest !== null && windowEnd <= latest) {
    return refuse(409, "window_replayed", "this window, or one after it, has already been folded");
  }
  if (latest !== null && windowStart < latest) {
    return refuse(409, "window_out_of_order", "this window starts before the last one already folded");
  }

  const folded = await record(db, {
    accountId,
    bytesIn,
    bytesOut,
    connects,
    refusals,
    windowStart,
    windowEnd,
    now,
  });
  if (!folded.folded) {
    return refuse(409, "window_replayed", "this window has already been folded");
  }

  const total = await spent(db, accountId, now);
  const quota = quotaFor(env);
  return answer(200, {
    accepted: true,
    account: accountId,
    day: total.day,
    window_start: windowStart,
    window_end: windowEnd,
    bytes_today: total.bytes,
    budget_bytes: quota?.dailyBytes ?? null,
  });
}
