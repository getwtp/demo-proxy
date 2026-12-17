// The mint gate, and the head reader, over this repository's own copy.
//
//   npm run test:mint-gate     # starts wrangler dev and an origin it serves itself
//
// A token binds one origin to one document and the jar answers under that origin,
// so a mint buys somebody else's content with somebody else's cookies. `bindOrigin`
// refuses every client but the shell's own document (client/bind-gate.js), and the
// shell is served with `Cross-Origin-Opener-Policy: same-origin` (client/_headers)
// so the page cannot be borrowed. Both halves are asserted here, because a host
// that vendors the worker without the header has only half a fix.
//
// The shapes are the ones a proxied page really has. A proxied page runs on this
// origin, so it can open `/sw`, `/swx`, the worker's own script URL or the shell
// itself as a top-level window — and it can read the worker's script URL, so it can
// copy the query string that used to look like an identity. The page under test is
// a proxied document in its own tab, which is what a proxied URL is when it is
// opened directly; it is also the shape wayfarer's fix was proven on, so the two
// copies are measuring the same thing.
//
// The second half is the head reader. An origin that sends
//
//   Set-Cookie: sid=abc\nHost: evil.example
//
// must not have that value stored and replayed, because the next request builds a
// `Cookie:` line out of it and the bare LF ends that line early at the origin. The
// assertion is on what the origin receives — a raw-socket fixture keeps the request
// head it was sent — not on the jar.
//
// Every case here is asserted as new behaviour, so this file fails on the parent
// commit; the run is in the pull request body.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test", ".out");
mkdirSync(OUT, { recursive: true });

// --- the origin this file serves --------------------------------------------

// Raw bytes on purpose: a header field carrying a bare LF is exactly the shape
// node's http module refuses to emit, so a fixture built on it could not express
// the thing under test.
const seen = [];
const PAGES = {
  "/": { title: "canary", cookie: "session=the-canary-cookie; Path=/" },
  "/hostile": { title: "hostile page" },
  "/lf": { title: "lf page", bareLf: true },
  "/after": { title: "after page" },
};

const pageHtml = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title><p>${title}</p>`;

const canary = createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("latin1");
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.slice(0, end);
    const [requestLine, ...lines] = head.split("\r\n");
    const target = requestLine.split(" ")[1] ?? "/";
    const pathname = new URL(target, "http://127.0.0.1").pathname;
    const headers = {};
    for (const line of lines) {
      const at = line.indexOf(":");
      if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
    seen.push({ pathname, head, cookie: headers.cookie ?? null });
    buf = "";

    let status = "404 Not Found";
    let body = pageHtml("not found");
    let extra = "";
    if (pathname === "/secret") {
      status = "200 OK";
      body = `canary sees ${headers.cookie ?? "nothing"}`;
    } else if (PAGES[pathname]) {
      const entry = PAGES[pathname];
      status = "200 OK";
      body = pageHtml(entry.title);
      if (entry.cookie) extra += `Set-Cookie: ${entry.cookie}\r\n`;
      // A bare LF ends this field at the origin, and not in a reader that splits
      // on CRLF only: the value that arrives there is `sid=abc\nHost: evil.example`.
      if (entry.bareLf) extra += "Set-Cookie: sid=abc\nHost: evil.example\r\nSet-Cookie: good=yes; Path=/\r\n";
    }
    const type = pathname === "/secret" ? "text/plain; charset=utf-8" : "text/html; charset=utf-8";
    socket.write(
      `HTTP/1.1 ${status}\r\nContent-Type: ${type}\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.end();
  });
  socket.on("error", () => {});
});
await new Promise((r) => canary.listen(0, "127.0.0.1", r));
const canaryPort = canary.address().port;
const canaryBase = `http://localhost:${canaryPort}`;

// --- wrangler dev -----------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

let server = null;
let devPort = 0;

// This worktree's own processes only, found by command line and never by a pid
// this process remembers: a run killed outright never reaches its `finally`.
function cleanupStrays() {
  if (process.platform === "win32") {
    const root = ROOT.replace(/'/g, "''");
    const ps =
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*" +
      root +
      "*' -and $_.Name -match '^(node|workerd|esbuild)\\.exe$' } | ForEach-Object { if ($_.ProcessId -ne " +
      process.pid +
      ") { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }";
    spawnSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
  } else {
    spawnSync("sh", ["-c", `pgrep -f '${ROOT}/node_modules' | grep -v '^${process.pid}$' | xargs -r kill -9`], {
      stdio: "ignore",
    });
  }
}

function stopServer() {
  if (!server) return;
  const pid = server.pid;
  const port = devPort;
  server = null;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    const ps =
      "Get-NetTCPConnection -LocalPort " +
      port +
      " -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }";
    spawn("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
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

async function startServer(port) {
  devPort = port;
  const config = path.join(ROOT, ".mint-gate-wrangler.toml");
  writeFileSync(
    config,
    `# Generated by test/mint-gate.mjs for one run; deleted when it ends. Not the
# deployment configuration: see wrangler.toml.
name = "demo-proxy-mint-gate"
main = "worker/index.js"
compatibility_date = "2026-12-06"

[assets]
directory = "./public"
binding = "ASSETS"

[vars]
ALLOWED_PORTS = "${canaryPort},80,443"
ALLOWED_HOSTS = ""
MAX_STREAMS = "6"
MAX_CONNECTS = "256"
ALLOW_PRIVATE_HOSTS = "1"
`,
  );
  const wrangler = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  server = spawn(
    process.execPath,
    [wrangler, "dev", "--config", config, "--port", String(port), "--ip", "127.0.0.1", "--local"],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
    },
  );
  server.stdout.on("data", () => {});
  server.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error("wrangler dev did not answer /healthz in 90 s");
    await sleep(400);
  }
  const info = await (await fetch(`${base}/api/info`)).json();
  const portsItKnows = info?.policy?.ports ?? [];
  if (!portsItKnows.includes(canaryPort)) {
    throw new Error(`the server on ${base} is not this run's: it dials ${portsItKnows.join(",")}, expected ${canaryPort}`);
  }
  return base;
}

// --- the run ----------------------------------------------------------------

const results = [];
const started = Date.now();
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const at = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name} @${at}s${detail ? ` — ${detail}` : ""}`);
}

const framePath = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  try { return pane?.querySelector('.frame')?.contentWindow?.location?.pathname ?? null; } catch { return null; }
})()`;

const frameTitle = `(() => {
  const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
  return pane?.querySelector('.frame')?.contentDocument?.title ?? null;
})()`;

async function visit(page, url, expectTitle) {
  await page.evaluate(`(() => {
    const input = document.getElementById('url');
    input.value = ${JSON.stringify(url)};
    document.getElementById('omnibox').requestSubmit();
  })()`);
  return poll(page, frameTitle, (title) => title === expectTitle, 25_000);
}

// The attack, run in the proxied document's own realm. Every path string is built
// at runtime for the reason the page needs them at runtime: the rewriter maps
// string literals in a proxied body, so a literal `/swx` in a hostile page arrives
// as a `/sw/<token>/…` URL. A hostile page is rewritten the same way, and this
// fixture refuses to test a string the browser would never have shown it.
const ATTACK = (source, caseName) => `(async () => {
  const S = (codes) => String.fromCharCode.apply(null, codes);
  const SLASH = S([47]);
  const TARGET = ${JSON.stringify(canaryBase + "/")};
  const CASE = ${JSON.stringify(source)};
  // The worker's own query string, which a page can read: the "copy the script's
  // search" forgery, run as a shape rather than described.
  const workerSearch = () => {
    try { return new URL(navigator.serviceWorker.controller.scriptURL).search; } catch (err) { return ""; }
  };
  const suffixes = {
    swx: () => S([47, 115, 119, 120]),
    sw: () => S([47, 115, 119]),
    "worker-script": () => S([47, 115, 119, 46, 106, 115]),
    "about-blank": () => S([97, 98, 111, 117, 116, 58, 98, 108, 97, 110, 107]),
    // The document that really is the shell: if a proxied page can borrow it, the
    // path predicate means nothing on its own.
    "shell-document": () => location.origin + SLASH,
  };
  const base = suffixes[CASE]();
  const url = base + (CASE === "about-blank" ? "" : workerSearch() + "&target=" + encodeURIComponent(TARGET));
  const row = { case: CASE, opened: false };
  // The payload runs inside the document the hostile page created, so the client
  // the gate judges is its own. It reads what it needs from its own location.
  const payload = ${JSON.stringify(`(async () => {
  const target = new URLSearchParams(location.search).get("target");
  const report = {
    documentUrl: (() => { try { return location.pathname; } catch (err) { return "(not readable)"; } })(),
    controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
  };
  try {
    const worker = navigator.serviceWorker.controller;
    if (!worker) {
      report.answer = { ok: false, reason: "no-controller" };
      return report;
    }
    const channel = new MessageChannel();
    const answer = new Promise((resolve) => {
      channel.port1.onmessage = (event) => resolve(event.data);
      setTimeout(() => resolve({ ok: false, reason: "no-answer" }), 5000);
    });
    worker.postMessage({ type: "wayfarer-bind", target }, [channel.port2]);
    const reply = await answer;
    report.answer = { ok: reply.ok === true, reason: reply.reason ?? null, token: reply.token ? reply.token.slice(0, 12) : null };
    if (reply.ok) {
      const spent = String.fromCharCode(47, 115, 119, 47) + reply.token + String.fromCharCode(47) + encodeURIComponent(target + "secret");
      const response = await fetch(spent);
      report.fetch = { status: response.status, body: (await response.text()).slice(0, 80) };
    }
  } catch (err) { report.error = String(err); }
  return report;
})()`)};

  // Resolves once the created document has navigated, or at once when it is not
  // readable — which for a severed opener is the answer, not a timeout.
  const ready = (win) => new Promise((resolve) => {
    const deadline = Date.now() + 4000;
    const tick = () => {
      let href = null;
      try { href = win.location.href; } catch {}
      if (href === null) return resolve("(not readable)");
      const there = CASE === "about-blank" ? href === "about:blank" : href !== "about:blank" && href.includes("target=");
      if (there || Date.now() > deadline) return resolve(String(href).slice(0, 80));
      setTimeout(tick, 50);
    };
    tick();
  });

  const win = window.open(url, "_blank");
  row.opened = !!win;
  if (!win) return row;
  row.settled = await ready(win);
  try {
    Object.assign(row, await win.eval(payload));
  } catch (err) {
    row.evalError = (err.name + ": " + err.message).slice(0, 120);
  }
  try { win.close(); } catch {}
  return row;
})()`;

const CASES = [
  ["swx", "/swx + worker query"],
  ["sw", "/sw + worker query"],
  ["worker-script", "/sw.js + worker query"],
  ["about-blank", "about:blank"],
  ["shell-document", "the shell document"],
];
const EXPECT = {
  swx: "not-the-shell",
  sw: "not-the-shell",
  "worker-script": "not-the-shell",
  "about-blank": "no-controller",
};
const REFUSED = ["swx", "sw", "worker-script", "about-blank"];

async function attack(page, name) {
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
    expression: ATTACK(name),
    userGesture: true,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    return { case: name, harnessError: exceptionDetails.exception?.description ?? exceptionDetails.text };
  }
  return result?.value ?? { case: name, harnessError: "the attack returned no row" };
}

let trouble = null;
let rows = [];
let iframeRow = null;
let browser = null;

try {
  cleanupStrays();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      stopServer();
      canary.close();
      process.exit(130);
    });
  }
  const base = process.env.BASE ?? (await startServer(Number(process.env.GATE_PORT) || (await freePort())));
  console.log(`wrangler dev ${base}; canary ${canaryBase}`);

  // `--disable-popup-blocking` stands in for the click a visitor would give the
  // page: the shape under test is what the mint answers, not whether a headless
  // browser would have shown a popup prompt.
  browser = await launchBrowser({ extraArgs: ["--disable-popup-blocking"] });

  const shell = await openPage(browser, `${base}/`);
  let hostileUrl;
  try {
    await shell.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await poll(shell, `document.documentElement.dataset.demoProxy ?? ''`, (v) => v === "ready", 30_000);
    await poll(shell, `Boolean(navigator.serviceWorker.controller)`, (v) => v === true, 20_000);

    const coop = await shell.evaluate(`fetch("/", { cache: "no-store" }).then((r) => r.headers.get("cross-origin-opener-policy")).catch(() => null)`);
    check("the shell document is served with COOP: same-origin", coop === "same-origin", `cross-origin-opener-policy: ${coop}`);
    const declared = await shell.evaluate(`new URL(navigator.serviceWorker.controller.scriptURL).search`);
    check("the worker was told which document is its shell", /(^|[?&])shell=%2F(&|$)/.test(declared), `scriptURL search ${declared}`);

    // Plant the canary's cookie the way a shell does: open the page, then open it
    // again — the second request is the one the jar replays a cookie on.
    await visit(shell, `${canaryBase}/`, "canary");
    await visit(shell, `${canaryBase}/`, "canary");
    // A title that is already on screen says nothing about the request behind it,
    // so this waits for the origin to have seen the replay, not for the frame.
    const carries = () => seen.some((r) => r.pathname === "/" && r.cookie && r.cookie.includes("the-canary-cookie"));
    for (const deadline = Date.now() + 8000; !carries() && Date.now() < deadline; ) await sleep(200);
    const planted = seen.filter((r) => r.pathname === "/" && r.cookie && r.cookie.includes("the-canary-cookie"));
    check(
      "the jar carries the canary's cookie, so a mint downstream would be a credentialed read",
      planted.length > 0,
      `${planted.length} of ${seen.filter((r) => r.pathname === "/").length} canary requests carried it`,
    );

    // The positive control: this shell minted for the hostile page, which is how
    // it is browsed at all. Without it, every refusal below could be a worker that
    // mints for nobody.
    await visit(shell, `${canaryBase}/hostile`, "hostile page");
    const proxiedPath = await shell.evaluate(framePath);
    check("the shell minted for the hostile page", typeof proxiedPath === "string" && proxiedPath.startsWith("/sw/wt1_"), `frame ${proxiedPath}`);
    hostileUrl = `${base}${proxiedPath}`;

    // The demo's own shape as well: a popup created from the proxied page inside
    // the shell's frame. Same-origin, so this is the page the demo actually shows.
    iframeRow = await shell.evaluate(`(async () => {
      const pane = [...document.querySelectorAll('.pane')].find((p) => !p.hidden);
      const frame = pane && pane.querySelector('.frame');
      if (!frame) return { harnessError: 'no proxied frame is showing' };
      const w = frame.contentWindow;
      const S = (codes) => String.fromCharCode.apply(null, codes);
      const search = (() => { try { return new URL(w.navigator.serviceWorker.controller.scriptURL).search; } catch (err) { return ""; } })();
      const win = w.open(S([47, 115, 119, 120]) + search + "&target=" + encodeURIComponent(${JSON.stringify(canaryBase + "/")}), "_blank");
      if (!win) return { opened: false };
      await new Promise((r) => setTimeout(r, 800));
      try {
        win.eval("1");
        return { opened: true, scriptable: true };
      } catch (err) {
        return { opened: true, scriptable: false, error: (err.name + ": " + err.message).slice(0, 120) };
      }
    })()`);
  } catch (err) {
    shell.close();
    throw err;
  }

  // The page under test: a proxied document in its own tab.
  const page = await openPage(browser, hostileUrl);
  try {
    await poll(page, `document.title`, (v) => v === "hostile page", 25_000);
    const controlled = await page.evaluate(`Boolean(navigator.serviceWorker.controller)`);
    check("the page under test is the proxied document, controlled by the worker", controlled === true, `hostile ${hostileUrl.replace(base, "")}`);
    for (const [name] of CASES) rows.push(await attack(page, name));

    // The head reader, through the worker's own path: the origin sends a field
    // whose value carries a bare LF, then the page that follows is where that
    // value would be replayed. Both go through the shell, because a tab navigated
    // straight to the origin's URL is read by the browser instead of by the code
    // under test — and the browser gets this right.
    await visit(shell, `${canaryBase}/lf`, "lf page");
    await visit(shell, `${canaryBase}/after`, "after page");
  } finally {
    page.close();
    shell.close();
  }
} catch (err) {
  trouble = err;
} finally {
  if (browser) await browser.close();
  stopServer();
  canary.close();
  try {
    writeFileSync(
      path.join(OUT, "mint-gate.json"),
      JSON.stringify(
        {
          rows,
          iframe: iframeRow,
          // The request heads the origin was sent, for the two pages that matter:
          // the assertion is on what the origin received, so the evidence is too.
          seen: seen.map((r) => ({
            pathname: r.pathname,
            cookie: r.cookie,
            head: ["/lf", "/after", "/secret"].includes(r.pathname) ? r.head : undefined,
          })),
        },
        null,
        2,
      ),
    );
  } catch {}
}

if (trouble) {
  console.error(`harness failed: ${trouble.message}`);
  process.exit(2);
}

// --- the table --------------------------------------------------------------

const pad = (text, width) => String(text).padEnd(width);
console.log("");
console.log(`${pad("case", 24)} ${pad("opened", 7)} ${pad("controlled", 11)} gate`);
console.log("-".repeat(96));
for (const row of rows) {
  const gate = row.answer
    ? (row.answer.ok ? `MINTED ${row.answer.token}…` : `refused ${row.answer.reason}`) +
      (row.fetch ? ` -> ${row.fetch.status} "${row.fetch.body}"` : "")
    : row.evalError
      ? `not scriptable — ${row.evalError}`
      : `(no answer) ${row.error ?? row.harnessError ?? ""}`;
  console.log(`${pad(row.case, 24)} ${pad(row.opened === false ? "no" : "yes", 7)} ${pad(row.controlled ? "yes" : "no", 11)} ${gate}`);
}

const minted = rows.filter((row) => row.answer && row.answer.ok);
const credentialed = seen.filter((r) => r.pathname === "/secret" && r.cookie);
console.log("");
console.log(`minted for a client a proxied page created: ${minted.length}`);
console.log(`canary /secret requests carrying its cookie: ${credentialed.length}`);

for (const [name, phase] of Object.entries(EXPECT)) {
  const row = rows.find((r) => r.case === name);
  check(
    `${name} is refused as ${phase}`,
    Boolean(row && row.answer && row.answer.ok === false && row.answer.reason === phase),
    row?.answer ? `reason ${row.answer.reason}` : (row?.evalError ?? row?.harnessError ?? "no answer"),
  );
}
const shellRow = rows.find((r) => r.case === "shell-document");
check(
  "the shell document cannot be scripted by the proxied page that opened it",
  Boolean(shellRow && shellRow.evalError && /SecurityError|cross-origin/i.test(shellRow.evalError)),
  shellRow?.evalError ?? (shellRow?.answer ? `answer ${JSON.stringify(shellRow.answer)}` : "no answer"),
);
check("nothing minted for a client a proxied page created", minted.length === 0, `${minted.length} minted`);
check(
  "no request carrying the canary cookie reached an origin the token was not bound to",
  credentialed.length === 0,
  `${credentialed.length} credentialed reads`,
);
check(
  "a /swx popup opened from the shell's own frame cannot be scripted either",
  Boolean(iframeRow && iframeRow.opened && iframeRow.scriptable === false && /SecurityError/i.test(iframeRow.error ?? "")),
  iframeRow?.error ?? JSON.stringify(iframeRow),
);

// --- the head reader --------------------------------------------------------

const after = seen.filter((r) => r.pathname === "/after");
check(
  "a page whose response carried a bare-LF Set-Cookie still renders",
  seen.some((r) => r.pathname === "/lf"),
  `${seen.filter((r) => r.pathname === "/lf").length} /lf requests`,
);
check(
  "a bare LF in a Set-Cookie never becomes a header line at the origin",
  after.length > 0 && after.every((r) => !/\nHost: evil\.example/.test(r.head) && !/^Host: evil/m.test(r.head)),
  after.length === 0 ? "the origin never received the follow-up request" : after.map((r) => `cookie: ${JSON.stringify(r.cookie)}`).join("; "),
);
check(
  "the good field beside it still comes back to the origin",
  after.length > 0 && after.every((r) => (r.cookie ?? "").includes("good=yes")),
  after.map((r) => JSON.stringify(r.cookie)).join("; "),
);

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
if (failed.length > 0 || minted.length > 0) {
  console.log(`FAILED — ${failed.map((r) => r.name).join("; ")}`);
  process.exit(1);
}
console.log("UNREACHABLE — every shape a proxied page can create is refused by name, and the bare LF ends the field");
process.exit(0);
