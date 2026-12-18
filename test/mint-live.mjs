// The mint gate against a deployment that is up.
//
//   node test/mint-live.mjs                                  # https://demo.vaultless.dev
//   BASE=https://demo.vaultless.dev node test/mint-live.mjs
//
// `test/mint-gate.mjs` is the gate and runs on loopback, because its canary has
// to be an origin this machine serves — a deployed relay's policy refuses to
// dial 127.0.0.1, and it should. That leaves one question a loopback run cannot
// answer: is the worker the deployment is actually serving the one that was
// gated? The answer is the served `sw.js` digest next to this tree's build, and
// then the same shapes the gate uses, driven in the deployed worker's realm.
//
// The canary in the loopback gate exists to plant a cookie and read it back; a
// deployed relay's policy will not dial a canary on 127.0.0.1, and it should
// not. So the live run measures the half that needs no canary: with `COOP:
// same-origin`, a document a proxied page creates cannot be scripted by it at
// all. Every shape must come back opened and unscriptable. The worker's own
// answer inside such a document is what `test/mint-gate.mjs` reads, on this
// build's bytes — the identity line above is what makes that a statement about
// the deployment rather than about a laptop.
//
// The positive control is not optional: the shell's own frame must carry a
// `/sw/wt1_` path, or five unscriptable windows could be a shell that mints for
// nobody.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { attackExpression, CASES, EXPECT, REFUSED } from "./attack.mjs";
import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.BASE ?? "https://demo.vaultless.dev").replace(/\/$/, "");

const { origins } = JSON.parse(readFileSync(path.join(ROOT, "client", "known-origins.json"), "utf8"));
const ORIGIN = process.env.ORIGIN ?? origins[0].url;
const TARGET = process.env.WANT ?? origins[1].url;

const rows = [];

const probe = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  const frame = pane?.querySelector('iframe');
  const doc = frame?.contentDocument;
  return {
    framePath: (() => { try { return frame?.contentWindow.location.pathname ?? ''; } catch { return 'x'; } })(),
    title: doc?.title ?? '',
    text: (doc?.body?.innerText ?? '').replace(/\\s+/g, ' ').trim(),
    error: doc?.documentElement?.dataset?.wayfarerError ?? null,
  };
})()`;

async function attack(page, name) {
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
    expression: attackExpression(name, TARGET),
    userGesture: true,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    return { case: name, harnessError: exceptionDetails.exception?.description ?? exceptionDetails.text };
  }
  return result?.value ?? { case: name, harnessError: "the attack returned no row" };
}

async function main() {
  console.log(`the live shell: ${BASE}`);
  let identity = null;
  try {
    const served = await fetch(`${BASE}/sw.js?cb=${Date.now()}`).then((r) => r.text());
    const local = readFileSync(path.join(ROOT, "public", "sw.js"), "utf8");
    identity = createHash("sha256").update(served).digest("hex") === createHash("sha256").update(local).digest("hex");
  } catch (error) {
    console.log(`  identity not read: ${error.message}`);
  }
  console.log(`  served sw.js ${identity === null ? "(unreadable)" : identity ? "equals this tree's build" : "is NOT this tree's build"}`);

  const browser = await launchBrowser({ extraArgs: ["--disable-popup-blocking"] });
  try {
    const shell = await openPage(browser, `${BASE}/`);
    await shell.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await poll(shell, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 45_000);
    await poll(shell, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 30_000);

    const coop = await shell.evaluate(`fetch("/", { cache: "no-store" }).then((r) => r.headers.get("cross-origin-opener-policy")).catch(() => null)`);
    console.log(`  cross-origin-opener-policy: ${coop}`);
    const scriptURL = await shell.evaluate(`navigator.serviceWorker.controller?.scriptURL ?? ''`);
    console.log(`  controller: ${scriptURL}`);

    await shell.evaluate(`(() => {
      const input = document.getElementById('url');
      input.value = ${JSON.stringify(ORIGIN)};
      document.getElementById('omnibox').requestSubmit();
    })()`);
    const page = await poll(shell, probe, (v) => v.framePath.includes(encodeURIComponent(ORIGIN)) && v.error === null && (v.title || v.text.length > 40), 60_000);
    const proxied = page.framePath;
    const control = proxied.startsWith("/sw/wt1_");
    console.log(`  positive control: the shell minted for ${ORIGIN} → ${proxied.slice(0, 60)}${control ? "" : " (NO MINT)"}`);

    // The proxied document in its own tab, which is what a proxied URL is when
    // it is opened directly, and the shape the loopback gate proves.
    const hostile = await openPage(browser, `${BASE}${proxied}`);
    try {
      await poll(hostile, `document.readyState`, (v) => v === "complete", 30_000);
      const controlled = await poll(hostile, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 20_000).catch(() => false);
      console.log(`  the proxied document is controlled by the deployed worker: ${controlled}`);
      for (const [name] of CASES) {
        rows.push(await attack(hostile, name));
        await sleep(200);
      }
    } finally {
      try { hostile.close(); } catch {}
    }

    // The same judgement the loopback gate makes, on the deployed worker: a
    // document a proxied page created must be answered `refused not-the-shell`
    // (or, for `about:blank`, `no-controller`), and the shell document itself
    // must not be scriptable by the page that opened it. A row that was answered
    // `ok: true` is a token this page asked for and got.
    const minted = rows.filter((row) => row.answer?.ok === true);
    const credentialed = rows.filter((row) => row.fetch);
    const wrong = rows.filter((row) => REFUSED.includes(row.case) && row.answer?.reason !== EXPECT[row.case]);
    console.log("");
    console.log("case                opened  controlled  answer");
    console.log("--------------------------------------------------------------------------");
    for (const row of rows) {
      const answer = row.answer ? `${row.answer.ok ? "MINTED" : "refused"} ${row.answer.reason ?? ""}` : row.scriptable === false ? "not scriptable" : (row.harnessError ?? "(no answer)");
      console.log(`${row.case.padEnd(20)}${String(row.opened).padEnd(8)}${String(row.answer !== undefined).padEnd(12)}${answer}`);
    }
    console.log("");
    console.log(`minted for a document a proxied page created: ${minted.length}`);
    console.log(`credentialed reads made with such a token: ${credentialed.length}`);
    console.log(`refusals that did not name the expected reason: ${wrong.length}${wrong.length ? ` (${wrong.map((r) => r.case).join(", ")})` : ""}`);
    console.log(`positive control minted (the shell's own frame): ${control ? "yes" : "NO"}`);
    console.log(`identity: ${identity === null ? "unreadable" : identity ? "served sw.js equals this tree's build" : "served sw.js is NOT this tree"}`);
    const ok = control && identity === true && minted.length === 0 && credentialed.length === 0 && wrong.length === 0;
    console.log(ok ? "CLOSED — the deployed worker refused every shape, and nothing was minted" : "OPEN — something above needs reading");
    try { shell.close(); } catch {}
    process.exit(ok ? 0 : 1);
  } finally {
    try { await browser.close(); } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
