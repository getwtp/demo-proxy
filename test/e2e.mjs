// The end-to-end gate: a real browser, the real shell, a real relay, a real
// origin.
//
//   node test/e2e.mjs                 # starts `wrangler dev` on 8790 itself
//   BASE=http://127.0.0.1:8787 node test/e2e.mjs   # against a server you started
//
// Every check is a thing a stranger would notice: the address bar fills in, the
// tab takes the page's title, back returns to the previous page, a reload
// restores the session, a failure says why instead of showing a white tab.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The page the shell checks drive is the first origin the shell advertises, not a
// name written here: a sweep that names a host the deployment no longer carries
// fails on the list rather than on the proxy. The queue check reuses it with a
// query string, because a static page answers that the same way.
const { origins: ADVERTISED } = JSON.parse(readFileSync(path.join(ROOT, "client", "known-origins.json"), "utf8"));
const PRIMARY = ADVERTISED[0].url;
const PRIMARY_TITLE = /Berkshire/i;
const OUT = path.join(ROOT, "test", ".out");
mkdirSync(OUT, { recursive: true });

let server = null;
let base = process.env.BASE ?? "";

// On Windows `shell: true` makes npx a child of cmd.exe, so killing the handler
// leaves wrangler running and the test never exits. Kill the tree.
function stopServer() {
  if (!server) return;
  const pid = server.pid;
  server = null;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
}

async function startServer() {
  const port = 8790;
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["wrangler", "dev", "--port", String(port), "--ip", "127.0.0.1", "--local"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" },
  );
  server.stdout.on("data", () => {});
  server.stderr.on("data", (d) => process.stderr.write(d));
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("wrangler dev did not answer /healthz in 60 s");
    await sleep(400);
  }
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function shot(page, name) {
  try {
    await page.send("Page.enable");
    const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  } catch (error) {
    console.log(`  (screenshot ${name} failed: ${error.message})`);
  }
}

const frameProbe = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  const frame = pane?.querySelector('iframe');
  const doc = frame?.contentDocument;
  return {
    url: location.pathname,
    tabs: document.querySelectorAll('.tab').length,
    address: document.getElementById('url').value,
    tabTitle: [...document.querySelectorAll('.tab')].find((t) => t.getAttribute('aria-selected') === 'true')?.querySelector('.tab-title')?.textContent ?? '',
    framePath: (() => { try { return frame?.contentWindow.location.pathname ?? ''; } catch { return 'x'; } })(),
    title: doc?.title ?? '',
    error: doc?.documentElement?.dataset?.wayfarerError ?? null,
    bodyText: doc?.body?.innerText?.slice(0, 200) ?? '',
    diagnostics: document.getElementById('diag-bytes')?.textContent ?? '',
    relay: document.getElementById('relay-status')?.textContent ?? '',
  };
})()`;

async function main() {
  if (!base) await startServer();
  const browser = await launchBrowser();
  let page;
  try {
    page = await openPage(browser, `${base}/`);
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 30_000);
    const shell = await page.evaluate(`({
      cards: document.querySelectorAll('.origin-card').length,
      tabs: document.querySelectorAll('.tab').length,
      address: document.getElementById('url').value,
    })`);
    check("the shell boots on a new tab with the curated origins", shell.cards >= 7 && shell.tabs === 1, JSON.stringify(shell));
    await shot(page, "01-new-tab");

    // The worker must be in control before any page can be answered.
    const controlled = await poll(
      page,
      `Boolean(navigator.serviceWorker.controller)`,
      (v) => v === true,
      20_000,
    );
    check("the service worker controls the shell", controlled === true);

    // A real page, typed into the address bar.
    await page.evaluate(`(() => {
      const input = document.getElementById('url');
      input.value = ${JSON.stringify(PRIMARY)};
      document.getElementById('omnibox').requestSubmit();
    })()`);

    const first = await poll(
      page,
      frameProbe,
      (v) => PRIMARY_TITLE.test(v.title) && PRIMARY_TITLE.test(v.tabTitle),
      45_000,
    );
    check(`${PRIMARY} parses and renders through the relay`, PRIMARY_TITLE.test(first.title), first.title);
    check("the tab takes the page's title", PRIMARY_TITLE.test(first.tabTitle), first.tabTitle);
    check("the address bar shows the target, not /sw/", first.address === PRIMARY, first.address);
    check(
      "the frame is a /sw/ request the service worker answered",
      first.framePath.startsWith("/sw/wt1_") && decodeURIComponent(first.framePath).includes(PRIMARY),
      first.framePath,
    );
    await sleep(1500);
    await shot(page, "02-example");

    // A root-absolute, table-layout page: the rewriter has to do work here.
    await page.evaluate(`(() => {
      const input = document.getElementById('url');
      input.value = 'https://www.berkshirehathaway.com/';
      document.getElementById('omnibox').requestSubmit();
    })()`);
    const second = await poll(page, frameProbe, (v) => /Berkshire/i.test(v.title), 45_000).catch((e) => ({ title: e.message }));
    check("a root-absolute page loads", /Berkshire/i.test(second.title ?? ""), second.title);

    await page.evaluate(`document.getElementById('back').click()`);
    const back = await poll(page, frameProbe, (v) => PRIMARY_TITLE.test(v.title), 30_000);
    check("back returns to the previous page", PRIMARY_TITLE.test(back.title), back.title);

    await page.evaluate(`document.getElementById('forward').click()`);
    const forward = await poll(page, frameProbe, (v) => /Berkshire/i.test(v.title), 30_000);
    check("forward returns again", /Berkshire/i.test(forward.title ?? ""), forward.title);

    // A second tab, then a reload of the whole shell.
    await page.evaluate(`document.getElementById('new-tab').click()`);
    const twoTabs = await poll(page, frameProbe, (v) => v.tabs === 2, 10_000);
    check("a second tab opens", twoTabs.tabs === 2);

    await page.evaluate(`document.getElementById('url').value = 'https://www.wikipedia.org/'; document.getElementById('omnibox').requestSubmit()`);
    const wiki = await poll(page, frameProbe, (v) => /Wikipedia/i.test(v.title), 45_000).catch((e) => ({ title: e.message }));
    check("a second real origin loads in the new tab", /Wikipedia/i.test(wiki.title ?? ""), wiki.title);
    await sleep(2000);
    await shot(page, "03-wikipedia");

    // The session is written on a short debounce; give it a beat so the reload
    // is testing the restore path rather than a cancelled write.
    await sleep(1200);
    await page.send("Page.enable");
    await page.send("Page.reload", { ignoreCache: false });
    await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 30_000);
    const restored = await poll(
      page,
      frameProbe,
      (v) => v.tabs === 2 && /Wikipedia/i.test(v.title ?? ""),
      45_000,
    ).catch((error) => ({ pollError: error.message }));
    check(
      "a reload restores both tabs",
      restored?.tabs === 2,
      `${JSON.stringify({ tabs: restored?.tabs })} ${restored?.pollError ?? ""}`,
    );
    await shot(page, "03b-restored");
    check("the restored tab comes back on its own page", /Wikipedia/i.test(restored?.title ?? ""), restored?.title ?? "");

    // Settings: diagnostics filled from the service worker's own accounting.
    await page.evaluate(`document.getElementById('settings-toggle').click()`);
    const settings = await poll(
      page,
      `(() => ({
        open: !document.getElementById('settings').hidden,
        bytes: document.getElementById('diag-bytes').textContent,
        protocol: document.getElementById('diag-protocol').textContent,
        carrier: document.getElementById('diag-carrier').textContent,
        status: document.getElementById('diag-status').textContent,
        relay: document.getElementById('relay-status').textContent,
      }))()`,
      (v) => v.open && /KiB|MiB|B/.test(v.bytes),
      20_000,
    );
    check("diagnostics report bytes for the current page", /KiB|MiB|B/.test(settings.bytes), settings.bytes);
    check("diagnostics name the carrier and protocol", /WebSocket/.test(settings.carrier) && /WTP 1/.test(settings.protocol), `${settings.carrier} · ${settings.protocol}`);
    await shot(page, "04-settings");

    await page.evaluate(`document.querySelector('.segmented button[data-theme="dark"]').click()`);
    const dark = await page.evaluate(`document.documentElement.dataset.theme`);
    check("the theme control applies", dark === "dark", String(dark));
    await shot(page, "05-settings-dark");
    await page.evaluate(`document.getElementById('settings-close').click()`);
    await shot(page, "06-dark-page");
    await page.evaluate(`document.querySelector('.segmented button[data-theme="system"]')?.click()`);

    // More pages than the relay has sockets. Workers allows six simultaneous
    // outbound connections per request, so a stream that does not close on a
    // finished body stalls the seventh page — which is exactly how this bug
    // looked before it was found.
    let more = 0;
    for (let i = 1; i <= 4; i += 1) {
      const paged = `${PRIMARY}?page=${i}`;
      await page.evaluate(`(() => {
        const input = document.getElementById('url');
        input.value = ${JSON.stringify(paged)};
        document.getElementById('omnibox').requestSubmit();
      })()`);
      const visited = await poll(
        page,
        frameProbe,
        (v) => PRIMARY_TITLE.test(v.title) && v.address === `${PRIMARY}?page=${i}`,
        45_000,
      ).catch(() => null);
      if (visited) more += 1;
    }
    check("more pages than there are relay sockets still load", more === 4, `${more}/4`);

    // A failure must be a surface, not a white tab.
    await page.evaluate(`(() => {
      const input = document.getElementById('url');
      input.value = 'https://definitely-not-a-real-origin.invalid/';
      document.getElementById('omnibox').requestSubmit();
    })()`);
    const failed = await poll(page, frameProbe, (v) => Boolean(v.error), 45_000).catch((e) => ({ error: null, bodyText: e.message }));
    check("a dead origin shows a named failure surface", Boolean(failed.error), String(failed.error));
    check("the failure names the reason, not a blank page", /relay|destination|name|resolve|connect/i.test(failed.bodyText ?? ""), (failed.bodyText ?? "").slice(0, 80));
    await sleep(600);
    await shot(page, "07-failure");

    // A port the relay does not dial is refused by the relay's policy, before it
    // resolves the name — the one refusal every deployment of this shell shares,
    // because the Worker's ALLOWED_PORTS and a posthouse's --ports are both
    // 443,80. The name is .invalid on purpose: if the refusal came from DNS
    // instead of the port list, the sentence below would not be there.
    await page.evaluate(`(() => {
      const input = document.getElementById('url');
      input.value = 'http://example.invalid:8080/';
      document.getElementById('omnibox').requestSubmit();
    })()`);
    const blocked = await poll(
      page,
      frameProbe,
      (v) => v.framePath.includes(encodeURIComponent("example.invalid:8080/")) && Boolean(v.error),
      45_000,
    ).catch((error) => ({ error: null, bodyText: error.message }));
    check("a port outside the relay's policy is refused by the relay", blocked.error === "policy", String(blocked.error));
    check(
      "the refusal is the policy's own sentence, naming the port",
      /policy refused this destination/i.test(blocked.bodyText ?? "") && /8080/.test(blocked.bodyText ?? ""),
      (blocked.bodyText ?? "").replace(/\s+/g, " ").slice(0, 120),
    );
    await shot(page, "07b-policy");

    // Phone layout.
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(400);
    await shot(page, "08-phone");

    const errors = page.consoleLines.filter((line) => /\[exception\]|Uncaught/i.test(line));
    check("no uncaught exceptions in the shell", errors.length === 0, errors.slice(0, 2).join(" | "));
  } finally {
    await page?.close();
    await browser.close();
    stopServer();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed; screenshots in ${OUT}`);
  if (failed.length) {
    console.log(failed.map((r) => `  FAIL ${r.name} ${r.detail}`).join("\n"));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  stopServer();
  process.exit(1);
});
