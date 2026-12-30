BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_notification_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  account_number text;
  balance_cents bigint;
  amount_cents bigint;
  amount text;
  masked_account text;
  request_details jsonb;
BEGIN
  IF NEW.related_type = 'admin_ledger_action'
    AND NEW.title = 'Account credited'
  THEN
    SELECT p.account_number, p.balance_usd_cents
      INTO account_number, balance_cents
    FROM public.profiles p
    WHERE p.id = NEW.user_id;

    amount := substring(NEW.message FROM 'USD \$([0-9]+(?:\.[0-9]+)?)');
    IF amount IS NULL THEN
      amount := substring(NEW.message FROM '(?:GHS|USD)([0-9]+(?:\.[0-9]+)?)');
    END IF;
    amount := coalesce(amount, '0.00');
  ELSIF NEW.related_type = 'financial_request'
    AND NEW.title = 'Transfer received'
  THEN
    SELECT p.account_number, p.balance_usd_cents
      INTO account_number, balance_cents
    FROM public.profiles p
    WHERE p.id = NEW.user_id;

    SELECT f.details INTO request_details
    FROM public.financial_requests f
    WHERE f.id::text = NEW.related_id
    LIMIT 1;

    BEGIN
      amount_cents := (request_details->>'amountUsdCents')::bigint;
    EXCEPTION WHEN others THEN
      amount_cents := null;
    END;
    IF amount_cents IS NOT NULL THEN
      amount := to_char(amount_cents::numeric / 100, 'FM999999999999999990.00');
    ELSE
      amount := '0.00';
    END IF;
  ELSE
    NEW.message := regexp_replace(
      NEW.message,
      E'(USD \\$[0-9]+\\.[0-9]{2})0+([^0-9]|$)',
      E'\\1\\2',
      'g'
    );
    RETURN NEW;
  END IF;

  IF account_number IS NOT NULL AND length(account_number) >= 6 THEN
    masked_account :=
      left(account_number, 4)
      || repeat('x', greatest(length(account_number) - 6, 0))
      || right(account_number, 2);
  ELSE
    masked_account := '********';
  END IF;

  NEW.message :=
    'Credit Alert, '
    || 'Amount: USD' || amount || ', '
    || 'Acct Num: ' || masked_account || ', '
    || 'Date: ' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS') || ', '
    || 'Narration: E-Transfer';

  IF balance_cents IS NOT NULL THEN
    NEW.message := NEW.message
      || ', Current bal:USD'
      || to_char(balance_cents::numeric / 100, 'FM999999999999999990.00');
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS notification_amounts_normalize ON public.notifications;
CREATE TRIGGER notification_amounts_normalize
BEFORE INSERT OR UPDATE ON public.notifications
FOR EACH ROW
EXECUTE FUNCTION public.normalize_notification_amounts();

UPDATE public.notifications
SET message = message
WHERE (title = 'Account credited' AND related_type = 'admin_ledger_action')
   OR (title = 'Transfer received' AND related_type = 'financial_request');

COMMIT;
