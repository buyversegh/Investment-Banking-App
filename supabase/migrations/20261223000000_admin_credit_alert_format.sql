BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_notification_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  account_number text;
  amount text;
  narration text;
  reference text;
  masked_account text;
  request_details jsonb;
  currency text;
  transfer_amount text;
  exchange_rate numeric;
  sender_name text;
BEGIN
  IF NEW.related_type = 'admin_ledger_action'
    AND NEW.title = 'Account credited'
  THEN
    SELECT p.account_number INTO account_number
    FROM public.profiles p
    WHERE p.id = NEW.user_id;

    amount := substring(NEW.message FROM 'USD \$([0-9]+(?:\.[0-9]+)?)');
    IF amount IS NULL THEN
      amount := substring(NEW.message FROM 'GHS([0-9]+(?:\.[0-9]+)?)');
    END IF;
    amount := coalesce(amount, '0.00');
    amount := split_part(amount, '.', 1) || '.' || substr(lpad(split_part(amount, '.', 2), 2, '0'), 1, 2);

    reference := substring(NEW.message FROM 'Reference ([A-Z0-9]+)');
    reference := upper(coalesce(reference, ''));

    narration := NULL;
    SELECT a.note INTO narration
    FROM public.admin_ledger_actions a
    WHERE a.id::text = NEW.related_id
       OR a.idempotency_key = NEW.related_id
    LIMIT 1;
    narration := null;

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
      || 'Amount: GHS' || amount || ', '
      || 'Acct Num: ' || masked_account || ', '
      || 'Date: ' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS');
  ELSIF NEW.related_type = 'financial_request'
    AND NEW.title = 'Transfer received'
  THEN
    SELECT p.account_number INTO account_number
    FROM public.profiles p
    WHERE p.id = NEW.user_id;

    SELECT f.details INTO request_details
    FROM public.financial_requests f
    WHERE f.id::text = NEW.related_id
    LIMIT 1;

    currency := nullif(request_details->>'currency', '');
    transfer_amount := nullif(request_details->>'amount', '');
    narration := nullif(
      regexp_replace(btrim(coalesce(request_details->>'note', '')), '\s+', ' ', 'g'),
      ''
    );

    IF currency = 'GHS' AND transfer_amount IS NOT NULL THEN
      amount := to_char(transfer_amount::numeric, 'FM999999999999999990.00');
    ELSE
      exchange_rate := nullif(request_details->>'exchangeRate', '')::numeric;
      IF currency = 'USD'
        AND transfer_amount IS NOT NULL
        AND exchange_rate IS NOT NULL
        AND exchange_rate > 0
      THEN
        amount := to_char(transfer_amount::numeric * exchange_rate, 'FM999999999999999990.00');
      ELSE
        amount := to_char(coalesce(transfer_amount, '0')::numeric, 'FM999999999999999990.00');
      END IF;
    END IF;

    IF narration IS NULL THEN
      narration := 'INTERNAL TRANSFER';
      reference := substring(NEW.message FROM 'Reference ([A-Z0-9-]+)');
      IF reference IS NOT NULL THEN
        narration := narration || ' · Ref ' || upper(reference);
      END IF;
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
      || 'Amount: GHS' || amount || ', '
      || 'Acct Num: ' || masked_account || ', '
      || 'Date: ' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS') || ', '
      || 'Narration: ' || narration;
  ELSE
    NEW.message := regexp_replace(
      NEW.message,
      E'(USD \\$[0-9]+\\.[0-9]{2})0+([^0-9]|$)',
      E'\\1\\2',
      'g'
    );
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
