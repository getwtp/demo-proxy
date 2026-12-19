// The five columns of account state that matter (accounts-and-quotas.md §2), and
// the four operations that change them. Every query runs on the deployment's D1
// and on the test suite's SQLite unchanged, which is why this file holds SQL and
// not an object graph.
//
// What is deliberately absent: passwords, sessions in the database, account
// recovery, email changes. One mailbox is one account, and a lost mailbox is a
// lost account — that is said on the sign-in page rather than half-built here.

/** 8 random bytes, hex. Safe inside a ticket's dot-separated fields and short
 * enough to read out of a log line. */
export function newAccountId(bytes = crypto.getRandomValues(new Uint8Array(8))) {
  return `acct_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The address as this product stores it: trimmed, lowercased, one form per
 * mailbox. Returns null for anything that is not plausibly an address, so an
 * empty form field never creates a row. */
export function normaliseEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  return email;
}

const COLUMNS =
  "account_id, email, email_verified_at, terms_version, terms_accepted_at, terms_ip_hash, suspended_at, deleted_at, created_at, last_signin_at";

/**
 * The account for `email`, created unverified if this is the first sign-in
 * request for it.
 *
 * Two accounts for one mailbox cannot exist because `email` is UNIQUE and this
 * is `DO NOTHING` on the conflict rather than an upsert: a second attempt on an
 * address signs the first account in, it does not mint a second identity for the
 * same person. Two mailboxes are two accounts — nothing here links them, and
 * linking is not a thing this round builds.
 */
export async function accountForEmail(db, email, now, accountId = newAccountId()) {
  await db.run(
    `INSERT INTO accounts (account_id, email, created_at) VALUES (?, ?, ?)
     ON CONFLICT(email) DO NOTHING`,
    [accountId, email, now],
  );
  const [row] = await db.all(`SELECT ${COLUMNS} FROM accounts WHERE email = ?`, [email]);
  return row ?? null;
}

export async function accountById(db, accountId) {
  const [row] = await db.all(`SELECT ${COLUMNS} FROM accounts WHERE account_id = ?`, [accountId]);
  return row ?? null;
}

/** Assent, recorded at the moment it is given, with the version the page showed.
 * `ip_hash` is keyed-hashed by the caller; this never sees a raw address. */
export async function recordTerms(db, { accountId, version, now, ipHash }) {
  return db.run(
    `UPDATE accounts SET terms_version = ?, terms_accepted_at = ?, terms_ip_hash = ? WHERE account_id = ?`,
    [version, now, ipHash, accountId],
  );
}

/** A mailbox proved itself. Only ever moves NULL -> a timestamp: a verification
 * is not something a later redemption resets. */
export async function markVerified(db, accountId, now) {
  return db.run(
    `UPDATE accounts SET email_verified_at = ?, last_signin_at = ? WHERE account_id = ? AND email_verified_at IS NULL`,
    [now, now, accountId],
  );
}

export async function noteSignIn(db, accountId, now) {
  return db.run(`UPDATE accounts SET last_signin_at = ? WHERE account_id = ?`, [now, accountId]);
}

/** Suspension is one field and one action. An operator runs the update; there is
 * no admin UI this round, and the mint is the thing that reads it. */
export async function suspend(db, { accountId, email, now, suspended = true }) {
  const when = suspended ? now : null;
  if (accountId) {
    return db.run(`UPDATE accounts SET suspended_at = ? WHERE account_id = ?`, [when, accountId]);
  }
  return db.run(`UPDATE accounts SET suspended_at = ? WHERE email = ?`, [when, email]);
}

/** Every account this deployment refuses, in one read: the deny list the relay
 * consumes (accounts-and-quotas.md §4). It is derived from the same fields
 * `worker/ticket.js` refuses on — `suspended_at` and, since §5, `deleted_at` —
 * so the list cannot disagree with the mint about who may not have a ticket.
 *
 * A closed account is on it for the grace window `worker/retention.js` names:
 * after that the row is gone and it is on no list at all, which is what
 * "deleted" has to mean. */
export async function refusedAccounts(db) {
  return db.all(
    `SELECT account_id, email, suspended_at, deleted_at FROM accounts
     WHERE suspended_at IS NOT NULL OR deleted_at IS NOT NULL
     ORDER BY account_id`,
  );
}

/** Every link that could still be redeemed for this account stops being
 * redeemable. Called when a new one is issued: two live links is a replay window
 * that one mailbox holder can widen at will. */
export async function revokeOpenLinks(db, accountId, now) {
  return db.run(
    `UPDATE sign_in_links SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL`,
    [now, accountId],
  );
}

/** Expired links are kept for `retentionMs` past their expiry so a redemption
 * can be answered by name (`link_expired`, not `link_unknown`), then dropped. */
export async function pruneLinks(db, now, retentionMs) {
  return db.run(`DELETE FROM sign_in_links WHERE expires_at < ?`, [now - retentionMs]);
}

/**
 * Store a link, having first revoked the account's previous one.
 *
 * `tokenHash` is SHA-256 of the token in the email; the token itself is never
 * written anywhere, so a copy of this database cannot be turned into a live
 * sign-in link.
 */
export async function issueLink(db, { tokenHash, accountId, email, now, ttlMs, retentionMs }) {
  await revokeOpenLinks(db, accountId, now);
  await db.run(
    `INSERT INTO sign_in_links (token_hash, account_id, email, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
    [tokenHash, accountId, email, now, now + ttlMs],
  );
  await pruneLinks(db, now, retentionMs);
}

/** Which way a link failed, from the row that holds it. Used by both the
 * inspection a GET does and the claim a POST does, so the two cannot disagree
 * about what "expired" means. */
function reasonFor(row, now) {
  if (row.used_at !== null) return "link_already_used";
  if (row.revoked_at !== null) return "link_revoked";
  if (Number(row.expires_at) <= now) return "link_expired";
  return null;
}

/**
 * What a link would do, without doing it.
 *
 * This exists because a mail client and a mail scanner both fetch a link before
 * the person does, and a GET that consumed the credential would sign the person
 * in as nobody. The GET shows a confirm button; only the POST consumes.
 */
export async function inspectLink(db, { tokenHash, now }) {
  const [row] = await db.all(
    `SELECT account_id, email, issued_at, expires_at, used_at, revoked_at FROM sign_in_links WHERE token_hash = ?`,
    [tokenHash],
  );
  if (!row) return { ok: false, reason: "link_unknown" };
  const reason = reasonFor(row, now);
  // The address travels with a failure too: a redemption budget is per mailbox,
  // and a dead link still names the mailbox it was issued for.
  if (reason) return { ok: false, reason, accountId: row.account_id, email: row.email };
  return { ok: true, accountId: row.account_id, email: row.email, expiresAt: Number(row.expires_at) };
}

/**
 * Consume a link, exactly once.
 *
 * The single-use rule is the `used_at IS NULL` predicate inside the UPDATE, read
 * back as the number of rows it changed, so two redemptions racing each other
 * cannot both succeed — the second sees zero rows and is refused. The failure is
 * then named from the row, in the order a reader would ask: used, revoked,
 * expired, or never existed.
 */
export async function claimLink(db, { tokenHash, now, ipHash }) {
  const claimed = await db.run(
    `UPDATE sign_in_links SET used_at = ?, redeemed_ip_hash = ?
     WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    [now, ipHash, tokenHash, now],
  );
  const [row] = await db.all(
    `SELECT account_id, email, issued_at, expires_at, used_at, revoked_at FROM sign_in_links WHERE token_hash = ?`,
    [tokenHash],
  );
  if (!row) return { ok: false, reason: "link_unknown" };
  if (claimed !== 1) return { ok: false, reason: reasonFor(row, now) ?? "link_unknown" };
  return { ok: true, accountId: row.account_id, email: row.email };
}

/** Fixed windows aligned to the epoch, so "three an hour" is a number an
 * operator can predict rather than a rolling average. */
export function windowStart(now, windowMs) {
  return Math.floor(now / windowMs) * windowMs;
}

/** One attempt against a window, and what is left of it. Rows are pruned by the
 * caller because a counter that outlives its window is a stored browsing habit
 * for no gain. */
export async function hit(db, { bucket, now, windowMs, limit }) {
  const start = windowStart(now, windowMs);
  await db.run(
    `INSERT INTO counters (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1`,
    [bucket, start],
  );
  const [row] = await db.all(`SELECT count FROM counters WHERE bucket = ? AND window_start = ?`, [bucket, start]);
  const used = Number(row?.count ?? 0);
  if (used <= limit) return { allowed: true, remaining: limit - used };
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((start + windowMs - now) / 1000)) };
}

export async function pruneCounters(db, now, keepMs) {
  return db.run(`DELETE FROM counters WHERE window_start < ?`, [now - keepMs]);
}
