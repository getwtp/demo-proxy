// The pages sign-in needs: the form, the "check your mail" answer, the terms
// document with its accept button, and the page a refusal lands on.
//
// They are rendered here rather than shipped as assets because each of them has
// to say something the deployment knows and the bundle does not: the terms
// version in force, whether mail is configured, and the abuse address — which is
// omitted entirely when it is unset, because a placeholder address is a complaint
// that goes nowhere.

import { PARAGRAPHS, abuseParagraph } from "./terms.js";

export function escape(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 15px/1.65 ui-sans-serif, system-ui, sans-serif; margin: 0; background: Canvas; color: CanvasText; }
  main { max-width: 38rem; margin: 0 auto; padding: 2.5rem 1.5rem 4rem; }
  h1 { font-size: 1.3rem; margin: 0 0 .25rem; }
  h1 + p.sub { margin: 0 0 1.5rem; opacity: .7; font-size: .92rem; }
  p { margin: 0 0 1rem; }
  form { margin: 1.5rem 0 0; display: grid; gap: .6rem; max-width: 26rem; }
  label { font-size: .85rem; opacity: .75; }
  input[type=email] { font: inherit; padding: .55rem .7rem; border-radius: 6px; border: 1px solid color-mix(in srgb, CanvasText 25%, Canvas); background: transparent; color: inherit; }
  button { font: inherit; padding: .55rem 1rem; border-radius: 6px; border: 1px solid color-mix(in srgb, CanvasText 25%, Canvas); background: color-mix(in srgb, CanvasText 6%, Canvas); color: inherit; cursor: pointer; width: fit-content; }
  .reason { font: 12px/1.5 ui-monospace, monospace; opacity: .7; margin-top: 1.25rem; }
  .notice { border-left: 3px solid color-mix(in srgb, CanvasText 30%, Canvas); padding-left: .9rem; }
  nav { margin-top: 2.5rem; font-size: .9rem; opacity: .8; }
  a { color: inherit; }
`;

function document({ title, body }) {
  return `<!doctype html>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>${escape(title)}</title>
<style>${STYLE}</style>
<main>${body}</main>`;
}

export function html(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

/** The page a refusal lands on, carrying the same reason code the JSON routes
 * carry so a reader (or a test) can tell which way it failed. */
export function notice({ title, message, reason, status = 400, link = { href: "/signin", text: "Try again" } }) {
  return html(
    document({
      title,
      body: `<h1>${escape(title)}</h1>
<p class="notice">${escape(message)}</p>
<p class="reason">reason: <code data-reason="${escape(reason)}">${escape(reason)}</code></p>
<nav><a href="${escape(link.href)}">${escape(link.text)}</a></nav>`,
    }),
    status,
  );
}

/** The page a suspended account lands on after signing in (accounts-and-quotas.md
 * §4). Sign-in still works for a suspended account on purpose: a person whose
 * proxy stopped working is owed the reason, and "your account is suspended" is
 * only useful if they can reach the page that says it. It carries the same
 * `account_suspended` reason the JSON routes answer with, so a test and a reader
 * see the same word. */
export function suspended({ abuse, email = null, extra = {} }) {
  const report = abuseParagraph(abuse);
  return html(
    document({
      title: "This account is suspended",
      body: `<h1>This account is suspended</h1>
<p class="sub">${email ? `Signed in as ${escape(email)}.` : "This account cannot be used right now."}</p>
<p class="notice">No new ticket is issued for this account, so the relay will not admit it. A session
that is already running keeps working until its ticket expires, which is ten minutes at most.</p>
${report ? `<p>${escape(report.join(" "))}</p>` : ""}
<p class="reason">reason: <code data-reason="account_suspended">account_suspended</code></p>
<nav><a href="/terms">What this service does, and what it keeps</a> &middot; <a href="/signin">Sign in to another account</a></nav>`,
    }),
    403,
    extra,
  );
}

export function signIn({ abuse, message = null, email = "" }) {
  const report = abuseParagraph(abuse);
  return html(
    document({
      title: "Sign in to the Wayfarer demo",
      body: `<h1>Sign in to the Wayfarer demo</h1>
<p class="sub">One email, one link. There is no password.</p>
${message ? `<p class="notice">${escape(message)}</p>` : ""}
<form method="post" action="/signin">
  <label for="email">Your email address</label>
  <input id="email" name="email" type="email" required autocomplete="email" value="${escape(email)}" />
  <button type="submit">Send me a sign-in link</button>
</form>
<p class="reason">The link works once and expires in one hour. If you lose the mailbox, you lose the
account: there is no recovery flow this round, and saying so here is better than half-building one.</p>
${report ? `<p>${escape(report.join(" "))}</p>` : ""}
<nav><a href="/terms">What this service does, and what it keeps</a> &middot; <a href="/">Back to the demo</a></nav>`,
    }),
  );
}

/** Always the same answer, whether or not the address had an account: the page
 * must not be a way to ask who has signed up. */
export function sent({ email }) {
  return html(
    document({
      title: "Check your mail",
      body: `<h1>Check your mail</h1>
<p>If <strong>${escape(email)}</strong> can receive mail, a sign-in link is on its way. It works once
and expires in one hour.</p>
<p class="reason">The same page is shown for every address, so it cannot be used to find out who has
an account here.</p>
<nav><a href="/">Back to the demo</a></nav>`,
    }),
  );
}

/** The step between the mail and the sign-in. A mail scanner fetching the link
 * must not spend it, so the GET renders this and only the POST consumes. */
export function confirm({ email, token, expiresAt }) {
  const when = new Date(expiresAt).toISOString().replace("T", " ").slice(0, 16);
  return html(
    document({
      title: "Continue signing in",
      body: `<h1>Continue signing in</h1>
<p>This link is for <strong>${escape(email)}</strong> and is good until ${escape(when)} UTC.</p>
<form method="post" action="/signin/${escape(token)}">
  <button type="submit">Sign me in</button>
</form>
<p class="reason">The link works once, on this press — a mail client that opened this page has not used
it up.</p>`,
    }),
  );
}

/** The confirmation step for §5's retention clock. Nothing is closed by
 * looking at this page: the POST needs the word typed, because a closed account
 * is the one thing here a person cannot undo. */
export function closeAccount({ abuse, account, graceDays, usageDays }) {
  const report = abuseParagraph(abuse);
  return html(
    document({
      title: "Close your account",
      body: `<h1>Close your account</h1>
<p class="sub">Signed in as ${escape(account.email)}.</p>
<p class="notice">Closing stops this account signing in or minting a ticket. Its record — your address, that
you accepted these terms, and the daily byte totals — is deleted ${escape(String(graceDays))} days after today, and
the address cannot open a new account until then.</p>
<p>The relay's own record is separate and shorter: one line per connection, kept for ${escape(String(usageDays))} days.</p>
<form method="post" action="/close">
  <label for="confirm">Type close to confirm</label>
  <input id="confirm" name="confirm" type="text" autocomplete="off" required />
  <button type="submit">Close this account</button>
</form>
${report ? `<p>${escape(report.join(" "))}</p>` : ""}
<nav><a href="/terms">What this service keeps, and for how long</a> &middot; <a href="/">Back to the demo</a></nav>`,
    }),
  );
}

/** What a person sees after closing. It names the window, because the number
 * they were promised is the number they should be able to check. */
export function closed({ abuse, graceDays, extra = {} }) {
  const report = abuseParagraph(abuse);
  return html(
    document({
      title: "This account is closed",
      body: `<h1>This account is closed</h1>
<p>No ticket is issued for it any more, so the relay will not admit it. Anything still running ends within
ten minutes, which is the life of a ticket.</p>
<p>Everything kept about it — the address, the terms record and the daily byte totals — is deleted in
${escape(String(graceDays))} days. Until then the address cannot open a new account.</p>
${report ? `<p>${escape(report.join(" "))}</p>` : ""}
<nav><a href="/">Back to the demo</a></nav>`,
    }),
    200,
    extra,
  );
}

export function terms({ version, abuse, account, message = null }) {
  const report = abuseParagraph(abuse);
  const paragraphs = PARAGRAPHS.map((lines) => `<p>${escape(lines.join(" "))}</p>`).join("\n");
  const accepted =
    account && account.terms_version === version
      ? `<p class="notice">You accepted version ${escape(version)} on ${new Date(account.terms_accepted_at).toISOString().slice(0, 10)}.</p>`
      : "";
  const form = account
    ? `<form method="post" action="/terms">
  <input type="hidden" name="version" value="${escape(version)}" />
  <input type="hidden" name="accept" value="1" />
  <button type="submit">I accept version ${escape(version)}</button>
</form>`
    : `<p>Signing in records your acceptance of this text, at the moment you accept it.</p>
<form method="post" action="/signin">
  <label for="email">Your email address</label>
  <input id="email" name="email" type="email" required autocomplete="email" />
  <button type="submit">Send me a sign-in link</button>
</form>`;
  return html(
    document({
      title: "What this service does",
      body: `<h1>What this service does, and what it keeps</h1>
<p class="sub">Terms version <code>${escape(version)}</code>${account ? ` &middot; signed in as ${escape(account.email)}` : ""}</p>
${message ? `<p class="notice">${escape(message)}</p>` : ""}
${paragraphs}
${report ? `<p>${escape(report.join(" "))}</p>` : ""}
${accepted}
${form}
<nav><a href="/">Back to the demo</a>${account ? ` &middot; <a href="/close">Close this account</a> &middot; <a href="/signin">Sign in to another account</a>` : ""}</nav>`,
    }),
  );
}
