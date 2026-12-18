export const WITHDRAWAL_BANKS = [
  "GCB Bank",
  "Ecobank Ghana",
  "Absa Bank Ghana",
  "Fidelity Bank Ghana",
  "Stanbic Bank Ghana"
];

export const MOBILE_MONEY_NETWORKS = ["MTN MoMo", "Telecel Cash", "AT Money"];

const MINIMUM_AMOUNT = 1;
const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;

function invalidRequest(error) {
  return { status: 400, code: "invalid_withdrawal", error };
}

export function validateWithdrawalAttempt(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return invalidRequest("Enter the withdrawal details.");
  }

  const amount = typeof input.amount === "string" ? input.amount.trim() : "";
  if (!AMOUNT_PATTERN.test(amount) || Number(amount) < MINIMUM_AMOUNT
    || !["USD", "GHS"].includes(input.currency)) {
    return invalidRequest("Enter a valid withdrawal amount and currency.");
  }

  if (input.method === "bank") {
    if (!WITHDRAWAL_BANKS.includes(input.bank)) {
      return invalidRequest("Choose a valid bank.");
    }
    if (typeof input.accountNumber !== "string" || !input.accountNumber.trim()) {
      return {
        status: 422,
        code: "invalid_account_number",
        error: "Invalid account number. No withdrawal was made."
      };
    }
    return {
      status: 422,
      code: "invalid_account_number",
      error: "Invalid account number. No withdrawal was made."
    };
  }

  if (input.method === "mobile_money") {
    if (!MOBILE_MONEY_NETWORKS.includes(input.network)) {
      return invalidRequest("Choose a valid mobile money network.");
    }
    return {
      status: 422,
      code: "invalid_momo_number",
      error: "Invalid MoMo number. No withdrawal was made."
    };
  }

  return invalidRequest("Choose a supported withdrawal method.");
}
