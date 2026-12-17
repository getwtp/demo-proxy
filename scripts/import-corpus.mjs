// Snapshot the Wayfarer live corpus into `data/corpus.json`.
//
// The coverage page is generated from data this repository owns, so a build
// with no network and no sibling checkout still produces the same page. This
// script is how the snapshot gets fresher: point it at a wayfarer checkout and
// it recomputes every number from `corpus/origins.json`, records the commit and
// the run's date and engine, and refuses a manifest that does not hang together.
//
//   node scripts/import-corpus.mjs ../wayfarer
//
// Every number on the page comes from the file it writes, and `test/coverage-render.mjs`
// recomputes them from the same rows rather than trusting the totals.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "data", "corpus.json");

const checkout = process.argv[2] ?? process.env.WAYFARER_DIR;
if (!checkout) {
  console.error("usage: node scripts/import-corpus.mjs /path/to/getwtp/wayfarer");
  console.error("The snapshot in data/corpus.json is committed so builds need no sibling checkout.");
  process.exit(2);
}

const manifestPath = path.join(checkout, "corpus", "origins.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const origins = manifest.origins ?? [];

// One row per origin: the last observation is the one the manifest keeps, and
// `loaded`/`contained` are only ever read from it.
const rows = origins.map((origin) => {
  const observed = (origin.observed ?? []).at(-1) ?? {};
  return {
    id: origin.id,
    url: origin.url,
    expect: origin.expect,
    available: origin.available,
    check: origin.check,
    why: origin.why,
    run: {
      date: observed.date ?? null,
      engine: observed.engine ?? null,
      state: observed.state ?? null,
      loaded: observed.loaded === true,
      contained: observed.contained === true,
      owner: observed.owner ?? null,
      note: observed.note ?? null,
    },
  };
});

const dates = [...new Set(rows.map((row) => row.run.date).filter(Boolean))];
if (dates.length !== 1) {
  console.error(`corpus/origins.json holds ${dates.length} run dates (${dates.join(", ")}); one recorded run is what a page may state`);
  process.exit(1);
}
const engines = [...new Set(rows.map((row) => row.run.engine).filter(Boolean))];
if (engines.length !== 1) {
  console.error(`corpus/origins.json holds ${engines.length} engines (${engines.join(", ")}); the page names one`);
  process.exit(1);
}

const loaded = rows.filter((row) => row.run.loaded).length;
const contained = rows.filter((row) => row.run.loaded && row.run.contained).length;
if (contained > loaded || loaded > rows.length) {
  console.error(`contained ${contained} cannot exceed loaded ${loaded}, loaded cannot exceed ${rows.length} origins`);
  process.exit(1);
}

const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const snapshot = {
  provenance: {
    repo: "getwtp/wayfarer",
    path: "corpus/origins.json",
    commit,
    retrieved: manifest.retrieved ?? null,
    runDate: dates[0],
    engine: engines[0],
    tier: "tier 2, the live corpus",
    cadence: "nightly and on demand, never required for merge",
    note: manifest.note ?? null,
    imported: new Date().toISOString().slice(0, 10),
    importedBy: "scripts/import-corpus.mjs",
  },
  totals: { origins: rows.length, loaded, contained },
  refusals: rows
    .filter((row) => row.expect === "refusal")
    .map((row) => ({ id: row.id, url: row.url, why: row.why, date: row.run.date })),
  failures: rows
    .filter((row) => row.expect !== "refusal" && row.run.state !== "pass")
    .map((row) => ({
      id: row.id,
      url: row.url,
      state: row.run.state,
      owner: row.run.owner,
      date: row.run.date,
      why: row.why,
    })),
  rows,
};

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`${OUT}: ${rows.length} origins, ${loaded} loaded, ${contained} contained, run ${dates[0]} on ${engines[0]}, commit ${commit.slice(0, 7)}`);
