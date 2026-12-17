import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getGhanaCardLastFour } from "../ghana-card.js";
import { migrateGhanaCardLastFourSchema } from "../sqlite-migrations.js";

test("validates Ghana Card format and extracts only the final four digits", () => {
  assert.equal(getGhanaCardLastFour("GHA-123456789-0"), "7890");
  assert.equal(getGhanaCardLastFour(" gha-123456789-0 "), "7890");
  assert.equal(getGhanaCardLastFour("GHA-12345678-0"), null);
  assert.equal(getGhanaCardLastFour("1234567890"), null);
  assert.equal(getGhanaCardLastFour(null), null);
});

test("adds a nullable last-four column without changing existing SQLite users", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT NOT NULL);
      INSERT INTO users (id, full_name) VALUES ('existing', 'Existing Customer');
    `);

    migrateGhanaCardLastFourSchema(database);
    migrateGhanaCardLastFourSchema(database);
    database.prepare("INSERT INTO users (id, full_name, ghana_card_last4) VALUES (?, ?, ?)")
      .run("new", "New Customer", "7890");

    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'existing'").get().ghana_card_last4, null);
    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'new'").get().ghana_card_last4, "7890");
    assert.throws(
      () => database.prepare("INSERT INTO users (id, full_name, ghana_card_last4) VALUES (?, ?, ?)")
        .run("invalid", "Invalid Customer", "78A0"),
      /CHECK constraint failed/
    );
  } finally {
    database.close();
  }
});
