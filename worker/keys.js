// The ticket key, as both halves of the seam hold it: the kid a ticket names and
// the bytes it is signed with.
//
// It lives on its own because two routes need it and neither should import the
// other: `/ticket` signs with it, and `/api/usage` verifies the relay's rollup
// with it. The relay holds the same bytes in a file it refuses to start without
// (§1), which is why this is a secret and never a var.
//
// The relay trims trailing line endings from its key file, so a secret pasted
// through `wrangler secret put` with a newline on the end is the same key on both
// sides rather than a deployment that verifies nothing one refusal at a time.

/** The key bytes as both halves must hold them. */
export function keyOf(value) {
  return String(value ?? "").replace(/[\r\n]+$/, "");
}

/** What this deployment is configured to mint and to verify, from its
 * environment. */
export function config(env = {}) {
  return {
    secret: keyOf(env.TICKET_KEY),
    kid: env.TICKET_KID || "k1",
  };
}
