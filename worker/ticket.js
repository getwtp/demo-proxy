// The account ticket this Worker mints (accounts-and-quotas.md §1), and the route
// that mints it.
//
// The relay verifies locally and never calls back here, so this half only has to
// produce bytes the relay's `verified ticket` reaches: an HMAC over everything
// before the signature, in the format
//
//   v1.<kid>.<account_id>.<quota_class>.<exp_unix>.<base64url(hmac_sha256(key, fields))>
//
// Two properties are the design, and both are asserted in `test/ticket.test.mjs`:
// the class travels as a *name* the relay maps to numbers it owns (a client that
// edited a number inside a signed ticket would otherwise choose its own quota),
// and the key is never echoed, logged or put on the wire — only its signature is.
//
// §3 is the two gates at the bottom of the route, and both are refusals at
// issuance rather than in flight, because the front never sees traffic: the day's
// ledger (folded from the relay's signed rollups, `worker/usage.js`) and three
// tickets an hour. Neither is the wall — the relay's per-session byte limit is,
// and it is published on the relay's own card — but they are what makes the day
// and the account, and a refusal here is the only place those can happen.
//
// §2 turned it from a fixed test id into a real account, and that is what the
// refusals below are for. **The checks read the account row, never the cookie**:
// a cookie says which account this browser proved, and nothing about whether that
// account may have a ticket. Verification, assent and suspension are re-read on
// every mint, so an account suspended or un-termsed a moment ago is refused a
// moment later no matter what cookie it holds.

import { accountById, hit } from "./accounts.js";
import { database } from "./db.js";
import { base64url } from "./digest.js";
import { config as keyConfig } from "./keys.js";
import { DAY_MS, TICKET_WINDOW_MS, dayStart, quotaFor } from "./quota.js";
import * as session from "./session.js";
import { spent } from "./usage.js";
import { version as termsVersion } from "./terms.js";

/** How long a minted ticket is good for. It is the bound on overshoot for every
 * quota the front enforces and on how long a suspended account keeps working, so
 * it is 10 minutes and not a day. */
export const TTL_SECONDS = 600;

const encoder = new TextEncoder();

/** What this deployment is configured to mint, from its environment: the key it
 * signs with (shared with the rollup route), the class it asks the relay for, and
 * the terms in force. */
export function config(env = {}) {
  return {
    ...keyConfig(env),
    quotaClass: quotaFor(env)?.name ?? String(env.TICKET_CLASS ?? "free"),
    terms: termsVersion(env),
  };
}

/**
 * One ticket, signed with `secret`. `crypto.subtle` is the platform's HMAC, so
 * nothing is added to the bundle for it; the relay checks it with RustCrypto's,
 * and `test/ticket.test.mjs` holds both to the same vector.
 */
export async function mint(secret, { kid, account, quotaClass, expires }) {
  const signed = `v1.${kid}.${account}.${quotaClass}.${expires}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = await crypto.subtle.sign("HMAC", key, encoder.encode(signed));
  return `${signed}.${base64url(new Uint8Array(tag))}`;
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

/** A refusal carries the machine name of what failed, in the body, and never the
 * ticket. A caller that only saw "no" could not tell a missing cookie from a
 * suspension, and neither could the operator reading its logs. */
function refuse(status, reason, detail, extra = {}) {
  return answer(status, { error: detail, reason, minted: false }, extra);
}

/**
 * `POST /ticket`. Refuses without a configured key, refuses a browser that is not
 * signed in, and refuses a real account that may not have a ticket — unverified,
 * un-termsed or suspended — each by name. It never puts the key anywhere in the
 * answer: a mint that echoed its own signing secret would hand every visitor the
 * ability to mint for any account.
 */
export async function ticket(request, env = {}, now = Date.now()) {
  if (request.method !== "POST") {
    return answer(405, { error: "POST a ticket request; this route mints nothing on a GET", reason: "method_not_allowed", minted: false }, { allow: "POST" });
  }
  const { secret, kid, quotaClass: namedClass, terms } = config(env);
  const quota = quotaFor(env);
  if (!quota || quota.name !== namedClass) {
    // A class with no row in `worker/quota.js` has no daily budget, no ticket
    // rate and no session wall this deployment can state. Minting one would be
    // minting an unlimited account under a name nobody can price, so it is
    // refused rather than defaulted.
    return refuse(503, "quota_class_unknown", `this deployment mints the "${namedClass}" class, and it has no budget configured`);
  }
  if (secret === "") {
    // The deployment is not configured for accounts. Say so plainly: a 500 that
    // looked like a bug would send a reader to the wrong place, and a ticket
    // minted with an empty key would verify nowhere.
    return refuse(503, "minting_not_configured", "minting is not configured on this deployment");
  }
  const db = database(env);
  if (!db) {
    return refuse(503, "accounts_not_configured", "accounts are not configured on this deployment");
  }
  if (String(env.SESSION_KEY ?? "").trim().length < 32) {
    return refuse(503, "accounts_not_configured", "accounts are not configured on this deployment");
  }

  const claimed = await session.verify(env.SESSION_KEY, session.read(request.headers.get("cookie"), session.COOKIE), now);
  if (!claimed) {
    return refuse(401, "not_signed_in", "no account is signed in on this browser");
  }
  const account = await accountById(db, claimed);
  if (!account) {
    return refuse(401, "not_signed_in", "no account is signed in on this browser");
  }
  if (account.suspended_at !== null) {
    return refuse(403, "account_suspended", "this account is suspended");
  }
  // §5: a closed account is refused by name for the grace window, so a browser
  // holding a cookie from before the close cannot mint its way past it. The
  // account row is what says so — never the cookie.
  if (account.deleted_at !== null) {
    return refuse(403, "account_closed", "this account has been closed");
  }
  if (account.email_verified_at === null) {
    return refuse(403, "email_not_verified", "this account has not proved its email address");
  }
  if (account.terms_version !== terms) {
    return refuse(403, "terms_not_accepted", `the terms in force are version ${terms}, and this account has not accepted them`, {
      "x-terms-version-required": terms,
    });
  }

  // §3, the daily byte budget. This is the only place a *durable* total can live
  // — the relay's counters die with the process — so this is where the day's
  // spend decides whether a new ticket exists. The ledger is read, never
  // trusted to a variable: a total in an isolate's memory would reset on every
  // deploy.
  let ledger;
  try {
    ledger = await spent(db, account.account_id, now);
  } catch {
    // Fail closed. A ledger that cannot be read is not a ledger that says zero:
    // issuing on an unreadable total is issuing without a budget, during exactly
    // the incident that made the read fail.
    return refuse(503, "quota_unavailable", "the daily usage ledger could not be read, so no ticket is issued (phase: issuance)");
  }
  if (ledger.bytes >= quota.dailyBytes) {
    return refuse(
      429,
      "quota_exhausted",
      `this account has carried ${ledger.bytes} of the ${quota.name} class's ${quota.dailyBytes} bytes for today, so no ticket is issued (phase: issuance)`,
      { "retry-after": String(Math.max(1, Math.ceil((dayStart(now) + DAY_MS - now) / 1000))) },
    );
  }

  // §3, three tickets an hour. In D1 rather than in this isolate's memory, so the
  // fourth request is refused by the deployment and not by whichever isolate
  // happened to see the first three.
  let window;
  try {
    window = await hit(db, {
      bucket: `ticket.account:${account.account_id}`,
      now,
      windowMs: TICKET_WINDOW_MS,
      limit: quota.ticketsPerHour,
    });
  } catch {
    return refuse(503, "quota_unavailable", "the ticket counter could not be read, so no ticket is issued (phase: issuance)");
  }
  if (!window.allowed) {
    return refuse(
      429,
      "ticket_rate_limited",
      `${quota.ticketsPerHour} tickets an hour for the ${quota.name} class, so no ticket is issued (phase: issuance)`,
      { "retry-after": String(window.retryAfter) },
    );
  }

  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  const value = await mint(secret, { kid, account: account.account_id, quotaClass: quota.name, expires });
  return answer(200, {
    ticket: value,
    account: account.account_id,
    quota_class: quota.name,
    expires_unix: expires,
    ttl_seconds: TTL_SECONDS,
    minted: true,
  });
}
