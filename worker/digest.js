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
