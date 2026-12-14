-- 14/12/2026 — Inscriptions du site → LiveXperience, licence FFT obligatoire, fin du double comptage site + LX.
--
-- 1. Licence : un tournoi homologué exige le numéro de licence des deux joueurs (saisi, ou déjà connu en base).
--    Gardé sur l'inscription (licence1/2) ; joueurs.licence n'est rempli que s'il est vide (jamais écrasé
--    par un formulaire public).
-- 2. File public.livex_envois : chaque paire qui passe « inscrite » y entre. Le workflow n8n
--    « Le Rebond — Site → LiveXperience » prend une ligne (livex_envoi_suivant), l'inscrit via le workflow
--    pilotage-inscription (récap puis confirmation), puis rend la réponse (livex_envoi_resultat).
--    Paire déjà présente dans livex_paires (saisie à la main) = « deja », sans rien écrire.
--    Désinscription sur le site d'une paire déjà dans LX = alerte staff (retrait à la main, jamais automatique).
-- 3. livex_paires_seules = paires LX qui ne sont pas des paires du site : utilisée partout où site + LX s'additionnent.

ALTER TABLE public.inscriptions ADD COLUMN IF NOT EXISTS licence1 text, ADD COLUMN IF NOT EXISTS licence2 text;

-- Même règle que le workflow n8n (LICENCE = /^\d{5,8}\s?[A-Za-z]?$/) : sinon LX refuserait la paire.
CREATE OR REPLACE FUNCTION public.licence_normalisee(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path TO 'public' AS $$
    SELECT CASE WHEN x ~ '^[0-9]{5,8}[A-Z]?$' THEN x END
    FROM (SELECT upper(regexp_replace(coalesce(p, ''), '\s+', '', 'g')) AS x) s
$$;

-- Clé d'un joueur indépendante de la casse, des accents, de l'ordre prénom/nom et d'une licence collée
-- (« SOUAILLE DAMIEN », « Enzo LANNEZ - 1234567A »).
CREATE OR REPLACE FUNCTION public.nom_cle(p text) RETURNS text
LANGUAGE sql STABLE SET search_path TO 'public', 'extensions' AS $$
    SELECT string_agg(m, ' ' ORDER BY m)
    FROM regexp_split_to_table(
        regexp_replace(lower(extensions.unaccent(regexp_replace(coalesce(p, ''), '\s+-\s+.*$|[0-9].*$', ''))), '[^a-z]+', ' ', 'g'),
        ' ') AS m
    WHERE m <> ''
$$;

CREATE OR REPLACE FUNCTION public.paire_cle(a text, b text) RETURNS text
LANGUAGE sql STABLE SET search_path TO 'public' AS $$
    SELECT least(nom_cle(a), nom_cle(b)) || '|' || greatest(nom_cle(a), nom_cle(b))
$$;

-- ---------- File d'envoi vers LiveXperience ----------

CREATE TABLE IF NOT EXISTS public.livex_envois (
    inscription_id uuid PRIMARY KEY REFERENCES public.inscriptions(id) ON DELETE CASCADE,
    statut text NOT NULL DEFAULT 'a_faire'
        CHECK (statut IN ('a_faire', 'licence_manquante', 'en_cours', 'fait', 'deja', 'erreur', 'abandon')),
    tentatives integer NOT NULL DEFAULT 0,
    ev_id integer,
    ei integer,
    message text,
    cree_le timestamptz NOT NULL DEFAULT now(),
    maj_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.livex_envois ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS livex_envois_staff ON public.livex_envois;
CREATE POLICY livex_envois_staff ON public.livex_envois FOR SELECT TO authenticated USING (est_staff());
REVOKE ALL ON public.livex_envois FROM anon;

CREATE OR REPLACE FUNCTION public.livex_envoi_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE e public.livex_envois;
BEGIN
    IF NEW.statut = 'inscrite' AND (TG_OP = 'INSERT' OR OLD.statut IS DISTINCT FROM 'inscrite') THEN
        INSERT INTO livex_envois (inscription_id) VALUES (NEW.id) ON CONFLICT (inscription_id) DO NOTHING;
    ELSIF TG_OP = 'UPDATE' AND OLD.statut = 'inscrite' AND NEW.statut <> 'inscrite' THEN
        SELECT * INTO e FROM livex_envois WHERE inscription_id = NEW.id;
        IF e.statut IN ('fait', 'deja') THEN
            PERFORM alerter_staff('À retirer de LiveXperience — ' || libelle_tournoi(NEW.tournoi_id),
                'La paire ' || nom_joueur(NEW.joueur1_id) || ' / ' || nom_joueur(NEW.joueur2_id)
                    || ' n''est plus inscrite sur le site, mais elle est toujours dans LiveXperience'
                    || coalesce(' (ligne n° ' || e.ei || ')', '') || ' : à retirer à la main.', NEW.id);
        END IF;
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_inscriptions_livex ON public.inscriptions;
CREATE TRIGGER trg_inscriptions_livex AFTER INSERT OR UPDATE OF statut ON public.inscriptions
    FOR EACH ROW EXECUTE FUNCTION public.livex_envoi_trigger();

-- Prend la prochaine paire à envoyer et renvoie le corps attendu par le webhook pilotage-inscription
-- (NULL s'il n'y a rien). Appelée par n8n seulement (rôle postgres).
CREATE OR REPLACE FUNCTION public.livex_envoi_suivant() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE r record; l1 text; l2 text; lx record;
BEGIN
    -- Un envoi coupé en route (n8n arrêté) repart en erreur, donc sera retenté.
    UPDATE livex_envois SET statut = 'erreur', message = 'envoi interrompu', maj_le = now()
    WHERE statut = 'en_cours' AND maj_le < now() - interval '15 minutes';

    FOR r IN
        SELECT e.*, i.tournoi_id, i.joueur1_id, i.joueur2_id, i.licence1, i.licence2,
               t.nom, t.date, t.categorie, t.genre, t.homologue
        FROM livex_envois e
        JOIN inscriptions i ON i.id = e.inscription_id AND i.statut = 'inscrite'
        JOIN tournois t ON t.id = i.tournoi_id AND t.date >= (now() AT TIME ZONE 'Europe/Paris')::date
        WHERE e.statut IN ('a_faire', 'licence_manquante')
           OR (e.statut = 'erreur' AND e.tentatives < 3 AND e.maj_le < now() - interval '10 minutes')
        ORDER BY e.cree_le
        FOR UPDATE OF e SKIP LOCKED
    LOOP
        -- Déjà saisie à la main dans LiveXperience : rien à écrire.
        SELECT * INTO lx FROM livex_paires p
        WHERE p.tournoi_id = r.tournoi_id
          AND paire_cle(p.joueur1, p.joueur2) = paire_cle(nom_joueur(r.joueur1_id), nom_joueur(r.joueur2_id))
        LIMIT 1;
        IF FOUND THEN
            UPDATE livex_envois SET statut = 'deja', ei = lx.lx_id, message = 'déjà dans LiveXperience', maj_le = now()
            WHERE inscription_id = r.inscription_id;
            CONTINUE;
        END IF;

        l1 := coalesce(r.licence1, (SELECT licence FROM joueurs WHERE id = r.joueur1_id));
        l2 := coalesce(r.licence2, (SELECT licence FROM joueurs WHERE id = r.joueur2_id));
        IF r.homologue AND (l1 IS NULL OR l2 IS NULL) THEN
            IF r.statut <> 'licence_manquante' THEN
                UPDATE livex_envois SET statut = 'licence_manquante', message = 'licence manquante', maj_le = now()
                WHERE inscription_id = r.inscription_id;
                PERFORM alerter_staff('Licence manquante — ' || libelle_tournoi(r.tournoi_id),
                    'La paire ' || nom_joueur(r.joueur1_id) || ' / ' || nom_joueur(r.joueur2_id)
                        || ' n''a pas pu être inscrite dans LiveXperience : il manque la licence de '
                        || concat_ws(' et ', CASE WHEN l1 IS NULL THEN nom_joueur(r.joueur1_id) END,
                                             CASE WHEN l2 IS NULL THEN nom_joueur(r.joueur2_id) END)
                        || '. Elle partira seule dès que la licence sera connue.', r.inscription_id);
            END IF;
            CONTINUE;
        END IF;

        UPDATE livex_envois SET statut = 'en_cours', tentatives = tentatives + 1, maj_le = now()
        WHERE inscription_id = r.inscription_id;
        RETURN jsonb_build_object(
            'inscription_id', r.inscription_id,
            'corps', jsonb_build_object(
                'joueurs', jsonb_build_array(
                    jsonb_build_object('nom', nom_joueur(r.joueur1_id), 'licence', l1),
                    jsonb_build_object('nom', nom_joueur(r.joueur2_id), 'licence', l2)),
                'tournoi', jsonb_build_object(
                    'categorie', r.categorie, 'date', r.date, 'texte', r.nom,
                    'genre', CASE r.genre WHEN 'messieurs' THEN 'H' WHEN 'dames' THEN 'F' WHEN 'mixte' THEN 'mixte' END,
                    'creneau', CASE WHEN extensions.unaccent(lower(r.nom)) LIKE '%soiree%' THEN 'soiree'
                                    WHEN extensions.unaccent(lower(r.nom)) LIKE '%journee%' THEN 'journee' END)));
    END LOOP;
    RETURN NULL;
END $$;

-- Rend la réponse du webhook pilotage-inscription (dernier appel). Échec définitif = alerte staff.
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
    IF nouveau = 'abandon' THEN
        PERFORM alerter_staff('Pas inscrite dans LiveXperience — ' || libelle_tournoi(i.tournoi_id),
            'La paire ' || nom_joueur(i.joueur1_id) || ' / ' || nom_joueur(i.joueur2_id)
                || ' est inscrite sur le site mais n''a pas pu être ajoutée dans LiveXperience : ' || msg
                || E'\nÀ saisir à la main dans LiveXperience.', p_inscription);
    END IF;
    RETURN nouveau;
END $$;

REVOKE ALL ON FUNCTION public.livex_envoi_suivant() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.livex_envoi_resultat(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.livex_envoi_trigger() FROM PUBLIC, anon, authenticated;

-- ---------- Paires LX qui ne sont pas des paires du site ----------

CREATE OR REPLACE VIEW public.livex_paires_seules WITH (security_invoker = true) AS
SELECT l.* FROM public.livex_paires l
WHERE NOT EXISTS (
    SELECT 1 FROM public.inscriptions i
    WHERE i.tournoi_id = l.tournoi_id AND i.statut IN ('inscrite', 'liste_attente')
      AND public.paire_cle(public.nom_joueur(i.joueur1_id), public.nom_joueur(i.joueur2_id))
        = public.paire_cle(l.joueur1, l.joueur2))
  AND NOT EXISTS (SELECT 1 FROM public.livex_envois e WHERE e.ei = l.lx_id AND e.statut IN ('fait', 'deja'));
REVOKE ALL ON public.livex_paires_seules FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.paires_tournoi(p_tournoi uuid)
 RETURNS TABLE(statut text, rang_attente integer, joueur1 text, joueur2 text, rang1 integer, rang2 integer, poids integer, pts1 integer, pts2 integer, inscrit_le timestamp with time zone)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
    SELECT * FROM (
        SELECT i.statut,
               CASE WHEN i.statut = 'liste_attente' THEN
                   (row_number() OVER (PARTITION BY i.statut ORDER BY i.cree_le))::int END,
               nom_joueur(i.joueur1_id), nom_joueur(i.joueur2_id), i.rang1, i.rang2, i.poids::integer,
               NULL::integer, NULL::integer, i.cree_le
        FROM inscriptions i JOIN tournois t ON t.id = i.tournoi_id
        WHERE i.tournoi_id = p_tournoi AND t.publie AND i.statut IN ('inscrite', 'liste_attente')
        UNION ALL
        SELECT 'inscrite', NULL::integer, l.joueur1, COALESCE(l.joueur2, 'partenaire à confirmer'),
               l.rang1, l.rang2, l.poids, l.pts1, l.pts2, NULL::timestamptz
        FROM livex_paires_seules l JOIN tournois t ON t.id = l.tournoi_id
        WHERE l.tournoi_id = p_tournoi AND t.publie
    ) p ORDER BY 1, 7 NULLS LAST
$function$;

CREATE OR REPLACE FUNCTION public.pilotage_inscrits(p_tournoi uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
 SET search_path TO 'pilotage', 'public', 'pg_temp'
AS $function$
DECLARE t public.tournois; r jsonb;
BEGIN
    PERFORM pilotage.exiger('tournois.voir');
    SELECT * INTO t FROM public.tournois WHERE id = p_tournoi;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT jsonb_build_object(
        'paires', COALESCE((SELECT jsonb_agg(p ORDER BY p.statut, p.poids NULLS LAST) FROM (
            SELECT i.statut, 'Site' AS source, public.nom_joueur(i.joueur1_id) AS joueur1,
                   public.nom_joueur(i.joueur2_id) AS joueur2, i.poids::integer AS poids
            FROM public.inscriptions i
            WHERE i.tournoi_id = p_tournoi AND i.statut IN ('inscrite', 'liste_attente')
            UNION ALL
            SELECT 'inscrite', 'LiveXperience', l.joueur1, COALESCE(l.joueur2, 'partenaire à confirmer'), l.poids
            FROM public.livex_paires_seules l WHERE l.tournoi_id = p_tournoi
        ) p), '[]'::jsonb),
        'tenup', COALESCE((SELECT jsonb_agg(jsonb_build_object('nom', v.nom, 'prenom', v.prenom,
                    'rang', v.rang, 'statut', v.statut) ORDER BY v.nom, v.prenom)
            FROM com.tournois_voisins_inscrits v
            WHERE v.club_tournoi ILIKE '%rebond%' AND v.date = t.date AND v.categorie = t.categorie
              AND v.nature = CASE t.genre WHEN 'messieurs' THEN 'DM' WHEN 'dames' THEN 'DD' WHEN 'mixte' THEN 'DX' END
        ), '[]'::jsonb)) INTO r;
    RETURN r;
END $function$;

CREATE OR REPLACE VIEW pilotage.tournois_a_venir AS
 WITH tenup AS (
         SELECT v.date, v.categorie, v.nature,
            count(*) FILTER (WHERE v.statut <> 'attente') AS joueurs,
            count(*) FILTER (WHERE v.statut = 'attente') AS joueurs_attente,
            max(v.vu_le) AS vu_le
           FROM com.tournois_voisins_inscrits v
          WHERE v.club_tournoi ~~* '%rebond%'
          GROUP BY v.date, v.categorie, v.nature
        ), base AS (
         SELECT t.id, t.nom, t.date, t.nb_terrains, t.phase, t.status, t.format_score, t.notes, t.created_at,
            t.updated_at, t.no_ad, t.mode_classement, t.homologue, t.repos_min_minutes, t.duree_match_minutes,
            t.tirage_seed, t.tirage_at, t.tirage_ordre, t.tirage_live, t.heure_debut, t.heure_fin, t.categorie,
            t.genre, t.nb_equipes_max, t.nb_inscrits, t.prix_par_joueur, t.description, t.lien_inscription,
            t.juge_arbitre, t.publie, t.inscription_en_ligne, t.inscriptions_fermees, t.date_limite_inscription,
            t.resultats_le,
            (SELECT count(*) FROM public.inscriptions i WHERE i.tournoi_id = t.id AND i.statut = 'inscrite') AS site,
            (SELECT count(*) FROM public.inscriptions i WHERE i.tournoi_id = t.id AND i.statut = 'liste_attente') AS attente_site,
            (SELECT count(*) FROM public.livex_paires_seules l WHERE l.tournoi_id = t.id) AS lx,
            (SELECT count(*) FROM public.equipes e WHERE e.tournoi_id = t.id) AS equipes,
            (ceil(COALESCE(n.joueurs, 0)::numeric / 2.0))::integer AS tenup,
            (ceil(COALESCE(n.joueurs_attente, 0)::numeric / 2.0))::integer AS attente_tenup,
            n.vu_le AS tenup_vu_le
           FROM public.tournois t
             LEFT JOIN tenup n ON n.date = t.date AND n.categorie = t.categorie AND n.nature =
                CASE t.genre WHEN 'messieurs' THEN 'DM' WHEN 'dames' THEN 'DD' WHEN 'mixte' THEN 'DX' ELSE NULL END
          WHERE t.date >= (now() AT TIME ZONE 'Europe/Paris')::date AND t.status = ANY (ARRAY['planifie', 'actif'])
        )
 SELECT id, date, heure_debut, heure_fin, nom, categorie, genre, status, publie, nb_equipes_max, prix_par_joueur,
    site, lx, tenup, (attente_site + attente_tenup) AS attente, tenup_vu_le,
    (GREATEST(nb_inscrits::bigint, equipes, site + lx, tenup::bigint))::integer AS inscrits
   FROM base;

-- ---------- Licence obligatoire (tournoi homologué) ----------

CREATE OR REPLACE FUNCTION public.inscrire_paire(p_tournoi uuid, p_j1 jsonb, p_j2 jsonb, p_message text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    t record; v_j1 uuid; v_j2 uuid; r1 record; r2 record; motif text;
    v_statut text; v_id uuid; v_position integer; occupees integer; deja text;
    v_l1 text; v_l2 text;
BEGIN
    SELECT * INTO t FROM tournois WHERE id = p_tournoi FOR UPDATE;
    IF NOT FOUND OR NOT t.publie OR t.status <> 'planifie' THEN
        RAISE EXCEPTION 'Ce tournoi n''est pas ouvert aux inscriptions' USING ERRCODE = '22023';
    END IF;
    IF NOT t.inscription_en_ligne OR t.inscriptions_fermees
       OR t.date < current_date OR (t.date_limite_inscription IS NOT NULL AND now() > t.date_limite_inscription) THEN
        RAISE EXCEPTION 'Les inscriptions en ligne sont fermées pour ce tournoi' USING ERRCODE = '22023';
    END IF;
    IF nullif(trim(p_j1->>'email'), '') IS NULL OR nullif(trim(p_j1->>'telephone'), '') IS NULL THEN
        RAISE EXCEPTION 'E-mail et téléphone obligatoires pour le joueur qui inscrit la paire' USING ERRCODE = '22023';
    END IF;
    IF nullif(trim(p_j2->>'email'), '') IS NULL AND nullif(trim(p_j2->>'telephone'), '') IS NULL THEN
        RAISE EXCEPTION 'Indiquez l''e-mail ou le téléphone de votre partenaire, pour qu''il confirme' USING ERRCODE = '22023';
    END IF;
    IF (nullif(trim(p_j1->>'licence'), '') IS NOT NULL AND licence_normalisee(p_j1->>'licence') IS NULL)
       OR (nullif(trim(p_j2->>'licence'), '') IS NOT NULL AND licence_normalisee(p_j2->>'licence') IS NULL) THEN
        RAISE EXCEPTION 'Numéro de licence FFT invalide (7 chiffres, parfois suivis d''une lettre)' USING ERRCODE = '22023';
    END IF;

    v_j1 := joueur_pour_inscription(p_j1);
    v_j2 := joueur_pour_inscription(p_j2);
    IF v_j1 = v_j2 THEN RAISE EXCEPTION 'Les deux joueurs sont la même personne' USING ERRCODE = '22023'; END IF;

    v_l1 := coalesce(licence_normalisee(p_j1->>'licence'), (SELECT licence FROM joueurs WHERE id = v_j1));
    v_l2 := coalesce(licence_normalisee(p_j2->>'licence'), (SELECT licence FROM joueurs WHERE id = v_j2));
    IF t.homologue THEN
        IF v_l1 IS NULL OR v_l2 IS NULL THEN
            RAISE EXCEPTION 'Tournoi homologué : le numéro de licence FFT de % est obligatoire',
                nom_joueur(CASE WHEN v_l1 IS NULL THEN v_j1 ELSE v_j2 END) USING ERRCODE = '22023';
        END IF;
        IF v_l1 = v_l2 THEN RAISE EXCEPTION 'Les deux numéros de licence sont identiques' USING ERRCODE = '22023'; END IF;
    END IF;

    -- Un joueur ne peut être que dans une paire active par tournoi.
    SELECT nom_joueur(j) INTO deja FROM (VALUES (v_j1), (v_j2)) AS v(j)
    WHERE EXISTS (SELECT 1 FROM inscriptions i WHERE i.tournoi_id = p_tournoi AND i.statut IN ('inscrite', 'liste_attente')
                  AND j IN (i.joueur1_id, i.joueur2_id))
       OR EXISTS (SELECT 1 FROM equipes e WHERE e.tournoi_id = p_tournoi AND j IN (e.joueur_j1_id, e.joueur_j2_id))
    LIMIT 1;
    IF deja IS NOT NULL THEN
        RAISE EXCEPTION '% est déjà inscrit·e à ce tournoi', deja USING ERRCODE = '23505';
    END IF;

    SELECT fft_rang AS rang, genre INTO r1 FROM joueurs WHERE id = v_j1;
    SELECT fft_rang AS rang, genre INTO r2 FROM joueurs WHERE id = v_j2;
    IF t.homologue THEN
        motif := fft_motif_inegibilite(t.categorie, t.genre, r1.rang, coalesce(r1.genre, p_j1->>'genre'));
        IF motif IS NOT NULL THEN RAISE EXCEPTION '% : %', nom_joueur(v_j1), motif USING ERRCODE = '22023'; END IF;
        motif := fft_motif_inegibilite(t.categorie, t.genre, r2.rang, coalesce(r2.genre, p_j2->>'genre'));
        IF motif IS NOT NULL THEN RAISE EXCEPTION '% : %', nom_joueur(v_j2), motif USING ERRCODE = '22023'; END IF;
    END IF;

    -- Licence retenue en base seulement si elle manquait : un formulaire public n'écrase jamais une licence connue.
    UPDATE joueurs SET licence = v_l1 WHERE id = v_j1 AND licence IS NULL AND v_l1 IS NOT NULL;
    UPDATE joueurs SET licence = v_l2 WHERE id = v_j2 AND licence IS NULL AND v_l2 IS NOT NULL;

    occupees := places_occupees(p_tournoi);
    -- Tant que des paires attendent, une nouvelle arrivée passe derrière elles.
    v_statut := CASE WHEN (t.nb_equipes_max IS NOT NULL AND occupees >= t.nb_equipes_max) OR nb_liste_attente(p_tournoi) > 0
                     THEN 'liste_attente' ELSE 'inscrite' END;

    INSERT INTO inscriptions (tournoi_id, joueur1_id, joueur2_id, statut, rang1, rang2, poids, message, partenaire_confirme, licence1, licence2)
    VALUES (p_tournoi, v_j1, v_j2, v_statut, r1.rang, r2.rang,
            fft_rang_pour_poids(r1.rang, coalesce(r1.genre, p_j1->>'genre'), t.genre)
          + fft_rang_pour_poids(r2.rang, coalesce(r2.genre, p_j2->>'genre'), t.genre),
            nullif(trim(p_message), ''), false, v_l1, v_l2)
    RETURNING id INTO v_id;
    IF v_statut = 'inscrite' THEN PERFORM creer_equipe_inscription(v_id); END IF;

    v_position := CASE WHEN v_statut = 'liste_attente' THEN
        (SELECT count(*) FROM inscriptions WHERE tournoi_id = p_tournoi AND statut = 'liste_attente'
         AND cree_le <= (SELECT cree_le FROM inscriptions WHERE id = v_id)) END;

    PERFORM notifier(v_j1, 'inscription',
        CASE v_statut WHEN 'inscrite' THEN 'Inscription confirmée' ELSE 'Inscription en liste d''attente' END,
        CASE v_statut WHEN 'inscrite' THEN 'Votre paire avec ' || nom_joueur(v_j2) || ' est inscrite au ' || libelle_tournoi(p_tournoi) || '.'
             ELSE 'Le ' || libelle_tournoi(p_tournoi) || ' est complet : votre paire avec ' || nom_joueur(v_j2)
                  || ' est en liste d''attente (position ' || v_position || '). Vous serez prévenus si une place se libère.' END,
        v_id);
    PERFORM notifier(v_j2, 'invitation', nom_joueur(v_j1) || ' vous a inscrit·e à un tournoi',
        nom_joueur(v_j1) || ' vous a inscrit·e avec lui/elle au ' || libelle_tournoi(p_tournoi)
        || CASE v_statut WHEN 'liste_attente' THEN ' (liste d''attente, position ' || v_position || ')' ELSE '' END
        || '. Merci de confirmer votre participation depuis votre espace joueur.', v_id);

    RETURN jsonb_build_object(
        'inscription', v_id, 'statut', v_statut, 'position', v_position,
        'lien', lien_si_nouveau(v_j1));
END;
$function$;

-- Paires déjà inscrites sur le site pour un tournoi à venir : elles partent aussi (déjà dans LX = « deja »).
INSERT INTO public.livex_envois (inscription_id)
SELECT i.id FROM public.inscriptions i JOIN public.tournois t ON t.id = i.tournoi_id
WHERE i.statut = 'inscrite' AND t.date >= (now() AT TIME ZONE 'Europe/Paris')::date
ON CONFLICT (inscription_id) DO NOTHING;
