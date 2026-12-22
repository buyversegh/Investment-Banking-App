ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS sms_attempted_at timestamptz,
  ADD COLUMN IF NOT EXISTS sms_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS sms_error text;

UPDATE notifications
SET sms_attempted_at = created_at
WHERE sms_attempted_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_sms_queue_idx
  ON notifications(created_at)
  WHERE sms_attempted_at IS NULL;
