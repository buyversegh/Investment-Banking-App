import assert from "node:assert/strict";
import test from "node:test";
import {
  adminAmountToUsdCents,
  createAdminLedgerPresentation,
  parseUsdAmountToCents,
  validateAdminLedgerInput
} from "../admin-ledger.js";

test("validates administrator deposits and transfers", () => {
  assert.deepEqual(
    validateAdminLedgerInput({
      type: "deposit",
      amount: "125.50",
      destinationAccountNumber: "100000000001",
      note: "  Monthly credit  "
    }),
    {
      action: {
        type: "deposit",
        amount: "125.50",
        amountCents: 12550,
        currency: "USD",
        note: "Monthly credit",
        sourceAccountNumber: null,
        destinationAccountNumber: "100000000001"
      }
    }
  );

  assert.deepEqual(
    validateAdminLedgerInput({
      type: "transfer",
      amount: "25",
      currency: "USD",
      sourceAccountNumber: "100000000001",
      destinationAccountNumber: "100000000002"
    }).action,
    {
      type: "transfer",
      amount: "25.00",
      amountCents: 2500,
      currency: "USD",
      note: "",
      sourceAccountNumber: "100000000001",
      destinationAccountNumber: "100000000002"
    }
  );
});

test("rejects malformed administrator ledger actions", () => {
  assert.ok(validateAdminLedgerInput({
    type: "transfer",
    amount: "10",
    sourceAccountNumber: "100000000001",
    destinationAccountNumber: "100000000001"
  }).error);
  assert.ok(validateAdminLedgerInput({
    type: "transfer",
    amount: "0.001",
    sourceAccountNumber: "100000000001",
    destinationAccountNumber: "100000000002"
  }).error);
  assert.ok(validateAdminLedgerInput({
    type: "transfer",
    amount: "10.00",
    currency: "EUR",
    sourceAccountNumber: "100000000001",
    destinationAccountNumber: "100000000002"
  }).error);
  assert.equal(parseUsdAmountToCents("90071992547409.92"), null);
  assert.equal(adminAmountToUsdCents("100.00", "GHS", 10), 1000);
  assert.equal(adminAmountToUsdCents("100.00", "USD"), 10000);
});

test("creates matching transaction wording and notifications for administrator transfers", () => {
  const presentation = createAdminLedgerPresentation({
    actionId: "12345678-1234-1234-1234-123456789abc",
    type: "transfer",
    amount: "25.00",
    currency: "USD",
    amountUsdCents: 2500,
    sourceUserId: "source",
    sourceAccountNumber: "100000000001",
    destinationUserId: "destination",
    destinationAccountNumber: "100000000002",
    adminUserId: "admin"
  });

  assert.equal(presentation.reference, "12345678");
  assert.match(presentation.debitDescription, /account .*0002/);
  assert.match(presentation.creditDescription, /account .*0001/);
  assert.equal(presentation.notifications.length, 3);
  assert.equal(presentation.notifications[0].userId, "source");
  assert.equal(presentation.notifications[1].userId, "destination");
  assert.equal(presentation.notifications[2].userId, "admin");
  assert.match(presentation.notifications[2].message, /Internal ledger update only/);
  assert.match(presentation.notifications[0].message, /^USD \$25\.00 was transferred/);
});

test("uses the chosen currency and amount in administrator credit alerts", () => {
  const presentation = createAdminLedgerPresentation({
    actionId: "12345678-1234-1234-1234-123456789abc",
    type: "deposit",
    amountUsdCents: 1000,
    amount: "100.00",
    currency: "GHS",
    destinationUserId: "destination",
    destinationAccountNumber: "100000000002",
    destinationBalanceUsdCents: 2000
  });

  assert.match(presentation.notifications[0].message, /Amount: GHS100\.00/);
  assert.match(presentation.notifications[0].message, /Current bal:USD \$20\.00/);
});

test("does not duplicate the administrator notification when they are an involved account", () => {
  const presentation = createAdminLedgerPresentation({
    actionId: "12345678-1234-1234-1234-123456789abc",
    type: "transfer",
    amountUsdCents: 2500,
    sourceUserId: "admin",
    sourceAccountNumber: "100000000001",
    destinationUserId: "destination",
    destinationAccountNumber: "100000000002",
    adminUserId: "admin"
  });

  assert.equal(presentation.notifications.length, 2);
});
