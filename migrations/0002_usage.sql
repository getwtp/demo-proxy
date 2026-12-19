-- The usage ledger and the windows it is folded from (accounts-and-quotas.md §3).
--
-- Two tables because there are two questions and they want different shapes.
-- `usage_windows` is the relay's own record of what it posted: one row per
-- account per 60 s window, which is what makes a replayed or out-of-order post
-- refusable — the window is the primary key, so a second post for the same
-- window changes nothing and an older window cannot arrive after a newer one.
--
-- `usage_ledger` is the durable daily total the issuance gate reads: one row per
-- account per UTC day, folded from the windows and never recomputed from a
-- process's memory. That is the whole reason the ledger exists at all — it is
-- the only total that survives a deploy, an isolate or a relay restart.
--
-- Bytes are counted in both directions. The daily budget is the sum, so a
-- download cannot walk around a budget that counted uploads.
--
-- Apply with `npx wrangler d1 migrations apply wayfarer-accounts --remote`.

CREATE TABLE usage_windows (
  account_id   TEXT NOT NULL,
  -- Unix seconds, as the relay posted them. The pair (account, window_start) is
  -- the identity of one window: a second post for it is a replay.
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  bytes_in     INTEGER NOT NULL,
  bytes_out    INTEGER NOT NULL,
  connects     INTEGER NOT NULL,
  refusals     INTEGER NOT NULL,
  received_at  INTEGER NOT NULL,
  PRIMARY KEY (account_id, window_start)
);

CREATE INDEX usage_windows_by_start ON usage_windows(window_start);

CREATE TABLE usage_ledger (
  account_id  TEXT NOT NULL,
  -- The UTC day (Unix milliseconds, epoch-aligned) this row totals.
  day         INTEGER NOT NULL,
  bytes_in    INTEGER NOT NULL,
  bytes_out   INTEGER NOT NULL,
  connects    INTEGER NOT NULL,
  refusals    INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (account_id, day)
);
