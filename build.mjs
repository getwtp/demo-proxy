// Builds what `wrangler deploy` serves:
//
//   public/wasm/{wtp,wtls,rewriter}.wasm   pinned release assets, never built here
//   public/sw.js                           the service worker, bundled into one
//                                          classic script so it runs on Safari
//   public/{index.html,app.js,style.css}   the shell
//   public/known-origins.json              the curated origin list
//   public/{coverage.html,coverage.sources.json}
//                                          the generated coverage page and its
//                                          per-claim source map
//
// The pin is `wasm-pins.json`, and it is checked rather than trusted: a fetched
// asset whose SHA-256 is not the pinned digest fails the build, so a deploy from
// a commit is the same bytes every time and an upstream release cannot change
// what this commit ships.
//
// `RELAY_URL` is the build setting for a relay that is not this Worker's own:
//
//   RELAY_URL=wss://relay.example.com/wtp npm run build
//
// The shell and the service worker both take it, and with it unset they fall
// back to this Worker's own /wtp route.

import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const CLIENT = path.join(ROOT, "client");
const PUBLIC = path.join(ROOT, "public");
const WASM = path.join(PUBLIC, "wasm");
const PINS_FILE = path.join(ROOT, "wasm-pins.json");

const pins = JSON.parse(await readFile(PINS_FILE, "utf8"));
if (!Array.isArray(pins.assets) || pins.assets.length !== 3) {
  console.error(`${PINS_FILE}: expected three pinned assets, found ${pins.assets?.length ?? 0}`);
  process.exit(1);
}

const force = process.argv.includes("--force");
const step = (text) => console.log(`\x1b[2m→\x1b[0m ${text}`);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fail(lines) {
  console.error(`\n${lines.join("\n")}`);
  process.exit(1);
}

await rm(PUBLIC, { recursive: true, force: true });
await mkdir(WASM, { recursive: true });

const manifest = [];
for (const pin of pins.assets) {
  if (!/^v\d+\.\d+\.\d+$/.test(pin.version)) {
    fail([`${pin.name}: "${pin.version}" is not a release tag, so it cannot name an asset`]);
  }
  const out = path.join(WASM, pin.name);
  const url = `https://github.com/${pin.repo}/releases/download/${pin.version}/${pin.name}`;
  if (!force && existsSync(out)) {
    step(`${pin.name} present`);
  } else {
    step(`fetch ${pin.name} ${pin.version}`);
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) {
      fail([
        `${pin.name}: HTTP ${response.status} from ${url}`,
        "The pin is a release tag; check it exists before changing the pin.",
      ]);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 1024 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
      fail([`${pin.name}: ${bytes.length} bytes and not a wasm module`]);
    }
    await writeFile(out, bytes);
  }

  const bytes = await readFile(out);
  const sha256 = digest(bytes);
  if (sha256 !== pin.sha256) {
    fail([
      `${pin.name} ${pin.version}: the bytes do not match wasm-pins.json.`,
      `  pinned sha256: ${pin.sha256}`,
      `  actual sha256: ${sha256}`,
      `  pinned bytes:  ${pin.bytes ?? "unstated"}`,
      `  actual bytes:  ${bytes.length}`,
      "",
      "A deploy must ship the bytes this commit pins. If upstream really did",
      "replace a released asset, that is a deliberate commit changing the pin.",
    ]);
  }
  if (typeof pin.bytes === "number" && bytes.length !== pin.bytes) {
    fail([`${pin.name}: ${bytes.length} bytes, wasm-pins.json says ${pin.bytes}`]);
  }

  manifest.push({
    name: pin.name,
    repo: pin.repo,
    version: pin.version,
    bytes: bytes.length,
    sha256,
  });
  console.log(`  ${pin.name} ${(bytes.length / 1024).toFixed(1)} KiB ${sha256.slice(0, 12)}`);
}
await writeFile(
  path.join(WASM, "manifest.json"),
  JSON.stringify({ pinnedBy: "wasm-pins.json", assets: manifest }, null, 2),
);
// `client/tls.js` is the reference worker's file byte for byte (see
// worker-pin.json), so it asks for `/wtls.wasm` at the root. Serving the pinned
// bytes there as well keeps the copy honest instead of giving it one line of
// local drift; the bytes are the ones wasm-pins.json already checks.
await copyFile(path.join(WASM, "wtls.wasm"), path.join(PUBLIC, "wtls.wasm"));

const relayUrl = String(process.env.RELAY_URL ?? "").trim();
if (relayUrl !== "" && !/^(wss?|https?):\/\/[^/]+/.test(relayUrl)) {
  fail([`RELAY_URL="${relayUrl}" is not a ws://, wss://, http:// or https:// endpoint`]);
}
const define = { __RELAY_URL__: JSON.stringify(relayUrl) };

function bundle(entry, format) {
  return build({
    entryPoints: [path.join(CLIENT, entry)],
    outfile: path.join(PUBLIC, entry),
    bundle: true,
    format,
    target: ["es2022"],
    legalComments: "none",
    define,
    logLevel: "warning",
  });
}

step("bundle the service worker");
await bundle("sw.js", "iife");

step("bundle the shell");
await bundle("app.js", "esm");

step("copy the static shell");
for (const name of ["index.html", "style.css", "known-origins.json", "app.webmanifest", "_headers"]) {
  await copyFile(path.join(CLIENT, name), path.join(PUBLIC, name));
}

step("generate the coverage page");
const coverage = spawnSync(process.execPath, [path.join(ROOT, "scripts", "coverage.mjs")], { stdio: "inherit" });
if (coverage.status !== 0) fail(["scripts/coverage.mjs failed; the coverage page is generated, not optional"]);

const shell = await readFile(path.join(PUBLIC, "sw.js"));
console.log(`\nbuilt ${PUBLIC}`);
console.log(`  sw.js ${(shell.length / 1024).toFixed(1)} KiB bundled`);
console.log(`  relay ${relayUrl || "this Worker's /wtp"}`);
console.log("  `npm run dev` for wrangler dev, `npm run deploy` to publish.");
