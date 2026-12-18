// The one thing this Worker cannot do on its own: deliver mail.
//
// There is one transport, and it is the platform's — a `send_email` binding named
// `EMAIL`, which carries no credential in this repository and is the reason no API
// key appears anywhere here. When that binding, or the sender address it needs, is
// not configured, every sign-in request is refused with 503 and no link is written.
// That refusal is the design: a stub that logged "sent" would leave a live link in
// the database and a visitor waiting for a mail that never existed.

/** What the mail binding needs to be usable, named so an operator reading a log
 * line or `/api/info` knows which half is missing. */
export function state(env) {
  const binding = typeof env?.EMAIL?.send === "function";
  const sender = String(env?.MAIL_FROM ?? "").trim();
  if (!binding) return { configured: false, missing: "EMAIL binding (send_email)" };
  if (sender === "") return { configured: false, missing: "MAIL_FROM (a sender on the zone)" };
  return { configured: true, missing: null };
}

function body({ link, minutes }) {
  const text = [
    "Sign in to the Wayfarer demo:",
    "",
    link,
    "",
    `The link works once and expires in ${minutes} minutes.`,
    "If you did not ask for it, ignore this mail: nothing changes and the link expires on its own.",
  ].join("\n");
  const escaped = link.replace(/&/g, "&amp;");
  const html = `<p>Sign in to the Wayfarer demo:</p>
<p><a href="${escaped}">${escaped}</a></p>
<p>The link works once and expires in ${minutes} minutes. If you did not ask for it, ignore this mail.</p>`;
  return { text, html };
}

/** Send the link. Throws if the platform refuses the message, so the caller can
 * revoke the link it just stored rather than leaving one nobody received. */
export async function sendSignIn(env, { to, link, minutes }) {
  const { text, html } = body({ link, minutes });
  await env.EMAIL.send({
    to,
    from: String(env.MAIL_FROM).trim(),
    subject: "Your sign-in link for the Wayfarer demo",
    text,
    html,
  });
}
