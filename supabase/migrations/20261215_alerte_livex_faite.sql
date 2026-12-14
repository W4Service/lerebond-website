-- 14/12/2026 — Demande de Gaël : un e-mail à l'admin (club_config.email_alertes) quand le workflow
-- « Site → LiveXperience » a bien inscrit une paire dans LiveXperience. Rien pour une paire déjà saisie à la main (« deja »).
-- Remplace livex_envoi_resultat de 20261214_inscriptions_livex.sql (seul ajout : le bloc IF nouveau = 'fait').

CREATE OR REPLACE FUNCTION public.livex_envoi_resultat(p_inscription uuid, p_reponse jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE e public.livex_envois; i public.inscriptions; etape text := p_reponse->>'etape';
        msg text := left(coalesce(p_reponse->>'message', p_reponse::text), 500); nouveau text;
BEGIN
    SELECT * INTO e FROM livex_envois WHERE inscription_id = p_inscription FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO i FROM inscriptions WHERE id = p_inscription;
    nouveau := CASE
        WHEN etape = 'inscrit' THEN 'fait'
        WHEN etape = 'refus' AND msg ILIKE '%déjà inscrit%' THEN 'deja'
        -- LX injoignable : on retente (3 fois) avant d'alerter. Ligne créée mais pas retirée = jamais retentée (doublon).
        WHEN etape = 'erreur' AND e.tentatives < 3 AND msg NOT ILIKE '%n''a pas pu être retirée%' THEN 'erreur'
        ELSE 'abandon' END;
    UPDATE livex_envois SET statut = nouveau, message = msg, maj_le = now(),
        ev_id = coalesce((p_reponse #>> '{tournoi,ev_id}')::integer, ev_id),
        ei = coalesce((p_reponse->>'ei')::integer, ei)
    WHERE inscription_id = p_inscription;
    IF nouveau = 'fait' THEN
        PERFORM alerter_staff('Inscrite dans LiveXperience — ' || libelle_tournoi(i.tournoi_id),
            'La paire ' || nom_joueur(i.joueur1_id) || ' / ' || nom_joueur(i.joueur2_id)
                || ' inscrite sur le site a bien été ajoutée dans LiveXperience'
                || coalesce(' (ligne n° ' || (p_reponse->>'ei') || ')', '') || '.', p_inscription);
    ELSIF nouveau = 'abandon' THEN
        PERFORM alerter_staff('Pas inscrite dans LiveXperience — ' || libelle_tournoi(i.tournoi_id),
            'La paire ' || nom_joueur(i.joueur1_id) || ' / ' || nom_joueur(i.joueur2_id)
                || ' est inscrite sur le site mais n''a pas pu être ajoutée dans LiveXperience : ' || msg
                || E'\nÀ saisir à la main dans LiveXperience.', p_inscription);
    END IF;
    RETURN nouveau;
END $$;

REVOKE ALL ON FUNCTION public.livex_envoi_resultat(uuid, jsonb) FROM PUBLIC, anon, authenticated;
