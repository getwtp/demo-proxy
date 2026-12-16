// Builds what `wrangler deploy` serves:
//
//   public/wasm/{wtp,wtls,rewriter}.wasm   pinned release assets, never built here
//   public/sw.js                           the service worker, bundled into one
//                                          classic script so it runs on Safari
//   public/{index.html,app.js,style.css}   the shell
//   public/known-origins.json              the curated origin list
//
// The shell is a module; the worker is bundled because module service workers
// are still missing on iOS Safari, and the shell is meant to work on a phone.

import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const CLIENT = path.join(ROOT, "client");
const PUBLIC = path.join(ROOT, "public");
const WASM = path.join(PUBLIC, "wasm");

// The pin is the tag. Bumping one is a commit that says what changed upstream,
// and the digest goes into the manifest so a deploy can be checked against it.
const PINS = [
  { name: "wtp.wasm", repo: "getwtp/translator", version: process.env.WTP_VERSION ?? "v1.7.0" },
  { name: "wtls.wasm", repo: "getwtp/wtls", version: process.env.WTLS_VERSION ?? "v0.1.1" },
  { name: "rewriter.wasm", repo: "getwtp/rewriter", version: process.env.REWRITER_VERSION ?? "v0.1.1" },
];

const force = process.argv.includes("--force");
const step = (text) => console.log(`\x1b[2m→\x1b[0m ${text}`);

await rm(PUBLIC, { recursive: true, force: true });
await mkdir(WASM, { recursive: true });

const manifest = [];
for (const pin of PINS) {
  const out = path.join(WASM, pin.name);
  const url = `https://github.com/${pin.repo}/releases/download/${pin.version}/${pin.name}`;
  if (!force && existsSync(out)) {
    step(`${pin.name} present`);
  } else {
    step(`fetch ${pin.name} ${pin.version}`);
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) {
      console.error(`\n${pin.name}: HTTP ${response.status} from ${url}`);
      console.error("The pin is a release tag; check it exists before changing the build.");
      process.exit(1);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 1024 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
      console.error(`\n${pin.name}: ${bytes.length} bytes and not a wasm module`);
      process.exit(1);
    }
    await writeFile(out, bytes);
  }
  const bytes = await readFile(out);
  manifest.push({
    name: pin.name,
    repo: pin.repo,
    version: pin.version,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  console.log(`  ${pin.name} ${(bytes.length / 1024).toFixed(1)} KiB ${manifest.at(-1).sha256.slice(0, 12)}`);
}
await writeFile(path.join(WASM, "manifest.json"), JSON.stringify({ built: new Date().toISOString(), assets: manifest }, null, 2));

step("bundle the service worker");
await build({
  entryPoints: [path.join(CLIENT, "sw.js")],
  outfile: path.join(PUBLIC, "sw.js"),
  bundle: true,
  format: "iife",
  target: ["es2022"],
  legalComments: "none",
  logLevel: "warning",
});

step("copy the shell");
for (const name of ["index.html", "app.js", "style.css", "known-origins.json", "app.webmanifest"]) {
  await copyFile(path.join(CLIENT, name), path.join(PUBLIC, name));
}

const shell = await readFile(path.join(PUBLIC, "sw.js"));
console.log(`\nbuilt ${PUBLIC}`);
console.log(`  sw.js ${(shell.length / 1024).toFixed(1)} KiB bundled`);
console.log("  `npm run dev` for wrangler dev, `npm run deploy` to publish.");
