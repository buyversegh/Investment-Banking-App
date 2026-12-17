export function transactionDisplayLabel(description) {
  if (description === "Simulated admin deposit" || description === "Admin deposit") {
    return "Credit from GITB administrator";
  }
  return description.replace(
    /^(?:Simulated )?(?:admin|customer )?transfer (from|to) account /i,
    "Transfer $1 account "
  );
}

export function notificationDisplayMessage(message) {
  return String(message || "")
    .replace(/\bsimulated\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
}
