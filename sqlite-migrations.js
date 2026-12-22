export function migrateNotificationLedgerSchema(database) {
  const schema = database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notifications'"
  ).get()?.sql || "";
  if (schema.includes("'ledger_action'")) return;

  database.exec(`
    BEGIN IMMEDIATE;
    DROP INDEX IF EXISTS notifications_user_date_idx;
    DROP INDEX IF EXISTS notifications_email_queue_idx;
    CREATE TABLE notifications_updated (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL CHECK (event_type IN ('ticket_status', 'request_status', 'ledger_action')),
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      related_type TEXT NOT NULL CHECK (related_type IN ('support_ticket', 'financial_request', 'admin_ledger_action')),
      related_id TEXT NOT NULL,
      read_at TEXT,
      email_attempted_at TEXT,
      email_sent_at TEXT,
      email_error TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO notifications_updated (
      id, user_id, event_type, title, message, related_type, related_id,
      read_at, email_attempted_at, email_sent_at, email_error, created_at
    )
    SELECT
      id, user_id, event_type, title, message, related_type, related_id,
      read_at, email_attempted_at, email_sent_at, email_error, created_at
    FROM notifications;
    DROP TABLE notifications;
    ALTER TABLE notifications_updated RENAME TO notifications;
    CREATE INDEX notifications_user_date_idx ON notifications(user_id, created_at);
    CREATE INDEX notifications_email_queue_idx ON notifications(created_at)
      WHERE email_attempted_at IS NULL;
    COMMIT;
  `);
}

export function migrateNotificationSmsSchema(database) {
  const columns = new Set(database.prepare("PRAGMA table_info(notifications)").all().map((column) => column.name));
  const isNewSmsQueue = !columns.has("sms_attempted_at");
  if (isNewSmsQueue) {
    database.exec("ALTER TABLE notifications ADD COLUMN sms_attempted_at TEXT");
  }
  if (!columns.has("sms_sent_at")) {
    database.exec("ALTER TABLE notifications ADD COLUMN sms_sent_at TEXT");
  }
  if (!columns.has("sms_error")) {
    database.exec("ALTER TABLE notifications ADD COLUMN sms_error TEXT");
  }
  database.exec(
    "CREATE INDEX IF NOT EXISTS notifications_sms_queue_idx ON notifications(created_at) WHERE sms_attempted_at IS NULL"
  );
  if (isNewSmsQueue) {
    database.exec("UPDATE notifications SET sms_attempted_at = created_at WHERE sms_attempted_at IS NULL");
  }
}

export function migrateCompletedFinancialRequestsSchema(database) {
  const schema = database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'financial_requests'"
  ).get()?.sql || "";
  if (!schema || schema.includes("'completed'")) return;

  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      DROP INDEX IF EXISTS financial_requests_user_date_idx;
      CREATE TABLE financial_requests_updated (
        id TEXT PRIMARY KEY,
        reference TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_type TEXT NOT NULL CHECK (request_type IN ('transfer', 'deposit', 'bills', 'loans')),
        details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'under_review', 'approved', 'rejected', 'cancelled', 'completed')),
        created_at TEXT NOT NULL
      );
      INSERT INTO financial_requests_updated (
        id, reference, user_id, request_type, details, status, created_at
      )
      SELECT id, reference, user_id, request_type, details, status, created_at
      FROM financial_requests;
      DROP TABLE financial_requests;
      ALTER TABLE financial_requests_updated RENAME TO financial_requests;
      CREATE INDEX financial_requests_user_date_idx ON financial_requests(user_id, created_at);
    `);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function migrateGhanaCardLastFourSchema(database) {
  const columns = new Set(database.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
  if (columns.has("ghana_card_last4")) return;

  database.exec(`
    ALTER TABLE users ADD COLUMN ghana_card_last4 TEXT
      CHECK (
        ghana_card_last4 IS NULL OR (
          length(ghana_card_last4) = 4
          AND ghana_card_last4 NOT GLOB '*[^0-9]*'
        )
      )
  `);
}

export function migrateAccountManagementSchema(database) {
  const columns = new Set(database.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
  if (!columns.has("account_status")) {
    database.exec(
      "ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended'))"
    );
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS admin_account_actions (
      id TEXT PRIMARY KEY,
      admin_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      target_account_number TEXT NOT NULL,
      action_type TEXT NOT NULL CHECK (
        action_type IN ('suspend', 'reactivate', 'edit', 'password_reset', 'delete')
      ),
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS admin_account_actions_created_idx
      ON admin_account_actions(created_at DESC);
  `);
}
