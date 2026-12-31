import assert from "node:assert/strict";
import test from "node:test";
import { validateFinancialRequest } from "../financial-requests.js";

const user = {
  accountNumber: "100000000001",
  currency: "USD"
};
const transferDetails = {
  amount: "20.00",
  recipient: "100000000002",
  recipientName: "Recipient Customer",
  note: ""
};

test("validates the currency selected for a customer transfer", () => {
  assert.equal(
    validateFinancialRequest("transfer", { ...transferDetails, currency: "GHS" }, user).details.currency,
    "GHS"
  );
  assert.equal(
    validateFinancialRequest("transfer", { ...transferDetails, currency: "USD" }, user).details.currency,
    "USD"
  );
  assert.ok(validateFinancialRequest("transfer", { ...transferDetails, currency: "EUR" }, user).error);
});

test("uses the account currency for older customer transfer requests without a currency field", () => {
  assert.equal(
    validateFinancialRequest("transfer", transferDetails, user).details.currency,
    "USD"
  );
});
