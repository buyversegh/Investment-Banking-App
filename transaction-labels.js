export function transactionDisplayLabel(description) {
  if (description === "Simulated admin deposit") {
    return "Credit from GITB administrator";
  }
  return description.replace(
    /^Simulated admin transfer (from|to) account /,
    "Transfer $1 account "
  );
}
