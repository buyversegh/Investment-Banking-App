BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_notification_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  NEW.message := regexp_replace(
    NEW.message,
    E'(USD \\$[0-9]+\\.[0-9]{2})0+([^0-9]|$)',
    E'\\1\\2',
    'g'
  );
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
WHERE message ~ E'USD \\$[0-9]+\\.[0-9]{2}0+([^0-9]|$)';

COMMIT;
