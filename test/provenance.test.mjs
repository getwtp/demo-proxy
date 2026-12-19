// The deploy read-back, and the relay setting it compares against.
//
// A provenance check that has never failed is decoration, so every side of this
// runs here against a server this file owns: the match that must pass, and each
// disagreement that must fail — a stale sha (the stale worker that started all
// this), a different relay, a dirty build, an asset layer from another build, an
// answer that is not there, and a build with no relay at all.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CLASSES } from "../worker/quota.js";
import { USAGE_LINE_DAYS, published as retention } from "../worker/retention.js";
import { bindsD1, classProblems, missingVars, postureProblems, relayFromToml, resolveRelay, sameRelay, varsFromToml } from "../scripts/deploy-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "verify-deploy.mjs");

const SHA = "8c69624e3f7a6a0f3f2b1c4d5e6f708192a3b4c5";
const OTHER = "d08f5ab7c9e1f2a3b4c5d6e7f8091a2b3c4d5e6f";
const RELAY = "wss://relay.example.com";
const TOML = readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");

/** The posture this repository's `[vars]` means a deployment to have — what a
 * live `/api/info` has to say before the site is the build. */
function postureOf(vars) {
  return {
    hosts: String(vars.ALLOWED_HOSTS ?? "").split(",").map((host) => host.trim()).filter(Boolean).map((host) => host.toLowerCase()),
    ports: String(vars.ALLOWED_PORTS ?? "").split(",").map(Number).filter((port) => Number.isInteger(port)),
    allowsPrivateHosts: String(vars.ALLOW_PRIVATE_HOSTS ?? "") === "1",
    maxConnects: Number(vars.MAX_CONNECTS),
    hostListPinned: String(vars.ALLOWED_HOSTS ?? "").trim() !== "",
  };
}
const LIVE = postureOf(varsFromToml(TOML));
const D1 = bindsD1(TOML);
const ACCOUNTS = D1 ? { configured: true, mail: false } : { configured: false };
const TICKETS = { configured: true, kid: varsFromToml(TOML).TICKET_KID ?? "k1" };

/** The class table this Worker publishes, from the one source it enforces. */
function quotaOf() {
  return {
    minting: "free",
    day_ms: 86_400_000,
    ticket_window_ms: 3_600_000,
    classes: {
      free: {
        carriers_per_account: CLASSES.free.carriers,
        streams_per_carrier: CLASSES.free.streamsPerCarrier,
        session_bytes: CLASSES.free.sessionBytes,
        daily_bytes: CLASSES.free.dailyBytes,
        tickets_per_hour: CLASSES.free.ticketsPerHour,
      },
    },
  };
}

/** A deployment that answers `/version`, `/sw.js`, `/api/info` — and, because the
 * relay's card is read from the same fixture in the cross-seam test, `/policy`. */
async function serve({ sha = SHA, dirty = false, relay = RELAY, bundle = null, status = 200, policy = null, quota = quotaOf(), card = null, accounts = ACCOUNTS, ticket = TICKETS } = {}) {
  const server = createServer((request, response) => {
    if (request.url === "/version") {
      if (status !== 200) {
        response.writeHead(status).end("no");
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ sha, dirty, builtAt: "2026-12-18T00:00:00.000Z", relay }));
      return;
    }
    if (request.url === "/api/info") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ name: "demo-proxy", accounts: accounts ?? undefined, ticket: ticket ?? undefined, quota, retention: retention(), policy: policy ?? LIVE }));
      return;
    }
    if (request.url === "/policy" && card) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(card));
      return;
    }
    if (request.url === "/sw.js") {
      const text = bundle ?? `const STAMP = "${sha}";\nconst RELAY_URL = "${relay}";\n`;
      response.writeHead(200, { "content-type": "text/javascript" }).end(text);
      return;
    }
    response.writeHead(404).end("not here");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    // `close()` alone waits for keep-alive sockets the fetch client still holds,
    // and a hook that never resolves hangs the run instead of failing it.
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Async, not `spawnSync`: this file is also the server the child reads from, and a
// synchronous spawn blocks the event loop that would answer it — the first
// version of this test deadlocked and looked like a hang in the check.
function verify(url, { sha = SHA, relay = RELAY, environment = null, relayCard = null } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, "--url", url, "--sha", sha, "--relay", relay, "--attempts", "2", "--wait", "10",
        ...(environment ? ["--env", environment] : []),
        ...(relayCard ? ["--relay-card", relayCard] : [])],
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) => resolve({ status: error ? (error.code ?? -1) : 0, stdout, stderr }),
    );
  });
}

test("a deployment that is the build passes, and says so on the first attempt", async (t) => {
  const site = await serve();
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /is build 8c69624e/);
  assert.match(run.stdout, /matched on attempt 1 of 2/);
});

test("a stale worker fails, and names both commits", async (t) => {
  const site = await serve({ sha: OTHER });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, new RegExp(`built from ${OTHER}`));
  assert.match(run.stderr, new RegExp(`this job built ${SHA}`));
});

test("a deployment carrying a different relay fails", async (t) => {
  const site = await serve({ relay: "wss://relay.somewhere-else.example" });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /carries relay wss:\/\/relay\.somewhere-else\.example/);
});

test("a build from a dirty tree fails even when the sha matches", async (t) => {
  const site = await serve({ dirty: true });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /uncommitted changes/);
});

test("an asset layer from another build fails", async (t) => {
  const site = await serve({ bundle: `const STAMP = "${OTHER}";\nconst RELAY_URL = "${RELAY}";\n` });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /\/sw\.js does not carry/);
});

test("a deployment that does not answer /version fails instead of passing quietly", async (t) => {
  const site = await serve({ status: 404 });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /answered 404/);
});

test("a build with no relay is refused", async (t) => {
  const site = await serve({ relay: "" });
  t.after(site.close);
  const run = await verify(site.url, { relay: "" });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /no relay configured/);
});

test("the relay setting is read from [vars], and a missing one is an error", () => {
  const toml = `[vars]\nALLOWED_PORTS = "443,80"\nRELAY_URL = "wss://relay.oliverbigbee.hackclub.app"\n\n[env.preview.vars]\nRELAY_URL = ""\n`;
  assert.equal(relayFromToml(toml), "wss://relay.oliverbigbee.hackclub.app", "the preview environment is not the deployment's answer");
  assert.equal(relayFromToml(`[vars]\nALLOWED_PORTS = "443,80"\n`), null);
  assert.throws(() => resolveRelay({ argv: [], env: {}, toml: `[vars]\nALLOWED_PORTS = "443,80"\n` }), /no relay configured/);
  assert.equal(resolveRelay({ argv: [], env: {}, toml }), "wss://relay.oliverbigbee.hackclub.app");
  assert.equal(resolveRelay({ argv: [], env: { RELAY_URL: "ws://127.0.0.1:8081" }, toml }), "ws://127.0.0.1:8081");
  assert.equal(resolveRelay({ argv: ["--own-relay"], env: {}, toml }), "");
  assert.throws(() => resolveRelay({ argv: ["--own-relay"], env: { RELAY_URL: RELAY }, toml }), /both set/);
  assert.throws(() => resolveRelay({ argv: [], env: {}, toml: `[vars]\nRELAY_URL = "relay.example.com"\n` }), /not a ws/);
});

test("two spellings of one endpoint compare equal", () => {
  assert.ok(sameRelay("wss://relay.example.com", "wss://relay.example.com/"));
  assert.ok(sameRelay("https://relay.example.com", "wss://relay.example.com"));
  assert.ok(!sameRelay("wss://relay.example.com", "wss://relay.example.com/wtp"));
  assert.ok(!sameRelay("", "wss://relay.example.com"));
});

test("a deployment that is the build passes only when its posture is the file's", async (t) => {
  const site = await serve();
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\/version, \/sw\.js and \/api\/info agree/);
});

test("an unpinned deployment fails: a perfect bundle and no allowlist", async (t) => {
  // The shape #38 published: the bundle was this commit, the vars were not. The
  // asset layer and the stamp agree and the Worker dials anything.
  const site = await serve({ policy: { ...LIVE, hosts: [] } });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.ok(run.stderr.includes("pins 0 host(s) (none)"), run.stderr);
  assert.ok(run.stderr.includes(`this checkout's [vars] says ${LIVE.hosts.length}`), run.stderr);
});

test("a deployment that waives the private-host refusal fails", async (t) => {
  const site = await serve({ policy: { ...LIVE, allowsPrivateHosts: true } });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /allowsPrivateHosts=true/);
});

test("the preview environment is held to its own [vars], not production's", async (t) => {
  const preview = postureOf(varsFromToml(TOML, "env.preview.vars"));
  const site = await serve({ policy: preview });
  t.after(site.close);
  const run = await verify(site.url, { environment: "preview" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(preview.hosts.length, 0, "the preview really is unpinned, so production's answer was not used");
});

test("a var written below a table header is not a var", () => {
  // TOML puts a bare key in the table above it. This is the file #38 shipped: the
  // D1 block sat between TERMS_VERSION and ALLOWED_HOSTS.
  const misplaced = `[vars]
RELAY_URL = "wss://relay.example.com"
ALLOWED_PORTS = "443,80"

[[d1_databases]]
binding = "DB"

ALLOWED_HOSTS = "www.wikipedia.org"
MAX_STREAMS = "6"
MAX_CONNECTS = "256"
`;
  const vars = varsFromToml(misplaced);
  assert.equal(vars.RELAY_URL, "wss://relay.example.com");
  assert.equal(Object.hasOwn(vars, "ALLOWED_HOSTS"), false, "the key after the table header belongs to the table");
  assert.deepEqual(missingVars(vars), ["ALLOWED_HOSTS", "MAX_STREAMS", "MAX_CONNECTS"]);
});

test("this repository's wrangler.toml puts every var a deployment needs in [vars]", () => {
  assert.deepEqual(missingVars(varsFromToml(TOML)), []);
  assert.equal(varsFromToml(TOML).ALLOWED_HOSTS.split(",").length, 7, "the allowlist is the seven origins the shell advertises");
});

test("a posture that disagrees with the file is named field by field", () => {
  const vars = varsFromToml(TOML);
  assert.deepEqual(postureProblems(vars, { policy: LIVE }), [], "the deployment this file describes agrees with itself");
  const problems = postureProblems(vars, {
    policy: { hosts: ["www.wikipedia.org"], ports: [443], allowsPrivateHosts: true, maxConnects: 8 },
  });
  assert.equal(problems.length, 5, problems.join(" | "));
  assert.match(problems[0], /pins 1 host\(s\)/);
  assert.match(problems[1], /dials ports 443,/);
  assert.match(problems[2], /allowsPrivateHosts=true/);
  assert.match(problems[3], /allows 8 CONNECTs/);
  assert.match(problems[4], /hostListPinned=undefined/);
});

test("the 90a04d9 state — no allowlist, no accounts, no kid — fails on every count", async (t) => {
  // What the rolled-back deployment answered earlier tonight, taken from its own
  // /api/info: an empty allowlist, no accounts block, no ticket block. This is the
  // state the gate exists for, so it is the one that must be red.
  const site = await serve({
    policy: { ports: [443, 80], hosts: [], hostListPinned: false, allowsPrivateHosts: false, maxConnects: 256 },
    accounts: null,
    ticket: null,
  });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.ok(run.stderr.includes("pins 0 host(s) (none)"), run.stderr);
  assert.ok(run.stderr.includes("hostListPinned=false"), run.stderr);
  assert.ok(run.stderr.includes("accounts.configured=undefined"), run.stderr);
});

test("a Worker that mints tickets and publishes no kid fails", async (t) => {
  const site = await serve({ ticket: { configured: true, kid: "" } });
  t.after(site.close);
  const run = await verify(site.url);
  assert.equal(run.status, 1, run.stdout);
  assert.ok(run.stderr.includes("publishes no kid"), run.stderr);
});

test("a Worker that has no database and claims accounts fails", () => {
  const vars = varsFromToml(TOML);
  const problems = postureProblems(vars, { accounts: { configured: true }, policy: LIVE }, { d1: false });
  assert.equal(problems.length, 1, problems.join(" | "));
  assert.ok(problems[0].includes("binds no database"), problems[0]);
});

test("a database with no accounts behind it fails", () => {
  const vars = varsFromToml(TOML);
  const problems = postureProblems(vars, { accounts: { configured: false }, policy: LIVE }, { d1: true });
  assert.equal(problems.length, 1, problems.join(" | "));
  assert.ok(problems[0].includes("accounts.configured=false"), problems[0]);
});

test("a card whose hostListPinned disagrees with the hosts it names fails", () => {
  const vars = varsFromToml(TOML);
  const [problem] = postureProblems(vars, { policy: { ...LIVE, hostListPinned: false } });
  assert.ok(problem.includes("hostListPinned=false"), problem);
  assert.deepEqual(postureProblems(vars, { policy: { ...LIVE, hostListPinned: true } }), []);
});

test("the two cards' class tables are compared field by field, and a difference is named", () => {
  const info = { quota: quotaOf() };
  const card = {
    tickets: {
      classes: {
        free: {
          carriers_per_account: CLASSES.free.carriers,
          streams_per_carrier: CLASSES.free.streamsPerCarrier,
          session_bytes: CLASSES.free.sessionBytes,
        },
      },
    },
  };
  assert.deepEqual(classProblems(info, card), []);

  // Each number is compared, so a class that means one thing at issuance and
  // another at admission cannot pass on the strength of the others.
  for (const [field, value] of [
    ["carriers_per_account", 3],
    ["streams_per_carrier", 16],
    ["session_bytes", 1024],
  ]) {
    const moved = structuredClone(card);
    moved.tickets.classes.free[field] = value;
    const problems = classProblems(info, moved);
    assert.equal(problems.length, 1, field);
    assert.match(problems[0], new RegExp(`"free" ${field} is ${value}`), field);
  }

  // A class this Worker enforces that the relay has never heard of is its own
  // disagreement: the ticket would be minted for a class the relay refuses.
  assert.match(classProblems(info, { tickets: { classes: {} } })[0], /the relay's card does not publish it/);
  // And a card that publishes no table at all is not a pass.
  assert.match(classProblems(info, { tickets: {} })[0], /publishes no ticket classes/);
});

test("a deploy whose relay card disagrees about the class table fails and says which field", async (t) => {
  const card = {
    schema: 1,
    tickets: {
      verify: "on",
      classes: {
        free: {
          carriers_per_account: CLASSES.free.carriers,
          streams_per_carrier: CLASSES.free.streamsPerCarrier,
          session_bytes: CLASSES.free.sessionBytes,
        },
      },
    },
  };
  // §5: a live card publishes the logging half too, and this gate holds the
  // terms page's copy of the relay's window to it — so the fixture carries what
  // a real relay publishes rather than the one member this test was written for.
  card.logging = {
    usage: { value: "on", source: "configured", dir: "/var/log/posthouse" },
    retention: { value: `${USAGE_LINE_DAYS} days`, source: "enforced" },
  };
  const site = await serve({ card });
  t.after(site.close);

  const agreed = await verify(site.url, { relayCard: `${site.url}/policy` });
  assert.equal(agreed.status, 0, agreed.stderr);
  assert.match(agreed.stdout, /class table equal to the relay card/);

  const moved = structuredClone(card);
  moved.tickets.classes.free.session_bytes = 1024;
  const disagreeing = await serve({ card: moved });
  t.after(disagreeing.close);
  const failed = await verify(disagreeing.url, { relayCard: `${disagreeing.url}/policy` });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /class "free" session_bytes is 1024 on the relay's card and 536870912 here/);

  // And a relay that keeps a different window than the terms page promises is
  // the same kind of disagreement: the page would be quoting a number nothing
  // on the relay deletes at.
  const shorter = structuredClone(card);
  shorter.logging.retention.value = "7 days";
  const drift = await serve({ card: shorter });
  t.after(drift.close);
  const retentionFailure = await verify(drift.url, { relayCard: `${drift.url}/policy` });
  assert.equal(retentionFailure.status, 1);
  assert.match(
    retentionFailure.stderr,
    /retention "7 days" and this Worker's terms page promises 30 days/,
  );
});
