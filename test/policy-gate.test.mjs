// The deploy gate that reads the relay's own policy card.
//
// A gate that has never failed is decoration, so every side of this runs here
// against a server this file owns: the card that says what the demo claims (it
// passes, and prints the values it read), a card that says `hosts.policy:
// "open"` (it is refused, by name), a card that cannot be reached (a failure —
// never a skip), a card that cannot be parsed, and one that never answers at all
// (bounded, so the gate cannot hang a deploy). The remaining fields are asserted
// at the unit level so each refusal carries the field and the value it found.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { verdict } from "../scripts/policy-gate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "policy-gate.mjs");

/** The live relay's card as it answered on 2026-12-18, as the shape a pass has. */
export function card(overrides = {}) {
  return structuredClone({
    schema: 1,
    relay: { software: "posthouse", version: "0.1.5", commit: "67429fdd026ee6f45bad6ac725b0035c58dea2b3" },
    hosts: {
      policy: "allowlist",
      allow: ["www.berkshirehathaway.com", "www.gov.uk", "www.wikipedia.org", "news.ycombinator.com"],
      deny: [],
      source: "configured",
    },
    limits: { session_byte_limit: { value: "off", source: "default" } },
    logging: { destinations: { value: "on", source: "default" } },
    ...overrides,
  });
}

async function serve(body, { delayMs = 0, type = "application/json" } = {}) {
  const timers = new Set();
  const server = createServer((request, response) => {
    const answer = () => {
      response.writeHead(200, { "content-type": type }).end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (delayMs === 0) {
      answer();
      return;
    }
    const timer = setTimeout(answer, delayMs);
    timers.add(timer);
    response.on("close", () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/policy`,
    // `close()` alone waits for keep-alive sockets the fetch client still holds,
    // and a delayed answer must not hold the run open after its client is gone.
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Async, not `spawnSync`: this file is also the server the child reads from, and
// a synchronous spawn blocks the event loop that would answer it.
function gate(url, extra = []) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, "--url", url, "--attempts", "2", "--wait", "10", ...extra],
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) => resolve({ status: error ? (error.code ?? -1) : 0, stdout, stderr }),
    );
  });
}

test("a card that states the claimed posture passes, and prints what it read", async (t) => {
  const site = await serve(card());
  t.after(site.close);
  const run = await gate(site.url);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /posthouse 0\.1\.5/);
  assert.match(run.stdout, /hosts\.policy\s+"allowlist"/);
  assert.match(run.stdout, /hosts\.source\s+"configured"/);
  assert.match(run.stdout, /hosts\.allow\s+4 entries: www\.berkshirehathaway\.com/);
  assert.match(run.stdout, /logging\.destinations\s+"on"/);
  assert.match(run.stdout, /limits\.session_byte_limit\s+"off" \(source "default"\)/);
  assert.match(run.stdout, /the card is the policy this deployment enforces/);
});

test("a card whose hosts.policy is open is refused, by name", async (t) => {
  const site = await serve(card({ hosts: { ...card().hosts, policy: "open" } }));
  t.after(site.close);
  const run = await gate(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /hosts\.policy is "open", not "allowlist"/);
  assert.match(run.stderr, /does not describe the relay this deployment claims/);
  assert.match(run.stderr, /Nothing was deployed/);
});

test("a card that cannot be reached fails, and is never a skip", async (t) => {
  // A port that was real a moment ago and now answers nothing: the same shape as
  // a policy listener that did not come up with the relay.
  const site = await serve(card());
  await site.close();
  const run = await gate(site.url, ["--timeout", "2000"]);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /GET http:\/\/127\.0\.0\.1:\d+\/policy failed/);
  assert.doesNotMatch(run.stdout + run.stderr, /skip/i);
});

test("a card that never answers is bounded, not a hang", async (t) => {
  const site = await serve(card(), { delayMs: 5_000 });
  t.after(site.close);
  const started = Date.now();
  const run = await gate(site.url, ["--attempts", "1", "--timeout", "150"]);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /timed out after 150 ms/);
  assert.ok(Date.now() - started < 5_000, "the gate must return before the card does");
});

test("an answer that is not a card is refused", async (t) => {
  const site = await serve("<html>we are down</html>", { type: "text/html" });
  t.after(site.close);
  const run = await gate(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /answered text\/html with "<html>we are down<\/html>", not a policy card/);
});

test("every field this gate reads has a refusal that names it and its value", () => {
  const refusals = (overrides) => verdict(card(overrides)).join("\n");

  assert.match(refusals({ schema: 2 }), /the card declares schema 2, and this gate reads schema 1/);
  assert.match(refusals({ relay: { software: "posthouse" } }), /does not name the relay that published it/);
  assert.match(
    refusals({ hosts: { ...card().hosts, source: "default" } }),
    /hosts\.source is "default", not "configured"/,
  );
  assert.match(refusals({ hosts: { ...card().hosts, allow: [] } }), /hosts\.allow is \[\], not a non-empty list/);
  assert.match(
    refusals({ hosts: { ...card().hosts, allow: ["www.berkshirehathaway.com", "*.example.com"] } }),
    /hosts\.allow carries "\*\.example\.com", which is not an exact host name/,
  );
  assert.match(
    refusals({ hosts: { ...card().hosts, allow: ["www.gov.uk", "www.GOV.uk"] } }),
    /hosts\.allow lists "www\.gov\.uk" more than once/,
  );
  assert.match(
    refusals({ logging: { destinations: { value: "off", source: "configured" } } }),
    /logging\.destinations is "off", not "on"/,
  );
  assert.match(
    refusals({ limits: { session_byte_limit: { value: "unset", source: "unset" } } }),
    /limits\.session_byte_limit is "unset", which is neither "off" nor a positive number of bytes/,
  );
  assert.match(
    refusals({ limits: {} }),
    /limits\.session_byte_limit is not published/,
  );
  // A published number is what "honest" means here, not a small one.
  assert.deepEqual(verdict(card({ limits: { session_byte_limit: { value: 1073741824, source: "configured" } } })), []);
});
