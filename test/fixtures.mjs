// Local fixture origins for the deterministic browser gate.
//
// Every page here is served from this file, on 127.0.0.1, by the job that runs
// the gate. That is the whole point: no DNS, no third-party TLS, no rate limit
// and no origin changing under the runner. The real-origins sweep
// (`npm run test:sweep`) is where public sites are exercised, before a release.
//
// Three origins, because the gate needs three different answers:
//   plain    a real HTTP origin the relay can dial
//   tls      a real TLS origin, self-signed on purpose, so wtls.wasm runs its
//            handshake and rejects the chain — the `tls` failure surface
//   refused  a port nothing listens on, for the `connect` failure surface
//
// `fixtures/tls-key.pem` and `fixtures/tls-cert.pem` are a throwaway self-signed
// key pair for 127.0.0.1, valid only for these loopback fixtures. Nothing
// deployed uses them, no trust store contains them, and they exist so the gate
// can prove offline that wtls.wasm runs a handshake and refuses an unknown chain.
// The certificate is 100 years wide and public on purpose: it must never be
// trusted, and a gate that needed a fresh one would stop being deterministic.

import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// One transparent pixel, inlined so no fixture reads the network or the disk
// for an image.
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

const home = (port) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Fixture Home</title></head>
<body>
  <h1>Fixture Home</h1>
  <p>This page was served by the gate itself, on port ${port}.</p>
  <a id="next" href="/root-absolute">root-absolute page</a>
</body>
</html>`;

const rootAbsolute = (port) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture Root Absolute</title>
  <link rel="stylesheet" href="/style.css" />
</head>
<body>
  <h1>Root-absolute fixture</h1>
  <a id="deep" href="/deep/next">deep</a>
  <a id="external" href="https://elsewhere.example/x">external</a>
  <a id="relative" href="relative.html">relative</a>
  <img id="pixel" src="/img/pixel.png" alt="" />
  <p>port ${port}</p>
</body>
</html>`;

const deep = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Fixture Deep</title></head>
<body><h1>Deep page</h1><a href="/">home</a></body></html>`;

const relative = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Fixture Relative</title></head>
<body><h1>Relative page</h1></body></html>`;

const style = `body { background: url(/img/bg.png) top left no-repeat; color: #111; }`;

const assets = (count) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Fixture Assets</title></head>
<body>
  <h1>Fixture Assets</h1>
  ${Array.from({ length: count }, (_, i) => `<img src="/img/pixel.png?asset=${i}" alt="" />`).join("\n  ")}
</body></html>`;

const stream = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Fixture Stream</title></head>
<body><h1>Fixture Stream</h1><p id="before">the body arrives in pieces</p></body></html>`;

async function plain(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const port = req.socket.localPort;
  switch (url.pathname) {
    case "/img/pixel.png":
    case "/img/bg.png":
      res.writeHead(200, { "content-type": "image/png", "content-length": PIXEL.length });
      return res.end(PIXEL);
    case "/style.css":
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      return res.end(style);
    case "/root-absolute":
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(rootAbsolute(port));
    case "/relative.html":
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(relative);
    case "/deep/next":
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(deep);
    case "/assets":
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(assets(8));
    case "/stream": {
      // A chunked body: no content-length, several writes, then the end. The
      // assertion is that the tail arrives and the stream closes, so the next
      // page still gets a socket.
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const head = stream.slice(0, stream.indexOf("<p id=\"before\">"));
      const pieces = ["<p id=\"before\">the body arrives ", "in pieces</p>", "<p id=\"end\">stream-complete</p></body></html>"];
      res.write(head);
      let at = 0;
      const tick = () => {
        if (at === pieces.length) return res.end();
        res.write(pieces[at]);
        at += 1;
        setTimeout(tick, 40);
      };
      return tick();
    }
    case "/echo": {
      // The request-body path: answer with the method and body the origin
      // actually read, so the gate asserts the bytes reached it, not just that
      // the worker returned 200.
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ method: req.method, length: body.length, body }));
    }
    case "/":
    default:
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(home(port));
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

const close = (server) => new Promise((resolve) => server.close(() => resolve()));

/**
 * Start the three origins. Returns their ports and a close() that stops them.
 * Ports are ephemeral: the workflow passes them to `wrangler dev` as
 * ALLOWED_PORTS, so the gate never assumes a number is free.
 */
export async function startFixtures() {
  const plainServer = createHttpServer(plain);
  const plainPort = await listen(plainServer);

  const tlsServer = createHttpsServer(
    {
      key: readFileSync(path.join(HERE, "fixtures", "tls-key.pem")),
      cert: readFileSync(path.join(HERE, "fixtures", "tls-cert.pem")),
      minVersion: "TLSv1.2",
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>TLS fixture</title><h1>never reached</h1>");
    },
  );
  tlsServer.on("tlsClientError", () => {});
  const tlsPort = await listen(tlsServer);

  // A port that was listening and is not any more: dialling it is a connection
  // refused, every time, on every runner, with no DNS involved.
  const doomed = createHttpServer(plain);
  const refusedPort = await listen(doomed);
  await close(doomed);

  return {
    plain: { port: plainPort, origin: `http://127.0.0.1:${plainPort}` },
    tls: { port: tlsPort, origin: `https://127.0.0.1:${tlsPort}` },
    refusedPort,
    ports: [plainPort, tlsPort, refusedPort],
    async close() {
      // The relay keeps its sockets open, and `server.close()` waits for every
      // connection to end — which it never does. Cutting the connections is what
      // lets the gate process actually exit.
      plainServer.closeAllConnections?.();
      tlsServer.closeAllConnections?.();
      await Promise.all([close(plainServer), close(tlsServer)]);
    },
  };
}
