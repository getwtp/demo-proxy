// Gate 2: the page's own rendering.
//
//   node test/coverage-render.mjs
//
// Opens the built `public/coverage.html` in a real headless browser and reads
// the DOM a reader sees: the number of origin rows, the failure list, the
// aggregate figures, the rewriter grammar, the latency figure and its subject.
// Every one is compared with the data file it came from, recomputed from the
// rows rather than trusted from a total — the count the page displays is the
// count the data supports.
//
// It also lints the page for a bare millisecond figure and runs the same checks
// against a page with half its origin rows deleted; if that copy passes, the
// gate does not bite and this exits non-zero.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, openPage, poll } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = path.join(ROOT, "public", "coverage.html");
const OUT = path.join(ROOT, "test", ".out");
mkdirSync(OUT, { recursive: true });

const readJSON = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));
const known = readJSON("client/known-origins.json");
const corpus = readJSON("data/corpus.json");
const rewriter = readJSON("data/rewriter.json");
const failures = readJSON("data/failures.json");
const demos = readJSON("data/demos.json");

const rows = corpus.rows ?? [];
const expected = {
  origins: known.origins.length,
  originsDate: known.checked,
  failures: failures.entries.length + corpus.failures.length,
  refusals: corpus.refusals.length,
  attributes: rewriter.attributes.items,
  total: rows.length,
  loaded: rows.filter((row) => row.run.loaded).length,
  contained: rows.filter((row) => row.run.loaded && row.run.contained).length,
};

const probe = `(() => {
  const text = (element) => (element ? element.innerText.replace(/\\s+/g, " ").trim() : null);
  const children = (list) => [...document.querySelectorAll('[data-list="' + list + '"] > li')];
  const latency = [...document.querySelectorAll("[data-latency]")];
  const body = document.body.innerText;
  const withoutLatency = latency.reduce((carry, element) => carry.replace(element.innerText, " "), body);
  return {
    title: document.title,
    originRows: children("origins").map(text),
    failureRows: children("failures").map(text),
    refusalRows: children("refusals").map(text),
    attributes: children("rewriter").slice(0, ${rewriter.attributes.items.length}).map((li) => li.querySelector("code").textContent.trim()),
    figures: {
      total: text(document.querySelector('[data-claim="corpus-total"]')),
      loaded: text(document.querySelector('[data-claim="corpus-loaded"]')),
      contained: text(document.querySelector('[data-claim="corpus-contained"]')),
      engine: text(document.querySelector('[data-claim="corpus-engine"]')),
    },
    corpusHeadline: text(document.querySelector('[data-claim="corpus-headline"]')),
    latency: latency.map((element) => ({ host: element.dataset.latency, text: text(element) })),
    bareMs: (withoutLatency.match(/\\d+(?:\\.\\d+)?\\s*ms\\b/g) ?? []),
    demos: [...document.querySelectorAll("[data-demo]")].map((element) => ({
      id: element.dataset.demo,
      where: element.querySelector("[data-where]")?.dataset.where ?? null,
      text: text(element),
    })),
  };
})()`;

function assertRendering(seen, data) {
  const problems = [];
  if (seen.title !== "demo-proxy — coverage") problems.push(`title is ${JSON.stringify(seen.title)}`);

  if (seen.originRows.length !== data.origins) {
    problems.push(`the page shows ${seen.originRows.length} origin rows; client/known-origins.json holds ${data.origins}`);
  }
  for (const origin of known.origins) {
    if (!seen.originRows.some((row) => row.includes(origin.name))) problems.push(`no origin row for ${origin.name}`);
  }
  for (const row of seen.originRows) {
    if (!row.includes(data.originsDate)) problems.push(`an origin row does not name its checked date: ${row.slice(0, 60)}`);
  }

  if (seen.failureRows.length !== data.failures) {
    problems.push(`the page shows ${seen.failureRows.length} named failures; the data holds ${data.failures}`);
  }
  for (const row of seen.failureRows) {
    if (!/\d{4}-\d{2}-\d{2}/.test(row)) problems.push(`a failure row has no date: ${row.slice(0, 60)}`);
  }

  if (seen.refusalRows.length !== data.refusals) {
    problems.push(`the page shows ${seen.refusalRows.length} refusal rows; the corpus holds ${data.refusals}`);
  }
  for (const refusal of corpus.refusals) {
    if (!seen.refusalRows.some((row) => row.includes(refusal.url))) problems.push(`no refusal row for ${refusal.url}`);
  }

  if (seen.attributes.length !== data.attributes.length) {
    problems.push(`the page lists ${seen.attributes.length} rewriter attributes; the source snapshot has ${data.attributes.length}`);
  }
  data.attributes.forEach((name, index) => {
    if (seen.attributes[index] !== name) problems.push(`rewriter attribute ${index + 1} is ${JSON.stringify(seen.attributes[index])}, the data says ${JSON.stringify(name)}`);
  });

  for (const [key, value] of Object.entries({ total: data.total, loaded: data.loaded, contained: data.contained })) {
    if (Number(seen.figures[key]) !== value) problems.push(`the page shows ${key} ${JSON.stringify(seen.figures[key])}; the rows recompute to ${value}`);
  }
  if (!seen.corpusHeadline.includes(`${data.contained} of ${data.total}`) && !seen.corpusHeadline.includes(`${data.contained}`)) {
    problems.push("the corpus headline does not carry the contained count");
  }
  if (!seen.corpusHeadline.includes(corpus.provenance.runDate)) problems.push("the corpus headline does not name the run's date");
  if (!seen.corpusHeadline.includes(corpus.provenance.repo)) problems.push("the corpus headline does not name the repository");

  if (seen.latency.length !== demos.demos.filter((demo) => demo.latency).length) {
    problems.push(`the page shows ${seen.latency.length} latency figures; the demos data holds ${demos.demos.filter((demo) => demo.latency).length}`);
  }
  for (const [index, demo] of demos.demos.filter((entry) => entry.latency).entries()) {
    const shown = seen.latency[index];
    if (!shown) continue;
    const record = demo.latency;
    for (const part of [record.figure, record.range, record.host, record.path, `${record.trials} trials`, record.state]) {
      if (!shown.text.includes(part)) problems.push(`the latency figure does not name ${JSON.stringify(part)}`);
    }
  }
  if (seen.bareMs.length > 0) {
    problems.push(`a bare millisecond figure appears outside a measured claim: ${seen.bareMs.join(", ")}`);
  }

  for (const demo of demos.demos) {
    const block = seen.demos.find((entry) => entry.id === demo.id);
    if (!block) {
      problems.push(`no demo block for ${demo.id}`);
      continue;
    }
    if (block.where !== "local") problems.push(`the ${demo.name} is not marked as running locally`);
    if (!/runs locally/i.test(block.text)) problems.push(`the ${demo.name} block does not say where it runs`);
    if (!block.text.includes(demo.gate)) problems.push(`the ${demo.name} block does not name its gate command`);
  }

  return problems;
}

const browser = await launchBrowser();
const problems = [];
let checked = 0;

try {
  const url = new URL(`file://${PAGE.replace(/\\/g, "/")}`).href;
  const page = await openPage(browser, url);
  const seen = await poll(page, probe, (value) => value && value.originRows.length > 0, 15_000);
  problems.push(...assertRendering(seen, expected));
  checked = seen.originRows.length;
  if (page.consoleLines.some((line) => line.startsWith("[exception]"))) {
    problems.push(`the page threw: ${page.consoleLines.join(" | ")}`);
  }
  page.close();

  // The gate bites: half the origin rows removed must break the count check.
  const mutated = readFileSync(PAGE, "utf8").replace(
    /(<ul class="coverage-list" data-list="origins">[\s\S]*?<\/ul>)/,
    (block) => {
      const lines = block.split("\n");
      return lines.slice(0, 2).concat(lines.slice(-2)).join("\n");
    },
  );
  const copy = path.join(OUT, "coverage-mutated.html");
  writeFileSync(copy, mutated);
  const mutant = await openPage(browser, new URL(`file://${copy.replace(/\\/g, "/")}`).href);
  const seenMutant = await poll(mutant, probe, (value) => value && value.originRows.length > 0, 15_000);
  if (assertRendering(seenMutant, expected).length === 0) {
    problems.push("the gate accepted a page with half its origin rows deleted: it does not bite");
  }
  mutant.close();
} finally {
  await browser.close();
}

if (problems.length > 0) {
  console.error(`coverage rendering: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `coverage rendering: ${checked}/${expected.origins} origin rows, ${expected.failures} named failures, ` +
    `${expected.refusals} refusals, ${expected.attributes.length} rewriter attributes, corpus ${expected.contained}/${expected.total} ` +
    `(${expected.loaded} loaded) all read from the rendered page and equal to the data; no bare ms figure; ` +
    `the same checks reject a page with half its origin rows deleted`,
);
