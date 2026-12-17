// Gate 1: no claim without a source.
//
//   node test/coverage-sources.mjs
//
// Walks the generated `public/coverage.html` and fails unless every sentence on
// it is an entry in `public/coverage.sources.json` whose quote is still in the
// file, run or repository path it names, and whose text is the text the page
// displays. It also runs the checker against two hand-edited copies — a sentence
// added with no source, and a claim whose text drifted from its map — and fails
// if the checker accepts either. A gate that cannot fail is not a gate.
//
// External sources (a sibling repository) are verified whenever that checkout
// is present; on a CI runner it is not, so they are recorded with repo and
// commit instead of failing. Run
//   WAYFARER_DIR=../wayfarer DEMO_GAME_DIR=../demo-game REWRITER_DIR=../rewriter node test/coverage-sources.mjs
// to verify all of them.

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = path.join(ROOT, "public", "coverage.html");
const MAP = path.join(ROOT, "public", "coverage.sources.json");

const prose = new Set(["p", "li", "dd", "td", "figcaption", "blockquote"]);
const labels = new Set(["h1", "h2", "h3", "h4", "dt", "th"]);

const normal = (text) => text.replace(/\s+/g, " ").trim();
const plain = (html) =>
  normal(
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&"),
  );

// A browser's textContent is not needed here: the page's markup is generated and
// flat, and tag-stripping with whitespace collapse is the same reading a reader
// gets. Claims compare against the text the generator recorded for exactly that.
export function readStory(html) {
  const body = html.slice(html.indexOf("<body"), html.indexOf("</body>") + 7);
  const claims = [];
  const stray = [];
  const closedProse = [];
  const stack = [];
  let cursor = 0;

  const pushText = (text) => {
    if (text === "") return;
    for (const node of stack) {
      if (node.claim) node.claim.text += text;
      node.text += text;
    }
  };

  for (const match of body.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g)) {
    pushText(body.slice(cursor, match.index));
    pushText(" ");
    cursor = match.index + match[0].length;
    const [, closing, rawTag, rest] = match;
    const name = rawTag.toLowerCase();
    const selfClosing = rest.trimEnd().endsWith("/");

    if (closing) {
      const at = stack.map((node) => node.name).lastIndexOf(name);
      if (at === -1) continue;
      while (stack.length > at) {
        const node = stack.pop();
        if (node.prose) closedProse.push(node);
        if (node.claim && normal(node.text) === "") {
          stray.push({ reason: `data-claim="${node.claim.id}" rendered nothing` });
        }
      }
      continue;
    }

    const claimId = (rest.match(/data-claim="([^"]+)"/) ?? [])[1] ?? null;
    const classes = (rest.match(/class="([^"]+)"/) ?? [])[1] ?? "";
    const isLabel = classes.split(/\s+/).includes("label") || labels.has(name);

    if (claimId !== null) {
      if (claims.some((entry) => entry.id === claimId)) throw new Error(`data-claim="${claimId}" appears twice`);
      if (stack.some((node) => node.claim)) throw new Error(`data-claim="${claimId}" is nested inside another claim`);
      const entry = { id: claimId, text: "", depth: 1 };
      claims.push(entry);
      if (!selfClosing) stack.push({ name, claim: entry, text: "", prose: false, isLabel });
      continue;
    }

    if (selfClosing) continue;
    stack.push({ name, claim: null, text: "", prose: prose.has(name) && !isLabel, isLabel });
  }

  if (stack.length > 0) throw new Error(`unclosed element <${stack.at(-1).name}>`);

  // A prose element that rendered text without a claim is a sentence added
  // outside the generator's ledger.
  for (const node of closedProse) {
    if (normal(node.text) !== "") stray.push({ reason: `<${node.name}> holds "${normal(node.text).slice(0, 60)}" with no data-claim` });
  }

  return { claims: claims.map((entry) => ({ id: entry.id, text: plain(entry.text) })), stray };
}

function resolveExternal(source) {
  const name = source.repo.split("/")[1];
  const candidates = [
    process.env[`${name.toUpperCase().replace(/-/g, "_")}_DIR`],
    path.join(ROOT, "..", name),
    path.join(ROOT, "..", `getwtp-${name}`),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, source.file))) return candidate;
  }
  return null;
}

export function checkSources(html, map, { quiet = false } = {}) {
  const problems = [];
  const { claims, stray } = readStory(html);

  for (const strayElement of stray) {
    problems.push(`${strayElement.reason}: a sentence was added without a source`);
  }

  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const mapped = new Map(map.claims.map((claim) => [claim.id, claim]));

  for (const claim of claims) {
    const entry = mapped.get(claim.id);
    if (!entry) {
      problems.push(`data-claim="${claim.id}" has no entry in the source map`);
      continue;
    }
    if (entry.text !== claim.text) {
      problems.push(`data-claim="${claim.id}": the page says "${claim.text}" but the map records "${entry.text}"`);
      continue;
    }
    const source = entry.source;
    if (source.kind === "file" || source.kind === "run") {
      const file = path.join(ROOT, source.file);
      if (!existsSync(file)) {
        problems.push(`data-claim="${claim.id}": ${source.file} does not exist`);
        continue;
      }
      if (!readFileSync(file, "utf8").includes(source.quote)) {
        problems.push(`data-claim="${claim.id}": ${source.file} no longer contains ${JSON.stringify(source.quote)}`);
      }
      if (source.kind === "run" && !source.date) {
        problems.push(`data-claim="${claim.id}": a run source must record its date`);
      }
    } else if (source.kind === "external") {
      if (!source.repo || !source.commit || !source.file || !source.quote) {
        problems.push(`data-claim="${claim.id}": an external source needs repo, commit, file and quote`);
        continue;
      }
      const checkout = resolveExternal(source);
      if (checkout) {
        const file = path.join(checkout, source.file);
        if (!existsSync(file)) problems.push(`data-claim="${claim.id}": ${source.repo}@${source.commit.slice(0, 7)} has no ${source.file}`);
        else if (!readFileSync(file, "utf8").includes(source.quote)) {
          problems.push(`data-claim="${claim.id}": ${source.file} no longer contains ${JSON.stringify(source.quote)}`);
        }
      }
    } else {
      problems.push(`data-claim="${claim.id}": unknown source kind "${source.kind}"`);
    }
  }

  for (const entry of map.claims) {
    if (!byId.has(entry.id)) problems.push(`the source map records "${entry.id}" but the page does not render it`);
  }

  return problems;
}

function requiredIds(map) {
  const missing = [];
  const ids = new Set(map.claims.map((claim) => claim.id));
  // One row per advertised origin, counted from the list the shell serves: a
  // number written here would go stale the day the list changes, and a checker
  // that demands rows the data does not have fails on the change.
  const origins = JSON.parse(readFileSync(path.join(ROOT, "client", "known-origins.json"), "utf8")).origins.length;
  const want = [
    "generated",
    "origins-method",
    "corpus-headline",
    "corpus-caveat",
    "rewriter-scope",
    "rewriter-js",
    "methods-carried",
    "request-body-cap",
    "body-cap",
    "request-corpus",
    "shell-request-path",
    "shell-request-gate",
    "cross-origin",
    "no-sandbox",
    "relay-sees",
    "refusal-why",
    "failures-intro",
    "platform-10ms",
    "platform-sockets",
    "platform-meaning",
    "capacity-provisional",
    "platform-relay-url",
    "demos-honest",
  ];
  for (let index = 1; index <= origins; index += 1) want.push(`origin-${index}`);
  for (let index = 1; index <= 9; index += 1) want.push(`rewriter-attr-${index}`);
  for (const id of want) if (!ids.has(id)) missing.push(id);
  return missing;
}

const html = readFileSync(PAGE, "utf8");
const map = JSON.parse(readFileSync(MAP, "utf8"));

const problems = checkSources(html, map);

for (const id of requiredIds(map)) problems.push(`the page is missing the required statement "${id}"`);

// The gate bites, or it is decoration: a hand-added sentence and a drifted
// claim must both be rejected on a copy of the page.
const added = html.replace("</main>", '<p>A sentence nobody sourced.</p>\n</main>');
if (checkSources(added, map).length === 0) problems.push("the checker accepted a hand-written sentence with no source: the gate does not bite");

const drifted = html.replace(
  /data-claim="corpus-headline"[^>]*>[^<]*/,
  (hit) => `${hit} and 99 of 51, because someone typed it`,
);
if (checkSources(drifted, map).length === 0) problems.push("the checker accepted page text that differs from the source map: the gate does not bite");

if (problems.length > 0) {
  console.error(`coverage sources: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

const verifiedExternal = map.claims.filter((claim) => claim.source.kind === "external" && resolveExternal(claim.source)).length;
const recordedExternal = map.claims.filter((claim) => claim.source.kind === "external").length - verifiedExternal;
console.log(
  `coverage sources: ${map.claims.length} claims, every one traced; ${verifiedExternal} external sources verified ` +
    `against a checkout, ${recordedExternal} recorded with repo and commit; the gate rejects a hand-added sentence ` +
    `and a claim whose text drifted`,
);
