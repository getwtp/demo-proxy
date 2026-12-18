// What this job is about to publish, said out loud before it publishes it.
//
//   node scripts/deploy-stamp.mjs
//
// A deploy used to be described by a date and a feeling — "deployed at 22:0x" —
// while the live Worker had been replaced by a tree nobody could name. So the
// commit, whether that tree was clean, and the relay baked into the bundle are
// printed here, written into the run's summary and outputs, and then read back
// from the live site by `scripts/verify-deploy.mjs`.
//
// It refuses, here, before publishing: a build with no relay (a deployment that
// silently falls back to the Worker's own /wtp is a different product at the same
// address) and a build from a tree with uncommitted changes (whose sha does not
// name its bytes).

import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { missingVars, varsFromToml } from "./deploy-config.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STAMP = path.join(ROOT, "worker", "build-stamp.js");
const TOML = path.join(ROOT, "wrangler.toml");

const { BUILD } = await import(pathToFileURL(STAMP).href).then(
  (module) => module,
  () => ({ BUILD: null }),
);

if (!BUILD) {
  console.error(`deploy-stamp: ${path.relative(ROOT, STAMP)} is not there: run \`node build.mjs\` first.`);
  process.exit(1);
}
if (!/^[0-9a-f]{40}$/.test(String(BUILD.sha ?? ""))) {
  console.error(`deploy-stamp: "${BUILD.sha}" is not a full git sha, so this deploy cannot name its commit.`);
  process.exit(1);
}
if (BUILD.relay === "") {
  console.error("deploy-stamp: this build has no relay, so the deployment would silently serve the");
  console.error("  Worker's own /wtp instead of the relay it was meant to carry. Set RELAY_URL in");
  console.error("  wrangler.toml [vars] and rebuild.");
  process.exit(1);
}
if (BUILD.dirty === true) {
  console.error("deploy-stamp: this build came from a tree with uncommitted changes, so its sha does");
  console.error("  not name its bytes. Commit, or rebuild from the commit.");
  process.exit(1);
}

// The vars this deployment will actually have — not the file's key count, but the
// keys TOML puts in `[vars]`. A key below a table header is dropped at deploy
// time and the Worker runs without it, so this refuses here, before publishing,
// rather than after /api/info reports an unpinned proxy.
const vars = varsFromToml(readFileSync(TOML, "utf8"));
const missing = missingVars(vars);
if (missing.length > 0) {
  console.error(`deploy-stamp: wrangler.toml [vars] is missing ${missing.join(", ")}.`);
  console.error("  A var written below a [table] or [[table]] header belongs to that table and is");
  console.error("  dropped at deploy time, so this deployment would run without it. Move it above");
  console.error("  the table, or into [vars].");
  process.exit(1);
}

console.log(`commit  ${BUILD.sha}`);
console.log(`relay   ${BUILD.relay}`);
console.log(`vars    ${Object.keys(vars).join(", ")}`);
console.log(`built   ${BUILD.builtAt} from a clean tree`);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `sha=${BUILD.sha}\nrelay=${BUILD.relay}\nbuilt-at=${BUILD.builtAt}\n`,
  );
}
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "### the commit this deploy builds",
      "",
      "| | |",
      "|---|---|",
      `| commit | \`${BUILD.sha}\` |`,
      `| relay baked into the bundle | \`${BUILD.relay}\` |`,
      `| [vars] the Worker will have | ${Object.keys(vars).map((name) => `\`${name}\``).join(", ")} |`,
      `| built at | ${BUILD.builtAt} |`,
      "",
      "The deployed Worker answers this on `/version`. The job reads it back from the live",
      "site after the deploy and fails when it names a different commit.",
      "",
    ].join("\n"),
  );
}
