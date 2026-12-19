// Sign-in, terms acceptance and sign-out: the routes behind `/signin`,
// `/signin/<token>`, `/terms` and `/signout`.
//
// The shape of a sign-in is one POST that sends a mail, one GET that shows a
// confirm button, one POST that spends the link, and then a cookie. The confirm
// step is not ceremony: a mail scanner that fetches the link would otherwise
// consume the credential before the person saw it.
//
// Every refusal is named in the page it lands on (`reason:`), because "it did not
// work" sends a reader to the wrong place — the same reason `/ticket` names its
// own refusals in JSON.

import {
  accountById,
  accountForEmail,
  claimLink,
  hit,
  inspectLink,
  issueLink,
  markVerified,
  newAccountId,
  noteSignIn,
  normaliseEmail,
  pruneCounters,
  recordTerms,
  revokeOpenLinks,
} from "./accounts.js";
import { database } from "./db.js";
import { base64url, keyedHex, sha256Hex } from "./digest.js";
import * as mail from "./mail.js";
import * as pages from "./pages.js";
import * as retention from "./retention.js";
import * as session from "./session.js";
import * as terms from "./terms.js";

export const HOUR_MS = 60 * 60 * 1000;
/** §2: an hour. One link, one hour, one use. */
export const LINK_TTL_MS = HOUR_MS;
/** A link row outlives its expiry by a week, so a redemption can still be told
 * "this expired" rather than "this never existed", then it is deleted. */
export const LINK_RETENTION_MS = 7 * 24 * HOUR_MS;
/** Counters are a rate, not a record: a day is longer than any window here. */
export const COUNTER_RETENTION_MS = 24 * HOUR_MS;

/** The numbers, in one place so the report and the page cannot drift. A link
 * that can be requested without a bound is a mail cannon aimed at a stranger. */
export const LIMITS = {
  signinPerEmail: 3,
  signinPerAddress: 10,
  redeemPerEmail: 6,
  redeemPerAddress: 30,
};

function address(request) {
  return request.headers.get("cf-connecting-ip") || null;
}

/** What this deployment needs before any of it is real, named so a 503 says
 * which half is missing instead of looking like a bug. */
export function state(env) {
  if (!database(env)) return { ready: false, reason: "accounts_not_configured", missing: "DB (D1 binding)" };
  if (String(env?.SESSION_KEY ?? "").trim().length < 32) {
    return { ready: false, reason: "accounts_not_configured", missing: "SESSION_KEY (32+ bytes)" };
  }
  if (String(env?.IP_HASH_KEY ?? "").trim().length < 16) {
    return { ready: false, reason: "accounts_not_configured", missing: "IP_HASH_KEY" };
  }
  // Mail is checked where mail is used, not here: a deployment whose mail is
  // misconfigured can still redeem a link it issued while it worked, and still
  // record assent. Only asking for a new link needs a transport.
  return { ready: true };
}

function notReady(status, reason, missing) {
  return pages.notice({
    title: reason === "mail_not_configured" ? "Sign-in mail is not configured" : "Accounts are not configured",
    message:
      reason === "mail_not_configured"
        ? "This deployment cannot send mail yet, so it will not pretend a link was sent. Nothing was stored."
        : "This deployment has no account database yet, so no sign-in can happen. Nothing was stored.",
    reason,
    status,
    link: { href: "/", text: "Back to the demo" },
  });
}

function rateLimited(retryAfter, what) {
  const response = pages.notice({
    title: "Too many attempts",
    message: `${what} Try again in ${retryAfter} second${retryAfter === 1 ? "" : "s"}.`,
    reason: "rate_limited",
    status: 429,
    link: { href: "/signin", text: "Back to sign-in" },
  });
  response.headers.set("retry-after", String(retryAfter));
  return response;
}

function redirect(location, extra = {}) {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extra } });
}

async function signedIn(env, request, now) {
  const raw = session.read(request.headers.get("cookie"), session.COOKIE);
  if (!raw) return null;
  const accountId = await session.verify(env.SESSION_KEY, raw, now);
  if (!accountId) return null;
  return accountById(database(env), accountId);
}

/** One entry point for the four routes, so `index.js` stays a router and this
 * file stays a set of handlers. */
export async function accounts(request, env, url, now = Date.now()) {
  const ready = state(env);
  if (!ready.ready) return notReady(503, ready.reason, ready.missing);

  const path = url.pathname;
  if (path === "/signin") {
    if (request.method === "GET") return pages.signIn({ abuse: abuse(env) });
    if (request.method === "POST") return requestLink(request, env, url, now);
    return methodNotAllowed("GET, POST");
  }
  if (path.startsWith("/signin/")) {
    const value = path.slice("/signin/".length);
    if (value === "" || value.includes("/")) return pages.notice({ title: "No such link", message: "That is not a sign-in link.", reason: "link_unknown", status: 404 });
    if (request.method === "GET") return showLink(request, env, value, now);
    if (request.method === "POST") return redeem(request, env, value, now);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/terms") {
    if (request.method === "GET") return showTerms(request, env, now);
    if (request.method === "POST") return acceptTerms(request, env, now);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/signout") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return redirect("/signin", { "set-cookie": session.clearCookie(session.COOKIE) });
  }
  // §5: closing an account is what starts the retention clock, so it is a route
  // a person can reach rather than an operator's UPDATE nobody is told about.
  // A GET is the confirmation — and a mail client that prefetched a link would
  // consume nothing, because nothing is consumed here but a row that already
  // says what it is going to do.
  if (path === "/close") {
    if (request.method === "GET") return showClose(request, env, now);
    if (request.method === "POST") return closeIt(request, env, now);
    return methodNotAllowed("GET, POST");
  }
  return pages.notice({ title: "Nothing here", message: `Nothing is served at ${path}.`, reason: "not_found", status: 404 });
}

/** The page a closed account lands on, wherever it tried to come back. Named
 * `account_closed`, the same word the mint answers with. */
function closedPage(env) {
  return pages.notice({
    title: "This account is closed",
    message: `This account was closed, so it cannot sign in or mint a ticket. Its record is deleted ${retention.ACCOUNT_GRACE_DAYS} days after it was closed, and until then the address cannot open a new account.`,
    reason: "account_closed",
    status: 403,
    link: { href: "/terms", text: "What this service keeps, and for how long" },
  });
}

async function showClose(request, env, now) {
  const account = await signedIn(env, request, now);
  if (!account) return pages.signIn({ abuse: abuse(env), message: "Sign in first, then close your account." });
  if (retention.closed(account)) return closedPage(env);
  return pages.closeAccount({
    abuse: abuse(env),
    account,
    graceDays: retention.ACCOUNT_GRACE_DAYS,
    usageDays: retention.USAGE_LINE_DAYS,
  });
}

async function closeIt(request, env, now) {
  const account = await signedIn(env, request, now);
  if (!account) return pages.signIn({ abuse: abuse(env), message: "Sign in first, then close your account." });
  const db = database(env);
  if (!retention.closed(account)) {
    // The word has to be typed: this is the one action here that a person
    // cannot undo, and a button a stray click can reach is a button that closes
    // someone's account by accident.
    let form;
    try {
      form = await request.formData();
    } catch {
      return pages.notice({ title: "That form did not arrive", message: "Send the word as a form field.", reason: "invalid_form", status: 400 });
    }
    if (String(form.get("confirm") ?? "").trim().toLowerCase() !== "close") {
      return pages.notice({
        title: "Nothing was closed",
        message: "The word close was not sent, so this account is exactly as it was.",
        reason: "close_not_confirmed",
        status: 400,
        link: { href: "/close", text: "Back to closing your account" },
      });
    }
    await retention.closeAccount(db, { accountId: account.account_id, now });
    // A live link into an account that can no longer do anything is a credential
    // with no use and no owner: revoked here rather than left to expire.
    await revokeOpenLinks(db, account.account_id, now);
  }
  return pages.closed({ abuse: abuse(env), graceDays: retention.ACCOUNT_GRACE_DAYS, extra: { "set-cookie": session.clearCookie(session.COOKIE) } });
}

function methodNotAllowed(allow) {
  return pages.notice({
    title: "Not that method",
    message: `This route answers ${allow}.`,
    reason: "method_not_allowed",
    status: 405,
    link: { href: "/signin", text: "Sign in" },
  });
}

function abuse(env) {
  return String(env?.ABUSE_EMAIL ?? "").trim();
}

async function requestLink(request, env, url, now) {
  const db = database(env);
  const delivery = mail.state(env);
  if (!delivery.configured) {
    // No transport, no link: a stub that answered "check your mail" would leave a
    // live credential in the database and a visitor waiting for a mail that was
    // never sent.
    console.log("signin: mail not configured", delivery.missing);
    return notReady(503, "mail_not_configured", delivery.missing);
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return pages.notice({ title: "That form did not arrive", message: "Send the address as a form field.", reason: "invalid_form", status: 400 });
  }
  const email = normaliseEmail(form.get("email"));
  if (!email) {
    return pages.notice({
      title: "That is not an email address",
      message: "A sign-in link needs an address to go to.",
      reason: "invalid_email",
      status: 400,
    });
  }
  const ip = address(request);
  const key = env.IP_HASH_KEY;
  if (ip) {
    const byAddress = await hit(db, {
      bucket: `signin.ip:${await keyedHex(key, ip)}`,
      now,
      windowMs: HOUR_MS,
      limit: LIMITS.signinPerAddress,
    });
    if (!byAddress.allowed) return rateLimited(byAddress.retryAfter, "This connection has asked for too many sign-in links.");
  }
  const byEmail = await hit(db, {
    bucket: `signin.email:${await keyedHex(key, email)}`,
    now,
    windowMs: HOUR_MS,
    limit: LIMITS.signinPerEmail,
  });
  if (!byEmail.allowed) return rateLimited(byEmail.retryAfter, "This address has asked for too many sign-in links.");

  const account = await accountForEmail(db, email, now, newAccountId());
  if (!account) {
    return pages.notice({ title: "That did not work", message: "The account could not be stored.", reason: "accounts_unavailable", status: 500 });
  }
  // §5: a closed account is not signed back in. Sending a link would be a live
  // credential for an account that can mint nothing, and the mailbox is still
  // reserved until the record is deleted.
  if (retention.closed(account)) return closedPage(env);
  const value = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await sha256Hex(value);
  await issueLink(db, {
    tokenHash: hash,
    accountId: account.account_id,
    email,
    now,
    ttlMs: LINK_TTL_MS,
    retentionMs: LINK_RETENTION_MS,
  });
  const link = `${url.origin}/signin/${value}`;
  try {
    await mail.sendSignIn(env, { to: email, link, minutes: Math.round(LINK_TTL_MS / 60000) });
  } catch (error) {
    // A link nobody received must not stay live: revoke it and say so, rather
    // than answering "check your mail" and leaving a live credential behind.
    await revokeOpenLinks(db, account.account_id, now);
    console.log("signin: mail refused", JSON.stringify({ message: String(error?.message ?? error) }));
    return pages.notice({
      title: "The mail could not be sent",
      message: "The link was withdrawn, so nothing is left live. Try again in a moment.",
      reason: "mail_failed",
      status: 502,
    });
  }
  await pruneCounters(db, now, COUNTER_RETENTION_MS);
  return pages.sent({ email });
}

async function showLink(request, env, value, now) {
  const db = database(env);
  const ip = address(request);
  if (ip) {
    const byAddress = await hit(db, {
      bucket: `redeem.ip:${await keyedHex(env.IP_HASH_KEY, ip)}`,
      now,
      windowMs: HOUR_MS,
      limit: LIMITS.redeemPerAddress,
    });
    if (!byAddress.allowed) return rateLimited(byAddress.retryAfter, "This connection has tried too many sign-in links.");
  }
  const found = await inspectLink(db, { tokenHash: await sha256Hex(value), now });
  if (!found.ok) return failedLink(found.reason);
  return pages.confirm({ email: found.email, token: value, expiresAt: found.expiresAt });
}

async function redeem(request, env, value, now) {
  const db = database(env);
  const ip = address(request);
  const ipHash = ip ? await keyedHex(env.IP_HASH_KEY, ip) : null;
  if (ipHash) {
    const byAddress = await hit(db, {
      bucket: `redeem.ip:${ipHash}`,
      now,
      windowMs: HOUR_MS,
      limit: LIMITS.redeemPerAddress,
    });
    if (!byAddress.allowed) return rateLimited(byAddress.retryAfter, "This connection has tried too many sign-in links.");
  }
  const hash = await sha256Hex(value);
  // Which account this link belongs to, before it is spent, so the per-mailbox
  // budget can be applied to the mailbox it is actually for.
  const peeked = await inspectLink(db, { tokenHash: hash, now });
  if (peeked.email) {
    const byEmail = await hit(db, {
      bucket: `redeem.email:${await keyedHex(env.IP_HASH_KEY, peeked.email)}`,
      now,
      windowMs: HOUR_MS,
      limit: LIMITS.redeemPerEmail,
    });
    if (!byEmail.allowed) return rateLimited(byEmail.retryAfter, "This address has tried too many sign-in links.");
  }
  const claimed = await claimLink(db, { tokenHash: hash, now, ipHash });
  if (!claimed.ok) return failedLink(claimed.reason);

  const account = await accountById(db, claimed.accountId);
  if (!account) {
    return pages.notice({ title: "That first link is gone", message: "The link was valid and the account no longer exists.", reason: "account_missing", status: 410 });
  }
  // Bound to the address it was sent to: a link cannot move an identity from one
  // mailbox to another, and this is the check that would notice if it could.
  if (account.email !== claimed.email) {
    return pages.notice({
      title: "That first link is gone",
      message: "This link was issued for a different address than the account now has.",
      reason: "link_bound_to_another_address",
      status: 410,
    });
  }
  await markVerified(db, account.account_id, now);
  await noteSignIn(db, account.account_id, now);
  const cookie = await session.issue(env.SESSION_KEY, account.account_id, now);
  const jar = { "set-cookie": session.setCookie(session.COOKIE, cookie) };
  const fresh = await accountById(db, account.account_id);
  // §4: a suspended account can still sign in — the door that closes is the
  // ticket, not the mailbox — so the person is told why nothing works instead of
  // being sent to a shell that refuses without saying anything. The cookie is
  // set either way: what refuses is the row, and an operator lifting the
  // suspension must not also need this browser to sign in again.
  if (fresh && fresh.suspended_at !== null) {
    return pages.suspended({ abuse: abuse(env), email: fresh.email, extra: jar });
  }
  const next = fresh?.terms_version === terms.version(env) ? "/" : "/terms";
  return redirect(next, jar);
}

/** Every dead-link answer, named. A link that fails silently is
 * indistinguishable from a broken site. */
function failedLink(reason) {
  const named = {
    link_unknown: "No sign-in link has this address. It may be mistyped or from another deployment.",
    link_expired: "This link has expired. Sign-in links last one hour.",
    link_already_used: "This link has already been used. A link works once.",
    link_revoked: "A newer link was sent, and only the newest one works. Check your mail for the last message.",
  };
  const status = reason === "link_unknown" ? 404 : 410;
  return pages.notice({
    title: "That sign-in link cannot be used",
    message: named[reason] ?? "That link cannot be used.",
    reason,
    status,
  });
}

async function showTerms(request, env, now) {
  const account = await signedIn(env, request, now);
  return pages.terms({ version: terms.version(env), abuse: abuse(env), account });
}

async function acceptTerms(request, env, now) {
  const db = database(env);
  const account = await signedIn(env, request, now);
  if (!account) {
    return pages.notice({
      title: "Sign in first",
      message: "Accepting the terms needs an account, and this browser is not signed in.",
      reason: "not_signed_in",
      status: 401,
    });
  }
  const form = await request.formData().catch(() => null);
  const version = String(form?.get("version") ?? "").trim().slice(0, 64);
  if (!form || form.get("accept") !== "1" || version === "") {
    return pages.notice({
      title: "Not recorded",
      message: "The form has to carry the version of the terms that was shown, and the acceptance.",
      reason: "terms_not_accepted",
      status: 400,
    });
  }
  const ip = address(request);
  // The version recorded is the one the page showed, not the one in force now: a
  // stale tab accepts stale terms, and the mint is what notices.
  await recordTerms(db, {
    accountId: account.account_id,
    version,
    now,
    ipHash: ip ? await keyedHex(env.IP_HASH_KEY, ip) : null,
  });
  return redirect(version === terms.version(env) ? "/" : "/terms");
}
