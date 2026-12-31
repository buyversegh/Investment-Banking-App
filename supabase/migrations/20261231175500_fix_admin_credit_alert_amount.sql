BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_notification_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  account_number text;
  balance_cents bigint;
  amount text;
  currency text;
  masked_account text;
  request_details jsonb;
  transfer_amount text;
BEGIN
  IF NEW.related_type = 'admin_ledger_action'
    AND NEW.title = 'Account credited'
  THEN
    SELECT p.account_number, p.balance_usd_cents
      INTO account_number, balance_cents
    FROM public.profiles p
    WHERE p.id = NEW.user_id;

    amount := substring(NEW.message FROM 'Amount:\s*USD \$([0-9]+(?:\.[0-9]+)?)');
    currency := 'USD';
    IF amount IS NULL THEN
      amount := substring(NEW.message FROM 'Amount:\s*GHS\s*([0-9]+(?:\.[0-9]+)?)');
      currency := 'GHS';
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

    currency := coalesce(nullif(request_details->>'currency', ''), 'USD');
    transfer_amount := nullif(request_details->>'amount', '');
    IF currency NOT IN ('USD', 'GHS') OR transfer_amount IS NULL THEN
      currency := 'USD';
      transfer_amount := to_char(
        coalesce(nullif(request_details->>'amountUsdCents', '')::numeric, 0) / 100,
        'FM999999999999999990.00'
      );
    END IF;
    BEGIN
      amount := to_char(transfer_amount::numeric, 'FM999999999999999990.00');
    EXCEPTION WHEN others THEN
      amount := '0.00';
      currency := 'USD';
    END;
  ELSE
    NEW.message := regexp_replace(
      NEW.message,
      E'(USD \\$[0-9]+\\.[0-9]{2})0+([^0-9]|$)',
      E'\\1\\2',
      'g'
    );
    RETURN NEW;
  END IF;

  amount := split_part(amount, '.', 1) || '.' || substr(lpad(split_part(amount, '.', 2), 2, '0'), 1, 2);

  IF account_number IS NOT NULL AND length(account_number) >= 6 THEN
    masked_account :=
      left(account_number, 4)
      || repeat('x', greatest(length(account_number) - 6, 0))
      || right(account_number, 2);
  ELSE
    masked_account := '********';
  END IF;

  NEW.message :=
    'Credit Alert, Amount: '
    || CASE WHEN currency = 'USD' THEN 'USD $' ELSE 'GHS' END
    || amount
    || ', Acct Num: ' || masked_account
    || ', Date: ' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS')
    || ', Narration: E-Transfer';

  IF balance_cents IS NOT NULL THEN
    NEW.message := NEW.message
      || ', Current bal:USD $'
      || to_char(balance_cents::numeric / 100, 'FM999999999999999990.00');
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS notification_amounts_normalize ON public.notifications;
DROP TRIGGER IF EXISTS notification_amounts_normalize_insert ON public.notifications;
DROP TRIGGER IF EXISTS notification_amounts_normalize_message_update ON public.notifications;
CREATE TRIGGER notification_amounts_normalize_insert
BEFORE INSERT ON public.notifications
FOR EACH ROW
EXECUTE FUNCTION public.normalize_notification_amounts();

CREATE TRIGGER notification_amounts_normalize_message_update
BEFORE UPDATE OF message ON public.notifications
FOR EACH ROW
EXECUTE FUNCTION public.normalize_notification_amounts();

COMMIT;
