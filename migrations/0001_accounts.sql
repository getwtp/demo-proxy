-- Accounts, sign-in links and rate counters (accounts-and-quotas.md §2).
--
-- One account per verified address, and the state that matters about an account
-- is: when its mailbox was proven, which terms it assented to and when, and
-- whether it is suspended. There is no password column and there never will be,
-- because a sign-in link is the whole of the authentication.
--
-- Apply with `npx wrangler d1 migrations apply wayfarer-accounts --remote` (and
-- `--local` for a dev server). Every timestamp is Unix milliseconds.

CREATE TABLE accounts (
  account_id        TEXT PRIMARY KEY,
  -- Lowercased and trimmed before it is written, so "A@B" and "a@b" are one
  -- account. UNIQUE is the whole of the "one account per mailbox" rule.
  email             TEXT NOT NULL UNIQUE,
  -- NULL until a link sent to this address was redeemed. The mint refuses a
  -- NULL, so this column is the difference between a row and an account.
  email_verified_at INTEGER,
  -- Which version of the terms this account assented to, when, and from where.
  -- The address is stored keyed-hashed, never raw: enough to corroborate a
  -- report, not enough to keep an address list.
  terms_version     TEXT,
  terms_accepted_at INTEGER,
  terms_ip_hash     TEXT,
  -- Set by an operator, cleared by an operator. The mint refuses a non-NULL.
  suspended_at      INTEGER,
  created_at        INTEGER NOT NULL,
  last_signin_at    INTEGER
);

-- One row per sign-in link ever issued. The token itself is not here: only its
-- SHA-256, so a copy of this database cannot be replayed as a mailbox.
CREATE TABLE sign_in_links (
  token_hash      TEXT PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(account_id),
  -- The address the link was sent to, kept so a redemption can prove the link
  -- belongs to the address it was issued for rather than to whatever the
  -- account's email happens to be now.
  email           TEXT NOT NULL,
  issued_at       INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  -- Set exactly once, by the redemption that consumed the link.
  used_at         INTEGER,
  redeemed_ip_hash TEXT,
  -- Set when a later link supersedes this one: two live links is a replay
  -- window, so issuing revokes what came before.
  revoked_at      INTEGER
);

CREATE INDEX sign_in_links_by_account ON sign_in_links(account_id, issued_at);
CREATE INDEX sign_in_links_by_expiry ON sign_in_links(expires_at);

-- Fixed-window counters, in the one place that is shared across every isolate.
-- `bucket` is a purpose and a keyed hash (`signin.ip:<hmac>`), so the table never
-- holds an address of its own.
CREATE TABLE counters (
  bucket       TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
