// A stand-in for Cloudflare D1, backed by `node:sqlite`.
//
// The accounts store is written against D1's request surface — `prepare(sql)`,
// `.bind(...)`, `.all()` answering `{ results, meta: { changes } }` — and
// `worker/db.js` is the only thing that touches it. This file implements exactly
// that surface over a real SQLite, so the gates execute the same SQL the Worker
// sends to D1 and the adapter in `worker/db.js` is what runs in every test,
// rather than a fake the queries were written against.
//
// Not implemented because nothing here uses them: batches, sessions, `.first()`,
// `.raw()`, and the HTTP-mode `results` shape.

import { DatabaseSync } from "node:sqlite";

function execute(statement, params) {
  if (statement.columns().length > 0) {
    return { results: statement.all(...params), meta: { changes: 0 } };
  }
  const info = statement.run(...params);
  return { results: [], meta: { changes: Number(info.changes) } };
}

/** `schema` is the migration text, run as one script. `file` names a real file
 * instead of memory, for a test that wants to look at the bytes of the database. */
export function d1({ schema = "", file = ":memory:" } = {}) {
  const database = new DatabaseSync(file);
  if (schema) database.exec(schema);
  return {
    __sqlite: database,
    prepare(sql) {
      const statement = database.prepare(sql);
      const run = (params) => Promise.resolve(execute(statement, params));
      return {
        bind(...params) {
          return { all: () => run(params) };
        },
        all: () => run([]),
      };
    },
  };
}
