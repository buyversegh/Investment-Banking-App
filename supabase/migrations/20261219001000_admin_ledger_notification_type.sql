BEGIN;

DO $$
DECLARE
  related_type_constraint record;
BEGIN
  FOR related_type_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%related_type%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.notifications DROP CONSTRAINT %I',
      related_type_constraint.conname
    );
  END LOOP;
END;
$$;

ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_related_type_check
  CHECK (related_type IN ('support_ticket', 'financial_request', 'admin_ledger_action'));

NOTIFY pgrst, 'reload schema';

COMMIT;
