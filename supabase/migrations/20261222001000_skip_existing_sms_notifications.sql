UPDATE notifications
SET sms_attempted_at = created_at
WHERE sms_attempted_at IS NULL;
