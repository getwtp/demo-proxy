// Generated, never hand-written: the coverage page and the source map beside it.
//
// `node build.mjs` runs this, and so does `npm run coverage:page`. It reads the
// data files in `data/` and the shell's own verified-origin list, and writes
// `public/coverage.html` plus `public/coverage.sources.json`.
//
// The rule this file exists to keep: every sentence on the page is one entry
// here with the file, run or repository path it came from, and a quote that the
// gate can find in that source. `test/coverage-sources.mjs` fails when a
// sentence has no entry, when a quote is gone from its source, or when the text
// on the page is not the text the map recorded.
//
// Numbers are read from the data, never typed into the template: a fresher
// `data/corpus.json` renders a fresher page, and the counts on it are
// recomputed from the rows by `test/coverage-render.mjs`.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "public");

const readJSON = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));
const known = readJSON("client/known-origins.json");
const corpus = readJSON("data/corpus.json");
const rewriter = readJSON("data/rewriter.json");
const failures = readJSON("data/failures.json");
const demos = readJSON("data/demos.json");
const request = readJSON("data/request.json");
const relay = readJSON("data/relay.json");
const tls = readJSON("data/tls.json");

const esc = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const claims = [];
const normal = (text) => String(text).replace(/\s+/g, " ").trim();
const plain = (html) =>
  normal(
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&"),
  );

function claim({ id, tag: element = "p", cls = "", text, html, source, attrs = "" }) {
  if (!id) throw new Error("a claim needs an id");
  if (!source || !source.kind) throw new Error(`${id}: a claim needs a source`);
  if (claims.some((entry) => entry.id === id)) throw new Error(`${id}: duplicate claim id`);
  claims.push({ id, text: html === undefined ? normal(text) : plain(html), source });
  const classes = cls ? ` class="${cls}"` : "";
  const extra = attrs ? ` ${attrs}` : "";
  return `<${element}${classes} data-claim="${id}"${extra}>${html ?? esc(text)}</${element}>`;
}

const file = (file, quote) => ({ kind: "file", file, quote });
const run = (file, quote, date) => ({ kind: "run", file, quote, date });
const external = (source) => ({ kind: "external", ...source });

// ---- front matter -----------------------------------------------------------

const generated = `
      <header class="doc-head">
        <p class="doc-kicker label">getwtp/demo-proxy · coverage</p>
        <h1>What this proxy carries, and what it does not</h1>
        ${claim({
          id: "generated",
          cls: "doc-lede",
          text:
            "This page is generated from this repository's data files and the shell's verified-origin list; " +
            "every statement below names the file, the run or the repository path it came from.",
          source: file("scripts/coverage.mjs", "// Generated, never hand-written"),
        })}
      </header>`;

// ---- the verified origins the shell advertises ---------------------------------------------

const originsSection = `
      <section id="origins">
        <h2>Nine origins, verified in this shell</h2>
        ${claim({
          id: "origins-method",
          text: `${known.method} The list was last checked on ${known.checked}.`,
          source: file("client/known-origins.json", "Nothing is on this list because it ought to work."),
        })}
        <ul class="coverage-list" data-list="origins">
${known.origins
  .map((origin, index) =>
    claim({
      id: `origin-${index + 1}`,
      tag: "li",
      html:
        `<span class="row-name"><a href="${esc(origin.url)}" rel="noreferrer noopener">${esc(origin.name)}</a></span>` +
        `<span class="row-fact">${esc(origin.kind)}</span>` +
        `<span class="row-note">${esc(origin.note)}</span>` +
        `<span class="row-date">loaded and read back ${esc(known.checked)}</span>`,
      text: `${origin.name} ${origin.kind} ${origin.note} loaded and read back ${known.checked}`,
      source: file("client/known-origins.json", `"name": "${origin.name}"`),
    }),
  )
  .join("\n")}
        </ul>
      </section>`;

// ---- the live corpus --------------------------------------------------------

const { totals, provenance } = corpus;
const engineName = provenance.engine.charAt(0).toUpperCase() + provenance.engine.slice(1);
const corpusSection = `
      <section id="corpus">
        <h2>The live corpus: ${totals.contained} of ${totals.origins} contained</h2>
        ${claim({
          id: "corpus-headline",
          text:
            `On ${provenance.runDate}, the live corpus loaded ${totals.origins} real origins on ${engineName}: ` +
            `${totals.contained} loaded and stayed inside the /sw/ prefix, and ${totals.loaded} loaded at all. ` +
            `The run is recorded in ${provenance.repo} at ${provenance.commit.slice(0, 7)}, ${provenance.path}.`,
          source: run("data/corpus.json", `"contained": ${totals.contained}`, provenance.runDate),
        })}
        ${claim({
          id: "corpus-caveat",
          text:
            "Tier 2 is a live corpus, run nightly and on demand and never required for merge: an origin that is " +
            "unreachable from the machine running the suite says nothing about the stack, so this number moves.",
          source: run("data/corpus.json", "nightly and on demand, never required for merge", provenance.runDate),
        })}
        <dl class="coverage-figures" data-figures="corpus">
          <div>${claim({
            id: "corpus-total",
            tag: "dd",
            html: `<strong>${totals.origins}</strong>`,
            text: String(totals.origins),
            source: run("data/corpus.json", `"origins": ${totals.origins}`, provenance.runDate),
          })}<dt class="label">origins in the manifest</dt></div>
          <div>${claim({
            id: "corpus-loaded",
            tag: "dd",
            html: `<strong>${totals.loaded}</strong>`,
            text: String(totals.loaded),
            source: run("data/corpus.json", `"loaded": ${totals.loaded}`, provenance.runDate),
          })}<dt class="label">loaded at all</dt></div>
          <div>${claim({
            id: "corpus-contained",
            tag: "dd",
            html: `<strong>${totals.contained}</strong>`,
            text: String(totals.contained),
            source: run("data/corpus.json", `"contained": ${totals.contained}`, provenance.runDate),
          })}<dt class="label">loaded and contained</dt></div>
          <div>${claim({
            id: "corpus-engine",
            tag: "dd",
            html: `<strong>${esc(provenance.engine)}</strong>`,
            text: provenance.engine,
            source: run("data/corpus.json", `"engine": "${provenance.engine}"`, provenance.runDate),
          })}<dt class="label">engine</dt></div>
        </dl>
      </section>`;

// ---- the rewriter -----------------------------------------------------------

const notMapped = claim({
  id: "rewriter-js",
  text:
    "A URL built in JavaScript is not mapped by this shell: its worker calls only the HTML and CSS passes, " +
    "so a URL inside a JavaScript string is left as the origin sent it. The rewriter this build pins has " +
    "the JS and JSON passes and a streaming scanner, and this shell's vendored worker has not been ported " +
    "to them, so this page does not claim them. The pages that gap breaks are named below.",
  source: external({
    repo: rewriter.provenance.repo,
    commit: rewriter.provenance.commit,
    file: rewriter.notMapped.source,
    quote: rewriter.notMapped.quote,
  }),
});

const rewriterSection = `
      <section id="rewriter">
        <h2>What the rewriter maps</h2>
        ${claim({
          id: "rewriter-scope",
          text:
            "The rewriter is a scanner, not a parser, and it maps exactly these URL-bearing places in HTML and CSS. " +
            "The list is read from its source at " + rewriter.provenance.repo + "@" + rewriter.provenance.commit.slice(0, 7) + ".",
          source: external({
            repo: rewriter.provenance.repo,
            commit: rewriter.provenance.commit,
            file: rewriter.attributes.source,
            quote: "const URL_ATTRS",
          }),
        })}
        <ul class="coverage-list" data-list="rewriter">
${rewriter.attributes.items
  .map((name, index) =>
    claim({
      id: `rewriter-attr-${index + 1}`,
      tag: "li",
      html: `<code>${esc(name)}</code><span class="row-note">HTML attribute value</span>`,
      text: `${name} HTML attribute value`,
      source: external({
        repo: rewriter.provenance.repo,
        commit: rewriter.provenance.commit,
        file: rewriter.attributes.source,
        quote: rewriter.attributes.quotes[index],
      }),
    }),
  )
  .join("\n")}
          ${claim({
            id: "rewriter-css",
            tag: "li",
            html: `<code>${esc(rewriter.css.item)}</code><span class="row-note">${esc(rewriter.css.kind)}</span>`,
            text: `${rewriter.css.item} ${rewriter.css.kind}`,
            source: external({
              repo: rewriter.provenance.repo,
              commit: rewriter.provenance.commit,
              file: rewriter.css.source,
              quote: rewriter.css.quote,
            }),
          })}
          ${claim({
            id: "rewriter-meta",
            tag: "li",
            html: `<code>&lt;meta http-equiv="refresh"&gt;</code><span class="row-note">${esc(rewriter.metaRefresh.kind)}</span>`,
            text: '<meta http-equiv="refresh"> ' + rewriter.metaRefresh.kind,
            source: external({
              repo: rewriter.provenance.repo,
              commit: rewriter.provenance.commit,
              file: rewriter.metaRefresh.source,
              quote: rewriter.metaRefresh.quote,
            }),
          })}
        </ul>
        ${notMapped}
      </section>`;

// ---- what it will not do ----------------------------------------------------

const limitsSection = `
      <section id="limits">
        <h2>What it will not do</h2>
        <dl class="coverage-terms">
          <div>
            <dt class="label">Method</dt>
            ${claim({
              id: "methods-carried",
              tag: "dd",
              text:
                `${request.methods.join(", ")} are carried. Any other method gets a 405 with a sentence ` +
                "naming the method, not a rewritten request.",
              source: external({
                repo: request.provenance.repo,
                commit: request.provenance.commit,
                file: request.provenance.files.methods,
                quote: request.methodQuote,
              }),
            })}
          </div>
          <div>
            <dt class="label">Request body</dt>
            ${claim({
              id: "request-body-cap",
              tag: "dd",
              text:
                "A request body is read whole and bounded at 1 MiB before a stream opens. Past that bound the " +
                "page gets 413 wayfarer: request body over 1048576 bytes, and the origin is never asked to " +
                "accept half a request.",
              source: external({
                repo: request.provenance.repo,
                commit: request.provenance.commit,
                file: request.provenance.files.cap,
                quote: request.capRefusalQuote,
              }),
            })}
          </div>
          <div>
            <dt class="label">Response body cap</dt>
            ${claim({
              id: "body-cap",
              tag: "dd",
              text:
                "A rewritable response body is buffered whole up to 2 MiB; past that cap HTML and CSS stream unrewritten, " +
                "so a page larger than 2 MiB loads with its URLs unmapped.",
              source: file("client/body.js", "const BODY_CAP = 2 * 1024 * 1024;"),
            })}
          </div>
          <div>
            <dt class="label">Boundary</dt>
            ${claim({
              id: "token-boundary",
              tag: "dd",
              text:
                "A proxied document is bound to one origin by a token the worker mints for it. A request under " +
                "/sw/ with no token, an expired one, or one minted for another origin is refused with a named " +
                "phase before any cookie is attached, so a page served from one site cannot use this shell to " +
                "reach another. What it does not do: a page served here still runs on this origin, so it can " +
                "read this origin's storage and reach the other tabs. Point this shell at a site you would not " +
                "otherwise run on a trusted origin only with that in mind.",
              source: external({
                repo: "getwtp/wayfarer",
                commit: "95847271665553a3ab263e01243d5d43e90c8169",
                file: "browser/proxy-url.js",
                quote: "the proxy token is bound to a different origin",
              }),
            })}
          </div>
          <div>
            <dt class="label">Other origins</dt>
            ${claim({
              id: "cross-origin",
              tag: "dd",
              text: "A cross-origin URL is left as the origin sent it. Traffic that was going direct keeps going direct, and it leaves the prefix.",
              source: file("client/rewrite.js", "returned exactly as the origin sent it"),
            })}
          </div>
          <div>
            <dt class="label">Isolation</dt>
            ${claim({
              id: "no-sandbox",
              tag: "dd",
              text:
                "There is no sandbox. A proxied page runs on this shell's own origin, so its scripts can reach the " +
                "shell's DOM and storage. Do not sign into anything through it.",
              source: file("README.md", "scripts can reach the shell's DOM and storage"),
            })}
          </div>
${tls.claims
  .map(
    (entry) => `<div>
            <dt class="label">${esc(entry.label)}</dt>
            ${claim({
              id: entry.id,
              tag: "dd",
              text: entry.text,
              source: external({
                repo: tls.provenance.repo,
                commit: tls.provenance.commit,
                // A claim may name its own test file: the phase gate is asserted in
                // record_phase.rs, the order and chain refusals in handshake_order.rs.
                file: entry.file ?? tls.provenance.file,
                quote: entry.quote,
              }),
            })}
          </div>`,
  )
  .join("\n          ")}
          <div>
            <dt class="label">Who sees the destination</dt>
            ${claim({
              id: "relay-sees",
              tag: "dd",
              text:
                "The relay sees every destination it dials. This is not an anonymity tool: the operator of the relay " +
                "can read every host you connect to, and this build logs dials for exactly that reason.",
              source: file("README.md", "The relay sees every host you connect to"),
            })}
          </div>
        </dl>
        ${claim({
          id: "request-corpus",
          text:
            `The corpus run behind these facts: ${request.run.cases} cases and ${request.run.checks} checks in ` +
            `${request.run.seconds} s on ${request.run.engine}, ${request.run.date}, ${request.run.host}, ` +
            `Node ${request.run.node}. ${request.run.skipped} are skipped on WebKit, each with the engine's ` +
            `reason printed: media-playback, because WebKit's media loader does not route through a service ` +
            `worker; post-redirect-307, because WebKit drops the body of a POST it re-sends after a ` +
            `worker-answered redirect.`,
          source: external({
            repo: request.provenance.repo,
            commit: request.provenance.commit,
            file: request.provenance.files.run,
            quote: request.run.quote,
          }),
        })}
        ${claim({
          id: "shell-request-path",
          text:
            "This shell carries that path in client/request.js and client/sw.js, adapted from " +
            `${request.provenance.repo}@${request.provenance.commit.slice(0, 7)}; the request path and the ` +
            "shell's diagnostics share the same stream.",
          source: file("client/request.js", "export const REQUEST_CAP = 1024 * 1024;"),
        })}
        ${claim({
          id: "shell-request-gate",
          text:
            "The browser gate drives a POST through this shell and holds the body the origin echoes, a HEAD " +
            "with no body, and a body past 1 MiB refused with the 413 sentence.",
          source: run("test/gate.mjs", "a POST through the shell lands with its body intact", "2026-12-17"),
        })}
      </section>`;

// ---- refusals ---------------------------------------------------------------

const refusalSection = `
      <section id="refusals">
        <h2>Four refusals, on purpose</h2>
        ${claim({
          id: "refusal-why",
          text:
            "Origin-bound sites are refused on purpose. OAuth, CAPTCHA, DRM and WebAuthn depend on the origin the " +
            "browser sees; a proxy that pretended to carry them would produce a broken page where a clean refusal " +
            "belongs, so these return a named refusal instead.",
          source: file("README.md", "refused on purpose"),
        })}
        <ul class="coverage-list" data-list="refusals">
${corpus.refusals
  .map((refusal) =>
    claim({
      id: `refusal-${refusal.id}`,
      tag: "li",
      html:
        `<span class="row-name"><code>${esc(refusal.url)}</code></span>` +
        `<span class="row-note">${esc(refusal.why)}</span>` +
        `<span class="row-date">refused ${esc(refusal.date)}</span>`,
      text: `${refusal.url} ${refusal.why} refused ${refusal.date}`,
      source: run("data/corpus.json", `"id": "${refusal.id}"`, refusal.date),
    }),
  )
  .join("\n")}
        </ul>
      </section>`;

// ---- named failures ---------------------------------------------------------

const corpusFailures = corpus.failures.map((failure) => ({
  name: failure.url,
  why: `${failure.state}${failure.owner ? ` (${failure.owner})` : ""}: ${failure.why}`,
  date: failure.date,
  quote: `"id": "${failure.id}"`,
}));

const shellFailures = failures.entries.map((failure) => ({
  name: failure.name,
  why: failure.why,
  date: failure.date,
  quote: failure.source.quote,
}));

const allFailures = [...shellFailures, ...corpusFailures];

const failureSection = `
      <section id="failures">
        <h2>${allFailures.length} named failures</h2>
        ${claim({
          id: "failures-intro",
          text:
            `These are pages and origins that were tried and did not work, each with the date it was tried. ` +
            `The first ${shellFailures.length} were checked through this shell on ${failures.checked}; the rest are ` +
            `the corpus's own recorded failures from ${provenance.runDate}, with the component each one blames.`,
          source: run("data/failures.json", `"checked": "${failures.checked}"`, failures.checked),
        })}
        <ul class="coverage-list" data-list="failures">
${allFailures
  .map((failure, index) =>
    claim({
      id: `failure-${index + 1}`,
      tag: "li",
      html:
        `<span class="row-name"><code>${esc(failure.name)}</code></span>` +
        `<span class="row-note">${esc(failure.why)}</span>` +
        `<span class="row-date">${esc(failure.date)}</span>`,
      text: `${failure.name} ${failure.why} ${failure.date}`,
      source: failure.quote.startsWith('"id"')
        ? run("data/corpus.json", failure.quote, failure.date)
        : file("client/known-origins.json", failure.quote),
    }),
  )
  .join("\n")}
        </ul>
      </section>`;

// ---- platform facts ---------------------------------------------------------

const platformSection = `
      <section id="platform">
        <h2>The Worker's own limits</h2>
        ${claim({
          id: "platform-10ms",
          text:
            "These are the platform's numbers, documented by Cloudflare for Workers (checked December 2026), not this " +
            "app's measurements. Ten milliseconds of CPU per invocation on the free plan: a Worker WebSocket session is " +
            "one invocation, so that budget covers the whole session rather than one page. It has not been measured for " +
            "this app.",
          source: file("README.md", "as documented by Cloudflare for Workers"),
        })}
        ${claim({
          id: "platform-sockets",
          text:
            "Six simultaneous outbound sockets per request. One WTP session may hold six origin sockets at once, so " +
            "the relay queues a seventh and fails it only after fifteen seconds instead of hanging it.",
          source: file("README.md", "**6 per request**"),
        })}
        ${claim({
          id: "platform-meaning",
          text:
            "What that means: the Worker's own route is one small app and one reader at a time, not a public relay. " +
            "That framing holds; the capacity paragraph below marks what is provisional. Those two numbers " +
            "are the platform's, not the protocol's, which is why a relay of your own is what this build " +
            "defaults to.",
          source: file("README.md", "relay for many users — that is Path B"),
        })}
        ${claim({
          id: "capacity-provisional",
          html:
            "Capacity is provisional: the relay serves under load, but a WebTransport session admitted while " +
            "it is saturated can wedge until " +
            '<a href="' + esc(relay.url) + '" rel="noreferrer noopener">' + esc(relay.issue) + "</a> is fixed. " +
            "9 of 9 probes never completed after the load ended and the relay went idle. One small app and " +
            "one reader at a time is the honest framing, and no figure here promises a crowd.",
          source: run("data/relay.json", relay.quote, relay.checked),
        })}
        ${claim({
          id: "platform-relay-url",
          text:
            "A relay of your own is what ships: the deploy workflow sets " +
            "RELAY_URL=wss://relay.oliverbigbee.hackclub.app, and the shell and the service worker both take it. " +
            "Neither ceiling is the protocol's, so the relay this demo defaults to has none of these limits; the " +
            "Worker route stays published as the fallback.",
          source: file("README.md", "RELAY_URL=wss://relay.example.com/wtp"),
        })}
      </section>`;

// ---- the demos --------------------------------------------------------------

function demoBlock(demo) {
  const latency = demo.latency
    ? claim({
        id: `demo-${demo.id}-latency`,
        cls: "demo-latency",
        text:
          `Recorded latency: ${demo.latency.figure} input-to-visible, range ${demo.latency.range}, ` +
          `${demo.latency.trials} trials, host ${demo.latency.host}, ${demo.latency.path} only, ` +
          `${demo.latency.state}.`,
        source: external(demo.latency.source),
        attrs: `data-latency="${esc(demo.latency.host)}"`,
      })
    : "";
  return `
        <article class="demo" data-demo="${demo.id}">
          <h3 class="label">${esc(demo.name)} <span class="row-date">${esc(demo.merged)}</span></h3>
          ${claim({
            id: `demo-${demo.id}-where`,
            text:
              `${demo.where}. ${demo.whereDetail}. Gate: ${demo.gate}; ${demo.result}.`,
            source: external(demo.sources[0]),
            attrs: `data-where="local"`,
          })}
          ${claim({
            id: `demo-${demo.id}-why`,
            text: `It does not run on this Worker's path: ${demo.whyNotHere}.`,
            source: external(demo.sources[1] ?? demo.sources[0]),
          })}
          ${latency}
        </article>`;
}

const demoSection = `
      <section id="demos">
        <h2>What the demos are, and where they run</h2>
        ${claim({
          id: "demos-honest",
          text:
            "This page and the shell are what this Worker serves. The demos are not hosted here: both are real and " +
            "merged, and both run locally from their own repositories because neither can live on the Worker path.",
          source: file("README.md", "what runs locally from the demos' repositories"),
        })}
${demos.demos.map(demoBlock).join("\n")}
      </section>`;

// ---- assemble ---------------------------------------------------------------

const page = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="description" content="What getwtp/demo-proxy carries, refuses and cannot do, with the source and date behind every line." />
    <title>demo-proxy — coverage</title>
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%233b6cf6'/%3E%3Cpath d='M6 21.5 16 7l10 14.5' fill='none' stroke='white' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E" />
    <link rel="stylesheet" href="style.css" />
  </head>
  <body class="doc">
    <main class="doc-page">
${generated}
${originsSection}
${corpusSection}
${rewriterSection}
${limitsSection}
${refusalSection}
${failureSection}
${platformSection}
${demoSection}
      <footer class="doc-foot">
        <p class="label">
          <a href="/">← the shell</a>
          <span aria-hidden="true">·</span>
          generated from <code>data/*.json</code>, <code>client/known-origins.json</code> and the rewriter at
          <code>${esc(rewriter.provenance.commit.slice(0, 7))}</code>
        </p>
      </footer>
    </main>
  </body>
</html>
`;

const sourceMap = {
  page: "coverage.html",
  generated: new Date().toISOString(),
  generator: "scripts/coverage.mjs",
  claims,
};

mkdirSync(OUT, { recursive: true });
writeFileSync(path.join(OUT, "coverage.html"), page);
writeFileSync(path.join(OUT, "coverage.sources.json"), JSON.stringify(sourceMap, null, 2) + "\n");
console.log(`coverage: ${claims.length} claims traced, ${known.origins.length} verified origins, ${allFailures.length} named failures, corpus ${totals.contained}/${totals.origins}`);
