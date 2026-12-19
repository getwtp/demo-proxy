// The D1 path, for real: this drives the whole Worker under workerd against a
// local D1 database over HTTP, so the adapter in `worker/db.js`, the cookie, the
// routes and the mint all run in the runtime a deployment uses.
//
// It is a script rather than a `node --test` file because it starts a server and a
// database and kills them by pid — not something CI should do on every push. The
// gate is `test/ticket.test.mjs` and `test/signin.test.mjs`; this is the run that
// says those are driving the same code a deployment runs.
//
//   node test/accounts-workerd.mjs            (needs `npm ci`; starts wrangler dev)
//
// What it cannot prove: mail. A `send_email` binding is an operator's, so the
// sign-in *request* is asserted only in its refusal here, and the link that gets
// redeemed is inserted into the database by this script with a token it chose.
// Everything downstream of the mail — the redemption, the cookie, the terms
// record, the mint, the suspension — is the real path.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createHmac } from "node:crypto";

import { sha256Hex } from "../worker/digest.js";
import * as session from "../worker/session.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORK = path.join(ROOT, "test", ".out", "workerd");
const CONFIG = path.join(WORK, "wrangler.toml");
const PORT = Number(process.env.ACCOUNTS_PORT ?? 8791);
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION_KEY = "a session key that is comfortably over 32 bytes";
const IP_HASH_KEY = "an ip hash key, over sixteen bytes";
const ADDRESS = "203.0.113.9";
const ABUSE_EMAIL = "abuse@vaultless.dev";
const TICKET_KEY = "a local-deployment ticket key, 32 bytes";

const failures = [];
function check(name, condition, detail = "") {
  console.log(`${condition ? "ok  " : "FAIL"}  ${name}${condition || detail === "" ? "" : ` — ${detail}`}`);
  if (!condition) failures.push(name);
}

/** The cloned wrangler's own entry point, run by node: no shell, so a SQL
 * statement's spaces and quotes reach argv intact on every platform. */
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

function wrangler(args, options = {}) {
  return spawnSync(process.execPath, [WRANGLER, ...args], { cwd: ROOT, encoding: "utf8", ...options });
}

let statements = 0;

function d1(sql) {
  // Through a file rather than `--command`, so quoting is not part of the test.
  const file = path.join(WORK, `statement-${statements++}.sql`);
  writeFileSync(file, `${sql};
`);
  const result = wrangler(["d1", "execute", "wayfarer-accounts", "--local", "--json", "-c", CONFIG, "--file", file]);
  if (result.status !== 0) throw new Error(`d1 execute failed: ${result.stderr?.trim() || result.stdout?.trim()}`);
  const text = result.stdout;
  const start = text.indexOf("[");
  return JSON.parse(text.slice(start));
}

/** The operator's HMAC, the way `scripts/deny-list.sh` makes it: base64url,
 * unpadded, over `deny.v1.<kid>.<exp>` with the ticket key. */
function sign(text) {
  return createHmac("sha256", TICKET_KEY).update(text).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function cookieHeader(value) {
  return { cookie: `${session.COOKIE}=${value}` };
}

async function main() {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });

  // `worker/index.js` imports the stamp `build.mjs` writes and git ignores. A
  // stand-in keeps this run from needing the network to fetch the pinned wasm.
  const stamp = path.join(ROOT, "worker", "build-stamp.js");
  let wroteStamp = false;
  try {
    readFileSync(stamp);
  } catch {
    writeFileSync(stamp, 'export const BUILD = { commit: "accounts-workerd", dirty: false };\n');
    wroteStamp = true;
  }

  writeFileSync(
    CONFIG,
    `# Written by test/accounts-workerd.mjs; a local D1 needs no real database id.
name = "demo-proxy-accounts"
main = "../../../worker/index.js"
compatibility_date = "2026-12-06"

[[d1_databases]]
binding = "DB"
database_name = "wayfarer-accounts"
database_id = "00000000-0000-0000-0000-000000000000"
migrations_dir = "../../../migrations"

[vars]
TERMS_VERSION = "1"
TICKET_KEY = "${TICKET_KEY}"
TICKET_KID = "k1"
TICKET_CLASS = "free"
SESSION_KEY = "${SESSION_KEY}"
IP_HASH_KEY = "${IP_HASH_KEY}"
ABUSE_EMAIL = "${ABUSE_EMAIL}"
`,
  );

  for (const migration of ["0001_accounts.sql", "0002_usage.sql", "0003_close.sql"]) {
    const applied = wrangler(["d1", "execute", "wayfarer-accounts", "--local", "-c", CONFIG, "--file", `migrations/${migration}`]);
    if (applied.status !== 0) throw new Error(`migration ${migration} failed: ${applied.stderr?.trim()}`);
  }
  const tables = d1("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  const names = tables.at(-1).results.map((row) => row.name);
  check(
    "the migrations create the five tables",
    ["accounts", "counters", "sign_in_links", "usage_ledger", "usage_windows"].every((name) => names.includes(name)),
    names.join(","),
  );

  const server = spawn(
    process.execPath,
    [WRANGLER, "dev", "-c", CONFIG, "--port", String(PORT), "--ip", "127.0.0.1"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk; });
  server.stderr.on("data", (chunk) => { log += chunk; });

  const stop = () => {
    if (server.pid && server.exitCode === null) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"]);
      else process.kill(-server.pid, "SIGKILL");
    }
    if (wroteStamp) rmSync(stamp, { force: true });
  };
  process.on("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop(); process.exit(1); });

  let up = false;
  for (let attempt = 0; attempt < 60 && !up; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    up = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
  }
  if (!up) throw new Error(`wrangler dev did not start on ${PORT}\n${log.slice(-2000)}`);
  check("the Worker answers over HTTP", up);

  try {
    const info = await (await fetch(`${BASE}/api/info`)).json();
    check("the deployment reports accounts configured and mail not configured",
      info.accounts.configured === true && info.accounts.mail === false,
      JSON.stringify(info.accounts));
    // The kid the relay must know: a mismatch is refused exactly like a bad
    // signature, so the card on each side is the only place it can be seen.
    check("the deployment publishes the ticket kid it mints with", info.ticket.kid === "k1", JSON.stringify(info.ticket));
    // §5: the retention the terms page promises, published from the one copy of
    // the numbers. A missing block here is a page promising a window to a relay
    // nothing compared it with.
    check(
      "the deployment publishes the retention the terms page promises",
      info.retention?.usage_line_days === 30 && info.retention?.account_grace_days === 30,
      JSON.stringify(info.retention),
    );

    // The abuse address travels from the config to the page a stranger reads:
    // a var that never reaches the sign-in page is a var that is not deployed.
    const form = await (await fetch(`${BASE}/signin`)).text();
    check("the sign-in page names the configured abuse address",
      form.includes(ABUSE_EMAIL), form.includes("report") ? "mentions reports but not the address" : "no report sentence");

    // A request for a link cannot be honoured without a mail transport, and says
    // which half is missing instead of pretending to send.
    const asked = await fetch(`${BASE}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ADDRESS },
      body: "email=person%40example.com",
    });
    const askedBody = await asked.text();
    check("POST /signin refuses by name when no mail transport is bound",
      asked.status === 503 && askedBody.includes('data-reason="mail_not_configured"'), `${asked.status}`);
    const stored = d1("SELECT (SELECT count(*) FROM accounts) AS accounts, (SELECT count(*) FROM sign_in_links) AS links");
    check("and stores no account and no link",
      stored.at(-1).results[0].accounts === 0 && stored.at(-1).results[0].links === 0,
      JSON.stringify(stored.at(-1).results[0]));

    // The link this run redeems, inserted with the hash of a token it chose: the
    // mail half is the part a deployment supplies, and everything after it is the
    // real path.
    const token = "workerd-token-0123456789abcdefghijklmnop";
    const hash = await sha256Hex(token);
    d1(`INSERT INTO accounts (account_id, email, created_at) VALUES ('acct_0011223344556677', 'person@example.com', 1800000000000)`);
    d1(`INSERT INTO sign_in_links (token_hash, account_id, email, issued_at, expires_at) VALUES ('${hash}', 'acct_0011223344556677', 'person@example.com', 1800000000000, 1800003600000)`);

    const notSignedIn = await fetch(`${BASE}/ticket`, { method: "POST" });
    check("a mint with no cookie is refused by name",
      notSignedIn.status === 401 && (await notSignedIn.json()).reason === "not_signed_in", `${notSignedIn.status}`);

    const confirm = await fetch(`${BASE}/signin/${token}`);
    const confirmBody = await confirm.text();
    check("opening the link shows a confirm button and does not spend it",
      confirm.status === 200 && confirmBody.includes("Sign me in"));
    const stillLive = d1("SELECT used_at FROM sign_in_links");
    check("the link is still unspent after the GET", stillLive.at(-1).results[0].used_at === null);

    const spent = await fetch(`${BASE}/signin/${token}`, { method: "POST", headers: { "cf-connecting-ip": ADDRESS }, redirect: "manual" });
    const cookie = session.read(spent.headers.get("set-cookie"), session.COOKIE);
    check("redeeming the link answers 303 with a session cookie",
      spent.status === 303 && spent.headers.get("location") === "/terms" && Boolean(cookie), `${spent.status}`);
    check("the cookie this deployment signs verifies under its own key",
      (await session.verify(SESSION_KEY, cookie, Date.now())) === "acct_0011223344556677");

    const verified = d1("SELECT email_verified_at, terms_version FROM accounts WHERE account_id = 'acct_0011223344556677'");
    const redeemed = d1("SELECT redeemed_ip_hash FROM sign_in_links");
    check("the redemption recorded verification and a keyed hash, not an address",
      verified.at(-1).results[0].email_verified_at !== null &&
        /^[0-9a-f]{64}$/.test(redeemed.at(-1).results[0].redeemed_ip_hash) &&
        !JSON.stringify(redeemed.at(-1).results).includes(ADDRESS),
      JSON.stringify([verified.at(-1).results[0], redeemed.at(-1).results[0]]));

    const replay = await fetch(`${BASE}/signin/${token}`, { method: "POST", redirect: "manual" });
    check("the same link again fails by name",
      replay.status === 410 && (await replay.text()).includes('data-reason="link_already_used"'), `${replay.status}`);

    const beforeTerms = await fetch(`${BASE}/ticket`, { method: "POST", headers: cookieHeader(cookie) });
    check("a mint before assent is refused by name",
      beforeTerms.status === 403 && (await beforeTerms.json()).reason === "terms_not_accepted", `${beforeTerms.status}`);

    const accepted = await fetch(`${BASE}/terms`, {
      method: "POST",
      headers: { ...cookieHeader(cookie), "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ADDRESS },
      body: "version=1&accept=1",
      redirect: "manual",
    });
    check("accepting the terms answers 303 to the demo", accepted.status === 303 && accepted.headers.get("location") === "/", `${accepted.status}`);
    const termsRow = d1("SELECT terms_version, terms_accepted_at, terms_ip_hash FROM accounts");
    const recorded = termsRow.at(-1).results[0];
    check("the record is written at acceptance with the version shown and a keyed address hash",
      recorded.terms_version === "1" && recorded.terms_accepted_at > 0 && /^[0-9a-f]{64}$/.test(recorded.terms_ip_hash),
      JSON.stringify(recorded));

    const minted = await fetch(`${BASE}/ticket`, { method: "POST", headers: cookieHeader(cookie) });
    const ticket = await minted.json();
    check("the mint serves the signed-in account",
      minted.status === 200 && ticket.account === "acct_0011223344556677" && ticket.ticket.startsWith("v1.k1.acct_0011223344556677.free."),
      `${minted.status} ${JSON.stringify(ticket).slice(0, 120)}`);
    check("and the mint refuses nothing it should have refused", ticket.ttl_seconds === 600);

    d1("UPDATE accounts SET suspended_at = 1800000500000 WHERE account_id = 'acct_0011223344556677'");
    const suspended = await fetch(`${BASE}/ticket`, { method: "POST", headers: cookieHeader(cookie) });
    check("a suspended account is refused by name with the cookie it already holds",
      suspended.status === 403 && (await suspended.json()).reason === "account_suspended", `${suspended.status}`);

    // §4: the same suspension, as the list the relay reads — over HTTP, from the
    // runtime a deployment runs, signed with the key both halves hold.
    const expires = Math.floor(Date.now() / 1000) + 60;
    const signature = sign(`deny.v1.k1.${expires}`);
    const dir = (headers) => fetch(`${BASE}/deny-list?exp=${expires}`, { headers });
    const unsigned = await dir({});
    check("the deny list refuses an unsigned request by name",
      unsigned.status === 401 && (await unsigned.json()).reason === "unsigned", `${unsigned.status}`);
    const listed = await dir({ "x-wayfarer-signature": `v1.k1.${signature}` });
    const body = await listed.text();
    check("and serves exactly the suspended account, one id per line",
      listed.status === 200 && body === "acct_0011223344556677\n", `${listed.status} ${JSON.stringify(body)}`);
    // The operator's command, not a re-implementation of it: `scripts/deny-list.sh`
    // signs with the ticket key and writes the file `posthouse --deny-file`
    // watches, so this is the one place the Worker's verifier and the operator's
    // openssl signature meet over HTTP. Without openssl there is nothing to run.
    const keyFile = path.join(WORK, "ticket.key");
    const denyFile = path.join(WORK, "deny.txt");
    writeFileSync(keyFile, TICKET_KEY);
    const ran = spawnSync("sh", [
      path.join(ROOT, "scripts", "deny-list.sh"),
      "--url", BASE,
      "--key", keyFile,
      "--kid", "k1",
      "--out", denyFile,
    ], { encoding: "utf8" });
    if (ran.error?.code === "ENOENT" || /openssl is required|curl is required/.test(ran.stderr ?? "")) {
      check("SKIPPED: scripts/deny-list.sh needs sh, openssl and curl", true);
    } else {
      const wrote = readFileSync(denyFile, "utf8");
      check("scripts/deny-list.sh wrote the suspended account to the file the relay reads",
        ran.status === 0 && wrote === "acct_0011223344556677\n", `${ran.status} ${JSON.stringify(wrote)} ${ran.stderr}`);
    }

    d1("UPDATE accounts SET suspended_at = NULL WHERE account_id = 'acct_0011223344556677'");
    const lifted = await dir({ "x-wayfarer-signature": `v1.k1.${signature}` });
    check("lifting the suspension empties the list",
      lifted.status === 200 && (await lifted.text()) === "", `${lifted.status}`);

    // §5: closing the account over HTTP, on the route the Worker really serves —
    // the one action that starts the retention clock, and the refusal that
    // follows it. The sweep itself is a cron and is proven in
    // `test/retention.test.mjs`; what this proves is that a person's press
    // reaches it and that the cookie they already hold mints nothing afterwards.
    const confirmPage = await fetch(`${BASE}/close`, { headers: cookieHeader(cookie) });
    const confirmHtml = await confirmPage.text();
    check("the close page asks for the word before it closes anything",
      confirmPage.status === 200 && confirmHtml.includes('name="confirm"'), `${confirmPage.status}`);
    const unconfirmed = await fetch(`${BASE}/close`, {
      method: "POST",
      headers: { ...cookieHeader(cookie), "content-type": "application/x-www-form-urlencoded" },
      body: "confirm=yes",
    });
    check("a close without the word closes nothing",
      unconfirmed.status === 400 && (await unconfirmed.text()).includes("close_not_confirmed"), `${unconfirmed.status}`);
    const closedNow = await fetch(`${BASE}/close`, {
      method: "POST",
      headers: { ...cookieHeader(cookie), "content-type": "application/x-www-form-urlencoded" },
      body: "confirm=close",
    });
    check("confirming closes the account and clears the cookie",
      closedNow.status === 200 && /Max-Age=0|max-age=0/.test(closedNow.headers.get("set-cookie") ?? ""),
      `${closedNow.status} ${closedNow.headers.get("set-cookie") ?? ""}`);
    const afterClose = await fetch(`${BASE}/ticket`, { method: "POST", headers: cookieHeader(cookie) });
    check("a closed account is refused by name with the cookie it already holds",
      afterClose.status === 403 && (await afterClose.json()).reason === "account_closed", `${afterClose.status}`);
  } finally {
    stop();
  }

  const closed = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1000) }).then(() => false).catch(() => true);
  check("the server this run started is stopped", closed);

  console.log(failures.length === 0 ? "\nall checks passed" : `\n${failures.length} failed: ${failures.join("; ")}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
