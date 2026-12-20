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

export function createNotificationEmail({ message }) {
  const isLedgerUpdate = /Internal ledger update only|GITB administrator/i.test(String(message || ""));
  const emailMessage = String(message || "")
    .replace(/\s+by (?:the )?GITB administrator\b/gi, "")
    .replace(/\s*Internal ledger update only\.?/gi, "");
  const normalizedMessage = cleanEmailText(emailMessage);
  const cleanMessage = normalizedMessage && !/[.!?]$/.test(normalizedMessage)
    ? `${normalizedMessage}.`
    : normalizedMessage;
  return {
    text: cleanEmailText(
      `${cleanMessage}${isLedgerUpdate ? " This is an update to your in-app account balance." : ""}`
    )
  };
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
