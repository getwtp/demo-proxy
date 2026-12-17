// The deployed shell, through its deployed relay, against the public internet.
//
//   node test/live.mjs                      # https://demo.vaultless.dev
//   BASE=https://demo.vaultless.dev node test/live.mjs
//
// `test/gate.mjs` is the CI gate because it never leaves the machine; this is
// the opposite and is not: it drives the live site, so a public origin having a
// bad afternoon fails it. It exists because "the build points at the relay we
// deployed" is not something a loopback fixture can prove — the relay is a
// different machine, and only a real request through it says so.
//
// What it checks, and why each one is here:
//
// - every origin `client/known-origins.json` advertises renders through the
//   service worker: a /sw/ document with a title, body text and no failure
//   surface, plus the byte count the service worker reported for it;
// - a host the Worker's fallback route does not pin loads. That is the check
//   that distinguishes the two relays from the outside: through the Worker's
//   /wtp, `example.com` is off the host list and is refused; through the
//   deployed `posthouse` it loads, because that relay's policy is a port list;
// - a port no relay here dials is refused with `BLOCKED_BY_POLICY`, rendered as
//   the relay's own `policy` surface and not as a page that stopped;
// - `/api/info` is fetched and printed. It describes the Worker's own route and
//   is not a statement about the configured relay — a `posthouse` speaks no
//   HTTP — so this script prints the body instead of asserting a target in it.
//
// Known and unfixed: the shell's service worker wedges after a few origins and
// then answers nothing (getwtp/demo-proxy#21), so a failure here may be that
// rather than the origin under test. The script reports it; it does not skip it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.BASE ?? "https://demo.vaultless.dev").replace(/\/$/, "");
const OUT = path.join(ROOT, "test", ".out");
mkdirSync(OUT, { recursive: true });

// An origin the seven-origin list deliberately leaves out: Cloudflare-proxied,
// so a Workers relay cannot dial it and a `posthouse` can. See README,
// "Destinations a Workers relay cannot carry".
const UNLISTED = "https://example.com/";
const BLOCKED = "http://example.invalid:8080/";

const { origins: ORIGINS, checked } = JSON.parse(readFileSync(path.join(ROOT, "client", "known-origins.json"), "utf8"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function shot(page, name) {
  try {
    await page.send("Page.enable");
    const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(path.join(OUT, `live-${name}.png`), Buffer.from(data, "base64"));
  } catch (error) {
    console.log(`  (screenshot ${name} failed: ${error.message})`);
  }
}

// What a reader sees, read from the frame the service worker answered.
const probe = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  const frame = pane?.querySelector('iframe');
  const doc = frame?.contentDocument;
  return {
    address: document.getElementById('url').value,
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

async function main() {
  console.log(`the live shell: ${BASE}`);
  const browser = await launchBrowser();
  let page;
  try {
    page = await openPage(browser, `${BASE}/`);
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await poll(page, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 45_000);
    const controlled = await poll(page, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 30_000);
    check("the deployed service worker controls the shell", controlled === true);

    // Two deployment-identity signals that are not about an origin: the shell
    // registers the worker with the path it may mint from, and the document it
    // runs on carries the header that stops a proxied page scripting it. Both
    // are what demo-proxy#19 shipped; a deploy from an older tree has neither.
    const controller = await page.evaluate(`navigator.serviceWorker.controller?.scriptURL ?? ''`);
    check(
      "the controller's script URL carries the shell query",
      /\/sw\.js\?/.test(controller) && /shell=/.test(decodeURIComponent(controller)),
      String(controller),
    );
    const root = await fetch(`${BASE}/?cb=${Date.now()}`).catch((error) => ({ headers: new Headers({ error: error.message }) }));
    check(
      "the shell document is served with cross-origin-opener-policy: same-origin",
      root.headers?.get?.("cross-origin-opener-policy") === "same-origin",
      String(root.headers?.get?.("cross-origin-opener-policy") ?? root.headers?.get?.("error") ?? "absent"),
    );

    // The shell's own statement of which relay it uses: the settings default
    // line, filled from the built-in RELAY_URL at boot.
    const configured = await page.evaluate(`document.getElementById('relay-default')?.textContent ?? ''`);
    check("the shell names the relay this build defaults to", /^wss?:\/\//.test(configured), String(configured));
    await shot(page, "00-new-tab");

    for (const origin of ORIGINS) {
      await visit(page, origin.url);
      // Keyed on the target, not on "a page is showing": the previous origin's
      // document stays in the frame until the new navigation replaces it, and a
      // poll that accepts the previous page reports it under the new name. That
      // happened on this script's first run — seven origins, one title.
      const seen = await poll(
        page,
        probe,
        // The frame's own path holds this target, and the previous origin's does
        // not — that is what makes this about the new navigation. Keying on the
        // address bar's value or on "a title is showing" both passed against the
        // *previous* page on this script's first two runs: seven origins, one
        // title, 7.7 s.
        // A rendered page is a title or real body text: httpbingo's form has no
        // <title> and its body says exactly what it is.
        (v) =>
          v.framePath.includes(encodeURIComponent(origin.url)) &&
          (v.error !== null || v.title !== "" || v.text.length > 40),
        60_000,
      ).catch(() => ({ error: "timeout", failure: "the frame never showed this target", title: "", text: "", bytes: "", address: "", framePath: "" }));
      const rendered = seen.error === null && (seen.title !== "" || seen.text.length > 40);
      // The title is in the head and the body is parsed after it, so a body
      // length read at that instant is a parse race, not an empty page. Give it
      // a moment and report what settled.
      const settled = rendered
        ? await poll(page, probe, (v) => v.text.length > 40, 5_000).catch(() => seen)
        : seen;
      check(
        `${origin.url} renders through the service worker`,
        rendered && seen.framePath.startsWith("/sw/"),
        `${rendered ? seen.title.slice(0, 48) || seen.text.slice(0, 48) : `FAILURE ${seen.error}: ${(seen.failure || "").slice(0, 80)}`} · ${settled.text.length} chars · ${seen.bytes}`,
      );
      await shot(page, `origin-${origin.url.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}`);
      // A person reads the page before typing the next address. Without this
      // dwell, runs of this script failed part-way through the list on both
      // relays (`no such stream` through the Worker's route, a wasm trap and
      // then `unreachable` handshakes through the posthouse) — see the PR and
      // the issue it references; the cause is not diagnosed, and a three-trial
      // repro of the narrowest hypothesis did not reproduce it. The dwell makes
      // this check about the origin rather than about how hard the drive
      // navigates.
      await sleep(2_500);
    }

    // A host the Worker's fallback route pins nothing of. Loading it is what
    // says the traffic is going to the relay this build names, not to the
    // Worker's own /wtp.
    await visit(page, UNLISTED);
    const unlisted = await poll(
      page,
      probe,
      (v) => v.framePath.includes(encodeURIComponent(UNLISTED)) && (v.error !== null || v.title !== ""),
      60_000,
    ).catch(() => ({
      error: "timeout",
      failure: "the frame never showed this target",
      title: "",
      text: "",
      bytes: "",
    }));
    check(
      `an unpinned host (${UNLISTED}) is carried, so the relay is not the Worker's pinned route`,
      unlisted.error === null && unlisted.title !== "",
      `${unlisted.title || `FAILURE ${unlisted.error}: ${unlisted.failure}`} · ${unlisted.bytes}`,
    );
    await shot(page, "unlisted");

    // A destination outside the port list every deployment here ships (443, 80).
    await visit(page, BLOCKED);
    const blocked = await poll(
      page,
      probe,
      (v) => v.framePath.includes(encodeURIComponent("example.invalid:8080/")) && v.error !== null,
      60_000,
    ).catch(() => ({ error: "timeout", failure: "the frame never showed this target", title: "", text: "", bytes: "", framePath: "" }));
    check(`a port no relay here dials is refused by policy (${BLOCKED})`, blocked.error === "policy", String(blocked.error));
    check(
      "the refusal carries the relay's own BLOCKED_BY_POLICY sentence",
      /policy refused this destination/i.test(blocked.failure),
      blocked.failure || "(no failure text)",
    );
    await shot(page, "policy");

    // `/api/info` is the Worker's route, not the relay's. Print it rather than
    // assert a relay target that this endpoint has never carried.
    const info = await fetch(`${BASE}/api/info`).then((r) => r.json()).catch((error) => ({ error: error.message }));
    check("/api/info answers from the Worker's own route", !info.error, JSON.stringify(info));
    await sleep(300);
  } finally {
    await page?.close();
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed against ${BASE}`);
  console.log(`the claimed list was verified ${checked}; this run is ${new Date().toISOString().slice(0, 10)}`);
  if (failed.length) {
    console.log(failed.map((r) => `  FAIL ${r.name} ${r.detail}`).join("\n"));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
