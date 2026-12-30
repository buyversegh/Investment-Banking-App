export function parseUsdAmountToCents(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (whole.length > 14) return null;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (cents <= 0n || cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(cents);
}

export function maskAccountNumber(accountNumber) {
  const digits = String(accountNumber || "").replace(/\D/g, "");
  if (digits.length < 6) return digits ? `${digits.slice(0, 2)}****${digits.slice(-2)}` : "********";
  return `${digits.slice(0, 4)}${"x".repeat(digits.length - 6)}${digits.slice(-2)}`;
}

export function formatCreditAlertDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (number) => String(number).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function validateAdminLedgerInput(input) {
  const type = input?.type;
  const amountUsdCents = parseUsdAmountToCents(input?.amount);
  const note = typeof input?.note === "string" ? input.note.trim() : "";
  const sourceAccountNumber = typeof input?.sourceAccountNumber === "string"
    ? input.sourceAccountNumber.trim()
    : "";
  const destinationAccountNumber = typeof input?.destinationAccountNumber === "string"
    ? input.destinationAccountNumber.trim()
    : "";

  if (type !== "deposit" && type !== "transfer") {
    return { error: "Choose a deposit or transfer operation." };
  }
  if (amountUsdCents === null) {
    return { error: "Enter a positive USD amount with no more than two decimal places." };
  }
  if (!/^\d{12}$/.test(destinationAccountNumber)) {
    return { error: "Enter a valid 12-digit destination account number." };
  }
  if (type === "transfer" && !/^\d{12}$/.test(sourceAccountNumber)) {
    return { error: "Enter a valid 12-digit source account number." };
  }
  if (type === "transfer" && sourceAccountNumber === destinationAccountNumber) {
    return { error: "Choose different source and destination accounts." };
  }
  if (note.length > 200) {
    return { error: "The audit note must be no more than 200 characters." };
  }

  return {
    action: {
      type,
      amountUsdCents,
      note,
      sourceAccountNumber: type === "transfer" ? sourceAccountNumber : null,
      destinationAccountNumber
    }
  };
}

export function createAdminLedgerPresentation({
  actionId,
  type,
  amountUsdCents,
  note = "",
  sourceUserId,
  sourceAccountNumber,
  destinationUserId,
  destinationAccountNumber,
  adminUserId,
  createdAt,
  destinationBalanceUsdCents = null
}) {
  const reference = actionId.replaceAll("-", "").slice(0, 8).toUpperCase();
  const amount = (amountUsdCents / 100).toFixed(2);
  const currentBalance = Number.isSafeInteger(destinationBalanceUsdCents)
    ? `, Current bal:GHS${(destinationBalanceUsdCents / 100).toFixed(2)}`
    : "";
  const destinationLastFour = destinationAccountNumber.slice(-4);
  const creditDescription = type === "deposit"
    ? `Credit from GITB administrator · Ref ${reference}`
    : `Transfer from account ••••${sourceAccountNumber.slice(-4)} · Ref ${reference}`;
  const notifications = type === "deposit"
    ? [{
        userId: destinationUserId,
        title: "Account credited",
        message: [
          "Credit Alert",
          `Amount: GHS${amount}`,
          `Acct Num: ${maskAccountNumber(destinationAccountNumber)}`,
          `Date: ${formatCreditAlertDate(createdAt)}`,
          "Narration: E-Transfer"
        ].join(", ") + currentBalance
      }]
    : [
        {
          userId: sourceUserId,
          title: "Transfer sent",
          message: `USD $${amount} was transferred to account ending ${destinationLastFour}. Reference ${reference}. Internal ledger update only.`
        },
        {
          userId: destinationUserId,
          title: "Transfer received",
          message: `You received USD $${amount} from account ending ${sourceAccountNumber.slice(-4)}. Reference ${reference}. Internal ledger update only.`
        }
      ];
  if (adminUserId && adminUserId !== sourceUserId && adminUserId !== destinationUserId) {
    notifications.push({
      userId: adminUserId,
      title: type === "deposit" ? "Administrator deposit recorded" : "Administrator transfer recorded",
      message: type === "deposit"
        ? `You credited USD $${amount} to account ending ${destinationLastFour}. Reference ${reference}. Internal ledger update only.`
        : `You transferred USD $${amount} from account ending ${sourceAccountNumber.slice(-4)} to account ending ${destinationLastFour}. Reference ${reference}. Internal ledger update only.`
    });
  }

  return {
    reference,
    debitDescription: type === "transfer"
      ? `Transfer to account ••••${destinationLastFour} · Ref ${reference}`
      : null,
    creditDescription,
    notifications: notifications.map((notification) => ({
      ...notification,
      relatedType: "admin_ledger_action",
      relatedId: actionId
    }))
  };
}
