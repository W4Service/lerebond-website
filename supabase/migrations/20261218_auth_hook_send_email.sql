-- Send Email Hook (Supabase Auth).
-- Au lieu que Supabase envoie l'e-mail lui-meme, il appelle cette fonction, qui
-- depose le lien magique dans la file `notifications` -- le meme canal que tous les
-- autres e-mails du club (draine par n8n). A activer dans le Dashboard :
-- Auth -> Hooks -> Send Email hook -> Postgres function -> public.auth_hook_send_email
CREATE OR REPLACE FUNCTION public.auth_hook_send_email(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text := event->'user'->>'email';
  v_type  text := event->'email_data'->>'email_action_type';
  v_hash  text := event->'email_data'->>'token_hash';
  v_redir text := event->'email_data'->>'redirect_to';
  v_lien  text;
BEGIN
  v_lien := 'https://vabotavilswqtrevishs.supabase.co/auth/v1/verify'
            || '?token=' || v_hash
            || '&type='  || v_type
            || '&redirect_to=' || v_redir;

  INSERT INTO public.notifications (canal, destinataire, sujet, corps, type)
  VALUES (
    'email',
    v_email,
    'Votre lien de connexion Le Rebond',
    'Bonjour,' || E'\n\n' ||
    'Cliquez sur ce lien pour acceder a votre espace joueur Le Rebond :' || E'\n\n' ||
    v_lien || E'\n\n' ||
    'Ce lien est valable une heure et ne fonctionne qu''une seule fois. ' ||
    'Si vous n''etes pas a l''origine de cette demande, ignorez cet e-mail.' || E'\n\n' ||
    'Le Rebond',
    'connexion'
  );

  RETURN '{}'::jsonb;
END;
$$;

-- Seul Supabase Auth peut appeler ce hook.
GRANT EXECUTE ON FUNCTION public.auth_hook_send_email(jsonb) TO supabase_auth_admin;
REVOKE EXECUTE ON FUNCTION public.auth_hook_send_email(jsonb) FROM authenticated, anon, public;
