import { getUsdGhsRate } from "./exchange-rates.js";

export function formatCreditAlertBalance(currentBalanceUsdCents, balanceMatch, amountCurrency, usdGhsRate) {
  const canShowGhs = amountCurrency === "GHS" && Number.isFinite(usdGhsRate) && usdGhsRate > 0;
  if (Number.isSafeInteger(currentBalanceUsdCents)) {
    const balanceUsd = currentBalanceUsdCents / 100;
    const balanceGhs = balanceUsd * usdGhsRate;
    return canShowGhs && Number.isFinite(balanceGhs)
      ? `Current bal:~GHS${balanceGhs.toFixed(2)}`
      : `Current bal:USD $${balanceUsd.toFixed(2)}`;
  }
  if (!balanceMatch) return null;

  const existingCurrency = balanceMatch[1].toUpperCase().startsWith("USD") ? "USD" : "GHS";
  const existingAmount = Number(balanceMatch[2]);
  if (existingCurrency === "USD" && canShowGhs && Number.isFinite(existingAmount * usdGhsRate)) {
    return `Current bal:~GHS${(existingAmount * usdGhsRate).toFixed(2)}`;
  }
  return existingCurrency === "USD"
    ? `Current bal:USD $${balanceMatch[2]}`
    : `Current bal:GHS${balanceMatch[2]}`;
}

export async function getNotificationUsdGhsRate(notifications) {
  if (!notifications.some((notification) => /\bGHS\s*[0-9]/i.test(notification.message || ""))) return null;
  try {
    return (await getUsdGhsRate()).rate;
  } catch (error) {
    console.error("Could not retrieve the USD/GHS rate for notification balances; keeping balances in USD.", {
      message: error.message
    });
    return null;
  }
}
