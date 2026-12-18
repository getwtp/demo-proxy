// The account ticket this Worker mints (accounts-and-quotas.md §1), and the
// route that mints it.
//
// The relay verifies locally and never calls back here, so this half only has to
// produce bytes the relay's `verified ticket` reaches: an HMAC over everything
// before the signature, in the format
//
//   v1.<kid>.<account_id>.<quota_class>.<exp_unix>.<base64url(hmac_sha256(key, fields))>
//
// Two properties are the design, and both are asserted in `test/ticket.test.mjs`:
// the class travels as a *name* the relay maps to numbers it owns (a client that
// edited a number inside a signed ticket would otherwise choose its own quota),
// and the key is never echoed, logged or put on the wire — only its signature is.
//
// §1 of the design mints for one fixed test account, with no database. Accounts,
// email verification and terms are §2 and replace `TICKET_ACCOUNT` when they
// land; nothing here knows about them.

/** How long a minted ticket is good for. It is the bound on overshoot for every
 * quota the front enforces and on how long a suspended account keeps working, so
 * it is 10 minutes and not a day. */
export const TTL_SECONDS = 600;

/** The design's number (§3): three tickets per hour per address, so a page
 * cannot farm tickets. This is the only place it can be enforced without a
 * shared store, and `test/ticket.test.mjs` pins it. */
export const MINT_LIMIT = 3;
export const MINT_WINDOW_MS = 60 * 60 * 1000;

/** §1: the fixed test account id. Not a secret and not a person. */
export const TEST_ACCOUNT = "test-account";

/** Bounded so a scan of the address space cannot grow this isolate's memory: the
 * ledger that makes a real per-account count is §3, and this is only a rate. */
const MAX_TRACKED = 4096;

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const encoder = new TextEncoder();

/** base64url, unpadded — the encoding the relay's verifier decodes and the only
 * one it accepts. */
export function base64url(bytes) {
  let out = "";
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64URL[(accumulator >> bits) & 0x3f];
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out += B64URL[(accumulator << (6 - bits)) & 0x3f];
  return out;
}

/**
 * The key as both halves must hold it. The relay trims trailing line endings
 * from its key file, so a secret pasted through `wrangler secret put` with a
 * newline on the end is the same key on both sides rather than a deployment that
 * verifies nothing one refusal at a time.
 */
function keyOf(value) {
  return String(value ?? "").replace(/[\r\n]+$/, "");
}

/** What this deployment is configured to mint, from its environment. */
export function config(env = {}) {
  return {
    secret: keyOf(env.TICKET_KEY),
    kid: env.TICKET_KID || "k1",
    account: env.TICKET_ACCOUNT || TEST_ACCOUNT,
    quotaClass: env.TICKET_CLASS || "free",
  };
}

/**
 * One ticket, signed with `secret`. `crypto.subtle` is the platform's HMAC, so
 * nothing is added to the bundle for it; the relay checks it with RustCrypto's,
 * and `test/ticket.test.mjs` holds both to the same vector.
 */
export async function mint(secret, { kid, account, quotaClass, expires }) {
  const signed = `v1.${kid}.${account}.${quotaClass}.${expires}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = await crypto.subtle.sign("HMAC", key, encoder.encode(signed));
  return `${signed}.${base64url(new Uint8Array(tag))}`;
}

/** Fixed hourly windows per address. Per isolate, which is the whole of what this
 * Worker has without a database: a second isolate counts its own three, and §3's
 * ledger is what makes the number true across the deployment. */
const minted = new Map();

/** One request against an address's window, and what is left of it. */
export function take(address, now) {
  let bucket = minted.get(address);
  if (!bucket || now - bucket.start >= MINT_WINDOW_MS) {
    if (minted.size >= MAX_TRACKED) {
      for (const [seen, entry] of minted) {
        if (now - entry.start >= MINT_WINDOW_MS) minted.delete(seen);
      }
      if (minted.size >= MAX_TRACKED) minted.clear();
    }
    bucket = { start: now, count: 0 };
    minted.set(address, bucket);
  }
  if (bucket.count >= MINT_LIMIT) {
    return { allowed: false, retryAfter: Math.ceil((bucket.start + MINT_WINDOW_MS - now) / 1000) };
  }
  bucket.count += 1;
  return { allowed: true, remaining: MINT_LIMIT - bucket.count, retryAfter: 0 };
}

/** Only the tests need this: a run that shares an address with itself would
 * otherwise inherit the window of the run before it. */
export function forget() {
  minted.clear();
}

function answer(status, body, extra = {}) {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

/**
 * `POST /ticket`. Refuses without a configured key, refuses over the rate, and
 * never puts the key anywhere in the answer — a mint that echoed its own signing
 * secret would hand every visitor the ability to mint for any account.
 */
export async function ticket(request, env = {}, now = Date.now()) {
  if (request.method !== "POST") {
    return answer(405, { error: "POST a ticket request; this route mints nothing on a GET" }, { allow: "POST" });
  }
  const { secret, kid, account, quotaClass } = config(env);
  if (secret === "") {
    // The deployment is not configured for accounts. Say so plainly: a 500 that
    // looked like a bug would send a reader to the wrong place, and a ticket
    // minted with an empty key would verify nowhere.
    return answer(503, { error: "minting is not configured on this deployment" });
  }
  // Cloudflare sets this header at the edge and overwrites whatever the client
  // sent, so it is the client's address here in a way it never is on the relay's
  // side, where a proxy copies it through verbatim.
  const address = request.headers.get("cf-connecting-ip") || "unattributed";
  const window = take(address, now);
  if (!window.allowed) {
    return answer(
      429,
      { error: "too many tickets from this address", retry_after: window.retryAfter },
      { "retry-after": String(window.retryAfter) },
    );
  }
  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  const value = await mint(secret, { kid, account, quotaClass, expires });
  return answer(200, {
    ticket: value,
    account,
    quota_class: quotaClass,
    expires_unix: expires,
    ttl_seconds: TTL_SECONDS,
  });
}
