// Prefix mapping: keeping a URL that points at the target origin inside /sw/.
//
// This is the worker's only rewrite, and it stays a mapping pass. A URL is
// resolved against the response's target, compared to that target's origin, and
// re-expressed in the prefix when it points there. Nothing else in the response
// is read, and a URL that leaves the target — a cross-origin redirect, an
// absolute link to another site — is returned exactly as the origin sent it.
//
// What is out of reach today, and named rather than hidden: a URL inside a
// JavaScript string (`fetch("/api")`), a body past the 2 MiB cap, and any
// cross-origin URL at all. Those are the reasons the shell publishes a curated
// origin list instead of claiming the web.

export const PREFIX = "/sw/";

// The shape the shell and the worker agree on: /sw/<token>/<target>. The token
// is the document's permission for the one origin it is bound to, and it travels
// with every mapped URL so a link inside a proxied page is still one that page
// may follow.
//
// The target is one percent-encoded segment: from a document whose whole target
// is one segment, `..` can only move within /sw/<token>/, so a relative URL
// cannot name a target of its own. A literal % in the target path is encoded
// with it and decodes exactly once.
export function insidePrefix(url, prefix) {
  return prefix + encodeURIComponent(url.origin + url.pathname + url.search) + url.hash;
}

// Resolve `value` the way the browser would — against the response's URL — and
// return the prefixed form when the result stays on that origin.
export function mapUrl(value, target, prefix) {
  const raw = String(value).trim();
  if (raw === "") return value;
  const base = new URL(target);
  let next;
  try {
    next = new URL(raw, base);
  } catch {
    return value;
  }
  if (next.origin !== base.origin) return value;
  return insidePrefix(next, prefix);
}

const REWRITER = "/wasm/rewriter.wasm";
let rewriter = null;

function load() {
  if (!rewriter) {
    rewriter = (async () => {
      const response = await fetch(REWRITER);
      if (!response.ok) throw new Error(`the rewriter (${REWRITER}) answered ${response.status}`);
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
      return instance.exports;
    })().catch((err) => {
      rewriter = null;
      throw err;
    });
  }
  return rewriter;
}

// From getwtp/rewriter's src/abi.rs: one code for all three would make a retry
// indistinguishable from a bug, so each is named.
const SHORT_OUTPUT = -1;
const BAD_CONFIG = -2;
const BAD_SPAN = -3;

function why(code) {
  if (code === BAD_CONFIG) return "the origin or prefix is a configuration the pass cannot use";
  if (code === BAD_SPAN) return "a span the pass needed was null";
  return `the pass returned ${code}`;
}

// Returns the rewritten body, or null when there is nothing to rewrite, and
// throws with the ABI's own reason when the pass refuses — so the caller can
// pass the origin's bytes through rather than serve a page it cannot vouch for.
export async function mapBody(kind, bytes, target, prefix, core) {
  if (bytes.length === 0) return null;
  const wasm = core ?? (await load());
  const encoder = new TextEncoder();
  const origin = encoder.encode(new URL(target).origin);
  const prefixBytes = encoder.encode(prefix);
  const originLen = Math.max(origin.length, 1);
  const input = wasm.rwa_alloc(bytes.length);
  const originPtr = wasm.rwa_alloc(originLen);
  const prefixPtr = wasm.rwa_alloc(prefixBytes.length);
  // rwa_bound is the rewriter's own worst case for a body this length, so one
  // allocation covers it. `len * 9 + 4096` was a guess, and a dense body
  // against a long origin is past it.
  let cap = wasm.rwa_bound(bytes.length, origin.length, prefixBytes.length);
  let out = wasm.rwa_alloc(cap);
  try {
    const mem = new Uint8Array(wasm.memory.buffer);
    mem.set(bytes, input);
    if (origin.length > 0) mem.set(origin, originPtr);
    mem.set(prefixBytes, prefixPtr);
    const rewrite = kind === "css" ? wasm.rwa_rewrite_css : wasm.rwa_rewrite_html;
    for (let attempt = 0; ; attempt += 1) {
      const n = rewrite(input, bytes.length, originPtr, origin.length, prefixPtr, prefixBytes.length, out, cap);
      if (n >= 0) return new Uint8Array(wasm.memory.buffer).slice(out, out + n);
      if (n !== SHORT_OUTPUT) throw new Error(`rewrite: ${why(n)}`);
      if (attempt > 0) throw new Error(`rewrite: no capacity was enough (${cap} bytes)`);
      wasm.rwa_dealloc(out, cap);
      cap *= 2;
      out = wasm.rwa_alloc(cap);
    }
  } finally {
    wasm.rwa_dealloc(input, bytes.length);
    wasm.rwa_dealloc(originPtr, originLen);
    wasm.rwa_dealloc(prefixPtr, prefixBytes.length);
    wasm.rwa_dealloc(out, cap);
  }
}

// `Refresh: 5; url=/b` is a redirect the browser applies without a status line.
const REFRESH = /^(\s*)([^;,]+?)(\s*;\s*url\s*=\s*)(\S+)(\s*)$/i;

export function mapRefresh(value, target, prefix) {
  const m = REFRESH.exec(String(value));
  if (!m) return value;
  return m[1] + m[2] + m[3] + mapUrl(m[4], target, prefix) + m[5];
}

/** The target URL behind a /sw/ path, or null when the path is not one. */
// Decoding a proxied URL is the worker's own rule, and it now has to check a
// token before it answers, so it lives in proxy-url.js: one implementation for
// the shell, the worker and the tests.
export { targetFor } from "./proxy-url.js";
