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
// §2 turned it from a fixed test id into a real account, and that is what the
// refusals below are for. **The checks read the account row, never the cookie**:
// a cookie says which account this browser proved, and nothing about whether that
// account may have a ticket. Verification, assent and suspension are re-read on
// every mint, so an account suspended or un-termsed a moment ago is refused a
// moment later no matter what cookie it holds.

import { accountById, hit } from "./accounts.js";
import { database } from "./db.js";
import { base64url } from "./digest.js";
import * as session from "./session.js";
import { version as termsVersion } from "./terms.js";

/** How long a minted ticket is good for. It is the bound on overshoot for every
 * quota the front enforces and on how long a suspended account keeps working, so
 * it is 10 minutes and not a day. */
export const TTL_SECONDS = 600;

/** §3: three tickets per account per hour, so a page cannot farm tickets. In D1
 * rather than in this isolate's memory, so the fourth request is refused by the
 * deployment and not by whichever isolate happened to see the first three. */
export const MINT_LIMIT = 3;
export const MINT_WINDOW_MS = 60 * 60 * 1000;

const encoder = new TextEncoder();

/** The key as both halves must hold it. The relay trims trailing line endings
 * from its key file, so a secret pasted through `wrangler secret put` with a
 * newline on the end is the same key on both sides rather than a deployment that
 * verifies nothing one refusal at a time. */
function keyOf(value) {
  return String(value ?? "").replace(/[\r\n]+$/, "");
}

/** What this deployment is configured to mint, from its environment. */
export function config(env = {}) {
  return {
    secret: keyOf(env.TICKET_KEY),
    kid: env.TICKET_KID || "k1",
    quotaClass: env.TICKET_CLASS || "free",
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
  const { secret, kid, quotaClass, terms } = config(env);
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
  if (account.email_verified_at === null) {
    return refuse(403, "email_not_verified", "this account has not proved its email address");
  }
  if (account.terms_version !== terms) {
    return refuse(403, "terms_not_accepted", `the terms in force are version ${terms}, and this account has not accepted them`, {
      "x-terms-version-required": terms,
    });
  }

  const window = await hit(db, {
    bucket: `ticket.account:${account.account_id}`,
    now,
    windowMs: MINT_WINDOW_MS,
    limit: MINT_LIMIT,
  });
  if (!window.allowed) {
    return refuse(429, "rate_limited", "too many tickets from this account", { "retry-after": String(window.retryAfter) });
  }

  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  const value = await mint(secret, { kid, account: account.account_id, quotaClass, expires });
  return answer(200, {
    ticket: value,
    account: account.account_id,
    quota_class: quotaClass,
    expires_unix: expires,
    ttl_seconds: TTL_SECONDS,
    minted: true,
  });
}
