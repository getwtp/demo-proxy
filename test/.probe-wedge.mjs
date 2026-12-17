// Scratch probe (not committed): what the shell's bind handshake answers at the
// wedge, and whether a fresh page or a reopened session recovers.
import { launchBrowser, openPage, poll, sleep } from "../test/cdp.mjs";
import { readFileSync } from "node:fs";

const BASE = process.env.BASE ?? "https://demo.vaultless.dev";
const { origins } = JSON.parse(readFileSync(new URL("../client/known-origins.json", import.meta.url), "utf8"));

const probe = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  const frame = pane?.querySelector('iframe');
  const doc = frame?.contentDocument;
  return {
    framePath: (() => { try { return frame?.contentWindow.location.pathname ?? ''; } catch { return 'x'; } })(),
    title: doc?.title ?? '',
    error: doc?.documentElement?.dataset?.wayfarerError ?? null,
    text: (doc?.body?.innerText ?? '').replace(/\\s+/g, ' ').trim(),
    status: document.querySelector('.status, #url-status, [role="status"]')?.textContent ?? document.getElementById('toast')?.textContent ?? '',
    relayStatus: document.getElementById('relay-status')?.textContent ?? '',
    diagStatus: document.getElementById('diag-status')?.textContent ?? '',
    diagBytes: document.getElementById('diag-bytes')?.textContent ?? '',
  };
})()`;

// The page's own handshake, run by hand: does the worker still answer?
const manualBind = (url) => `(async () => {
  const worker = navigator.serviceWorker.controller;
  if (!worker) return { reason: "no-controller" };
  const channel = new MessageChannel();
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ reason: "no-answer" }), 6000);
    channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data ?? { reason: "empty" }); };
    worker.postMessage({ type: "bind", target: ${JSON.stringify(url)} }, [channel.port2]);
  });
  return { ...answer, state: worker.state, script: worker.scriptURL };
})()`;

const visit = (page, url) =>
  page.evaluate(`(() => {
    const input = document.getElementById('url');
    input.value = ${JSON.stringify(url)};
    document.getElementById('omnibox').requestSubmit();
  })()`);

const browser = await launchBrowser();
let page = await openPage(browser, `${BASE}/`);
try {
  await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 45_000);
  await poll(page, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 30_000);

  let stoppedAt = null;
  for (const origin of origins) {
    await visit(page, origin.url);
    const seen = await poll(
      page,
      probe,
      (v) => v.framePath.includes(encodeURIComponent(origin.url)) && (v.error !== null || v.title !== "" || v.text.length > 40),
      25_000,
    ).catch(() => null);
    if (!seen) {
      stoppedAt = origin.url;
      break;
    }
    console.log(`ok ${origin.url} · ${seen.title.slice(0, 40)}`);
    await sleep(2_000);
  }

  if (stoppedAt) {
    const state = await page.evaluate(probe);
    console.log(`stalled at ${stoppedAt}`);
    console.log(`  framePath ${state.framePath.slice(0, 70)}`);
    console.log(`  relay-status: ${state.relayStatus}`);
    console.log(`  diag: ${state.diagStatus} · ${state.diagBytes}`);
    const bind = await page.evaluate(manualBind(stoppedAt));
    console.log(`  manual bind: ${JSON.stringify(bind).slice(0, 300)}`);

    // A fresh page on the same origin and service worker.
    await page.send("Page.enable");
    await page.send("Page.reload", { ignoreCache: true });
    await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 30_000).catch(() => null);
    await visit(page, stoppedAt);
    const afterReload = await poll(
      page,
      probe,
      (v) => v.framePath.includes(encodeURIComponent(stoppedAt)) && (v.error !== null || v.title !== "" || v.text.length > 40),
      25_000,
    ).catch(() => null);
    console.log(`after a fresh page load: ${afterReload ? `recovered · ${afterReload.title}` : "still stalled"}`);
    if (!afterReload) {
      const again = await page.evaluate(manualBind(stoppedAt));
      console.log(`  manual bind after reload: ${JSON.stringify(again).slice(0, 300)}`);
    }
  }
} finally {
  await page.close();
  await browser.close();
}
