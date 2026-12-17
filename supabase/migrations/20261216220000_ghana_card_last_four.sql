BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS ghana_card_last4 text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_ghana_card_last4_format'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_ghana_card_last4_format
      CHECK (ghana_card_last4 IS NULL OR ghana_card_last4 ~ '^[0-9]{4}$');
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
