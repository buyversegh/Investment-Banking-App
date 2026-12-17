import assert from "node:assert/strict";
import test from "node:test";
import { notificationDisplayMessage, transactionDisplayLabel } from "../transaction-labels.js";
import { cleanEmailText } from "../email-delivery.js";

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
