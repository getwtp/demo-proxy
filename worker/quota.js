// The numbers one quota class stands for, on the front's side of the seam
// (accounts-and-quotas.md §3).
//
// This table is the *only* copy of the front's numbers: `/api/info` publishes it
// and the issuance gate reads it, so the policy card a person can read and the
// policy the Worker enforces cannot drift apart. A second copy of "1 GiB" in a
// refusal message or a page would be a number nothing checks.
//
// The relay owns the half it can enforce itself — carriers per account, streams
// per carrier, bytes per session — and publishes those on its own card. The two
// cards are held equal by `scripts/verify-deploy.mjs --relay-card <url>`, which
// reads both *live* tables and names every field that differs: a class that means
// one thing at issuance and another at admission is a quota nobody can predict,
// and no unit test in either repository can see the other half.

/** One day, for the fixed window the ledger is folded into. UTC-aligned to the
 * epoch, so "today" is a value an operator can point at rather than a rolling
 * average that has no edge. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The window the ticket rate is counted over (§3: three an hour). */
export const TICKET_WINDOW_MS = 60 * 60 * 1000;

/**
 * `free`, as the front enforces it.
 *
 * `dailyBytes` is the value this Worker proposes: 1 GiB a day of **both**
 * directions (what the account sends and what it receives), because a proxy's
 * cost is the bytes it carries in either direction and a budget that counted one
 * side would be a budget a download walks around. The relay's per-session cap is
 * 512 MiB in one direction, so a single session cannot spend the day twice over,
 * and two flat-out sessions reach it — which is the point of a free class.
 *
 * `sessionBytes` here is not enforced by this Worker; it is published because the
 * relay enforces it and a person reading one card should see both halves agree.
 */
export const CLASSES = {
  free: {
    carriers: 2,
    streamsPerCarrier: 8,
    sessionBytes: 512 * 1024 * 1024,
    dailyBytes: 1024 * 1024 * 1024,
    ticketsPerHour: 3,
  },
};

/** The class this deployment mints. A name with no row is refused at issuance
 * rather than defaulted: a ticket naming a class the front has no budget for
 * would be a ticket with no daily limit. */
export function quotaFor(env = {}) {
  const name = String(env.TICKET_CLASS ?? "free").trim() || "free";
  const numbers = CLASSES[name];
  return numbers ? { name, ...numbers } : null;
}

/** The UTC day a moment falls in, as the key the ledger is folded under. */
export function dayStart(now) {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

/** What `/api/info` publishes: the whole table, so a reader sees every class this
 * deployment knows, and the windows they are counted over. */
export function published(env = {}) {
  const classes = {};
  for (const [name, numbers] of Object.entries(CLASSES)) {
    classes[name] = {
      carriers_per_account: numbers.carriers,
      streams_per_carrier: numbers.streamsPerCarrier,
      session_bytes: numbers.sessionBytes,
      daily_bytes: numbers.dailyBytes,
      tickets_per_hour: numbers.ticketsPerHour,
    };
  }
  return {
    minting: quotaFor(env)?.name ?? null,
    day_ms: DAY_MS,
    ticket_window_ms: TICKET_WINDOW_MS,
    classes,
  };
}
