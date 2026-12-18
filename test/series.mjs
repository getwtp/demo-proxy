// A counted series of the seven-origin sweep, against a deployment that is up.
//
//   node test/series.mjs                          # 20 iterations of https://demo.vaultless.dev
//   ITERATIONS=3 BASE=https://demo.vaultless.dev node test/series.mjs
//   ORIGINS=https://wedge-control.invalid/ node test/series.mjs --iterations=1   # a control run
//
// `test/gate.mjs` is the CI gate: one pass, loopback fixtures, deterministic.
// `test/e2e.mjs` is one pass against public origins. Neither can answer the
// question this exists for — does the shell still answer after a few origins,
// over and over — because a shell that wedges on its fourth origin passes a
// single pass that happened to start after the wedge.
//
// An iteration is a visitor: a fresh browser, a fresh profile, a fresh relay
// session, the seven origins the shell advertises, in order, no dwell between
// them. An origin that does not render is a block, and a block stops the
// series: the iteration number and the page are the finding, and a total
// continued past it would be a number about a shell nobody has anymore.
//
// There are three outcomes per origin and they are not the same thing:
//   renders  a /sw/ document with a title or real body text, no failure surface
//   failure  the shell painted a named failure surface (the origin, the relay or
//            the connection refused it) — reported with its phase, not a pass
//   block    the frame never showed the target inside the deadline: the wedge

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchBrowser, openPage, poll } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.BASE ?? "https://demo.vaultless.dev").replace(/\/$/, "");
const ITERATIONS = Number(process.env.ITERATIONS ?? 20);
const DWELL_MS = Number(process.env.DWELL_MS ?? 0);
// The deadline one origin gets before it is a block. Only a control run lowers it.
const DEADLINE_MS = Number(process.env.DEADLINE_MS ?? 60_000);
const OUT = path.join(ROOT, "test", ".out");
mkdirSync(OUT, { recursive: true });

const { origins: ADVERTISED } = JSON.parse(readFileSync(path.join(ROOT, "client", "known-origins.json"), "utf8"));
const ORIGINS = process.env.ORIGINS
  ? process.env.ORIGINS.split(",").map((url) => ({ url: url.trim() }))
  : ADVERTISED;

// What a reader sees, read from the frame the service worker answered. The path
// carries the encoded target, so a check cannot be satisfied by the previous
// origin's document still sitting in the frame.
const probe = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  const frame = pane?.querySelector('iframe');
  const doc = frame?.contentDocument;
  return {
    framePath: (() => { try { return frame?.contentWindow.location.pathname ?? ''; } catch { return 'x'; } })(),
    title: doc?.title ?? '',
    text: (doc?.body?.innerText ?? '').replace(/\\s+/g, ' ').trim(),
    error: doc?.documentElement?.dataset?.wayfarerError ?? null,
    failure: doc?.querySelector?.('.reason')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
    bytes: document.getElementById('diag-bytes')?.textContent ?? '',
  };
})()`;

async function visit(page, url) {
  await page.evaluate(`(() => {
    const input = document.getElementById('url');
    input.value = ${JSON.stringify(url)};
    document.getElementById('omnibox').requestSubmit();
  })()`);
}

async function iteration(index) {
  const started = Date.now();
  const browser = await launchBrowser();
  const outcomes = [];
  try {
    const page = await openPage(browser, `${BASE}/`);
    try {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      const ready = await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 45_000).catch(() => "");
      if (ready !== "ready") return { index, outcomes, stopped: { origin: "(shell)", kind: "block", detail: "the shell never reached ready" } };
      const controlled = await poll(page, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 30_000).catch(() => false);
      if (controlled !== true) return { index, outcomes, stopped: { origin: "(shell)", kind: "block", detail: "the service worker never took control" } };

      for (const origin of ORIGINS) {
        const at = Date.now();
        await visit(page, origin.url);
        const seen = await poll(
          page,
          probe,
          (v) => v.framePath.includes(encodeURIComponent(origin.url)) && (v.error !== null || v.title !== "" || v.text.length > 40),
          DEADLINE_MS,
        ).catch(() => null);
        const seconds = ((Date.now() - at) / 1000).toFixed(1);
        if (!seen) {
          outcomes.push({ origin: origin.url, kind: "block", seconds });
          return { index, outcomes, stopped: { origin: origin.url, kind: "block", detail: `the frame never showed this target in ${DEADLINE_MS} ms` } };
        }
        if (seen.error !== null) {
          const outcome = { origin: origin.url, kind: "failure", phase: seen.error, detail: seen.failure.slice(0, 160), seconds };
          outcomes.push(outcome);
          return { index, outcomes, stopped: { ...outcome } };
        }
        outcomes.push({ origin: origin.url, kind: "renders", title: seen.title.slice(0, 40), chars: seen.text.length, bytes: seen.bytes, seconds });
        if (DWELL_MS) await new Promise((resolve) => setTimeout(resolve, DWELL_MS));
      }
      return { index, outcomes, stopped: null };
    } finally {
      try { page.close(); } catch {}
    }
  } finally {
    try { await browser.close(); } catch {}
  }
}

async function main() {
  console.log(`series against ${BASE}`);
  console.log(`  ${ITERATIONS} iterations x ${ORIGINS.length} origins, fresh browser per iteration, dwell ${DWELL_MS} ms`);

  // Identity first: a series against a deployment that is not the build in this
  // tree says nothing about this tree.
  const local = path.join(ROOT, "public", "sw.js");
  let served = null;
  try {
    served = await fetch(`${BASE}/sw.js?cb=${Date.now()}`).then((r) => r.text());
  } catch (error) {
    console.log(`  the served sw.js could not be read: ${error.message}`);
  }
  const { createHash } = await import("node:crypto");
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  let localDigest = null;
  try {
    localDigest = digest(readFileSync(local, "utf8"));
  } catch {}
  const identity = served !== null && localDigest !== null && digest(served) === localDigest;
  console.log(`  served sw.js ${served === null ? "(unreadable)" : digest(served).slice(0, 16)} · local build ${localDigest === null ? "(absent)" : localDigest.slice(0, 16)} → ${identity ? "identical" : "NOT the local build"}`);

  const started = Date.now();
  const results = [];
  let block = null;
  for (let i = 1; i <= ITERATIONS; i += 1) {
    const at = Date.now();
    const result = await iteration(i);
    results.push(result);
    const rendered = result.outcomes.filter((o) => o.kind === "renders").length;
    const seconds = ((Date.now() - at) / 1000).toFixed(1);
    console.log(`  iteration ${i}/${ITERATIONS}: ${rendered}/${ORIGINS.length} rendered · ${seconds}s${result.stopped ? ` · STOPPED on ${result.stopped.origin} (${result.stopped.kind}${result.stopped.phase ? `: ${result.stopped.phase}` : ""})` : ""}`);
    if (result.stopped) {
      block = { iteration: i, ...result.stopped };
      break;
    }
  }

  const wall = ((Date.now() - started) / 1000).toFixed(1);
  const completed = results.filter((r) => !r.stopped).length;
  const passes = results.reduce((sum, r) => sum + r.outcomes.filter((o) => o.kind === "renders").length, 0);
  const attempts = results.reduce((sum, r) => sum + r.outcomes.length, 0);
  console.log("");
  console.log(`iterations:   ${results.length} of ${ITERATIONS}${completed === results.length ? " (all completed)" : ` (${completed} completed, the last one stopped)`}`);
  console.log(`origin visits: ${attempts}`);
  console.log(`passes:       ${passes}`);
  console.log(`blocks:       ${block ? 1 : 0}${block ? ` — iteration ${block.iteration}, ${block.origin} (${block.kind}: ${block.detail ?? block.phase})` : ""}`);
  console.log(`wall time:    ${wall} s`);
  console.log(`identity:     served sw.js ${identity ? "equals" : "does NOT equal"} this tree's build`);

  writeFileSync(
    path.join(OUT, "series.json"),
    JSON.stringify({ base: BASE, iterations: ITERATIONS, origins: ORIGINS.map((o) => o.url), results, block, wall, identity }, null, 2),
  );
  process.exit(block || !identity ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
