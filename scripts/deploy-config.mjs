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

/**
 * The deployment's own `[vars]`, read the way TOML reads them.
 *
 * A bare key belongs to the table header above it, so this stops at the next
 * `[table]` or `[[table]]` line. That is not pedantry: a var written below
 * `[[d1_databases]]` is not a var, it is a key the platform drops, and the Worker
 * runs without it while the file looks like it sets one. That is exactly how #38
 * published a deployment with `ALLOWED_HOSTS` empty — an unpinned proxy — and it
 * is invisible in `/version`, because the stamp is the bundle, not the vars.
 */
export function varsFromToml(toml, section = "vars") {
  const vars = {};
  let inside = false;
  for (const line of String(toml ?? "").split(/\r?\n/)) {
    const header = line.match(/^\s*\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/);
    if (header) {
      inside = header[1].trim() === section;
      continue;
    }
    if (!inside) continue;
    const entry = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/);
    if (entry) vars[entry[1]] = entry[2];
  }
  return vars;
}

/** Vars a deployment is wrong without. `ALLOWED_HOSTS` may be empty on purpose
 * (the preview environment), so the question is whether the key is in `[vars]`,
 * not what it holds. */
export const REQUIRED_VARS = ["RELAY_URL", "ALLOWED_PORTS", "ALLOWED_HOSTS", "MAX_STREAMS", "MAX_CONNECTS"];

/** Which of them this file's `[vars]` does not have. Empty means all present. */
export function missingVars(vars) {
  return REQUIRED_VARS.filter((name) => !Object.hasOwn(vars ?? {}, name));
}

const list = (value) => String(value ?? "").split(",").map((part) => part.trim()).filter(Boolean);

/**
 * What a deployment's own `/api/info` must say about what it dials, given the
 * `[vars]` this checkout means it to have. One sentence per disagreement.
 *
 * `/version` cannot answer this: the stamp is the bundle, and the vars live
 * beside it. A deployment whose allowlist moved into the wrong TOML table serves
 * a perfect bundle and dials anything — so this reads the posture the Worker
 * publishes and holds it to the file.
 */
export function postureProblems(vars, info, { d1 = false } = {}) {
  const policy = info?.policy;
  if (!policy || typeof policy !== "object") {
    return ["GET /api/info published no policy block, so this deployment says nothing about what it dials"];
  }
  const problems = [];
  const expectedHosts = list(vars.ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const liveHosts = (Array.isArray(policy.hosts) ? policy.hosts : []).map((host) => String(host).toLowerCase());
  if (liveHosts.join(",") !== expectedHosts.join(",")) {
    problems.push(
      `the live Worker pins ${liveHosts.length} host(s) (${liveHosts.join(", ") || "none"}), this checkout's [vars] says ${expectedHosts.length} (${expectedHosts.join(", ") || "none"})`,
    );
  }
  const expectedPorts = list(vars.ALLOWED_PORTS).map(Number).filter((port) => Number.isInteger(port));
  const livePorts = (Array.isArray(policy.ports) ? policy.ports : []).map(Number);
  if (livePorts.join(",") !== expectedPorts.join(",")) {
    problems.push(`the live Worker dials ports ${livePorts.join(",") || "none"}, this checkout's [vars] says ${expectedPorts.join(",") || "none"}`);
  }
  const expectedPrivate = String(vars.ALLOW_PRIVATE_HOSTS ?? "") === "1";
  if (policy.allowsPrivateHosts !== expectedPrivate) {
    problems.push(
      `the live Worker says allowsPrivateHosts=${policy.allowsPrivateHosts} and this checkout's [vars] means ${expectedPrivate}`,
    );
  }
  if (vars.MAX_CONNECTS !== undefined && Number(policy.maxConnects) !== Number(vars.MAX_CONNECTS)) {
    problems.push(`the live Worker allows ${policy.maxConnects} CONNECTs per session, this checkout's [vars] says ${vars.MAX_CONNECTS}`);
  }
  // The flag the empty allowlist is read through. A card that says `false` here
  // while naming hosts is disagreeing with itself, and one that says `false`
  // while naming none is the deployment this whole check exists for.
  const pinned = expectedHosts.length > 0;
  if (policy.hostListPinned !== pinned) {
    problems.push(`the live Worker says hostListPinned=${policy.hostListPinned}, and [vars] ${pinned ? "pins" : "does not pin"} a list`);
  }

  // Accounts come from the D1 binding, so the deployment's own answer is checked
  // against the binding this checkout has: a Worker with a database that says it
  // has no accounts, or one without a database that says it has, is a
  // configuration that did not arrive.
  if (d1 && info?.accounts?.configured !== true) {
    problems.push(`this checkout binds the DB database and the live Worker says accounts.configured=${info?.accounts?.configured}`);
  }
  if (!d1 && info?.accounts?.configured === true) {
    problems.push("the live Worker says accounts are configured and this checkout binds no database");
  }

  // A ticket whose kid names nothing is refused exactly like a bad signature, so
  // the kid has to be readable from outside the Worker that mints with it.
  if (info?.ticket?.configured === true && String(info.ticket.kid ?? "") === "") {
    problems.push("the live Worker mints tickets and publishes no kid, so a kid mismatch would be invisible");
  }
  return problems;
}

/** Whether this checkout binds the account database. */
export function bindsD1(toml) {
  return /^\s*\[\[d1_databases\]\]/m.test(String(toml ?? "")) && /^\s*binding\s*=\s*"DB"/m.test(String(toml ?? ""));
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

const field = (value) => (value === undefined ? "(absent)" : JSON.stringify(value));

/**
 * The relay's published class table against this Worker's, field by field
 * (accounts-and-quotas.md §3).
 *
 * §3 lives on both sides of the seam: the relay enforces carriers, streams and
 * bytes per session in the class it maps a ticket's name to, and this Worker
 * enforces the day and the ticket rate. A class whose numbers differ between the
 * two cards is a quota nobody can predict, and neither repository's unit tests
 * can see the other half — so a deploy reads both live cards and names each
 * disagreement.
 */
/**
 * §5's retention, held across the seam.
 *
 * The terms page tells a reader how long the *relay* keeps the connection line,
 * and that number is this Worker's copy of the relay's. The copy is only a
 * promise while it equals what the relay's pruner deletes at, so this compares
 * the deployed `/api/info` copy against the live card's `logging.retention` —
 * the value the relay publishes from the constant its pruner enforces.
 *
 * A deploy whose page promises thirty days to a relay that keeps seven is
 * exactly the failure §5 exists to stop, and no unit test in either repository
 * can see the other half.
 */
export function retentionProblems(info, card) {
  const problems = [];
  const published = info?.retention?.usage_line_days;
  const enforced = card?.logging?.retention?.value;
  const writes = card?.logging?.usage?.value;
  if (!Number.isInteger(published)) {
    problems.push("this Worker publishes no retention.usage_line_days, so the terms page's number cannot be compared with the relay's");
    return problems;
  }
  if (writes !== "on") {
    problems.push(
      `the relay's card says its usage line is ${field(writes)}, so it keeps nothing and this Worker's page promises ${published} days`,
    );
    return problems;
  }
  if (enforced !== `${published} days`) {
    problems.push(
      `the relay's card publishes retention ${field(enforced)} and this Worker's terms page promises ${published} days`,
    );
  }
  return problems;
}

export function classProblems(info, card) {
  const problems = [];
  const mine = info?.quota?.classes ?? {};
  const theirs = card?.tickets?.classes ?? null;
  if (!theirs) {
    return ["the relay's card publishes no ticket classes, so the quotas on the two sides cannot be compared"];
  }
  // The three numbers both sides publish under the same names: the relay enforces
  // them at admission, this Worker restates them so a reader of one card sees the
  // whole class.
  const fields = ["carriers_per_account", "streams_per_carrier", "session_bytes"];
  for (const [name, numbers] of Object.entries(mine)) {
    if (!theirs[name]) {
      problems.push(`this Worker enforces the "${name}" class and the relay's card does not publish it`);
      continue;
    }
    for (const key of fields) {
      if (theirs[name][key] !== numbers[key]) {
        problems.push(
          `class "${name}" ${key} is ${field(theirs[name][key])} on the relay's card and ${field(numbers[key])} here`,
        );
      }
    }
  }
  return problems;
}
