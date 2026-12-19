// The terms, as a document with a version.
//
// The version is the deployment's (`TERMS_VERSION`), not this file's, so raising
// it is one configuration change and the mint's check against it starts refusing
// every account that has not accepted the new text — which is what makes assent a
// precondition rather than a banner.
//
// What the text has to be true about, from §5 of the design: the relay sees
// destinations and byte counts, never page content, because TLS ends in the
// browser. What it retains and for how long is stated here because a user is
// entitled to read it before they accept, not in a changelog afterwards — and
// the numbers come from `worker/retention.js`, so the page cannot promise a
// window the code does not keep.

import { ACCOUNT_GRACE_DAYS, USAGE_LINE_DAYS } from "./retention.js";

/** Version 2 adds the two retention sentences §5 requires, built from the
 * numbers `worker/retention.js` enforces. Raising it is what makes an assent to
 * the old text stop counting: the mint refuses an account whose accepted version
 * is not this one, so nobody keeps a ticket under terms they never read. */
export const DEFAULT_VERSION = "2";

export function version(env) {
  const configured = String(env?.TERMS_VERSION ?? "").trim();
  return configured === "" ? DEFAULT_VERSION : configured;
}

/** The document, as paragraphs. The abuse sentence is the caller's: this list is
 * the part that is the same whether or not an abuse address is configured. */
export const PARAGRAPHS = [
  [
    "This is a demonstration of Wayfarer, a web proxy protocol. Your browser opens",
    "TCP streams over this relay to the sites you ask for, and the page is fetched",
    "through it.",
  ],
  [
    "Transport Layer Security ends inside your browser, so the relay carries bytes",
    "it cannot read. It does see the destination host and port, the number of bytes",
    "in each direction, and whether a connection was refused. It never sees page",
    "content, and it never sees a cookie or a URL path.",
  ],
  [
    "The relay dials a pinned list of hostnames and two ports. It is not a tunnel",
    "to anywhere: a destination that is not on the list is refused.",
  ],
  [
    "One account is one mailbox. There is no password and no second factor: signing",
    "in is a link sent to your address, which is also how the address is proved.",
    "A mailbox you lose is an account you lose, and no recovery flow exists.",
  ],
  [
    "Do not use this relay for anything unlawful, to attack or scan a host, to",
    "crawl at volume, to send mail, or to reach a machine you do not own. An account",
    "that does is suspended, and a suspended account mints no ticket, so every",
    "session it holds ends within ten minutes.",
  ],
  [
    "The relay keeps one line for each connection — the account, the destination,",
    `the bytes carried in each direction and whether the connection was refused — for ${USAGE_LINE_DAYS} days.`,
    "It keeps no page content, because TLS ends in your browser and it has none to keep.",
  ],
  [
    "This site keeps your address, the date it was proved, the version of these",
    "terms you accepted with its date and a keyed hash of the address you accepted",
    `it from, and a daily total of bytes: for as long as your account exists, and for ${ACCOUNT_GRACE_DAYS} days after you close it,`,
    "after which they are deleted rather than archived. Sign-in links are kept as",
    "hashes for seven days past their expiry, and then deleted.",
  ],
];

/** The one sentence that needs an operator's address, and the reason the page
 * renders nothing when there is none: a placeholder address is a complaint that
 * goes nowhere. */
export function abuseParagraph(address) {
  if (!address) return null;
  return [
    "To report abuse of this deployment, write to",
    address + ".",
  ];
}
