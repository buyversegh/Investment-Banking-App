const DEPOSIT_METHODS = new Set(["Bank transfer", "Debit card", "Visit a branch"]);
const BILL_CATEGORIES = new Set(["Electricity", "Internet", "Television", "Airtime", "Water"]);
const LOAN_TYPES = new Set(["Personal loan", "Business loan", "Salary advance"]);

function text(value, minLength, maxLength) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length >= minLength && normalized.length <= maxLength ? normalized : null;
}

function amount(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const normalized = value.trim();
  return Number(normalized) >= 1 ? normalized : null;
}

export function validateFinancialRequest(requestType, input, user) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Enter the required request details." };
  }
  const requestAmount = amount(input.amount);
  if (!requestAmount) {
    return { error: "Enter an amount of at least 1 with no more than 2 decimal places." };
  }

  if (requestType === "transfer") {
    const currency = input.currency === undefined ? user.currency : input.currency;
    if (currency !== "USD" && currency !== "GHS") {
      return { error: "Choose USD or GHS for this transfer." };
    }
    const recipientAccountNumber = text(input.recipient, 12, 12);
    const recipientName = text(input.recipientName, 2, 100);
    const note = typeof input.note === "string" ? input.note.trim() : "";
    if (!recipientAccountNumber || !/^\d{12}$/.test(recipientAccountNumber) || !recipientName || note.length > 500) {
      return { error: "Check the recipient account number, recipient name, and note." };
    }
    if (recipientAccountNumber === user.accountNumber) {
      return { error: "Choose an account other than your own." };
    }
    return { details: { amount: requestAmount, currency, recipientAccountNumber, recipientName, note } };
  }

  const common = { amount: requestAmount, currency: user.currency };
  if (requestType === "deposit") {
    if (!DEPOSIT_METHODS.has(input.method)) return { error: "Choose a valid deposit method." };
    return { details: { ...common, method: input.method } };
  }

  if (requestType === "bills") {
    const provider = text(input.provider, 2, 100);
    const customerId = text(input.customerId, 2, 100);
    if (!BILL_CATEGORIES.has(input.category) || !provider || !customerId) {
      return { error: "Check the bill category, provider, and customer reference." };
    }
    return { details: { ...common, category: input.category, provider, customerId } };
  }

  if (requestType === "loans") {
    const term = text(input.term, 2, 40);
    if (!LOAN_TYPES.has(input.loanType) || !term) {
      return { error: "Choose a loan type and enter a repayment period." };
    }
    return { details: { ...common, loanType: input.loanType, term } };
  }

  return { error: "Choose a supported request type." };
}

export function canCancelFinancialRequest(status) {
  return status === "pending";
}
