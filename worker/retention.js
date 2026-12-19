// Retention, in one place, for the two halves §5 names (accounts-and-quotas.md
// §5, "the retention number that must stop being a promise").
//
// Two numbers, and both of them are windows code enforces rather than sentences
// a page repeats:
//
//   USAGE_LINE_DAYS   what the *relay* keeps about a connection. The relay owns
//                     this one — its pruner deletes past it and its policy card
//                     publishes it (`getwtp/posthouse`, `src/usage_log.rs`) —
//                     and this file holds a copy only so the terms page and
//                     `/api/info` can name it. `scripts/verify-deploy.mjs
//                     --relay-card` fails the deploy when the copy and the live
//                     relay disagree, which is what keeps a copy from drifting
//                     into a second, wrong promise.
//
//   ACCOUNT_GRACE_DAYS what *this Worker* keeps after an account is closed.
//                     `sweep()` below deletes the row, its mailbox, its sign-in
//                     links and its ledger once the close is this old, so the
//                     number is a deletion this code performs, on a cron, not a
//                     policy an operator is asked to remember.
//
// What is *not* here: the seven-day retention of sign-in link hashes and of the
// counters. Those belong to `worker/signin.js`, where the code that prunes them
// lives, and they are stated on the terms page beside these.

export const DAY_MS = 24 * 60 * 60 * 1000;

/** What the relay keeps a connection line for. The number the relay's card
 * publishes, held equal to it by the deploy gate. */
export const USAGE_LINE_DAYS = 30;

/** What this Worker keeps an account's record for, after the account is closed. */
export const ACCOUNT_GRACE_DAYS = 30;

/** The numbers, for `/api/info` and for the deploy gate. Published from here so
 * there is one copy: a page, a gate and a card that each typed "30" would be
 * three numbers that agree until one of them is edited. */
export function published() {
  return {
    usage_line_days: USAGE_LINE_DAYS,
    account_grace_days: ACCOUNT_GRACE_DAYS,
  };
}

/** Whether this account has been closed. `deleted_at` is set once, by
 * `closeAccount`, and read by the mint, the deny list and the sign-in routes. */
export function closed(account) {
  return account != null && account.deleted_at != null;
}

/** Closes an account: one field, set once. The row stays — with its mailbox,
 * its terms record and its ledger — until the grace window is over, and nothing
 * signs it in again in the meantime. Closing an already-closed account keeps the
 * first timestamp, so a second press cannot extend the window. */
export async function closeAccount(db, { accountId, now }) {
  return db.run(
    `UPDATE accounts SET deleted_at = ? WHERE account_id = ? AND deleted_at IS NULL`,
    [now, accountId],
  );
}

/**
 * Deletes every account whose close is past the grace window, with everything
 * kept about it, and answers what went.
 *
 * This is what makes "the life of the account plus 30 days" a deletion rather
 * than a description: `deleted_at` starts the clock, this runs daily (the
 * `[triggers] crons` entry in `wrangler.toml`) and nothing here is archived,
 * exported or kept "for a while longer".
 *
 * The rows go in the order a foreign key would demand and in the order a reader
 * would ask: links, windows, ledger, counters, then the account itself. The
 * account row is deleted last so an interrupted sweep leaves a closed account
 * that the next sweep finds again rather than an orphan nobody looks for.
 */
export async function sweep(db, now) {
  const cutoff = now - ACCOUNT_GRACE_DAYS * DAY_MS;
  const due = await db.all(
    `SELECT account_id FROM accounts WHERE deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY account_id`,
    [cutoff],
  );
  const purged = { accounts: 0, links: 0, windows: 0, ledger: 0, counters: 0 };
  for (const row of due) {
    const id = row.account_id;
    purged.links += await db.run(`DELETE FROM sign_in_links WHERE account_id = ?`, [id]);
    purged.windows += await db.run(`DELETE FROM usage_windows WHERE account_id = ?`, [id]);
    purged.ledger += await db.run(`DELETE FROM usage_ledger WHERE account_id = ?`, [id]);
    purged.counters += await db.run(`DELETE FROM counters WHERE bucket = ?`, [`ticket.account:${id}`]);
    purged.accounts += await db.run(`DELETE FROM accounts WHERE account_id = ?`, [id]);
  }
  return { due: due.length, ...purged };
}
