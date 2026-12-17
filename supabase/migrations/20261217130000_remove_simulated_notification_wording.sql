UPDATE public.notifications
SET message = regexp_replace(message, 'simulated\s+', '', 'gi')
WHERE message ~* 'simulated';
