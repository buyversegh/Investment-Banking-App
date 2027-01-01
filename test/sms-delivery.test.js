import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createSmsDelivery,
  createSmsNotificationMessage,
  normalizeSmsDestination
} from "../sms-delivery.js";
import { migrateNotificationSmsSchema } from "../sqlite-migrations.js";

test("normalizes Ghana phone numbers for Nalo SMS", () => {
  assert.equal(normalizeSmsDestination("024 123 4567", "Ghana"), "233241234567");
  assert.equal(normalizeSmsDestination("+233 24 123 4567", "Ghana"), "233241234567");
  assert.equal(normalizeSmsDestination("241234567", "Ghana"), "241234567");
  assert.equal(normalizeSmsDestination("abc", "Ghana"), null);
});

test("sends an SMS with the Nalo authentication-key API", async () => {
  let requestUrl;
  let requestOptions;
  const delivery = createSmsDelivery({
    authKey: "test-key",
    usernamePrefix: "Resl_Nalo",
    source: "GITB",
    fetchImpl: async (url, options) => {
      requestUrl = String(url);
      requestOptions = options;
      return { ok: true, text: async () => "1701|233241234567|api-message-id" };
    }
  });

  const result = await delivery.send({
    to: "0241234567",
    country: "Ghana",
    message: "GITB: USD $32.00 was credited. Reference 6D2A88B5"
  });

  assert.equal(result.sent, true);
  assert.equal(result.providerMessageId, "api-message-id");
  assert.equal(requestOptions.headers.Accept, "*/*");
  assert.match(requestUrl, /key=test-key/);
  assert.match(requestUrl, /destination=233241234567/);
  assert.match(requestUrl, /source=GITB/);
});

test("omits administrator attribution from admin-ledger SMS but preserves other wording", () => {
  assert.equal(
    createSmsNotificationMessage({
      title: "Account credited",
      message: "Your in-app account was credited with USD $76.00 by the GITB administrator. Reference 7412B634. Internal ledger update only.",
      relatedType: "admin_ledger_action"
    }),
    "GITB: Account credited. Your in-app account was credited with USD $76.00. Reference 7412B634. Internal ledger update only."
  );
  assert.equal(
    createSmsNotificationMessage({
      title: "Transfer received",
      message: "You received USD $76.00 from account ending 1234. Reference 7412B634. Internal ledger update only.",
      relatedType: "financial_request"
    }),
    "GITB: Transfer received. You received USD $76.00 from account ending 1234. Reference 7412B634. Internal ledger update only."
  );
});

test("formats administrator credits as credit alerts", () => {
  assert.equal(
    createSmsNotificationMessage({
      title: "Account credited",
      message: "Your in-app account was credited with USD $76.00 by the GITB administrator. Reference 7412B634. Internal ledger update only.",
      relatedType: "admin_ledger_action",
      accountNumber: "210000000017",
      createdAt: "2026-12-21T16:50:05.000Z",
      narration: "INSTANT TRANSFER IFO Gift",
      currentBalanceUsdCents: 19045
    }),
    "Credit Alert, Amount: USD $76.00, Acct Num: 2100xxxxxx17, Date: 21-12-2026 16:50:05, Narration: E-Transfer, Current bal:USD $190.45"
  );
});

test("removes admin attribution and legacy prefixes from credit alert SMS", () => {
  assert.equal(
    createSmsNotificationMessage({
      title: "Account credited",
      message: "GITB: Account credited. Credit Alert, Amount: GHS25.00, Acct Num: 1001xxxxxx82, Date: 23-12-2026 11:48:01, Narration: ADMIN CREDIT",
      relatedType: "admin_ledger_action",
      accountNumber: "100100000082",
      createdAt: "2026-12-23T11:48:01.000Z",
      currentBalanceUsdCents: 19045
    }),
    "Credit Alert, Amount: GHS25.00, Acct Num: 1001xxxxxx82, Date: 23-12-2026 11:48:01, Narration: E-Transfer, Current bal:USD $190.45"
  );
});

test("keeps the selected currency in customer transfer credit alert SMS", () => {
  assert.equal(
    createSmsNotificationMessage({
      title: "Transfer received",
      message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00, Narration: E-Transfer, Current bal:USD $20.00",
      relatedType: "financial_request"
    }),
    "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00, Narration: E-Transfer, Current bal:USD $20.00"
  );
});

test("shows GHS-equivalent balances for GHS credits without changing USD alerts", () => {
  const common = {
    title: "Transfer received",
    relatedType: "financial_request",
    currentBalanceUsdCents: 2000,
    usdGhsRate: 10
  };
  const ghsAlert = createSmsNotificationMessage({
    ...common,
    message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00"
  });
  const usdAlert = createSmsNotificationMessage({
    ...common,
    message: "Credit Alert, Amount: USD $10.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00"
  });

  assert.match(ghsAlert, /Amount: GHS100\.00/);
  assert.match(ghsAlert, /Current bal:~GHS200\.00/);
  assert.match(usdAlert, /Amount: USD \$10\.00/);
  assert.match(usdAlert, /Current bal:USD \$20\.00/);
});

test("keeps the USD balance in SMS when the GHS reference rate is unavailable", () => {
  const message = createSmsNotificationMessage({
    title: "Transfer received",
    message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00",
    relatedType: "financial_request",
    currentBalanceUsdCents: 2000
  });

  assert.match(message, /Current bal:USD \$20\.00/);
});

test("marks existing notifications as ineligible for SMS backfill", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
      INSERT INTO notifications (id, created_at)
      VALUES ('old', '2026-12-20T00:00:00.000Z');
    `);

    migrateNotificationSmsSchema(database);
    database.prepare("INSERT INTO notifications (id, created_at) VALUES (?, ?)")
      .run("new", "2026-12-22T00:00:00.000Z");

    assert.equal(
      database.prepare("SELECT sms_attempted_at FROM notifications WHERE id = 'old'").get().sms_attempted_at,
      "2026-12-20T00:00:00.000Z"
    );
    assert.equal(
      database.prepare("SELECT sms_attempted_at FROM notifications WHERE id = 'new'").get().sms_attempted_at,
      null
    );
  } finally {
    database.close();
  }
});
