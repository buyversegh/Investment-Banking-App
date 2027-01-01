const RESEND_ENDPOINT = "https://api.resend.com/emails";
import { formatCreditAlertBalance } from "./notification-currency.js";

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

export function createNotificationEmail({ title, message, accountNumber, createdAt, narration, relatedType, currentBalanceUsdCents, usdGhsRate }) {
  const isLedgerUpdate = /Internal ledger update only|GITB administrator/i.test(String(message || ""));
  const creditAlert = String(message || "").trim();
  if (/^Credit Alert\b/i.test(creditAlert)) {
    const amountMatch = creditAlert.match(/Amount:\s*(USD\s*\$?|GHS)\s*([0-9]+(?:\.[0-9]+)?)/i);
    const accountMatch = creditAlert.match(/Acct Num:\s*([A-Za-z0-9*]+)/i);
    const dateMatch = creditAlert.match(/Date:\s*([0-9]{2}-[0-9]{2}-[0-9]{4}\s+[0-9]{2}:[0-9]{2}:[0-9]{2})/i);
    const balanceMatch = creditAlert.match(/Current bal:(USD\s*\$?|GHS)\s*([0-9]+(?:\.[0-9]+)?)/i);
    const amountCurrency = amountMatch?.[1].toUpperCase().startsWith("USD") ? "USD $" : "GHS";
    const balance = formatCreditAlertBalance(
      currentBalanceUsdCents,
      balanceMatch,
      amountCurrency.startsWith("USD") ? "USD" : "GHS",
      usdGhsRate
    );
    const fields = [
      "Credit Alert",
      `Amount: ${amountCurrency}${amountMatch?.[2] || "0.00"}`,
      `Acct Num: ${accountMatch?.[1] || "********"}`,
      `Date: ${dateMatch?.[1] || ""}`,
      "Narration: E-Transfer",
      ...(balance ? [balance] : [])
    ].filter((field) => !/^Date:\s*$/.test(field));
    return { text: cleanEmailText(fields.join(", ")) };
  }
  if (relatedType === "admin_ledger_action" && /^Account credited$/i.test(title) && String(accountNumber || "").trim()) {
    const normalizedMessage = String(message || "");
    const amountMatch = normalizedMessage.match(/(USD\s*\$?|GHS)([0-9]+(?:\.[0-9]+)?)/i);
    const referenceMatch = normalizedMessage.match(/Reference ([A-Z0-9]+)/i);
    const digits = String(accountNumber || "").replace(/\D/g, "");
    const masked = digits.length >= 6
      ? `${digits.slice(0, 4)}${"x".repeat(digits.length - 6)}${digits.slice(-2)}`
      : "********";
    const date = createdAt ? new Date(createdAt) : new Date();
    const pad = (number) => String(number).padStart(2, "0");
    const dateText = Number.isNaN(date.getTime())
      ? ""
      : `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
    const narrationText = String(narration || "").replace(/\s+/g, " ").trim();
    const fields = [
      "Credit Alert",
      `Amount: ${amountMatch?.[1]?.toUpperCase().startsWith("USD") ? "USD $" : "GHS"}${amountMatch?.[2] || "0.00"}`,
      `Acct Num: ${masked}`,
      `Date: ${dateText}`
    ];
    fields.push("Narration: E-Transfer");
    const balance = formatCreditAlertBalance(
      currentBalanceUsdCents,
      null,
      amountMatch?.[1]?.toUpperCase().startsWith("USD") ? "USD" : "GHS",
      usdGhsRate
    );
    if (balance) fields.push(balance);
    return { text: cleanEmailText(fields.join(", ")) };
  }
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
