import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateGhanaCardLastFourSchema } from "../sqlite-migrations.js";

test("adds a nullable legacy last-four column to existing SQLite users", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT NOT NULL);
      INSERT INTO users (id, full_name) VALUES ('existing', 'Existing Customer');
    `);

    migrateGhanaCardLastFourSchema(database);
    migrateGhanaCardLastFourSchema(database);
    database.prepare("INSERT INTO users (id, full_name) VALUES (?, ?)")
      .run("new", "New Customer");

    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'existing'").get().ghana_card_last4, null);
    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'new'").get().ghana_card_last4, null);
    assert.throws(
      () => database.prepare("INSERT INTO users (id, full_name, ghana_card_last4) VALUES (?, ?, ?)")
        .run("invalid", "Invalid Customer", "78A0"),
      /CHECK constraint failed/
    );
  } finally {
    database.close();
  }
});

test("keeps previously stored last-four values when adding accounts without one", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        ghana_card_last4 TEXT
      );
      INSERT INTO users (id, full_name, ghana_card_last4)
      VALUES ('existing', 'Existing Customer', '7890');
    `);

    migrateGhanaCardLastFourSchema(database);
    database.prepare("INSERT INTO users (id, full_name) VALUES (?, ?)")
      .run("new", "New Customer");

    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'existing'").get().ghana_card_last4, "7890");
    assert.equal(database.prepare("SELECT ghana_card_last4 FROM users WHERE id = 'new'").get().ghana_card_last4, null);
  } finally {
    database.close();
  }
});
