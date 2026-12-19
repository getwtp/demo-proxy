// The account deny list the relay reads (accounts-and-quotas.md §4).
//
// A suspension is one field on one row, and it has to mean the same thing on
// both sides of the seam. This file is the second half: `worker/ticket.js`
// refuses to *mint* for a suspended account, and this route publishes the ids so
// the relay refuses to *admit* a ticket minted a moment before the suspension.
// Both read `accounts.suspended_at`, so there is one source of truth and no
// second list to drift from it — a list typed by hand on the relay host would be
// a suspension that silently disagrees with the front's own answer.
//
// The relay never calls this route. It reads a local file, because a relay that
// cannot reach this Worker is still a relay (§1), and the operator command that
// writes that file is `scripts/deny-list.sh`.
//
// The list names accounts, which is not something to publish: it is the set of
// people this deployment has suspended. So it is signed with the ticket key both
// halves already hold, and the operator allowed to fetch it is the one who can
// read the relay's `--ticket-key` file. No new secret, no shared password, and
// an unsigned request learns nothing — not even how many accounts are listed.

import { suspendedAccounts } from "./accounts.js";
import { database } from "./db.js";
import { verifyB64url } from "./digest.js";
import { config } from "./keys.js";

/** Where the operator's signature travels. The same header the relay's rollup
 * uses, because it is the same key and the same idea: a signature in a header,
 * over a string this side can rebuild from the request alone. */
export const SIGNATURE_HEADER = "x-wayfarer-signature";

/** How far ahead of now the operator may sign, and how far behind its clock may
 * run. A link that lasted an hour would be a bearer token for an hour; five
 * minutes is one fetch and one retry. */
export const MAX_AHEAD_S = 300;
export const MAX_SKEW_S = 60;

/** What the operator signs: a purpose prefix, the kid, and the expiry. The
 * prefix is what stops a signature made for a rollup or a ticket from being
 * replayed here, and it is deliberately not a ticket's shape. */
export function signedText(kid, expires) {
  return `deny.v1.${kid}.${expires}`;
}

const HEADER = /^v1\.([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)$/;

function answer(body, status, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

/** A refusal names the check that failed. This route is reachable by anyone, and
 * an answer that said which accounts exist — or how many — would be a way to
 * enumerate them, so every failure is the same shape and carries no list. */
function refuse(status, reason, detail) {
  return new Response(`${JSON.stringify({ error: detail, reason, listed: false })}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * `GET /deny-list?exp=<unix>` — the suspended account ids, one per line.
 *
 * The body is what `posthouse --deny-file` parses: one account id per line, so
 * the operator can `mv` it into place and the relay picks it up on the next
 * `HELLO` without a restart or a signal.
 */
export async function denyList(request, env = {}, now = Date.now()) {
  if (request.method !== "GET") {
    return refuse(405, "method_not_allowed", "GET the deny list; this route writes nothing");
  }
  const { secret, kid } = config(env);
  if (secret === "") {
    return refuse(503, "deny_not_configured", "this deployment has no ticket key, so a list it produced would be unsigned");
  }
  const db = database(env);
  if (!db) {
    return refuse(503, "accounts_not_configured", "accounts are not configured on this deployment");
  }

  const header = request.headers.get(SIGNATURE_HEADER);
  if (!header) {
    return refuse(401, "unsigned", "this list is signed with the ticket key; an unsigned request reads nothing");
  }
  const parts = HEADER.exec(String(header).trim());
  if (!parts) {
    return refuse(401, "bad_signature", "the signature is not this deployment's");
  }
  const [, namedKid, signature] = parts;
  if (namedKid !== kid) {
    return refuse(401, "unknown_kid", "this deployment signs with a different kid");
  }

  const expires = Number(new URL(request.url).searchParams.get("exp"));
  if (!Number.isSafeInteger(expires) || expires <= 0) {
    return refuse(401, "bad_expiry", "an exp of whole unix seconds is required");
  }
  const seconds = Math.floor(now / 1000);
  if (expires + MAX_SKEW_S < seconds) {
    return refuse(401, "expired", "this request was signed for a moment that has passed");
  }
  if (expires > seconds + MAX_AHEAD_S) {
    return refuse(401, "bad_expiry", `a signed request is good for ${MAX_AHEAD_S} seconds`);
  }

  // The signature decides, and it decides before anything is read: the expiry
  // above is only a bound on how long one signature can be replayed, not a
  // substitute for holding the key.
  const good = await verifyB64url(secret, signedText(namedKid, expires), signature);
  if (!good) {
    return refuse(401, "bad_signature", "the signature is not this deployment's");
  }

  const rows = await suspendedAccounts(db);
  // One id per line, sorted, with a trailing newline so the file ends like a
  // text file and `wc -l` counts what the relay will read. An empty list is an
  // empty body — the honest shape of "nobody is suspended".
  const ids = rows.map((row) => row.account_id).sort();
  return answer(ids.length === 0 ? "" : `${ids.join("\n")}\n`, 200);
}
