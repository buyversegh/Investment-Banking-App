BEGIN;

CREATE TABLE IF NOT EXISTS public.admin_ledger_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  admin_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  admin_email text NOT NULL,
  action_type text NOT NULL CHECK (action_type IN ('account_created', 'deposit', 'transfer')),
  source_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  source_account_number text,
  destination_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  destination_account_number text NOT NULL,
  amount_usd_cents bigint NOT NULL CHECK (amount_usd_cents >= 0),
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_ledger_actions_created_idx
  ON public.admin_ledger_actions(created_at DESC);

ALTER TABLE public.admin_ledger_actions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON TABLE public.admin_ledger_actions TO service_role;

CREATE OR REPLACE FUNCTION public.admin_apply_ledger_action(
  p_actor_user_id uuid,
  p_action_type text,
  p_source_user_id uuid,
  p_destination_user_id uuid,
  p_amount_usd_cents bigint,
  p_note text,
  p_idempotency_key text,
  p_debit_transaction_id text,
  p_credit_transaction_id text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  existing_action public.admin_ledger_actions%ROWTYPE;
  source_profile public.profiles%ROWTYPE;
  destination_profile public.profiles%ROWTYPE;
  action_id uuid;
  created_at timestamptz := clock_timestamp();
  normalized_note text := coalesce(p_note, '');
  actor_email text;
BEGIN
  IF p_actor_user_id IS NULL
    OR p_action_type NOT IN ('deposit', 'transfer')
    OR p_destination_user_id IS NULL
    OR p_amount_usd_cents IS NULL
    OR p_amount_usd_cents <= 0
    OR p_amount_usd_cents > 9007199254740991
    OR length(normalized_note) > 200
    OR p_idempotency_key !~ '^[a-f0-9]{32}$'
  THEN
    RAISE EXCEPTION 'invalid_ledger_action';
  END IF;
  IF p_action_type = 'transfer'
    AND (p_source_user_id IS NULL OR p_source_user_id = p_destination_user_id)
  THEN
    RAISE EXCEPTION 'invalid_ledger_action';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key, 0));

  SELECT *
  INTO existing_action
  FROM public.admin_ledger_actions
  WHERE idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF existing_action.admin_user_id <> p_actor_user_id
      OR existing_action.action_type <> p_action_type
      OR existing_action.source_user_id IS DISTINCT FROM p_source_user_id
      OR existing_action.destination_user_id IS DISTINCT FROM p_destination_user_id
      OR existing_action.amount_usd_cents <> p_amount_usd_cents
      OR existing_action.note <> normalized_note
    THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;
    RETURN existing_action.id;
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE id IN (p_actor_user_id, p_destination_user_id, p_source_user_id)
  FOR UPDATE;

  SELECT email
  INTO actor_email
  FROM public.profiles
  WHERE id = p_actor_user_id;
  IF actor_email IS NULL THEN
    RAISE EXCEPTION 'account_not_found';
  END IF;

  SELECT *
  INTO destination_profile
  FROM public.profiles
  WHERE id = p_destination_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found';
  END IF;
  IF destination_profile.account_status = 'suspended' THEN
    RAISE EXCEPTION 'account_suspended';
  END IF;
  IF destination_profile.balance_usd_cents > 9007199254740991 - p_amount_usd_cents THEN
    RAISE EXCEPTION 'balance_limit';
  END IF;

  IF p_action_type = 'transfer' THEN
    SELECT *
    INTO source_profile
    FROM public.profiles
    WHERE id = p_source_user_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'account_not_found';
    END IF;
    IF source_profile.account_status = 'suspended' THEN
      RAISE EXCEPTION 'account_suspended';
    END IF;
    IF source_profile.balance_usd_cents < p_amount_usd_cents THEN
      RAISE EXCEPTION 'insufficient_funds';
    END IF;
  END IF;

  IF p_action_type = 'transfer' THEN
    UPDATE public.profiles
    SET balance_usd_cents = balance_usd_cents - p_amount_usd_cents
    WHERE id = p_source_user_id;

    INSERT INTO public.transactions (
      id, user_id, description, direction, amount_usd_cents, status, created_at
    ) VALUES (
      p_debit_transaction_id,
      p_source_user_id,
      format('Transfer to account ••••%s · Ref %s',
        right(destination_profile.account_number, 4),
        upper(left(p_idempotency_key, 8))),
      'out',
      p_amount_usd_cents,
      'completed',
      created_at
    );

    INSERT INTO public.notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      gen_random_uuid(),
      p_source_user_id,
      'request_status',
      'Transfer sent',
      format('USD $%s was transferred to account ending %s. Reference %s. Internal ledger update only.',
        (p_amount_usd_cents::numeric / 100)::text,
        right(destination_profile.account_number, 4),
        upper(left(p_idempotency_key, 8))),
      'admin_ledger_action',
      p_idempotency_key,
      created_at
    );
  END IF;

  UPDATE public.profiles
  SET balance_usd_cents = balance_usd_cents + p_amount_usd_cents
  WHERE id = p_destination_user_id;

  INSERT INTO public.transactions (
    id, user_id, description, direction, amount_usd_cents, status, created_at
  ) VALUES (
    p_credit_transaction_id,
    p_destination_user_id,
    CASE
      WHEN p_action_type = 'deposit' THEN
        format('Credit from GITB administrator · Ref %s',
          upper(left(p_idempotency_key, 8)))
      ELSE
        format('Transfer from account ••••%s · Ref %s',
          right(source_profile.account_number, 4),
          upper(left(p_idempotency_key, 8)))
    END,
    'in',
    p_amount_usd_cents,
    'completed',
    created_at
  );

  INSERT INTO public.notifications (
    id, user_id, event_type, title, message, related_type, related_id, created_at
  ) VALUES (
    gen_random_uuid(),
    p_destination_user_id,
    'request_status',
    CASE WHEN p_action_type = 'deposit' THEN 'Account credited' ELSE 'Transfer received' END,
    CASE
      WHEN p_action_type = 'deposit' THEN format(
      'Credit Alert, Amount: GHS%s, Acct Num: %s, Date: %s, Narration: %s',
      to_char(p_amount_usd_cents::numeric / 100, 'FM999999999999999990.00'),
      left(destination_profile.account_number, 4) || repeat('x', greatest(length(destination_profile.account_number) - 6, 0)) || right(destination_profile.account_number, 2),
      to_char(created_at AT TIME ZONE 'UTC', 'DD-MM-YYYY HH24:MI:SS'),
      coalesce(nullif(regexp_replace(btrim(p_note), '\s+', ' ', 'g'), ''), 'ADMIN CREDIT · Ref ' || upper(left(p_idempotency_key, 8))))
      ELSE format(
        'You received USD $%s from account ending %s. Reference %s. Internal ledger update only.',
        (p_amount_usd_cents::numeric / 100)::text,
        right(source_profile.account_number, 4),
        upper(left(p_idempotency_key, 8)))
    END,
    'admin_ledger_action',
    p_idempotency_key,
    created_at
  );

  INSERT INTO public.admin_ledger_actions (
    idempotency_key, admin_user_id, admin_email, action_type,
    source_user_id, source_account_number, destination_user_id,
    destination_account_number, amount_usd_cents, note, created_at
  ) VALUES (
    p_idempotency_key,
    p_actor_user_id,
    actor_email,
    p_action_type,
    p_source_user_id,
    CASE WHEN p_action_type = 'transfer' THEN source_profile.account_number ELSE NULL END,
    p_destination_user_id,
    destination_profile.account_number,
    p_amount_usd_cents,
    normalized_note,
    created_at
  )
  RETURNING id INTO action_id;

  RETURN action_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_apply_ledger_action(
  uuid, text, uuid, uuid, bigint, text, text, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_apply_ledger_action(
  uuid, text, uuid, uuid, bigint, text, text, text, text
) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
