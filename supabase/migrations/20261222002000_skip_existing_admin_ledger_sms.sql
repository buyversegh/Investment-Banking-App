UPDATE notifications
SET sms_attempted_at = created_at
WHERE event_type = 'request_status'
  AND related_type = 'admin_ledger_action'
  AND sms_attempted_at IS NULL;
