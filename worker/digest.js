// Two hashes, and the reason they are different shapes.
//
// A sign-in token is hashed with plain SHA-256: it is 256 bits of randomness, so
// the database holds something that cannot be reverse-engineered into a link.
//
// An address is hashed with HMAC-SHA-256 under `IP_HASH_KEY`: IPv4 is 2^32
// values, and an unsalted SHA-256 of one is a lookup table away from the address
// it came from. A keyed hash is what makes "we do not keep addresses" true rather
// than decorative.

const encoder = new TextEncoder();
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Unpadded base64url — the encoding the relay's ticket verifier decodes and the
 * only one it accepts, and the one a sign-in token is written in. */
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

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(text)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const key = (secret, usages) =>
  crypto.subtle.importKey(
    "raw",
    // The same trailing-newline trim the ticket routes use: a secret pasted in
    // with a newline on the end is the same key on both sides of the seam.
    encoder.encode(String(secret ?? "").replace(/[\r\n]+$/, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );

/** base64url(MAC-SHA-256(secret, text)) — what the relay sends beside a rollup
 * and what the ticket route mints with. */
export async function hmacB64url(secret, text) {
  const tag = await crypto.subtle.sign("HMAC", await key(secret, ["sign"]), encoder.encode(String(text)));
  return base64url(new Uint8Array(tag));
}

/** Whether `expected` (unpadded base64url) is the MAC of `text` under `secret`.
 * `crypto.subtle.verify` compares in constant time, so a caller cannot learn how
 * much of a forged signature was right from how long the refusal took. */
export async function verifyB64url(secret, text, expected) {
  const signature = unb64url(String(expected ?? ""));
  if (!signature) return false;
  return crypto.subtle.verify("HMAC", await key(secret, ["verify"]), signature, encoder.encode(String(text)));
}

/** Unpadded base64url, decoded strictly: a `+`, a `=`, a stray character or a
 * length that cannot be one of this encoding's is `null`, never a guess. */
export function unb64url(text) {
  if (text.length % 4 === 1) return null;
  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of text) {
    const value = B64URL.indexOf(character);
    if (value < 0) return null;
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
      accumulator &= (1 << bits) - 1;
    }
  }
  // Leftover bits are padding and must be zero, or two strings would decode to
  // one signature.
  if (accumulator !== 0) return null;
  return new Uint8Array(bytes);
}

export async function keyedHex(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(secret).replace(/[\r\n]+$/, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = await crypto.subtle.sign("HMAC", key, encoder.encode(String(text)));
  return [...new Uint8Array(tag)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
