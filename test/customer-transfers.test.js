import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  applySqliteCustomerTransfer,
  transferAmountToUsdCents
} from "../customer-transfers.js";
import { migrateCompletedFinancialRequestsSchema } from "../sqlite-migrations.js";

const requestId = "72f18b77-3e19-4e31-8a11-189ee8b7b861";

function createDatabase({ senderBalance = 25000, recipientBalance = 1000 } = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      account_number TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      balance_usd_cents INTEGER NOT NULL
    );
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      description TEXT NOT NULL,
      direction TEXT NOT NULL,
      amount_usd_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE financial_requests (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      request_type TEXT NOT NULL,
      details TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      related_type TEXT NOT NULL,
      related_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO users (id, account_number, full_name, balance_usd_cents)
    VALUES ('sender', '100000000001', 'Sender Customer', ${senderBalance}),
           ('recipient', '100000000002', 'Recipient Customer', ${recipientBalance});
  `);
  return database;
}

function transferOptions(overrides = {}) {
  return {
    requestId,
    reference: "GITB-RQ-ABC123",
    senderId: "sender",
    recipientAccountNumber: "100000000002",
    recipientName: "Recipient Customer",
    amountUsdCents: 5000,
    details: {
      amount: "50.00",
      currency: "USD",
      recipientAccountNumber: "100000000002",
      recipientName: "Recipient Customer",
      note: "Shared expenses",
      amountUsdCents: 5000,
      exchangeRate: null,
      exchangeRateDate: null
    },
    createdAt: "2026-12-16T12:00:00.000Z",
    createId: (() => {
      let counter = 0;
      return () => `generated-${++counter}`;
    })(),
    ...overrides
  };
}

test("converts USD and GHS amounts to safe USD cents", () => {
  assert.equal(transferAmountToUsdCents("12.34", "USD"), 1234);
  assert.equal(transferAmountToUsdCents("100.00", "GHS", 10), 1000);
  assert.equal(transferAmountToUsdCents("1.00", "GHS", 8), 13);
  assert.equal(transferAmountToUsdCents("0.99", "USD"), null);
  assert.equal(transferAmountToUsdCents("10.001", "USD"), null);
  assert.equal(transferAmountToUsdCents("10.00", "GHS", null), null);
});

test("completes one transfer atomically for both accounts and histories", () => {
  const database = createDatabase();
  try {
    const result = applySqliteCustomerTransfer(database, transferOptions());

    assert.equal(result.request.status, "completed");
    assert.equal(result.balanceUsdCents, 20000);
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'sender'").get().balance_usd_cents, 20000);
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'recipient'").get().balance_usd_cents, 6000);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM transactions").get().count, 2);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 2);
    assert.equal(database.prepare("SELECT status FROM financial_requests WHERE id = ?").get(requestId).status, "completed");
    const received = database.prepare(
      "SELECT title, message FROM notifications WHERE user_id = 'recipient'"
    ).get();
    assert.equal(received.title, "Transfer received");
    assert.match(received.message, /^Credit Alert, Amount: USD \$50\.00,/);
    assert.match(received.message, /Acct Num: 1000xxxxxx02/);
    assert.match(received.message, /Date: 16-12-2026 12:00:00/);
    assert.match(received.message, /Narration: E-Transfer/);
    assert.match(received.message, /Current bal:USD \$60\.00/);
  } finally {
    database.close();
  }
});

test("keeps the selected GHS amount in customer transfer notifications", () => {
  const database = createDatabase();
  try {
    const options = transferOptions({
      amountUsdCents: 1000,
      details: {
        ...transferOptions().details,
        amount: "100.00",
        currency: "GHS",
        amountUsdCents: 1000,
        exchangeRate: 10
      }
    });
    applySqliteCustomerTransfer(database, options);

    const senderMessage = database.prepare(
      "SELECT message FROM notifications WHERE user_id = 'sender'"
    ).get().message;
    const recipientMessage = database.prepare(
      "SELECT message FROM notifications WHERE user_id = 'recipient'"
    ).get().message;
    assert.match(senderMessage, /^GHS100\.00 was sent/);
    assert.match(recipientMessage, /^Credit Alert, Amount: GHS100\.00,/);
    assert.match(recipientMessage, /Current bal:USD \$20\.00/);
  } finally {
    database.close();
  }
});

test("rejects insufficient funds without changing balances or creating records", () => {
  const database = createDatabase({ senderBalance: 4999 });
  try {
    assert.throws(
      () => applySqliteCustomerTransfer(database, transferOptions()),
      (error) => error.code === "insufficient_funds"
    );
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'sender'").get().balance_usd_cents, 4999);
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'recipient'").get().balance_usd_cents, 1000);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM transactions").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM financial_requests").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM notifications").get().count, 0);
  } finally {
    database.close();
  }
});

test("rejects a recipient name mismatch without changing balances", () => {
  const database = createDatabase();
  try {
    assert.throws(
      () => applySqliteCustomerTransfer(database, transferOptions({ recipientName: "Someone Else" })),
      (error) => error.code === "recipient_name_mismatch"
    );
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'sender'").get().balance_usd_cents, 25000);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM transactions").get().count, 0);
  } finally {
    database.close();
  }
});

test("rejects transfers to the sending account", () => {
  const database = createDatabase();
  try {
    assert.throws(
      () => applySqliteCustomerTransfer(database, transferOptions({
        recipientAccountNumber: "100000000001",
        recipientName: "Sender Customer",
        details: {
          ...transferOptions().details,
          recipientAccountNumber: "100000000001",
          recipientName: "Sender Customer"
        }
      })),
      (error) => error.code === "self_transfer"
    );
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM transactions").get().count, 0);
  } finally {
    database.close();
  }
});

test("replays the same transfer idempotently without double-debiting", () => {
  const database = createDatabase();
  try {
    const options = transferOptions();
    const first = applySqliteCustomerTransfer(database, options);
    const replay = applySqliteCustomerTransfer(database, options);

    assert.equal(first.replayed, false);
    assert.equal(replay.replayed, true);
    assert.equal(replay.request.reference, first.request.reference);
    assert.throws(
      () => applySqliteCustomerTransfer(database, transferOptions({
        amountUsdCents: 5100,
        details: { ...transferOptions().details, amount: "51.00", amountUsdCents: 5100 }
      })),
      (error) => error.code === "idempotency_conflict"
    );
    assert.equal(database.prepare("SELECT balance_usd_cents FROM users WHERE id = 'sender'").get().balance_usd_cents, 20000);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM transactions").get().count, 2);
  } finally {
    database.close();
  }
});

test("migrates existing SQLite financial requests to allow completed transfers", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE financial_requests (
        id TEXT PRIMARY KEY,
        reference TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_type TEXT NOT NULL CHECK (request_type IN ('transfer', 'deposit', 'bills', 'loans')),
        details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'under_review', 'approved', 'rejected', 'cancelled')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX financial_requests_user_date_idx ON financial_requests(user_id, created_at);
      INSERT INTO users (id) VALUES ('sender');
      INSERT INTO financial_requests (id, reference, user_id, request_type, details, status, created_at)
      VALUES ('old-request', 'OLD-1', 'sender', 'transfer', '{}', 'pending', '2026-12-15T00:00:00.000Z');
    `);

    migrateCompletedFinancialRequestsSchema(database);
    database.prepare(
      `INSERT INTO financial_requests (id, reference, user_id, request_type, details, status, created_at)
       VALUES ('new-request', 'NEW-1', 'sender', 'transfer', '{}', 'completed', '2026-12-16T00:00:00.000Z')`
    ).run();

    assert.equal(database.prepare("SELECT status FROM financial_requests WHERE id = 'old-request'").get().status, "pending");
    assert.equal(database.prepare("SELECT status FROM financial_requests WHERE id = 'new-request'").get().status, "completed");
  } finally {
    database.close();
  }
});
