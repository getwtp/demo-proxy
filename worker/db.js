// One statement shape, from D1 to a row count.
//
// The deployed Worker talks to D1. The test suite runs the same SQL on
// `node:sqlite` through a stand-in for D1's own request surface
// (`test/helpers/d1.mjs`), so the adapter below is the one that executes in
// every gate — a fake the queries were written against would prove nothing.
//
//   all(sql, params) -> rows
//   run(sql, params) -> rows changed
//
// No query text lives here on purpose: `accounts.js` owns the SQL, so what the
// tests exercise is what the Worker runs.

/** Cloudflare D1. `all()` answers `{ results, meta }` for writes as well as
 * reads, and `meta.changes` is what a single-use claim has to read. */
export function fromD1(db) {
  const bound = (sql, params) =>
    params.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...params);
  return {
    async all(sql, params = []) {
      const out = await bound(sql, params).all();
      return Array.isArray(out?.results) ? out.results : [];
    },
    async run(sql, params = []) {
      const out = await bound(sql, params).all();
      return Number(out?.meta?.changes ?? 0);
    },
  };
}

/** The deployment's database, or null when the binding is not configured. A
 * null here is a refusal in every account route, never an in-memory fallback: an
 * account that vanishes on redeploy is worse than an honest 503. */
export function database(env) {
  return env?.DB ? fromD1(env.DB) : null;
}
