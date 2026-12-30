BEGIN;

CREATE OR REPLACE FUNCTION public.notify_admin_ledger_action()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  reference text := upper(left(NEW.idempotency_key, 8));
  amount text := (NEW.amount_usd_cents::numeric / 100)::text;
BEGIN
  IF NEW.action_type NOT IN ('deposit', 'transfer')
    OR NEW.admin_user_id = NEW.source_user_id
    OR NEW.admin_user_id = NEW.destination_user_id
  THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.notifications (
    id, user_id, event_type, title, message, related_type, related_id, created_at
  ) VALUES (
    gen_random_uuid(),
    NEW.admin_user_id,
    'request_status',
    CASE
      WHEN NEW.action_type = 'deposit' THEN 'Administrator deposit recorded'
      ELSE 'Administrator transfer recorded'
    END,
    CASE
      WHEN NEW.action_type = 'deposit' THEN format(
        'Credit Alert, Amount: GHS%s, Acct Num: %s, Date: %s, Narration: %s',
        to_char(amount::numeric, 'FM999999999999999990.00'),
        left(NEW.destination_account_number, 4) || repeat('x', greatest(length(NEW.destination_account_number) - 6, 0)) || right(NEW.destination_account_number, 2),
        to_char(NEW.created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS'),
        coalesce(nullif(regexp_replace(btrim(coalesce(NEW.note, '')), '\s+', ' ', 'g'), ''), 'ADMIN CREDIT · Ref ' || reference)
      )
      ELSE format(
        'You transferred USD $%s from account ending %s to account ending %s. Reference %s. Internal ledger update only.',
        amount,
        right(NEW.source_account_number, 4),
        right(NEW.destination_account_number, 4),
        reference
      )
    END,
    'admin_ledger_action',
    NEW.id::text,
    NEW.created_at
  );

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS admin_ledger_action_notification
  ON public.admin_ledger_actions;

CREATE TRIGGER admin_ledger_action_notification
AFTER INSERT ON public.admin_ledger_actions
FOR EACH ROW
EXECUTE FUNCTION public.notify_admin_ledger_action();

COMMIT;
