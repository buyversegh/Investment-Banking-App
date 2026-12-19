import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { validateAdminCustomerUpdate } from "../admin-account-management.js";
import { migrateAccountManagementSchema } from "../sqlite-migrations.js";

test("validates and normalizes administrator-edited customer details", () => {
  assert.deepEqual(
    validateAdminCustomerUpdate({
      fullName: "  Ama   Mensah ",
      phone: "+233 20 123 4567",
      country: "Ghana"
    }),
    {
      details: {
        fullName: "Ama Mensah",
        firstName: "Ama",
        lastName: "Mensah",
        phone: "+233 20 123 4567",
        country: "Ghana"
      }
    }
  );
  assert.deepEqual(
    validateAdminCustomerUpdate({ fullName: "Ama Mensah", phone: "", country: "Ghana" }).details.phone,
    ""
  );
});

test("rejects invalid administrator-edited customer details", () => {
  assert.ok(validateAdminCustomerUpdate({ fullName: "Ama", phone: "", country: "Ghana" }).error);
  assert.ok(validateAdminCustomerUpdate({ fullName: "Ama Mensah", phone: "abc", country: "Ghana" }).error);
  assert.ok(validateAdminCustomerUpdate({ fullName: "Ama Mensah", phone: "", country: "Atlantis" }).error);
});

test("adds active account status and the account action audit table to existing SQLite databases", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (id TEXT PRIMARY KEY, account_number TEXT NOT NULL);
      INSERT INTO users (id, account_number) VALUES ('admin', '100000000001'), ('customer', '100000000002');
    `);
    migrateAccountManagementSchema(database);
    migrateAccountManagementSchema(database);

    assert.equal(
      database.prepare("SELECT account_status FROM users WHERE id = 'customer'").get().account_status,
      "active"
    );
    database.prepare(
      `INSERT INTO admin_account_actions
        (id, admin_user_id, target_user_id, target_account_number, action_type, created_at)
       VALUES ('action-1', 'admin', 'customer', '100000000002', 'suspend', '2026-12-18T00:00:00.000Z')`
    ).run();
    database.prepare("DELETE FROM users WHERE id = 'customer'").run();
    assert.equal(
      database.prepare("SELECT target_user_id FROM admin_account_actions WHERE id = 'action-1'").get().target_user_id,
      null
    );
  } finally {
    database.close();
  }
});
