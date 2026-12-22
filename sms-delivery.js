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

export function createSmsNotificationMessage({ title, message, relatedType }) {
  const formattedMessage = relatedType === "admin_ledger_action"
    ? message.replace(" by the GITB administrator", "")
    : message;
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
