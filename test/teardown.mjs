// The dev server's teardown, in one place, because the wrong version of it
// killed the gate that had already passed.
//
// `wrangler dev` does not run in its own process group here, so signalling the
// pid it was spawned with leaves `workerd` behind; the sweep below is what
// finishes the job. It has to name listeners only: `lsof -ti tcp:<port>` also
// lists the client end of every connection to that port, and a gate holds a
// keep-alive socket to the server it just drove (the healthz poll and the
// coverage fetch), so the unfiltered sweep SIGKILLed the gate itself — exit 137
// in CI, ten milliseconds after it printed 33/33.

import { spawnSync } from "node:child_process";

export function killListener(port) {
  return spawnSync(
    "sh",
    ["-c", `lsof -ti tcp:${port} -sTCP:LISTEN | grep -v -x ${process.pid} | xargs -r kill -9`],
    { stdio: "ignore", timeout: 5000 },
  );
}
