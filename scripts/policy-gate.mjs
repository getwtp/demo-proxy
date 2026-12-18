// The relay's own policy card, read before a deploy is called good.
//
//   node scripts/policy-gate.mjs [--url https://…/policy] [--timeout 10000]
//                                [--attempts 3] [--wait 2000]
//
// This Worker and the relay it carries are two deployments. `wrangler.toml` pins
// ALLOWED_HOSTS for the Worker's own /wtp; the demo's relay is a `posthouse` on
// another host, and its policy is the one a stranger is served. A card is that
// policy published by the binary that enforces it (wayfarer,
// docs/design/009-policy-card.md), so the card — not our config — is what this
// gate reads.
//
// Why it exists. A relay pinned to a version that does not parse a policy flag
// starts happily and prints a clean line that never mentions hosts: the reference
// relay at tag v1.2.0 parses `[port]`, `--allow-private` and `--ports=` and
// silently ignores everything else, so `--allow-hosts=…` there is accepted and
// not enforced. A flag that changes policy is enforced or refused by version,
// never accepted and ignored — and a deployment that cannot show its posture on
// its own card does not get to be called good.
//
// An unreachable card is a failure, never a skip: a policy we cannot read is a
// policy we cannot claim. Every attempt is bounded (`--timeout`), so the gate
// that waits forever on a card does not exist here.

import { pathToFileURL } from "node:url";

const DEFAULT_CARD = "https://policy.oliverbigbee.hackclub.app/policy";
const SCHEMA = 1;
const SOURCES = ["default", "configured"];

// An exact host name, as the card's allowlist is supposed to carry it: no
// wildcard, no scheme, no port, no path, no whitespace.
const EXACT_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shown(value) {
  return value === undefined ? "(absent)" : JSON.stringify(value);
}

/**
 * What a card has to say before this deployment may be called good. Pure: it
 * takes parsed JSON and returns the disagreements, each a sentence naming the
 * field and the value it found. An empty list means the card describes the
 * posture this demo claims.
 */
export function verdict(card) {
  if (card === null || typeof card !== "object" || Array.isArray(card)) {
    return ["the card is not a JSON object"];
  }

  const problems = [];

  if (card.schema !== SCHEMA) {
    problems.push(`the card declares schema ${shown(card.schema)}, and this gate reads schema ${SCHEMA}`);
  }

  const relay = card.relay;
  if (!relay || typeof relay.software !== "string" || relay.software === "" ||
      typeof relay.version !== "string" || relay.version === "") {
    problems.push("the card does not name the relay that published it: relay.software and relay.version are missing");
  }

  const hosts = card.hosts;
  if (!hosts || typeof hosts !== "object") {
    problems.push("the card does not publish a hosts block, so it says nothing about which names this relay serves");
  } else {
    if (hosts.policy !== "allowlist") {
      problems.push(
        `hosts.policy is ${shown(hosts.policy)}, not "allowlist": this deployment does not enforce a host allowlist, ` +
        "so a pin in our config is not what the relay does",
      );
    }
    if (hosts.source !== "configured") {
      problems.push(
        `hosts.source is ${shown(hosts.source)}, not "configured": this relay is not reading an operator's allowlist`,
      );
    }
    if (!Array.isArray(hosts.allow) || hosts.allow.length === 0) {
      problems.push(
        `hosts.allow is ${shown(hosts.allow)}, not a non-empty list: an allowlist that names no host is not a posture`,
      );
    } else {
      const malformed = hosts.allow.filter((host) => typeof host !== "string" || !EXACT_HOST.test(host));
      if (malformed.length > 0) {
        problems.push(
          `hosts.allow carries ${malformed.map(shown).join(", ")}, which is not an exact host name ` +
          "(no wildcard, scheme, port or path)",
        );
      }
      const folded = hosts.allow.filter((host) => typeof host === "string").map((host) => host.toLowerCase());
      const duplicates = [...new Set(folded.filter((host, index) => folded.indexOf(host) !== index))];
      if (duplicates.length > 0) {
        problems.push(`hosts.allow lists ${duplicates.map(shown).join(", ")} more than once`);
      }
    }
  }

  const destinations = card.logging?.destinations;
  if (!destinations || typeof destinations !== "object") {
    problems.push("the card does not publish logging.destinations, so it says nothing about where dials are logged");
  } else if (destinations.value !== "on") {
    problems.push(
      `logging.destinations is ${shown(destinations.value)}, not "on": this deployment does not say it logs where it dials`,
    );
  }

  // "Published honestly" is the assertion, not "small": the card must state what
  // the session cap is — a number of bytes or an explicit "off" — and where that
  // value comes from. "unset" is the absence of a value, and a limit nobody can
  // attribute is not a published one.
  const limit = card.limits?.session_byte_limit;
  if (!limit || typeof limit !== "object") {
    problems.push("limits.session_byte_limit is not published: the card does not say what this relay caps a session at");
  } else {
    const { value, source } = limit;
    if (value !== "off" && !(Number.isInteger(value) && value > 0)) {
      problems.push(
        `limits.session_byte_limit is ${shown(value)}, which is neither "off" nor a positive number of bytes`,
      );
    }
    if (!SOURCES.includes(source)) {
      problems.push(
        `limits.session_byte_limit has source ${shown(source)}: "unset" is the absence of a value, ` +
        "and a limit we cannot attribute is not a published one",
      );
    }
  }

  return problems;
}

/** The fields this gate reads, with the live values, for the log and the report. */
export function summary(card) {
  const allow = card?.hosts?.allow;
  const relay = card?.relay ?? {};
  const destinations = card?.logging?.destinations ?? {};
  const limit = card?.limits?.session_byte_limit ?? {};
  return [
    ["relay", [relay.software, relay.version].filter(Boolean).join(" ") || "(absent)"],
    ["relay.commit", relay.commit ?? "(absent)"],
    ["operator", card?.operator?.name?.value ?? "(absent)"],
    ["schema", shown(card?.schema)],
    ["hosts.policy", shown(card?.hosts?.policy)],
    ["hosts.source", shown(card?.hosts?.source)],
    ["hosts.allow", Array.isArray(allow) ? `${allow.length} entries: ${allow.join(", ")}` : shown(allow)],
    ["logging.destinations", `${shown(destinations.value)} (source ${shown(destinations.source)})`],
    ["limits.session_byte_limit", `${shown(limit.value)} (source ${shown(limit.source)})`],
  ];
}

function usage(message) {
  console.error(`policy-gate: ${message}`);
  console.error("usage: node scripts/policy-gate.mjs [--url <card url>] [--timeout MS] [--attempts N] [--wait MS]");
  process.exitCode = 2;
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    usage(`--${name} needs a value`);
    throw new Error("stop");
  }
  return value;
}

/**
 * One attempt at reading the card. Returns `{ card }` or `{ problem }`; both an
 * answer that is not the card and no answer at all are failures of the same
 * kind, named differently.
 */
export async function readCard(url, timeoutMs) {
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      return { problem: `GET ${url} timed out after ${timeoutMs} ms` };
    }
    return { problem: `GET ${url} failed: ${error?.cause?.message ?? error?.message ?? error}` };
  }
  if (!response.ok) {
    return { problem: `GET ${url} answered ${response.status}, so this deployment does not publish a readable card` };
  }
  const body = await response.text();
  try {
    return { card: JSON.parse(body) };
  } catch {
    return {
      problem: `GET ${url} answered ${response.headers.get("content-type") ?? "no content type"} with "${body.slice(0, 60)}", not a policy card`,
    };
  }
}

async function main() {
  const url = arg("url", process.env.POLICY_CARD_URL || DEFAULT_CARD);
  const timeoutMs = Math.max(1, Number(arg("timeout", "10000")) || 10000);
  const attempts = Math.max(1, Number(arg("attempts", "3")) || 3);
  const waitMs = Math.max(0, Number(arg("wait", "2000")) || 0);

  let problems = ["the first attempt did not run"];
  let card = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const answer = await readCard(url, timeoutMs);
    if (answer.card === undefined) {
      problems = [answer.problem];
      card = null;
    } else {
      card = answer.card;
      problems = verdict(card);
    }
    if (problems.length === 0) break;
    if (attempt < attempts) {
      console.log(`attempt ${attempt}/${attempts} refused, waiting ${waitMs} ms:`);
      for (const problem of problems) console.log(`  - ${problem}`);
      await sleep(waitMs);
    }
  }

  if (problems.length > 0) {
    console.error(`\npolicy-gate: ${url} does not describe the relay this deployment claims, after ${attempts} attempt(s).`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("\n  A policy flag is enforced or refused by version, never accepted and ignored. Nothing was deployed.");
    return 1;
  }

  console.log(`policy card  ${url}`);
  const width = Math.max(...summary(card).map(([label]) => label.length));
  for (const [label, value] of summary(card)) console.log(`  ${label.padEnd(width)}  ${value}`);
  console.log("\npolicy-gate: the card is the policy this deployment enforces");
  return 0;
}

// Only when this file is the command. `verdict` and `summary` are imported by
// the test, and an import that fetched the live card would make the test need
// the network it is meant to be independent of.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (error?.message !== "stop") throw error;
    process.exitCode = process.exitCode ?? 2;
  }
}
