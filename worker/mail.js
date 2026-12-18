// The one thing this Worker cannot do on its own: deliver mail.
//
// There is one transport, Resend, and it carries nothing in this repository: the
// key is a Worker secret (`RESEND_API_KEY`) and the sender a deployment value
// (`MAIL_FROM`), so no API key appears in the tree and no default address is
// invented here. When either is missing, every sign-in request is refused with
// 503 and no link is written. That refusal is the design: a stub that logged
// "sent" would leave a live link in the database and a visitor waiting for a
// mail that never existed.
//
// A non-2xx answer from Resend is a failure like any other — it throws, so the
// caller withdraws the link it just stored rather than leaving one nobody
// received. The body of that answer is never logged: it can quote the recipient.

/** Where the API lives. One constant, so a test can assert the request went
 * here rather than to whatever a stubbed fetch was handed. */
export const ENDPOINT = "https://api.resend.com/emails";

/** What the mail path needs to be usable, named so an operator reading a log
 * line or `/api/info` knows which half is missing. */
export function state(env) {
  const key = String(env?.RESEND_API_KEY ?? "").trim();
  const sender = String(env?.MAIL_FROM ?? "").trim();
  if (key === "") return { configured: false, transport: null, missing: "RESEND_API_KEY" };
  if (sender === "") return { configured: false, transport: null, missing: "MAIL_FROM (a sender on a verified domain)" };
  return { configured: true, transport: "resend", missing: null };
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

/** Send the link. Throws if Resend refuses the message, so the caller can
 * revoke the link it just stored rather than leaving one nobody received. */
export async function sendSignIn(env, { to, link, minutes }) {
  const ready = state(env);
  if (!ready.configured) throw new Error(`mail not configured: ${ready.missing}`);
  const { text, html } = body({ link, minutes });
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${String(env.RESEND_API_KEY).trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: String(env.MAIL_FROM).trim(),
      to: [to],
      subject: "Your sign-in link for the Wayfarer demo",
      text,
      html,
    }),
  });
  if (!response.ok) {
    // The status and Resend's own error name travel; the message body does not,
    // because it can quote the address this link was for.
    const name = await response
      .json()
      .then((answer) => (typeof answer?.name === "string" ? answer.name : null))
      .catch(() => null);
    throw new Error(`resend refused the message: ${response.status}${name ? ` ${name}` : ""}`);
  }
}
