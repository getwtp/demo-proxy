// Where the relay comes from, in one place.
//
// The deployed shell and service worker take their default relay from a value
// baked in at build time, so "which relay is this deployment pointed at" is
// decided by the build, not by the Worker's environment at request time. That
// makes it a thing that has to be in version control, or a deploy carries
// whatever the person's shell happened to hold.
//
// The order is:
//
//   --own-relay          a local or gate build, deliberately this Worker's /wtp
//   RELAY_URL (env)      a one-off, for a person building against their own relay
//   wrangler.toml        [vars] RELAY_URL — what a deploy from main gets, with
//                        nobody remembering anything
//   nothing              an error: a deployment with no relay is a broken
//                        product that looks fine, so the build refuses it

const ENDPOINT = /^(wss?|https?):\/\/[^/\s]+/;

/** `[vars] RELAY_URL` from wrangler.toml, or null when it is not there. */
export function relayFromToml(toml) {
  // Only the deployment's own [vars]. A later `[env.<name>.vars]` may set the
  // same key for another environment, and that is not this answer.
  const deployment = String(toml ?? "").split(/^\[env\./m)[0];
  const found = deployment.match(/^\s*RELAY_URL\s*=\s*"([^"]*)"/m);
  return found ? found[1].trim() : null;
}

/**
 * The relay this build bakes in. Returns "" only when `--own-relay` said so,
 * which is the local and gate shape; every other answer is an endpoint.
 */
export function resolveRelay({ argv = [], env = {}, toml = "" } = {}) {
  const ownRelay = argv.includes("--own-relay");
  const fromEnv = String(env.RELAY_URL ?? "").trim();
  if (ownRelay && fromEnv !== "") {
    throw new Error("--own-relay and RELAY_URL are both set: they name different relays, so pick one");
  }
  if (ownRelay) return "";
  const relay = fromEnv !== "" ? fromEnv : relayFromToml(toml);
  if (relay === null) {
    throw new Error("no relay configured: set RELAY_URL in wrangler.toml [vars], pass RELAY_URL=..., or --own-relay for a local build");
  }
  const value = String(relay).trim();
  if (!ENDPOINT.test(value)) {
    throw new Error(`RELAY_URL="${value}" is not a ws://, wss://, http:// or https:// endpoint`);
  }
  return value;
}

/** The same endpoint, comparable: no trailing slash, http(s) folded to ws(s). */
export function sameRelay(a, b) {
  const normalize = (value) => {
    const text = String(value ?? "").trim();
    if (text === "") return "";
    try {
      const url = new URL(text);
      if (url.protocol === "https:") url.protocol = "wss:";
      if (url.protocol === "http:") url.protocol = "ws:";
      const path = url.pathname.replace(/\/+$/, "");
      return `${url.protocol}//${url.host}${path}`;
    } catch {
      return text;
    }
  };
  return normalize(a) === normalize(b);
}
