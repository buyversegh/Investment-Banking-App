import assert from "node:assert/strict";
import test from "node:test";
import { notificationDisplayMessage, transactionDisplayLabel } from "../transaction-labels.js";
import {
  cleanEmailText,
  createEmailDelivery,
  createNotificationEmail
} from "../email-delivery.js";

test("cleans legacy transfer wording from notifications", () => {
  assert.equal(
    notificationDisplayMessage("A simulated transfer was received from account ending 6082."),
    "A transfer was received from account ending 6082."
  );
  assert.equal(
    notificationDisplayMessage("Your simulated in-app balance was updated."),
    "Your in-app balance was updated."
  );
});

test("cleans simulated wording from email text", () => {
  assert.equal(
    cleanEmailText("29.8 USD was sent to account ending 6082. Your simulated in-app balance was updated. Reference GITB-RQ-E1D041BF99"),
    "29.8 USD was sent to account ending 6082. Your in-app balance was updated. Reference GITB-RQ-E1D041BF99"
  );
});

test("formats USD notification amounts to cents without floating-point zeros", () => {
  assert.equal(
    cleanEmailText("Your account was credited with USD $32.0000000000000000. Reference 6D2A88B5."),
    "Your account was credited with USD $32.00. Reference 6D2A88B5."
  );
  assert.equal(
    cleanEmailText("USD $32.0100000000000000 was sent."),
    "USD $32.01 was sent."
  );
});

test("formats administrator credit alerts as credit alert email text", () => {
  const notificationEmail = createNotificationEmail({
    title: "Account credited",
    message: "Your in-app account was credited with USD $18.00 by the GITB administrator. Reference A7AD7F21. Internal ledger update only.",
    relatedType: "admin_ledger_action",
    accountNumber: "210000000017",
    createdAt: "2026-12-21T16:50:05.000Z",
    narration: "INSTANT TRANSFER IFO Gift",
    currentBalanceUsdCents: 19045
  });

  assert.equal(
    notificationEmail.text,
    "Credit Alert, Amount: USD $18.00, Acct Num: 2100xxxxxx17, Date: 21-12-2026 16:50:05, Narration: E-Transfer, Current bal:USD $190.45"
  );
});

test("sends a plain-text notification email with normalized amount and reference", async () => {
  const notificationEmail = createNotificationEmail({
    title: "Account credited",
    message: "Your in-app account was credited with USD $32.0000000000000000. Reference 6D2A88B5. Internal ledger update only."
  });
  let requestBody;
  const delivery = createEmailDelivery({
    apiKey: "test-key",
    from: "GITB Notifications <notifications@example.com>",
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return { ok: true };
    }
  });

  await delivery.send({
    to: "customer@example.com",
    subject: "Account credited",
    ...notificationEmail
  });

  assert.match(requestBody.text, /USD \$32\.00/);
  assert.match(requestBody.text, /6D2A88B5/);
  assert.match(requestBody.text, /in-app account balance/i);
  assert.doesNotMatch(requestBody.text, /GITB administrator|Internal ledger update only/i);
  assert.doesNotMatch(requestBody.text, /https:\/\/gitbglobal\.com|password|verification codes/i);
  assert.equal(Object.prototype.hasOwnProperty.call(requestBody, "html"), false);
});

test("cleans legacy wording from transfer transaction descriptions", () => {
  assert.equal(
    transactionDisplayLabel("Simulated customer transfer from account ••••6082"),
    "Transfer from account ••••6082"
  );
  assert.equal(
    transactionDisplayLabel("Transfer to account ••••1234"),
    "Transfer to account ••••1234"
  );
});
