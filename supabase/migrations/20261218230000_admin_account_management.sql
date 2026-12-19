BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS account_status text NOT NULL DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_account_status_check'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_account_status_check
      CHECK (account_status IN ('active', 'suspended'));
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.admin_account_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  target_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  target_account_number text NOT NULL,
  action_type text NOT NULL CHECK (
    action_type IN ('suspend', 'reactivate', 'edit', 'password_reset', 'delete')
  ),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_account_actions_created_idx
  ON public.admin_account_actions(created_at DESC);

ALTER TABLE public.admin_account_actions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON TABLE public.admin_account_actions TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
