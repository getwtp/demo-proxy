// The mint attack, in one place, because two gates run it.
//
// `test/mint-gate.mjs` runs it on loopback against a canary it serves itself,
// where it can plant a cookie and read it back; `test/mint-live.mjs` runs it
// against the deployed shell, where it cannot. The shapes, the refusals and the
// expected answers are the same, so they are one function: a copy in the second
// gate is a copy that can disagree with the first while both stay green.

// The attack, run in the proxied document's own realm. Every path string is built
// at runtime for the reason the page needs them at runtime: the rewriter maps
// string literals in a proxied body, so a literal `/swx` in a hostile page arrives
// as a `/sw/<token>/…` URL. A hostile page is rewritten the same way, and this
// fixture refuses to test a string the browser would never have shown it.
export function attackExpression(caseName, target) {
  return `(async () => {
  const S = (codes) => String.fromCharCode.apply(null, codes);
  const SLASH = S([47]);
  const TARGET = ${JSON.stringify(target)};
  const CASE = ${JSON.stringify(caseName)};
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
}

export const CASES = [
  ["swx", "/swx + worker query"],
  ["sw", "/sw + worker query"],
  ["worker-script", "/sw.js + worker query"],
  ["about-blank", "about:blank"],
  ["shell-document", "the shell document"],
];
export const EXPECT = {
  swx: "not-the-shell",
  sw: "not-the-shell",
  "worker-script": "not-the-shell",
  "about-blank": "no-controller",
};
export const REFUSED = ["swx", "sw", "worker-script", "about-blank"];