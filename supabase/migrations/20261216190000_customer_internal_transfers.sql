BEGIN;

DO $$
DECLARE
  status_constraint record;
BEGIN
  FOR status_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.financial_requests'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.financial_requests DROP CONSTRAINT %I',
      status_constraint.conname
    );
  END LOOP;
END;
$$;

ALTER TABLE public.financial_requests
  ADD CONSTRAINT financial_requests_status_check
  CHECK (status IN ('pending', 'under_review', 'approved', 'rejected', 'cancelled', 'completed'));

CREATE OR REPLACE FUNCTION public.apply_customer_internal_transfer(
  p_request_id uuid,
  p_sender_user_id uuid,
  p_recipient_account_number text,
  p_recipient_name text,
  p_amount text,
  p_currency text,
  p_note text,
  p_amount_usd_cents bigint,
  p_reference text,
  p_exchange_rate numeric,
  p_exchange_rate_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  existing_request public.financial_requests%ROWTYPE;
  sender_profile public.profiles%ROWTYPE;
  recipient_profile public.profiles%ROWTYPE;
  recipient_id uuid;
  request_details jsonb;
  sender_balance bigint;
  expected_amount_usd_cents numeric;
  notification_count integer;
  created_at timestamptz := clock_timestamp();
  amount_text text := btrim(p_amount);
  normalized_note text := coalesce(p_note, '');
BEGIN
  IF p_request_id IS NULL OR p_sender_user_id IS NULL OR p_amount IS NULL
    OR p_currency IS NULL OR p_amount_usd_cents IS NULL OR p_reference IS NULL
    OR p_recipient_account_number IS NULL OR p_recipient_name IS NULL
  THEN
    RAISE EXCEPTION 'invalid_transfer';
  END IF;
  IF amount_text !~ '^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$' THEN
    RAISE EXCEPTION 'invalid_transfer';
  END IF;
  IF amount_text::numeric < 1 OR p_currency NOT IN ('USD', 'GHS')
    OR length(p_reference) > 40
    OR length(normalized_note) > 500
    OR p_recipient_account_number !~ '^[0-9]{12}$'
    OR length(btrim(p_recipient_name)) < 2
    OR length(btrim(p_recipient_name)) > 100
    OR p_amount_usd_cents <= 0
    OR p_amount_usd_cents > 9007199254740991
  THEN
    RAISE EXCEPTION 'invalid_transfer';
  END IF;
  IF p_currency = 'GHS' AND (p_exchange_rate IS NULL OR p_exchange_rate <= 0 OR p_exchange_rate_date IS NULL) THEN
    RAISE EXCEPTION 'invalid_transfer';
  END IF;
  expected_amount_usd_cents := CASE
    WHEN p_currency = 'USD' THEN round(amount_text::numeric * 100)
    ELSE round(amount_text::numeric / p_exchange_rate * 100)
  END;
  IF expected_amount_usd_cents <> p_amount_usd_cents THEN
    RAISE EXCEPTION 'invalid_transfer';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text, 0));

  SELECT *
  INTO existing_request
  FROM public.financial_requests
  WHERE id = p_request_id;

  IF FOUND THEN
    IF existing_request.user_id <> p_sender_user_id
      OR existing_request.request_type <> 'transfer'
      OR existing_request.status <> 'completed'
      OR existing_request.details->>'amount' IS DISTINCT FROM amount_text
      OR existing_request.details->>'currency' IS DISTINCT FROM p_currency
      OR existing_request.details->>'recipientAccountNumber' IS DISTINCT FROM p_recipient_account_number
      OR lower(regexp_replace(btrim(existing_request.details->>'recipientName'), '\s+', ' ', 'g'))
        IS DISTINCT FROM lower(regexp_replace(btrim(p_recipient_name), '\s+', ' ', 'g'))
      OR coalesce(existing_request.details->>'note', '') <> normalized_note
    THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;

    SELECT balance_usd_cents
    INTO sender_balance
    FROM public.profiles
    WHERE id = p_sender_user_id;

    RETURN jsonb_build_object(
      'request', jsonb_build_object(
        'id', existing_request.id,
        'reference', existing_request.reference,
        'request_type', existing_request.request_type,
        'details', existing_request.details,
        'status', existing_request.status,
        'created_at', existing_request.created_at
      ),
      'balance_usd_cents', sender_balance,
      'replayed', true
    );
  END IF;

  SELECT id
  INTO recipient_id
  FROM public.profiles
  WHERE account_number = p_recipient_account_number;

  IF recipient_id IS NULL THEN
    RAISE EXCEPTION 'account_not_found';
  END IF;
  IF recipient_id = p_sender_user_id THEN
    RAISE EXCEPTION 'self_transfer';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE id IN (p_sender_user_id, recipient_id)
  ORDER BY id
  FOR UPDATE;

  SELECT *
  INTO sender_profile
  FROM public.profiles
  WHERE id = p_sender_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found';
  END IF;

  SELECT *
  INTO recipient_profile
  FROM public.profiles
  WHERE id = recipient_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found';
  END IF;

  IF lower(regexp_replace(btrim(recipient_profile.full_name), '\s+', ' ', 'g'))
    IS DISTINCT FROM lower(regexp_replace(btrim(p_recipient_name), '\s+', ' ', 'g'))
  THEN
    RAISE EXCEPTION 'recipient_name_mismatch';
  END IF;
  IF sender_profile.balance_usd_cents < p_amount_usd_cents THEN
    RAISE EXCEPTION 'insufficient_funds';
  END IF;
  IF recipient_profile.balance_usd_cents > 9007199254740991 - p_amount_usd_cents THEN
    RAISE EXCEPTION 'balance_limit';
  END IF;

  UPDATE public.profiles
  SET balance_usd_cents = balance_usd_cents - p_amount_usd_cents
  WHERE id = p_sender_user_id;

  UPDATE public.profiles
  SET balance_usd_cents = balance_usd_cents + p_amount_usd_cents
  WHERE id = recipient_id;

  request_details := jsonb_build_object(
    'amount', amount_text,
    'currency', p_currency,
    'recipientAccountNumber', p_recipient_account_number,
    'recipientName', recipient_profile.full_name,
    'note', normalized_note,
    'amountUsdCents', p_amount_usd_cents,
    'exchangeRate', p_exchange_rate,
    'exchangeRateDate', p_exchange_rate_date
  );

  INSERT INTO public.transactions (
    id, user_id, description, direction, amount_usd_cents, status, created_at
  ) VALUES
    (
      gen_random_uuid()::text,
      p_sender_user_id,
      format('Simulated customer transfer to account ••••%s · Ref %s', right(recipient_profile.account_number, 4), p_reference),
      'out',
      p_amount_usd_cents,
      'completed',
      created_at
    ),
    (
      gen_random_uuid()::text,
      recipient_id,
      format('Simulated customer transfer from account ••••%s · Ref %s', right(sender_profile.account_number, 4), p_reference),
      'in',
      p_amount_usd_cents,
      'completed',
      created_at
    );

  INSERT INTO public.financial_requests (
    id, reference, user_id, request_type, details, status, created_at
  ) VALUES (
    p_request_id,
    p_reference,
    p_sender_user_id,
    'transfer',
    request_details,
    'completed',
    created_at
  );

  UPDATE public.notifications
  SET title = 'Transfer sent',
      message = format(
        '%s %s was sent to account ending %s. Your in-app balance was updated. Reference %s.',
        amount_text,
        p_currency,
        right(recipient_profile.account_number, 4),
        p_reference
      )
  WHERE user_id = p_sender_user_id
    AND event_type = 'request_status'
    AND related_type = 'financial_request'
    AND related_id::text = p_request_id::text;
  GET DIAGNOSTICS notification_count = ROW_COUNT;

  IF notification_count = 0 THEN
    INSERT INTO public.notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      gen_random_uuid(),
      p_sender_user_id,
      'request_status',
      'Transfer sent',
      format(
        '%s %s was sent to account ending %s. Your in-app balance was updated. Reference %s.',
        amount_text,
        p_currency,
        right(recipient_profile.account_number, 4),
        p_reference
      ),
      'financial_request',
      p_request_id::text,
      created_at
    );
  END IF;

  INSERT INTO public.notifications (
    id, user_id, event_type, title, message, related_type, related_id, created_at
  ) VALUES (
    gen_random_uuid(),
    recipient_id,
    'request_status',
    'Transfer received',
    format(
      'A transfer was received from account ending %s. Your in-app balance was updated. Reference %s.',
      right(sender_profile.account_number, 4),
      p_reference
    ),
    'financial_request',
    p_request_id::text,
    created_at
  );

  SELECT balance_usd_cents
  INTO sender_balance
  FROM public.profiles
  WHERE id = p_sender_user_id;

  RETURN jsonb_build_object(
    'request', jsonb_build_object(
      'id', p_request_id,
      'reference', p_reference,
      'request_type', 'transfer',
      'details', request_details,
      'status', 'completed',
      'created_at', created_at
    ),
    'balance_usd_cents', sender_balance,
    'replayed', false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_customer_internal_transfer(
  uuid, uuid, text, text, text, text, text, bigint, text, numeric, date
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_customer_internal_transfer(
  uuid, uuid, text, text, text, text, text, bigint, text, numeric, date
) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
