// Reads a deployment's own provenance back from the live site.
//
//   node scripts/verify-deploy.mjs --url https://demo.vaultless.dev
//
// A deploy that does not check what it published is a deploy that can leave a
// stale worker answering — which is exactly what happened once: a live Worker
// built from a tree nobody could name, minting tokens for pages it was not asked
// to serve.
//
// So this compares three things and fails the job when any of them differs:
//
//   GET /version   the Worker's build stamp — the sha it was built from, whether
//                  that tree was dirty, and the relay baked into it
//   GET /sw.js     the served bundle, which must carry the same sha: a Worker
//                  answering the right stamp next to an asset layer from another
//                  build is still not the build that was tested
//   the relay      must be present at all. A deployment with no relay configured
//                  silently falls back to the Worker's own /wtp, which is a
//                  different product wearing the same address.
//
// The expectation defaults to `worker/build-stamp.js`, the record the build in
// this checkout wrote; `--sha` and `--relay` override it, which is how the
// negative case is proven (`npm run verify:deploy -- --sha <wrong>`).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bindsD1, classProblems, postureProblems, retentionProblems, sameRelay, varsFromToml } from "./deploy-config.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STAMP = path.join(ROOT, "worker", "build-stamp.js");
const TOML = path.join(ROOT, "wrangler.toml");

// Nothing here calls `process.exit()`: on Windows a process that exits while a
// stdio pipe is still flushing aborts with 0xC0000409, which reads as a crash
// rather than as "the check failed". The exit code is set instead.
class Stop extends Error {
  constructor(code) {
    super("stop");
    this.code = code;
  }
}

function usage(message) {
  console.error(`verify-deploy: ${message}`);
  console.error("usage: node scripts/verify-deploy.mjs --url <url> [--sha <sha>] [--relay <relay>] [--env <name>] [--relay-card <url>] [--attempts N] [--wait MS]");
  throw new Stop(2);
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) usage(`--${name} needs a value`);
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(target) {
  const response = await fetch(target, { signal: AbortSignal.timeout(15000), redirect: "follow" });
  return { status: response.status, body: await response.text() };
}

/**
 * One attempt. Returns the disagreements, each already a sentence a person can
 * act on; an empty list means the live site is the build.
 */
async function inspect(origin, expectSha, expectRelay, expectVars, expectD1, relayCard) {
  const problems = [];

  let stamp;
  try {
    const answer = await get(`${origin}/version`);
    if (answer.status !== 200) {
      problems.push(`GET /version answered ${answer.status}, so this deployment cannot name its own build`);
    } else {
      stamp = JSON.parse(answer.body);
    }
  } catch (error) {
    problems.push(`GET /version failed: ${error?.message ?? error}`);
  }

  if (stamp) {
    const live = String(stamp.sha ?? "");
    if (live !== expectSha) {
      problems.push(`the live Worker is built from ${live || "a build with no sha"}, this job built ${expectSha}`);
    }
    if (stamp.dirty === true) {
      problems.push("the live Worker was built from a tree with uncommitted changes, so its sha does not name its bytes");
    }
    if (!sameRelay(stamp.relay, expectRelay)) {
      problems.push(`the live Worker carries relay ${stamp.relay || "(none)"}, this job built ${expectRelay}`);
    }
  }

  try {
    const bundle = await get(`${origin}/sw.js`);
    if (bundle.status !== 200) {
      problems.push(`GET /sw.js answered ${bundle.status}`);
    } else if (!bundle.body.includes(expectSha)) {
      problems.push(`/sw.js does not carry ${expectSha}: the asset layer is not the build this job made`);
    } else if (!bundle.body.includes(expectRelay.replace(/^wss?:\/\//, "").replace(/\/+$/, ""))) {
      problems.push(`/sw.js does not carry the relay ${expectRelay}`);
    }
  } catch (error) {
    problems.push(`GET /sw.js failed: ${error?.message ?? error}`);
  }

  // The posture it actually enforces, against the [vars] this checkout means it
  // to have. A var that landed in the wrong TOML table is absent at runtime and
  // says nothing in `/version`; this is the read that names it.
  let info = null;
  try {
    const answer = await get(`${origin}/api/info`);
    if (answer.status !== 200) {
      problems.push(`GET /api/info answered ${answer.status}, so this deployment does not publish its policy`);
    } else {
      info = JSON.parse(answer.body);
      problems.push(...postureProblems(expectVars, info, { d1: expectD1 }));
    }
  } catch (error) {
    problems.push(`GET /api/info failed: ${error?.message ?? error}`);
  }

  if (relayCard !== "") {
    try {
      const answer = await get(relayCard);
      if (answer.status !== 200) {
        problems.push(`GET ${relayCard} answered ${answer.status}, so the relay's classes cannot be compared with this Worker's`);
      } else if (info) {
        const card = JSON.parse(answer.body);
        problems.push(...classProblems(info, card));
        // §5: the terms page's "for 30 days" is this Worker's copy of the
        // relay's window, and a copy is a promise only while it equals the
        // number the relay's pruner deletes at.
        problems.push(...retentionProblems(info, card));
      }
    } catch (error) {
      problems.push(`GET ${relayCard} failed: ${error?.message ?? error}`);
    }
  }

  return problems;
}

async function main() {
  const url = arg("url", "");
  if (url === "") usage("no --url: nothing to read the stamp back from");
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    usage(`--url "${url}" is not a URL`);
  }

  const built = await import(pathToFileURL(STAMP).href).then(
    ({ BUILD }) => BUILD,
    () => null,
  );
  const expectSha = arg("sha", built?.sha ?? "");
  const expectRelay = arg("relay", built?.relay ?? "");
  // Which environment's `[vars]` the deployed posture is held to: the preview
  // environment publishes its own, and holding it to production's would fail a
  // deploy that is right by its own configuration.
  const environment = arg("env", "");
  const section = environment === "" ? "vars" : `env.${environment}.vars`;
  const toml = readFileSync(TOML, "utf8");
  const expectVars = varsFromToml(toml, section);
  const expectD1 = bindsD1(toml);
  if (Object.keys(expectVars).length === 0) usage(`wrangler.toml has no [${section}], so there is nothing to hold the deployment to`);
  // The relay's own card, when given: §3 lives on both sides, and a class whose
  // numbers differ between the two cards is a quota nobody can predict.
  const relayCard = arg("relay-card", "");
  const attempts = Math.max(1, Number(arg("attempts", "6")) || 1);
  const waitMs = Math.max(0, Number(arg("wait", "3000")) || 0);

  if (expectSha === "") usage("no sha to expect: the build did not record one, and --sha was not given");
  if (expectRelay === "") {
    // Not a "nothing to compare" pass. The build said this deployment has no
    // relay, which is the fallback shape, and the fallback is not a product.
    console.error("verify-deploy: this build has no relay configured.");
    console.error("  A deployment without one serves this Worker's own /wtp instead of the relay");
    console.error("  it was meant to carry. Set RELAY_URL in wrangler.toml [vars] and rebuild.");
    return 1;
  }

  const started = Date.now();
  let problems = ["the first attempt did not run"];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    problems = await inspect(origin, expectSha, expectRelay, expectVars, expectD1, relayCard);
    if (problems.length === 0) {
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`live  ${origin} is build ${expectSha}`);
      console.log(`      relay ${expectRelay}, /version, /sw.js and /api/info agree, tree clean`);
      if (relayCard !== "") {
        console.log(`      class table equal to the relay card at ${relayCard}`);
        console.log("      retention equal to the relay's own pruner");
      }
      console.log(`      matched on attempt ${attempt} of ${attempts} in ${seconds} s`);
      return 0;
    }
    if (attempt < attempts) {
      console.log(`attempt ${attempt}/${attempts} disagreed, waiting ${waitMs} ms:`);
      for (const problem of problems) console.log(`  - ${problem}`);
      await sleep(waitMs);
    }
  }

  console.error(`\nverify-deploy: ${origin} is not the build this job made, after ${attempts} attempt(s).`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\n  This is the check that catches a stale or hand-made deployment. Nothing was rolled back.");
  return 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  process.exitCode = error.code;
}
