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
