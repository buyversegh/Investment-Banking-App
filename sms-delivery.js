import { formatCreditAlertBalance } from "./notification-currency.js";

const NALO_SMS_ENDPOINT = "https://sms.nalosolutions.com/smsbackend/clientapi";

export function normalizeSmsDestination(phone, country = "") {
  if (typeof phone !== "string") return null;
  let digits = phone.replace(/[^\d]/g, "");
  if (!digits) return null;

  if (/^ghana$/i.test(country) && digits.startsWith("0")) {
    digits = `233${digits.slice(1)}`;
  } else if (digits.length === 10 && digits.startsWith("0")) {
    digits = `233${digits.slice(1)}`;
  }

  if (!/^\d{7,15}$/.test(digits)) return null;
  return digits;
}

export function maskSmsAccountNumber(accountNumber) {
  const digits = String(accountNumber || "").replace(/\D/g, "");
  if (digits.length < 6) return digits ? `${digits.slice(0, 2)}****${digits.slice(-2)}` : "********";
  return `${digits.slice(0, 4)}${"x".repeat(digits.length - 6)}${digits.slice(-2)}`;
}

export function formatSmsCreditDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (number) => String(number).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function createSmsNotificationMessage({ title, message, relatedType, accountNumber, createdAt, narration, currentBalanceUsdCents, usdGhsRate }) {
  const rawMessage = String(message || "").trim();
  const normalizedMessage = rawMessage.replace(/\s*Internal ledger update only\.?/gi, "").trim();
  const creditAlertMatch = normalizedMessage.match(/Credit Alert[\s\S]*$/i);
  if (creditAlertMatch) {
    const alert = creditAlertMatch[0].replace(/\s+/g, " ").trim();
    const amountMatch = alert.match(/Amount:\s*(USD\s*\$?|GHS)\s*([0-9]+(?:\.[0-9]+)?)/i);
    const accountMatch = alert.match(/Acct Num:\s*([A-Za-z0-9*]+)/i);
    const dateMatch = alert.match(/Date:\s*([0-9]{2}-[0-9]{2}-[0-9]{4}\s+[0-9]{2}:[0-9]{2}:[0-9]{2})/i);
    const balanceMatch = alert.match(/Current bal:(USD\s*\$?|GHS)\s*([0-9]+(?:\.[0-9]+)?)/i);
    const amountCurrency = amountMatch?.[1].toUpperCase().startsWith("USD") ? "USD $" : "GHS";
    const balance = formatCreditAlertBalance(
      currentBalanceUsdCents,
      balanceMatch,
      amountCurrency.startsWith("USD") ? "USD" : "GHS",
      usdGhsRate
    );
    return [
      "Credit Alert",
      `Amount: ${amountCurrency}${amountMatch?.[2] || "0.00"}`,
      `Acct Num: ${accountMatch?.[1] || maskSmsAccountNumber(accountNumber)}`,
      `Date: ${dateMatch?.[1] || formatSmsCreditDate(createdAt)}`,
      "Narration: E-Transfer",
      ...(balance ? [balance] : [])
    ].join(", ");
  }
  if (relatedType === "admin_ledger_action" && /^Account credited$/i.test(title) && String(accountNumber || "").trim()) {
    const amountMatch = normalizedMessage.match(/(USD\s*\$?|GHS)([0-9]+(?:\.[0-9]+)?)/i);
    const referenceMatch = normalizedMessage.match(/Reference ([A-Z0-9]+)/i);
    const fields = [
      "Credit Alert",
      `Amount: ${amountMatch?.[1]?.toUpperCase().startsWith("USD") ? "USD $" : "GHS"}${amountMatch?.[2] || "0.00"}`,
      `Acct Num: ${maskSmsAccountNumber(accountNumber)}`,
      `Date: ${formatSmsCreditDate(createdAt)}`
    ];
    fields.push("Narration: E-Transfer");
    const balance = formatCreditAlertBalance(
      currentBalanceUsdCents,
      null,
      amountMatch?.[1]?.toUpperCase().startsWith("USD") ? "USD" : "GHS",
      usdGhsRate
    );
    if (balance) fields.push(balance);
    return fields.join(", ");
  }
  const formattedMessage = relatedType === "admin_ledger_action"
    ? rawMessage.replace(" by the GITB administrator", "")
    : rawMessage;
  return `GITB: ${title}. ${formattedMessage}`;
}

export function createSmsDelivery({
  authKey,
  usernamePrefix = "Resl_Nalo",
  source = "GITB",
  fetchImpl = fetch
}) {
  const normalizedAuthKey = String(authKey || "").trim();
  const normalizedPrefix = String(usernamePrefix || "").trim();
  const normalizedSource = String(source || "").trim();
  const isConfigured = Boolean(normalizedAuthKey && normalizedPrefix && normalizedSource);

  return {
    isConfigured,
    async send({ to, message, country = "" }) {
      const destination = normalizeSmsDestination(to, country);
      if (!isConfigured) return { sent: false, reason: "not_configured" };
      if (!destination) return { sent: false, reason: "invalid_destination" };

      const url = new URL(`${NALO_SMS_ENDPOINT}/${encodeURIComponent(normalizedPrefix)}/send-message/`);
      url.searchParams.set("key", normalizedAuthKey);
      url.searchParams.set("type", "0");
      url.searchParams.set("destination", destination);
      url.searchParams.set("dlr", "1");
      url.searchParams.set("source", normalizedSource);
      url.searchParams.set("message", String(message || "").trim());

      const response = await fetchImpl(url.toString(), {
        method: "GET",
        signal: AbortSignal.timeout(10000),
        headers: { Accept: "*/*" }
      });
      const detail = (await response.text()).trim();
      if (!response.ok) {
        throw new Error(`SMS provider returned ${response.status}: ${detail.slice(0, 300)}`);
      }
      if (!/^1701(?:\||$)/.test(detail)) {
        throw new Error(`SMS provider rejected the request: ${detail.slice(0, 300)}`);
      }

      return { sent: true, providerMessageId: detail.split("|")[2] || null };
    }
  };
}
