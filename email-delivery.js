const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function normalizeUsdAmountText(text) {
  return String(text || "").replace(
    /\bUSD \$([0-9]+)(?:\.([0-9]+))?/g,
    (_match, whole, fraction = "") => `USD $${whole}.${fraction.padEnd(2, "0").slice(0, 2)}`
  );
}

export function cleanEmailText(text) {
  return normalizeUsdAmountText(text)
    .replace(/\bsimulated\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

export function createNotificationEmail({ title, message }) {
  const cleanTitle = cleanEmailText(title);
  const isLedgerUpdate = /Internal ledger update only|GITB administrator/i.test(String(message || ""));
  const emailMessage = String(message || "")
    .replace(/\s+by (?:the )?GITB administrator\b/gi, "")
    .replace(/\s*Internal ledger update only\.?/gi, "");
  const normalizedMessage = cleanEmailText(emailMessage);
  const cleanMessage = normalizedMessage && !/[.!?]$/.test(normalizedMessage)
    ? `${normalizedMessage}.`
    : normalizedMessage;
  const amount = cleanMessage.match(/\bUSD \$[0-9]+\.[0-9]{2}\b/)?.[0];
  const reference = cleanMessage.match(/\bReference\s+([A-Za-z0-9-]+)/i)?.[1];
  const ledgerNotice = isLedgerUpdate
    ? '<p style="margin:22px 0 0;padding:14px 16px;border-radius:8px;background:#f1f7f5;color:#36534c;font-size:13px;line-height:20px">This email confirms a balance update in your GITB app account; it is not a receipt for a bank transfer.</p>'
    : "";
  const text = cleanEmailText(
    `${cleanTitle}\n\n${cleanMessage}\n\n${isLedgerUpdate ? "This confirms a balance update in your GITB app account, not a bank transfer receipt. " : ""}Review account activity at https://gitbglobal.com/. Never share your password or verification codes by email.`
  );
  const html = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#f3f6f5;font-family:Arial,Helvetica,sans-serif;color:#172a27">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f6f5;padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e1e9e6;border-radius:12px;overflow:hidden">
          <tr><td style="padding:24px 30px;background:#123b32;color:#ffffff">
            <div style="font-size:13px;letter-spacing:2px;font-weight:bold">GITB</div>
            <div style="margin-top:5px;font-size:12px;color:#d4e5df">Ghana Investment Trust Bank</div>
          </td></tr>
          <tr><td style="padding:32px 30px">
            <p style="margin:0 0 10px;color:#638078;font-size:11px;font-weight:bold;letter-spacing:1.5px">ACCOUNT UPDATE</p>
            <h1 style="margin:0 0 18px;font-size:24px;line-height:31px;color:#172a27">${escapeHtml(cleanTitle)}</h1>
            <p style="margin:0;color:#435550;font-size:15px;line-height:24px">${escapeHtml(cleanMessage)}</p>
            ${amount || reference ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:24px;border-collapse:collapse"><tr>${amount ? `<td style="padding:12px 18px 12px 0;vertical-align:top"><div style="color:#73847f;font-size:11px;text-transform:uppercase;letter-spacing:1px">Amount</div><div style="margin-top:5px;color:#123b32;font-size:20px;font-weight:bold">${escapeHtml(amount)}</div></td>` : ""}${reference ? `<td style="padding:12px 0 12px 18px;vertical-align:top;border-left:1px solid #e1e9e6"><div style="color:#73847f;font-size:11px;text-transform:uppercase;letter-spacing:1px">Reference</div><div style="margin-top:7px;color:#172a27;font-size:14px;font-weight:bold">${escapeHtml(reference)}</div></td>` : ""}</tr></table>` : ""}
            ${ledgerNotice}
            <p style="margin:26px 0 0"><a href="https://gitbglobal.com/" style="display:inline-block;padding:12px 20px;border-radius:7px;background:#176b52;color:#ffffff;text-decoration:none;font-size:14px;font-weight:bold">Review account activity</a></p>
          </td></tr>
          <tr><td style="padding:18px 30px;background:#f8faf9;border-top:1px solid #e8eeeb;color:#71817c;font-size:12px;line-height:19px">
            This is an automated account notification. Never send passwords or verification codes by email.
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  return { text, html };
}

export function createEmailDelivery({ apiKey, from, fetchImpl = fetch }) {
  const isConfigured = Boolean(apiKey && from);

  return {
    isConfigured,
    async send({ to, subject, text, html, attachments = [] }) {
      if (!isConfigured || typeof to !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        return { sent: false, reason: "not_configured" };
      }

      const response = await fetchImpl(RESEND_ENDPOINT, {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from,
          to: [to],
          subject,
          text: cleanEmailText(text),
          ...(html ? { html } : {}),
          ...(attachments.length ? { attachments } : {})
        })
      });

      if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Email provider returned ${response.status}: ${detail.slice(0, 300)}`);
      }

      return { sent: true };
    }
  };
}
