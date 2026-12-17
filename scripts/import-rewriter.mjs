// Snapshot the rewriter's grammar into `data/rewriter.json`.
//
// The coverage page states what the rewriter maps, and that list has to be read
// from the rewriter's own source rather than remembered. This script parses
// `src/html.rs` and `src/css.rs` out of a getwtp/rewriter checkout and records
// each item with the file and the literal it came from, so the page's gate can
// check the quote is still there.
//
//   node scripts/import-rewriter.mjs ../rewriter

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "data", "rewriter.json");

const checkout = process.argv[2] ?? process.env.REWRITER_DIR;
if (!checkout) {
  console.error("usage: node scripts/import-rewriter.mjs /path/to/getwtp/rewriter");
  console.error("The snapshot in data/rewriter.json is committed so builds need no sibling checkout.");
  process.exit(2);
}

const html = readFileSync(path.join(checkout, "src", "html.rs"), "utf8");
const css = readFileSync(path.join(checkout, "src", "css.rs"), "utf8");

// `const URL_ATTRS: [&[u8]; 7] = [ ... ];` — the count in the type is checked
// against the list so a source that drifted is a loud failure, not a quiet one.
function arrayOf(source, name) {
  const match = source.match(new RegExp(`const ${name}: \\[&\\[u8\\]; (\\d+)\\] = \\[([\\s\\S]*?)\\];`));
  if (!match) throw new Error(`src/html.rs has no ${name} array`);
  const items = [...match[2].matchAll(/b"([^"]+)"/g)].map((hit) => hit[1]);
  if (items.length !== Number(match[1])) {
    throw new Error(`${name}: ${items.length} entries, the type says ${match[1]}`);
  }
  return items;
}

const urlAttrs = arrayOf(html, "URL_ATTRS");
const srcsetAttrs = arrayOf(html, "SRC_SET_ATTRS");
const attributes = [...urlAttrs, ...srcsetAttrs];

if (!css.includes("b\"url(\"")) throw new Error("src/css.rs no longer looks at url()");
if (!/fn declares_refresh[\s\S]*?b"http-equiv"/.test(html)) {
  throw new Error("src/html.rs no longer handles meta http-equiv=\"refresh\"");
}

const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const snapshot = {
  provenance: {
    repo: "getwtp/rewriter",
    commit,
    imported: new Date().toISOString().slice(0, 10),
    importedBy: "scripts/import-rewriter.mjs",
  },
  attributes: {
    source: "src/html.rs",
    kind: "HTML attributes whose value is a URL the browser will fetch",
    items: attributes,
    quotes: [...urlAttrs, ...srcsetAttrs].map((name) => `b"${name}"`),
  },
  css: {
    source: "src/css.rs",
    kind: "url() in a style attribute, a <style> block, or a CSS response body",
    quote: 'b"url("',
    item: "url()",
  },
  metaRefresh: {
    source: "src/html.rs",
    kind: 'the url= value of <meta http-equiv="refresh">',
    quote: 'b"http-equiv"',
    item: '<meta http-equiv="refresh">',
  },
  notMapped: {
    source: "src/lib.rs",
    kind: "a URL built in JavaScript",
    quote: "Strings in JavaScript are the",
  },
  bodyCap: {
    source: "src/lib.rs",
    kind: "the worker buffers a body up to 2 MiB and streams past it",
    quote: "buffers a body up to 2 MiB",
  },
};

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`${OUT}: ${attributes.length} attributes + ${snapshot.css.item} + meta refresh, commit ${commit.slice(0, 7)}`);
