// The deploy read-back, and the relay setting it compares against.
//
// A provenance check that has never failed is decoration, so every side of this
// runs here against a server this file owns: the match that must pass, and each
// disagreement that must fail — a stale sha (the stale worker that started all
// this), a different relay, a dirty build, an asset layer from another build, an
// answer that is not there, and a build with no relay at all.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { relayFromToml, resolveRelay, sameRelay } from "../scripts/deploy-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "verify-deploy.mjs");

const SHA = "8c69624e3f7a6a0f3f2b1c4d5e6f708192a3b4c5";
const OTHER = "d08f5ab7c9e1f2a3b4c5d6e7f8091a2b3c4d5e6f";
const RELAY = "wss://relay.example.com";

/** A deployment that answers `/version` and `/sw.js` the way a build would. */
async function serve({ sha = SHA, dirty = false, relay = RELAY, bundle = null, status = 200 } = {}) {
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
function verify(url, { sha = SHA, relay = RELAY } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, "--url", url, "--sha", sha, "--relay", relay, "--attempts", "2", "--wait", "10"],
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
