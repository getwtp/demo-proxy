// The raw-TCP console: one WTP stream to one destination, and every byte on the
// wire is either the server's or the one you typed. Nothing here parses HTTP,
// which is the point of the page — the shell's other pages prove a page can be
// carried, and this one proves the transport carries a socket.
//
// It is the same `RelaySession` the service worker uses (`client/wtp.js`), run
// from a page instead of from a worker: the C ABI, the carrier, the handshake.

import { RelaySession } from "./wtp.js";

const baked = typeof __RELAY_URL__ === "undefined" ? "" : __RELAY_URL__;
const params = new URLSearchParams(location.search);
// A build with no relay configured (`--own-relay`, the browser gate) talks to
// this origin's own /wtp, which is the Worker relay in the same deployment.
const here = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wtp`;
const RELAY = params.get("relay") || baked || here;

// The codes a TCP stream can meet. The worker's own table is longer; these are
// the ones that reach a stream a reader opened by hand.
const CODES = {
  0x0005: "the session already holds all the streams it may",
  0x0006: "the relay did not recognise the stream",
  0x0102: "the relay's quota for this session is spent",
  0x0103: "the relay throttled this session",
  0x0104: "the relay's policy refused this destination",
  0x0201: "the destination host was unreachable",
  0x0202: "the destination refused the connection",
  0x0203: "the destination timed out",
  0x0205: "the destination's name did not resolve",
};

const $ = (id) => document.getElementById(id);
const ui = {
  targets: $("targets"),
  connect: $("connect"),
  drop: $("drop"),
  form: $("send-form"),
  input: $("send-input"),
  log: $("log"),
  state: $("state"),
  where: $("where"),
  stats: $("stats"),
  hexdump: $("hexdump"),
  labels: $("labels"),
};

let targets = [];
let target = null;
let session = null;
let stream = 0;
let started = 0;
let bytesIn = 0;
let bytesOut = 0;

// Every connect mints a generation, and a disconnect supersedes the current
// one. Anything that resumes after an `await` — a read that rejects, a write
// that was in flight — checks that its generation is still the current one
// before it writes, because a session nobody is watching has no failure to
// report: its rejection belongs to nothing on the page, and reporting it puts
// the old destination's end into the new destination's badge and log.
let generation = 0;
const superseded = (mine) => mine !== generation;

// --- rendering ---------------------------------------------------------------

function append(kind, node) {
  const line = document.createElement("div");
  line.className = `line ${kind}`;
  line.append(node);
  ui.log.append(line);
  ui.log.scrollTop = ui.log.scrollHeight;
}

function say(kind, text) {
  append(kind, document.createTextNode(text));
}

const PRINTABLE = (byte) => byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127);

function looksLikeText(bytes) {
  const view = bytes.subarray(0, 4096);
  if (view.includes(0)) return false;
  let printable = 0;
  for (const byte of view) if (PRINTABLE(byte)) printable += 1;
  return printable / view.length > 0.9;
}

function hexdump(bytes) {
  const pre = document.createElement("pre");
  pre.className = "dump";
  const rows = [];
  for (let at = 0; at < bytes.length; at += 16) {
    const slice = bytes.subarray(at, at + 16);
    const hex = [...slice].map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47);
    const ascii = [...slice].map((b) => (PRINTABLE(b) ? String.fromCharCode(b) : ".")).join("");
    rows.push(`${at.toString(16).padStart(4, "0")}  ${hex}  ${ascii}`);
  }
  pre.textContent = rows.join("\n");
  return pre;
}

/** The runs of readable text inside a binary frame — an SSH KEXINIT's algorithm names. */
function strings(bytes, min = 8) {
  const out = [];
  let run = "";
  for (const byte of bytes) {
    if (PRINTABLE(byte)) run += String.fromCharCode(byte);
    else if (run.length >= min) {
      out.push(run);
      run = "";
    } else run = "";
  }
  if (run.length >= min) out.push(run);
  return out;
}

function show(bytes) {
  if (looksLikeText(bytes)) {
    append("in", document.createTextNode(new TextDecoder().decode(bytes)));
    return;
  }
  const found = strings(bytes);
  say("in", `← ${bytes.length} bytes of binary (not text)`);
  if (found.length) append("in", document.createTextNode(found.join("\n")));
  if (ui.hexdump.checked) append("in", hexdump(bytes));
}

function state(name, text = "") {
  ui.state.dataset.state = name;
  ui.state.textContent = name;
  if (text) say("state", text);
}

function stat() {
  const seconds = started ? ((Date.now() - started) / 1000).toFixed(1) : "0.0";
  ui.stats.textContent = `${bytesOut} B out · ${bytesIn} B in · ${seconds} s`;
}

// --- the stream --------------------------------------------------------------

async function drain(active, id, mine) {
  for (;;) {
    let bytes;
    try {
      bytes = await active.read(id);
    } catch (error) {
      if (superseded(mine)) return;
      const peer = active.peerError(id);
      if (peer) {
        const known = CODES[peer.code] ?? `the relay reset the stream with code 0x${peer.code.toString(16)}`;
        state(peer.code === 0x0104 ? "refused" : "failed", `${known}${peer.reason ? ` — ${peer.reason}` : ""}`);
      } else {
        state("failed", String(error.message ?? error));
      }
      return;
    }
    if (superseded(mine)) return;
    if (bytes.length === 0) {
      state("closed", "the destination closed its half of the stream");
      return;
    }
    bytesIn += bytes.length;
    show(bytes);
    stat();
  }
}

async function connect(chosen) {
  if (session) await disconnect();
  const mine = ++generation;
  target = chosen;
  ui.where.textContent = `${target.host}:${target.port}`;
  ui.log.replaceChildren();
  bytesIn = 0;
  bytesOut = 0;
  started = Date.now();
  state("connecting");
  say("out", `→ carrier ${RELAY || "(no relay configured)"}`);
  say("out", `→ CONNECT ${target.host}:${target.port}`);
  stat();

  session = new RelaySession(RELAY);
  try {
    await session.ready();
    stream = session.open(target.host, target.port);
  } catch (error) {
    if (superseded(mine)) return;
    state("failed", String(error.message ?? error));
    session = null;
    return;
  }
  if (superseded(mine)) return;
  state("open");
  ui.drop.disabled = false;
  ui.form.hidden = false;
  ui.input.focus();
  await drain(session, stream, mine);
}

async function disconnect() {
  generation += 1;
  if (session && stream) session.closeStream(stream);
  session?.close();
  session = null;
  stream = 0;
  ui.drop.disabled = true;
  ui.form.hidden = true;
  if (ui.state.dataset.state === "open") state("closed", "closed by you");
}

async function send(text) {
  if (!session || !stream) return;
  const mine = generation;
  const bytes = new TextEncoder().encode(text);
  try {
    await session.write(stream, bytes);
  } catch (error) {
    if (superseded(mine)) return;
    const peer = session.peerError(stream);
    state("failed", peer ? `${CODES[peer.code] ?? "the relay reset the stream"} — ${peer.reason}` : String(error.message ?? error));
    return;
  }
  if (superseded(mine)) return;
  bytesOut += bytes.length;
  say("out", text.replace(/\r\n/g, "\n").trimEnd());
  stat();
}

// --- the page ----------------------------------------------------------------

function pick(chosen) {
  target = chosen;
  for (const button of ui.targets.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.id === chosen.id));
  }
  ui.labels.replaceChildren();
  const p = document.createElement("p");
  p.textContent = chosen.what;
  ui.labels.append(p);
  ui.connect.disabled = false;
}

async function start() {
  try {
    target = null;
    const data = await fetch("/tcp-targets.json").then((r) => r.json());
    targets = data.targets;
  } catch (error) {
    say("state", `could not read /tcp-targets.json: ${error.message ?? error}`);
    return;
  }
  // `?target=host:port` names a destination that is not on the pinned list. The
  // gate uses it against loopback fixtures; a reader can point it at anything
  // the relay will dial. It is repeatable, because the gate switches between
  // them on one page — the same path a reader takes when they pick a second
  // destination and press Connect instead of Disconnect first. It is not an
  // allowlist, and it never becomes one.
  const named = params.getAll("target");
  targets.unshift(
    ...named.map((entry, index) => {
      const at = entry.lastIndexOf(":");
      const host = entry.slice(0, at);
      const port = Number(entry.slice(at + 1));
      return {
        id: index === 0 ? "url" : `url-${index + 1}`,
        label: named.length > 1 ? `${host}:${port}` : "From the address",
        host,
        port,
        open: true,
        what: "The destination this page was opened with, which is not one of the pinned ones. The relay still decides whether it dials: policy is the relay's, not this page's.",
        send: "",
      };
    }),
  );
  for (const entry of targets) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.id = entry.id;
    button.setAttribute("aria-pressed", "false");
    button.textContent = `${entry.label} · ${entry.host}:${entry.port}`;
    button.addEventListener("click", () => pick(entry));
    ui.targets.append(button);
  }
  pick(targets[0]);
  state("idle");
  if (targets[0].send) ui.input.value = "";
}

ui.connect.addEventListener("click", () => target && connect(target));
ui.drop.addEventListener("click", () => disconnect());
ui.form.addEventListener("submit", (event) => {
  event.preventDefault();
  send(`${ui.input.value}\r\n`);
  ui.input.value = "";
});
$("preset").addEventListener("click", () => {
  const preset = String(target?.send ?? "");
  if (preset) send(preset);
});

start();
