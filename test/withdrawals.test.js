import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_MONEY_NETWORKS,
  validateWithdrawalAttempt,
  WITHDRAWAL_BANKS
} from "../withdrawals.js";

test("offers five banks and rejects each bank withdrawal without moving money", () => {
  assert.equal(WITHDRAWAL_BANKS.length, 5);
  for (const bank of WITHDRAWAL_BANKS) {
    assert.deepEqual(
      validateWithdrawalAttempt({
        method: "bank",
        amount: "20.00",
        currency: "GHS",
        bank,
        accountNumber: "1234567890"
      }),
      {
        status: 422,
        code: "invalid_account_number",
        error: "Invalid account number. No withdrawal was made."
      }
    );
  }
});

test("rejects mobile money withdrawals with the requested invalid MoMo message", () => {
  for (const network of MOBILE_MONEY_NETWORKS) {
    assert.deepEqual(
      validateWithdrawalAttempt({
        method: "mobile_money",
        amount: "20.00",
        currency: "GHS",
        network,
        momoNumber: "0240000000"
      }),
      {
        status: 422,
        code: "invalid_momo_number",
        error: "Invalid MoMo number. No withdrawal was made."
      }
    );
  }
});

test("rejects malformed or unsupported withdrawal requests", () => {
  assert.equal(validateWithdrawalAttempt(null).status, 400);
  assert.equal(validateWithdrawalAttempt({ method: "cash" }).code, "invalid_withdrawal");
  assert.equal(
    validateWithdrawalAttempt({
      method: "bank",
      amount: "20.00",
      currency: "GHS",
      bank: "Unknown bank",
      accountNumber: "1234567890"
    }).status,
    400
  );
  assert.equal(
    validateWithdrawalAttempt({
      method: "mobile_money",
      amount: "20.00",
      currency: "GHS",
      network: "Unknown network",
      momoNumber: "0240000000"
    }).status,
    400
  );
});
