// The console's destination file, checked for the two things that make it
// trustworthy: every entry says what it is for, and an entry that claims to
// answer was measured doing so. The gate in `test/gate.mjs` proves the console
// carries bytes; this decides whether the list may claim what it claims.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(path.join(ROOT, "client", "tcp-targets.json"), "utf8"));

// The ports the relay the demo talks to dials, measured 2026-12-18: `RESET`
// `0x0104` with `port 6667` and `port 23` for the two that were refused. A port
// added here without that measurement fails the suite rather than the reader.
const DIALED = new Set([443, 80]);

test("the list names a date and a relay", () => {
  assert.match(data.checked, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(data.relay, /^wss:\/\//);
});

test("every destination says what it proves and where it points", () => {
  assert.ok(data.targets.length >= 1);
  for (const target of data.targets) {
    assert.ok(target.id, "an entry has no id");
    assert.ok(target.label, `${target.id} has no label`);
    assert.ok(target.host && !target.host.includes("/"), `${target.id} has no host`);
    assert.ok(Number.isInteger(target.port), `${target.id} has no port`);
    assert.ok((target.what ?? "").length > 40, `${target.id} does not say what it proves`);
  }
  assert.equal(new Set(data.targets.map((t) => t.id)).size, data.targets.length, "two entries share an id");
});

test("an open destination is on a port the relay dials, and was measured answering", () => {
  for (const target of data.targets.filter((t) => t.open)) {
    assert.ok(DIALED.has(target.port), `${target.id}: port ${target.port} is not one the relay dials`);
    assert.ok((target.first ?? "").length > 0, `${target.id} claims to answer with no recorded first bytes`);
  }
});

test("the refused destination carries the relay's own refusal, not a guess", () => {
  const refused = data.targets.filter((t) => !t.open);
  assert.ok(refused.length >= 1, "the console would then have no way to show a policy refusal");
  for (const target of refused) {
    assert.match(target.first, /^RESET 0x0104 /, `${target.id}: the recorded refusal is not a policy code`);
    assert.ok(!DIALED.has(target.port), `${target.id} is refused but on a port the relay dials`);
  }
});
