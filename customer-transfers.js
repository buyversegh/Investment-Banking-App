import { randomUUID } from "node:crypto";

const MAX_SAFE_BALANCE = Number.MAX_SAFE_INTEGER;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class CustomerTransferError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function transferAmountToUsdCents(amount, currency, usdGhsRate) {
  if (typeof amount !== "string" || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ""] = amount.split(".");
  const enteredCents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (enteredCents < 100n || enteredCents > BigInt(MAX_SAFE_BALANCE)) return null;
  if (currency === "USD") return Number(enteredCents);
  if (currency !== "GHS" || !Number.isFinite(usdGhsRate) || usdGhsRate <= 0) return null;

  const rateParts = String(usdGhsRate).match(/^(\d+)(?:\.(\d+))?$/);
  if (!rateParts) return null;
  const rateFraction = rateParts[2] || "";
  const rateUnits = BigInt(`${rateParts[1]}${rateFraction}`);
  if (rateUnits <= 0n) return null;
  const rateScale = 10n ** BigInt(rateFraction.length);
  const usdCents = (enteredCents * rateScale + rateUnits / 2n) / rateUnits;
  return usdCents > 0n && usdCents <= BigInt(MAX_SAFE_BALANCE) ? Number(usdCents) : null;
}

function normalizedName(value) {
  return typeof value === "string"
    ? value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en")
    : "";
}

function requestFromRow(row) {
  return {
    id: row.id,
    reference: row.reference,
    request_type: row.request_type,
    details: JSON.parse(row.details),
    status: row.status,
    created_at: row.created_at
  };
}

function detailsMatch(existing, submitted) {
  return existing.amount === submitted.amount
    && existing.currency === submitted.currency
    && existing.recipientAccountNumber === submitted.recipientAccountNumber
    && normalizedName(existing.recipientName) === normalizedName(submitted.recipientName)
    && (existing.note || "") === (submitted.note || "");
}

function formatUsdAmount(amountUsdCents) {
  return (amountUsdCents / 100).toFixed(2);
}

function formatTransferAmount(amount, currency) {
  const [whole, fraction = ""] = String(amount).split(".");
  const formattedAmount = `${whole}.${fraction.padEnd(2, "0").slice(0, 2)}`;
  return currency === "USD" ? `USD $${formattedAmount}` : `GHS${formattedAmount}`;
}

function maskCustomerAccountNumber(accountNumber) {
  const digits = String(accountNumber || "").replace(/\D/g, "");
  if (digits.length < 6) return digits ? `${digits.slice(0, 2)}****${digits.slice(-2)}` : "********";
  return `${digits.slice(0, 4)}${"x".repeat(digits.length - 6)}${digits.slice(-2)}`;
}

function formatCustomerCreditDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (number) => String(number).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function applySqliteCustomerTransfer(database, {
  requestId,
  reference,
  senderId,
  recipientAccountNumber,
  recipientName,
  amountUsdCents,
  details,
  createdAt = new Date().toISOString(),
  createId = randomUUID
}) {
  if (!REQUEST_ID_PATTERN.test(requestId || "")) {
    throw new CustomerTransferError("invalid_request_id", "Refresh the transfer form and try again.");
  }
  if (!Number.isSafeInteger(amountUsdCents) || amountUsdCents <= 0) {
    throw new CustomerTransferError("invalid_amount", "Enter a valid transfer amount.");
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const existing = database.prepare(
      "SELECT id, reference, user_id, request_type, details, status, created_at FROM financial_requests WHERE id = ?"
    ).get(requestId);
    if (existing) {
      const sender = database.prepare("SELECT balance_usd_cents FROM users WHERE id = ?").get(senderId);
      if (existing.user_id !== senderId || existing.request_type !== "transfer"
        || existing.status !== "completed" || !detailsMatch(JSON.parse(existing.details), details)) {
        throw new CustomerTransferError("idempotency_conflict", "This transfer was already submitted with different details.");
      }
      if (!sender) throw new CustomerTransferError("account_not_found", "The sending account could not be found.");
      database.exec("COMMIT");
      return {
        request: requestFromRow(existing),
        balanceUsdCents: sender.balance_usd_cents,
        replayed: true
      };
    }

    if (!/^\d{12}$/.test(recipientAccountNumber || "")) {
      throw new CustomerTransferError("account_not_found", "The recipient account could not be found.");
    }

    const sender = database.prepare(
      "SELECT id, account_number, full_name, balance_usd_cents FROM users WHERE id = ?"
    ).get(senderId);
    if (!sender) throw new CustomerTransferError("account_not_found", "The sending account could not be found.");

    const recipient = database.prepare(
      "SELECT id, account_number, full_name, balance_usd_cents FROM users WHERE account_number = ?"
    ).get(recipientAccountNumber);
    if (!recipient) throw new CustomerTransferError("account_not_found", "The recipient account could not be found.");
    if (recipient.id === sender.id) {
      throw new CustomerTransferError("self_transfer", "Choose an account other than your own.");
    }
    if (normalizedName(recipient.full_name) !== normalizedName(recipientName)) {
      throw new CustomerTransferError("recipient_name_mismatch", "The recipient name does not match that account.");
    }
    if (sender.balance_usd_cents < amountUsdCents) {
      throw new CustomerTransferError("insufficient_funds", "Your balance is too low for this transfer.");
    }
    if (recipient.balance_usd_cents > MAX_SAFE_BALANCE - amountUsdCents) {
      throw new CustomerTransferError("balance_limit", "This transfer would exceed the recipient's supported balance limit.");
    }

    const senderLastFour = sender.account_number.slice(-4);
    const recipientLastFour = recipient.account_number.slice(-4);
    const senderBalanceUsdCents = sender.balance_usd_cents - amountUsdCents;
    const recipientBalanceUsdCents = recipient.balance_usd_cents + amountUsdCents;

    database.prepare(
      "UPDATE users SET balance_usd_cents = ? WHERE id = ?"
    ).run(senderBalanceUsdCents, sender.id);
    database.prepare(
      "UPDATE users SET balance_usd_cents = ? WHERE id = ?"
    ).run(recipientBalanceUsdCents, recipient.id);

    database.prepare(
      `INSERT INTO transactions (id, user_id, description, direction, amount_usd_cents, status, created_at)
       VALUES (?, ?, ?, 'out', ?, 'completed', ?)`
    ).run(
      createId(),
      sender.id,
      `Transfer to account ••••${recipientLastFour} · Ref ${reference}`,
      amountUsdCents,
      createdAt
    );
    database.prepare(
      `INSERT INTO transactions (id, user_id, description, direction, amount_usd_cents, status, created_at)
       VALUES (?, ?, ?, 'in', ?, 'completed', ?)`
    ).run(
      createId(),
      recipient.id,
      `Transfer from account ••••${senderLastFour} · Ref ${reference}`,
      amountUsdCents,
      createdAt
    );

    const completedDetails = {
      ...details,
      recipientName: recipient.full_name,
      amountUsdCents
    };
    database.prepare(
      `INSERT INTO financial_requests (id, reference, user_id, request_type, details, status, created_at)
       VALUES (?, ?, ?, 'transfer', ?, 'completed', ?)`
    ).run(requestId, reference, sender.id, JSON.stringify(completedDetails), createdAt);

    const insertNotification = database.prepare(
      `INSERT INTO notifications (
        id, user_id, event_type, title, message, related_type, related_id, created_at
      ) VALUES (?, ?, 'request_status', ?, ?, 'financial_request', ?, ?)`
    );
    insertNotification.run(
      createId(),
      sender.id,
      "Transfer sent",
      `${formatTransferAmount(details.amount, details.currency)} was sent to account ending ${recipientLastFour}. Your in-app balance was updated. Reference ${reference}.`,
      requestId,
      createdAt
    );
    insertNotification.run(
      createId(),
      recipient.id,
      "Transfer received",
      [
        "Credit Alert",
        `Amount: ${formatTransferAmount(details.amount, details.currency)}`,
        `Acct Num: ${maskCustomerAccountNumber(recipient.account_number)}`,
        `Date: ${formatCustomerCreditDate(createdAt)}`,
        "Narration: E-Transfer"
      ].join(", ") + `, Current bal:USD $${formatUsdAmount(recipientBalanceUsdCents)}`,
      requestId,
      createdAt
    );

    database.exec("COMMIT");
    return {
      request: {
        id: requestId,
        reference,
        request_type: "transfer",
        details: completedDetails,
        status: "completed",
        created_at: createdAt
      },
      balanceUsdCents: senderBalanceUsdCents,
      replayed: false
    };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
