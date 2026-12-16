-- Espace joueur : connexion par lien magique (Supabase Auth).
--
-- On garde TOUT le systeme existant : joueurs_contacts.jeton et les RPC p_jeton.
-- Seule nouveaute : le front obtient le jeton depuis l'utilisateur CONNECTE
-- (son e-mail), au lieu de le lire dans l'URL (?j=) ou le navigateur.
--
-- A la premiere connexion, Supabase Auth cree le compte (auth.users) a partir de
-- l'e-mail saisi ; mon_jeton() le relie au joueur existant par cet e-mail.

-- mon_jeton() : rend le jeton du joueur dont l'e-mail = l'e-mail du compte connecte.
-- Sans parametre -> impossible de reclamer le jeton d'un autre joueur.
CREATE OR REPLACE FUNCTION mon_jeton()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT jeton
    FROM joueurs_contacts
    WHERE auth.email() IS NOT NULL
      AND lower(email) = lower(auth.email())
    ORDER BY updated_at DESC          -- e-mail partage (famille) : le contact le plus recent
    LIMIT 1;
$$;

-- Seul un utilisateur connecte peut l'appeler (jamais anon).
REVOKE ALL ON FUNCTION mon_jeton() FROM public;
GRANT EXECUTE ON FUNCTION mon_jeton() TO authenticated;
