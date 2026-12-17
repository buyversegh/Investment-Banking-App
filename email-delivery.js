const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function cleanEmailText(text) {
  return String(text || "")
    .replace(/\bsimulated\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
}

export function createEmailDelivery({ apiKey, from, fetchImpl = fetch }) {
  const isConfigured = Boolean(apiKey && from);

  return {
    isConfigured,
    async send({ to, subject, text, attachments = [] }) {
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
