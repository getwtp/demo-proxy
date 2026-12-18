// The session cookie: a signed statement of which account this browser was
// verified as, and nothing else.
//
// It deliberately does not carry verification, terms or suspension. Every route
// that acts on an account re-reads the row (`worker/ticket.js` does), so clearing
// `email_verified_at` in the database is enough to stop a mint that a cookie
// would otherwise have allowed — which is the difference between assent being a
// precondition and assent being a cookie.

export const COOKIE = "wf_account";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const encoder = new TextEncoder();

function base64url(bytes) {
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

async function sign(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(secret).replace(/[\r\n]+$/, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text))));
}

/** Constant-time compare of two ASCII signatures of equal length. */
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** `v1.<account>.<exp_unix>.<hmac>`, signed over everything before the last dot. */
export async function issue(secret, accountId, now) {
  const expires = Math.floor((now + SESSION_TTL_MS) / 1000);
  const signed = `v1.${accountId}.${expires}`;
  return `${signed}.${await sign(secret, signed)}`;
}

/** The account id this cookie claims, or null. A bad signature, an expired
 * cookie and a malformed one are the same answer: not signed in. */
export async function verify(secret, value, now) {
  const parts = String(value ?? "").split(".");
  if (parts.length !== 4) return null;
  const [version, accountId, expires, signature] = parts;
  if (version !== "v1" || !/^acct_[0-9a-f]{16}$/.test(accountId)) return null;
  if (!Number.isFinite(Number(expires)) || Number(expires) * 1000 <= now) return null;
  if (!same(signature, await sign(secret, `v1.${accountId}.${expires}`))) return null;
  return accountId;
}

export function setCookie(name, value, { maxAge = Math.floor(SESSION_TTL_MS / 1000) } = {}) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(name) {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** `cookie` request headers are `a=b; c=d`; this reads one by exact name. */
export function read(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}
