-- §5 of accounts-and-quotas.md: the retention clock an account's own record runs
-- on.
--
-- Until this column existed, nothing could end an account, so "the record is
-- kept for the life of the account plus thirty days" described a future nobody
-- had gone to the trouble of making reachable. `deleted_at` is the start of that
-- window: set once by `POST /close`, refused by the mint by name
-- (`account_closed`), and the trigger for the daily sweep in `worker/retention.js`
-- that deletes the row, its sign-in links, its usage windows, its daily ledger
-- and its ticket counter once the window is over.
--
-- Kept as a timestamp rather than a boolean because a boolean would say "closed"
-- and leave the question the terms page answers — for how much longer — to a
-- second column or a guess.
--
-- Apply with `npx wrangler d1 migrations apply wayfarer-accounts --remote`.

ALTER TABLE accounts ADD COLUMN deleted_at INTEGER;

-- The sweep reads closed accounts by this column alone, and it runs on a page
-- that is otherwise empty of them.
CREATE INDEX accounts_by_close ON accounts(deleted_at) WHERE deleted_at IS NOT NULL;
