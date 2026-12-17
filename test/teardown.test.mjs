// The teardown sweep has to kill the server and nothing else. The regression it
// pins is real: `lsof -ti tcp:<port>` lists the client too, and the gate is a
// client of its own dev server, so the unfiltered sweep SIGKILLed the process
// that had just printed 33/33.

import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";

import { killListener } from "./teardown.mjs";

const hasLsof = spawnSync("sh", ["-c", "command -v lsof"], { stdio: "ignore" }).status === 0;

const listener = () =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-e", `const s = require("node:net").createServer((c) => c.end("x")); s.listen(0, "127.0.0.1", () => console.log(s.address().port));`],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    child.once("error", reject);
    child.stdout.once("data", (buf) => resolve({ child, port: Number(String(buf).trim()) }));
  });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the sweep kills the listener and leaves this process alive", { skip: hasLsof ? false : "lsof is not installed" }, async () => {
  const { child, port } = await listener();
  // The gate's own connection to its dev server: an open socket from this
  // process, which the unfiltered `lsof -ti tcp:<port>` used to return.
  const client = connect(port, "127.0.0.1");
  await new Promise((resolve) => client.once("connect", resolve));

  const holders = spawnSync("sh", ["-c", `lsof -ti tcp:${port}`], { encoding: "utf8" }).stdout.trim().split("\n");
  assert.ok(holders.includes(String(process.pid)), "this process holds a socket to the port, so it is what the sweep could hit");
  assert.ok(holders.includes(String(child.pid)), "the listener is on the port");

  killListener(port);
  for (let i = 0; i < 50 && alive(child.pid); i += 1) await new Promise((r) => setTimeout(r, 100));

  assert.equal(alive(child.pid), false, "the listener is gone");
  assert.equal(alive(process.pid), true, "and this process survived the sweep");
  client.destroy();
});
