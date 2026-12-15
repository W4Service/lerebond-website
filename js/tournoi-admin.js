/* ============================================
   TOURNOI ADMIN
   - Gestion complète d'un tournoi : création, équipes, poules, matchs, scores
   - Phase 1 : poules + matchs round-robin
   ============================================ */
(function () {
    var supa = window.LeRebondSupa;
    if (!supa) { alert('Erreur: Supabase non initialisé'); return; }

    // State
    var currentTournoi = null;
    var poules = [];
    var equipes = [];
    var matchs = [];
    var joueurs = []; // cache de tous les joueurs (pour autocomplete + résolution)
    // Joueur du classement FFT choisi dans les suggestions du formulaire d'ajout d'équipe.
    var choixFFT = { j1: null, j2: null };
    var rangNC = { H: null, F: null };    // rang d'un non classé (dernier classé + ex aequo + 1)
    var resultatsReplie = true;
    var archivedTournois = [];
    var closedTournois = [];
    var activeTab = 'matchs'; // 'matchs' | 'pointage'
    var convocations = []; // [{ joueur1_id, joueur2_id, convocation_heure }]
    var telephones = {};   // joueur_id → { telephone, source } (admin uniquement)
    // Avance de la convocation sur le premier match (échauffement, pointage).
    var AVANCE_CONVOCATION_MIN = 30;

    // Elements (sera initialisé après login)
    var els = {};

    // Toast helper (reuse logic from chrono-admin)
    function showToast(message, type) {
        var existing = document.getElementById('live-toast');
        if (existing) existing.remove();
        var el = document.createElement('div');
        el.id = 'live-toast';
        el.textContent = message;
        el.style.cssText = 'position:fixed;bottom:30px;left:50%;transform:translateX(-50%);z-index:9999;' +
            'padding:0.9rem 1.5rem;border-radius:12px;font-family:Kanit,sans-serif;font-weight:600;' +
            'font-size:0.95rem;color:#1a1a1a;box-shadow:0 8px 30px rgba(0,0,0,0.3);' +
            'background:' + (type === 'error' ? '#ea1a15' : '#f4c941') + ';';
        if (type === 'error') el.style.color = '#fff';
        document.body.appendChild(el);
        setTimeout(function () { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, 3000);
        setTimeout(function () { el.remove(); }, 3500);
    }

    // ===== Chargement des données =====

    async function loadActiveTournoi() {
        var [resActif, resArchivés, resCloses] = await Promise.all([
            supa.from('tournois').select('*').eq('status', 'actif').order('created_at', { ascending: false }).limit(1),
            supa.from('tournois').select('*').eq('status', 'archive').order('updated_at', { ascending: false }),
            supa.from('tournois').select('*').eq('status', 'cloture').order('updated_at', { ascending: false })
        ]);
        archivedTournois = resArchivés.data || [];
        closedTournois = resCloses.data || [];
        if (resActif.data && resActif.data.length > 0) {
            currentTournoi = resActif.data[0];
            await loadDetails();
        } else {
            currentTournoi = null;
            poules = []; equipes = []; matchs = [];
        }
        render();
    }

    async function restoreTournoi(id) {
        if (!confirm('Restaurer ce tournoi en actif ? Il redeviendra visible côté client.\n\nSi un autre tournoi est déjà actif, il sera archivé.')) return;
        // Archive le tournoi actif éventuel
        if (currentTournoi) {
            await supa.from('tournois').update({ status: 'archive', updated_at: new Date().toISOString() }).eq('id', currentTournoi.id);
        }
        var res = await supa.from('tournois').update({ status: 'actif', updated_at: new Date().toISOString() }).eq('id', id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        currentTournoi = res.data;
        await loadDetails();
        await loadActiveTournoi();
        showToast('Tournoi restauré', 'ok');
    }

    async function deleteTournoiArchive(id) {
        var t = archivedTournois.find(function (x) { return x.id === id; });
        var nom = t ? t.nom : 'ce tournoi';
        if (!confirm('⚠️ SUPPRIMER DÉFINITIVEMENT « ' + nom + ' » ?\n\nToutes les équipes, poules et matchs liés seront effacés. Cette action est irréversible.')) return;
        if (!confirm('Vraiment sûr ? Tape OK dans la prochaine boîte pour confirmer.')) return;
        var confirmText = prompt('Tape « SUPPRIMER » en majuscules pour confirmer :');
        if (confirmText !== 'SUPPRIMER') { showToast('Suppression annulée', 'error'); return; }
        // Cascade manuelle au cas où la DB n'a pas ON DELETE CASCADE
        await supa.from('matchs').delete().eq('tournoi_id', id);
        await supa.from('equipes').delete().eq('tournoi_id', id);
        await supa.from('poules').delete().eq('tournoi_id', id);
        var res = await supa.from('tournois').delete().eq('id', id);
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        archivedTournois = archivedTournois.filter(function (x) { return x.id !== id; });
        render();
        showToast('Tournoi supprimé', 'ok');
    }

    async function loadDetails() {
        if (!currentTournoi) return;
        var [resP, resE, resM, resJ] = await Promise.all([
            supa.from('poules').select('*').eq('tournoi_id', currentTournoi.id).order('ordre'),
            supa.from('equipes').select('*').eq('tournoi_id', currentTournoi.id).order('nom'),
            supa.from('matchs').select('*').eq('tournoi_id', currentTournoi.id).order('ordre'),
            supa.from('joueurs').select('*').order('nom')
        ]);
        poules = resP.data || [];
        equipes = resE.data || [];
        matchs = resM.data || [];
        joueurs = resJ.data || [];
        // Heures de convocation envoyées depuis le planning (inscriptions en
        // ligne). Les paires LiveXperience n'en ont pas : rien ne s'affiche.
        var resI = await supa.from('inscriptions')
            .select('joueur1_id, joueur2_id, convocation_heure')
            .eq('tournoi_id', currentTournoi.id).eq('statut', 'inscrite');
        convocations = (resI.error ? [] : (resI.data || [])).filter(function (x) { return x.convocation_heure; });
        // Téléphones (staff seulement, la fonction refuse le public). Avant la
        // migration 20261118, l'appel échoue : on n'affiche simplement rien.
        telephones = {};
        var resT = await supa.rpc('telephones_tournoi', { p_tournoi: currentTournoi.id });
        (resT.error ? [] : (resT.data || [])).forEach(function (t) { telephones[t.joueur_id] = t; });
        var resNC = await supa.from('fft_nc').select('genre, rang_nc').order('mois', { ascending: false }).limit(4);
        (resNC.data || []).forEach(function (n) { if (rangNC[n.genre] == null) rangNC[n.genre] = n.rang_nc; });
    }

    // Compare deux identités de joueur comme le fait la base : sans tenir compte de
    // la casse, des accents ni des espaces superflus. Sans ça, « Gael » ne reconnaît
    // pas « Gaël » et « Thomas » rate un « Thomas » suivi d'un espace : la détection
    // de doublon échoue et l'erreur SQL remonte brute.
    function normaliserIdentite(txt) {
        return String(txt == null ? '' : txt)
            .trim()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')   // retire les diacritiques
            .replace(/\s+/g, ' ');              // espaces multiples -> un seul
    }

    function memeJoueur(prenomA, nomA, prenomB, nomB) {
        return normaliserIdentite(prenomA) === normaliserIdentite(prenomB)
            && normaliserIdentite(nomA) === normaliserIdentite(nomB);
    }

    function findJoueur(id) {
        if (!id) return null;
        return joueurs.find(function (j) { return j.id === id; }) || null;
    }

    // Affichage d'une équipe : "Nom1 / Nom2" si liée à des joueurs, sinon fallback sur eq.nom (legacy).
    function equipeAffichage(eq) {
        if (!eq) return '?';
        var j1 = findJoueur(eq.joueur_j1_id);
        var j2 = findJoueur(eq.joueur_j2_id);
        if (j1 || j2) {
            var n1 = j1 ? j1.nom : '?';
            var n2 = j2 ? j2.nom : '?';
            return n1 + ' / ' + n2;
        }
        return eq.nom || '— sans nom —';
    }

    // Affichage 2 lignes (noms gros + prénoms petits dessous). Retourne un Node.
    // Si pas de joueurs liés, retourne juste le texte legacy sur 1 ligne.
    function equipeAffichage2L(eq) {
        if (!eq) return document.createTextNode('?');
        var j1 = findJoueur(eq.joueur_j1_id);
        var j2 = findJoueur(eq.joueur_j2_id);
        if (j1 || j2) {
            var n1 = j1 && j1.nom ? j1.nom : '?';
            var n2 = j2 && j2.nom ? j2.nom : '?';
            var prenoms = [];
            if (j1 && j1.prenom) prenoms.push(j1.prenom);
            if (j2 && j2.prenom) prenoms.push(j2.prenom);
            var wrap = el('span', { class: 'equipe-nom-2l' });
            var noms = el('span', { class: 'equipe-nom-2l__noms' }, n1 + ' / ' + n2);
            var badge = badgeTS(tetesDeSerie(), eq.id);
            if (badge) noms.appendChild(badge);
            wrap.appendChild(noms);
            if (prenoms.length) wrap.appendChild(el('span', { class: 'equipe-nom-2l__prenoms' }, prenoms.join(' · ')));
            return wrap;
        }
        var simple = el('span', null, eq.nom || '— sans nom —');
        var badgeSimple = badgeTS(tetesDeSerie(), eq.id);
        if (badgeSimple) simple.appendChild(badgeSimple);
        return simple;
    }

    // Crée ou retrouve un joueur (nom + prénom). Renvoie l'id.
    async function upsertJoueur(nom, prenom) {
        nom = (nom || '').trim();
        prenom = (prenom || '').trim();
        if (!nom || !prenom) return null;
        // Cherche dans le cache local d'abord
        var match = joueurs.find(function (j) {
            return memeJoueur(j.prenom, j.nom, prenom, nom);
        });
        if (match) return match.id;
        // Insert
        var res = await supa.from('joueurs').insert({ nom: nom, prenom: prenom }).select().single();
        if (res.error) {
            // Race condition : un autre client l'a peut-être créé entretemps
            console.error(res.error);
            // Retry via select
            var res2 = await supa.from('joueurs').select('*').ilike('nom', nom).ilike('prenom', prenom).limit(1);
            if (res2.data && res2.data[0]) {
                if (!joueurs.find(function (j) { return j.id === res2.data[0].id; })) joueurs.push(res2.data[0]);
                return res2.data[0].id;
            }
            showToast('Erreur joueur : ' + res.error.message, 'error');
            return null;
        }
        joueurs.push(res.data);
        return res.data.id;
    }

    // ===== Création tournoi =====

    async function createTournoi() {
        var nom = els.tNom.value.trim();
        if (!nom) { showToast('Donne un nom au tournoi', 'error'); return; }
        var nbTerrains = parseInt(els.tTerrains.value) || 1;
        var date = els.tDate.value || null;
        var format = els.tFormat.value || 'libre';
        var noAd = els.tNoAd ? !!els.tNoAd.checked : false;
        var modeClassement = (els.tModeClassement && els.tModeClassement.value) || 'niveau';

        var res = await supa.from('tournois').insert({
            nom: nom, nb_terrains: nbTerrains, date: date, format_score: format, no_ad: noAd,
            mode_classement: modeClassement,
            phase: 'preparation', status: 'actif'
        }).select().single();

        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        currentTournoi = res.data;
        await loadDetails();
        render();
        showToast('Tournoi créé', 'ok');
    }

    function isReadOnly() {
        return currentTournoi && currentTournoi.status === 'cloture';
    }
    function guardReadOnly() {
        if (isReadOnly()) {
            showToast('Tournoi clôturé : rouvre-le pour modifier.', 'error');
            return true;
        }
        return false;
    }

    async function archiveTournoi() {
        if (!currentTournoi) return;
        if (!confirm('Archiver ce tournoi ? Il ne sera plus visible côté client.')) return;
        var res = await supa.from('tournois').update({ status: 'archive', updated_at: new Date().toISOString() }).eq('id', currentTournoi.id);
        if (res.error) { showToast('Erreur', 'error'); console.error(res.error); return; }
        await loadActiveTournoi();
        showToast('Tournoi archivé', 'ok');
    }

    async function cloturerTournoi() {
        if (!currentTournoi) return;
        if (!confirm('Clôturer ce tournoi ?\n\nIl ne sera plus modifiable, mais restera visible côté client dans l\'historique. Tu pourras le rouvrir ou l\'archiver plus tard.')) return;
        var res = await supa.from('tournois').update({ status: 'cloture', updated_at: new Date().toISOString() }).eq('id', currentTournoi.id);
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        // Les places issues des matchs deviennent les résultats officiels (sans écraser une
        // place déjà saisie à la main). Elles restent modifiables dans « Résultats officiels ».
        var auto = {};
        computeClassementFinal().forEach(function (p) {
            var eq = p.equipe_id && equipes.find(function (e) { return e.id === p.equipe_id; });
            if (eq && eq.place_finale == null) auto[p.equipe_id] = p.place;
        });
        var nbAuto = Object.keys(auto).length;
        if (nbAuto) await enregistrerResultats(auto, true);
        await loadActiveTournoi();
        var sansPlace = equipes.filter(function (e) { return e.place_finale == null; }).length;
        showToast('Tournoi clôturé' + (nbAuto ? ' · ' + nbAuto + ' places enregistrées' : '')
            + (sansPlace ? ' · ' + sansPlace + ' équipe(s) sans place : complète les résultats' : ''), sansPlace ? 'error' : 'ok');
    }

    async function rouvrirTournoi(id) {
        if (!confirm('Rouvrir ce tournoi en actif ?\n\nIl redevient modifiable. Si un autre tournoi est déjà actif, il sera clôturé.')) return;
        if (currentTournoi) {
            await supa.from('tournois').update({ status: 'cloture', updated_at: new Date().toISOString() }).eq('id', currentTournoi.id);
        }
        var res = await supa.from('tournois').update({ status: 'actif', updated_at: new Date().toISOString() }).eq('id', id);
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        await loadActiveTournoi();
        showToast('Tournoi rouvert', 'ok');
    }

    async function archiverDepuisCloture(id) {
        if (!confirm('Archiver ce tournoi clôturé ? Il sera retiré de l\'historique public.')) return;
        var res = await supa.from('tournois').update({ status: 'archive', updated_at: new Date().toISOString() }).eq('id', id);
        if (res.error) { showToast('Erreur', 'error'); console.error(res.error); return; }
        await loadActiveTournoi();
        showToast('Tournoi archivé', 'ok');
    }

    async function updateTournoi(patch) {
        if (!currentTournoi) return;
        var res = await supa.from('tournois').update(Object.assign({}, patch, { updated_at: new Date().toISOString() })).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        currentTournoi = res.data;
        render();
    }

    // ===== Équipes =====

    async function addEquipe() { if (guardReadOnly()) return;
        var nomJ1 = els.eqNomJ1.value.trim();
        var prenomJ1 = els.eqPrenomJ1.value.trim();
        var nomJ2 = els.eqNomJ2.value.trim();
        var prenomJ2 = els.eqPrenomJ2.value.trim();
        if (!nomJ1 || !prenomJ1 || !nomJ2 || !prenomJ2) {
            showToast('Saisir nom + prénom des 2 joueurs', 'error');
            return;
        }
        var j1Id = await upsertJoueur(nomJ1, prenomJ1);
        var j2Id = await upsertJoueur(nomJ2, prenomJ2);
        if (!j1Id || !j2Id) return;
        if (j1Id === j2Id) {
            showToast('Un joueur ne peut pas être en double dans une équipe', 'error');
            return;
        }
        await enregistrerChoixFFT(j1Id, choixFFT.j1);
        await enregistrerChoixFFT(j2Id, choixFFT.j2);
        // On garde un 'nom' équipe pour la rétro-compat des requêtes order('nom'), construit côté serveur
        var nomEquipe = nomJ1 + ' / ' + nomJ2;
        var res = await supa.from('equipes').insert({
            tournoi_id: currentTournoi.id,
            nom: nomEquipe,
            joueur_j1_id: j1Id,
            joueur_j2_id: j2Id,
            // Le classement FFT connu des joueurs pré-remplit le poids de la paire.
            points_j1: rangFFT(j1Id),
            points_j2: rangFFT(j2Id)
        }).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        equipes.push(res.data);
        choixFFT = { j1: null, j2: null };
        els.eqNomJ1.value = '';
        els.eqPrenomJ1.value = '';
        els.eqNomJ2.value = '';
        els.eqPrenomJ2.value = '';
        els.eqNomJ1.focus();
        render();
    }

    // Rattache une fiche joueur à la ligne du classement FFT choisie dans les suggestions.
    async function enregistrerChoixFFT(joueurId, choix) {
        if (!joueurId || !choix) return;
        var patch = {
            fft_rang: choix.rang, fft_points: choix.points, fft_mois: choix.mois,
            genre: choix.genre, fft_statut: 'classe', fft_verifie_le: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };
        // L'identifiant FFT ne change pas d'un mois à l'autre : la mise à jour quotidienne
        // retrouvera ce joueur sans ambiguïté, même avec des homonymes.
        if (choix.id_crm) patch.fft_id_crm = choix.id_crm;
        if (choix.club) patch.fft_club = choix.club;
        if (choix.licence) patch.licence = choix.licence;
        var res = await supa.from('joueurs').update(patch).eq('id', joueurId).select().single();
        if (res.error) {
            showToast('Classement FFT non enregistré : ' + res.error.message, 'error');
            console.error(res.error);
            return;
        }
        var i = joueurs.findIndex(function (j) { return j.id === joueurId; });
        if (i >= 0) joueurs[i] = res.data;
    }

    // Rang FFT connu d'un joueur (null si jamais rattaché au classement).
    // C'est le rang, pas les points, qui fait le poids d'une paire.
    // Règles FFT (chapitre II) : un non classé compte « dernier classé + ex aequo + 1 » ;
    // une joueuse dans un tableau messieurs compte avec son équivalent masculin.
    // null si le joueur n'a pas encore été vérifié (on ne devine pas).
    function rangFFT(joueurId) {
        var j = findJoueur(joueurId);
        if (!j) return null;
        var tableau = currentTournoi && currentTournoi.genre;   // messieurs | dames | mixte | null (= messieurs)
        if (j.fft_rang == null) {
            if (j.fft_statut !== 'non_classe') return null;
            if (tableau === 'dames') return rangNC.F;
            if (tableau === 'mixte') return rangNC[j.genre === 'F' ? 'F' : 'H'];
            return rangNC.H;
        }
        if (j.genre === 'F' && tableau !== 'dames' && tableau !== 'mixte') {
            return FFTRecherche.rangEquivalentMessieurs(j.fft_rang);
        }
        return j.fft_rang;
    }

    // Complète les poids manquants des paires à partir du classement FFT des joueurs.
    // Ne remplace jamais une valeur déjà saisie.
    function patchClassementManquant(eq) {
        var patch = {};
        var r1 = rangFFT(eq.joueur_j1_id), r2 = rangFFT(eq.joueur_j2_id);
        if (eq.points_j1 == null && r1 != null) patch.points_j1 = r1;
        if (eq.points_j2 == null && r2 != null) patch.points_j2 = r2;
        return Object.keys(patch).length ? patch : null;
    }

    async function reprendreClassementsFFT() {
        if (guardReadOnly()) return;
        var maj = 0;
        for (var k = 0; k < equipes.length; k++) {
            var patch = patchClassementManquant(equipes[k]);
            if (!patch) continue;
            var res = await supa.from('equipes').update(patch).eq('id', equipes[k].id).select().single();
            if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); break; }
            equipes[k] = res.data;
            maj++;
        }
        render();
        showToast(maj + ' équipe' + (maj > 1 ? 's' : '') + ' complétée' + (maj > 1 ? 's' : ''), 'ok');
    }

    // Met à jour le classement FFT de toute la base joueurs depuis le dernier import.
    async function actualiserClassementsFFT() {
        var res = await supa.rpc('actualiser_classements_joueurs_staff');
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var r = res.data || {};
        var resJ = await supa.from('joueurs').select('*').order('nom');
        if (!resJ.error) joueurs = resJ.data || joueurs;
        render();
        var msg = ((r.par_licence || 0) + (r.par_nom || 0)) + ' joueurs rattachés au classement';
        if (r.homonymes) msg += ', ' + r.homonymes + ' homonymes à choisir à la main';
        if (r.non_trouves) msg += ', ' + r.non_trouves + ' non classés';
        showToast(msg, 'ok');
    }

    async function deleteEquipe(id) { if (guardReadOnly()) return;
        if (!confirm('Supprimer cette équipe ? Les matchs liés seront perdus.')) return;
        var res = await supa.from('equipes').delete().eq('id', id);
        if (res.error) { showToast('Erreur', 'error'); console.error(res.error); return; }
        equipes = equipes.filter(function (e) { return e.id !== id; });
        matchs = matchs.filter(function (m) { return m.equipe_a_id !== id && m.equipe_b_id !== id; });
        render();
    }

    async function assignEquipePoule(equipeId, pouleId) {
        var res = await supa.from('equipes').update({ poule_id: pouleId || null }).eq('id', equipeId).select().single();
        if (res.error) { showToast('Erreur', 'error'); console.error(res.error); return; }
        var i = equipes.findIndex(function (e) { return e.id === equipeId; });
        if (i >= 0) equipes[i] = res.data;
        render();
    }

    async function setEquipeNiveau(equipeId, niveau) {
        var n = (niveau === '' || niveau == null) ? null : Math.max(1, Math.min(10, parseInt(niveau, 10)));
        if (n !== null && isNaN(n)) return;
        var res = await supa.from('equipes').update({ niveau: n }).eq('id', equipeId).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var i = equipes.findIndex(function (e) { return e.id === equipeId; });
        if (i >= 0) equipes[i] = res.data;
        // pas de re-render complet — juste l'input qui a déjà changé
    }

    // Met à jour les points FFT d'un joueur (points_j1 ou points_j2). Renvoie l'équipe mise à jour pour rafraîchir l'affichage du poids.
    async function setEquipePoints(equipeId, joueurKey, points) {
        var n = (points === '' || points == null) ? null : Math.max(0, parseInt(points, 10));
        if (n !== null && isNaN(n)) return;
        var patch = {}; patch[joueurKey] = n;
        var res = await supa.from('equipes').update(patch).eq('id', equipeId).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var i = equipes.findIndex(function (e) { return e.id === equipeId; });
        if (i >= 0) equipes[i] = res.data;
    }

    async function setEquipeFlag(equipeId, flag, value) {
        if (guardReadOnly()) return;
        var patch = {}; patch[flag] = !!value;
        var res = await supa.from('equipes').update(patch).eq('id', equipeId).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var i = equipes.findIndex(function (e) { return e.id === equipeId; });
        if (i >= 0) equipes[i] = res.data;
    }

    // Renvoie le poids d'une équipe : niveau (mode niveau) ou points_j1+points_j2 (mode FFT). null si pas saisi.
    function equipePoids(eq) {
        if (currentTournoi && currentTournoi.mode_classement === 'fft') {
            if (eq.points_j1 == null && eq.points_j2 == null) return null;
            return (eq.points_j1 || 0) + (eq.points_j2 || 0);
        }
        return eq.niveau == null ? null : eq.niveau;
    }

    // Les deux échelles se lisent en sens inverse :
    //   - points FFT : le MEILLEUR a le MOINS de points (n°1 mondial = petit total)
    //   - niveau 1-10 : le meilleur a le plus grand nombre (10 = expert)
    // Cette fonction range toujours la meilleure paire en premier, quelle que soit
    // l'échelle. Les équipes sans poids saisi sont rejetées en fin de liste : on ne
    // peut pas les classer, donc jamais tête de série.
    function comparerForce(a, b) {
        var pa = equipePoids(a), pb = equipePoids(b);
        if (pa == null && pb == null) return equipeAffichage(a).localeCompare(equipeAffichage(b), 'fr');
        if (pa == null) return 1;
        if (pb == null) return -1;
        if (pa !== pb) {
            var fft = currentTournoi && currentTournoi.mode_classement === 'fft';
            return fft ? (pa - pb) : (pb - pa);
        }
        return equipeAffichage(a).localeCompare(equipeAffichage(b), 'fr');
    }

    // Trie une liste d'équipes de la plus forte à la plus faible.
    function trierParForce(liste) {
        return liste.slice().sort(comparerForce);
    }

    // ===== Têtes de série =====
    // Rang de tête de série d'une équipe : TS1 = la meilleure paire (cf. comparerForce,
    // qui sait que les points FFT se lisent à l'envers du niveau 1-10).
    // Les équipes sans poids saisi n'en ont pas.
    // Toutes les équipes sont numérotées, jusqu'à la dernière (demande du 04/12/2026).
    function tetesDeSerie() {
        // Formats à têtes de série exemptées ("4 TS + 2 poules de 3" et
        // "4 TS + 2 poules de 4") : les têtes de série sont exactement les
        // équipes hors poule, quel que soit leur poids saisi.
        if (isConfig4ts2p3() || isConfig4ts3p3() || isConfig4ts2p4() || isConfig6ts2p4()) {
            var out4 = {};
            var autres = trierParForce(equipes.filter(function (e) { return e.poule_id && equipePoids(e) != null; }));
            tsHorsPoule().concat(autres).forEach(function (eq, i) {
                out4[eq.id] = { rang: i + 1, poids: equipePoids(eq) };
            });
            return out4;
        }

        var avecPoids = equipes.filter(function (e) { return equipePoids(e) != null; });
        if (avecPoids.length === 0) return {};

        var tries = trierParForce(avecPoids);

        var out = {};
        tries.forEach(function (eq, i) {
            out[eq.id] = { rang: i + 1, poids: equipePoids(eq) };
        });
        return out;
    }

    // « TS3 · Nom / Nom », là où un badge n'est pas possible (vue tableau, tirage TV).
    function equipeAvecTS(eq) {
        var t = eq && tetesDeSerie()[eq.id];
        return (t ? 'TS' + t.rang + ' · ' : '') + equipeAffichage(eq);
    }

    // Badge "TS n" à accrocher à côté d'un nom d'équipe. null si pas tête de série.
    function badgeTS(ts, equipeId) {
        var t = ts && ts[equipeId];
        if (!t) return null;
        var modeFFT = currentTournoi && currentTournoi.mode_classement === 'fft';
        var detail = t.poids == null
            ? 'points non saisis'
            : (modeFFT
                ? t.poids + ' pts FFT pour la paire — au padel, moins de points = mieux classé'
                : 'niveau ' + t.poids + '/10');
        return el('span', {
            class: 'ts-badge' + (t.rang === 1 ? ' ts-badge--1' : ''),
            title: 'Tête de série n°' + t.rang + ' · ' + detail
        }, 'TS' + t.rang);
    }

    // ===== Répartition automatique par niveau =====


    async function repartirParNiveau() {
        console.log('[repartirParNiveau] appelé · readonly =', isReadOnly(), '· nb poules =', poules.length, '· nb équipes =', equipes.length);
        if (guardReadOnly()) return;
        if (poules.length === 0) { showToast('Crée au moins une poule avant de répartir.', 'error'); return; }
        if (equipes.length === 0) { showToast('Ajoute au moins une équipe.', 'error'); return; }
        var modeFFT = currentTournoi && currentTournoi.mode_classement === 'fft';
        var sansPoids = equipes.filter(function (e) { return equipePoids(e) == null; });
        if (sansPoids.length > 0) {
            var label = modeFFT ? 'points FFT' : 'niveau';
            if (!confirm(sansPoids.length + ' équipe(s) n\'ont pas de ' + label + ' et seront placées en bas.\n\nContinuer quand même ?')) return;
        }

        // En tournoi homologué, la répartition doit suivre le serpentin : les têtes de
        // série sont réparties une par poule, et les poules sont de force équivalente.
        // Le mode homogène regrouperait les meilleures paires dans la même poule — il
        // reste proposé pour les tournois internes, mais signalé comme non conforme.
        var homologue = !!(currentTournoi && currentTournoi.homologue);
        var mode = prompt(
            'Choisis la stratégie de répartition :\n\n' +
            '  1 — Poules de niveau' + (homologue ? ' ⚠️ NON CONFORME en tournoi homologué' : '') + '\n' +
            '       La Poule A regroupe les plus fortes paires, la Poule B les suivantes...\n' +
            '       Les têtes de série se retrouvent donc dans la même poule.\n\n' +
            '  2 — Serpentin' + (homologue ? ' ✅ RÈGLE FFT' : ' (recommandé)') + '\n' +
            '       Une tête de série par poule, puis distribution en zigzag.\n' +
            '       Les poules sont de force équivalente.\n\n' +
            (homologue
                ? 'Ce tournoi est homologué : le serpentin s\'impose.\n\n'
                : '') +
            'Tape 1 ou 2 :',
            homologue ? '2' : '2'
        );
        if (mode == null) return;
        mode = String(mode).trim();
        if (mode !== '1' && mode !== '2') { showToast('Choix invalide', 'error'); return; }

        if (homologue && mode === '1') {
            if (!confirm('⚠️ Tournoi homologué : les poules de niveau ne respectent pas la règle FFT.\n\n'
                + 'Le serpentin est la méthode attendue (une tête de série par poule, poules de force équivalente).\n\n'
                + 'Continuer quand même avec des poules de niveau ?')) return;
        }

        if (!confirm('Cette action va RÉASSIGNER toutes les équipes dans les poules. Confirmer ?')) return;

        // Les plus fortes paires d'abord (sens dépendant de l'échelle, cf. comparerForce).
        var sorted = trierParForce(equipes);

        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var nbPoules = poulesOrdonnees.length;
        var assignments = {};

        if (mode === '1') {
            // Homogène : on découpe en blocs séquentiels. Taille par poule = ceil/floor.
            var nbEquipes = sorted.length;
            var perPoule = Math.ceil(nbEquipes / nbPoules);
            sorted.forEach(function (eq, i) {
                var idx = Math.min(Math.floor(i / perPoule), nbPoules - 1);
                assignments[eq.id] = poulesOrdonnees[idx].id;
            });
        } else {
            // Serpentin : 0,1,2,3,3,2,1,0,0,1,2,3...
            sorted.forEach(function (eq, i) {
                var cycle = Math.floor(i / nbPoules);
                var pos = i % nbPoules;
                var idx = (cycle % 2 === 0) ? pos : (nbPoules - 1 - pos);
                assignments[eq.id] = poulesOrdonnees[idx].id;
            });
        }

        // Push en DB en parallèle
        var updates = Object.keys(assignments).map(function (eqId) {
            return supa.from('equipes').update({ poule_id: assignments[eqId] }).eq('id', eqId).select().single();
        });
        var results = await Promise.all(updates);
        var errors = results.filter(function (r) { return r.error; });
        if (errors.length > 0) {
            console.error(errors);
            showToast(errors.length + ' erreur(s) lors de la répartition', 'error');
        }
        results.forEach(function (r) {
            if (!r.data) return;
            var i = equipes.findIndex(function (e) { return e.id === r.data.id; });
            if (i >= 0) equipes[i] = r.data;
        });

        render();
        showToast('Équipes réparties (' + (mode === '1' ? 'poules de niveau' : 'serpentin') + ')', 'ok');
    }

    // ===== Poules =====

    async function addPoule() {
        if (guardReadOnly()) return;
        var nom = els.pNom.value.trim();
        var terrain = parseInt(els.pTerrain.value) || null;
        if (!nom) { showToast('Saisir un nom de poule', 'error'); return; }
        var ordre = poules.length;
        var res = await supa.from('poules').insert({ tournoi_id: currentTournoi.id, nom: nom, terrain: terrain, ordre: ordre }).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        poules.push(res.data);
        els.pNom.value = '';
        render();
    }

    async function deletePoule(id) {
        console.log('[deletePoule] appelé avec id =', id, '· readonly =', isReadOnly(), '· status tournoi =', currentTournoi && currentTournoi.status);
        if (guardReadOnly()) return;
        if (!confirm('Supprimer cette poule ? Les équipes et matchs liés seront détachés.')) { console.log('[deletePoule] annulé par l\'utilisateur'); return; }
        var res = await supa.from('poules').delete().eq('id', id);
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error('[deletePoule] erreur Supabase :', res.error); return; }
        console.log('[deletePoule] poule supprimée en base');
        poules = poules.filter(function (p) { return p.id !== id; });
        equipes.forEach(function (e) { if (e.poule_id === id) e.poule_id = null; });
        matchs = matchs.filter(function (m) { return m.poule_id !== id; });
        render();
    }

    async function updatePouleTerrain(pouleId, terrain) {
        var res = await supa.from('poules').update({ terrain: terrain || null }).eq('id', pouleId).select().single();
        if (res.error) { showToast('Erreur', 'error'); return; }
        var i = poules.findIndex(function (p) { return p.id === pouleId; });
        if (i >= 0) poules[i] = res.data;
        render();
    }

    // ===== Génération des matchs =====

    function shuffle(arr) {
        var a = arr.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    // Construit les matchs d'une poule selon le format choisi.
    // - 'round_robin' : toutes les paires
    // - 'croise4'     : format 4 équipes avec dépendances (M3=PM2/GM1, M4=GM2/PM1, M5=PM1/PM2, M6=GM1/GM2)
    // Algo "circle" du round-robin : génère N-1 vagues (ou N pour N pair) où chaque équipe joue
    // au plus 1 match par vague. Renvoie un tableau de vagues : [ [[a,b], [c,d]], [[a,c], [b,d]], ... ]
    function roundRobinSchedule(eqs) {
        var n = eqs.length;
        if (n < 2) return [];
        // Si nb impair, on ajoute un "bye" virtuel (équipe qui se repose)
        var teams = eqs.slice();
        if (n % 2 === 1) { teams.push(null); n++; }
        var rounds = [];
        for (var r = 0; r < n - 1; r++) {
            var round = [];
            for (var i = 0; i < n / 2; i++) {
                var a = teams[i];
                var b = teams[n - 1 - i];
                if (a && b) round.push([a, b]);
            }
            rounds.push(round);
            // Rotation : on fixe teams[0], on tourne les autres vers la droite
            teams = [teams[0]].concat([teams[n - 1]]).concat(teams.slice(1, n - 1));
        }
        return rounds;
    }

    function buildMatchsPoule(poule, format) {
        var eqs = equipes.filter(function (e) { return e.poule_id === poule.id; });
        var nbTerrains = currentTournoi.nb_terrains || 1;
        var seulePoule = poules.length === 1;
        // S'il n'y a qu'une seule poule, on limite à 2 terrains en parallèle (T1, T2)
        // et on ordonnance par vagues pour éviter les conflits d'équipes.
        var nbTerrainsUtilises = seulePoule ? Math.min(2, nbTerrains) : 1;
        var pickTerrain = function (i) {
            if (seulePoule) return ((i % nbTerrainsUtilises) + 1);
            return poule.terrain;
        };
        var base = { tournoi_id: currentTournoi.id, phase: 'poule', poule_id: poule.id, status: 'en_attente' };
        var out = [];
        var ordre = 0;

        if (format === 'croise4' && eqs.length === 4) {
            var picked = shuffle(eqs);
            // M1 : picked[0] vs picked[1]
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre), equipe_a_id: picked[0].id, equipe_b_id: picked[1].id })); ordre++;
            // M2 : picked[2] vs picked[3]
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre), equipe_a_id: picked[2].id, equipe_b_id: picked[3].id })); ordre++;
            // M3 : PM2 vs GM1
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre),
                equipe_a_source_ordre: 1, equipe_a_source_type: 'perdant',
                equipe_b_source_ordre: 0, equipe_b_source_type: 'gagnant' })); ordre++;
            // M4 : GM2 vs PM1
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre),
                equipe_a_source_ordre: 1, equipe_a_source_type: 'gagnant',
                equipe_b_source_ordre: 0, equipe_b_source_type: 'perdant' })); ordre++;
            // M5 : PM1 vs PM2 (petite finale)
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre),
                equipe_a_source_ordre: 0, equipe_a_source_type: 'perdant',
                equipe_b_source_ordre: 1, equipe_b_source_type: 'perdant' })); ordre++;
            // M6 : GM1 vs GM2 (grande finale)
            out.push(Object.assign({}, base, { ordre: ordre, terrain: pickTerrain(ordre),
                equipe_a_source_ordre: 0, equipe_a_source_type: 'gagnant',
                equipe_b_source_ordre: 1, equipe_b_source_type: 'gagnant' })); ordre++;
            return out;
        }

        // Round-robin ordonnancé par vagues (algorithme du cercle), quel que soit le
        // nombre de poules. Une double boucle i<j produit toutes les rencontres, mais
        // dans un ordre où la première équipe joue tous ses matchs d'affilée puis
        // n'apparaît plus : dans une poule de 5, A dispute les 4 premiers matchs à la
        // suite. L'algorithme du cercle répartit les rencontres en tours où chaque
        // équipe joue au plus une fois, ce qui donne à toutes le même temps de repos.
        var rounds = roundRobinSchedule(eqs);
        rounds.forEach(function (round) {
            round.forEach(function (pair, idxDansRound) {
                // Une seule poule : les matchs d'une même vague se répartissent sur les
                // terrains disponibles. Plusieurs poules : chacune a son terrain attitré,
                // les vagues ne servent alors qu'à espacer les matchs d'une même équipe.
                var terrain = seulePoule
                    ? ((idxDansRound % nbTerrainsUtilises) + 1)
                    : poule.terrain;
                out.push(Object.assign({}, base, {
                    ordre: ordre, terrain: terrain,
                    equipe_a_id: pair[0].id, equipe_b_id: pair[1].id
                }));
                ordre++;
            });
        });
        return out;
    }

    // Tous les matchs de poule aller sont-ils terminés ?
    function tousMatchsAllerTermines() {
        var allerMatchs = matchs.filter(function (m) {
            return m.phase === 'poule' && !m.is_retour;
        });
        if (allerMatchs.length === 0) return false;
        return allerMatchs.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
    }

    // Y a-t-il déjà des matchs retour générés ?
    function matchsRetourExistent() {
        return matchs.some(function (m) { return m.phase === 'poule' && m.is_retour; });
    }

    // Génère les matchs retour : pour chaque match aller, on inverse equipe_a et equipe_b.
    // Ordonnance les nouveaux matchs en vagues sans conflit, sur T1/T2 (si 1 seule poule).
    async function genererMatchsRetour() {
        if (guardReadOnly()) return;

        // Sélection des poules concernées : si les poules ont des tailles différentes,
        // on propose un menu pour choisir lesquelles. Sinon, toutes par défaut.
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var taillesParPoule = {};
        poulesOrdonnees.forEach(function (p) {
            taillesParPoule[p.id] = equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        var taillesUniques = Object.keys(taillesParPoule).map(function (k) { return taillesParPoule[k]; })
            .filter(function (v, i, a) { return a.indexOf(v) === i; });

        var poulesSelectionnees;
        if (taillesUniques.length > 1 && poulesOrdonnees.length > 1) {
            // Menu : 'all' / 'small' (poules de taille < max) / 'custom' par poule
            var maxTaille = Math.max.apply(null, taillesUniques);
            var minTaille = Math.min.apply(null, taillesUniques);
            var lignes = poulesOrdonnees.map(function (p, idx) {
                return '  ' + (idx + 1) + ' — ' + p.nom + ' (' + taillesParPoule[p.id] + ' équipes)';
            });
            var menu = 'Sur quelles poules veux-tu lancer les matchs retour ?\n\n' +
                '  A — Toutes les poules\n' +
                '  P — Uniquement les poules de ' + minTaille + ' équipes (' + poulesOrdonnees.filter(function (p) { return taillesParPoule[p.id] === minTaille; }).length + ' poule(s))\n' +
                '  G — Uniquement les poules de ' + maxTaille + ' équipes\n' +
                '  C — Choix personnalisé (saisir les numéros séparés par virgule, ex: "1,3")\n\n' +
                'Poules disponibles :\n' + lignes.join('\n') + '\n\nTape A, P, G ou C :';
            var choix = prompt(menu, 'P');
            if (choix == null) return;
            choix = String(choix).trim().toUpperCase();
            if (choix === 'A') {
                poulesSelectionnees = poulesOrdonnees.map(function (p) { return p.id; });
            } else if (choix === 'P') {
                poulesSelectionnees = poulesOrdonnees.filter(function (p) { return taillesParPoule[p.id] === minTaille; }).map(function (p) { return p.id; });
            } else if (choix === 'G') {
                poulesSelectionnees = poulesOrdonnees.filter(function (p) { return taillesParPoule[p.id] === maxTaille; }).map(function (p) { return p.id; });
            } else if (choix === 'C') {
                var saisie = prompt('Numéros des poules (séparés par virgule) :\n\n' + lignes.join('\n'), '1');
                if (saisie == null) return;
                var indices = saisie.split(',').map(function (s) { return parseInt(s.trim(), 10) - 1; }).filter(function (n) { return !isNaN(n) && n >= 0 && n < poulesOrdonnees.length; });
                if (indices.length === 0) { showToast('Aucune poule valide sélectionnée', 'error'); return; }
                poulesSelectionnees = indices.map(function (i) { return poulesOrdonnees[i].id; });
            } else {
                showToast('Choix invalide', 'error');
                return;
            }
        } else {
            poulesSelectionnees = poulesOrdonnees.map(function (p) { return p.id; });
        }

        // Vérif : aucune des poules sélectionnées n'a déjà des matchs retour
        var poulesAvecRetour = poulesSelectionnees.filter(function (pid) {
            return matchs.some(function (m) { return m.phase === 'poule' && m.is_retour && m.poule_id === pid; });
        });
        if (poulesAvecRetour.length > 0) {
            var nomsConflit = poules.filter(function (p) { return poulesAvecRetour.indexOf(p.id) >= 0; }).map(function (p) { return p.nom; }).join(', ');
            showToast('Les retours existent déjà pour : ' + nomsConflit, 'error');
            return;
        }

        // Confirmation finale + avertissement si l'aller n'est pas terminé sur les poules sélectionnées
        var matchsAllerSel = matchs.filter(function (m) {
            return m.phase === 'poule' && !m.is_retour && poulesSelectionnees.indexOf(m.poule_id) >= 0;
        });
        var allerTerminesSel = matchsAllerSel.length > 0 && matchsAllerSel.every(function (m) { return m.status === 'termine'; });
        var nomsPoulesSel = poulesOrdonnees.filter(function (p) { return poulesSelectionnees.indexOf(p.id) >= 0; }).map(function (p) { return p.nom; }).join(', ');
        var msg = 'Lancer les matchs retour pour : ' + nomsPoulesSel + ' ?\n\nChaque équipe rejouera contre toutes les autres dans l\'autre sens. Le classement prendra en compte aller + retour.';
        if (!allerTerminesSel) {
            msg = '⚠️ Tous les matchs aller des poules sélectionnées ne sont pas terminés.\n\n' + msg + '\n\nLes matchs retour seront ajoutés à la programmation.';
        }
        if (!confirm(msg)) return;

        var seulePoule = poulesSelectionnees.length === 1 && poules.length === 1;
        var nbTerrains = currentTournoi.nb_terrains || 1;
        var nbTerrainsUtilises = seulePoule ? Math.min(2, nbTerrains) : 1;

        // On regroupe les matchs aller par poule (seulement les poules sélectionnées)
        var byPoule = {};
        matchs.filter(function (m) {
            return m.phase === 'poule' && !m.is_retour && m.equipe_a_id && m.equipe_b_id
                && poulesSelectionnees.indexOf(m.poule_id) >= 0;
        }).forEach(function (m) {
            (byPoule[m.poule_id] = byPoule[m.poule_id] || []).push(m);
        });

        var newMatchs = [];
        // L'ordre des nouveaux matchs reprend après le dernier ordre existant
        var maxOrdre = matchs.reduce(function (acc, m) {
            return (m.phase === 'poule') ? Math.max(acc, m.ordre) : acc;
        }, -1);
        var ordre = maxOrdre + 1;

        Object.keys(byPoule).forEach(function (pouleId) {
            var poule = poules.find(function (p) { return p.id === pouleId; });
            if (!poule) return;
            // Reconstruire les paires d'équipes (sens inversé)
            var paires = byPoule[pouleId].map(function (m) {
                return { a: m.equipe_b_id, b: m.equipe_a_id };
            });
            // Ordonnancer en vagues pour éviter qu'une équipe joue 2 matchs en parallèle.
            // On parcourt les paires dans l'ordre des matchs aller (croissant) pour que
            // le retour recommence par les premiers matchs, pas par les derniers.
            var planifies = [];
            var restant = paires.slice();
            while (restant.length > 0) {
                var vague = [];
                var equipesVague = {};
                var reste = [];
                for (var i = 0; i < restant.length; i++) {
                    var p = restant[i];
                    if (equipesVague[p.a] || equipesVague[p.b]
                        || (seulePoule && vague.length >= nbTerrainsUtilises)) {
                        reste.push(p);
                        continue;
                    }
                    equipesVague[p.a] = true;
                    equipesVague[p.b] = true;
                    vague.push(p);
                }
                restant = reste;
                planifies.push(vague);
            }
            planifies.forEach(function (vague) {
                vague.forEach(function (pair, idxDansVague) {
                    var terrain = seulePoule ? ((idxDansVague % nbTerrainsUtilises) + 1) : poule.terrain;
                    newMatchs.push({
                        tournoi_id: currentTournoi.id, phase: 'poule', poule_id: pouleId,
                        status: 'en_attente',
                        ordre: ordre, terrain: terrain,
                        equipe_a_id: pair.a, equipe_b_id: pair.b,
                        is_retour: true
                    });
                    ordre++;
                });
            });
        });

        if (newMatchs.length === 0) {
            showToast('Aucun match retour à générer.', 'error');
            return;
        }
        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        // Recalculer aussi les placeholders éventuels de phase finale
        await propagateRangPoule();
        render();
        showToast(res.data.length + ' matchs retour générés', 'ok');
    }

    async function genererMatchsPoules() { if (guardReadOnly()) return;
        // Pour chaque poule, demander le format (si 4 équipes, proposer croisé)
        var formatsParPoule = {};
        for (var i = 0; i < poules.length; i++) {
            var p = poules[i];
            var nbEqs = equipes.filter(function (e) { return e.poule_id === p.id; }).length;
            if (nbEqs < 2) { formatsParPoule[p.id] = null; continue; }
            if (nbEqs === 4) {
                var useCroise = confirm(p.nom + ' (4 équipes) : utiliser le format croisé (M1, M2 tirés au sort, puis PM2/GM1, GM2/PM1, PM1/PM2, GM1/GM2) ?\n\nAnnuler = round-robin classique (toutes les paires).');
                formatsParPoule[p.id] = useCroise ? 'croise4' : 'round_robin';
            } else {
                formatsParPoule[p.id] = 'round_robin';
            }
        }

        if (!confirm('Générer tous les matchs de poule ? Les matchs de poule existants seront supprimés.')) return;

        await supa.from('matchs').delete().eq('tournoi_id', currentTournoi.id).eq('phase', 'poule');

        var newMatchs = [];
        poules.forEach(function (poule) {
            var fmt = formatsParPoule[poule.id];
            if (!fmt) return;
            newMatchs = newMatchs.concat(buildMatchsPoule(poule, fmt));
        });

        if (newMatchs.length === 0) {
            showToast('Aucun match à générer (poules vides ou avec 1 équipe)', 'error');
            return;
        }

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.filter(function (m) { return m.phase !== 'poule' });
        matchs = matchs.concat(res.data);

        await updateTournoi({ phase: 'poules' });

        // Pré-génère le squelette de phase finale dès maintenant (les placeholders se rempliront
        // au fur et à mesure des résultats de poule via propagateRangPoule).
        if (!matchs.some(function (m) { return m.phase === 'finale'; })) {
            await squeletteAutoSelonConfig();
        }

        showToast(newMatchs.length + ' matchs de poule générés', 'ok');
        render();
    }

    // ===== Catalogue des formats de phase finale =====
    // Chaque entrée décrit un format et sait dire s'il s'applique à la configuration
    // courante. On les présente TOUS au juge-arbitre, les inapplicables grisés avec
    // la raison — plutôt que de décider à sa place en silence.
    //
    //   id         : identifiant stable
    //   nom        : intitulé court
    //   detail     : ce que le format produit concrètement (places, nb de matchs)
    //   requis     : condition de configuration, en clair
    //   applicable : () => bool
    //   squelette  : génère le format avec des placeholders (avant/pendant les poules)
    //   finale     : génère le format avec les équipes réelles (poules terminées)
    //                (absent = on réutilise le squelette, les placeholders étant
    //                 résolus immédiatement par propagateRangPoule)
    function catalogueFormats() {
        var nbPoules = poules.length;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        }).sort(function (a, b) { return a - b; });
        var horsPoule = equipes.filter(function (e) { return !e.poule_id; }).length;
        var resume = nbPoules === 0
            ? 'aucune poule'
            : nbPoules + ' poule(s) de ' + tailles.join('+')
              + (horsPoule > 0 ? ' · ' + horsPoule + ' équipe(s) hors poule' : '');

        return {
            resume: resume,
            formats: [
                {
                    id: 'maison_4ts_2p3',
                    nom: '4 têtes de série + 2 poules de 3',
                    detail: 'Les 4 TS entrent en quarts contre les 2 premiers de chaque poule. '
                          + 'Demis, finale et petite finale (places 1-4), consolation (5-8), '
                          + '3es de poule (9-10). 13 matchs de phase finale.',
                    homologable: false,
                    requis: '2 poules de 3 + 4 équipes hors poule (10 équipes)',
                    compo: { poules: [3, 3], horsPoule: 4 },
                    applicable: isConfig4ts2p3,
                    squelette: genererSquelette4ts2p3,
                    finale: genererPhaseFinale4ts2p3
                },
                {
                    id: 'maison_4ts_3p3',
                    nom: '4 têtes de série + 3 poules de 3',
                    detail: 'Les 4 TS entrent en quarts contre les 3 premiers de poule et le '
                          + 'meilleur 2e. Demies, finale et petite finale (places 1-4), '
                          + 'consolation des perdants de quart (5-8). Les 2 autres 2es jouent '
                          + 'les places 9-10, les 3 troisièmes un triangulaire pour les places '
                          + '11-13. Classement complet de 1 à 13, 16 matchs de phase finale.',
                    homologable: false,
                    requis: '3 poules de 3 + 4 équipes hors poule (13 équipes)',
                    compo: { poules: [3, 3, 3], horsPoule: 4 },
                    applicable: isConfig4ts3p3,
                    squelette: genererSquelette4ts3p3
                },
                {
                    id: 'maison_4ts_2p4',
                    nom: '4 têtes de série + 2 poules de 4',
                    detail: 'Les 4 TS entrent en quarts contre les 2 premiers de chaque poule '
                          + '(poules croisées : TS1 contre le 2e B, TS4 contre le 1er A, etc.). '
                          + 'Demies, finale et petite finale (places 1-4), consolation des '
                          + 'perdants de quart (5-8). Les 3es se rencontrent pour les places '
                          + '9-10 et les 4es pour les places 11-12. Classement complet de 1 à 12, '
                          + '14 matchs de phase finale.',
                    homologable: false,
                    requis: '2 poules de 4 + 4 équipes hors poule (12 équipes)',
                    compo: { poules: [4, 4], horsPoule: 4 },
                    applicable: isConfig4ts2p4,
                    squelette: genererSquelette4ts2p4,
                    finale: genererPhaseFinale4ts2p4
                },
                {
                    id: 'maison_6ts_2p4',
                    nom: '6 têtes de série + 2 poules de 4',
                    detail: 'Les 6 TS entrent en quarts avec le 1er de chaque poule. TS 1 en bas du '
                          + 'tableau, TS 2 en haut, TS 3 et 4 tirées au sort (une par moitié), puis '
                          + 'TS 5, TS 6 et les deux 1ers de poule tirés au sort. Demies, finale et petite finale (places 1-4), consolation des '
                          + 'perdants de quart (5-8). Les 2es jouent les places 9-10, les 3es '
                          + '11-12, les 4es 13-14. Classement complet de 1 à 14, '
                          + '15 matchs de phase finale.',
                    homologable: false,
                    requis: '2 poules de 4 + 6 équipes hors poule (14 équipes)',
                    compo: { poules: [4, 4], horsPoule: 6 },
                    applicable: isConfig6ts2p4,
                    squelette: function () { return lancerTirageTableau(this, entrants6ts2p4(), poser6ts2p4); }
                },
                {
                    id: 'maison_2ts_3p4',
                    nom: '2 têtes de série + 3 poules de 4',
                    detail: 'Les 2 TS entrent en quarts avec les 2 premiers de chaque poule, '
                          + 'tirés au sort sans recroiser une même poule. Demies, finale et '
                          + 'petite finale (1-4), consolation (5-8). Les 3es et 4es jouent '
                          + 'deux triangulaires : places 9-11 et 12-14. 18 matchs de phase finale.',
                    requis: '3 poules de 4 + 2 équipes hors poule (14 équipes)',
                    homologable: false,
                    compo: { poules: [4, 4, 4], horsPoule: 2 },
                    applicable: isConfig2ts3p4,
                    squelette: function () { return genererPhaseFinale2ts3p4('triangulaires'); },
                    finale: function () { return genererPhaseFinale2ts3p4('triangulaires'); }
                },
                {
                    id: 'maison_2ts_3p4_court',
                    nom: '2 têtes de série + 3 poules de 4 · format court',
                    detail: 'Identique, mais les places 9-14 se jouent en matchs simples : '
                          + 'les 2 meilleurs 3es ensemble (9-10), le moins bon 3e contre le '
                          + 'meilleur 4e (11-12), les 2 moins bons 4es ensemble (13-14). '
                          + '15 matchs de phase finale, un seul par équipe éliminée.',
                    requis: '3 poules de 4 + 2 équipes hors poule (14 équipes)',
                    homologable: false,
                    compo: { poules: [4, 4, 4], horsPoule: 2 },
                    applicable: isConfig2ts3p4,
                    squelette: function () { return genererPhaseFinale2ts3p4('simples'); },
                    finale: function () { return genererPhaseFinale2ts3p4('simples'); }
                },
                {
                    id: 'maison_2p3',
                    nom: '2 poules de 3 · demies croisées',
                    detail: 'Les 2 premiers de chaque poule vont en demi-finales croisées '
                          + '(1er A contre 2e B), puis finale et petite finale pour les places 1-4. '
                          + 'Les deux 3es se disputent la 5e place. 5 matchs de phase finale.',
                    requis: '2 poules de 3 équipes (6 équipes)',
                    homologable: true,
                    compo: { poules: [3, 3], horsPoule: 0 },
                    applicable: isConfig2p3,
                    squelette: genererSquelette2p3,
                    finale: genererPhaseFinale2p3
                },
                {
                    id: 'maison_2p5',
                    nom: '2 poules de 5 · matchs de classement',
                    detail: 'Chaque rang donne un match : 1ers pour les places 1-2, '
                          + '2es pour 3-4, etc. jusqu\'aux 5es (9-10). 5 matchs.',
                    homologable: true,
                    requis: '2 poules de 5 équipes (10 équipes)',
                    compo: { poules: [5, 5], horsPoule: 0 },
                    applicable: isConfig2p5,
                    squelette: genererSquelette2p5,
                    finale: genererPhaseFinale2p5
                },
                {
                    id: 'maison_3p3',
                    nom: '3 poules de 3 · poules de classement',
                    detail: 'Trois triangulaires complets : Or (places 1-3), Argent (4-6), '
                          + 'Bronze (7-9). 9 matchs, chaque paire en joue 2.',
                    homologable: true,
                    requis: '3 poules de 3 équipes (9 équipes)',
                    compo: { poules: [3, 3, 3], horsPoule: 0 },
                    applicable: isConfig3p3,
                    squelette: genererSquelette3p3,
                    finale: genererPhaseFinale3p3
                },
                {
                    id: 'maison_3p3_tableau',
                    nom: '3 poules de 3 · demies + matchs de classement',
                    detail: 'Demi-finales avec les 3 premiers de poule et le meilleur 2e, puis '
                          + 'finale et petite finale (places 1-4). Les 2 autres 2es jouent les '
                          + 'places 5-6, les 3 troisièmes un triangulaire pour les places 7-9. '
                          + '8 matchs de phase finale.',
                    homologable: true,
                    requis: '3 poules de 3 équipes (9 équipes)',
                    compo: { poules: [3, 3, 3], horsPoule: 0 },
                    applicable: isConfig3p3,
                    squelette: function () { return genererSqueletteMaison3x4Tri(true); }
                },
                {
                    id: 'maison_3x4',
                    nom: '3 poules de 4 · tableau + matchs de placement',
                    detail: 'Demi-finales, finale et petite finale (1-4), puis un match '
                          + 'par paire de places : 5-6, 7-8, 9-10, 11-12.',
                    homologable: true,
                    requis: '3 poules de 4 équipes (12 équipes)',
                    compo: { poules: [4, 4, 4], horsPoule: 0 },
                    applicable: isConfig3p4,
                    squelette: genererSqueletteMaison3x4,
                    finale: genererPhaseFinaleMaison3x4
                },
                {
                    id: 'maison_3x4_tri',
                    nom: '3 poules de 4 · tableau + triangulaires',
                    detail: 'Comme ci-dessus pour les places 1-6, mais les places 7-9 et '
                          + '10-12 se jouent en triangulaire complet (chacun rencontre les 2 autres).',
                    homologable: true,
                    requis: '3 poules de 4 équipes (12 équipes)',
                    compo: { poules: [4, 4, 4], horsPoule: 0 },
                    applicable: isConfig3p4,
                    squelette: genererSqueletteMaison3x4Tri,
                    finale: genererPhaseFinaleMaison3x4Tri
                },
                {
                    id: 'tableau_16',
                    nom: '16 équipes · entrées échelonnées (16es → finale)',
                    detail: '8 équipes entrent en 16es, 4 en 8es, 4 en quarts (les paires '
                          + 'exemptées). Tout perdant continue en matchs de classement '
                          + 'jusqu\'à sa place : classement complet de 1 à 16. '
                          + '28 matchs, 3 au minimum par équipe, tous programmés d\'avance '
                          + 'avec leur créneau et leur terrain.',
                    homologable: true,
                    requis: '16 équipes, sans poules',
                    compo: { poules: [], horsPoule: 16 },
                    applicable: isConfigTableau16,
                    // L'ordre est saisi par le JA (tirage déjà fait sur papier)
                    // plutôt que tiré par l'application.
                    saisieOrdre: true,
                    squelette: async function () {
                        var ordre = await saisirOrdreTableau16();
                        if (!ordre) return;
                        await genererTableau16(ordre);
                    }
                },
                {
                    id: 'tableau_8',
                    nom: '8 équipes · tableau direct (quarts → finale)',
                    detail: 'Quarts, demies, finale et petite finale (places 1-4). Les 4 '
                          + 'perdants de quart jouent un tableau de consolation pour les '
                          + 'places 5-8. 12 matchs, 3 par équipe, classement complet de 1 à 8. '
                          + 'TS 1 et 2 placées d\'office aux deux extrémités, TS 3 et 4 tirées '
                          + 'au sort, puis les 4 autres équipes.',
                    homologable: true,
                    requis: '8 équipes, sans poules',
                    compo: { poules: [], horsPoule: 8 },
                    applicable: isConfigTableau8,
                    squelette: function () { return genererTableau8(null); }
                },
                {
                    id: 'tableau_7',
                    nom: '7 équipes · tableau direct avec une équipe repêchée',
                    detail: '3 quarts, puis la TS 1 joue le 4e quart contre une équipe perdante, '
                          + 'tirée au sort. Demies, finale et petite finale (places 1-4), '
                          + 'triangulaire des 3 éliminés pour les places 5-7. 11 matchs, 3 par '
                          + 'équipe (4 pour la repêchée), classement complet de 1 à 7. '
                          + 'Repêchage à faire valider par le juge-arbitre.',
                    homologable: false,
                    requis: '7 équipes, sans poules',
                    compo: { poules: [], horsPoule: 7 },
                    applicable: isConfigTableau7,
                    squelette: function () { return lancerTirageTableau(this); }
                },
                {
                    id: 'maison_2p4',
                    nom: '2 poules de 4 · deux tableaux complets',
                    detail: 'Tableau A (places 1-4) avec les 1ers et 2es, tableau B (5-8) '
                          + 'avec les 3es et 4es. Demis, finale et petite finale dans chacun.',
                    homologable: true,
                    requis: '2 poules de 4 équipes (8 équipes)',
                    compo: { poules: [4, 4], horsPoule: 0 },
                    applicable: isConfig2p4,
                    squelette: genererSqueletteMaison2p4
                },
                {
                    id: 'maison_3p334',
                    nom: '3 poules (3+3+4)',
                    detail: 'Tableau principal : les 3 premiers de poule + le meilleur 2e. '
                          + 'Places 5-6 (autres 2es), 7-8 (3es des poules de 3), 9-10 (poule de 4).',
                    homologable: true,
                    requis: '2 poules de 3 et 1 poule de 4 (10 équipes)',
                    compo: { poules: [3, 3, 4], horsPoule: 0 },
                    applicable: isConfig3p_3_3_4,
                    squelette: genererSqueletteMaison3p334,
                    finale: genererPhaseFinaleMaison3p334
                },
                {
                    id: 'maison_3p445',
                    nom: '3 poules (4+4+5)',
                    detail: 'Tableau principal : 1ers des poules de 4 + 1er et 2e de la poule de 5. '
                          + 'Brackets de classement à 3 équipes (barrage + finale) pour les rangs suivants.',
                    homologable: true,
                    requis: '2 poules de 4 et 1 poule de 5 (13 équipes)',
                    compo: { poules: [4, 4, 5], horsPoule: 0 },
                    applicable: isConfig3p_4_4_5,
                    squelette: genererSqueletteMaison3p_4_4_5
                },
                {
                    id: 'maison_2p43',
                    nom: '2 poules (4+3)',
                    detail: 'Les 2 premiers de chaque poule au tableau principal (demis croisées, '
                          + 'finale, petite finale). Les 3 restants en triangulaire pour les places 5-7.',
                    homologable: true,
                    requis: '1 poule de 4 et 1 poule de 3 (7 équipes)',
                    compo: { poules: [4, 3], horsPoule: 0 },
                    applicable: isConfig2p_4_3,
                    squelette: genererSqueletteMaison2p_4_3,
                    finale: genererPhaseFinaleMaison2p_4_3
                },
                {
                    id: 'maison_1p5',
                    nom: '1 poule de 5 · demi + finale',
                    detail: 'Le 1er de poule est qualifié d\'office pour la finale ; '
                          + 'les 2e et 3e jouent une demi-finale.',
                    homologable: false,
                    requis: '1 poule de 5 équipes',
                    compo: { poules: [5], horsPoule: 0 },
                    applicable: isConfig1p5,
                    squelette: genererSqueletteMaison1p5
                },
                {
                    id: 'maison_1p4',
                    nom: '1 poule de 4 · finale directe',
                    detail: 'Les 2 premiers de la poule se disputent la finale.',
                    homologable: false,
                    requis: '1 poule de 4 équipes',
                    compo: { poules: [4], horsPoule: 0 },
                    applicable: isConfig1p4,
                    squelette: genererSqueletteMaison1p4
                },
                {
                    id: 'generique_top1',
                    nom: 'Générique · 1er de chaque poule',
                    detail: 'Les premiers de poule s\'affrontent en tableau à élimination directe. '
                          + 'Les autres rangs jouent leur propre tableau (rang 2, rang 3...).',
                    homologable: true,
                    requis: 'au moins 2 poules',
                    applicable: function () { return nbPoules >= 2; },
                    squelette: function () { return genererSqueletteGenerique('top1'); }
                },
                {
                    id: 'generique_top1_best2',
                    nom: 'Générique · 1ers + meilleur 2e',
                    detail: 'Comme ci-dessus, mais le meilleur 2e complète le tableau principal — '
                          + 'utile quand le nombre de poules n\'est pas une puissance de 2.',
                    homologable: true,
                    requis: 'au moins 2 poules',
                    applicable: function () { return nbPoules >= 2; },
                    squelette: function () { return genererSqueletteGenerique('top1_plus_best2'); }
                }
            ]
        };
    }

    // ===== Tirage au sort =====
    // Le règlement (Guide de la compétition padel, chapitre I) veut un tirage
    // « réalisé devant témoins », et un tableau qui « une fois affiché ne peut plus
    // être modifié, sauf cas exceptionnels dûment justifiés ».
    // D'où : déroulé public sur l'écran TV, graine conservée pour pouvoir rejouer
    // et vérifier le tirage, et placements écrits en base à la fin.

    var tirageEnCours = null;
    var annuaireReplie = true;   // l'annuaire est long : replié par défaut
    var annuaireFiltre = '';

    // Vérifie que la base porte bien les colonnes dont le tirage a besoin.
    // Ces colonnes viennent de supabase/migrations/20260918_tournoi_ja.sql ; tant que
    // la migration n'est pas passée, le tirage ne peut pas fonctionner. Mieux vaut le
    // dire avant de lancer que d'échouer au milieu du déroulé.
    async function verifierColonnesTirage() {
        var res = await supa.from('tournois')
            .select('tirage_live,tirage_seed,tirage_at,tirage_ordre')
            .eq('id', currentTournoi.id)
            .limit(1);
        if (!res.error) return true;

        console.error('[tirage] colonnes manquantes :', res.error);
        alert('⚠️ LE TIRAGE AU SORT N\'EST PAS DISPONIBLE\n\n'
            + 'La base de données n\'a pas les colonnes nécessaires :\n'
            + '  tirage_live, tirage_seed, tirage_at, tirage_ordre\n\n'
            + 'Il faut exécuter la migration SQL dans Supabase :\n'
            + '  supabase/migrations/20260918_tournoi_ja.sql\n\n'
            + 'En attendant, choisis « Composition directe, sans tirage public » : '
            + 'elle répartit les équipes sans avoir besoin de ces colonnes.\n\n'
            + 'Détail : ' + res.error.message);
        return false;
    }



    // Écrit l'état courant du tirage, que la page TV relit.
    async function publierEtatTirage(etat) {
        var res = await supa.from('tournois')
            .update({ tirage_live: etat, updated_at: new Date().toISOString() })
            .eq('id', currentTournoi.id);
        // Sans remontée d'erreur, une colonne manquante faisait échouer l'écriture en
        // silence : le tirage se déroulait, l'écran TV restait vide et l'admin ne
        // montrait rien avant un rechargement complet. On fait donc échouer bruyamment.
        if (res.error) throw new Error('écriture du tirage impossible : ' + res.error.message);
    }

    function pause(ms) {
        return new Promise(function (r) { setTimeout(r, ms); });
    }

    // Construit l'instantané des poules, pour l'afficher au fil du tirage.
    function instantanePoules(poulesOrdonnees, placements, dernierId) {
        return poulesOrdonnees.map(function (p, idx) {
            var dedans = Object.keys(placements)
                .filter(function (id) { return placements[id] === idx; })
                .map(function (id) {
                    var e = equipes.find(function (x) { return x.id === id; });
                    return { nom: e ? equipeAvecTS(e) : '?', nouveau: id === dernierId };
                });
            return { nom: p.nom, equipes: dedans };
        });
    }

    // Panneau de suivi affiché côté admin pendant le tirage. Le déroulé dure une
    // quarantaine de secondes : sans retour visuel, on croit que rien ne se passe.
    function panneauTirage() {
        var existant = document.getElementById('tirage-admin-suivi');
        if (existant) existant.parentNode.removeChild(existant);

        var overlay = el('div', { id: 'tirage-admin-suivi', class: 'tirage-suivi-overlay' });
        var box = el('div', { class: 'tirage-suivi' });
        box.appendChild(el('h3', { class: 'tirage-suivi-titre' }, '🎲 Tirage en cours'));
        var etat = el('p', { class: 'tirage-suivi-etat' }, 'Préparation…');
        var prog = el('div', { class: 'tirage-suivi-barre' });
        var jauge = el('div', { class: 'tirage-suivi-jauge' });
        prog.appendChild(jauge);
        var detail = el('p', { class: 'tirage-suivi-detail' }, '');
        box.appendChild(etat);
        box.appendChild(prog);
        box.appendChild(detail);
        box.appendChild(el('p', { class: 'tirage-suivi-aide' },
            'Le tirage s\'affiche sur l\'écran TV. Ne ferme pas cette page.'));
        overlay.appendChild(box);
        document.body.appendChild(overlay);

        return {
            maj: function (texte, i, total, sousTexte) {
                etat.textContent = texte;
                if (total) jauge.style.width = Math.round(i / total * 100) + '%';
                detail.textContent = sousTexte || '';
            },
            fermer: function () {
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            }
        };
    }

    // Déroule le tirage d'un tableau à élimination directe sur l'écran TV, puis
    // crée les quarts. Séparé de lancerTirage() : celui-ci place des équipes
    // dans des poules, ici on place des positions dans un tableau — les deux
    // n'ont ni les mêmes étapes, ni le même affichage, ni la même écriture.
    //
    // Guide FFT III.4 : TS 1 et 2 d'office de part et d'autre du tableau,
    // puis tirage de TS 3 et 4, puis tirage du groupe suivant. Le déroulé
    // public suit ces trois temps, pour que le tirage soit vérifiable à l'œil.
    // `entrants` et `creer` : pour un format à poules, les 8 entrants du tableau (une
    // place « 1er de poule » porte un `libelle`) et la création de ses matchs.
    // Renvoie false si rien n'a été créé.
    async function lancerTirageTableau(format, entrants, creer) {
        if (guardReadOnly()) return false;
        if (tirageEnCours) { showToast('Un tirage est déjà en cours.', 'error'); return false; }
        if (!(await verifierColonnesTirage())) return false;

        if (matchs.some(function (m) { return m.phase === 'finale'; })) {
            showToast('Le tableau existe déjà. Supprime-le avant de retirer au sort.', 'error');
            return false;
        }

        var homologue = !!(currentTournoi && currentTournoi.homologue);
        // 4 TS, homologué ou non.
        //
        // Contrairement à la règle des 2 TS par poule — qui est une contrainte
        // de tournoi homologué et suit donc le réglage du tournoi — le placement
        // des TS dans un tableau fait partie du format lui-même : c'est lui qui
        // garantit que les deux meilleures paires ne s'éliminent pas au premier
        // tour. Un tableau de 8 sans TS n'est pas « plus ouvert », il est
        // déséquilibré. Le JA qui veut un tirage intégral choisit un format sans
        // TS, il ne décoche pas « homologué ».
        var nbTS = 4;

        var tries = entrants || trierParForce(equipes);
        var seed = Date.now() & 0x7fffffff;
        var a7 = tries.length === 7;
        var plan = TournoiTirage.preparerTirageTableau({
            equipes: tries.map(function (e) { return { id: e.id, nom: e.libelle || equipeAvecTS(e) }; }),
            taille: 8,
            nbTS: nbTS,
            seed: seed
        });

        if (!confirm('Lancer le tirage au sort du tableau ?\n\n'
            + 'Format : ' + format.nom + '\n\n'
            + 'Déroulé (règle FFT III.4) :\n'
            + '  1. TS 1 (' + (tries[0] ? equipeAffichage(tries[0]) : '?') + ') placée en bas du tableau'
            + (a7 ? ', contre une équipe repêchée' : '') + '\n'
            + '  2. TS 2 (' + (tries[1] ? equipeAffichage(tries[1]) : '?') + ') placée en haut du tableau\n'
            + '  3. Tirage au sort de TS 3 et TS 4\n'
            + '  4. Tirage au sort des ' + (tries.length - 4) + ' autres équipes\n'
            + '\nLe tirage s\'affichera sur l\'écran TV.'
            + (homologue
                ? '\nUne fois le tableau affiché, il ne devra plus être modifié.'
                : ''))) return false;

        tirageEnCours = true;
        var suivi = panneauTirage();
        var placees = {};   // position -> {nom}
        if (a7) placees[6] = { nom: 'Équipe repêchée' };

        function instantaneTableau(dernier) {
            var cases = [];
            for (var i = 0; i < 8; i++) {
                cases.push({
                    position: i,
                    quart: Math.floor(i / 2) + 1,
                    nom: placees[i] ? placees[i].nom : null,
                    nouveau: dernier === i
                });
            }
            return cases;
        }

        var libelle = {
            ts_office: 'Placement d\'office des têtes de série 1 et 2',
            ts_tirage: 'Tirage au sort des têtes de série 3 et 4',
            tirage: 'Tirage au sort des autres équipes'
        };

        try {
            suivi.maj('Annonce du tirage sur l\'écran TV…', 0, plan.etapes.length);
            await publierEtatTirage({ phase: 'attente', total: plan.etapes.length, tableau: instantaneTableau(null) });
            await pause(2500);

            for (var i = 0; i < plan.etapes.length; i++) {
                var et = plan.etapes[i];
                placees[et.position] = { nom: et.nom };

                suivi.maj(libelle[et.phase] || 'Tirage', i + 1, plan.etapes.length,
                          et.nom + ' → ' + et.commentaire);
                await publierEtatTirage({
                    phase: et.phase,
                    etape: i + 1, total: plan.etapes.length,
                    titre: libelle[et.phase] || 'Tirage du tableau',
                    equipe: et.nom,
                    commentaire: et.commentaire,
                    tableau: instantaneTableau(et.position)
                });
                // Un placement d'office n'a pas de suspense : on passe plus vite.
                await pause(et.phase === 'ts_office' ? 1400 : 2400);
            }

            suivi.maj('Création du tableau…', plan.etapes.length, plan.etapes.length);

            // Trace du tirage : graine + ordre de sortie, pour pouvoir le rejouer
            // et prouver qu'il n'a pas été forcé (chapitre I : tableau affiché
            // non modifiable).
            var sorties = plan.etapes.map(function (e) {
                return { equipe_id: e.equipe, nom: e.nom, position: e.position, type: e.phase };
            });
            var trace = { tirage_seed: seed, tirage_at: new Date().toISOString(), tirage_ordre: sorties };
            if (creer) {
                // Les poules ont pu être tirées au sort avant : on garde leur trace.
                var avant = await supa.from('tournois').select('tirage_ordre').eq('id', currentTournoi.id).single();
                if (avant.error) throw new Error(avant.error.message);
                if ((avant.data.tirage_ordre || []).length) {
                    trace = { tirage_ordre: avant.data.tirage_ordre.concat(sorties.map(function (x) {
                        return Object.assign(x, { graine: seed });
                    })) };
                }
            }
            trace.updated_at = new Date().toISOString();
            await supa.from('tournois').update(trace).eq('id', currentTournoi.id);

            // Du haut (position 0) vers le bas (position 7) du tableau.
            var ordre8 = new Array(8);
            Object.keys(plan.positions).forEach(function (id) {
                ordre8[plan.positions[id]] = id;
            });
            await (creer ? creer(ordre8) : a7 ? genererTableau7(ordre8) : genererTableau8(ordre8));

            await publierEtatTirage({ phase: 'fini', tableau: instantaneTableau(null) });
            await pause(6000);
            await publierEtatTirage(null);

            await loadDetails();
            render();
            showToast('Tirage terminé, tableau créé (graine ' + seed + ')', 'ok');
            return true;
        } catch (err) {
            console.error('[tirage tableau]', err);
            showToast('Tirage interrompu : ' + (err.message || err), 'error');
            await publierEtatTirage(null).catch(function () {});
            return false;
        } finally {
            tirageEnCours = false;
            suivi.fermer();
        }
    }

    // Déroule le tirage, étape par étape, sur l'écran TV.
    async function lancerTirage(format, methode) {
        if (guardReadOnly()) return;
        if (tirageEnCours) { showToast('Un tirage est déjà en cours.', 'error'); return; }
        if (!(await verifierColonnesTirage())) return;

        var compo = format.compo;
        var nbPoules = compo.poules.length;

        // Nombre de têtes de série placées avant le tirage.
        // La règle des 2 TS par poule est une obligation de tournoi HOMOLOGUÉ : elle
        // suit le réglage du tournoi, pas la capacité du format à l'accueillir.
        // En loisir, aucune TS n'est imposée — toutes les paires sont tirées, ce qui
        // donne un tirage plus ouvert. Le JA peut évidemment cocher « Homologué FFT »
        // pour retrouver le placement réglementaire.
        var homologue = !!(currentTournoi && currentTournoi.homologue);
        var nbTS = (homologue && format.homologable)
            ? Math.min(2 * nbPoules, equipes.length - (compo.horsPoule || 0))
            : 0;

        var tries = trierParForce(equipes);
        var seed = Date.now() & 0x7fffffff;
        var plan = TournoiTirage.preparerTirage({
            equipes: tries.map(function (e) { return { id: e.id, nom: equipeAvecTS(e) }; }),
            nbPoules: nbPoules,
            nbTS: nbTS,
            nbHorsPoule: compo.horsPoule || 0,
            taillePoules: compo.poules,
            seed: seed,
            methode: methode
        });

        if (!confirm('Lancer le tirage au sort ?\n\n'
            + 'Format : ' + format.nom + '\n'
            + 'Méthode : ' + (methode === 'serpentin' ? 'serpentin' : 'répartition par rang') + '\n'
            + (nbTS
                ? nbTS + ' têtes de série (2 par poule, règle des tournois homologués)\n'
                : 'Tournoi loisir : aucune tête de série, toutes les paires sont tirées\n')
            + '\nLe tirage s\'affichera sur l\'écran TV.'
            + (homologue
                ? '\nUne fois le tableau affiché, il ne devra plus être modifié.'
                : ''))) return;

        tirageEnCours = true;
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var placements = {};
        var suivi = panneauTirage();

        try {
            suivi.maj('Annonce du tirage sur l\'écran TV…', 0, plan.etapes.length);
            await publierEtatTirage({ phase: 'attente', total: plan.etapes.length });
            await pause(2500);

            for (var i = 0; i < plan.etapes.length; i++) {
                var et = plan.etapes[i];

                // Les paires encore à placer, pour faire défiler la roue.
                var restantes = plan.etapes.slice(i).map(function (x) { return x.nom; });

                // La roue ne tourne que pour une paire réellement tirée au sort.
                // En serpentin, le placement est imposé par le classement : pas de
                // suspense à mettre en scène. En répartition par rang, même les têtes
                // de série sont tirées — la roue tourne donc aussi pour elles.
                if (et.tire) {
                    await publierEtatTirage({
                        phase: 'roue',
                        etape: i + 1, total: plan.etapes.length,
                        paires: restantes.slice(0, 12),
                        poules: instantanePoules(poulesOrdonnees, placements, null)
                    });
                    await pause(1800);
                }

                placements[et.equipe_id] = et.poule;
                suivi.maj('Tirage en cours', i + 1, plan.etapes.length,
                    et.nom + ' → ' + (et.poule == null ? 'exemptée de poule' : poulesOrdonnees[et.poule].nom));
                await publierEtatTirage({
                    phase: 'resultat',
                    etape: i + 1, total: plan.etapes.length,
                    equipe: et.nom,
                    poule: et.poule == null ? 'Exemptée de poule' : poulesOrdonnees[et.poule].nom,
                    motif: et.motif,
                    poules: instantanePoules(poulesOrdonnees, placements, et.equipe_id)
                });
                await pause(et.tire ? 2200 : 1200);
            }

            suivi.maj('Enregistrement des poules…', plan.etapes.length, plan.etapes.length);

            // Écriture définitive des placements.
            var updates = Object.keys(placements).map(function (eqId) {
                var idx = placements[eqId];
                return supa.from('equipes')
                    .update({ poule_id: idx == null ? null : poulesOrdonnees[idx].id })
                    .eq('id', eqId).select().single();
            });
            var results = await Promise.all(updates);
            var errs = results.filter(function (r) { return r.error; });
            if (errs.length) {
                console.error(errs);
                showToast(errs.length + ' erreur(s) à l\'enregistrement du tirage', 'error');
            }
            results.forEach(function (r) {
                if (!r.data) return;
                var k = equipes.findIndex(function (e) { return e.id === r.data.id; });
                if (k >= 0) equipes[k] = r.data;
            });

            // Trace du tirage : graine + ordre de sortie, pour pouvoir le rejouer.
            await supa.from('tournois').update({
                tirage_seed: seed,
                tirage_at: new Date().toISOString(),
                tirage_ordre: plan.etapes.map(function (e) {
                    return { equipe_id: e.equipe_id, nom: e.nom, poule: e.poule, type: e.type };
                }),
                updated_at: new Date().toISOString()
            }).eq('id', currentTournoi.id);

            await publierEtatTirage({
                phase: 'fini',
                poules: instantanePoules(poulesOrdonnees, placements, null)
            });
            await pause(6000);
            await publierEtatTirage(null);

            await loadDetails();
            render();
            showToast('Tirage terminé et enregistré (graine ' + seed + ')', 'ok');
        } catch (err) {
            console.error(err);
            alert('Le tirage a échoué.\n\n' + err.message
                + '\n\nLes équipes n\'ont pas été réparties. '
                + 'Tu peux relancer, ou choisir la composition directe.');
            // On efface l'affichage TV, sans masquer l'erreur d'origine si ça échoue aussi.
            try { await publierEtatTirage(null); } catch (e2) { console.error(e2); }
        } finally {
            suivi.fermer();
            tirageEnCours = false;
        }
    }

    // Interrompt l'affichage TV (si un tirage a été laissé à l'écran).
    async function effacerTirageTV() {
        await publierEtatTirage(null);
        showToast('Affichage du tirage effacé', 'ok');
    }

    // ===== Composeur de poules =====
    // Part du nombre d'équipes inscrites et propose les formats qui tombent juste.
    // Crée les poules manquantes et répartit les équipes en serpentin, en laissant
    // hors poule les têtes de série que le format exempte.
    // Évite au juge-arbitre de deviner combien de poules créer avant de répartir.

    function totalEquipesFormat(compo) {
        return compo.poules.reduce(function (a, b) { return a + b; }, 0) + (compo.horsPoule || 0);
    }

    function libelleCompo(compo) {
        var parts = [compo.poules.length + ' poule' + (compo.poules.length > 1 ? 's' : '')
                     + ' de ' + compo.poules.join('+')];
        if (compo.horsPoule) parts.push(compo.horsPoule + ' tête(s) de série hors poule');
        return parts.join(' · ');
    }

    // Formats dont la composition correspond exactement au nombre d'équipes inscrites.
    function formatsPourEffectif(nbEquipes) {
        return catalogueFormats().formats.filter(function (f) {
            return f.compo && totalEquipesFormat(f.compo) === nbEquipes;
        });
    }

    // Applique la composition d'un format : crée/ajuste les poules, puis répartit
    // les équipes en serpentin (les plus fortes d'abord, une par poule).
    async function appliquerCompo(format) {
        var compo = format.compo;
        var cible = compo.poules.length;

        // 1. Ajuster le nombre de poules — on ne supprime que les poules en trop.
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        for (var i = poulesOrdonnees.length - 1; i >= cible; i--) {
            var pid = poulesOrdonnees[i].id;
            await supa.from('equipes').update({ poule_id: null }).eq('poule_id', pid);
            equipes.forEach(function (e) { if (e.poule_id === pid) e.poule_id = null; });
            await supa.from('matchs').delete().eq('poule_id', pid);
            matchs = matchs.filter(function (m) { return m.poule_id !== pid; });
            await supa.from('poules').delete().eq('id', pid);
            poules = poules.filter(function (p) { return p.id !== pid; });
        }
        for (var k = poules.length; k < cible; k++) {
            var res = await supa.from('poules').insert({
                tournoi_id: currentTournoi.id,
                nom: 'Poule ' + String.fromCharCode(65 + k),
                terrain: null,
                ordre: k
            }).select().single();
            if (res.error) { showToast('Erreur création poule : ' + res.error.message, 'error'); return false; }
            poules.push(res.data);
        }
        poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });

        // 2. Les plus fortes paires en tête : ce sont elles les têtes de série.
        var tries = trierParForce(equipes);

        // 3. Les têtes de série exemptées restent hors poule ; le reste part en serpentin.
        var nbHors = compo.horsPoule || 0;
        var exemptes = tries.slice(0, nbHors);
        var aRepartir = tries.slice(nbHors);

        var cibleParEquipe = {};
        exemptes.forEach(function (eq) { cibleParEquipe[eq.id] = null; });
        aRepartir.forEach(function (eq, i) {
            var cycle = Math.floor(i / cible);
            var pos = i % cible;
            var idx = (cycle % 2 === 0) ? pos : (cible - 1 - pos);
            cibleParEquipe[eq.id] = poulesOrdonnees[idx].id;
        });

        // 4. Pousser en base.
        var updates = Object.keys(cibleParEquipe).map(function (eqId) {
            return supa.from('equipes').update({ poule_id: cibleParEquipe[eqId] }).eq('id', eqId).select().single();
        });
        var results = await Promise.all(updates);
        var errs = results.filter(function (r) { return r.error; });
        if (errs.length > 0) {
            console.error(errs);
            showToast(errs.length + ' erreur(s) lors de la répartition', 'error');
            return false;
        }
        results.forEach(function (r) {
            if (!r.data) return;
            var idx = equipes.findIndex(function (e) { return e.id === r.data.id; });
            if (idx >= 0) equipes[idx] = r.data;
        });
        return true;
    }

    // Boîte de dialogue du composeur.
    async function composerPoules() {
        if (guardReadOnly()) return;
        var nb = equipes.length;
        if (nb < 4) { showToast('Ajoute au moins 4 équipes avant de composer les poules.', 'error'); return; }

        var possibles = formatsPourEffectif(nb);
        var sansPoids = equipes.filter(function (e) { return equipePoids(e) == null; });

        var format = await choisirCompoDialog(nb, possibles, sansPoids.length);
        if (!format) return;

        if (matchs.length > 0) {
            if (!confirm('Des matchs existent déjà et seront supprimés par la recomposition.\n\nContinuer ?')) return;
            await supa.from('matchs').delete().eq('tournoi_id', currentTournoi.id);
            matchs = [];
        }

        // Format sans poules (tableau direct) : le tirage place des positions
        // dans un tableau, pas des équipes dans des poules. On détache les
        // équipes d'éventuelles poules d'un format précédent, on supprime ces
        // poules, puis on déroule le tirage du tableau.
        if (format.compo.poules.length === 0) {
            for (var ip = poules.length - 1; ip >= 0; ip--) {
                var pidT = poules[ip].id;
                await supa.from('equipes').update({ poule_id: null }).eq('poule_id', pidT);
                equipes.forEach(function (e) { if (e.poule_id === pidT) e.poule_id = null; });
                await supa.from('poules').delete().eq('id', pidT);
            }
            poules = [];
            // Certains formats de tableau demandent l'ordre des équipes plutôt
            // que de le tirer : le juge-arbitre a déjà fait son tirage ailleurs.
            // Ils portent `saisieOrdre` et pilotent leur propre création.
            // Les autres (tableau de 8) passent par le tirage public.
            if (format.saisieOrdre && typeof format.squelette === 'function') {
                await format.squelette();
                return;
            }
            await lancerTirageTableau(format);
            return;
        }

        // Tirage au sort public, ou composition directe.
        // Le règlement impose un tirage « devant témoins » pour un tournoi
        // homologué : on le propose, sans l'imposer aux tournois internes.
        var methode = await choisirMethodeTirage(format);
        if (methode === null) return;

        if (methode === 'direct') {
            var ok = await appliquerCompo(format);
            if (!ok) return;
            render();
            showToast('Poules composées : ' + libelleCompo(format.compo), 'ok');
            return;
        }

        // Le tirage a besoin des poules : on les crée d'abord, vides.
        var pret = await creerPoulesVides(format.compo.poules.length);
        if (!pret) return;
        await lancerTirage(format, methode);
    }

    // Crée (ou ajuste) les poules vides avant un tirage au sort.
    async function creerPoulesVides(cible) {
        var ordonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        for (var i = ordonnees.length - 1; i >= cible; i--) {
            var pid = ordonnees[i].id;
            await supa.from('equipes').update({ poule_id: null }).eq('poule_id', pid);
            equipes.forEach(function (e) { if (e.poule_id === pid) e.poule_id = null; });
            await supa.from('poules').delete().eq('id', pid);
            poules = poules.filter(function (p) { return p.id !== pid; });
        }
        for (var k = poules.length; k < cible; k++) {
            var res = await supa.from('poules').insert({
                tournoi_id: currentTournoi.id,
                nom: 'Poule ' + String.fromCharCode(65 + k),
                terrain: null, ordre: k
            }).select().single();
            if (res.error) { showToast('Erreur création poule : ' + res.error.message, 'error'); return false; }
            poules.push(res.data);
        }
        return true;
    }

    // Choix de la méthode de constitution. Les deux méthodes proposées sont celles
    // que nomme le règlement ; la composition directe reste offerte hors homologation.
    function choisirMethodeTirage(format) {
        return new Promise(function (resolve) {
            var overlay = el('div', { class: 'format-picker-overlay' });
            var box = el('div', { class: 'format-picker' });
            box.appendChild(el('h3', { class: 'format-picker-titre' }, '🎲 Constitution des poules'));
            box.appendChild(el('p', { class: 'format-picker-config' }, format.nom));

            var liste = el('div', { class: 'format-picker-liste' });
            var choisi = null;
            var options = [
                {
                    id: 'rang',
                    nom: 'Tirage au sort · répartition par rang',
                    fft: true,
                    detail: 'Un chapeau par rang : les paires 1 à N sont tirées au sort au rang 1, '
                          + 'les N suivantes au rang 2, etc. Méthode citée par le règlement, '
                          + 'elle « offre de nombreuses combinaisons tout en respectant les forces des paires ».'
                },
                {
                    id: 'serpentin',
                    nom: 'Tirage au sort · serpentin',
                    fft: true,
                    detail: 'Placement imposé par le classement, en zigzag (1→A, 2→B, 3→C, 4→C, 5→B...). '
                          + 'Méthode citée par le règlement, qui « détermine le placement des paires de manière précise ».'
                },
                {
                    id: 'direct',
                    nom: 'Composition directe, sans tirage public',
                    fft: false,
                    detail: 'Répartition immédiate en serpentin, sans affichage TV. '
                          + 'Pour un tournoi interne : un tournoi homologué exige un tirage devant témoins.'
                }
            ];
            options.forEach(function (o) {
                var ligne = el('div', {
                    class: 'format-option',
                    onclick: function () {
                        choisi = o.id;
                        var toutes = liste.querySelectorAll('.format-option');
                        for (var i = 0; i < toutes.length; i++) toutes[i].classList.remove('format-option--choisi');
                        ligne.classList.add('format-option--choisi');
                        valider.disabled = false;
                    }
                });
                var entete = el('div', { class: 'format-option-entete' });
                entete.appendChild(el('span', { class: 'format-option-nom' }, o.nom));
                // Badge réservé aux tournois homologués : en loisir, les deux méthodes
                // se valent et le rappel réglementaire n'apporte rien.
                if (o.fft && currentTournoi && currentTournoi.homologue) {
                    entete.appendChild(el('span', {
                        class: 'fft-badge',
                        title: 'Méthode de constitution des poules nommée par le règlement FFT'
                    }, 'FFT'));
                }
                ligne.appendChild(entete);
                ligne.appendChild(el('p', { class: 'format-option-detail' }, o.detail));
                liste.appendChild(ligne);
            });
            box.appendChild(liste);

            var actions = el('div', { class: 'format-picker-actions' });
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline',
                onclick: function () { fermer(); resolve(null); }
            }, 'Annuler'));
            var valider = el('button', {
                class: 'btn-live btn-live--primary',
                onclick: function () { if (choisi) { fermer(); resolve(choisi); } }
            }, 'Continuer');
            valider.disabled = true;
            actions.appendChild(valider);
            box.appendChild(actions);

            function fermer() {
                document.removeEventListener('keydown', onKey);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            }
            function onKey(e) { if (e.key === 'Escape') { fermer(); resolve(null); } }
            document.addEventListener('keydown', onKey);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) { fermer(); resolve(null); }
            });
            overlay.appendChild(box);
            document.body.appendChild(overlay);
        });
    }

    // Saisie manuelle de l'ordre d'un tableau de 16, pour un tirage déjà fait
    // sur papier. Le tirage dans l'application reste disponible par ailleurs.
    //
    // L'ordre compte : positions 1-8 entrent en 16es, 9-12 en 8es, 13-16 en
    // quarts. On le rappelle à l'écran, parce qu'une inversion ici fausse tout
    // le tableau sans que rien ne le signale.
    function saisirOrdreTableau16() {
        return new Promise(function (resolve) {
            var tries = trierParForce(equipes);
            var choix = new Array(16);
            // Proposition de départ : les meilleures paires aux positions 13-16
            // (entrée en quarts), donc exemptées des premiers tours. Le JA ajuste.
            // TS 1 tout en bas (16), TS 2 dans le premier quart (13) : finale seulement.
            var ordre16 = tries.slice().reverse();
            var ts2 = ordre16[14]; ordre16[14] = ordre16[12]; ordre16[12] = ts2;
            ordre16.forEach(function (e, i) { if (i < 16) choix[i] = e.id; });

            var overlay = el('div', { class: 'format-picker-overlay' });
            var box = el('div', { class: 'format-picker' });
            box.appendChild(el('h3', { class: 'format-picker-titre' }, '📋 Ordre du tableau de 16'));
            box.appendChild(el('p', { class: 'format-picker-config' },
                'Positions 1 à 8 : entrée en 16es de finale. Positions 9 à 12 : entrée '
              + 'en 8es. Positions 13 à 16 : entrée en quarts (paires exemptées).'));
            box.appendChild(el('p', { class: 'format-picker-vide' },
                'Proposition : les meilleures paires aux positions 13-16, exemptées des '
              + 'premiers tours. À ajuster selon ton tirage.'));

            var liste = el('div', { class: 'ordre16-liste' });
            var selects = [];
            var entreeDe = function (i) { return i < 8 ? '16e' : (i < 12 ? '8e' : 'quart'); };
            var avert = el('p', { class: 'ordre16-avert' }, '');
            var valider;

            function majDoublons() {
                var compte = {};
                selects.forEach(function (s) { if (s.value) compte[s.value] = (compte[s.value] || 0) + 1; });
                var complet = true, doublon = false;
                selects.forEach(function (s) {
                    var mauvais = !!(s.value && compte[s.value] > 1);
                    s.classList.toggle('ordre16-select--double', mauvais);
                    if (mauvais) doublon = true;
                    if (!s.value) complet = false;
                });
                valider.disabled = !complet || doublon;
                avert.textContent = doublon
                    ? '⚠️ Une même équipe occupe plusieurs positions.'
                    : (complet ? '' : 'Toutes les positions doivent être remplies.');
            }

            for (var i = 0; i < 16; i++) {
                (function (idx) {
                    var ligne = el('div', { class: 'ordre16-ligne' });
                    ligne.appendChild(el('span', { class: 'ordre16-pos' },
                        'T' + (idx + 1) + ' · ' + entreeDe(idx)));
                    var sel = el('select', {
                        class: 'ordre16-select',
                        onchange: function () { majDoublons(); }
                    });
                    sel.appendChild(el('option', { value: '' }, '— choisir —'));
                    tries.forEach(function (e) {
                        sel.appendChild(el('option', { value: e.id }, equipeAffichage(e)));
                    });
                    sel.value = choix[idx] || '';
                    selects.push(sel);
                    ligne.appendChild(sel);
                    liste.appendChild(ligne);
                })(i);
            }
            box.appendChild(liste);
            box.appendChild(avert);

            var actions = el('div', { class: 'format-picker-actions' });
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline',
                onclick: function () { fermer(); resolve(null); }
            }, 'Annuler'));
            valider = el('button', {
                class: 'btn-live btn-live--primary',
                onclick: function () {
                    var ordre = selects.map(function (s) { return s.value; });
                    fermer();
                    resolve(ordre);
                }
            }, 'Créer le tableau');
            actions.appendChild(valider);
            box.appendChild(actions);

            function fermer() {
                document.removeEventListener('keydown', onKey);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            }
            function onKey(e) { if (e.key === 'Escape') { fermer(); resolve(null); } }
            document.addEventListener('keydown', onKey);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) { fermer(); resolve(null); }
            });
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            majDoublons();
        });
    }

    // Dialogue : liste les compositions possibles pour l'effectif inscrit.
    function choisirCompoDialog(nbEquipes, possibles, nbSansPoids) {
        return new Promise(function (resolve) {
            var overlay = el('div', { class: 'format-picker-overlay' });
            var box = el('div', { class: 'format-picker' });

            box.appendChild(el('h3', { class: 'format-picker-titre' }, '🎯 Composer les poules'));
            box.appendChild(el('p', { class: 'format-picker-config' },
                nbEquipes + ' équipes inscrites'));

            if (nbSansPoids > 0) {
                box.appendChild(el('p', { class: 'format-picker-vide' },
                    '⚠️ ' + nbSansPoids + ' équipe(s) sans points FFT saisis. '
                    + 'Elles seront traitées comme les plus faibles — donc jamais têtes de série. '
                    + 'Saisis les points avant de composer pour un placement correct.'));
            }

            if (possibles.length === 0) {
                box.appendChild(el('p', { class: 'format-picker-vide' },
                    'Aucun format prévu pour ' + nbEquipes + ' équipes. '
                    + 'Compose les poules à la main, puis utilise « Répartir » en mode serpentin.'));
            }

            var liste = el('div', { class: 'format-picker-liste' });
            var choisi = null;
            possibles.forEach(function (f) {
                var ligne = el('div', {
                    class: 'format-option',
                    onclick: function () {
                        choisi = f;
                        var toutes = liste.querySelectorAll('.format-option');
                        for (var i = 0; i < toutes.length; i++) toutes[i].classList.remove('format-option--choisi');
                        ligne.classList.add('format-option--choisi');
                        valider.disabled = false;
                    }
                });
                var entete = el('div', { class: 'format-option-entete' });
                entete.appendChild(el('span', { class: 'format-option-nom' }, f.nom));
                var bF = badgeFFT(f);
                if (bF) entete.appendChild(bF);
                ligne.appendChild(entete);
                ligne.appendChild(el('p', { class: 'format-option-detail' }, f.detail));
                ligne.appendChild(el('p', { class: 'format-option-requis' },
                    '→ ' + libelleCompo(f.compo)));
                liste.appendChild(ligne);
            });
            box.appendChild(liste);

            var actions = el('div', { class: 'format-picker-actions' });
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline',
                onclick: function () { fermer(); resolve(null); }
            }, 'Annuler'));
            var valider = el('button', {
                class: 'btn-live btn-live--primary',
                onclick: function () { if (choisi) { fermer(); resolve(choisi); } }
            }, 'Composer');
            valider.disabled = true;
            actions.appendChild(valider);
            box.appendChild(actions);

            function fermer() {
                document.removeEventListener('keydown', onKey);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            }
            function onKey(e) { if (e.key === 'Escape') { fermer(); resolve(null); } }
            document.addEventListener('keydown', onKey);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) { fermer(); resolve(null); }
            });

            overlay.appendChild(box);
            document.body.appendChild(overlay);
        });
    }

    // Badge signalant qu'un format se prête à un tournoi homologué.
    // Le règlement (Guide de la compétition padel, chapitre I) impose 2 têtes de
    // série par poule lors de la constitution des poules. Les formats à TS
    // exemptées de poule sortent de ce cadre : ils restent utilisables en tournoi
    // interne, mais ne sont pas présentés comme homologables.
    function badgeFFT(f) {
        // En tournoi loisir, la conformité FFT n'est pas le critère de choix : on
        // n'affiche rien plutôt que d'ajouter un avertissement sans objet.
        if (!currentTournoi || !currentTournoi.homologue) return null;

        if (f.homologable) {
            return el('span', {
                class: 'fft-badge',
                title: 'Format compatible avec un tournoi homologué FFT '
                     + '(2 têtes de série par poule, tirage au sort des autres paires)'
            }, 'FFT');
        }
        return el('span', {
            class: 'fft-badge fft-badge--non',
            title: 'Hors cadre « groupe de poules » du règlement FFT : '
                 + 'les têtes de série n\'entrent pas en poule. '
                 + 'Utilisable en tournoi interne.'
        }, 'non homologué');
    }

    // Sélecteur de format de phase finale.
    // Affiche TOUS les formats du catalogue : ceux qui collent à la configuration
    // courante sont sélectionnables, les autres sont grisés avec la condition requise.
    // @param {string} mode 'squelette' (placeholders) | 'finale' (équipes réelles)
    // @returns {Promise<Object|null>} le format choisi, ou null si annulé
    function choisirFormatPhaseFinale(mode) {
        return new Promise(function (resolve) {
            var cat = catalogueFormats();
            var dispo = cat.formats.filter(function (f) { return f.applicable(); });

            var overlay = el('div', { class: 'format-picker-overlay' });
            var box = el('div', { class: 'format-picker' });

            box.appendChild(el('h3', { class: 'format-picker-titre' }, '🏆 Format de phase finale'));
            box.appendChild(el('p', { class: 'format-picker-config' },
                'Configuration actuelle : ' + cat.resume));

            if (dispo.length === 0) {
                box.appendChild(el('p', { class: 'format-picker-vide' },
                    'Aucun format ne correspond à cette configuration. '
                    + 'Ajuste la composition des poules, ou utilise un format générique '
                    + 'en créant au moins 2 poules.'));
            }

            var liste = el('div', { class: 'format-picker-liste' });
            var choisi = null;

            cat.formats.forEach(function (f) {
                var ok = f.applicable();
                // En mode 'finale', un format sans générateur dédié reste utilisable :
                // on pose le squelette et propagateRangPoule résout les placeholders.
                var ligne = el('div', {
                    class: 'format-option' + (ok ? '' : ' format-option--indispo'),
                    onclick: ok ? function () {
                        choisi = f;
                        var toutes = liste.querySelectorAll('.format-option');
                        for (var i = 0; i < toutes.length; i++) toutes[i].classList.remove('format-option--choisi');
                        ligne.classList.add('format-option--choisi');
                        valider.disabled = false;
                    } : null
                });

                var entete = el('div', { class: 'format-option-entete' });
                entete.appendChild(el('span', { class: 'format-option-nom' }, f.nom));
                var badgeF = badgeFFT(f);
                if (badgeF) entete.appendChild(badgeF);
                if (!ok) entete.appendChild(el('span', { class: 'format-option-tag' }, 'non applicable'));
                ligne.appendChild(entete);

                ligne.appendChild(el('p', { class: 'format-option-detail' }, f.detail));
                ligne.appendChild(el('p', { class: 'format-option-requis' },
                    (ok ? '✓ ' : '· ') + 'Nécessite : ' + f.requis));
                liste.appendChild(ligne);
            });
            box.appendChild(liste);

            var actions = el('div', { class: 'format-picker-actions' });
            var annuler = el('button', {
                class: 'btn-live btn-live--outline',
                onclick: function () { fermer(); resolve(null); }
            }, 'Annuler');
            var valider = el('button', {
                class: 'btn-live btn-live--primary',
                onclick: function () { if (choisi) { fermer(); resolve(choisi); } }
            }, mode === 'finale' ? 'Générer la phase finale' : 'Pré-générer');
            valider.disabled = true;
            actions.appendChild(annuler);
            actions.appendChild(valider);
            box.appendChild(actions);

            function fermer() {
                document.removeEventListener('keydown', onKey);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            }
            function onKey(e) {
                if (e.key === 'Escape') { fermer(); resolve(null); }
            }
            document.addEventListener('keydown', onKey);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) { fermer(); resolve(null); }
            });

            overlay.appendChild(box);
            document.body.appendChild(overlay);
        });
    }

    // Demande à l'admin quel format de phase finale pré-générer, et appelle la bonne fonction.
    // Propose au juge-arbitre le format de phase finale à pré-générer.
    // Tous les formats sont présentés ; ceux qui ne collent pas à la configuration
    // courante sont grisés avec leur condition — à lui de décider, pas au logiciel.
    async function squeletteAutoSelonConfig() {
        if (guardReadOnly()) return;
        var format = await choisirFormatPhaseFinale('squelette');
        if (!format) return;
        // Un générateur qui renvoie false a déjà expliqué pourquoi il a échoué :
        // annoncer « pré-générée » par-dessus ferait croire à une réussite alors
        // que rien n'a été créé.
        var ok = await format.squelette();
        if (ok === false) return;
        showToast('Phase finale pré-générée : ' + format.nom, 'ok');
    }

    // Génère le squelette de phase finale maison 3p×4 avec des placeholders rang_poule.
    // Les vraies équipes seront résolues par propagateRangPoule() au fil des matchs de poule.
    async function genererSqueletteMaison3x4() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 3) return;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        // Placeholder helpers
        var rangP = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang, equipe_a_source_type: 'rang_poule'
            };
        };
        var rangP_b = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang, equipe_b_source_type: 'rang_poule'
            };
        };
        // meilleur_2e : ne dépend pas d'une poule précise, l'ordre est ignoré
        var best2eA = {
            equipe_a_id: null,
            equipe_a_source_poule_id: null, equipe_a_source_ordre: null, equipe_a_source_type: 'meilleur_2e'
        };
        var best2eB = {
            equipe_b_id: null,
            equipe_b_source_poule_id: null, equipe_b_source_ordre: null, equipe_b_source_type: 'meilleur_2e'
        };
        // autres_2es : les 2 autres 2es (pas le meilleur). Ordre 1 ou 2 pour distinguer dans le match 5-6
        var autres2eA = function (slot) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: null, equipe_a_source_ordre: slot, equipe_a_source_type: 'autres_2es'
            };
        };
        var autres2eB = function (slot) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: null, equipe_b_source_ordre: slot, equipe_b_source_type: 'autres_2es'
            };
        };

        var P1 = poulesOrdonnees[0].id;
        var P2 = poulesOrdonnees[1].id;
        var P3 = poulesOrdonnees[2].id;
        var ordre = 0;
        var newMatchs = [];

        // === Tableau principal ===
        // Demi 1 : 1er Poule A vs meilleur 2e
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P1, 1), best2eB));
        // Demi 2 : 1er Poule B vs 1er Poule C
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P2, 1), rangP_b(P3, 1)));

        // === Places 5-6 : les 2 autres 2es (slot 1 et 2 dans le pool "autres_2es") ===
        newMatchs.push(Object.assign({}, base('places_5_6', ordre++), autres2eA(1), autres2eB(2)));

        // === Places 7-8 : 3e P1 vs 3e P2 ===
        newMatchs.push(Object.assign({}, base('places_7_8', ordre++), rangP(P1, 3), rangP_b(P2, 3)));

        // === Places 9-10 : 4e P1 vs 3e P3 ===
        newMatchs.push(Object.assign({}, base('places_9_10', ordre++), rangP(P1, 4), rangP_b(P3, 3)));

        // === Places 11-12 : 4e P2 vs 4e P3 ===
        newMatchs.push(Object.assign({}, base('places_11_12', ordre++), rangP(P2, 4), rangP_b(P3, 4)));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        // Tente une 1re résolution au cas où certaines poules sont déjà avancées
        await propagateRangPoule();
    }

    // Variante du squelette maison 3p×4 : remplace les matchs places 7-8, 9-10, 11-12
    // par 2 triangulaires (3 matchs chacun) pour places 7-9 et 10-12.
    // sans4es : variante 3 poules de 3 (pas de 4es, donc pas de triangulaire 10-12).
    async function genererSqueletteMaison3x4Tri(sans4es) {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 3) return;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        var rangP = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang, equipe_a_source_type: 'rang_poule'
            };
        };
        var rangP_b = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang, equipe_b_source_type: 'rang_poule'
            };
        };
        var best2eB = {
            equipe_b_id: null,
            equipe_b_source_poule_id: null, equipe_b_source_ordre: null, equipe_b_source_type: 'meilleur_2e'
        };
        var autres2eA = function (slot) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: null, equipe_a_source_ordre: slot, equipe_a_source_type: 'autres_2es'
            };
        };
        var autres2eB = function (slot) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: null, equipe_b_source_ordre: slot, equipe_b_source_type: 'autres_2es'
            };
        };

        var P1 = poulesOrdonnees[0].id;
        var P2 = poulesOrdonnees[1].id;
        var P3 = poulesOrdonnees[2].id;
        var ordre = 0;
        var newMatchs = [];

        // Tableau principal (identique au mode maison_3x4)
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P1, 1), best2eB));
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P2, 1), rangP_b(P3, 1)));

        // Places 5-6 : les 2 autres 2es
        newMatchs.push(Object.assign({}, base('places_5_6', ordre++), autres2eA(1), autres2eB(2)));

        // Triangulaire places 7-9 : 3es des poules P1×P2, P1×P3, P2×P3
        newMatchs.push(Object.assign({}, base('places_7_9', ordre++), rangP(P1, 3), rangP_b(P2, 3)));
        newMatchs.push(Object.assign({}, base('places_7_9', ordre++), rangP(P1, 3), rangP_b(P3, 3)));
        newMatchs.push(Object.assign({}, base('places_7_9', ordre++), rangP(P2, 3), rangP_b(P3, 3)));

        // Triangulaire places 10-12 : 4es des poules P1×P2, P1×P3, P2×P3
        if (!sans4es) newMatchs.push(Object.assign({}, base('places_10_12', ordre++), rangP(P1, 4), rangP_b(P2, 4)));
        if (!sans4es) newMatchs.push(Object.assign({}, base('places_10_12', ordre++), rangP(P1, 4), rangP_b(P3, 4)));
        if (!sans4es) newMatchs.push(Object.assign({}, base('places_10_12', ordre++), rangP(P2, 4), rangP_b(P3, 4)));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Mode maison 2 poules de 4 : 2 tableaux complets (demi + finale + 3/4 chacun).
    // Tableau A (places 1-4) = bracket 'principal' avec 1ers et 2es des poules.
    // Tableau B (places 5-8) = bracket 'tableau_b' avec 3es et 4es des poules.
    // Pour chaque tableau : demi 1 (rang 1/2 P1 vs rang 1/2 P2 croisés) puis finale + 3/4 générés par tour suivant.
    // Tableau direct de 8 équipes : crée les 4 quarts à partir du tirage du
    // tableau. Les demies, la finale, la petite finale et le tableau de
    // consolation sont créés ensuite par genererTourSuivant(), au fur et à
    // mesure des résultats — on ne peut pas les écrire d'avance, les liens
    // gagnant/perdant entre matchs de phase finale n'existant pas en base.
    //
    // @param {Array} ordreTirage  ids des équipes, de la position 0 (haut du
    //                             tableau) à la position 7 (bas). Si absent,
    //                             on retombe sur l'ordre de force, ce qui donne
    //                             un tableau valide mais non tiré au sort.
    // Tableau de 16 à entrées échelonnées : crée les 28 matchs d'un coup, avec
    // leur créneau et leur terrain. Le planning et les convocations sont donc
    // imprimables avant le premier service.
    //
    // Deux passes, parce qu'un match ne peut référencer un autre qu'une fois
    // celui-ci inséré et doté d'un id : on écrit d'abord les 28 lignes, puis on
    // pose les liens gagnant/perdant.
    //
    // @param {Array} ordre16  ids d'équipe, de la position 1 à la position 16.
    //                         Positions 1-8 = entrée en 16es, 9-12 = en 8es,
    //                         13-16 = en quarts (les meilleures paires).
    async function genererTableau16(ordre16) {
        if (!window.TournoiTableau16) {
            showToast('js/tournoi-tableau16.js n\'est pas chargé.', 'error');
            return false;
        }
        if (equipes.length !== 16) {
            showToast('Ce format demande exactement 16 équipes (' + equipes.length + ' inscrites).', 'error');
            return false;
        }

        var plan;
        try {
            plan = window.TournoiTableau16.construire(ordre16, {
                nbTerrains: currentTournoi.nb_terrains || 3,
                reposCreneaux: 1
            });
        } catch (err) {
            showToast('Tableau impossible : ' + err.message, 'error');
            console.error('[tableau16]', err);
            return false;
        }

        // Passe 1 : les 28 lignes, avec les équipes déjà connues (celles qui
        // entrent par une position) et les créneaux.
        var lignes = plan.map(function (m) {
            return {
                tournoi_id: currentTournoi.id,
                phase: 'finale',
                bracket: m.bracket,
                status: 'en_attente',
                ordre: m.ordre,
                terrain: m.terrain,
                creneau: m.creneau,
                place_vainqueur: m.place,
                equipe_a_id: m.equipe_a_id,
                equipe_b_id: m.equipe_b_id
            };
        });

        var res = await supa.from('matchs').insert(lignes).select();
        if (res.error) {
            // Un toast disparaît et tronque les messages longs : l'échec restait
            // invisible, donnant un tableau « créé » mais vide. Une alerte force
            // la lecture, avec le code d'erreur qui dit quoi corriger.
            console.error('[tableau16] insertion refusée', res.error, lignes[0]);
            alert('⚠️ LE TABLEAU N\'A PAS ÉTÉ CRÉÉ\n\n'
                + 'La base a refusé les 28 matchs :\n'
                + (res.error.code ? '[' + res.error.code + '] ' : '') + res.error.message
                + (res.error.details ? '\n\nDétail : ' + res.error.details : '')
                + (res.error.hint ? '\nPiste : ' + res.error.hint : '')
                + '\n\nSi le code est 42501, c\'est un refus de droits : vérifie que '
                + 'tu es bien connecté avec un compte staff.\n'
                + 'Si une colonne est inconnue, la migration '
                + '20261026_tableau_source_match.sql n\'est pas passée.');
            showToast('Tableau non créé : ' + res.error.message, 'error');
            return false;
        }

        // Passe 2 : les dépendances. On retrouve chaque match inséré par son
        // `ordre`, qui est l'indice dans MATCHS — stable et unique.
        var idParOrdre = {};
        res.data.forEach(function (r) { idParOrdre[r.ordre] = r.id; });
        var refVersOrdre = {};
        plan.forEach(function (m) { refVersOrdre[m.ref] = m.ordre; });

        var liens = [];
        plan.forEach(function (m) {
            var patch = {};
            if (m.srcA) {
                patch.equipe_a_source_match_id = idParOrdre[refVersOrdre[m.srcA.ref]];
                patch.equipe_a_source_type = m.srcA.type;
            }
            if (m.srcB) {
                patch.equipe_b_source_match_id = idParOrdre[refVersOrdre[m.srcB.ref]];
                patch.equipe_b_source_type = m.srcB.type;
            }
            if (Object.keys(patch).length) {
                liens.push({ id: idParOrdre[m.ordre], patch: patch });
            }
        });

        var echecs = 0;
        for (var i = 0; i < liens.length; i++) {
            var r2 = await supa.from('matchs').update(liens[i].patch).eq('id', liens[i].id).select().single();
            if (r2.error) { console.error('[tableau16] lien', r2.error); echecs++; continue; }
            var k = res.data.findIndex(function (x) { return x.id === liens[i].id; });
            if (k >= 0) res.data[k] = r2.data;
        }

        matchs = matchs.concat(res.data);

        if (echecs) {
            // Sans les liens, le tableau existe mais ne se remplira jamais tout
            // seul : il faut le dire, pas laisser découvrir le problème en cours
            // de tournoi.
            showToast(echecs + ' lien(s) entre matchs non posé(s) — le tableau ne se '
                    + 'remplira pas automatiquement. Vérifie que la migration '
                    + '20261026_tableau_source_match.sql est passée.', 'error');
        } else {
            showToast('Tableau de 16 créé : 28 matchs programmés.', 'ok');
        }
        render();
        return echecs === 0;
    }

    async function genererTableau8(ordreTirage) {
        if (equipes.length !== 8) {
            showToast('Ce format demande exactement 8 équipes.', 'error');
            return;
        }

        var ordre8 = ordreTirage && ordreTirage.length === 8
            ? ordreTirage
            : trierParForce(equipes).map(function (e) { return e.id; });

        // Garde-fou : un id inconnu ou un doublon donnerait un tableau faux et
        // silencieusement injouable. Mieux vaut refuser bruyamment.
        var connus = {};
        equipes.forEach(function (e) { connus[e.id] = true; });
        var vus = {};
        for (var v = 0; v < ordre8.length; v++) {
            if (!connus[ordre8[v]] || vus[ordre8[v]]) {
                showToast('Tirage incohérent : le tableau n\'a pas été créé.', 'error');
                console.error('[tableau8] ordre invalide', ordre8);
                return;
            }
            vus[ordre8[v]] = true;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var newMatchs = [];
        // Quarts dans l'ordre du tableau : positions (0,1), (2,3), (4,5), (6,7).
        // genererTourSuivant() s'appuie sur cet ordre pour les demies Q1/Q2 et Q3/Q4.
        for (var q = 0; q < 4; q++) {
            newMatchs.push({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: q, terrain: ((q % nbT) + 1),
                equipe_a_id: ordre8[q * 2],
                equipe_b_id: ordre8[q * 2 + 1]
            });
        }

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) {
            showToast('Erreur création du tableau : ' + res.error.message, 'error');
            console.error(res.error);
            return;
        }
        matchs = matchs.concat(res.data);
        render();
        showToast('Tableau de 8 créé : 4 quarts de finale.', 'ok');
    }

    // Tableau de 7 : les 11 matchs sont créés d'avance, reliés entre eux.
    // propagateFinale() les remplit au fil des résultats, sans tour à générer.
    // `ordre8` = positions du tirage ; la 6 est vide, la 7 est la TS 1. Les places
    // null sont remplies après les 3 quarts par repechageTableau7().
    function planTableau7(ordre8, nbTerrains, nouvelId) {
        var ids = [];
        for (var i = 0; i < 11; i++) ids.push(nouvelId());
        var G = function (n) { return { type: 'gagnant', ordre: n }; };
        var P = function (n) { return { type: 'perdant', ordre: n }; };
        return [
            ['principal', 1, ordre8[0], ordre8[1]],   // quarts
            ['principal', 2, ordre8[2], ordre8[3]],
            ['principal', 3, ordre8[4], ordre8[5]],
            ['principal', 1, null, ordre8[7]],        // 4e quart : repêchée - TS 1
            ['principal', 2, G(0), G(1)],             // demies
            ['principal', 1, G(2), G(3)],
            ['principal', 1, G(4), G(5)],             // finale, petite finale
            ['principal', 2, P(4), P(5)],
            ['places_5_7', 3, null, null],            // triangulaire : 2 perdants non repêchés
            ['places_5_7', 2, null, P(3)],            // et perdant du 4e quart
            ['places_5_7', 3, null, P(3)]
        ].map(function (l, n) {
            var m = {
                id: ids[n], tournoi_id: currentTournoi.id, phase: 'finale', bracket: l[0],
                status: 'en_attente', ordre: n, terrain: ((l[1] - 1) % nbTerrains) + 1
            };
            [['a', l[2]], ['b', l[3]]].forEach(function (c) {
                var lien = c[1] && typeof c[1] === 'object' ? c[1] : null;
                m['equipe_' + c[0] + '_id'] = lien ? null : c[1];
                m['equipe_' + c[0] + '_source_match_id'] = lien ? ids[lien.ordre] : null;
                m['equipe_' + c[0] + '_source_ordre'] = lien ? lien.ordre : null;
                m['equipe_' + c[0] + '_source_type'] = lien ? lien.type : null;
            });
            return m;
        });
    }

    async function genererTableau7(ordre8) {
        // Une seule insertion : le tableau existe en entier ou pas du tout.
        var res = await supa.from('matchs').insert(
            planTableau7(ordre8, currentTournoi.nb_terrains || 1, function () { return crypto.randomUUID(); })
        ).select();
        if (res.error) throw new Error('création du tableau : ' + res.error.message);
        matchs = matchs.concat(res.data);
        render();
        showToast('Tableau de 7 créé. Après les 3 premiers quarts, tire au sort l\'équipe repêchée.', 'ok');
    }

    // Les 4 matchs en attente du repêchage, remplis selon la graine du tirage.
    // Renvoie null tant que les 3 premiers quarts ne sont pas joués, ou si c'est fait.
    function repechageTableau7(liste, seed) {
        if (!isConfigTableau7()) return null;
        var par = {};
        liste.forEach(function (m) { if (m.phase === 'finale') par[m.ordre] = m; });
        if (!par[10] || par[3].equipe_a_id) return null;
        var quarts = [par[0], par[1], par[2]];
        if (quarts.some(function (m) { return m.status !== 'termine' || !m.vainqueur_id; })) return null;
        var perdantDe = function (m) { return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id; };
        // Une paire battue par forfait ou disqualifiée ne peut pas être repêchée.
        var candidates = quarts.filter(function (m) { return !m.issue || m.issue === 'normal'; }).map(perdantDe);
        if (!candidates.length) return null;
        var choisie = TournoiTirage.melanger(candidates, TournoiTirage.makeRng(seed))[0];
        var autres = quarts.map(perdantDe).filter(function (id) { return id !== choisie; });
        return {
            candidates: candidates,
            choisie: choisie,
            matchs: [
                Object.assign({}, par[3], { equipe_a_id: choisie }),
                Object.assign({}, par[8], { equipe_a_id: autres[0], equipe_b_id: autres[1] }),
                Object.assign({}, par[9], { equipe_a_id: autres[0] }),
                Object.assign({}, par[10], { equipe_a_id: autres[1] })
            ]
        };
    }

    async function tirerRepechee() {
        if (guardReadOnly()) return;
        if (tirageEnCours) { showToast('Un tirage est déjà en cours.', 'error'); return; }
        tirageEnCours = true;
        try {
            await loadDetails();   // un autre poste a pu saisir un score ou faire le tirage
            var seed = Date.now() & 0x7fffffff;
            var r = repechageTableau7(matchs, seed);
            if (!r) { render(); showToast('Repêchage déjà fait, ou quarts pas tous terminés.', 'error'); return; }
            var nom = function (id) { return equipeAvecTS(equipes.find(function (e) { return e.id === id; })); };
            if (!confirm('Tirer au sort l\'équipe repêchée ?\n\n'
                + r.candidates.map(function (id) { return '  • ' + nom(id); }).join('\n')
                + '\n\nElle jouera le 4e quart contre la TS 1. Le tirage s\'affichera sur l\'écran TV.')) return;

            await publierEtatTirage({ phase: 'roue', paires: r.candidates.map(nom) });
            await pause(3000);
            // Une seule écriture : les 4 matchs sont remplis ensemble ou pas du tout.
            var res = await supa.from('matchs').upsert(r.matchs).select();
            if (res.error) throw new Error(res.error.message);
            // Trace relue en base : currentTournoi n'a pas celle d'un tirage fait sans recharger la page.
            var avant = await supa.from('tournois').select('tirage_ordre').eq('id', currentTournoi.id).single();
            var trace = avant.error ? avant : await supa.from('tournois').update({
                tirage_ordre: (avant.data.tirage_ordre || []).concat([{
                    equipe_id: r.choisie, nom: nom(r.choisie), position: 6, type: 'repechage', graine: seed
                }])
            }).eq('id', currentTournoi.id);
            if (trace.error) console.error('[repêchage] trace', trace.error);
            await publierEtatTirage({ phase: 'resultat', equipe: nom(r.choisie), poule: '4e quart contre la TS 1',
                                      motif: 'Équipe repêchée, tirée au sort' });
            await loadDetails();
            render();
            showToast('Équipe repêchée : ' + nom(r.choisie), 'ok');
            await pause(6000);
        } catch (err) {
            console.error('[repêchage]', err);
            showToast('Repêchage interrompu : ' + (err.message || err), 'error');
        } finally {
            await publierEtatTirage(null).catch(function () {});
            tirageEnCours = false;
        }
    }

    async function genererSqueletteMaison2p4() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 2) return;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        var rangP = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang, equipe_a_source_type: 'rang_poule'
            };
        };
        var rangP_b = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang, equipe_b_source_type: 'rang_poule'
            };
        };

        var P1 = poulesOrdonnees[0].id;
        var P2 = poulesOrdonnees[1].id;
        var ordre = 0;
        var newMatchs = [];

        // === Tableau A (places 1-4) : 2 demi croisées (1er P1 vs 2e P2) et (1er P2 vs 2e P1)
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P1, 1), rangP_b(P2, 2)));
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P2, 1), rangP_b(P1, 2)));

        // === Tableau B (places 5-8) : 2 demi croisées (3e P1 vs 4e P2) et (3e P2 vs 4e P1)
        newMatchs.push(Object.assign({}, base('tableau_b', ordre++), rangP(P1, 3), rangP_b(P2, 4)));
        newMatchs.push(Object.assign({}, base('tableau_b', ordre++), rangP(P2, 3), rangP_b(P1, 4)));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Squelette phase finale pour config 2 poules : une de 4 et une de 3 (7 équipes).
    // Les 2 premiers de chaque poule sortent → tableau principal à 4 (demi croisées
    // 1er/2e, puis finale + petite finale via genererTourSuivant). Les 3 restants
    // (3e+4e de la poule de 4, 3e de la poule de 3) jouent un triangulaire pour les
    // places 5-6-7. Placeholders rang_poule résolus par propagateRangPoule().
    async function genererSqueletteMaison2p_4_3() {
        var poule4 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 4;
        })[0];
        var poule3 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 3;
        })[0];
        if (!poule4 || !poule3) {
            showToast('Format 2p (4+3) : il faut une poule de 4 et une poule de 3.', 'error');
            return;
        }
        var P4 = poule4.id, P3 = poule3.id;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        var rang = function (pouleId, r, side) {
            var p = {};
            p['equipe_' + side + '_id'] = null;
            p['equipe_' + side + '_source_poule_id'] = pouleId;
            p['equipe_' + side + '_source_ordre'] = r;
            p['equipe_' + side + '_source_type'] = 'rang_poule';
            return p;
        };

        var ordre = 0;
        var newMatchs = [];

        // === Tableau principal (places 1-4) : 2 demis croisées.
        // Demi 1 : 1er poule de 4 vs 2e poule de 3
        newMatchs.push(Object.assign({}, base('principal', ordre++), rang(P4, 1, 'a'), rang(P3, 2, 'b')));
        // Demi 2 : 1er poule de 3 vs 2e poule de 4
        newMatchs.push(Object.assign({}, base('principal', ordre++), rang(P3, 1, 'a'), rang(P4, 2, 'b')));
        // Finale + petite finale créées par genererTourSuivant('principal') après les demis.

        // === Triangulaire places 5-6-7 : 3e P4, 4e P4, 3e P3 (chacun joue les 2 autres)
        newMatchs.push(Object.assign({}, base('places_5_7', ordre++), rang(P4, 3, 'a'), rang(P4, 4, 'b')));
        newMatchs.push(Object.assign({}, base('places_5_7', ordre++), rang(P4, 3, 'a'), rang(P3, 3, 'b')));
        newMatchs.push(Object.assign({}, base('places_5_7', ordre++), rang(P4, 4, 'a'), rang(P3, 3, 'b')));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Format "4 TS + 2 poules de 3" (10 équipes).
    //
    // Placement des quarts selon les règles fédérales de tableau :
    //   - les têtes de série sont réparties aux extrémités du tableau, de sorte que
    //     TS1 et TS2 ne puissent se rencontrer qu'en finale ;
    //   - un 1er de poule est opposé à la tête de série la plus faible disponible
    //     (TS3/TS4), un 2e de poule à la plus forte (TS1/TS2) ;
    //   - le 1er et le 2e d'une même poule sont placés dans des moitiés opposées,
    //     pour qu'ils ne se recroisent qu'en finale.
    //
    // D'où les quarts (haut de tableau puis bas), TS 2 en haut et TS 1 en bas (FFT III.4) :
    //   Q1  TS2          vs  2e Poule A   \  demi 1
    //   Q2  TS3          vs  1er Poule B  /
    //   Q3  TS4          vs  1er Poule A  \  demi 2
    //   Q4  2e Poule B   vs  TS1          /
    // 1er et 2e d'une même poule sont séparés.
    var QUARTS_4TS_2P3 = [
        { ts: 2, poule: 'A', rang: 2 },
        { ts: 3, poule: 'B', rang: 1 },
        { ts: 4, poule: 'A', rang: 1 },
        { ts: 1, poule: 'B', rang: 2 }
    ];

    // TS 1 toujours sur la dernière ligne du tableau : on échange les deux côtés
    // du dernier quart, que les formats ci-dessous construisent TS d'abord.
    function ts1EnBas(quarts) {
        var m = quarts[quarts.length - 1], inverse = {};
        Object.keys(m).forEach(function (k) {
            inverse[k.replace(/^equipe_([ab])_/, function (_, c) { return 'equipe_' + (c === 'a' ? 'b' : 'a') + '_'; })] = m[k];
        });
        return quarts.slice(0, -1).concat([inverse]);
    }

    // Construit les 4 quarts. resolveQualifie(pouleIdx, rang) renvoie soit un id
    // d'équipe, soit null (placeholder non encore résolu).
    function buildQuarts4ts2p3(ts, poulesOrdonnees, avecPlaceholders, pickT) {
        return ts1EnBas(QUARTS_4TS_2P3.map(function (q, i) {
            var poule = poulesOrdonnees[q.poule === 'A' ? 0 : 1];
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: i, terrain: pickT(i),
                equipe_a_id: ts[q.ts - 1] ? ts[q.ts - 1].id : null,
                equipe_b_id: null
            };
            if (avecPlaceholders) {
                m.equipe_b_source_poule_id = poule.id;
                m.equipe_b_source_ordre = q.rang;
                m.equipe_b_source_type = 'rang_poule';
            } else {
                var c = computeClassement(poule.id);
                m.equipe_b_id = c[q.rang - 1] ? c[q.rang - 1].id : null;
            }
            return m;
        }));
    }

    // Match des places 9-10 : les 3es des 2 poules de 3.
    function buildPlaces9_10_4ts2p3(poulesOrdonnees, avecPlaceholders, ordre, pickT) {
        var m = {
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_9_10',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: null, equipe_b_id: null
        };
        if (avecPlaceholders) {
            m.equipe_a_source_poule_id = poulesOrdonnees[0].id;
            m.equipe_a_source_ordre = 3;
            m.equipe_a_source_type = 'rang_poule';
            m.equipe_b_source_poule_id = poulesOrdonnees[1].id;
            m.equipe_b_source_ordre = 3;
            m.equipe_b_source_type = 'rang_poule';
        } else {
            var cA = computeClassement(poulesOrdonnees[0].id);
            var cB = computeClassement(poulesOrdonnees[1].id);
            m.equipe_a_id = cA[2] ? cA[2].id : null;
            m.equipe_b_id = cB[2] ? cB[2].id : null;
        }
        return m;
    }

    // Squelette du format "4 TS + 2 poules de 3".
    // Les 4 TS sont connus dès le départ (équipes hors poule) ; les 4 qualifiés
    // sont des placeholders rang_poule résolus au fil des résultats.
    // Les demis, la finale, la petite finale et la consolation (places 5-8) sont
    // créées au fur et à mesure par genererTourSuivant().
    async function genererSquelette4ts2p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var ts = tsHorsPoule();
        if (poulesOrdonnees.length !== 2 || ts.length !== 4) return;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };

        var newMatchs = buildQuarts4ts2p3(ts, poulesOrdonnees, true, pickT);
        newMatchs.push(buildPlaces9_10_4ts2p3(poulesOrdonnees, true, newMatchs.length, pickT));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Phase finale du format "4 TS + 2 poules de 3", avec les équipes réelles.
    async function genererPhaseFinale4ts2p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var ts = tsHorsPoule();
        if (poulesOrdonnees.length !== 2 || ts.length !== 4) {
            showToast('Format 4 TS + 2 poules de 3 : il faut 4 équipes hors poule et 2 poules de 3.', 'error');
            return;
        }
        var classements = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (!classements.every(function (c) { return c.length === 3; })) {
            showToast('Classements de poule incomplets.', 'error');
            return;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };

        var newMatchs = buildQuarts4ts2p3(ts, poulesOrdonnees, false, pickT);
        newMatchs.push(buildPlaces9_10_4ts2p3(poulesOrdonnees, false, newMatchs.length, pickT));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Quarts (4 TS + 2 poules de 3) générés : ' + res.data.length + ' matchs', 'ok');
    }

    // ===== Format "4 TS + 3 poules de 3" (13 équipes) =====
    //
    // 4 têtes de série exemptées de poule, 9 équipes en 3 poules de 3.
    // Les 3 premiers de poule et le meilleur 2e rejoignent les TS en quarts.
    // Même logique fédérale que le format à 2 poules : TS1 et TS2 aux deux bouts
    // du tableau, le qualifié le plus faible (meilleur 2e) contre TS1, les 1ers
    // contre TS4, TS3 et TS2 :
    //
    //   Q1  TS2          vs  1er C  \  demi 1
    //   Q2  TS3          vs  1er B  /
    //   Q3  TS4          vs  1er A  \  demi 2
    //   Q4  meilleur 2e  vs  TS1    /
    //
    // Places 1-4 et consolation 5-8 : créées par genererTourSuivant() comme pour
    // le format à 2 poules. Places 9-10 : les 2 autres 2es. Places 11-13 :
    // triangulaire des 3es. Tout est posé en placeholders, que propagateRangPoule
    // résout au fil des résultats de poule.
    var QUARTS_4TS_3P3 = [
        { ts: 2, poule: 2 },
        { ts: 3, poule: 1 },
        { ts: 4, poule: 0 },
        { ts: 1, src: 'meilleur_2e' }
    ];

    async function genererSquelette4ts3p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var ts = tsHorsPoule();
        if (poulesOrdonnees.length !== 3 || ts.length !== 4) {
            showToast('Format 4 TS + 3 poules de 3 : il faut 4 équipes hors poule et 3 poules de 3.', 'error');
            return false;
        }
        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre, terrainIdx) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(terrainIdx),
                equipe_a_id: null, equipe_b_id: null
            };
        };
        var src = function (m, side, type, pouleId, rang) {
            m['equipe_' + side + '_source_type'] = type;
            m['equipe_' + side + '_source_poule_id'] = pouleId || null;
            m['equipe_' + side + '_source_ordre'] = rang == null ? null : rang;
            return m;
        };
        var newMatchs = ts1EnBas(QUARTS_4TS_3P3.map(function (q, i) {
            var m = base('principal', i, i);
            m.equipe_a_id = ts[q.ts - 1] ? ts[q.ts - 1].id : null;
            if (q.src === 'meilleur_2e') return src(m, 'b', 'meilleur_2e', null, null);
            return src(m, 'b', 'rang_poule', poulesOrdonnees[q.poule].id, 1);
        }));
        // places 9-10 : les 2 autres 2es
        newMatchs.push(src(src(base('places_9_10', 0, 4), 'a', 'autres_2es', null, 1), 'b', 'autres_2es', null, 2));
        // places 11-13 : triangulaire des 3es (A-B, A-C, B-C)
        [[0, 1], [0, 2], [1, 2]].forEach(function (pp, i) {
            var m = base('places_11_13', i, 5 + i);
            src(m, 'a', 'rang_poule', poulesOrdonnees[pp[0]].id, 3);
            newMatchs.push(src(m, 'b', 'rang_poule', poulesOrdonnees[pp[1]].id, 3));
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error('[4ts3p3]', res.error); return false; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
        return true;
    }

    // ===== Format "4 TS + 2 poules de 4" (12 équipes) =====
    //
    // 4 têtes de série exemptées de poule, 8 équipes en 2 poules de 4.
    // Les 2 premiers de chaque poule rejoignent les 4 TS en quarts.
    //
    // Tableau des quarts. TS1 et TS2 sont placées aux deux extrémités pour
    // qu'elles ne puissent se rencontrer qu'en finale ; TS3 et TS4 occupent
    // les deux quarts du milieu. Chaque TS affronte un qualifié, et on croise
    // les poules pour qu'un 1er et un 2e de la même poule ne se recroisent pas
    // dès les quarts :
    //
    //   Q1  TS2   vs  2e A   \  demi 1
    //   Q2  TS3   vs  1er B  /
    //   Q3  TS4   vs  1er A  \  demi 2
    //   Q4  2e B  vs  TS1    /
    //
    // Places 1-4  : demies, finale, petite finale.
    // Places 5-8  : consolation des 4 perdants de quart (bracket consolation_5_8).
    // Places 9-10 : 3e poule A contre 3e poule B.
    // Places 11-12 : 4e poule A contre 4e poule B.
    //
    // Les demies, la finale, la petite finale et la consolation sont créées au
    // fur et à mesure par genererTourSuivant() : les quarts engendrent les
    // demies et les 2 matchs de consolation, les demies la finale et la petite
    // finale. Seuls les quarts et les 2 matchs de classement sont posés ici.
    var QUARTS_4TS_2P4 = [
        { ts: 2, poule: 'A', rang: 2 },
        { ts: 3, poule: 'B', rang: 1 },
        { ts: 4, poule: 'A', rang: 1 },
        { ts: 1, poule: 'B', rang: 2 }
    ];

    // Bas de tableau : un match par rang, chacun contre son homologue.
    //   places 9-10  : 3e A  vs  3e B
    //   places 11-12 : 4e A  vs  4e B
    var BAS_4TS_2P4 = [
        { bracket: 'places_9_10', rang: 3 },
        { bracket: 'places_11_12', rang: 4 }
    ];

    // Construit les 4 quarts. Les TS sont connues dès le départ ; les qualifiés
    // sont des placeholders rang_poule tant que les poules ne sont pas finies.
    function buildQuarts4ts2p4(ts, poulesOrdonnees, avecPlaceholders, pickT) {
        return ts1EnBas(QUARTS_4TS_2P4.map(function (q, i) {
            var poule = poulesOrdonnees[q.poule === 'A' ? 0 : 1];
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: i, terrain: pickT(i),
                equipe_a_id: ts[q.ts - 1] ? ts[q.ts - 1].id : null,
                equipe_b_id: null
            };
            if (avecPlaceholders) {
                m.equipe_b_source_poule_id = poule.id;
                m.equipe_b_source_ordre = q.rang;
                m.equipe_b_source_type = 'rang_poule';
            } else {
                var c = computeClassement(poule.id);
                m.equipe_b_id = c[q.rang - 1] ? c[q.rang - 1].id : null;
            }
            return m;
        }));
    }

    // Matchs de classement du bas de tableau : 3e A contre 3e B (places 9-10),
    // 4e A contre 4e B (places 11-12). Un seul match par équipe, directement
    // dans son bracket de places : pas de tour suivant à générer.
    function buildBas4ts2p4(poulesOrdonnees, avecPlaceholders, ordreStart, pickT) {
        return BAS_4TS_2P4.map(function (d, i) {
            var ordre = ordreStart + i;
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: d.bracket,
                status: 'en_attente', ordre: 0, terrain: pickT(ordre),
                equipe_a_id: null, equipe_b_id: null
            };
            ['a', 'b'].forEach(function (side, idx) {
                var poule = poulesOrdonnees[idx];
                if (avecPlaceholders) {
                    m['equipe_' + side + '_source_poule_id'] = poule.id;
                    m['equipe_' + side + '_source_ordre'] = d.rang;
                    m['equipe_' + side + '_source_type'] = 'rang_poule';
                } else {
                    var c = computeClassement(poule.id);
                    m['equipe_' + side + '_id'] = c[d.rang - 1] ? c[d.rang - 1].id : null;
                }
            });
            return m;
        });
    }

    // Pose le format complet. avecPlaceholders = true avant la fin des poules.
    async function poser4ts2p4(avecPlaceholders) {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var ts = tsHorsPoule();
        if (poulesOrdonnees.length !== 2 || ts.length !== 4) {
            showToast('Format 4 TS + 2 poules de 4 : il faut 4 équipes hors poule et 2 poules de 4.', 'error');
            return false;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };

        var newMatchs = buildQuarts4ts2p4(ts, poulesOrdonnees, avecPlaceholders, pickT);
        newMatchs = newMatchs.concat(
            buildBas4ts2p4(poulesOrdonnees, avecPlaceholders, newMatchs.length, pickT)
        );

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) {
            showToast('Erreur : ' + res.error.message, 'error');
            console.error('[4ts2p4]', res.error);
            return false;
        }
        matchs = matchs.concat(res.data);
        return true;
    }

    // Squelette : posé avant ou pendant les poules, les qualifiés étant des
    // placeholders que propagateRangPoule résout au fil des résultats.
    async function genererSquelette4ts2p4() {
        if (!await poser4ts2p4(true)) return;
        await propagateRangPoule();
    }

    // Phase finale avec les équipes réelles : les poules sont terminées.
    async function genererPhaseFinale4ts2p4() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var classements = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (!classements.every(function (c) { return c.length === 4; })) {
            showToast('Classements de poule incomplets.', 'error');
            return;
        }
        if (!await poser4ts2p4(false)) return;
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (4 TS + 2 poules de 4) générée : 6 matchs', 'ok');
    }

    // ===== Format "6 TS + 2 poules de 4" (14 équipes) =====
    //
    // Quarts : les 6 TS et les deux 1ers de poule, placés par lancerTirageTableau()
    // (TS 1 en bas, TS 2 en haut, tirage des TS 3 et 4, puis des 4 autres). Le tirage
    // peut se faire avant la fin des poules : « 1er Poule A » est une place, que
    // propagateRangPoule() remplit. Demies, finales et consolation 5-8 : créées par
    // genererTourSuivant(). 2es, 3es et 4es de poule : places 9-10, 11-12, 13-14.
    var BAS_6TS_2P4 = [
        { bracket: 'places_9_10', rang: 2 },
        { bracket: 'places_11_12', rang: 3 },
        { bracket: 'places_13_14', rang: 4 }
    ];

    // Les 8 entrants du tableau, de la TS 1 au 1er de la poule B.
    function entrants6ts2p4() {
        return tsHorsPoule().concat(
            poules.slice().sort(function (a, b) { return a.ordre - b.ordre; }).map(function (p) {
                return { id: '1er:' + p.id, libelle: '1er ' + p.nom, poule_id: p.id };
            }));
    }

    // `ordre8` = id des entrants, du haut vers le bas du tableau.
    async function poser6ts2p4(ordre8) {
        var parId = {};
        entrants6ts2p4().forEach(function (e) { parId[e.id] = e; });
        var P = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var nbT = currentTournoi.nb_terrains || 1;
        var base = function (bracket, ordre, terrainIdx) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: (terrainIdx % nbT) + 1,
                equipe_a_id: null, equipe_b_id: null
            };
        };
        var rangPoule = function (m, side, pouleId, rang) {
            m['equipe_' + side + '_source_type'] = 'rang_poule';
            m['equipe_' + side + '_source_poule_id'] = pouleId;
            m['equipe_' + side + '_source_ordre'] = rang;
        };
        var newMatchs = [0, 1, 2, 3].map(function (q) {
            var m = base('principal', q, q);
            ['a', 'b'].forEach(function (side, i) {
                var e = parId[ordre8[q * 2 + i]];
                if (e.libelle) rangPoule(m, side, e.poule_id, 1);
                else m['equipe_' + side + '_id'] = e.id;
            });
            return m;
        });
        BAS_6TS_2P4.forEach(function (d, i) {
            var m = base(d.bracket, 0, 4 + i);
            rangPoule(m, 'a', P[0].id, d.rang);
            rangPoule(m, 'b', P[1].id, d.rang);
            newMatchs.push(m);
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) throw new Error('création du tableau : ' + res.error.message);
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Format 14 équipes : 2 TS exemptées + 3 poules de 4.
    //
    // Tableau des quarts. TS1 et TS2 sont placées aux deux extrémités, pour qu'elles
    // ne puissent se rencontrer qu'en finale. Les 6 qualifiés (1ers et 2es de poule)
    // occupent les cases restantes, tirés au sort — en évitant qu'un 1er et un 2e de
    // la même poule se recroisent dès les quarts.
    //
    //   Q1  TS2          vs  qualifié   \  demi 1
    //   Q2  qualifié     vs  qualifié   /
    //   Q3  qualifié     vs  qualifié   \  demi 2
    //   Q4  qualifié     vs  TS1         /
    //
    // Places 1-4 : demies, finale, petite finale.
    // Places 5-8 : consolation des 4 perdants de quart.
    // Places 9-14 : les 3es et 4es de poule, en triangulaires ou en matchs simples.
    var QUARTS_2TS_3P4 = [
        { ts: 2, slot: 'a' },   // Q1 : TS2 contre un qualifié
        { ts: null, slot: null },
        { ts: null, slot: null },
        { ts: 1, slot: 'b' }    // Q4 : TS1 contre un qualifié
    ];

    // Répartit les 6 qualifiés dans les cases libres du tableau, sans opposer deux
    // équipes issues de la même poule dès les quarts. Le tirage est déterministe :
    // la graine permet de le rejouer.
    function placerQualifies(qualifies, seed) {
        // Cases à pourvoir : Q1-b, Q2-a, Q2-b, Q3-a, Q3-b, Q4-a
        var cases = [
            { quart: 0, side: 'b' },
            { quart: 1, side: 'a' }, { quart: 1, side: 'b' },
            { quart: 2, side: 'a' }, { quart: 2, side: 'b' },
            { quart: 3, side: 'a' }
        ];
        var rng = TournoiTirage.makeRng(seed);

        // On tente plusieurs mélanges jusqu'à en trouver un sans duel intra-poule.
        // 200 essais suffisent très largement pour 6 équipes.
        for (var essai = 0; essai < 200; essai++) {
            var melange = TournoiTirage.melanger(qualifies, rng);
            var conflit = false;
            // Q2 et Q3 opposent deux qualifiés : on vérifie leur poule d'origine.
            var q2a = melange[1], q2b = melange[2];
            var q3a = melange[3], q3b = melange[4];
            if (q2a.poule_id === q2b.poule_id) conflit = true;
            if (q3a.poule_id === q3b.poule_id) conflit = true;
            if (!conflit) return { ordre: melange, cases: cases };
        }
        // Aucune combinaison trouvée (cas théorique) : on prend le dernier mélange.
        return { ordre: TournoiTirage.melanger(qualifies, rng), cases: cases };
    }

    // Construit les 4 quarts du format 14 équipes.
    function buildQuarts2ts3p4(ts, qualifies, pickT, seed) {
        var place = placerQualifies(qualifies, seed);
        var quarts = [
            { a: ts[1], b: place.ordre[0] },
            { a: place.ordre[1], b: place.ordre[2] },
            { a: place.ordre[3], b: place.ordre[4] },
            { a: place.ordre[5], b: ts[0] }
        ];
        return quarts.map(function (q, i) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: i, terrain: pickT(i),
                equipe_a_id: q.a.id, equipe_b_id: q.b.id
            };
        });
    }

    // Matchs de classement des 3es et 4es de poule (places 9-14).
    //   'triangulaires' : les trois 3es entre eux (9-11), les trois 4es entre eux (12-14).
    //                     6 matchs, 2 par équipe.
    //   'simples'       : les 2 meilleurs 3es ensemble (9-10), le moins bon 3e contre
    //                     le meilleur 4e (11-12), les 2 moins bons 4es ensemble (13-14).
    //                     3 matchs, 1 par équipe — quand le temps manque.
    function buildClassement2ts3p4(troisiemes, quatriemes, variante, ordreDepart, pickT) {
        var out = [];
        var ordre = ordreDepart;
        var base = function (bracket) {
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
            ordre++;
            return m;
        };

        if (variante === 'simples') {
            // Les 3es et 4es sont déjà triés du meilleur au moins bon.
            out.push(Object.assign(base('places_9_10'),
                { equipe_a_id: troisiemes[0].id, equipe_b_id: troisiemes[1].id }));
            out.push(Object.assign(base('places_11_12'),
                { equipe_a_id: troisiemes[2].id, equipe_b_id: quatriemes[0].id }));
            out.push(Object.assign(base('places_13_14'),
                { equipe_a_id: quatriemes[1].id, equipe_b_id: quatriemes[2].id }));
            return out;
        }

        // Triangulaires complets : chaque équipe rencontre les 2 autres.
        [[0, 1], [0, 2], [1, 2]].forEach(function (pair) {
            out.push(Object.assign(base('places_9_11'),
                { equipe_a_id: troisiemes[pair[0]].id, equipe_b_id: troisiemes[pair[1]].id }));
        });
        [[0, 1], [0, 2], [1, 2]].forEach(function (pair) {
            out.push(Object.assign(base('places_12_14'),
                { equipe_a_id: quatriemes[pair[0]].id, equipe_b_id: quatriemes[pair[1]].id }));
        });
        return out;
    }

    // Phase finale du format 14 équipes, avec les équipes réelles.
    async function genererPhaseFinale2ts3p4(variante) {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var ts = tsHorsPoule();
        if (poulesOrdonnees.length !== 3 || ts.length !== 2) {
            showToast('Format 14 équipes : il faut 3 poules de 4 et 2 équipes hors poule.', 'error');
            return;
        }
        var classements = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (!classements.every(function (c) { return c.length === 4; })) {
            showToast('Classements de poule incomplets.', 'error');
            return;
        }

        // Les 6 qualifiés, avec leur poule d'origine pour éviter les duels intra-poule.
        var qualifies = [];
        classements.forEach(function (c, iPoule) {
            [0, 1].forEach(function (rang) {
                qualifies.push({ id: c[rang].id, poule_id: poulesOrdonnees[iPoule].id, stats: c[rang] });
            });
        });
        // 3es et 4es, classés entre eux par leurs statistiques de poule.
        var troisiemes = trierParStats(classements.map(function (c, i) {
            return { equipe_id: c[2].id, id: c[2].id, stats: c[2] };
        }));
        var quatriemes = trierParStats(classements.map(function (c, i) {
            return { equipe_id: c[3].id, id: c[3].id, stats: c[3] };
        }));

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var seed = Date.now() & 0x7fffffff;

        var newMatchs = buildQuarts2ts3p4(ts, qualifies, pickT, seed);
        newMatchs = newMatchs.concat(
            buildClassement2ts3p4(troisiemes, quatriemes, variante, newMatchs.length, pickT));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);

        // Trace du tirage des quarts : la graine permet de le rejouer.
        await supa.from('tournois').update({
            tirage_seed: seed, tirage_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        }).eq('id', currentTournoi.id);

        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (14 équipes) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Format 6 équipes : 2 poules de 3.
    // Les 2 premiers de chaque poule sortent en demi-finales croisées (1er A contre
    // 2e B, 1er B contre 2e A) : un 1er et un 2e de la même poule ne se recroisent
    // donc qu'en finale. Puis finale et petite finale. Les 3es se disputent la 5e place.
    //   principal   : 2 demies, puis finale + petite finale (places 1-4)
    //   places_5_6  : 3e poule A contre 3e poule B
    // Soit 6 matchs de poule + 5 de phase finale ; chaque paire joue au moins 3 matchs.
    async function genererSquelette2p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 2) return;
        var PA = poulesOrdonnees[0].id, PB = poulesOrdonnees[1].id;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var rangA = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang,
                equipe_a_source_type: 'rang_poule'
            };
        };
        var rangB = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang,
                equipe_b_source_type: 'rang_poule'
            };
        };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };

        var newMatchs = [
            // Demies croisées. La finale et la petite finale seront créées par
            // genererTourSuivant() une fois les deux demies jouées.
            Object.assign({}, base('principal', 0), rangA(PA, 1), rangB(PB, 2)),
            Object.assign({}, base('principal', 1), rangA(PB, 1), rangB(PA, 2)),
            // Match pour les places 5-6 entre les deux 3es.
            Object.assign({}, base('places_5_6', 2), rangA(PA, 3), rangB(PB, 3))
        ];

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Phase finale du format 6 équipes, avec les équipes réelles.
    async function genererPhaseFinale2p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var rangs = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (rangs.length !== 2 || !rangs.every(function (c) { return c.length === 3; })) {
            showToast('Format 6 équipes : il faut exactement 2 poules de 3 équipes.', 'error');
            return;
        }
        var A = rangs[0], B = rangs[1];

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [
            {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: 0, terrain: pickT(0),
                equipe_a_id: A[0].id, equipe_b_id: B[1].id
            },
            {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
                status: 'en_attente', ordre: 1, terrain: pickT(1),
                equipe_a_id: B[0].id, equipe_b_id: A[1].id
            },
            {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_5_6',
                status: 'en_attente', ordre: 2, terrain: pickT(2),
                equipe_a_id: A[2].id, equipe_b_id: B[2].id
            }
        ];

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (6 équipes) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Matchs de classement du format 10 équipes (2 poules de 5).
    // Chaque rang de poule donne un match : les deux 1ers jouent les places 1-2,
    // les deux 2es les places 3-4, et ainsi de suite jusqu'aux 5es (places 9-10).
    var BRACKETS_2P5 = [
        { bracket: 'places_1_2',  rang: 1, w: 1, l: 2 },
        { bracket: 'places_3_4',  rang: 2, w: 3, l: 4 },
        { bracket: 'places_5_6',  rang: 3, w: 5, l: 6 },
        { bracket: 'places_7_8',  rang: 4, w: 7, l: 8 },
        { bracket: 'places_9_10', rang: 5, w: 9, l: 10 }
    ];

    // Squelette phase finale pour config 2 poules de 5 = 10 équipes.
    // 5 matchs de classement, un par rang, avec des placeholders rang_poule
    // résolus au fil des résultats de poule par propagateRangPoule().
    async function genererSquelette2p5() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 2) return;
        var P1 = poulesOrdonnees[0].id, P2 = poulesOrdonnees[1].id;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };

        var ordre = 0;
        var newMatchs = BRACKETS_2P5.map(function (b) {
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: b.bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                equipe_a_id: null,
                equipe_a_source_poule_id: P1, equipe_a_source_ordre: b.rang, equipe_a_source_type: 'rang_poule',
                equipe_b_id: null,
                equipe_b_source_poule_id: P2, equipe_b_source_ordre: b.rang, equipe_b_source_type: 'rang_poule'
            };
            ordre++;
            return m;
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Poules de classement du format 9 équipes (3 poules de 3).
    // rang = rang dans la poule initiale dont sortent les 3 équipes ;
    // offset = première place attribuée par cette poule de classement.
    var BRACKETS_3P3 = [
        { bracket: 'classement_or',     rang: 1, offset: 1, nom: 'Poule Or · places 1-3' },
        { bracket: 'classement_argent', rang: 2, offset: 4, nom: 'Poule Argent · places 4-6' },
        { bracket: 'classement_bronze', rang: 3, offset: 7, nom: 'Poule Bronze · places 7-9' }
    ];

    // Squelette phase finale pour config 3 poules de 3 = 9 équipes.
    // Trois poules de classement, chacune en triangulaire complet (chaque paire
    // joue les 2 autres, soit 3 matchs par poule) :
    //   Poule Or     (places 1-3) : les 1ers des 3 poules
    //   Poule Argent (places 4-6) : les 2es des 3 poules
    //   Poule Bronze (places 7-9) : les 3es des 3 poules
    // Le classement de chaque poule de classement donne directement les places.
    async function genererSquelette3p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length !== 3) return;
        var P = poulesOrdonnees.map(function (p) { return p.id; });

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var rangA = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang, equipe_a_source_type: 'rang_poule'
            };
        };
        var rangB = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang, equipe_b_source_type: 'rang_poule'
            };
        };

        var ordre = 0;
        var newMatchs = [];
        // Pour chaque rang (1er, 2e, 3e), un triangulaire entre les 3 poules.
        BRACKETS_3P3.forEach(function (b) {
            [[0, 1], [0, 2], [1, 2]].forEach(function (pair) {
                newMatchs.push(Object.assign({
                    tournoi_id: currentTournoi.id, phase: 'finale', bracket: b.bracket,
                    status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
                }, rangA(P[pair[0]], b.rang), rangB(P[pair[1]], b.rang)));
                ordre++;
            });
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Squelette phase finale pour config 3 poules (3+3+4) = 10 équipes.
    // Tableau principal : 1ers des 3 poules + meilleur 2e (seeding standard).
    // Places 5-6 : les 2 autres 2es.
    // Places 7-8 : 3es des 2 poules de 3.
    // Places 9-10 : 3e + 4e de la poule de 4.
    async function genererSqueletteMaison3p334() {
        // Identifier les poules par taille (P3a, P3b dans l'ordre, P4)
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var poulesP3 = poulesOrdonnees.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 3;
        });
        var poulesP4 = poulesOrdonnees.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 4;
        });
        if (poulesP3.length !== 2 || poulesP4.length !== 1) return;
        var P3a = poulesP3[0].id, P3b = poulesP3[1].id, P4 = poulesP4[0].id;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var base = function (bracket, ordre) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        var rangP = function (pouleId, rang) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: rang, equipe_a_source_type: 'rang_poule'
            };
        };
        var rangP_b = function (pouleId, rang) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: rang, equipe_b_source_type: 'rang_poule'
            };
        };
        var best2eA = {
            equipe_a_id: null,
            equipe_a_source_poule_id: null, equipe_a_source_ordre: null, equipe_a_source_type: 'meilleur_2e'
        };
        var best2eB = {
            equipe_b_id: null,
            equipe_b_source_poule_id: null, equipe_b_source_ordre: null, equipe_b_source_type: 'meilleur_2e'
        };
        var autres2eA = function (slot) {
            return {
                equipe_a_id: null,
                equipe_a_source_poule_id: null, equipe_a_source_ordre: slot, equipe_a_source_type: 'autres_2es'
            };
        };
        var autres2eB = function (slot) {
            return {
                equipe_b_id: null,
                equipe_b_source_poule_id: null, equipe_b_source_ordre: slot, equipe_b_source_type: 'autres_2es'
            };
        };

        var ordre = 0;
        var newMatchs = [];

        // === Tableau principal : 2 demi croisées
        // Demi 1 : 1er P-A vs meilleur 2e ; Demi 2 : 1er P-B (poule de 4) vs 1er P-C
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P3a, 1), best2eB));
        newMatchs.push(Object.assign({}, base('principal', ordre++), rangP(P4, 1), rangP_b(P3b, 1)));

        // === Places 5-6 : les 2 autres 2es
        newMatchs.push(Object.assign({}, base('places_5_6', ordre++), autres2eA(1), autres2eB(2)));

        // === Places 7-8 : 3e P3a vs 3e P3b
        newMatchs.push(Object.assign({}, base('places_7_8', ordre++), rangP(P3a, 3), rangP_b(P3b, 3)));

        // === Places 9-10 : 3e P4 vs 4e P4
        newMatchs.push(Object.assign({}, base('places_9_10', ordre++), rangP(P4, 3), rangP_b(P4, 4)));

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // === Squelette générique de phase finale ===
    // format: 'top1' (1er de chaque poule) ou 'top1_plus_best2' (1ers + meilleur 2e)
    // Construit :
    //   - 'principal' : seeding standard 1vN, 2v(N-1) avec placeholders rang_poule / meilleur_2e
    //   - 'rang_2'    : tous les 2es (sauf le meilleur si format top1_plus_best2) → autres_2es
    //   - 'rang_3'    : tous les 3es → rang_poule
    //   - 'rang_4'    : tous les 4es → rang_poule
    //   - 'rang_N'    : pour les poules de plus de 4 équipes
    async function genererSqueletteGenerique(format) {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        if (poulesOrdonnees.length === 0) {
            showToast('Aucune poule pour générer la phase finale.', 'error');
            return;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // Construit un placeholder rang_poule pour une face A ou B
        var placeholderRang = function (pouleId, rang, side) {
            var p = {};
            p['equipe_' + side + '_id'] = null;
            p['equipe_' + side + '_source_poule_id'] = pouleId;
            p['equipe_' + side + '_source_ordre'] = rang;
            p['equipe_' + side + '_source_type'] = 'rang_poule';
            return p;
        };
        // Placeholder meilleur_2e
        var placeholderMeilleur2e = function (side) {
            var p = {};
            p['equipe_' + side + '_id'] = null;
            p['equipe_' + side + '_source_poule_id'] = null;
            p['equipe_' + side + '_source_ordre'] = null;
            p['equipe_' + side + '_source_type'] = 'meilleur_2e';
            return p;
        };
        // Placeholder autres_2es (slot 1..N)
        var placeholderAutres2es = function (slot, side) {
            var p = {};
            p['equipe_' + side + '_id'] = null;
            p['equipe_' + side + '_source_poule_id'] = null;
            p['equipe_' + side + '_source_ordre'] = slot;
            p['equipe_' + side + '_source_type'] = 'autres_2es';
            return p;
        };

        var base = function (bracket) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };

        // === Tableau principal ===
        // Liste des "entrants" du principal : un slot par 1er de poule, plus 'meilleur_2e' si applicable
        // Représenté par un tableau de descripteurs : { kind: 'rang_poule'|'meilleur_2e', pouleId?, rang? }
        var principalEntrants = poulesOrdonnees.map(function (p) {
            return { kind: 'rang_poule', pouleId: p.id, rang: 1 };
        });
        if (format === 'top1_plus_best2') {
            principalEntrants.push({ kind: 'meilleur_2e' });
        }

        var n = principalEntrants.length;
        if (n >= 2) {
            // Seeding standard : 1 vs n, 2 vs n-1...
            // (avec n impair, on s'arrête au milieu — le seed du milieu n'a pas de match initial)
            // Placeholder pour le slot N-1, etc. : les entrants[i] sont déjà ordonnés "seed".
            var slotToPlaceholder = function (entry, side) {
                if (entry.kind === 'meilleur_2e') return placeholderMeilleur2e(side);
                return placeholderRang(entry.pouleId, entry.rang, side);
            };
            // Cas spéciaux courants :
            if (n === 2) {
                // Finale directe : 1 match
                newMatchs.push(Object.assign({}, base('principal'),
                    slotToPlaceholder(principalEntrants[0], 'a'),
                    slotToPlaceholder(principalEntrants[1], 'b')));
                ordre++;
            } else if (n === 3) {
                // Barrage + finale (l'exempté est le seed 1)
                // Match 1 : seed 2 vs seed 3
                newMatchs.push(Object.assign({}, base('principal'),
                    slotToPlaceholder(principalEntrants[1], 'a'),
                    slotToPlaceholder(principalEntrants[2], 'b')));
                ordre++;
                // Match 2 (finale) : créé après que le barrage soit joué — on le laisse à genererTourSuivant
            } else if (n === 4) {
                // Demi 1 : seed 1 vs seed 4
                newMatchs.push(Object.assign({}, base('principal'),
                    slotToPlaceholder(principalEntrants[0], 'a'),
                    slotToPlaceholder(principalEntrants[3], 'b')));
                ordre++;
                // Demi 2 : seed 2 vs seed 3
                newMatchs.push(Object.assign({}, base('principal'),
                    slotToPlaceholder(principalEntrants[1], 'a'),
                    slotToPlaceholder(principalEntrants[2], 'b')));
                ordre++;
            } else if (n === 8) {
                // Quarts seedés
                var pairs = [[0,7],[3,4],[1,6],[2,5]];
                pairs.forEach(function (pair) {
                    newMatchs.push(Object.assign({}, base('principal'),
                        slotToPlaceholder(principalEntrants[pair[0]], 'a'),
                        slotToPlaceholder(principalEntrants[pair[1]], 'b')));
                    ordre++;
                });
            } else {
                // Fallback : seeding générique 1vN, 2v(N-1)...
                for (var i = 0; i < Math.floor(n / 2); i++) {
                    newMatchs.push(Object.assign({}, base('principal'),
                        slotToPlaceholder(principalEntrants[i], 'a'),
                        slotToPlaceholder(principalEntrants[n - 1 - i], 'b')));
                    ordre++;
                }
            }
        }

        // === Bracket des 2es (sauf le meilleur si top1_plus_best2) ===
        if (format === 'top1_plus_best2') {
            // autres_2es : slot 1..N-1 (le meilleur 2e étant qualifié au principal)
            var nbAutres2es = poulesOrdonnees.length - 1;
            newMatchs = newMatchs.concat(buildPlaceholderBracket(nbAutres2es, 'rang_2', function (slot, side) {
                return placeholderAutres2es(slot, side);
            }, ordre, pickT));
            ordre += matchsRecentsCount(newMatchs);
        } else {
            // format 'top1' : tous les 2es jouent un bracket dédié, placeholders rang_poule
            var nbDeuxiemes = poulesOrdonnees.length;
            newMatchs = newMatchs.concat(buildPlaceholderBracketFromPoules(nbDeuxiemes, 'rang_2', 2, poulesOrdonnees, placeholderRang, ordre, pickT));
            ordre += matchsRecentsCount(newMatchs);
        }

        // === Brackets pour les rangs 3, 4, 5+ ===
        // On regarde la taille de poule max pour savoir combien de rangs il y a
        var nbEqMaxParPoule = 0;
        poulesOrdonnees.forEach(function (p) {
            var n = equipes.filter(function (e) { return e.poule_id === p.id; }).length;
            if (n > nbEqMaxParPoule) nbEqMaxParPoule = n;
        });
        for (var rang = 3; rang <= nbEqMaxParPoule; rang++) {
            // Combien de poules ont une équipe à ce rang ?
            var nbAuRang = poulesOrdonnees.filter(function (p) {
                return equipes.filter(function (e) { return e.poule_id === p.id; }).length >= rang;
            }).length;
            if (nbAuRang < 2) continue;
            // Bracket dédié pour ce rang
            var poulesCeRang = poulesOrdonnees.filter(function (p) {
                return equipes.filter(function (e) { return e.poule_id === p.id; }).length >= rang;
            });
            newMatchs = newMatchs.concat(buildPlaceholderBracketFromPoules(nbAuRang, 'rang_' + rang, rang, poulesCeRang, placeholderRang, ordre, pickT));
            ordre = ordre + Math.floor(nbAuRang / 2) + (nbAuRang === 3 ? 1 : 0); // heuristique
        }

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    function matchsRecentsCount(arr) {
        // Compte les matchs ajoutés au dernier batch — utilisé pour incrémenter `ordre`
        // (ici on retourne 0 car on incrémente nous-mêmes via pickT). Simple stub.
        return 0;
    }

    // Construit un mini-bracket de N placeholders avec une fonction qui crée le placeholder à partir d'un slot
    function buildPlaceholderBracket(n, bracket, makePlaceholder, ordreStart, pickT) {
        var out = [];
        var ordre = ordreStart;
        var baseObj = function () {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };
        if (n === 2) {
            out.push(Object.assign(baseObj(), makePlaceholder(1, 'a'), makePlaceholder(2, 'b')));
        } else if (n === 3) {
            out.push(Object.assign(baseObj(), makePlaceholder(2, 'a'), makePlaceholder(3, 'b')));
        } else if (n === 4) {
            out.push(Object.assign(baseObj(), makePlaceholder(1, 'a'), makePlaceholder(4, 'b')));
            ordre++;
            out.push(Object.assign(baseObj(), makePlaceholder(2, 'a'), makePlaceholder(3, 'b')));
        } else if (n >= 5) {
            for (var i = 0; i < Math.floor(n / 2); i++) {
                out.push(Object.assign(baseObj(), makePlaceholder(i + 1, 'a'), makePlaceholder(n - i, 'b')));
                ordre++;
            }
        }
        return out;
    }

    // Construit un mini-bracket à partir d'une liste de poules à un rang donné.
    // Crée les paires avec placeholderRang(pouleId, rang) en alternant les poules.
    function buildPlaceholderBracketFromPoules(n, bracket, rang, poulesList, placeholderRang, ordreStart, pickT) {
        var out = [];
        var ordre = ordreStart;
        if (n < 2) return out;
        if (n === 2) {
            out.push(Object.assign({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            }, placeholderRang(poulesList[0].id, rang, 'a'), placeholderRang(poulesList[1].id, rang, 'b')));
        } else if (n === 3) {
            // Barrage : poule 2 vs poule 3 (la poule 1 exemptée)
            out.push(Object.assign({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            }, placeholderRang(poulesList[1].id, rang, 'a'), placeholderRang(poulesList[2].id, rang, 'b')));
        } else if (n === 4) {
            out.push(Object.assign({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre++, terrain: pickT(ordre)
            }, placeholderRang(poulesList[0].id, rang, 'a'), placeholderRang(poulesList[3].id, rang, 'b')));
            out.push(Object.assign({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            }, placeholderRang(poulesList[1].id, rang, 'a'), placeholderRang(poulesList[2].id, rang, 'b')));
        } else {
            // Générique : 1vN, 2v(N-1)...
            for (var i = 0; i < Math.floor(n / 2); i++) {
                out.push(Object.assign({
                    tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                    status: 'en_attente', ordre: ordre++, terrain: pickT(ordre)
                }, placeholderRang(poulesList[i].id, rang, 'a'), placeholderRang(poulesList[n - 1 - i].id, rang, 'b')));
            }
        }
        return out;
    }

    // Résout les placeholders rang_poule / meilleur_2e / autres_2es sur les matchs en_attente
    // selon l'état courant des classements de poule.
    async function propagateRangPoule() {
        var matchsFinale = matchs.filter(function (m) {
            return m.phase === 'finale' && m.status === 'en_attente';
        });
        if (matchsFinale.length === 0) return;

        // Calculer les classements de toutes les poules une seule fois
        var classements = {};
        poules.forEach(function (p) {
            classements[p.id] = computeClassement(p.id);
        });

        // Identifier le meilleur 2e et les autres 2es
        var deuxiemes = [];
        poules.forEach(function (p) {
            var c = classements[p.id];
            if (c[1]) deuxiemes.push({ equipe_id: c[1].id, poule_id: p.id, stats: c[1] });
        });
        var deuxiemesTries = trierParStats(deuxiemes);
        var meilleur2eId = deuxiemesTries.length > 0 ? deuxiemesTries[0].equipe_id : null;
        var autres2esIds = deuxiemesTries.slice(1).map(function (d) { return d.equipe_id; });

        // Le classement provisoire est utilisable dès qu'au moins un match de la poule est joué.
        var pouleAuMoinsUnMatchJoue = function (pouleId) {
            return matchs.some(function (mm) {
                return mm.phase === 'poule' && mm.poule_id === pouleId && mm.status === 'termine';
            });
        };

        var resolveSide = function (m, side) {
            var srcType = side === 'a' ? m.equipe_a_source_type : m.equipe_b_source_type;
            var srcOrdre = side === 'a' ? m.equipe_a_source_ordre : m.equipe_b_source_ordre;
            var srcPouleId = side === 'a' ? m.equipe_a_source_poule_id : m.equipe_b_source_poule_id;
            if (!srcType) return null;
            if (srcType === 'rang_poule') {
                if (!srcPouleId || !srcOrdre) return null;
                var c = classements[srcPouleId];
                if (!c) return null;
                // On résout dès qu'au moins un match de la poule est joué : classement provisoire.
                if (!pouleAuMoinsUnMatchJoue(srcPouleId)) return null;
                var entry = c[srcOrdre - 1];
                return entry ? entry.id : null;
            }
            if (srcType === 'meilleur_2e') {
                // On résout dès qu'on a au moins un 2e provisoire (= au moins une poule a un match joué)
                return meilleur2eId;
            }
            if (srcType === 'autres_2es') {
                var idx = (srcOrdre || 1) - 1;
                return autres2esIds[idx] || null;
            }
            return null;
        };

        // On réécrit systématiquement les équipes des matchs en_attente pour refléter le classement courant
        // (même si une équipe était déjà assignée, car le rang peut avoir changé).
        var updates = [];
        matchsFinale.forEach(function (m) {
            var patch = {};
            var idA = resolveSide(m, 'a');
            var idB = resolveSide(m, 'b');
            // Ne pas écrire si l'équipe n'a pas pu être résolue ET que rien n'était assigné avant
            if (m.equipe_a_source_type && idA !== m.equipe_a_id) patch.equipe_a_id = idA;
            if (m.equipe_b_source_type && idB !== m.equipe_b_id) patch.equipe_b_id = idB;
            if (Object.keys(patch).length > 0) updates.push({ id: m.id, patch: patch });
        });

        for (var i = 0; i < updates.length; i++) {
            var u = updates[i];
            var res = await supa.from('matchs').update(u.patch).eq('id', u.id).select().single();
            if (!res.error) {
                var idx = matchs.findIndex(function (mm) { return mm.id === u.id; });
                if (idx >= 0) matchs[idx] = res.data;
            }
        }
    }

    // ===== Phase finale =====

    // Toutes les poules ont-elles tous leurs matchs terminés ?
    function poulesToutesTerminees() {
        if (poules.length === 0) return false;
        var matchsPoule = matchs.filter(function (m) { return m.phase === 'poule'; });
        if (matchsPoule.length === 0) return false;
        return matchsPoule.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
    }

    // Classement global : { poule_id, poule_nom, rang_dans_poule, equipe, stats }
    function classementGlobal() {
        var rows = [];
        poules.forEach(function (p) {
            var classement = computeClassement(p.id);
            classement.forEach(function (s, idx) {
                rows.push({
                    poule_id: p.id,
                    poule_nom: p.nom,
                    rang: idx + 1, // 1 = 1er de poule, 2 = 2e, etc.
                    equipe_id: s.id,
                    stats: s
                });
            });
        });
        return rows;
    }

    // Trie des équipes ayant le même rang de poule selon les stats (V, ±sets, ±jeux, nom)
    function trierParStats(rows) {
        return rows.slice().sort(function (a, b) {
            var sa = a.stats, sb = b.stats;
            if (sb.v !== sa.v) return sb.v - sa.v;
            var dsA = sa.sg - sa.sp, dsB = sb.sg - sb.sp;
            if (dsB !== dsA) return dsB - dsA;
            var djA = sa.jg - sa.jp, djB = sb.jg - sb.jp;
            if (djB !== djA) return djB - djA;
            return sa.nom.localeCompare(sb.nom);
        });
    }


    // Génération phase finale "maison" pour 3 poules de 4 équipes.
    // Brackets créés :
    //   - 'principal' (4 équipes : 3 premiers + meilleur 2e) → demi×2 + finale + 3e/4e
    //   - 'places_5_6' (les 2 autres 2es) → 1 match
    //   - 'places_7_8' (3e poule 1 vs 3e poule 2) → 1 match
    //   - 'places_9_10' (4e poule 1 vs 3e poule 3) → 1 match
    //   - 'places_11_12' (les 2 restants : 4e poule 2 et 4e poule 3) → 1 match
    async function genererPhaseFinaleMaison3x4() {
        // Poules triées par ordre (P1, P2, P3)
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        // Pour chaque poule, classement final
        var rangs = poulesOrdonnees.map(function (p) {
            var c = computeClassement(p.id);
            return c; // c[0] = 1er, c[1] = 2e, c[2] = 3e, c[3] = 4e
        });

        // Vérif : 3 poules de 4 avec classement complet
        if (rangs.length !== 3 || !rangs.every(function (c) { return c.length === 4; })) {
            showToast('Format maison : il faut exactement 3 poules de 4 équipes.', 'error');
            return;
        }

        var premiers = [
            { equipe_id: rangs[0][0].id, poule_id: poulesOrdonnees[0].id, stats: rangs[0][0] },
            { equipe_id: rangs[1][0].id, poule_id: poulesOrdonnees[1].id, stats: rangs[1][0] },
            { equipe_id: rangs[2][0].id, poule_id: poulesOrdonnees[2].id, stats: rangs[2][0] }
        ];
        var deuxiemes = [
            { equipe_id: rangs[0][1].id, poule_id: poulesOrdonnees[0].id, stats: rangs[0][1] },
            { equipe_id: rangs[1][1].id, poule_id: poulesOrdonnees[1].id, stats: rangs[1][1] },
            { equipe_id: rangs[2][1].id, poule_id: poulesOrdonnees[2].id, stats: rangs[2][1] }
        ];
        var troisiemes = [rangs[0][2], rangs[1][2], rangs[2][2]];
        var quatriemes = [rangs[0][3], rangs[1][3], rangs[2][3]];

        // Trier 2es par stats pour identifier le meilleur
        var deuxiemesTries = trierParStats(deuxiemes);
        var meilleur2e = deuxiemesTries[0];
        var autres2es = deuxiemesTries.slice(1); // 2 équipes

        // Tableau principal : 3 premiers + meilleur 2e
        var principal = trierParStats(premiers).concat([meilleur2e]);
        // Réordonner pour seeding : 1 vs 4, 2 vs 3
        // (premier des stats vs dernier)

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // === Tableau principal : demi 1, demi 2, finale (avec deps), 3e/4e (avec deps) ===
        // Demi 1 : seed 1 vs seed 4 ; Demi 2 : seed 2 vs seed 3
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: principal[0].equipe_id, equipe_b_id: principal[3].equipe_id
        }); ordre++;
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: principal[1].equipe_id, equipe_b_id: principal[2].equipe_id
        }); ordre++;

        // === Bracket places 5-6 : les 2 autres 2es ===
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_5_6',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: autres2es[0].equipe_id, equipe_b_id: autres2es[1].equipe_id
        }); ordre++;

        // === Bracket places 7-8 : 3e P1 vs 3e P2 ===
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_7_8',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: troisiemes[0].id, equipe_b_id: troisiemes[1].id
        }); ordre++;

        // === Bracket places 9-10 : 4e P1 vs 3e P3 ===
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_9_10',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: quatriemes[0].id, equipe_b_id: troisiemes[2].id
        }); ordre++;

        // === Bracket places 11-12 : 4e P2 vs 4e P3 ===
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_11_12',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: quatriemes[1].id, equipe_b_id: quatriemes[2].id
        }); ordre++;

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (maison 3p×4) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Variante du mode maison 3p×4 où les places 7-9 et 10-12 sont jouées
    // sous forme de triangulaire (chaque équipe joue les 2 autres).
    // Identique à maison_3x4 pour le tableau principal (4 équipes) et les places 5-6.
    async function genererPhaseFinaleMaison3x4Tri() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var rangs = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (rangs.length !== 3 || !rangs.every(function (c) { return c.length === 4; })) {
            showToast('Format maison : il faut exactement 3 poules de 4 équipes.', 'error');
            return;
        }
        var premiers = [
            { equipe_id: rangs[0][0].id, stats: rangs[0][0] },
            { equipe_id: rangs[1][0].id, stats: rangs[1][0] },
            { equipe_id: rangs[2][0].id, stats: rangs[2][0] }
        ];
        var deuxiemes = [
            { equipe_id: rangs[0][1].id, stats: rangs[0][1] },
            { equipe_id: rangs[1][1].id, stats: rangs[1][1] },
            { equipe_id: rangs[2][1].id, stats: rangs[2][1] }
        ];
        var troisiemes = [rangs[0][2], rangs[1][2], rangs[2][2]];
        var quatriemes = [rangs[0][3], rangs[1][3], rangs[2][3]];

        var deuxiemesTries = trierParStats(deuxiemes);
        var meilleur2e = deuxiemesTries[0];
        var autres2es = deuxiemesTries.slice(1);

        var principal = trierParStats(premiers).concat([meilleur2e]);

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // Tableau principal : demi 1, demi 2 (suite : finale + 3/4 générés à la fin du round 1)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: principal[0].equipe_id, equipe_b_id: principal[3].equipe_id
        }); ordre++;
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: principal[1].equipe_id, equipe_b_id: principal[2].equipe_id
        }); ordre++;

        // Places 5-6 : les 2 autres 2es
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_5_6',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: autres2es[0].equipe_id, equipe_b_id: autres2es[1].equipe_id
        }); ordre++;

        // Triangulaire 3èmes (places 7-8-9) : 3 matchs, chacun joue les 2 autres
        var tri3 = [
            [troisiemes[0].id, troisiemes[1].id],
            [troisiemes[0].id, troisiemes[2].id],
            [troisiemes[1].id, troisiemes[2].id]
        ];
        tri3.forEach(function (pair) {
            newMatchs.push({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_7_9',
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                equipe_a_id: pair[0], equipe_b_id: pair[1]
            }); ordre++;
        });

        // Triangulaire 4èmes (places 10-11-12) : 3 matchs
        var tri4 = [
            [quatriemes[0].id, quatriemes[1].id],
            [quatriemes[0].id, quatriemes[2].id],
            [quatriemes[1].id, quatriemes[2].id]
        ];
        tri4.forEach(function (pair) {
            newMatchs.push({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_10_12',
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                equipe_a_id: pair[0], equipe_b_id: pair[1]
            }); ordre++;
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (maison 3p×4 + triangulaires) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Phase finale pour config 2 poules de 5 (10 équipes), avec les équipes réelles.
    // Un match de classement par rang : 1er vs 1er (places 1-2), 2e vs 2e (3-4), etc.
    async function genererPhaseFinale2p5() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var rangs = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (rangs.length !== 2 || !rangs.every(function (c) { return c.length === 5; })) {
            showToast('Format 10 équipes : il faut exactement 2 poules de 5 équipes.', 'error');
            return;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };

        var ordre = 0;
        var newMatchs = BRACKETS_2P5.map(function (b) {
            var m = {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: b.bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                equipe_a_id: rangs[0][b.rang - 1].id,
                equipe_b_id: rangs[1][b.rang - 1].id
            };
            ordre++;
            return m;
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Matchs de classement (10 équipes) générés : ' + res.data.length + ' matchs', 'ok');
    }

    // Phase finale pour config 3 poules de 3 (9 équipes), avec les équipes réelles.
    // Trois poules de classement en triangulaire complet :
    //   Or = les 1ers (places 1-3), Argent = les 2es (4-6), Bronze = les 3es (7-9).
    async function genererPhaseFinale3p3() {
        var poulesOrdonnees = poules.slice().sort(function (a, b) { return a.ordre - b.ordre; });
        var rangs = poulesOrdonnees.map(function (p) { return computeClassement(p.id); });
        if (rangs.length !== 3 || !rangs.every(function (c) { return c.length === 3; })) {
            showToast('Format 9 équipes : il faut exactement 3 poules de 3 équipes.', 'error');
            return;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var ordre = 0;
        var newMatchs = [];

        BRACKETS_3P3.forEach(function (b) {
            // Les 3 équipes de cette poule de classement, une par poule initiale.
            var trio = rangs.map(function (c) { return c[b.rang - 1].id; });
            [[0, 1], [0, 2], [1, 2]].forEach(function (pair) {
                newMatchs.push({
                    tournoi_id: currentTournoi.id, phase: 'finale', bracket: b.bracket,
                    status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                    equipe_a_id: trio[pair[0]], equipe_b_id: trio[pair[1]]
                });
                ordre++;
            });
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Poules de classement (9 équipes) générées : ' + res.data.length + ' matchs', 'ok');
    }

    // Phase finale pour config 2 poules : une de 4 et une de 3 (7 équipes).
    // Les 2 premiers de chaque poule sortent → tableau principal à 4 (demi croisées
    // 1er/2e, puis finale + petite finale). Les 3 restants (3e+4e de la poule de 4,
    // 3e de la poule de 3) jouent un triangulaire pour les places 5-6-7.
    async function genererPhaseFinaleMaison2p_4_3() {
        var poule4 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 4;
        })[0];
        var poule3 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 3;
        })[0];
        if (!poule4 || !poule3) {
            showToast('Format 2p (4+3) : il faut exactement une poule de 4 et une poule de 3.', 'error');
            return;
        }
        var c4 = computeClassement(poule4.id); // [1er, 2e, 3e, 4e]
        var c3 = computeClassement(poule3.id); // [1er, 2e, 3e]
        if (c4.length !== 4 || c3.length !== 3) {
            showToast('Classements de poule incomplets.', 'error');
            return;
        }

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // === Tableau principal (places 1-4) : 2 demis croisées.
        // Finale + petite finale (3e/4e) générées ensuite par genererTourSuivant('principal').
        // Demi 1 : 1er poule de 4 vs 2e poule de 3
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: c4[0].id, equipe_b_id: c3[1].id
        }); ordre++;
        // Demi 2 : 1er poule de 3 vs 2e poule de 4
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: c3[0].id, equipe_b_id: c4[1].id
        }); ordre++;

        // === Triangulaire places 5-6-7 : 3e P4, 4e P4, 3e P3 (chacun joue les 2 autres)
        var restants = [c4[2].id, c4[3].id, c3[2].id];
        var tri = [
            [restants[0], restants[1]],
            [restants[0], restants[2]],
            [restants[1], restants[2]]
        ];
        tri.forEach(function (pair) {
            newMatchs.push({
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_5_7',
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
                equipe_a_id: pair[0], equipe_b_id: pair[1]
            }); ordre++;
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (2p 4+3, triangulaire places 5-7) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Phase finale pour config 3 poules (3+3+4) = 10 équipes.
    // Tableau principal : 1er des 2 poules de 3 + 1er et 2e de la poule de 4 (= 4 entrants).
    //   Seeding par stats globales (V → ±sets → ±jeux), demi seed1vs4 / seed2vs3, finale + 3/4.
    // Places 5-6 : 2es des 2 poules de 3.
    // Places 7-8 : 3es des 2 poules de 3.
    // Places 9-10 : 3e et 4e de la poule de 4.
    async function genererPhaseFinaleMaison3p334() {
        console.log('[3p334] === Début génération phase finale 3+3+4 ===');
        // Identifier les poules par taille
        var poulesP3 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 3;
        }).sort(function (a, b) { return a.ordre - b.ordre; });
        var poulesP4 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 4;
        });
        console.log('[3p334] Poules détectées :', { p3: poulesP3.map(function(p){return p.nom;}), p4: poulesP4.map(function(p){return p.nom;}) });
        if (poulesP3.length !== 2 || poulesP4.length !== 1) {
            showToast('Format maison 3p (3+3+4) : il faut 2 poules de 3 et 1 poule de 4.', 'error');
            return;
        }
        var P3a = poulesP3[0], P3b = poulesP3[1], P4 = poulesP4[0];

        var classP3a = computeClassement(P3a.id);
        var classP3b = computeClassement(P3b.id);
        var classP4 = computeClassement(P4.id);
        console.log('[3p334] Classements :', {
            P3a: classP3a.map(function(c){return c.nom + ' (mj='+c.mj+')';}),
            P3b: classP3b.map(function(c){return c.nom + ' (mj='+c.mj+')';}),
            P4: classP4.map(function(c){return c.nom + ' (mj='+c.mj+')';})
        });
        if (classP3a.length < 3 || classP3b.length < 3 || classP4.length < 4) {
            showToast('Classements incomplets — termine toutes les poules.', 'error');
            console.error('[3p334] STOP : classements incomplets', { p3a: classP3a.length, p3b: classP3b.length, p4: classP4.length });
            return;
        }

        // Compare 2 équipes par PRORATA : valeurs/MJ (poule de 3 joue 2 matchs, poule de 4 en joue 3
        // → comparer brut désavantagerait la poule de 3). On compare V/MJ, ±sets/MJ, ±jeux/MJ.
        var trierParProrata = function (arr) {
            return arr.slice().sort(function (sa, sb) {
                var mjA = sa.mj || 1, mjB = sb.mj || 1;
                var vA = sa.v / mjA, vB = sb.v / mjB;
                if (vB !== vA) return vB - vA;
                var dsA = (sa.sg - sa.sp) / mjA, dsB = (sb.sg - sb.sp) / mjB;
                if (dsB !== dsA) return dsB - dsA;
                var djA = (sa.jg - sa.jp) / mjA, djB = (sb.jg - sb.jp) / mjB;
                if (djB !== djA) return djB - djA;
                return 0;
            });
        };

        // Récupérer le meilleur 2e (au prorata) parmi les 3 deuxièmes
        var deuxiemes = [classP3a[1], classP3b[1], classP4[1]];
        var deuxiemesProrata = trierParProrata(deuxiemes);
        var meilleur2e = deuxiemesProrata[0];
        var autres2es = deuxiemesProrata.slice(1); // 2 équipes pour les places 5-6

        // Entrants du tableau principal : 1er des 3 poules + meilleur 2e
        var entrantsPrincipal = [
            classP3a[0], // 1er P3a
            classP3b[0], // 1er P3b
            classP4[0],  // 1er P4
            meilleur2e   // meilleur 2e au prorata
        ];
        // Seeding par prorata aussi
        var seeds = trierParProrata(entrantsPrincipal);
        // seeds[0] = meilleur, [3] = pire. Demi : seed 0 vs 3, seed 1 vs 2.

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // === Tableau principal : 2 demis (finale + 3/4 générés par genererTourSuivant)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: seeds[0].id, equipe_b_id: seeds[3].id
        }); ordre++;
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: seeds[1].id, equipe_b_id: seeds[2].id
        }); ordre++;

        // === Places 5-6 : les 2 autres 2es (pas le meilleur)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_5_6',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: autres2es[0].id, equipe_b_id: autres2es[1].id
        }); ordre++;

        // === Places 7-8 : 3e P3a vs 3e P3b (les 3es des poules de 3)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_7_8',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: classP3a[2].id, equipe_b_id: classP3b[2].id
        }); ordre++;

        // === Places 9-10 : 3e P4 vs 4e P4 (la poule de 4 garde son duo 3-4)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_9_10',
            status: 'en_attente', ordre: ordre, terrain: pickT(ordre),
            equipe_a_id: classP4[2].id, equipe_b_id: classP4[3].id
        }); ordre++;

        console.log('[3p334] Matchs à insérer :', newMatchs.length, newMatchs.map(function(m){return m.bracket + ' (a='+m.equipe_a_id+', b='+m.equipe_b_id+')';}));
        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error('[3p334] Erreur Supabase :', res.error); return; }
        console.log('[3p334] Matchs insérés en base :', res.data.length, res.data.map(function(m){return m.bracket;}));
        matchs = matchs.concat(res.data);
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale (maison 3p 3+3+4) générée : ' + res.data.length + ' matchs', 'ok');
    }

    // Est-on dans la config exacte 3 poules de 4 équipes (12 équipes) ?
    function isConfig3p4() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        return tailles.every(function (n) { return n === 4; });
    }

    function isConfig1p5() {
        if (poules.length !== 1) return false;
        var nb = equipes.filter(function (e) { return e.poule_id === poules[0].id; }).length;
        return nb === 5;
    }

    function isConfig1p4() {
        if (poules.length !== 1) return false;
        var nb = equipes.filter(function (e) { return e.poule_id === poules[0].id; }).length;
        return nb === 4;
    }

    // Config 3 poules de 3 équipes (9 équipes total)
    function isConfig3p3() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        return tailles.every(function (n) { return n === 3; });
    }

    // Config 3 poules : 2 de 3 et 1 de 4 (10 équipes total)
    function isConfig3p_3_3_4() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        }).sort();
        return tailles[0] === 3 && tailles[1] === 3 && tailles[2] === 4;
    }

    // Config 2 poules de 4 équipes (8 équipes total)
    // Tableau direct de 8 équipes, sans poules : quarts, demies, finale, plus
    // un tableau de consolation qui classe les perdants de quart. Les équipes
    // ne sont rattachées à aucune poule ; c'est le tirage du tableau qui les place.
    // Tableau de 16 à entrées échelonnées, sans poules.
    function isConfigTableau16() {
        return poules.length === 0 && equipes.length === 16;
    }

    function isConfigTableau8() {
        return poules.length === 0 && equipes.length === 8;
    }

    function isConfigTableau7() {
        return poules.length === 0 && equipes.length === 7;
    }

    function isConfig2p4() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        return tailles.every(function (n) { return n === 4; });
    }

    // Config "4 TS + 2 poules de 3" (10 équipes) : 4 têtes de série exemptées de
    // poule (poule_id null), et 6 équipes réparties en 2 poules de 3.
    // Les 2 premiers de chaque poule rejoignent les 4 TS en quarts de finale.
    function isConfig4ts2p3() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        if (!tailles.every(function (n) { return n === 3; })) return false;
        return equipes.filter(function (e) { return !e.poule_id; }).length === 4;
    }

    // Config "4 TS + 3 poules de 3" (13 équipes) : 4 têtes de série hors poule,
    // 9 équipes en 3 poules de 3.
    function isConfig4ts3p3() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        if (!tailles.every(function (n) { return n === 3; })) return false;
        return equipes.filter(function (e) { return !e.poule_id; }).length === 4;
    }

    // Config "4 TS + 2 poules de 4" (12 équipes) : 4 têtes de série exemptées de
    // poule (poule_id null), et 8 équipes réparties en 2 poules de 4.
    // Les 2 premiers de chaque poule rejoignent les 4 TS en quarts de finale.
    function isConfig4ts2p4() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        if (!tailles.every(function (n) { return n === 4; })) return false;
        return equipes.filter(function (e) { return !e.poule_id; }).length === 4;
    }

    // Config "6 TS + 2 poules de 4" (14 équipes) : 6 têtes de série hors poule,
    // 8 équipes en 2 poules de 4. Seuls les 1ers de poule rejoignent les quarts.
    function isConfig6ts2p4() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        if (!tailles.every(function (n) { return n === 4; })) return false;
        return equipes.filter(function (e) { return !e.poule_id; }).length === 6;
    }

    // Les 4 têtes de série d'un tournoi "4 TS + 2 poules de 3" : les équipes hors
    // poule, de la plus forte à la plus faible. TS1 = la mieux classée.
    function tsHorsPoule() {
        return trierParForce(equipes.filter(function (e) { return !e.poule_id; }));
    }

    // Config 2 poules de 3 équipes (6 équipes total)
    function isConfig2p3() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        return tailles.every(function (n) { return n === 3; });
    }

    // Config "2 TS + 3 poules de 4" (14 équipes) : 2 têtes de série exemptées de
    // poule, 12 équipes en 3 poules de 4. Les 2 premiers de chaque poule (6) rejoignent
    // les 2 TS en quarts de finale.
    function isConfig2ts3p4() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        if (!tailles.every(function (n) { return n === 4; })) return false;
        return equipes.filter(function (e) { return !e.poule_id; }).length === 2;
    }

    // Config 2 poules de 5 équipes (10 équipes total)
    function isConfig2p5() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        });
        return tailles.every(function (n) { return n === 5; });
    }

    // Config 3 poules : deux de 4 équipes + une de 5 (total 13 équipes)
    function isConfig3p_4_4_5() {
        if (poules.length !== 3) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        }).sort();
        return tailles[0] === 4 && tailles[1] === 4 && tailles[2] === 5;
    }

    // Config 2 poules : une de 4 et une de 3 (total 7 équipes)
    function isConfig2p_4_3() {
        if (poules.length !== 2) return false;
        var tailles = poules.map(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length;
        }).sort();
        return tailles[0] === 3 && tailles[1] === 4;
    }

    // Format maison 3 poules (4+4+5) : 13 équipes.
    // Principal = 1er des 2 poules de 4 + 1er + 2e de la poule de 5 (4 équipes).
    // rang_2 = 2es des 2 poules de 4 + 3e de la poule de 5 (3 équipes, barrage + finale)
    // rang_3 = 3es des 2 poules de 4 + 4e de la poule de 5 (3 équipes, barrage + finale)
    // rang_4 = 4es des 2 poules de 4 + 5e de la poule de 5 (3 équipes, barrage + finale)
    // Dans les brackets à 3, c'est l'équipe de la poule de 5 qui est exemptée du barrage.
    async function genererSqueletteMaison3p_4_4_5() {
        // Trier les poules par taille : les 2 de 4 d'abord (ordre original), la poule de 5 en dernier
        var poules4 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 4;
        }).sort(function (a, b) { return a.ordre - b.ordre; });
        var poules5 = poules.filter(function (p) {
            return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 5;
        });
        if (poules4.length !== 2 || poules5.length !== 1) {
            showToast('Format maison 3p (4+4+5) : il faut exactement 2 poules de 4 et 1 poule de 5.', 'error');
            return;
        }
        var P_A = poules4[0].id;
        var P_B = poules4[1].id;
        var P_C5 = poules5[0].id;

        var nbT = currentTournoi.nb_terrains || 1;
        var pickT = function (i) { return ((i % nbT) + 1); };
        var newMatchs = [];
        var ordre = 0;

        // Placeholder helpers
        var rang = function (pouleId, r, side) {
            var p = {};
            p['equipe_' + side + '_id'] = null;
            p['equipe_' + side + '_source_poule_id'] = pouleId;
            p['equipe_' + side + '_source_ordre'] = r;
            p['equipe_' + side + '_source_type'] = 'rang_poule';
            return p;
        };
        var base = function (bracket) {
            return {
                tournoi_id: currentTournoi.id, phase: 'finale', bracket: bracket,
                status: 'en_attente', ordre: ordre, terrain: pickT(ordre)
            };
        };

        // === Tableau principal (4 équipes) ===
        // Demi 1 : 1er Poule A vs 2e Poule C5  (seeding : poule de 4 reçoit le 2e de C5)
        newMatchs.push(Object.assign({}, base('principal'), rang(P_A, 1, 'a'), rang(P_C5, 2, 'b')));
        ordre++;
        // Demi 2 : 1er Poule B vs 1er Poule C5
        newMatchs.push(Object.assign({}, base('principal'), rang(P_B, 1, 'a'), rang(P_C5, 1, 'b')));
        ordre++;
        // Finale et 3e/4e seront créés automatiquement après les demis (genererTourSuivant).

        // === rang_2 (places 5-7) : 2A + 2B en barrage, exempté = 3C5 ===
        // Barrage : 2A vs 2B
        newMatchs.push(Object.assign({}, base('rang_2'), rang(P_A, 2, 'a'), rang(P_B, 2, 'b')));
        ordre++;
        // La finale (3C5 vs vainqueur barrage) sera créée par genererTourSuivant('rang_2')

        // === rang_3 (places 8-10) : 3A + 3B en barrage, exempté = 4C5 ===
        newMatchs.push(Object.assign({}, base('rang_3'), rang(P_A, 3, 'a'), rang(P_B, 3, 'b')));
        ordre++;

        // === rang_4 (places 11-13) : 4A + 4B en barrage, exempté = 5C5 ===
        newMatchs.push(Object.assign({}, base('rang_4'), rang(P_A, 4, 'a'), rang(P_B, 4, 'b')));
        ordre++;

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Format maison 1 poule de 4 équipes :
    // - principal/ordre 0 : finale = 1er vs 2e de poule (sur T1)
    // - places_3_4/ordre 1 : 3e vs 4e (sur T2)
    async function genererSqueletteMaison1p4() {
        if (poules.length !== 1) return;
        var pouleId = poules[0].id;
        var nbT = currentTournoi.nb_terrains || 1;
        var newMatchs = [];

        // Finale : 1er vs 2e — T1
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: 0, terrain: 1,
            equipe_a_id: null,
            equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: 1, equipe_a_source_type: 'rang_poule',
            equipe_b_id: null,
            equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: 2, equipe_b_source_type: 'rang_poule'
        });

        // Match 3e/4e — T2 (ou T1 s'il n'y a qu'un terrain)
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_3_4',
            status: 'en_attente', ordre: 1, terrain: nbT >= 2 ? 2 : 1,
            equipe_a_id: null,
            equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: 3, equipe_a_source_type: 'rang_poule',
            equipe_b_id: null,
            equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: 4, equipe_b_source_type: 'rang_poule'
        });

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    // Format maison 1 poule de 5 équipes :
    // - principal/ordre 0 : demi-finale = 2e vs 3e
    // - principal/ordre 1 : finale = 1er de poule vs vainqueur de la demi (créée auto après la demi)
    // - places_4_5/ordre 2 : match pour les places 4-5
    // Le perdant de la demi est 3e (pas de match supplémentaire).
    async function genererSqueletteMaison1p5() {
        if (poules.length !== 1) return;
        var pouleId = poules[0].id;
        var nbT = currentTournoi.nb_terrains || 1;
        var newMatchs = [];

        // Demi-finale (principal) : 2e vs 3e — T1
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'principal',
            status: 'en_attente', ordre: 0, terrain: 1,
            equipe_a_id: null,
            equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: 2, equipe_a_source_type: 'rang_poule',
            equipe_b_id: null,
            equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: 3, equipe_b_source_type: 'rang_poule'
        });

        // Match places 4-5 : 4e vs 5e — T2 (en parallèle), ou T1 si pas de 2e terrain
        newMatchs.push({
            tournoi_id: currentTournoi.id, phase: 'finale', bracket: 'places_4_5',
            status: 'en_attente', ordre: 1, terrain: nbT >= 2 ? 2 : 1,
            equipe_a_id: null,
            equipe_a_source_poule_id: pouleId, equipe_a_source_ordre: 4, equipe_a_source_type: 'rang_poule',
            equipe_b_id: null,
            equipe_b_source_poule_id: pouleId, equipe_b_source_ordre: 5, equipe_b_source_type: 'rang_poule'
        });

        // La finale (principal/ordre 1) sera créée par genererTourSuivant('principal')
        // automatiquement quand la demi sera terminée (via le hook dans saveScore).

        var res = await supa.from('matchs').insert(newMatchs).select();
        if (res.error) { showToast('Erreur squelette : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        await propagateRangPoule();
    }

    async function genererPhaseFinale() {
        if (guardReadOnly()) return;
        if (!poulesToutesTerminees()) {
            showToast('Toutes les poules doivent être terminées avant la phase finale.', 'error');
            return;
        }

        // Choix du format : on présente tout le catalogue au juge-arbitre.
        var format = await choisirFormatPhaseFinale('finale');
        if (!format) return;

        if (matchs.some(function (m) { return m.phase === 'finale'; })) {
            if (!confirm('Des matchs de phase finale existent déjà. Tout regénérer (les scores existants seront perdus) ?')) return;
            await supa.from('matchs').delete().eq('tournoi_id', currentTournoi.id).eq('phase', 'finale');
            matchs = matchs.filter(function (m) { return m.phase !== 'finale'; });
        }

        // Un format sans générateur "équipes réelles" pose son squelette : les poules
        // étant terminées, propagateRangPoule résout tous les placeholders aussitôt.
        if (format.finale) return await format.finale();
        if (await format.squelette() === false) return;
        await updateTournoi({ phase: 'finale' });
        render();
        showToast('Phase finale générée : ' + format.nom, 'ok');
        return;
    }

    // Génère le tour suivant d'un bracket dont tous les matchs du tour courant sont termines.
    // Calcule le tour suivant d'un bracket sans rien écrire : renvoie les matchs
    // à créer, ou null si rien n'est à créer. `liste` = les matchs sur lesquels
    // raisonner (les vrais, ou une simulation pour la vue tableau) ; `toast` =
    // showToast pour la vraie génération, une fonction vide pour la simulation.
    function calculerTourSuivant(bracket, liste, toast) {
        var bracketMatchs = liste.filter(function (m) {
            return m.phase === 'finale' && m.bracket === bracket;
        }).sort(function (a, b) { return a.ordre - b.ordre; });

        // Identifier le dernier "round" (= matchs avec le plus grand ordre groupé)
        // Approche simple : le dernier round est celui dont tous les matchs sont 'termine'
        // et qui n'a pas de successeur. On regroupe par paire d'ordres consécutifs.
        var nonTermine = bracketMatchs.filter(function (m) { return m.status !== 'termine' || !m.vainqueur_id; });
        if (nonTermine.length > 0) {
            toast('Il reste ' + nonTermine.length + ' match(s) non terminés dans ce bracket.', 'error');
            return;
        }

        // Cas barrage (3 équipes) : 1 match initial + 1 match "finale" à créer
        // Le premier round du bracket à 3 a 1 seul match. Le 2e round confronte gagnant vs exempté.
        // Pour détecter ça, on regarde si le bracket a un classement à 3.
        var rows = classementGlobal();
        var rangCible = null;
        if (bracket === 'principal') rangCible = null; // pas barrage
        else if (bracket === 'rang_2') rangCible = 2;
        else if (bracket === 'rang_3') rangCible = 3;
        else if (bracket === 'rang_4') rangCible = 4;
        else if (bracket.indexOf('rang_') === 0) rangCible = parseInt(bracket.split('_')[1], 10);

        var nbT = currentTournoi.nb_terrains || 1;
        var terrains = [];
        for (var t = 1; t <= nbT; t++) terrains.push(t);

        var nextMatchs = [];
        var nextOrdre = bracketMatchs.length;

        // Tableau principal (et tableau_b en mode 2p4) : structure standard bracket à élimination
        // Consolation du format 4 TS + 2 poules de 3 : 2 demis entre perdants de quart,
        // puis le match des places 5-6 (les 2 gagnants) et celui des places 7-8 (les 2 perdants).
        if (bracket === 'consolation_5_8') {
            if (bracketMatchs.length !== 2) {
                toast('Tableau de consolation déjà complet.', 'error');
                return;
            }
            var perdantC = function (m) {
                return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
            };
            nextMatchs.push({
                phase: 'finale', bracket: 'places_5_6',
                tournoi_id: currentTournoi.id, status: 'en_attente',
                ordre: 0, terrain: terrains[0],
                equipe_a_id: bracketMatchs[0].vainqueur_id,
                equipe_b_id: bracketMatchs[1].vainqueur_id
            });
            nextMatchs.push({
                phase: 'finale', bracket: 'places_7_8',
                tournoi_id: currentTournoi.id, status: 'en_attente',
                ordre: 0, terrain: terrains[1 % terrains.length],
                equipe_a_id: perdantC(bracketMatchs[0]),
                equipe_b_id: perdantC(bracketMatchs[1])
            });
            return nextMatchs;
        }

        if (bracket === 'principal' || bracket === 'tableau_b') {
            // Cas spécial 1p×5 : 1 seule demi → créer finale (1er de poule vs vainqueur demi)
            if (bracketMatchs.length === 1 && isConfig1p5()) {
                var demi = bracketMatchs[0];
                // 1er de la poule
                var pouleId = poules[0].id;
                var classement = computeClassement(pouleId);
                var premierId = classement[0] ? classement[0].id : null;
                if (!premierId) {
                    toast('Impossible de déterminer le 1er de poule pour la finale.', 'error');
                    return;
                }
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: premierId,
                    equipe_b_id: demi.vainqueur_id
                });
                // pas de match 3/4 : le perdant de la demi est 3e directement
            } else {
            // Si on a fait demi (2 matchs), on doit créer finale + match 3e/4e
            // Si on a fait quart (4 matchs), on doit créer demi (2 matchs)
            // Tableau direct de 8 : après les demies, le bracket compte 6 matchs
            // (4 quarts + 2 demies) — un total que la détection ci-dessous ne
            // reconnaît pas, d'où la finale jamais créée. Le dernier round est
            // alors les 2 demies.
            // 6 matchs = 4 quarts + 2 demies : le dernier round est les 2 demies.
            // Vrai pour le tableau direct de 8 comme pour les formats à têtes de
            // série exemptées, dont le bracket principal démarre aux quarts.
            var sixEstDemies = isConfigTableau8() || isConfig4ts2p4() || isConfig4ts2p3() || isConfig4ts3p3() || isConfig2ts3p4() || isConfig6ts2p4();
            var nbMatchsRoundCourant = bracketMatchs.length === 2 ? 2
                : (bracketMatchs.length === 4 ? 4
                : (bracketMatchs.length === 6 && sixEstDemies ? 2 : null));
            // Round courant = dernier round joué
            // On crée le round suivant : N/2 matchs (gagnants) + un match perdants si on est en demi
            if (nbMatchsRoundCourant === null) {
                // slice(-null) renverrait tout le bracket et produirait des matchs
                // absurdes : mieux vaut le dire que deviner.
                toast('Structure de tableau non reconnue (' + bracketMatchs.length +
                    ' matchs) : le tour suivant ne peut pas être déduit.', 'error');
                if (toast === showToast) console.error('[genererTourSuivant] bracket', bracket,
                    'de', bracketMatchs.length, 'matchs : round courant indéterminé');
                return;
            }
            var lastRound = bracketMatchs.slice(-nbMatchsRoundCourant);
            if (lastRound.length === 2) {
                // Finale + petite finale
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[1].vainqueur_id
                });
                // Petite finale (3e/4e)
                var loser0 = lastRound[0].vainqueur_id === lastRound[0].equipe_a_id ? lastRound[0].equipe_b_id : lastRound[0].equipe_a_id;
                var loser1 = lastRound[1].vainqueur_id === lastRound[1].equipe_a_id ? lastRound[1].equipe_b_id : lastRound[1].equipe_a_id;
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: loser0,
                    equipe_b_id: loser1
                });
            } else if (lastRound.length === 4 && (isConfig2ts3p4() || isConfig6ts2p4())) {
                // Formats 14 équipes : les quarts sont rangés par moitié de tableau
                // (Q1+Q2 en haut avec TS2, Q3+Q4 en bas avec TS1), d'où des demies
                // Q1/Q2 et Q3/Q4 — TS1 et TS2 ne peuvent se croiser qu'en finale.
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[1].vainqueur_id
                });
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: lastRound[2].vainqueur_id,
                    equipe_b_id: lastRound[3].vainqueur_id
                });
                // Consolation : les 4 perdants de quart jouent les places 5-8.
                var perdantQ14 = function (m) {
                    return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
                };
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 0, terrain: terrains[2 % terrains.length],
                    equipe_a_id: perdantQ14(lastRound[0]),
                    equipe_b_id: perdantQ14(lastRound[1])
                });
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 1, terrain: terrains[3 % terrains.length],
                    equipe_a_id: perdantQ14(lastRound[2]),
                    equipe_b_id: perdantQ14(lastRound[3])
                });
            } else if (lastRound.length === 4 && isConfig4ts2p4()) {
                // Format 12 équipes : quarts rangés par moitié de tableau
                // (Q1+Q2 avec TS2, Q3+Q4 avec TS1), donc demies Q1/Q2 et Q3/Q4.
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[1].vainqueur_id
                });
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: lastRound[2].vainqueur_id,
                    equipe_b_id: lastRound[3].vainqueur_id
                });
                // Consolation : les 4 perdants de quart jouent les places 5-8,
                // en respectant les mêmes moitiés de tableau.
                var perdantQ124 = function (m) {
                    return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
                };
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 0, terrain: terrains[2 % terrains.length],
                    equipe_a_id: perdantQ124(lastRound[0]),
                    equipe_b_id: perdantQ124(lastRound[1])
                });
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 1, terrain: terrains[3 % terrains.length],
                    equipe_a_id: perdantQ124(lastRound[2]),
                    equipe_b_id: perdantQ124(lastRound[3])
                });
            } else if (lastRound.length === 4 && (isConfig4ts2p3() || isConfig4ts3p3())) {
                // Formats 4 TS + 2 ou 3 poules de 3 : les quarts sont déjà rangés par moitié
                // de tableau (Q1+Q2 en haut, Q3+Q4 en bas), donc les demis opposent
                // Q1/Q2 et Q3/Q4 — et non Q1/Q4 comme dans le seeding générique.
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[1].vainqueur_id
                });
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: lastRound[2].vainqueur_id,
                    equipe_b_id: lastRound[3].vainqueur_id
                });
                // Consolation : les 4 perdants de quart jouent les places 5-8,
                // en respectant les mêmes moitiés de tableau.
                var perdantQ = function (m) {
                    return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
                };
                var consoOrdre = 0;
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: consoOrdre++, terrain: terrains[2 % terrains.length],
                    equipe_a_id: perdantQ(lastRound[0]),
                    equipe_b_id: perdantQ(lastRound[1])
                });
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: consoOrdre++, terrain: terrains[3 % terrains.length],
                    equipe_a_id: perdantQ(lastRound[2]),
                    equipe_b_id: perdantQ(lastRound[3])
                });
            } else if (lastRound.length === 4 && isConfigTableau8()) {
                // Tableau direct de 8 : les quarts sont rangés dans l'ordre du
                // tableau (Q1 et Q2 en haut, Q3 et Q4 en bas), donc les demies
                // opposent Q1/Q2 et Q3/Q4. Avec le seeding générique Q1/Q4, TS1
                // et TS2 se rencontreraient en demie au lieu de la finale.
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[1].vainqueur_id
                });
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: lastRound[2].vainqueur_id,
                    equipe_b_id: lastRound[3].vainqueur_id
                });
                // Les 4 perdants de quart enchaînent sur le tableau de
                // consolation, en respectant les mêmes moitiés : le règlement
                // rend les matchs de classement obligatoires, et c'est ce qui
                // porte chaque équipe à 3 matchs.
                var perdantQ8 = function (m) {
                    return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
                };
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 0, terrain: terrains[2 % terrains.length],
                    equipe_a_id: perdantQ8(lastRound[0]),
                    equipe_b_id: perdantQ8(lastRound[1])
                });
                nextMatchs.push({
                    phase: 'finale', bracket: 'consolation_5_8',
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: 1, terrain: terrains[3 % terrains.length],
                    equipe_a_id: perdantQ8(lastRound[2]),
                    equipe_b_id: perdantQ8(lastRound[3])
                });
            } else if (lastRound.length === 4) {
                // Quarts -> Demis (2 matchs)
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[0],
                    equipe_a_id: lastRound[0].vainqueur_id,
                    equipe_b_id: lastRound[3].vainqueur_id
                });
                nextMatchs.push({
                    phase: 'finale', bracket: bracket,
                    tournoi_id: currentTournoi.id, status: 'en_attente',
                    ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                    equipe_a_id: lastRound[1].vainqueur_id,
                    equipe_b_id: lastRound[2].vainqueur_id
                });
            } else {
                toast('Tableau principal complet ou format non supporté pour le tour suivant.', 'error');
                return;
            }
            } // fin du else (cas non 1p×5)
        } else if (rangCible != null) {
            // Brackets secondaires : peuvent être à 3 (barrage + finale) ou à 4+ (idem principal sans 3e/4e ?)
            var rangRows = rows.filter(function (r) { return r.rang === rangCible; });
            var sortedRows = trierParStats(rangRows);
            // Pour rang_2, on a déjà retiré le meilleur 2e qualifié principal ; il faut refaire le tri
            if (bracket === 'rang_2') {
                sortedRows = trierParStats(rangRows).slice(1);
            }
            // Cas spécial config maison 3p (4+4+5) : l'exempté est l'équipe de la poule de 5 (rang_2 → 3e C5, rang_3 → 4e C5, rang_4 → 5e C5)
            if (isConfig3p_4_4_5() && bracketMatchs.length === 1 && (bracket === 'rang_2' || bracket === 'rang_3' || bracket === 'rang_4')) {
                var poules5_b = poules.filter(function (p) {
                    return equipes.filter(function (e) { return e.poule_id === p.id; }).length === 5;
                });
                if (poules5_b.length === 1) {
                    var rankInPoule5 = rangCible + 1; // rang_2 → rang 3 de poule 5, etc.
                    var classement5 = computeClassement(poules5_b[0].id);
                    var exemptedId = classement5[rankInPoule5 - 1] ? classement5[rankInPoule5 - 1].id : null;
                    if (exemptedId) {
                        var winB = bracketMatchs[0].vainqueur_id;
                        nextMatchs.push({
                            phase: 'finale', bracket: bracket,
                            tournoi_id: currentTournoi.id, status: 'en_attente',
                            ordre: nextOrdre++, terrain: terrains[0],
                            equipe_a_id: exemptedId,
                            equipe_b_id: winB
                        });
                        // Sauter le bloc standard ci-dessous en appelant 'do insert' direct
                        return nextMatchs;
                    }
                }
            }
            if (sortedRows.length === 3) {
                // Barrage déjà joué -> finale entre exempté et gagnant
                var exempted = sortedRows[0];
                var winnerBarrage = bracketMatchs[0].vainqueur_id;
                var loserBarrage = bracketMatchs[0].vainqueur_id === bracketMatchs[0].equipe_a_id
                    ? bracketMatchs[0].equipe_b_id : bracketMatchs[0].equipe_a_id;
                // Finale du mini bracket
                if (bracketMatchs.length === 1) {
                    nextMatchs.push({
                        phase: 'finale', bracket: bracket,
                        tournoi_id: currentTournoi.id, status: 'en_attente',
                        ordre: nextOrdre++, terrain: terrains[0],
                        equipe_a_id: exempted.equipe_id,
                        equipe_b_id: winnerBarrage
                    });
                    // (Pas de match supplémentaire pour le 3e place : c'est le perdant du barrage)
                } else {
                    toast('Ce mini-bracket est déjà terminé.', 'error');
                    return;
                }
            } else if (sortedRows.length === 2) {
                // Match unique déjà joué = pas de tour suivant
                toast('Bracket déjà terminé (2 équipes = 1 seul match).', 'error');
                return;
            } else if (sortedRows.length >= 4) {
                // Même logique que principal mais sans match 3e/4e (on garde simple)
                var nbCourant = bracketMatchs.length === 2 ? 2 : (bracketMatchs.length === 4 ? 4 : null);
                if (!nbCourant) {
                    toast('Format non supporté pour ce bracket.', 'error');
                    return;
                }
                var lastRound2 = bracketMatchs.slice(-nbCourant);
                if (lastRound2.length === 2) {
                    nextMatchs.push({
                        phase: 'finale', bracket: bracket,
                        tournoi_id: currentTournoi.id, status: 'en_attente',
                        ordre: nextOrdre++, terrain: terrains[0],
                        equipe_a_id: lastRound2[0].vainqueur_id,
                        equipe_b_id: lastRound2[1].vainqueur_id
                    });
                } else if (lastRound2.length === 4) {
                    nextMatchs.push({
                        phase: 'finale', bracket: bracket,
                        tournoi_id: currentTournoi.id, status: 'en_attente',
                        ordre: nextOrdre++, terrain: terrains[0],
                        equipe_a_id: lastRound2[0].vainqueur_id,
                        equipe_b_id: lastRound2[3].vainqueur_id
                    });
                    nextMatchs.push({
                        phase: 'finale', bracket: bracket,
                        tournoi_id: currentTournoi.id, status: 'en_attente',
                        ordre: nextOrdre++, terrain: terrains[1 % terrains.length],
                        equipe_a_id: lastRound2[1].vainqueur_id,
                        equipe_b_id: lastRound2[2].vainqueur_id
                    });
                }
            }
        }

        if (nextMatchs.length === 0) {
            toast('Rien à générer pour ce tour.', 'error');
            return null;
        }
        return nextMatchs;
    }

    async function genererTourSuivant(bracket) {
        var nextMatchs = calculerTourSuivant(bracket, matchs, showToast);
        if (!nextMatchs) return;
        var res = await supa.from('matchs').insert(nextMatchs).select();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        matchs = matchs.concat(res.data);
        render();
        showToast(res.data.length + ' match(s) suivants générés', 'ok');
    }

    // Le tour courant d'un bracket est-il complet (donc on peut générer la suite) ?
    function bracketTourComplet(bracket, liste) {
        var b = (liste || matchs).filter(function (m) { return m.phase === 'finale' && m.bracket === bracket; });
        if (b.length === 0) return false;
        // Tous terminés et il reste un round à jouer ?
        var allDone = b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        if (!allDone) return false;
        // Heuristique : si le bracket a pour entrants 4 -> 4 puis 2 puis 2 (finale+3e/4e) = 8 matchs total
        // 2 entrants -> 1 match total. 3 entrants -> 2 matchs total.
        // On évalue si le nb de matchs courants est "complet"
        return !bracketEstFini(bracket, liste);
    }

    function bracketEstFini(bracket, liste) {
        var source = liste || matchs;
        var b = source.filter(function (m) { return m.phase === 'finale' && m.bracket === bracket; });
        if (b.length === 0) return false;

        // Poules de classement (format 9 équipes) : triangulaire complet de 3 matchs,
        // pas de tour suivant — le classement du triangulaire donne directement les places.
        if (bracket.indexOf('classement_') === 0) {
            return b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Consolation 5-8 : 2 demis, puis les matchs 5-6 et 7-8 (brackets séparés).
        // Le bracket lui-même s'arrête après ses 2 demis.
        if (bracket === 'consolation_5_8') {
            if (!b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; })) return false;
            // Fini seulement une fois les matchs 5-6 / 7-8 créés.
            return source.some(function (m) {
                return m.phase === 'finale' && (m.bracket === 'places_5_6' || m.bracket === 'places_7_8');
            });
        }

        // Brackets "places_X_Y" du mode maison : 1 seul match attendu, fini dès qu'il est joué
        if (bracket.indexOf('places_') === 0) {
            return b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Tableau direct de 8 : principal = 8 matchs (4 quarts + 2 demies +
        // finale + petite finale).
        //
        // À traiter ici, avant le repli général : celui-ci déduit les entrants
        // du classement des poules. Sans poule, il ne trouve aucun entrant,
        // conclut « 0 match attendu » et déclare le bracket fini dès les
        // quarts — les demies n'étaient donc jamais créées.
        if (bracket === 'principal' && isConfigTableau8()) {
            return b.length >= 8 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Formats 14 équipes : principal = 8 matchs
        // (4 quarts + 2 demies + finale + petite finale).
        if (bracket === 'principal' && (isConfig2ts3p4() || isConfig6ts2p4())) {
            return b.length >= 8 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Format 4 TS + 2 poules de 3 : principal = 8 matchs
        // (4 quarts + 2 demis + finale + petite finale).
        if (bracket === 'principal' && (isConfig4ts2p3() || isConfig4ts3p3())) {
            return b.length >= 8 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Format 4 TS + 2 poules de 4 : principal = 8 matchs
        // (4 quarts + 2 demies + finale + petite finale). Comme les 4 TS sont
        // hors poule, le repli général ne les compte pas comme entrants et
        // déclarerait le bracket fini dès les quarts.
        if (bracket === 'principal' && isConfig4ts2p4()) {
            return b.length >= 8 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode 1p×5 : principal = 2 matchs au total (demi + finale)
        if (bracket === 'principal' && isConfig1p5()) {
            return b.length >= 2 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode 1p×4 : principal = 1 seul match (la finale), fini dès qu'il est joué
        if (bracket === 'principal' && isConfig1p4()) {
            return b.length >= 1 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode maison 2p×4 : principal et tableau_b = 4 matchs chacun (2 demis + finale + 3e/4e)
        if (isConfig2p4() && (bracket === 'principal' || bracket === 'tableau_b')) {
            return b.length >= 4 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode maison 3p (3+3+4) : principal = 4 matchs (2 demis + finale + 3e/4e)
        if (isConfig3p_3_3_4() && bracket === 'principal') {
            return b.length >= 4 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Format 6 équipes : principal = 4 matchs (2 demies + finale + petite finale)
        if (isConfig2p3() && bracket === 'principal') {
            return b.length >= 4 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode maison 2p (4+3) : principal = 4 matchs (2 demis + finale + 3e/4e)
        if (isConfig2p_4_3() && bracket === 'principal') {
            return b.length >= 4 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
        }

        // Mode maison 3p (4+4+5) : principal = 4 matchs (2 demis + finale + 3e/4e),
        // rang_2/3/4 = 2 matchs chacun (barrage + finale)
        if (isConfig3p_4_4_5()) {
            if (bracket === 'principal') {
                return b.length >= 4 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
            }
            if (bracket === 'rang_2' || bracket === 'rang_3' || bracket === 'rang_4') {
                return b.length >= 2 && b.every(function (m) { return m.status === 'termine' && m.vainqueur_id; });
            }
        }

        var rows = classementGlobal();
        var rangCible = bracket === 'principal' ? null
            : bracket.indexOf('rang_') === 0 ? parseInt(bracket.split('_')[1], 10) : null;

        var entrants;
        if (bracket === 'principal') {
            var prems = trierParStats(rows.filter(function (r) { return r.rang === 1; }));
            var deuxs = trierParStats(rows.filter(function (r) { return r.rang === 2; }));
            entrants = prems.concat(deuxs.length > 0 ? [deuxs[0]] : []);
        } else if (rangCible === 2) {
            entrants = trierParStats(rows.filter(function (r) { return r.rang === 2; })).slice(1);
        } else if (rangCible != null) {
            entrants = trierParStats(rows.filter(function (r) { return r.rang === rangCible; }));
        }
        if (!entrants) return true;

        var n = entrants.length;
        var totalMatchs;
        if (n < 2) totalMatchs = 0;
        else if (n === 2) totalMatchs = 1;
        else if (n === 3) totalMatchs = 2;
        else if (n === 4) totalMatchs = bracket === 'principal' ? 4 : 3; // principal a 3e/4e en plus
        else if (n === 8) totalMatchs = bracket === 'principal' ? 8 : 7;
        else totalMatchs = n - 1; // fallback simple

        return b.length >= totalMatchs;
    }

    // ===== Résolution des dépendances (GM/PM) =====

    // Renvoie l'id d'équipe correspondant à un placeholder, ou null si non encore résolu.
    function resolveSource(pouleId, sourceOrdre, sourceType) {
        if (sourceOrdre == null || !sourceType) return null;
        var src = matchs.find(function (m) {
            return m.poule_id === pouleId && m.phase === 'poule' && m.ordre === sourceOrdre;
        });
        if (!src || src.status !== 'termine' || !src.vainqueur_id) return null;
        if (sourceType === 'gagnant') return src.vainqueur_id;
        // perdant = l'autre équipe
        if (src.equipe_a_id && src.equipe_b_id) {
            return src.vainqueur_id === src.equipe_a_id ? src.equipe_b_id : src.equipe_a_id;
        }
        return null;
    }

    // Pour chaque match dépendant de la poule, met à jour equipe_a_id / equipe_b_id si la source est résolue.
    // Résout les dépendances entre matchs de phase finale : « le vainqueur du
    // match X », « le perdant du match Y ».
    //
    // Distinct de propagateDependencies, qui ne regarde que les matchs d'une
    // même poule (m.poule_id === pouleId && m.phase === 'poule'). Un tableau à
    // élimination directe a besoin de l'autre sens : une référence directe au
    // match source, sans poule. C'est ce que permettent les colonnes
    // equipe_*_source_match_id (migration 20261026_tableau_source_match.sql).
    //
    // En cascade : résoudre un match peut en débloquer un autre (le vainqueur
    // d'un 16e remplit un 8e, qui une fois joué remplira un quart). On boucle
    // donc jusqu'à ce que plus rien ne bouge — avec une borne, pour qu'une
    // dépendance circulaire échoue au lieu de tourner sans fin.
    async function propagateFinale() {
        var perdantDe = function (m) {
            if (!m.equipe_a_id || !m.equipe_b_id || !m.vainqueur_id) return null;
            return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
        };

        for (var tour = 0; tour < 10; tour++) {
            var updates = [];

            matchs.forEach(function (m) {
                if (m.phase !== 'finale') return;
                var patch = {};

                [['a', m.equipe_a_source_match_id, m.equipe_a_source_type],
                 ['b', m.equipe_b_source_match_id, m.equipe_b_source_type]]
                .forEach(function (cote) {
                    var side = cote[0], srcId = cote[1], type = cote[2];
                    if (m['equipe_' + side + '_id']) return;          // déjà résolu
                    if (!srcId || (type !== 'gagnant' && type !== 'perdant')) return;

                    var src = matchs.find(function (x) { return x.id === srcId; });
                    if (!src || src.status !== 'termine' || !src.vainqueur_id) return;

                    var resolu = type === 'gagnant' ? src.vainqueur_id : perdantDe(src);
                    if (resolu) patch['equipe_' + side + '_id'] = resolu;
                });

                if (Object.keys(patch).length) updates.push({ id: m.id, patch: patch });
            });

            if (!updates.length) return;   // plus rien à résoudre

            for (var i = 0; i < updates.length; i++) {
                var u = updates[i];
                var res = await supa.from('matchs').update(u.patch).eq('id', u.id).select().single();
                if (res.error) {
                    console.error('[propagateFinale]', res.error);
                    continue;
                }
                var k = matchs.findIndex(function (m) { return m.id === u.id; });
                if (k >= 0) matchs[k] = res.data;
            }
        }
        console.error('[propagateFinale] 10 passes sans stabiliser : dépendance circulaire ?');
    }

    async function propagateDependencies(pouleId) {
        var updates = [];
        matchs.forEach(function (m) {
            if (m.poule_id !== pouleId || m.phase !== 'poule') return;
            var patch = {};
            if (!m.equipe_a_id && m.equipe_a_source_ordre != null) {
                var resolvedA = resolveSource(pouleId, m.equipe_a_source_ordre, m.equipe_a_source_type);
                if (resolvedA) patch.equipe_a_id = resolvedA;
            }
            if (!m.equipe_b_id && m.equipe_b_source_ordre != null) {
                var resolvedB = resolveSource(pouleId, m.equipe_b_source_ordre, m.equipe_b_source_type);
                if (resolvedB) patch.equipe_b_id = resolvedB;
            }
            if (Object.keys(patch).length > 0) updates.push({ id: m.id, patch: patch });
        });
        for (var i = 0; i < updates.length; i++) {
            var u = updates[i];
            var res = await supa.from('matchs').update(u.patch).eq('id', u.id).select().single();
            if (!res.error) {
                var idx = matchs.findIndex(function (m) { return m.id === u.id; });
                if (idx >= 0) matchs[idx] = res.data;
            }
        }
    }

    // Quand un match est réinitialisé/score effacé : reset les matchs dépendants (cascading).
    async function cascadeReset(pouleId, ordre) {
        var dependants = matchs.filter(function (m) {
            return m.poule_id === pouleId && m.phase === 'poule' && (
                m.equipe_a_source_ordre === ordre || m.equipe_b_source_ordre === ordre
            );
        });
        for (var i = 0; i < dependants.length; i++) {
            var d = dependants[i];
            var patch = {
                status: 'en_attente',
                score_a: null, score_b: null, vainqueur_id: null,
                started_at: null, finished_at: null,
                updated_at: new Date().toISOString()
            };
            if (d.equipe_a_source_ordre === ordre) patch.equipe_a_id = null;
            if (d.equipe_b_source_ordre === ordre) patch.equipe_b_id = null;
            var res = await supa.from('matchs').update(patch).eq('id', d.id).select().single();
            if (!res.error) {
                var idx = matchs.findIndex(function (m) { return m.id === d.id; });
                if (idx >= 0) matchs[idx] = res.data;
                // Cascade récursif
                await cascadeReset(pouleId, d.ordre);
            }
        }
    }

    // ===== Match : actions admin =====

    async function startMatch(matchId) {
        if (guardReadOnly()) return;
        // Arrêter les autres matchs en cours sur le même terrain
        var match = matchs.find(function (m) { return m.id === matchId; });
        if (!match) return;

        // Contrôle du repos réglementaire. Le règlement permet d'y déroger, mais
        // « il faudra l'accord écrit des 4 joueurs, auprès du Juge-Arbitre » : on
        // avertit sans bloquer, la décision appartient au JA.
        var repos = controlerRepos(match);
        if (!repos.ok) {
            var lignes = repos.equipes.map(function (e) {
                return '  • ' + e.nom + ' : ' + e.ecoule + ' min de repos (minimum ' + e.du + ' min)';
            }).join('\n');
            var rappel = (currentTournoi && currentTournoi.homologue)
                ? '\n\nRèglement FFT : le repos peut ne pas être pris, mais cela exige '
                  + 'l\'accord ÉCRIT des 4 joueurs auprès du juge-arbitre.'
                : '';
            if (!confirm('⚠️ TEMPS DE REPOS NON RESPECTÉ\n\n' + lignes + rappel
                + '\n\nLancer le match quand même ?')) return;
        }

        // Aucune rencontre ne peut débuter après minuit (règlement FFT) : ne concerne
        // que les tournois homologués.
        if (currentTournoi && currentTournoi.homologue && new Date().getHours() === 0) {
            if (!confirm('⚠️ Il est après minuit.\n\nLe règlement FFT interdit de faire '
                + 'débuter une rencontre après minuit.\n\nLancer quand même ?')) return;
        }

        var others = matchs.filter(function (m) { return m.terrain === match.terrain && m.status === 'en_cours' && m.id !== matchId; });
        for (var i = 0; i < others.length; i++) {
            await supa.from('matchs').update({ status: 'en_attente', started_at: null }).eq('id', others[i].id);
        }
        var res = await supa.from('matchs').update({
            status: 'en_cours',
            started_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        }).eq('id', matchId).select().single();
        if (res.error) { showToast('Erreur', 'error'); console.error(res.error); return; }
        await loadDetails();
        render();
    }

    async function saveScore(matchId) {
        if (guardReadOnly()) return;
        var scoreA = '', scoreB = '';
        var legacyA = document.getElementById('score-a-' + matchId);
        var legacyB = document.getElementById('score-b-' + matchId);
        if (legacyA && legacyB) {
            // Mode libre / americano : un seul champ par équipe
            scoreA = legacyA.value.trim();
            scoreB = legacyB.value.trim();
        } else {
            // Mode multi-sets : on agrège les inputs par index
            var grid = document.querySelector('.sets-grid[data-match="' + matchId + '"]');
            if (grid) {
                var nb = parseInt(grid.getAttribute('data-nb'), 10) || 0;
                var aVals = [], bVals = [];
                for (var i = 0; i < nb; i++) {
                    var a = grid.querySelector('.set-input-a[data-idx="' + i + '"]');
                    var b = grid.querySelector('.set-input-b[data-idx="' + i + '"]');
                    var va = a ? a.value.trim() : '';
                    var vb = b ? b.value.trim() : '';
                    // Ne pas pousser une manche vide (ex: 3e set non joué)
                    if (va === '' && vb === '') continue;
                    aVals.push(va === '' ? '0' : va);
                    bVals.push(vb === '' ? '0' : vb);
                }
                scoreA = aVals.join(' ');
                scoreB = bVals.join(' ');
            }
        }
        var vainqueurSel = document.getElementById('vainqueur-' + matchId);
        var vainqueurId = vainqueurSel ? vainqueurSel.value || null : null;

        // Validation du score selon le format
        var fmt = currentTournoi && currentTournoi.format_score;
        var validation = validateScore(scoreA, scoreB, fmt);
        if (!validation.ok) {
            showToast('Score invalide : ' + validation.error, 'error');
            return;
        }

        // Auto-déduction du vainqueur si la validation l'a trouvé et qu'aucun n'est sélectionné
        if (!vainqueurId && validation.vainqueurSide) {
            var match = matchs.find(function (m) { return m.id === matchId; });
            if (match) {
                vainqueurId = validation.vainqueurSide === 'a' ? match.equipe_a_id : match.equipe_b_id;
            }
        }
        // Cohérence : si l'admin a choisi un vainqueur, vérifier qu'il correspond au score
        if (vainqueurId && validation.vainqueurSide) {
            var match2 = matchs.find(function (m) { return m.id === matchId; });
            var expectedId = validation.vainqueurSide === 'a' ? match2.equipe_a_id : match2.equipe_b_id;
            if (expectedId && vainqueurId !== expectedId) {
                showToast('Le vainqueur sélectionné ne correspond pas au score saisi.', 'error');
                return;
            }
        }

        var res = await supa.from('matchs').update({
            score_a: scoreA,
            score_b: scoreB,
            vainqueur_id: vainqueurId,
            issue: 'normal',
            status: 'termine',
            finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        }).eq('id', matchId).select().single();

        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        await apresMatchTermine(matchId, res.data);
        showToast('Score enregistré', 'ok');
    }

    // Propagation commune à tout match qui vient d'être terminé (score, WO ou disqualification) :
    // matchs dépendants, squelette de phase finale, puis tour suivant du bracket.
    async function apresMatchTermine(matchId, data) {
        var i = matchs.findIndex(function (m) { return m.id === matchId; });
        if (i >= 0) matchs[i] = data;

        // Si un vainqueur est désigné, propager aux matchs dépendants de cette poule
        if (data.vainqueur_id && data.poule_id) {
            await propagateDependencies(data.poule_id);
        }
        // Propager aussi vers le squelette de phase finale si présent
        if (data.phase === 'poule') {
            await propagateRangPoule();
        }
        // Tableau créé d'avance : remplir les matchs qui attendaient ce résultat
        // (« vainqueur du 16e-1 », « perdant du quart 2 »), en cascade.
        if (data.phase === 'finale' && data.vainqueur_id) {
            await propagateFinale();
        }
        // Auto-générer le tour suivant en phase finale si le round courant est complet
        if (data.phase === 'finale' && data.bracket) {
            if (bracketTourComplet(data.bracket)) {
                try { await genererTourSuivant(data.bracket); } catch (err) { console.error(err); }
            }
        }
        render();
    }

    // Enregistre un match gagné par forfait (WO) ou par disqualification de l'adversaire.
    // Aucun score n'est saisi : en tournoi homologué le perdant prend -2 (WO) ou -1
    // (disqualification) au lieu de 1 pt, et aucun set ni jeu n'entre dans le départage.
    async function saveIssue(matchId, issue) {
        if (guardReadOnly()) return;
        var match = matchs.find(function (m) { return m.id === matchId; });
        if (!match) return;

        var vainqueurSel = document.getElementById('vainqueur-' + matchId);
        var vainqueurId = vainqueurSel ? vainqueurSel.value || null : null;
        if (!vainqueurId) {
            showToast('Sélectionne d\'abord l\'équipe qui GAGNE le match.', 'error');
            return;
        }

        var label = issue === 'wo' ? 'forfait (WO)' : 'disqualification';
        var eqPerdante = equipes.find(function (e) {
            return e.id === (vainqueurId === match.equipe_a_id ? match.equipe_b_id : match.equipe_a_id);
        });
        if (!confirm('Enregistrer une défaite par ' + label + ' pour ' + equipeAffichage(eqPerdante) + ' ?\n\n'
            + 'Le score saisi sera effacé.'
            + (currentTournoi && currentTournoi.homologue
                ? '\nBarème FFT : ' + (issue === 'wo' ? '-2' : '-1') + ' pt pour le perdant.'
                : ''))) return;

        var res = await supa.from('matchs').update({
            score_a: null, score_b: null,
            vainqueur_id: vainqueurId,
            issue: issue,
            status: 'termine',
            finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        }).eq('id', matchId).select().single();

        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        await apresMatchTermine(matchId, res.data);
        showToast('Défaite par ' + label + ' enregistrée', 'ok');
    }

    async function resetMatch(matchId) {
        if (guardReadOnly()) return;
        if (!confirm('Réinitialiser ce match (effacer le score) ?\n\n⚠️ Les matchs dépendants de ce résultat seront aussi réinitialisés.')) return;
        var match = matchs.find(function (m) { return m.id === matchId; });
        var res = await supa.from('matchs').update({
            score_a: null, score_b: null, vainqueur_id: null,
            issue: 'normal',
            status: 'en_attente', started_at: null, finished_at: null,
            updated_at: new Date().toISOString()
        }).eq('id', matchId).select().single();
        if (res.error) { showToast('Erreur', 'error'); return; }
        var i = matchs.findIndex(function (m) { return m.id === matchId });
        if (i >= 0) matchs[i] = res.data;

        // Cascade reset des matchs dépendants
        if (match && match.poule_id != null) {
            await cascadeReset(match.poule_id, match.ordre);
        }
        // Si on a reset un match de poule, invalider les résolutions de phase finale qui
        // dépendaient potentiellement de cette poule, puis recalculer.
        if (match && match.phase === 'poule') {
            await unresolvePhaseFinale(match.poule_id);
            await propagateRangPoule();
        }
        render();
    }

    // Quand un match de poule est reset, on efface les equipe_*_id des matchs de phase finale
    // en_attente dont la source est cette poule (rang_poule) ou globale (meilleur_2e/autres_2es)
    // si la poule n'est plus complète. Ne touche pas aux matchs déjà démarrés.
    async function unresolvePhaseFinale(pouleIdReset) {
        var pouleEncoreComplete = !matchs.some(function (m) {
            return m.phase === 'poule' && m.poule_id === pouleIdReset && m.status !== 'termine';
        });
        var pouleToujoursOK = pouleEncoreComplete; // si tjs complète, pas de reset

        var matchsFinale = matchs.filter(function (m) {
            return m.phase === 'finale' && m.status === 'en_attente';
        });
        var updates = [];
        matchsFinale.forEach(function (m) {
            var patch = {};
            // Side A
            if (m.equipe_a_id) {
                var tA = m.equipe_a_source_type;
                var pA = m.equipe_a_source_poule_id;
                if (tA === 'rang_poule' && pA === pouleIdReset && !pouleToujoursOK) patch.equipe_a_id = null;
                if ((tA === 'meilleur_2e' || tA === 'autres_2es')) patch.equipe_a_id = null;
            }
            if (m.equipe_b_id) {
                var tB = m.equipe_b_source_type;
                var pB = m.equipe_b_source_poule_id;
                if (tB === 'rang_poule' && pB === pouleIdReset && !pouleToujoursOK) patch.equipe_b_id = null;
                if ((tB === 'meilleur_2e' || tB === 'autres_2es')) patch.equipe_b_id = null;
            }
            if (Object.keys(patch).length > 0) updates.push({ id: m.id, patch: patch });
        });
        for (var i = 0; i < updates.length; i++) {
            var u = updates[i];
            var res = await supa.from('matchs').update(u.patch).eq('id', u.id).select().single();
            if (!res.error) {
                var idx = matchs.findIndex(function (mm) { return mm.id === u.id; });
                if (idx >= 0) matchs[idx] = res.data;
            }
        }
    }

    // ===== Classement manuel =====

    async function setClassementPoule(equipeId, pos) {
        var res = await supa.from('equipes').update({ classement_poule: pos || null }).eq('id', equipeId).select().single();
        if (res.error) { showToast('Erreur', 'error'); return; }
        var i = equipes.findIndex(function (e) { return e.id === equipeId });
        if (i >= 0) equipes[i] = res.data;
        render();
    }

    // ===== Render =====

    function el(tag, attrs, children) {
        var e = document.createElement(tag);
        if (attrs) Object.keys(attrs).forEach(function (k) {
            if (k === 'class') e.className = attrs[k];
            else if (k === 'onclick') e.onclick = attrs[k];
            else if (k === 'onchange') e.onchange = attrs[k];
            else if (k === 'oninput') e.oninput = attrs[k];
            else if (k === 'style') e.style.cssText = attrs[k];
            else if (k === 'html') e.innerHTML = attrs[k];
            else e.setAttribute(k, attrs[k]);
        });
        if (children) {
            (Array.isArray(children) ? children : [children]).forEach(function (c) {
                if (c === null || c === undefined) return;
                if (typeof c === 'string') e.appendChild(document.createTextNode(c));
                else e.appendChild(c);
            });
        }
        return e;
    }

    function render() {
        var root = document.getElementById('tournoi-root');
        if (!root) return;
        root.innerHTML = '';

        if (!currentTournoi) {
            root.appendChild(renderCreate());
        } else {
            root.appendChild(renderHeader());
            root.appendChild(renderTabsBar());
            if (activeTab === 'pointage') {
                root.appendChild(renderPointageSection());
                root.appendChild(renderAnnuaireSection());
            } else {
                var setup = el('div', { class: 'tournoi-setup-grid' });
                setup.appendChild(renderEquipesSection());
                setup.appendChild(renderPoulesSection());
                root.appendChild(setup);
                root.appendChild(renderMatchsSection());
                root.appendChild(renderResultatsSection());
            }
        }
    }

    function renderTabsBar() {
        var bar = el('div', { class: 'tournoi-tabs' });
        var tabs = [
            { id: 'matchs', label: '🎮 Matchs & poules' },
            { id: 'pointage', label: '📋 Pointage' }
        ];
        tabs.forEach(function (t) {
            var btn = el('button', {
                class: 'tournoi-tab' + (activeTab === t.id ? ' tournoi-tab--active' : ''),
                onclick: function () { activeTab = t.id; render(); }
            }, t.label);
            bar.appendChild(btn);
        });
        // Bouton imprimer à droite
        var spacer = el('div', { class: 'tournoi-tabs-spacer' });
        bar.appendChild(spacer);
        var printBtn = el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: function () { window.open('live/tournoi/print/?t=' + currentTournoi.id, '_blank'); },
            title: 'Ouvre une page imprimable (poules + matchs)'
        }, '🖨️ Imprimer / PDF');
        bar.appendChild(printBtn);
        var diagBtn = el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: function () { window.open('live/tournoi/diag/?t=' + currentTournoi.id, '_blank'); },
            title: 'Pourquoi un match n\'apparaît pas : config détectée, brackets en base, '
                 + 'et ce qui bloque le tour suivant. Lecture seule.'
        }, '🔎 Diagnostic');
        bar.appendChild(diagBtn);
        return bar;
    }

    // Renvoie ["Affichage J1", "Affichage J2"] pour le pointage.
    // Si joueurs liés : "Prénom Nom". Sinon fallback split du nom d'équipe sur "/".
    function nomsJoueurs(eq) {
        var j1 = findJoueur(eq.joueur_j1_id);
        var j2 = findJoueur(eq.joueur_j2_id);
        if (j1 || j2) {
            return [
                j1 ? (j1.prenom + ' ' + j1.nom) : 'Joueur 1',
                j2 ? (j2.prenom + ' ' + j2.nom) : 'Joueur 2'
            ];
        }
        var parts = (eq.nom || '').split('/').map(function (s) { return s.trim(); }).filter(Boolean);
        return [parts[0] || 'Joueur 1', parts[1] || 'Joueur 2'];
    }

    // Affiche sous la ligne les classés FFT qui portent ce nom (club, comité, rang) et
    // rattache la fiche à celui choisi : son identifiant FFT servira aux mises à jour.
    async function choisirHomonyme(j, ligne) {
        var suivant = ligne.nextSibling;
        if (suivant && suivant.classList && suivant.classList.contains('homonymes-panneau')) { suivant.remove(); return; }
        var panneau = el('div', { class: 'homonymes-panneau' }, el('p', { class: 'tournoi-hint' }, 'Recherche sur Ten\'Up…'));
        ligne.parentNode.insertBefore(panneau, ligne.nextSibling);
        var res = await supa.functions.invoke('fft-recherche', { body: { nom: j.nom, prenom: j.prenom, genre: j.genre || null } });
        panneau.innerHTML = '';
        if (res.error) { panneau.appendChild(el('p', { class: 'tournoi-hint' }, 'Ten\'Up injoignable, réessaie plus tard.')); return; }
        var cands = (res.data && res.data.joueurs) || [];
        panneau.appendChild(el('p', { class: 'tournoi-hint' }, cands.length
            ? cands.length + ' classé(s) FFT « ' + j.prenom + ' ' + j.nom + ' ». Lequel est notre joueur ? (le club et le comité aident)'
            : 'Plus aucun classé à ce nom ce mois-ci.'));
        cands.sort(function (a, b) { return (b.comite === 'OISE') - (a.comite === 'OISE') || a.rang - b.rang; });
        cands.forEach(function (c) {
            panneau.appendChild(el('button', {
                class: 'homonyme-choix',
                onclick: async function () {
                    var r = await supa.from('joueurs').update({
                        fft_id_crm: c.id_crm, fft_rang: c.rang, fft_points: c.points, fft_club: c.club, fft_mois: c.mois,
                        genre: j.genre || c.genre, fft_statut: 'classe', fft_verifie_le: new Date().toISOString(),
                        updated_at: new Date().toISOString()
                    }).eq('id', j.id).select().single();
                    if (r.error) {
                        showToast(/duplicate|unique/i.test(r.error.message)
                            ? 'Ce classé est déjà rattaché à une autre fiche : fusionne les deux fiches.' : 'Erreur : ' + r.error.message, 'error');
                        return;
                    }
                    var i = joueurs.findIndex(function (x) { return x.id === j.id; });
                    if (i >= 0) joueurs[i] = r.data;
                    showToast(j.prenom + ' ' + j.nom + ' → ' + c.rang.toLocaleString('fr-FR') + 'e FFT', 'ok');
                    render();
                }
            }, [el('strong', null, c.rang.toLocaleString('fr-FR') + 'e'), ' ' + c.prenom + ' ' + c.nom,
                el('span', null, [c.club, c.comite].filter(Boolean).join(' · '))]));
        });
        panneau.appendChild(el('button', {
            class: 'homonyme-choix homonyme-choix--aucun',
            onclick: async function () {
                var r = await supa.from('joueurs').update({ fft_statut: 'non_classe', fft_verifie_le: new Date().toISOString() }).eq('id', j.id).select().single();
                if (r.error) { showToast('Erreur : ' + r.error.message, 'error'); return; }
                var i = joueurs.findIndex(function (x) { return x.id === j.id; });
                if (i >= 0) joueurs[i] = r.data;
                render();
            }
        }, 'Aucun : notre joueur n\'est pas classé'));
    }

    // ===== Annuaire des joueurs =====
    // Liste TOUS les joueurs de la base, pas seulement ceux du tournoi courant : un
    // doublon vient souvent d'un ancien tournoi, invisible depuis le pointage.
    // Permet de renommer, fusionner et supprimer sans passer par SQL.
    function renderAnnuaireSection() {
        var card = el('div', { class: 'tournoi-card' });
        var head = el('div', { class: 'annuaire-head' });
        head.appendChild(el('h3', { class: 'tournoi-section-title' },
            '👥 Annuaire des joueurs (' + joueurs.length + ')'));

        var replie = annuaireReplie;
        var btnToggle = el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: function () { annuaireReplie = !annuaireReplie; render(); }
        }, replie ? '▸ Afficher' : '▾ Masquer');
        head.appendChild(el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: actualiserClassementsFFT,
            title: 'Rattache chaque joueur au dernier classement FFT importé (par licence, sinon par nom quand il n\'y a pas d\'homonyme)'
        }, '🔄 Actualiser les classements FFT'));
        head.appendChild(btnToggle);
        card.appendChild(head);

        if (replie) return card;

        card.appendChild(el('p', { class: 'tournoi-hint' },
            'Tous les joueurs enregistrés, tous tournois confondus. '
            + 'Les doublons sont signalés : deux fiches ne peuvent pas porter le même '
            + 'nom et prénom, mais tu peux les fusionner ou en supprimer une.'));

        var filtre = el('input', {
            type: 'text',
            class: 'tournoi-input',
            style: 'width:100%;margin-bottom:0.8rem',
            placeholder: 'Filtrer par nom ou prénom…',
            value: annuaireFiltre,
            oninput: function (e) {
                annuaireFiltre = e.target.value;
                majListeAnnuaire();
            }
        });
        card.appendChild(filtre);

        var liste = el('div', { class: 'annuaire-liste' });
        card.appendChild(liste);

        // Combien d'équipes réfèrent chaque joueur, et dans quels tournois.
        function usageDe(joueurId) {
            return equipes.filter(function (e) {
                return e.joueur_j1_id === joueurId || e.joueur_j2_id === joueurId;
            });
        }

        // Repère les fiches qui se ressemblent (même identité normalisée).
        var parIdentite = {};
        joueurs.forEach(function (j) {
            var cle = normaliserIdentite(j.prenom) + '|' + normaliserIdentite(j.nom);
            (parIdentite[cle] = parIdentite[cle] || []).push(j.id);
        });

        function majListeAnnuaire() {
            liste.innerHTML = '';
            var q = normaliserIdentite(annuaireFiltre);
            var visibles = joueurs.filter(function (j) {
                if (!q) return true;
                return normaliserIdentite(j.prenom).indexOf(q) >= 0
                    || normaliserIdentite(j.nom).indexOf(q) >= 0;
            }).sort(function (a, b) {
                var c = (a.nom || '').localeCompare(b.nom || '', 'fr');
                return c !== 0 ? c : (a.prenom || '').localeCompare(b.prenom || '', 'fr');
            });

            if (visibles.length === 0) {
                liste.appendChild(el('p', { class: 'poule-empty' }, 'Aucun joueur trouvé.'));
                return;
            }

            visibles.forEach(function (j) {
                var usage = usageDe(j.id);
                var cle = normaliserIdentite(j.prenom) + '|' + normaliserIdentite(j.nom);
                var enDouble = (parIdentite[cle] || []).length > 1;

                var ligne = el('div', { class: 'annuaire-ligne' + (enDouble ? ' annuaire-ligne--double' : '') });

                var infos = el('div', { class: 'annuaire-infos' });
                infos.appendChild(el('span', { class: 'annuaire-nom' },
                    (j.prenom || '?') + ' ' + (j.nom || '?')));
                var meta = [];
                if (j.fft_rang != null) meta.push('#' + j.fft_rang.toLocaleString('fr-FR') + ' FFT' + (j.fft_club ? ' · ' + j.fft_club : ''));
                else if (j.fft_statut === 'non_classe') meta.push('non classé FFT');
                else if (j.points_fft != null) meta.push(j.points_fft + ' pts');
                meta.push(usage.length === 0
                    ? 'aucune équipe'
                    : usage.length + ' équipe' + (usage.length > 1 ? 's' : ''));
                infos.appendChild(el('span', { class: 'annuaire-meta' }, meta.join(' · ')));
                if (enDouble) {
                    infos.appendChild(el('span', { class: 'annuaire-alerte' }, '⚠️ fiche en double'));
                }
                if (j.fft_statut === 'homonymes') {
                    infos.appendChild(el('span', { class: 'annuaire-alerte' },
                        '⚠️ plusieurs classés FFT à ce nom : choisis le bon dans les suggestions à la prochaine inscription'));
                }
                ligne.appendChild(infos);

                var actions = el('div', { class: 'annuaire-actions' });
                if (j.fft_statut === 'homonymes') {
                    actions.appendChild(el('button', {
                        class: 'btn-live btn-live--primary btn-live--small',
                        title: 'Plusieurs classés FFT portent ce nom : choisir le bon',
                        onclick: function () { choisirHomonyme(j, ligne); }
                    }, '🔎 Choisir'));
                }
                actions.appendChild(el('button', {
                    class: 'btn-live btn-live--outline btn-live--small',
                    title: 'Modifier le nom et le prénom',
                    onclick: function () { renommerJoueur(j.id); }
                }, '✏️'));
                actions.appendChild(el('button', {
                    class: 'btn-live btn-live--outline btn-live--small',
                    title: 'Fusionner cette fiche avec une autre',
                    onclick: function () { fusionnerJoueur(j.id); }
                }, '⇄'));
                actions.appendChild(el('button', {
                    class: 'btn-live btn-live--outline btn-live--small',
                    title: usage.length
                        ? 'Supprimer — cette fiche est utilisée par ' + usage.length + ' équipe(s)'
                        : 'Supprimer cette fiche inutilisée',
                    onclick: function () { supprimerJoueur(j.id); }
                }, '🗑'));
                ligne.appendChild(actions);

                liste.appendChild(ligne);
            });
        }

        majListeAnnuaire();
        return card;
    }

    // Fusionne une fiche dans une autre, choisie par l'utilisateur.
    async function fusionnerJoueur(joueurId) {
        if (guardReadOnly()) return;
        var j = findJoueur(joueurId);
        if (!j) { showToast('Joueur introuvable', 'error'); return; }

        // Candidats : d'abord les homonymes, puis tous les autres.
        var homonymes = joueurs.filter(function (x) {
            return x.id !== joueurId && memeJoueur(x.prenom, x.nom, j.prenom, j.nom);
        });
        var candidats = homonymes.length ? homonymes : joueurs.filter(function (x) {
            return x.id !== joueurId;
        }).sort(function (a, b) { return (a.nom || '').localeCompare(b.nom || '', 'fr'); });

        if (candidats.length === 0) { showToast('Aucune autre fiche à fusionner.', 'error'); return; }

        var menu = 'Fusionner « ' + j.prenom + ' ' + j.nom + ' » DANS quelle fiche ?\n\n'
            + 'Les équipes de « ' + j.prenom + ' ' + j.nom + ' » seront rattachées à la fiche '
            + 'choisie, puis cette fiche-ci sera supprimée.\n\n';
        candidats.slice(0, 30).forEach(function (c, i) {
            var n = equipes.filter(function (e) {
                return e.joueur_j1_id === c.id || e.joueur_j2_id === c.id;
            }).length;
            menu += '  ' + (i + 1) + ' — ' + c.prenom + ' ' + c.nom + ' (' + n + ' équipe(s))\n';
        });
        menu += '\nTape un numéro :';

        var choix = prompt(menu, '1');
        if (choix == null) return;
        var idx = parseInt(String(choix).trim(), 10) - 1;
        if (isNaN(idx) || idx < 0 || idx >= Math.min(candidats.length, 30)) {
            showToast('Choix invalide', 'error');
            return;
        }
        var cible = candidats[idx];

        if (!confirm('Fusionner « ' + j.prenom + ' ' + j.nom + ' » dans « '
            + cible.prenom + ' ' + cible.nom + ' » ?\n\nCette action est irréversible.')) return;

        var ok = await basculerEquipes(joueurId, cible.id);
        if (!ok) return;

        var rd = await supa.from('joueurs').delete().eq('id', joueurId);
        if (rd.error) {
            showToast('Équipes rattachées, mais suppression impossible : ' + rd.error.message, 'error');
            console.error(rd.error);
        } else {
            joueurs = joueurs.filter(function (x) { return x.id !== joueurId; });
        }
        showToast('Fusionné dans « ' + cible.prenom + ' ' + cible.nom + ' »', 'ok');
        render();
    }

    // Rattache les équipes d'un joueur à un autre. Renvoie false en cas d'échec.
    async function basculerEquipes(deId, versId) {
        var aBasculer = equipes.filter(function (e) {
            return e.joueur_j1_id === deId || e.joueur_j2_id === deId;
        });
        for (var i = 0; i < aBasculer.length; i++) {
            var e = aBasculer[i];
            var patch = {};
            if (e.joueur_j1_id === deId) patch.joueur_j1_id = versId;
            if (e.joueur_j2_id === deId) patch.joueur_j2_id = versId;
            var rb = await supa.from('equipes').update(patch).eq('id', e.id).select().single();
            if (rb.error) {
                showToast('Erreur pendant la fusion : ' + rb.error.message, 'error');
                console.error(rb.error);
                return false;
            }
            var k = equipes.findIndex(function (x) { return x.id === rb.data.id; });
            if (k >= 0) equipes[k] = rb.data;
        }
        return true;
    }

    // Supprime une fiche joueur. Prévient si des équipes en dépendent : la base met
    // alors leurs références à NULL, et l'équipe perd silencieusement son joueur.
    async function supprimerJoueur(joueurId) {
        if (guardReadOnly()) return;
        var j = findJoueur(joueurId);
        if (!j) { showToast('Joueur introuvable', 'error'); return; }

        var usage = equipes.filter(function (e) {
            return e.joueur_j1_id === joueurId || e.joueur_j2_id === joueurId;
        });

        var msg = 'Supprimer « ' + j.prenom + ' ' + j.nom + ' » ?\n\n';
        if (usage.length > 0) {
            msg += '⚠️ Cette fiche est utilisée par ' + usage.length + ' équipe(s) de CE tournoi.\n'
                 + 'Elles perdront ce joueur, qui apparaîtra comme « ? ».\n\n'
                 + 'Si c\'est un doublon, utilise plutôt ⇄ Fusionner : les équipes seront '
                 + 'reportées sur la fiche conservée.\n\n';
        } else {
            msg += 'Cette fiche n\'est utilisée par aucune équipe de ce tournoi.\n'
                 + '(Elle peut l\'être dans un autre tournoi : la suppression y laissera '
                 + 'aussi un joueur vide.)\n\n';
        }
        msg += 'Cette action est irréversible. Confirmer ?';
        if (!confirm(msg)) return;

        var res = await supa.from('joueurs').delete().eq('id', joueurId);
        if (res.error) {
            showToast('Erreur : ' + res.error.message, 'error');
            console.error(res.error);
            return;
        }
        joueurs = joueurs.filter(function (x) { return x.id !== joueurId; });
        showToast('Joueur supprimé', 'ok');
        await loadDetails();
        render();
    }

    function renderPointageSection() {
        var card = el('div', { class: 'tournoi-card' });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '📋 Pointage des joueurs'));

        var nbJoueurs = equipes.length * 2;
        var nbPresent = equipes.reduce(function (acc, e) {
            return acc + (e.present_j1 ? 1 : 0) + (e.present_j2 ? 1 : 0);
        }, 0);
        var nbPaye = equipes.reduce(function (acc, e) {
            return acc + (e.paye_j1 ? 1 : 0) + (e.paye_j2 ? 1 : 0);
        }, 0);
        // Confirmé = a dit qu'il venait ; un joueur déjà présent compte aussi.
        var nbConfirme = equipes.reduce(function (acc, e) {
            return acc + ((e.confirme_j1 || e.present_j1) ? 1 : 0) + ((e.confirme_j2 || e.present_j2) ? 1 : 0);
        }, 0);

        var stats = el('div', { class: 'pointage-stats' });
        stats.appendChild(el('div', { class: 'pointage-stat' }, [
            el('span', { class: 'pointage-stat-label' }, 'Confirmés'),
            el('span', { class: 'pointage-stat-value' }, nbConfirme + ' / ' + nbJoueurs)
        ]));
        stats.appendChild(el('div', { class: 'pointage-stat' }, [
            el('span', { class: 'pointage-stat-label' }, 'Présents'),
            el('span', { class: 'pointage-stat-value' }, nbPresent + ' / ' + nbJoueurs)
        ]));
        stats.appendChild(el('div', { class: 'pointage-stat' }, [
            el('span', { class: 'pointage-stat-label' }, 'Payés'),
            el('span', { class: 'pointage-stat-value' }, nbPaye + ' / ' + nbJoueurs)
        ]));
        card.appendChild(stats);

        if (equipes.length === 0) {
            card.appendChild(el('p', { class: 'tournoi-empty' }, 'Aucune équipe inscrite.'));
            return card;
        }

        // Liste : équipes triées par nom, avec leur poule, et 2 lignes joueurs par carte
        // Par heure du premier match quand on la connaît (on pointe dans l'ordre
        // où les équipes vont jouer), sinon par nom.
        var sorted = equipes.slice().sort(function (a, b) {
            var pa = premierMatchEquipe(a), pb = premierMatchEquipe(b);
            var ha = pa ? hhmmVersMinutes(pa.h) : 1e9, hb = pb ? hhmmVersMinutes(pb.h) : 1e9;
            return ha - hb || a.nom.localeCompare(b.nom);
        });
        var list = el('div', { class: 'pointage-list' });
        sorted.forEach(function (eq) {
            var p = poules.find(function (po) { return po.id === eq.poule_id; });
            var noms = nomsJoueurs(eq);

            var complete = eq.present_j1 && eq.present_j2;
            var card2 = el('div', { class: 'pointage-equipe' + (complete ? ' pointage-equipe--complete' : '') });
            var head = el('div', { class: 'pointage-equipe-head' });
            head.appendChild(el('span', { class: 'pointage-equipe-nom' }, equipeAffichage2L(eq)));
            if (p) head.appendChild(el('span', { class: 'pointage-poule' }, p.nom));
            card2.appendChild(head);

            // Heures : convocation envoyée, premier match estimé, et l'heure à
            // laquelle il faudrait convoquer pour ce premier match.
            var conv = convocationEquipe(eq);
            var prem = premierMatchEquipe(eq);
            var infos = [];
            if (conv) infos.push('📣 Convoqués ' + conv);
            if (prem) {
                infos.push('🎾 1er match ~' + prem.h + (prem.m.terrain ? ' (T' + prem.m.terrain + ')' : ''));
                var aConvoquer = minutesVersHHMM(hhmmVersMinutes(prem.h) - AVANCE_CONVOCATION_MIN);
                if (!conv) infos.push('→ convoquer ' + aConvoquer);
                else if (hhmmVersMinutes(conv) > hhmmVersMinutes(prem.h)) infos.push('⚠️ convoqués après leur 1er match');
            }
            if (infos.length) card2.appendChild(el('div', { class: 'pointage-heures' }, infos.join(' · ')));

            card2.appendChild(renderJoueurRow(eq, 'j1', noms[0]));
            card2.appendChild(renderJoueurRow(eq, 'j2', noms[1]));

            list.appendChild(card2);
        });
        card.appendChild(list);

        return card;
    }

    function renderJoueurRow(eq, suffix, nomJoueur) {
        var presentFlag = 'present_' + suffix;
        var payeFlag = 'paye_' + suffix;
        var confirmeFlag = 'confirme_' + suffix;
        var on1 = !!eq[presentFlag];
        var on2 = !!eq[payeFlag];
        var joueurId = suffix === 'j1' ? eq.joueur_j1_id : eq.joueur_j2_id;

        var row = el('div', { class: 'pointage-joueur' + (on1 ? ' pointage-joueur--present' : '')
            + (on2 ? ' pointage-joueur--paye' : '') + (!on1 && eq[confirmeFlag] ? ' pointage-joueur--confirme' : '') });
        var tel = joueurId && telephones[joueurId];
        if (tel) {
            var nomBloc = el('span', { class: 'pointage-joueur-nom' }, nomJoueur);
            nomBloc.appendChild(el('a', {
                class: 'pointage-joueur-tel',
                href: 'tel:' + String(tel.telephone).replace(/[^\d+]/g, ''),
                title: 'Source : ' + tel.source
            }, '📱 ' + formaterTelephone(tel.telephone)));
            row.appendChild(nomBloc);
        } else {
            row.appendChild(el('span', { class: 'pointage-joueur-nom' }, nomJoueur));
        }

        var toggles = el('div', { class: 'pointage-toggles' });
        if (joueurId) {
            var renameBtn = el('button', {
                class: 'toggle-btn',
                title: 'Modifier nom / prénom',
                onclick: function () { renommerJoueur(joueurId); }
            });
            renameBtn.appendChild(el('span', { class: 'toggle-icon' }, '✏️'));
            renameBtn.appendChild(el('span', { class: 'toggle-label' }, 'Renommer'));
            toggles.appendChild(renameBtn);
        } else {
            var saisirBtn = el('button', {
                class: 'toggle-btn',
                title: 'Saisir le nom de ce joueur',
                onclick: function () { saisirJoueurManquant(eq, suffix, nomJoueur); }
            });
            saisirBtn.appendChild(el('span', { class: 'toggle-icon' }, '✏️'));
            saisirBtn.appendChild(el('span', { class: 'toggle-label' }, 'Saisir nom'));
            toggles.appendChild(saisirBtn);
        }
        toggles.appendChild(renderJoueurToggle(eq, confirmeFlag, '📞', 'Confirmé'));
        toggles.appendChild(renderJoueurToggle(eq, presentFlag, '✅', 'Présent'));
        toggles.appendChild(renderJoueurToggle(eq, payeFlag, '💰', 'Payé'));
        row.appendChild(toggles);

        return row;
    }

    // Joueur sans fiche dans l'équipe (partenaire « Anonyme » sur Ten'Up, équipe loisir).
    async function saisirJoueurManquant(eq, suffix, nomActuel) {
        if (guardReadOnly()) return;
        var autre = findJoueur(suffix === 'j1' ? eq.joueur_j2_id : eq.joueur_j1_id);
        var patch = {};
        if (!autre) {
            // Équipe sans aucune fiche : seul son nom est affiché, on ne change que lui.
            var saisi = prompt('Nom du joueur :', nomActuel);
            if (saisi == null) return;
            saisi = saisi.replace(/\//g, ' ').trim();
            if (!saisi) { showToast('Nom obligatoire', 'error'); return; }
            var noms = nomsJoueurs(eq);
            noms[suffix === 'j1' ? 0 : 1] = saisi;
            patch.nom = noms.join(' / ');
        } else {
            var prenom = prompt('Prénom du joueur :', '');
            if (prenom == null) return;
            var nom = prompt('Nom du joueur :', '');
            if (nom == null) return;
            if (!prenom.trim() || !nom.trim()) { showToast('Nom et prénom obligatoires', 'error'); return; }
            var id = await upsertJoueur(nom, prenom);
            if (!id) return;
            var prise = equipes.find(function (e) { return e.joueur_j1_id === id || e.joueur_j2_id === id; });
            if (prise) { showToast('Ce joueur est déjà dans l\'équipe ' + equipeAffichage(prise), 'error'); return; }
            patch['joueur_' + suffix + '_id'] = id;
            var nomFiche = findJoueur(id).nom;
            patch.nom = suffix === 'j1' ? nomFiche + ' / ' + autre.nom : autre.nom + ' / ' + nomFiche;
            // Sans classement connu, le poids déjà posé sur l'équipe est gardé.
            if (rangFFT(id) != null) patch['points_' + suffix] = rangFFT(id);
        }
        var res = await supa.from('equipes').update(patch).eq('id', eq.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var i = equipes.findIndex(function (e) { return e.id === eq.id; });
        if (i >= 0) equipes[i] = res.data;
        showToast('Équipe mise à jour : ' + equipeAffichage(res.data), 'ok');
        render();
    }

    // Modifie le nom et/ou le prénom d'un joueur (impacte tous les tournois où il participe).
    async function renommerJoueur(joueurId) {
        if (guardReadOnly()) return;
        var j = findJoueur(joueurId);
        if (!j) { showToast('Joueur introuvable', 'error'); return; }
        var nouveauPrenom = prompt('Prénom :', j.prenom || '');
        if (nouveauPrenom == null) return;
        var nouveauNom = prompt('Nom :', j.nom || '');
        if (nouveauNom == null) return;
        nouveauPrenom = nouveauPrenom.trim();
        nouveauNom = nouveauNom.trim();
        if (!nouveauPrenom || !nouveauNom) {
            showToast('Nom et prénom obligatoires', 'error');
            return;
        }
        // Un joueur est identifié par son nom + prénom : la base refuse deux fiches
        // identiques (index uniq_joueurs_nom_prenom). On détecte le conflit ici pour
        // expliquer la situation, plutôt que de laisser remonter l'erreur SQL brute.
        var existant = joueurs.find(function (x) {
            return x.id !== joueurId
                && memeJoueur(x.prenom, x.nom, nouveauPrenom, nouveauNom);
        });
        if (existant) {
            // Combien d'équipes réfèrent chaque fiche ? Utile pour décider quoi faire.
            var equipesDe = function (id) {
                return equipes.filter(function (e) {
                    return e.joueur_j1_id === id || e.joueur_j2_id === id;
                }).length;
            };
            var nbActuel = equipesDe(joueurId);
            var nbExistant = equipesDe(existant.id);

            // La base interdit deux fiches identiques : on ne peut pas simplement
            // écrire. Trois issues possibles, c'est au juge-arbitre de choisir.
            var choix = prompt('⚠️ « ' + nouveauPrenom + ' ' + nouveauNom + ' » existe déjà.\n\n'
                + 'Deux fiches ne peuvent pas porter le même nom et prénom.\n\n'
                + '  Fiche existante  : ' + nbExistant + ' équipe(s)\n'
                + '  Fiche à renommer : ' + nbActuel + ' équipe(s)\n\n'
                + 'Que faire ?\n\n'
                + '  1 — FUSIONNER : les équipes de la fiche renommée passent sur la '
                + 'fiche existante, puis le doublon est supprimé.\n'
                + '  2 — DISTINGUER : garder deux fiches en ajoutant un suffixe au '
                + 'prénom (ex. « ' + nouveauPrenom + ' 2 »).\n'
                + '  3 — Annuler.\n\n'
                + 'Tape 1, 2 ou 3 :', '1');
            if (choix == null) return;
            choix = String(choix).trim();
            if (choix === '3') return;

            if (choix === '2') {
                // On distingue les deux fiches : le renommage peut alors aboutir.
                var suffixe = prompt('Suffixe à ajouter au prénom pour distinguer '
                    + 'cette fiche de l\'autre « ' + nouveauPrenom + ' ' + nouveauNom + ' » :',
                    '2');
                if (suffixe == null) return;
                suffixe = suffixe.trim();
                if (!suffixe) { showToast('Suffixe vide : rien n\'a été changé.', 'error'); return; }
                nouveauPrenom = nouveauPrenom + ' ' + suffixe;
                // On retombe sur l'écriture normale, plus bas, avec le prénom modifié.
                existant = null;
            } else if (choix !== '1') {
                showToast('Choix invalide', 'error');
                return;
            }
        }

        if (existant) {
            // Fusion : les équipes passent sur la fiche conservée, puis le doublon part.
            var ok = await basculerEquipes(joueurId, existant.id);
            if (!ok) return;

            var rd = await supa.from('joueurs').delete().eq('id', joueurId);
            if (rd.error) {
                showToast('Équipes rattachées, mais suppression du doublon impossible : '
                    + rd.error.message, 'error');
                console.error(rd.error);
            } else {
                joueurs = joueurs.filter(function (x) { return x.id !== joueurId; });
            }
            showToast('Fiches fusionnées sur « ' + existant.prenom + ' ' + existant.nom + ' »', 'ok');
            render();
            return;
        }

        var res = await supa.from('joueurs').update({
            prenom: nouveauPrenom,
            nom: nouveauNom
        }).eq('id', joueurId).select().single();
        if (res.error) {
            // Filet de sécurité : le doublon peut avoir été créé entre-temps par un
            // autre poste, ou différer par des accents que la comparaison locale rate.
            var duplicata = /uniq_joueurs_nom_prenom|duplicate key/.test(res.error.message || '');
            showToast(duplicata
                ? 'Un joueur « ' + nouveauPrenom + ' ' + nouveauNom + ' » existe déjà. '
                  + 'Choisis une autre orthographe, ou recharge la page pour pouvoir fusionner.'
                : 'Erreur : ' + res.error.message, 'error');
            console.error(res.error);
            return;
        }
        // Mise à jour du cache local
        var idx = joueurs.findIndex(function (x) { return x.id === joueurId; });
        if (idx >= 0) joueurs[idx] = res.data;
        showToast('Joueur renommé : ' + nouveauPrenom + ' ' + nouveauNom, 'ok');
        render();
    }

    function renderJoueurToggle(eq, flag, icon, label) {
        var on = !!eq[flag];
        var btn = el('button', {
            class: 'toggle-btn' + (on ? ' toggle-btn--on' : ''),
            onclick: function () {
                setEquipeFlag(eq.id, flag, !on).then(function () { render(); });
            }
        });
        btn.appendChild(el('span', { class: 'toggle-icon' }, icon));
        btn.appendChild(el('span', { class: 'toggle-label' }, label));
        return btn;
    }

    function renderCreate() {
        var wrap = el('div', { class: 'tournoi-create-wrap' });
        var card = el('div', { class: 'tournoi-card tournoi-card--centered' });
        card.appendChild(el('h2', { class: 'tournoi-title' }, '🏆 Créer un tournoi'));
        card.appendChild(el('p', { class: 'tournoi-subtitle', style: 'margin-bottom:1.5rem' }, 'Aucun tournoi actif. Crée-en un nouveau ci-dessous.'));

        var form = el('div', { class: 'tournoi-form' });

        form.appendChild(el('label', { class: 'control-label' }, 'Nom du tournoi'));
        var inputNom = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Ex: Tournoi Padel sans licence 18/05' });
        form.appendChild(el('div', { class: 'input-group input-group--full' }, inputNom));

        form.appendChild(el('label', { class: 'control-label', style: 'margin-top:1rem' }, 'Date'));
        var inputDate = el('input', { type: 'date', class: 'tournoi-input' });
        form.appendChild(el('div', { class: 'input-group input-group--full' }, inputDate));

        form.appendChild(el('label', { class: 'control-label', style: 'margin-top:1rem' }, 'Nombre de terrains'));
        var inputTerrains = el('input', { type: 'number', min: '1', max: '10', value: '3', class: 'tournoi-input' });
        form.appendChild(el('div', { class: 'input-group' }, inputTerrains));

        form.appendChild(el('label', { class: 'control-label', style: 'margin-top:1rem' }, 'Format de score (FFT Padel 2026)'));
        var selectFormat = el('select', { class: 'tournoi-input' });
        // Formats officiels FFT padel 2026 (A à E) + formats club custom + Americano + Libre
        var fftFormats = [
            { v: 'format_b', label: 'B — 2 sets de 6 jeux + super tie-break à 10' },
            { v: 'format_a', label: 'A — 3 sets de 6 jeux (TB à 7)' },
            { v: 'format_c', label: 'C — 2 sets de 4 jeux + super tie-break à 10' },
            { v: 'format_d', label: 'D — 1 set de 9 jeux (TB à 7)' },
            { v: 'format_e', label: 'E — Super tie-break unique à 10 points' },
            { v: '1set_7jeux', label: '1 set à 7 jeux (TB à 6-6)' },
            { v: '1set_6jeux', label: '1 set à 6 jeux (TB à 6-6, format court)' },
            { v: '1set_5jeux', label: '1 set à 5 jeux (TB à 5-5, format court)' },
            { v: '1set_4jeux', label: '1 set à 4 jeux (TB à 4-4, format ultra-court)' },
            { v: 'americano', label: 'Americano (points cumulés)' },
            { v: 'libre', label: 'Libre (saisie texte personnalisée)' }
        ];
        fftFormats.forEach(function (f) {
            selectFormat.appendChild(el('option', { value: f.v }, f.label));
        });
        form.appendChild(el('div', { class: 'input-group input-group--full' }, selectFormat));

        // Description du format choisi (défaut: B, le plus courant en FFT)
        var formatHint = el('p', { class: 'format-hint' }, getFormatHint('format_b'));
        form.appendChild(formatHint);

        // Checkbox no-ad (point décisif à 40-40)
        var noAdInput = el('input', { type: 'checkbox', id: 'tournoi-no-ad' });
        var noAdLabel = el('label', { class: 'checkbox-row', for: 'tournoi-no-ad' });
        noAdLabel.appendChild(noAdInput);
        noAdLabel.appendChild(el('span', { class: 'checkbox-text' }, 'Point décisif à 40-40 (no-ad)'));
        noAdLabel.appendChild(el('span', { class: 'checkbox-hint' }, 'À 40-40, un seul point décide du jeu — pas d\'avantage. Format plus rapide.'));
        form.appendChild(noAdLabel);

        function updateFormatUI() {
            var v = selectFormat.value;
            formatHint.textContent = getFormatHint(v);
            // No-ad ne s'applique pas à E (super TB), Americano, Libre
            var hideNoAd = (v === 'format_e' || v === 'americano' || v === 'libre');
            noAdLabel.style.display = hideNoAd ? 'none' : '';
            if (hideNoAd) noAdInput.checked = false;
        }
        selectFormat.addEventListener('change', updateFormatUI);
        updateFormatUI();

        // Mode de classement des équipes
        form.appendChild(el('label', { class: 'control-label', style: 'margin-top:1rem' }, 'Mode de classement des équipes'));
        var selectMode = el('select', { class: 'tournoi-input' });
        [
            { v: 'niveau', label: 'Niveau 1-10 (simple)' },
            { v: 'fft', label: 'Points FFT padel (par joueur)' }
        ].forEach(function (m) {
            selectMode.appendChild(el('option', { value: m.v }, m.label));
        });
        form.appendChild(el('div', { class: 'input-group input-group--full' }, selectMode));
        var modeHint = el('p', { class: 'format-hint' }, '');
        form.appendChild(modeHint);
        function updateModeUI() {
            if (selectMode.value === 'fft') {
                modeHint.textContent = 'Tu saisis les points FFT des 2 joueurs par équipe. Le total de la paire sert au classement des têtes de série et à la répartition : au padel, MOINS de points = mieux classé.';
            } else {
                modeHint.textContent = 'Tu saisis un niveau simple 1-10 par équipe (10 = expert). Aucun classement officiel requis.';
            }
        }
        selectMode.addEventListener('change', updateModeUI);
        updateModeUI();

        var btn = el('button', { class: 'btn-live btn-live--primary', style: 'margin-top:1.5rem;width:100%', onclick: createTournoi }, 'Créer le tournoi');
        form.appendChild(btn);
        card.appendChild(form);

        // Stocker refs pour createTournoi()
        els.tNom = inputNom;
        els.tDate = inputDate;
        els.tTerrains = inputTerrains;
        els.tFormat = selectFormat;
        els.tNoAd = noAdInput;
        els.tModeClassement = selectMode;

        wrap.appendChild(card);
        if (closedTournois.length > 0) {
            wrap.appendChild(renderClosedSection());
        }
        if (archivedTournois.length > 0) {
            wrap.appendChild(renderArchivedSection());
        }
        return wrap;
    }

    function renderClosedSection() {
        var card = el('div', { class: 'tournoi-card tournoi-card--archived' });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '🔒 Tournois clôturés (' + closedTournois.length + ')'));
        card.appendChild(el('p', { class: 'tournoi-hint' }, 'Visibles côté client en historique. Tu peux les rouvrir si tu veux les modifier, ou les archiver pour les masquer.'));
        var list = el('div', { class: 'archived-list' });
        closedTournois.forEach(function (t) {
            var row = el('div', { class: 'archived-item' });
            var info = el('div', { class: 'archived-info' });
            info.appendChild(el('div', { class: 'archived-nom' }, t.nom));
            var meta = [];
            if (t.date) meta.push('📅 ' + t.date);
            if (t.format_score) meta.push('🎾 ' + t.format_score);
            if (t.no_ad) meta.push('No-ad');
            if (t.mode_classement === 'fft') meta.push('🏅 FFT');
            if (meta.length > 0) info.appendChild(el('div', { class: 'archived-meta' }, meta.join(' · ')));
            row.appendChild(info);
            var actions = el('div', { class: 'archived-actions' });
            var ouvert = classementsClotures[t.id] !== undefined;
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--primary btn-live--small',
                onclick: function () { basculerClassementCloture(t.id); },
                title: 'Voir le classement final sans rouvrir le tournoi'
            }, ouvert ? '▾ Masquer le classement' : '🏅 Classement'));
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                onclick: function () { rouvrirTournoi(t.id); },
                title: 'Repasser en actif'
            }, '↺ Rouvrir'));
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--danger btn-live--small',
                onclick: function () { archiverDepuisCloture(t.id); },
                title: 'Retirer de l\'historique public'
            }, '📦 Archiver'));
            row.appendChild(actions);
            list.appendChild(row);
            if (ouvert) list.appendChild(renderClassementCloture(classementsClotures[t.id], t));
        });
        card.appendChild(list);
        return card;
    }

    // Classement d'un tournoi clôturé, en lecture seule (places finales enregistrées à la clôture).
    var classementsClotures = {}; // id → null (chargement) | { equipes } | { erreur }
    async function basculerClassementCloture(id) {
        if (classementsClotures[id] !== undefined) { delete classementsClotures[id]; render(); return; }
        classementsClotures[id] = null; render();
        var res = await supa.from('equipes').select('id, nom, place_finale').eq('tournoi_id', id);
        classementsClotures[id] = res.error ? { erreur: res.error.message } : { equipes: res.data || [] };
        render();
    }

    // Barème du classement des joueurs du club (le même que l'onglet Résultats du pilotage, pour que les
    // points d'un tournoi s'additionnent au classement général).
    var BAREME_CLUB = { P25: 25, P50: 50, P100: 100, P250: 250, P500: 500, P1000: 1000, Loisir: 10, 'Montante-descendante': 10 };
    function pointsClub(categorie, place) {
        var part = place === 1 ? 1 : place === 2 ? 0.6 : place <= 4 ? 0.4 : place <= 8 ? 0.25 : 0.1;
        return Math.round((BAREME_CLUB[categorie] || 10) * part);
    }

    function renderClassementCloture(etat, t) {
        var box = el('div', { class: 'classement-final-card' });
        if (etat === null) { box.appendChild(el('p', { class: 'tournoi-hint' }, 'Chargement du classement…')); return box; }
        if (etat.erreur) { box.appendChild(el('p', { class: 'tournoi-hint' }, '⚠️ ' + etat.erreur)); return box; }
        var placees = etat.equipes.filter(function (e) { return e.place_finale != null; })
            .sort(function (a, b) { return a.place_finale - b.place_finale || String(a.nom).localeCompare(b.nom); });
        var autres = etat.equipes.filter(function (e) { return e.place_finale == null; });
        if (!placees.length) {
            box.appendChild(el('p', { class: 'tournoi-hint' }, 'Aucune place enregistrée pour ce tournoi (' + etat.equipes.length
                + ' paires). Rouvre-le et remplis « Résultats officiels » pour avoir le classement.'));
            return box;
        }
        var fft = window.FFTBareme && t.homologue && FFTBareme.CATEGORIES.indexOf(t.categorie) >= 0;
        var medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
        var table = el('table', { class: 'classement-final-table' });
        var tete = el('tr');
        ['Place', 'Paire', 'Pts club / joueur'].concat(fft ? ['Pts FFT / joueur'] : []).forEach(function (x) { tete.appendChild(el('th', {}, x)); });
        table.appendChild(tete);
        placees.forEach(function (e) {
            var row = el('tr', { class: 'place-row' });
            row.appendChild(el('td', { class: 'place-rank' }, (medals[e.place_finale] || '') + ' ' + e.place_finale + (e.place_finale === 1 ? 'er' : 'e')));
            row.appendChild(el('td', { class: 'place-equipe' }, e.nom || '—'));
            row.appendChild(el('td', { class: 'place-rank' }, String(pointsClub(t.categorie, e.place_finale))));
            if (fft) {
                var pf = FFTBareme.points(t.categorie, e.place_finale, etat.equipes.length);
                row.appendChild(el('td', { class: 'place-rank' }, pf == null ? '—' : String(pf)));
            }
            table.appendChild(row);
        });
        box.appendChild(table);
        if (autres.length) box.appendChild(el('p', { class: 'tournoi-hint' }, 'Sans place : ' + autres.map(function (e) { return e.nom; }).join(', ')));
        box.appendChild(el('p', { class: 'tournoi-hint' }, 'Pts club : ' + (BAREME_CLUB[t.categorie] || 10)
            + ' au vainqueur, 60 % au finaliste, 40 % aux 3e-4e, 25 % aux 5e-8e, 10 % ensuite. Classement général de tous les tournois : onglet Résultats → Joueurs.'));
        var lien = el('a', { class: 'btn-live btn-live--outline btn-live--small', href: 'https://pilotage.le-rebond.fr/#/resultats', target: '_top' }, '🏆 Classement général des joueurs');
        box.appendChild(lien);
        return box;
    }

    function renderArchivedSection() {
        var card = el('div', { class: 'tournoi-card tournoi-card--archived' });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '📦 Tournois archivés (' + archivedTournois.length + ')'));
        var list = el('div', { class: 'archived-list' });
        archivedTournois.forEach(function (t) {
            var row = el('div', { class: 'archived-item' });
            var info = el('div', { class: 'archived-info' });
            info.appendChild(el('div', { class: 'archived-nom' }, t.nom));
            var meta = [];
            if (t.date) meta.push('📅 ' + t.date);
            if (t.format_score) meta.push('🎾 ' + t.format_score);
            if (t.no_ad) meta.push('No-ad');
            if (meta.length > 0) info.appendChild(el('div', { class: 'archived-meta' }, meta.join(' · ')));
            row.appendChild(info);
            var actions = el('div', { class: 'archived-actions' });
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                onclick: function () { restoreTournoi(t.id); },
                title: 'Remettre actif'
            }, '↺ Restaurer'));
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--danger btn-live--small',
                onclick: function () { deleteTournoiArchive(t.id); },
                title: 'Supprimer définitivement'
            }, '🗑 Supprimer'));
            row.appendChild(actions);
            list.appendChild(row);
        });
        card.appendChild(list);
        return card;
    }

    function getFormatHint(format) {
        switch (format) {
            case 'format_a':
                return 'Format A (FFT) — Format long. 3 sets gagnants de 6 jeux, tie-break classique à 7 points en cas d\'égalité 6-6. Réservé aux grands tournois.';
            case 'format_b':
                return 'Format B (FFT) — Le plus courant en compétition padel. 2 sets gagnants de 6 jeux. Si 1 set partout, super tie-break à 10 points (avec 2 d\'écart).';
            case 'format_c':
                return 'Format C (FFT) — 2 sets gagnants de 4 jeux. Si 1 set partout, super tie-break à 10 points (avec 2 d\'écart). Format court.';
            case 'format_d':
                return 'Format D (FFT) — 1 set unique de 9 jeux, tie-break classique à 7 points si 8-8. Format intermédiaire.';
            case 'format_e':
                return 'Format E (FFT) — Un seul super tie-break à 10 points (avec 2 d\'écart). Format ultra-rapide pour P25 ou formats club.';
            case '1set_7jeux':
                return 'Club — 1 set unique en 7 jeux gagnants, tie-break à 7 points en cas d\'égalité 6-6 (score final 7-6). Environ 26 min/match.';
            case '1set_6jeux':
                return 'Club — 1 set unique en 6 jeux gagnants, tie-break à 7 points en cas d\'égalité 6-6. Environ 20 min/match.';
            case '1set_5jeux':
                return 'Club — 1 set unique en 5 jeux gagnants, tie-break à 7 points en cas d\'égalité 5-5. Environ 17 min/match. Bon compromis pour gros plateaux.';
            case '1set_4jeux':
                return 'Club — 1 set unique en 4 jeux gagnants, tie-break à 7 points en cas d\'égalité 4-4. Environ 14 min/match. Très rapide.';
            case 'americano':
                return 'Format Americano : on compte les points marqués sur un temps ou un nombre de jeux donné. Saisie libre dans le score.';
            case 'libre':
                return 'Saisie libre : tu écris ce que tu veux dans le score (ex: « 21 » pour des points, « 6-4 6-3 » pour des sets, etc.).';
        }
        return '';
    }

    // ===== Règles de format & validation des scores =====
    // Chaque règle décrit ce qu'un score doit ressembler pour le format choisi.
    // - sets : nombre de sets gagnants requis (null = pas de notion de set classique)
    // - jeux : nombre de jeux pour gagner un set (null = pas de set)
    // - tb : score cible du tie-break dans le set (7 = TB à 6-6 jusqu'à 7, etc.)
    // - superTb : super tie-break (à 10) à la place du set décisif (true/false)
    // - superTbOnly : un seul super tie-break (Format E)
    // - libre : pas de validation
    var FORMAT_RULES = {
        format_a: { sets: 2, jeux: 6, tb: 7,  superTb: false }, // 3 sets gagnants en 6 jeux (donc 2 sets gagnants suffisent)
        format_b: { sets: 2, jeux: 6, tb: 7,  superTb: true  },
        format_c: { sets: 2, jeux: 4, tb: 5,  superTb: true  }, // TB à 4-4 jusqu'à 5
        format_d: { sets: 1, jeux: 9, tb: 7,  superTb: false }, // 1 set en 9 jeux, TB à 8-8 jusqu'à 7
        format_e: { superTbOnly: true },
        // Formats club custom (1 set unique)
        '1set_7jeux': { sets: 1, jeux: 7, tb: 7, superTb: false }, // 1 set en 7 jeux, TB à 6-6, score final 7-6
        '1set_6jeux': { sets: 1, jeux: 6, tb: 7, superTb: false }, // 1 set en 6 jeux, TB à 6-6 jusqu'à 7
        '1set_5jeux': { sets: 1, jeux: 5, tb: 7, superTb: false }, // 1 set en 5 jeux, TB à 5-5 jusqu'à 7
        '1set_4jeux': { sets: 1, jeux: 4, tb: 7, superTb: false }, // 1 set en 4 jeux, TB à 4-4 jusqu'à 7
        americano: { libre: true },
        libre:     { libre: true }
    };

    // Note: pour format_a (3 sets gagnants), on en a besoin = 2 sets gagnants ? FFT 2026 = "3 sets de 6 jeux".
    // 3 sets de 6 jeux = best of 5 ? Ou 2 sets gagnants sur 3 ? Le guide FFT décrit 2 sets gagnants pour A et B.
    // On part sur 2 sets gagnants pour A (sans super TB) = identique à B mais avec 3e set complet en cas de 1-1.

    function formatShortLabel(f) {
        switch (f) {
            case 'format_a': return 'Format A · 3 sets de 6 jeux (TB à 7)';
            case 'format_b': return 'Format B · 2 sets de 6 jeux + super TB à 10';
            case 'format_c': return 'Format C · 2 sets de 4 jeux + super TB à 10';
            case 'format_d': return 'Format D · 1 set de 9 jeux (TB à 7)';
            case 'format_e': return 'Format E · super TB à 10';
            case '1set_7jeux': return '1 set à 7 jeux (TB à 6-6)';
            case '1set_6jeux': return '1 set à 6 jeux (TB à 6-6)';
            case '1set_5jeux': return '1 set à 5 jeux (TB à 5-5)';
            case '1set_4jeux': return '1 set à 4 jeux (TB à 4-4)';
            case 'americano': return 'Americano (points cumulés)';
            case 'libre': return 'Libre';
        }
        return f || 'Libre';
    }

    function formatExample(f) {
        switch (f) {
            case 'format_a': return 'Ex : 6-4 6-3  ·  6-7(5) 6-4 6-2';
            case 'format_b': return 'Ex : 6-4 6-3  ·  6-4 4-6 10-7';
            case 'format_c': return 'Ex : 4-2 4-1  ·  4-2 2-4 10-8';
            case 'format_d': return 'Ex : 9-5  ·  9-8(7-4)';
            case 'format_e': return 'Ex : 10-7  ·  12-10';
            case '1set_7jeux': return 'Ex : 7-4  ·  7-6';
            case '1set_6jeux': return 'Ex : 6-3  ·  7-6';
            case '1set_5jeux': return 'Ex : 5-2  ·  6-5';
            case '1set_4jeux': return 'Ex : 4-1  ·  5-4';
            case 'americano': return 'Ex : 21  ·  24';
            case 'libre': return '';
        }
        return '';
    }

    // Parse un score brut en liste de "manches" (nombres). Renvoie [] si vide.
    // Sépare sur espaces, slashes, virgules ou points-virgules.
    function parseScoreSides(scoreA, scoreB) {
        var splitter = /[\s,/;]+/;
        var a = (scoreA || '').trim().split(splitter).filter(Boolean);
        var b = (scoreB || '').trim().split(splitter).filter(Boolean);
        return { a: a, b: b };
    }

    // Extrait le score numérique d'une manche, en ignorant un éventuel TB entre parenthèses : "7(5)" -> 7
    function manche(raw) {
        if (raw == null) return NaN;
        var m = String(raw).match(/^(\d+)/);
        return m ? parseInt(m[1], 10) : NaN;
    }

    // Détermine si un set [a, b] est gagné selon les règles données.
    // Renvoie 'a', 'b' ou null (set non terminé / invalide).
    function setWinner(a, b, rule) {
        if (isNaN(a) || isNaN(b)) return null;
        var target = rule.jeux;
        // Score qui déclenche le TB (target-1 pour set de 9 = TB à 8-8 ; target pour les autres)
        var tbAt;
        // Score final du set quand le TB est gagné
        var winScoreOnTb;
        if (target === 9 || target === 7) {
            // Set de 9 : TB joué à 8-8, score final 9-8 ; set de 7 : TB à 6-6, score final 7-6
            tbAt = target - 1;
            winScoreOnTb = target;
        } else {
            // Set classique (4, 5, 6) : TB joué à target-target, score final (target+1)-target
            tbAt = target;
            winScoreOnTb = target + 1;
        }
        // Set de 7 ou 9 (TB à target-1) : on ne dépasse jamais target jeux
        if (tbAt === target - 1 && (a > target || b > target)) return null;
        // Victoire classique : atteint target avec 2 d'écart
        if (a >= target && a - b >= 2) return 'a';
        if (b >= target && b - a >= 2) return 'b';
        // Victoire au TB
        if (a === winScoreOnTb && b === tbAt) return 'a';
        if (b === winScoreOnTb && a === tbAt) return 'b';
        return null;
    }

    // Valide un score complet. Renvoie { ok, error, vainqueurSide } (side = 'a' | 'b' | null)
    function validateScore(scoreA, scoreB, format) {
        var rule = FORMAT_RULES[format] || FORMAT_RULES.libre;
        if (rule.libre) return { ok: true, vainqueurSide: null };

        var sides = parseScoreSides(scoreA, scoreB);
        if (sides.a.length !== sides.b.length) {
            return { ok: false, error: 'Le nombre de manches est différent côté A (' + sides.a.length + ') et côté B (' + sides.b.length + ').' };
        }
        if (sides.a.length === 0) {
            return { ok: false, error: 'Saisis au moins une manche.' };
        }

        // === Format E : un seul super tie-break à 10 ===
        if (rule.superTbOnly) {
            if (sides.a.length !== 1) return { ok: false, error: 'Format E : une seule valeur attendue (super TB).' };
            var a = manche(sides.a[0]); var b = manche(sides.b[0]);
            if (isNaN(a) || isNaN(b)) return { ok: false, error: 'Score invalide.' };
            if (Math.max(a, b) < 10) return { ok: false, error: 'Super TB : il faut au moins 10 points pour gagner.' };
            if (Math.abs(a - b) < 2) return { ok: false, error: 'Super TB : 2 points d\'écart requis.' };
            return { ok: true, vainqueurSide: a > b ? 'a' : 'b' };
        }

        // === Formats A, B, C, D ===
        var setsGagnesA = 0, setsGagnesB = 0;
        var setsRequis = rule.sets;
        var setRule = { jeux: rule.jeux, tb: rule.tb };
        var n = sides.a.length;

        for (var i = 0; i < n; i++) {
            var aRaw = manche(sides.a[i]);
            var bRaw = manche(sides.b[i]);
            if (isNaN(aRaw) || isNaN(bRaw)) {
                return { ok: false, error: 'Manche ' + (i + 1) + ' : valeurs non numériques.' };
            }

            // Cas du super tie-break en dernière manche (format B, C)
            var isLastAndSuperTb = rule.superTb && (i === n - 1) && setsGagnesA === setsRequis - 1 && setsGagnesB === setsRequis - 1;
            if (isLastAndSuperTb) {
                if (Math.max(aRaw, bRaw) < 10) return { ok: false, error: 'Super TB final : il faut au moins 10 points.' };
                if (Math.abs(aRaw - bRaw) < 2) return { ok: false, error: 'Super TB final : 2 points d\'écart requis.' };
                if (aRaw > bRaw) setsGagnesA++; else setsGagnesB++;
                break;
            }

            var w = setWinner(aRaw, bRaw, setRule);
            if (!w) {
                return {
                    ok: false,
                    error: 'Manche ' + (i + 1) + ' (' + aRaw + '-' + bRaw + ') : score non valide pour un set de ' + rule.jeux + ' jeux (TB à ' + rule.tb + ').'
                };
            }
            if (w === 'a') setsGagnesA++; else setsGagnesB++;

            // Si quelqu'un a déjà atteint le nb de sets gagnants requis, le match est fini.
            if (setsGagnesA === setsRequis || setsGagnesB === setsRequis) {
                if (i !== n - 1) {
                    return { ok: false, error: 'Le match est gagné au set ' + (i + 1) + ', mais d\'autres sets ont été saisis.' };
                }
                break;
            }
        }

        if (setsGagnesA < setsRequis && setsGagnesB < setsRequis) {
            return {
                ok: false,
                error: 'Match incomplet : il faut ' + setsRequis + ' sets gagnants. Actuel : ' + setsGagnesA + '-' + setsGagnesB + '.'
            };
        }

        return { ok: true, vainqueurSide: setsGagnesA > setsGagnesB ? 'a' : 'b' };
    }

    // ===== Calcul du classement de poule en temps réel =====
    // Délègue à TournoiClassement (js/tournoi-classement.js), source unique partagée
    // avec la page joueurs et la page TV.
    //   - tournoi homologué : barème FFT (2/1/-1/-2) + départage officiel
    //     (confrontation directe à 2, ±sets puis ±jeux à 3+)
    //   - sinon : tri historique victoires > ±sets > ±jeux
    function computeClassement(pouleId) {
        var fmt = currentTournoi && currentTournoi.format_score;
        var rule = FORMAT_RULES[fmt] || FORMAT_RULES.libre;

        return TournoiClassement.classerPoule({
            equipes: equipes.filter(function (e) { return e.poule_id === pouleId; })
                .map(function (e) { return { id: e.id, nom: equipeAffichage(e) }; }),
            matchs: matchs.filter(function (m) {
                return m.poule_id === pouleId && m.phase === 'poule' && m.status === 'termine';
            }),
            compteSets: !rule.libre && !rule.superTbOnly,
            homologue: !!(currentTournoi && currentTournoi.homologue),
            nomPourId: function (eqId) {
                var e = equipes.find(function (x) { return x.id === eqId; });
                return e ? equipeAffichage(e) : null;
            }
        });
    }

    // Diagnostic du classement : identifie les matchs problématiques
    // (équipes hors-poule, poule_id incohérent, vainqueur absent, etc.)
    function diagnostiquerClassement() {
        var rapport = [];
        rapport.push('=== DIAGNOSTIC CLASSEMENT ===');
        rapport.push('Tournoi : ' + (currentTournoi && currentTournoi.nom));
        rapport.push('');

        var equipesParPoule = {};
        equipes.forEach(function (e) {
            (equipesParPoule[e.poule_id] = equipesParPoule[e.poule_id] || []).push(e);
        });

        poules.forEach(function (p) {
            rapport.push('--- POULE : ' + p.nom + ' (id=' + p.id + ') ---');
            var eqsPoule = equipesParPoule[p.id] || [];
            rapport.push('Équipes : ' + eqsPoule.length);
            eqsPoule.forEach(function (e) {
                rapport.push('  • ' + equipeAffichage(e) + ' (id=' + e.id + ')');
            });

            var matchsPoule = matchs.filter(function (m) {
                return m.poule_id === p.id && m.phase === 'poule';
            });
            rapport.push('Matchs poule : ' + matchsPoule.length);
            var matchsCompteurMJ = {};
            eqsPoule.forEach(function (e) { matchsCompteurMJ[e.id] = 0; });

            matchsPoule.forEach(function (m) {
                var problemes = [];
                if (m.status !== 'termine') problemes.push('STATUT=' + m.status);
                var eqA = equipes.find(function (e) { return e.id === m.equipe_a_id; });
                var eqB = equipes.find(function (e) { return e.id === m.equipe_b_id; });
                if (!eqA) problemes.push('EQUIPE_A INCONNUE (id=' + m.equipe_a_id + ')');
                else if (eqA.poule_id !== p.id) problemes.push('EQUIPE_A pas dans cette poule (elle est dans poule_id=' + eqA.poule_id + ')');
                if (!eqB) problemes.push('EQUIPE_B INCONNUE (id=' + m.equipe_b_id + ')');
                else if (eqB.poule_id !== p.id) problemes.push('EQUIPE_B pas dans cette poule (elle est dans poule_id=' + eqB.poule_id + ')');
                if (m.status === 'termine' && !m.vainqueur_id) problemes.push('TERMINÉ mais vainqueur_id absent');
                if (m.status === 'termine' && eqA && eqB && eqA.poule_id === p.id && eqB.poule_id === p.id) {
                    matchsCompteurMJ[m.equipe_a_id]++;
                    matchsCompteurMJ[m.equipe_b_id]++;
                }
                var ligne = '  Match #' + (m.ordre + 1) + ' [' + m.status + '] '
                    + (eqA ? equipeAffichage(eqA) : '?') + ' vs '
                    + (eqB ? equipeAffichage(eqB) : '?')
                    + ' score=' + (m.score_a || '∅') + '/' + (m.score_b || '∅');
                if (problemes.length > 0) ligne += '  ⚠️ ' + problemes.join(' | ');
                rapport.push(ligne);
            });

            rapport.push('MJ comptés par équipe (matchs terminés cohérents) :');
            eqsPoule.forEach(function (e) {
                rapport.push('  • ' + equipeAffichage(e) + ' : ' + matchsCompteurMJ[e.id]);
            });
            rapport.push('');
        });

        // Matchs "poule" sans poule_id ou avec poule_id orphelin
        var orphelins = matchs.filter(function (m) {
            if (m.phase !== 'poule') return false;
            return !poules.find(function (p) { return p.id === m.poule_id; });
        });
        if (orphelins.length > 0) {
            rapport.push('⚠️ MATCHS POULE ORPHELINS (poule_id introuvable) : ' + orphelins.length);
            orphelins.forEach(function (m) {
                rapport.push('  Match poule_id=' + m.poule_id + ' status=' + m.status + ' equipe_a_id=' + m.equipe_a_id + ' equipe_b_id=' + m.equipe_b_id);
            });
        }

        var txt = rapport.join('\n');
        console.log(txt);
        // Affiche aussi dans une fenêtre pour faciliter la copie
        try {
            var w = window.open('', '_blank');
            if (w) {
                w.document.write('<pre style="font-family:monospace;font-size:13px;padding:1rem;background:#222;color:#eee;white-space:pre-wrap">' + txt.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</pre>');
                w.document.title = 'Diagnostic classement';
            } else {
                showToast('Diagnostic dans la console (popup bloquée)', 'ok');
            }
        } catch (e) {
            showToast('Diagnostic dans la console', 'ok');
        }
    }
    window.diagnostiquerClassement = diagnostiquerClassement; // accessible depuis la console

    // Durée moyenne d'un match en minutes selon le format de score
    // ===== Temps de repos réglementaire =====
    // Guide de la compétition padel FFT, chapitre I (MAJ février 2026),
    // « TEMPS DE REPOS MINIMUM » — texte officiel :
    //   « 1h30 après un match au format A1 ou A2
    //     1h après un match au format B1 ou B2
    //     30 min après un match au format C1 ou C2 et D1 ou D2
    //     15 min après 3 matchs consécutifs au format E
    //     15 min après un match au format F
    //     Si le Juge-Arbitre en est d'accord, le temps de repos règlementaire peut
    //     ne pas être pris. Dans ce cas, il faudra l'accord écrit des 4 joueurs.
    //     Aucune rencontre ne pourra débuter après minuit.
    //     Le temps de repos entre 2 matchs, disputés sur 2 journées différentes
    //     devra être a minima de 12H »
    //
    // Renvoie le repos dû, en minutes, après un match au format donné.
    // null = le règlement ne fixe rien pour ce format (formats club hors barème FFT).
    function reposReglementaireMin(format) {
        switch (format) {
            case 'format_a': return 90;
            case 'format_b': return 60;
            case 'format_c': return 30;
            case 'format_d': return 30;
            case 'format_e': return 15;  // après 3 matchs consécutifs au format E
            case 'format_f': return 15;
            default: return null;        // formats club : au JA de fixer la valeur
        }
    }

    // Repos applicable à ce tournoi : la valeur saisie par le JA prime, sinon la
    // valeur réglementaire déduite du format de score.
    function reposApplicableMin() {
        if (!currentTournoi) return null;
        // Une valeur saisie par le JA prime toujours, homologué ou non.
        if (currentTournoi.repos_min_minutes != null) return currentTournoi.repos_min_minutes;
        // Le repos réglementaire est une obligation de tournoi homologué. En loisir,
        // on n'impose rien par défaut : au JA de saisir une valeur s'il en veut une.
        if (!currentTournoi.homologue) return null;
        return reposReglementaireMin(currentTournoi.format_score);
    }

    // Dernier match terminé d'une équipe, pour calculer son repos.
    function dernierMatchTermine(equipeId) {
        var joues = matchs.filter(function (m) {
            return m.status === 'termine' && m.finished_at
                && (m.equipe_a_id === equipeId || m.equipe_b_id === equipeId);
        });
        if (joues.length === 0) return null;
        return joues.sort(function (a, b) {
            return new Date(b.finished_at) - new Date(a.finished_at);
        })[0];
    }

    // Repos écoulé (en minutes) depuis le dernier match d'une équipe. null si elle
    // n'a pas encore joué.
    function reposEcouleMin(equipeId) {
        var dernier = dernierMatchTermine(equipeId);
        if (!dernier) return null;
        return Math.floor((Date.now() - new Date(dernier.finished_at).getTime()) / 60000);
    }

    // Contrôle du repos avant de lancer un match.
    // Renvoie { ok, equipes: [{nom, ecoule, du}] } — equipes = celles qui n'ont pas
    // encore le repos réglementaire.
    function controlerRepos(match) {
        var du = reposApplicableMin();
        if (du == null || du === 0) return { ok: true, equipes: [], du: du };

        var enDefaut = [];
        [match.equipe_a_id, match.equipe_b_id].forEach(function (eqId) {
            if (!eqId) return;
            var ecoule = reposEcouleMin(eqId);
            if (ecoule == null) return;           // première partie : pas de repos dû
            if (ecoule < du) {
                var e = equipes.find(function (x) { return x.id === eqId; });
                enDefaut.push({ nom: e ? equipeAffichage(e) : '?', ecoule: ecoule, du: du });
            }
        });
        return { ok: enDefaut.length === 0, equipes: enDefaut, du: du };
    }

    // Nombre de matchs déjà joués aujourd'hui par une équipe.
    // Le règlement plafonne les enchaînements selon le format (cf. « NOMBRE DE
    // MATCHS PAR JOUR » du chapitre I).
    function matchsJoursMemeJour(equipeId) {
        var aujourdhui = new Date().toDateString();
        return matchs.filter(function (m) {
            if (m.status !== 'termine' || !m.finished_at) return false;
            if (m.equipe_a_id !== equipeId && m.equipe_b_id !== equipeId) return false;
            return new Date(m.finished_at).toDateString() === aujourdhui;
        }).length;
    }

    function dureeMatchMin(format, noAd) {
        var base;
        switch (format) {
            case 'format_a': base = 50; break;
            case 'format_b': base = 40; break;
            case 'format_c': base = 25; break;
            case 'format_d': base = 30; break;
            case 'format_e': base = 15; break;
            case '1set_7jeux': base = 26; break;
            case '1set_6jeux': base = 22; break;
            case '1set_5jeux': base = 18; break;
            case '1set_4jeux': base = 15; break;
            case 'americano': base = 30; break;
            default: base = 30; break;
        }
        if (noAd) base = Math.round(base * 0.9); // -10% en no-ad
        return base;
    }

    // Estime la durée totale restante en minutes (matchs non terminés × durée / nb terrains utilisables)
    function dureeTotaleEstimee() {
        var dureeM = dureeMatchMin(currentTournoi.format_score, currentTournoi.no_ad);
        var aJouer = matchs.filter(function (m) { return m.status !== 'termine'; });
        if (aJouer.length === 0) return 0;
        // Si une seule poule : on est limité à 2 terrains en parallèle au max
        var seulePoule = poules.length === 1;
        var nbTerrains = currentTournoi.nb_terrains || 1;
        var paralleles = seulePoule ? Math.min(2, nbTerrains) : nbTerrains;
        // Cas dégradé : 0 paralleles → on prend 1
        if (paralleles < 1) paralleles = 1;
        // Une "vague" = paralleles matchs en parallèle. Mais on a aussi des dépendances (matchs finale
        // dépendant des matchs poule). Approche grossière : on suppose qu'on peut paralléliser au max.
        var vagues = Math.ceil(aJouer.length / paralleles);
        return vagues * dureeM;
    }

    function formatDureeMin(min) {
        if (min < 60) return min + ' min';
        var h = Math.floor(min / 60);
        var r = min % 60;
        return r === 0 ? h + 'h' : h + 'h' + (r < 10 ? '0' + r : r);
    }

    // Heure théorique d'un match programmé sur un créneau. Vide tant que le
    // tournoi n'a pas d'heure de début : mieux vaut ne rien afficher qu'une
    // heure inventée, sur laquelle un joueur réglerait sa venue.
    function heureTheorique(m) {
        if (!m || m.creneau == null || !currentTournoi) return null;
        if (!currentTournoi.heure_debut || !window.TournoiTableau16) return null;
        return window.TournoiTableau16.heureCreneau(
            m.creneau,
            currentTournoi.heure_debut,
            currentTournoi.duree_match_minutes || 45
        );
    }

    // +33612345678 / 0612345678 → 06 12 34 56 78 ; autre format laissé tel quel.
    function formaterTelephone(t) {
        var d = String(t || '').replace(/\D/g, '');
        if (d.length === 11 && d.indexOf('33') === 0) d = '0' + d.slice(2);
        return d.length === 10 ? d.replace(/(\d{2})(?=\d)/g, '$1 ') : String(t || '');
    }

    function minutesVersHHMM(total) {
        var t = ((total % 1440) + 1440) % 1440;
        var hh = Math.floor(t / 60), mm = t % 60;
        return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
    }
    function hhmmVersMinutes(h) {
        var r = /^(\d{1,2}):(\d{2})/.exec(String(h || ''));
        return r ? (+r[1]) * 60 + (+r[2]) : null;
    }

    // Heure estimée d'un match. Tableau programmé : l'heure de son créneau.
    // Poules : les matchs d'un même terrain s'enchaînent dans l'ordre, le
    // n-ième commence donc vers début + n × durée. Une estimation, qui suppose
    // que les terrains tournent sans trou — suffisant pour convoquer.
    function heureEstimee(m) {
        if (!m || !currentTournoi || !currentTournoi.heure_debut) return null;
        if (m.creneau != null) return heureTheorique(m);
        if (m.phase !== 'poule' || !m.terrain) return null;
        var debut = hhmmVersMinutes(currentTournoi.heure_debut);
        if (debut == null) return null;
        var rang = matchs.filter(function (x) {
            return x.phase === 'poule' && x.terrain === m.terrain && x.ordre < m.ordre;
        }).length;
        return minutesVersHHMM(debut + rang * (currentTournoi.duree_match_minutes || 45));
    }

    // Premier match (au planning) d'une équipe, avec son heure estimée.
    function premierMatchEquipe(eq) {
        var siens = matchs.filter(function (m) {
            return (m.equipe_a_id === eq.id || m.equipe_b_id === eq.id);
        }).map(function (m) { return { m: m, h: heureEstimee(m) }; })
          .filter(function (x) { return x.h; })
          .sort(function (a, b) { return hhmmVersMinutes(a.h) - hhmmVersMinutes(b.h); });
        return siens[0] || null;
    }

    // Heure de convocation envoyée à la paire (planning des inscriptions).
    function convocationEquipe(eq) {
        var a = eq.joueur_j1_id, b = eq.joueur_j2_id;
        if (!a && !b) return null;
        var c = convocations.find(function (x) {
            return (x.joueur1_id === a && x.joueur2_id === b) || (x.joueur1_id === b && x.joueur2_id === a);
        });
        if (!c) return null;
        var d = new Date(c.convocation_heure);
        return minutesVersHHMM(d.getHours() * 60 + d.getMinutes());
    }

    // Joueurs pas encore pointés présents, pour une ou plusieurs équipes.
    function absentsEquipe(eq) {
        if (!eq) return [];
        // 📞 = pas encore arrivé mais a confirmé qu'il venait : on peut l'attendre.
        var noms = nomsJoueurs(eq), out = [];
        if (!eq.present_j1) out.push(noms[0] + (eq.confirme_j1 ? ' 📞' : ''));
        if (!eq.present_j2) out.push(noms[1] + (eq.confirme_j2 ? ' 📞' : ''));
        return out;
    }

    async function updateHoraires(heureDebut, dureeMin) {
        if (guardReadOnly()) return;
        var patch = { updated_at: new Date().toISOString() };
        patch.heure_debut = heureDebut || null;
        var d = parseInt(dureeMin, 10);
        if (!isNaN(d) && d >= 10 && d <= 180) patch.duree_match_minutes = d;
        var res = await supa.from('tournois').update(patch).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast(heureDebut ? 'Horaires : début ' + heureDebut : 'Heures théoriques masquées', 'ok');
    }

    async function updateNbTerrains(nouv) {
        if (guardReadOnly()) return;
        var n = parseInt(nouv, 10);
        if (isNaN(n) || n < 1 || n > 10) { showToast('Nb terrains entre 1 et 10', 'error'); return; }
        var res = await supa.from('tournois').update({ nb_terrains: n, updated_at: new Date().toISOString() }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast('Nb terrains : ' + n, 'ok');
    }

    async function updateTvMode(mode) {
        if (guardReadOnly()) return;
        if (['auto', 'poule', 'finale'].indexOf(mode) < 0) return;
        var res = await supa.from('tournois').update({ tv_mode: mode, updated_at: new Date().toISOString() }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        var labels = { auto: 'Auto', poule: 'Forcer poule', finale: 'Forcer finale' };
        showToast('Affichage TV : ' + labels[mode], 'ok');
    }

    async function updateFormatScore(fmt) {
        if (guardReadOnly()) return;
        if (!fmt) return;
        if (!confirm('Changer le format de score ?\n\nLes matchs en cours et à venir utiliseront le nouveau format. Les scores déjà saisis sur les matchs terminés restent intacts mais ne seront plus modifiables avec le nouveau format.')) return;
        var res = await supa.from('tournois').update({ format_score: fmt, updated_at: new Date().toISOString() }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast('Format : ' + formatShortLabel(fmt), 'ok');
    }

    async function updateNoAd(checked) {
        if (guardReadOnly()) return;
        var res = await supa.from('tournois').update({ no_ad: !!checked, updated_at: new Date().toISOString() }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast('No-ad : ' + (checked ? 'activé' : 'désactivé'), 'ok');
    }

    // Tournoi homologué FFT : active le barème officiel en poule
    // (2 pts victoire / 1 pt défaite / -1 disqualification / -2 WO) et le départage
    // officiel (confrontation directe à 2, ±sets puis ±jeux à 3 ou plus).
    async function updateHomologue(checked) {
        if (guardReadOnly()) return;
        var res = await supa.from('tournois').update({ homologue: !!checked, updated_at: new Date().toISOString() }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast('Tournoi homologué : ' + (checked ? 'activé (barème FFT)' : 'désactivé'), 'ok');
    }

    // Repos minimum réglé par le JA. Vide = valeur réglementaire du format.
    async function updateReposMin(valeur) {
        if (guardReadOnly()) return;
        var v = valeur === '' ? null : parseInt(valeur, 10);
        if (v != null && (isNaN(v) || v < 0 || v > 240)) {
            showToast('Repos : valeur entre 0 et 240 minutes.', 'error');
            return;
        }
        var res = await supa.from('tournois').update({
            repos_min_minutes: v, updated_at: new Date().toISOString()
        }).eq('id', currentTournoi.id).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
        currentTournoi = res.data;
        render();
        showToast(v == null
            ? 'Repos : valeur réglementaire du format (' + (reposReglementaireMin(currentTournoi.format_score) || '—') + ' min)'
            : 'Repos minimum : ' + v + ' min', 'ok');
    }

    function renderHeader() {
        var card = el('div', { class: 'tournoi-card tournoi-header' });
        var info = el('div');
        info.appendChild(el('h2', { class: 'tournoi-title' }, currentTournoi.nom));
        var meta = el('p', { class: 'tournoi-subtitle' });
        var fmtLabel = currentTournoi.format_score ? formatShortLabel(currentTournoi.format_score) : null;
        var parts = [];
        if (currentTournoi.date) parts.push('📅 ' + currentTournoi.date);
        parts.push('Phase : <strong>' + currentTournoi.phase + '</strong>');
        if (fmtLabel) parts.push('🎾 <strong>' + fmtLabel + '</strong>');
        if (currentTournoi.no_ad) parts.push('<strong>No-ad</strong>');
        if (currentTournoi.homologue) parts.push('🏅 <strong>Homologué FFT</strong>');
        if (currentTournoi.mode_classement === 'fft') parts.push('🏅 <strong>FFT</strong>');
        if (currentTournoi.status === 'cloture') parts.push('<strong class="readonly-badge">🔒 Clôturé</strong>');
        // Estimation de durée restante (matchs non terminés)
        var dureeMin = dureeTotaleEstimee();
        if (dureeMin > 0) {
            parts.push('⏱️ <strong>~' + formatDureeMin(dureeMin) + '</strong> restantes');
        }
        meta.innerHTML = parts.join(' · ');
        info.appendChild(meta);

        // Widget terrain éditable (sur sa propre ligne pour rester lisible)
        var terrainLine = el('div', { class: 'tournoi-terrain-edit' });
        terrainLine.appendChild(el('span', null, '🏟️ '));
        var inpT = el('input', {
            type: 'number', min: '1', max: '10',
            value: currentTournoi.nb_terrains,
            class: 'tournoi-input tournoi-input--mini',
            style: 'width:4rem',
            onchange: function (e) { updateNbTerrains(e.target.value); }
        });
        terrainLine.appendChild(inpT);
        terrainLine.appendChild(el('span', { class: 'tournoi-terrain-edit-label' }, 'terrain' + (currentTournoi.nb_terrains > 1 ? 's' : '') + ' disponibles'));

        // Widget mode TV
        terrainLine.appendChild(el('span', { style: 'margin-left:1.5rem' }, '📺 '));
        var tvSel = el('select', {
            class: 'tournoi-input tournoi-input--mini',
            style: 'width:auto',
            title: 'Choisir ce qui s\'affiche sur la TV (live/tournoi/tv/)',
            onchange: function (e) { updateTvMode(e.target.value); }
        });
        [
            { v: 'auto', label: 'Auto (poule → finale)' },
            { v: 'poule', label: 'Forcer poule' },
            { v: 'finale', label: 'Forcer finale' }
        ].forEach(function (o) {
            var opt = el('option', { value: o.v }, o.label);
            if ((currentTournoi.tv_mode || 'auto') === o.v) opt.selected = true;
            tvSel.appendChild(opt);
        });
        terrainLine.appendChild(tvSel);

        // Widget format de score (modifiable en cours de tournoi)
        terrainLine.appendChild(el('span', { style: 'margin-left:1.5rem' }, '🎾 '));
        var fmtSel = el('select', {
            class: 'tournoi-input tournoi-input--mini',
            style: 'width:auto',
            title: 'Changer le format de score (s\'applique aux matchs non terminés)',
            onchange: function (e) { updateFormatScore(e.target.value); }
        });
        [
            { v: 'format_b', label: 'B · 2 sets + STB' },
            { v: 'format_a', label: 'A · 3 sets' },
            { v: 'format_c', label: 'C · 2 sets 4j + STB' },
            { v: 'format_d', label: 'D · 1 set 9j' },
            { v: 'format_e', label: 'E · STB unique' },
            { v: '1set_7jeux', label: '1 set 7j' },
            { v: '1set_6jeux', label: '1 set 6j' },
            { v: '1set_5jeux', label: '1 set 5j' },
            { v: '1set_4jeux', label: '1 set 4j' },
            { v: 'americano', label: 'Americano' },
            { v: 'libre', label: 'Libre' }
        ].forEach(function (o) {
            var opt = el('option', { value: o.v }, o.label);
            if (currentTournoi.format_score === o.v) opt.selected = true;
            fmtSel.appendChild(opt);
        });
        terrainLine.appendChild(fmtSel);

        // Toggle No-ad
        var noAdWrap = el('label', { class: 'tournoi-toggle-inline', style: 'margin-left:1rem' });
        var noAdInp = el('input', {
            type: 'checkbox',
            onchange: function (e) { updateNoAd(e.target.checked); }
        });
        if (currentTournoi.no_ad) noAdInp.checked = true;
        noAdWrap.appendChild(noAdInp);
        noAdWrap.appendChild(el('span', null, ' No-ad'));
        terrainLine.appendChild(noAdWrap);

        // Toggle Homologué FFT (barème de points en poule + départage officiel)
        var homoWrap = el('label', {
            class: 'tournoi-toggle-inline',
            style: 'margin-left:1rem',
            title: 'Barème FFT en poule : 2 pts victoire, 1 pt défaite, -1 disqualification, -2 WO. Départage officiel.'
        });
        var homoInp = el('input', {
            type: 'checkbox',
            onchange: function (e) { updateHomologue(e.target.checked); }
        });
        if (currentTournoi.homologue) homoInp.checked = true;
        homoWrap.appendChild(homoInp);
        homoWrap.appendChild(el('span', null, ' Homologué FFT'));
        terrainLine.appendChild(homoWrap);

        // Repos minimum entre 2 matchs d'une même paire.
        var reglementaire = reposReglementaireMin(currentTournoi.format_score);
        var reposWrap = el('label', {
            class: 'tournoi-toggle-inline',
            style: 'margin-left:1rem',
            title: 'Repos minimum entre 2 parties d\'une même paire.\n'
                 + 'Vide = valeur réglementaire du format de score.\n'
                 + 'Règlement FFT : 1h30 (format A), 1h (B), 30 min (C et D), 15 min (E et F).'
        });
        reposWrap.appendChild(el('span', null, 'Repos '));
        var reposInp = el('input', {
            type: 'number', min: '0', max: '240',
            class: 'tournoi-input tournoi-input--mini',
            style: 'width:4.5rem',
            value: currentTournoi.repos_min_minutes != null ? currentTournoi.repos_min_minutes : '',
            placeholder: reglementaire != null ? String(reglementaire) : '—',
            onchange: function (e) { updateReposMin(e.target.value); }
        });
        reposWrap.appendChild(reposInp);
        reposWrap.appendChild(el('span', null, ' min'));
        terrainLine.appendChild(reposWrap);

        info.appendChild(terrainLine);

        card.appendChild(info);

        var actions = el('div', { class: 'tournoi-actions' });
        actions.appendChild(el('button', { class: 'btn-live btn-live--outline btn-live--small', onclick: function () { window.open('live/tournoi/', '_blank'); } }, '👀 Vue client'));
        actions.appendChild(el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: function () {
                if (window.TournoiQR) {
                    // Page publique du site, même quand l'admin est servi depuis le pilotage (document.baseURI = le-rebond.fr).
                    var url = new URL('live/tournoi/', document.baseURI).href;
                    window.TournoiQR.open(url, 'Tournoi : ' + (currentTournoi.nom || ''));
                }
            },
            title: 'QR code à scanner par les joueurs / spectateurs'
        }, '📱 QR code'));
        actions.appendChild(el('button', { class: 'btn-live btn-live--primary btn-live--small', onclick: cloturerTournoi, title: 'Verrouiller le tournoi (visible côté client en historique)' }, '🔒 Clôturer'));
        actions.appendChild(el('button', { class: 'btn-live btn-live--danger btn-live--small', onclick: archiveTournoi }, 'Archiver'));
        card.appendChild(actions);

        return card;
    }

    function makeDraggableEquipe(item, eq) {
        item.setAttribute('draggable', 'true');
        item.dataset.equipeId = eq.id;
        item.addEventListener('dragstart', function (e) {
            e.dataTransfer.setData('text/plain', String(eq.id));
            e.dataTransfer.effectAllowed = 'move';
            item.classList.add('dragging');
        });
        item.addEventListener('dragend', function () {
            item.classList.remove('dragging');
        });
    }

    function makeDropZonePoule(zone, pouleId) {
        zone.addEventListener('dragover', function (e) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            zone.classList.add('drop-target');
        });
        zone.addEventListener('dragleave', function (e) {
            if (e.target === zone) zone.classList.remove('drop-target');
        });
        zone.addEventListener('drop', function (e) {
            e.preventDefault();
            zone.classList.remove('drop-target');
            var equipeId = e.dataTransfer.getData('text/plain');
            if (!equipeId) return;
            // Préserver le type original (string si UUID, number si int)
            var eq = equipes.find(function (x) { return String(x.id) === equipeId; });
            if (!eq) return;
            if (eq.poule_id === pouleId) return; // no-op
            assignEquipePoule(eq.id, pouleId);
        });
    }

    function makeNiveauInput(eq) {
        // En mode FFT, on rend un widget à 2 inputs (J1+J2) + un badge de poids
        if (currentTournoi && currentTournoi.mode_classement === 'fft') {
            return makeFFTInputs(eq);
        }
        var input = el('input', {
            type: 'number', min: '1', max: '10',
            class: 'tournoi-input tournoi-input--mini niveau-input',
            value: eq.niveau != null ? eq.niveau : '',
            placeholder: '–',
            title: 'Niveau padel 1 → 10 (10 = expert)',
            onchange: function (e) { setEquipeNiveau(eq.id, e.target.value); }
        });
        // Empêche le drag depuis l'input (sinon on glisse l'équipe en éditant le niveau)
        input.addEventListener('mousedown', function (e) { e.stopPropagation(); });
        input.setAttribute('draggable', 'false');
        return input;
    }

    // Saisie des points FFT d'une paire. Chaque champ est étiqueté avec le nom du
    // joueur concerné : sans ça, on saisit deux nombres sans savoir à qui ils vont.
    function makeFFTInputs(eq) {
        var wrap = el('div', { class: 'fft-points-wrap' });

        function champJoueur(slot) {
            var col = 'points_' + slot;                       // points_j1 | points_j2
            var joueur = findJoueur(slot === 'j1' ? eq.joueur_j1_id : eq.joueur_j2_id);
            var nom = joueur
                ? [joueur.prenom, joueur.nom].filter(Boolean).join(' ')
                : (slot === 'j1' ? 'Joueur 1' : 'Joueur 2');

            var champ = el('div', { class: 'fft-joueur-champ' });
            champ.appendChild(el('span', {
                class: 'fft-joueur-nom' + (joueur ? '' : ' fft-joueur-nom--vide'),
                title: nom
            }, nom));

            var input = el('input', {
                type: 'number', min: '0',
                class: 'tournoi-input tournoi-input--mini fft-points-input',
                value: eq[col] != null ? eq[col] : '',
                placeholder: 'clt',
                title: 'Classement FFT (rang) de ' + nom,
                onchange: function (e) {
                    setEquipePoints(eq.id, col, e.target.value).then(function () { updateBadge(); });
                }
            });
            input.addEventListener('mousedown', function (e) { e.stopPropagation(); });
            input.setAttribute('draggable', 'false');
            champ.appendChild(input);
            return champ;
        }

        wrap.appendChild(champJoueur('j1'));
        wrap.appendChild(champJoueur('j2'));

        // Total de la paire : c'est lui qui sert au classement des têtes de série.
        var totalBloc = el('div', { class: 'fft-joueur-champ fft-total-champ' });
        totalBloc.appendChild(el('span', { class: 'fft-joueur-nom fft-total-label' }, 'Total paire'));
        var badge = el('span', { class: 'fft-poids-badge', title: 'Somme des points des 2 joueurs — sert au classement des têtes de série. Au padel, moins de points = mieux classé.' }, '');
        function updateBadge() {
            var eqMaj = equipes.find(function (e2) { return e2.id === eq.id; }) || eq;
            var p = equipePoids(eqMaj);
            badge.textContent = p == null ? '–' : String(p);
        }
        updateBadge();
        totalBloc.appendChild(badge);
        wrap.appendChild(totalBloc);
        return wrap;
    }

    function renderEquipesSection() {
        var card = el('div', { class: 'tournoi-card tournoi-card--equipes' });
        var unassigned = equipes.filter(function (e) { return !e.poule_id; });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '👥 Équipes (' + equipes.length + ')'));
        card.appendChild(el('p', { class: 'tournoi-hint' }, '💡 Saisis un niveau (1-10) pour chaque équipe puis clique « Répartir » pour créer les poules automatiquement. Tu peux aussi glisser-déposer.'));

        // Form ajout équipe (2 joueurs : nom + prénom chacun)
        // On utilise un datalist partagé pour autocomplete sur les joueurs existants
        var datalistNoms = el('datalist', { id: 'joueurs-noms' });
        var datalistPrenoms = el('datalist', { id: 'joueurs-prenoms' });
        var nomsSet = {}, prenomsSet = {};
        joueurs.forEach(function (j) {
            if (j.nom && !nomsSet[j.nom]) { nomsSet[j.nom] = true; datalistNoms.appendChild(el('option', { value: j.nom })); }
            if (j.prenom && !prenomsSet[j.prenom]) { prenomsSet[j.prenom] = true; datalistPrenoms.appendChild(el('option', { value: j.prenom })); }
        });
        card.appendChild(datalistNoms);
        card.appendChild(datalistPrenoms);

        var addForm = el('div', { class: 'add-equipe-form' });
        var rowJ1 = el('div', { class: 'add-equipe-row' });
        var inpNom1 = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Nom J1', list: 'joueurs-noms' });
        var inpPrenom1 = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Prénom J1', list: 'joueurs-prenoms' });
        rowJ1.appendChild(el('span', { class: 'add-equipe-label' }, 'J1'));
        rowJ1.appendChild(inpNom1);
        rowJ1.appendChild(inpPrenom1);
        addForm.appendChild(rowJ1);

        var rowJ2 = el('div', { class: 'add-equipe-row' });
        var inpNom2 = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Nom J2', list: 'joueurs-noms' });
        var inpPrenom2 = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Prénom J2', list: 'joueurs-prenoms' });
        rowJ2.appendChild(el('span', { class: 'add-equipe-label' }, 'J2'));
        rowJ2.appendChild(inpNom2);
        rowJ2.appendChild(inpPrenom2);
        addForm.appendChild(rowJ2);

        brancherSuggestionsFFT('j1', inpNom1, inpPrenom1, rowJ1);
        brancherSuggestionsFFT('j2', inpNom2, inpPrenom2, rowJ2);

        // Submit on Enter dans le dernier champ
        inpPrenom2.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) addEquipe(); });

        var btnAdd = el('button', { class: 'btn-live btn-live--primary btn-live--small', onclick: addEquipe, style: 'width:100%;margin-top:0.5rem' }, '+ Ajouter l\'équipe');
        addForm.appendChild(btnAdd);
        card.appendChild(addForm);
        els.eqNomJ1 = inpNom1;
        els.eqPrenomJ1 = inpPrenom1;
        els.eqNomJ2 = inpNom2;
        els.eqPrenomJ2 = inpPrenom2;

        if (currentTournoi.mode_classement === 'fft') {
            var aCompleter = equipes.filter(patchClassementManquant).length;
            if (aCompleter > 0) {
                card.appendChild(el('button', {
                    class: 'btn-live btn-live--outline btn-live--small',
                    style: 'margin-top:0.75rem;width:100%',
                    onclick: reprendreClassementsFFT,
                    title: 'Remplit les classements FFT vides à partir de la fiche des joueurs (ne touche pas aux valeurs déjà saisies)'
                }, '📥 Reprendre les classements FFT (' + aCompleter + ' équipe' + (aCompleter > 1 ? 's' : '') + ')'));
            }
        }

        // Bouton répartir par niveau (visible dès qu'il y a au moins une poule)
        // Composeur : part de l'effectif inscrit, crée les poules et répartit.
        // Placé avant « Répartir » car c'est le point d'entrée naturel : on n'a pas
        // à deviner combien de poules créer.
        if (equipes.length >= 4) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--primary btn-live--small',
                style: 'margin-top:0.75rem;width:100%',
                onclick: composerPoules,
                title: 'Propose les formats possibles pour ' + equipes.length
                     + ' équipes, crée les poules et répartit en serpentin'
            }, '🧩 Composer les poules (' + equipes.length + ' équipes)'));
        }

        if (poules.length > 0 && equipes.length > 0) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                style: 'margin-top:0.5rem;width:100%',
                onclick: repartirParNiveau,
                title: 'Répartir les équipes dans les poules DÉJÀ créées, sans en changer le nombre'
            }, '🎯 Répartir dans les poules existantes'));
        }

        // Sous-titre + zone de dépôt pour "désassigner"
        var sub = el('div', { class: 'equipes-sub-head' });
        sub.appendChild(el('span', null, 'Non assignées (' + unassigned.length + ')'));
        card.appendChild(sub);

        var unassignedZone = el('div', { class: 'equipes-list equipes-list--dropzone' });
        makeDropZonePoule(unassignedZone, null);

        if (unassigned.length === 0) {
            unassignedZone.appendChild(el('p', { class: 'poule-empty' }, equipes.length === 0
                ? 'Aucune équipe. Ajoute-en ci-dessus.'
                : 'Toutes les équipes sont assignées. Dépose ici pour retirer d\'une poule.'));
        } else {
            // Les têtes de série en haut de liste.
            var sortedUnassigned = trierParForce(unassigned);
            sortedUnassigned.forEach(function (eq) {
                var item = el('div', { class: 'equipe-item equipe-item--draggable' });
                item.appendChild(el('span', { class: 'drag-handle', title: 'Glisser' }, '⋮⋮'));
                item.appendChild(el('span', { class: 'equipe-nom' }, equipeAffichage2L(eq)));
                item.appendChild(makeNiveauInput(eq));
                item.appendChild(el('button', { class: 'icon-btn icon-btn--danger', onclick: function () { deleteEquipe(eq.id); }, title: 'Supprimer' }, '🗑'));
                makeDraggableEquipe(item, eq);
                unassignedZone.appendChild(item);
            });
        }
        card.appendChild(unassignedZone);

        return card;
    }

    // Suggestions du classement FFT sous les champs nom/prénom d'un joueur.
    // Choisir une suggestion remplit nom + prénom et retient le classement, enregistré
    // sur la fiche joueur à l'ajout de l'équipe.
    function brancherSuggestionsFFT(slot, inpNom, inpPrenom, ligne) {
        choixFFT[slot] = null;  // champs neufs (re-render) : un ancien choix ne vaut plus
        if (!window.FFTRecherche) return;
        var badge = el('span', { class: 'fft-choix' });
        badge.hidden = true;
        ligne.appendChild(badge);

        function majBadge() {
            var c = choixFFT[slot];
            badge.hidden = !c;
            badge.textContent = c ? '#' + FFTRecherche.formaterNombre(c.rang) + ' FFT' : '';
            badge.title = c ? 'Classement FFT de ' + FFTRecherche.moisAffiche(c.mois) + (c.club ? ' — ' + c.club : '') : '';
        }
        // Retoucher le nom à la main après un choix l'annule : on ne garde pas le
        // classement de quelqu'un d'autre.
        function verifier() {
            var c = choixFFT[slot];
            if (c && !memeJoueur(inpPrenom.value, inpNom.value, c.prenom, c.nom)) {
                choixFFT[slot] = null;
                majBadge();
            }
        }
        [inpNom, inpPrenom].forEach(function (inp) {
            inp.addEventListener('input', verifier);
            FFTRecherche.attacher(inp, {
                supa: supa,
                requete: function () { return inpNom.value + ' ' + inpPrenom.value; },
                genre: function () {
                    var g = currentTournoi && currentTournoi.genre;
                    return g === 'dames' ? 'F' : (g === 'messieurs' ? 'H' : null);
                },
                onChoix: function (j) {
                    inpNom.value = j.nom;
                    inpPrenom.value = j.prenom;
                    choixFFT[slot] = j;
                    majBadge();
                }
            });
        });
    }

    function renderPoulesSection() {
        var card = el('div', { class: 'tournoi-card' });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '🎾 Poules (' + poules.length + ')'));

        // Form ajout poule
        var addForm = el('div', { class: 'setup-row' });
        var inputNomP = el('input', { type: 'text', class: 'tournoi-input', placeholder: 'Nom poule (ex: Poule A)', value: 'Poule ' + String.fromCharCode(65 + poules.length) });
        inputNomP.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) addPoule(); });
        addForm.appendChild(el('div', { class: 'input-group' }, inputNomP));

        var inputTer = el('input', { type: 'number', min: '1', max: currentTournoi.nb_terrains, value: (poules.length % currentTournoi.nb_terrains) + 1, class: 'tournoi-input', style: 'width:5rem' });
        addForm.appendChild(el('div', { class: 'input-group' }, [inputTer, el('label', null, 'terrain')]));
        addForm.appendChild(el('button', { class: 'btn-live btn-live--primary btn-live--small', onclick: addPoule }, '+ Ajouter'));
        card.appendChild(addForm);
        els.pNom = inputNomP;
        els.pTerrain = inputTer;

        // Liste poules + équipes dedans
        if (poules.length > 0) {
            var grid = el('div', { class: 'poules-grid' });
            poules.forEach(function (p) {
                var pcard = el('div', { class: 'poule-card' });
                var head = el('div', { class: 'poule-head' });
                head.appendChild(el('h4', { class: 'poule-nom' }, p.nom));

                var terInput = el('input', { type: 'number', min: '1', value: p.terrain || '', class: 'tournoi-input tournoi-input--mini', placeholder: 'T?', style: 'width:3.5rem', onchange: function (e) { updatePouleTerrain(p.id, parseInt(e.target.value)); } });
                head.appendChild(el('div', { class: 'poule-terrain' }, [el('span', null, 'Terrain '), terInput]));

                head.appendChild(el('button', { class: 'icon-btn icon-btn--danger', onclick: function () { deletePoule(p.id); }, title: 'Supprimer' }, '🗑'));
                pcard.appendChild(head);

                // Équipes de la poule (zone de drop)
                var eqs = equipes.filter(function (e) { return e.poule_id === p.id; });
                var elist = el('div', { class: 'poule-equipes poule-equipes--dropzone' });
                makeDropZonePoule(elist, p.id);
                if (eqs.length === 0) {
                    elist.appendChild(el('p', { class: 'poule-empty' }, 'Dépose une équipe ici'));
                } else {
                    // Classement calculé en temps réel
                    var classement = computeClassement(p.id);
                    var classementByEq = {};
                    classement.forEach(function (s) { classementByEq[s.id] = s; });
                    // Trier les équipes selon le classement (les non classées à la fin)
                    var eqsOrdonnees = eqs.slice().sort(function (a, b) {
                        var sa = classementByEq[a.id], sb = classementByEq[b.id];
                        return (sa ? sa.pos : 999) - (sb ? sb.pos : 999);
                    });
                    eqsOrdonnees.forEach(function (eq) {
                        var s = classementByEq[eq.id];
                        var row = el('div', { class: 'poule-equipe-item equipe-item--draggable' });
                        row.appendChild(el('span', { class: 'drag-handle', title: 'Glisser' }, '⋮⋮'));
                        if (s && s.mj > 0) {
                            row.appendChild(el('span', { class: 'poule-pos-badge', title: 'Position calculée' }, '#' + s.pos));
                        }
                        row.appendChild(el('span', { class: 'equipe-nom' }, equipeAffichage2L(eq)));
                        if (s && s.mj > 0) {
                            row.appendChild(el('span', { class: 'poule-stats', title: 'V-D · diff sets · diff jeux' },
                                s.v + '-' + s.d + ' · ' + ((s.sg - s.sp) >= 0 ? '+' : '') + (s.sg - s.sp)
                            ));
                        } else {
                            row.appendChild(makeNiveauInput(eq));
                        }
                        makeDraggableEquipe(row, eq);
                        elist.appendChild(row);
                    });
                }
                pcard.appendChild(elist);
                grid.appendChild(pcard);
            });
            card.appendChild(grid);

            // Bouton générer
            card.appendChild(el('button', {
                class: 'btn-live btn-live--primary',
                style: 'margin-top:1rem;width:100%',
                onclick: genererMatchsPoules
            }, '⚡ Générer les matchs de poule (round-robin)'));
        }

        return card;
    }

    // === Stats durées de match (moyennes, min/max) ===
    function renderStatsDurees(matchsTermines) {
        var fmt = currentTournoi && currentTournoi.format_score;
        // On collecte les durées en secondes
        var durees = matchsTermines.map(dureeMatchSecondes).filter(function (d) { return d != null && d > 0; });
        if (durees.length === 0) return el('div');

        var sum = 0;
        var min = durees[0], max = durees[0];
        durees.forEach(function (d) { sum += d; if (d < min) min = d; if (d > max) max = d; });
        var avg = Math.round(sum / durees.length);

        var wrap = el('div', { class: 'phase-section' });
        wrap.appendChild(el('h4', { class: 'phase-section-title' }, '⏱️ Durées de match'));
        var statsBar = el('div', { class: 'durees-stats' });
        statsBar.appendChild(el('div', { class: 'durees-stat' }, [
            el('span', { class: 'durees-stat-label' }, 'Moyenne'),
            el('span', { class: 'durees-stat-value' }, formatDureeMmSs(avg))
        ]));
        statsBar.appendChild(el('div', { class: 'durees-stat' }, [
            el('span', { class: 'durees-stat-label' }, 'Min'),
            el('span', { class: 'durees-stat-value' }, formatDureeMmSs(min))
        ]));
        statsBar.appendChild(el('div', { class: 'durees-stat' }, [
            el('span', { class: 'durees-stat-label' }, 'Max'),
            el('span', { class: 'durees-stat-value' }, formatDureeMmSs(max))
        ]));
        statsBar.appendChild(el('div', { class: 'durees-stat' }, [
            el('span', { class: 'durees-stat-label' }, 'Total joué'),
            el('span', { class: 'durees-stat-value' }, formatDureeMmSs(sum))
        ]));
        statsBar.appendChild(el('div', { class: 'durees-stat' }, [
            el('span', { class: 'durees-stat-label' }, 'Échantillon'),
            el('span', { class: 'durees-stat-value' }, durees.length + ' match' + (durees.length > 1 ? 's' : ''))
        ]));
        wrap.appendChild(statsBar);

        // Comparaison avec l'estimation du format actuel
        var estimMin = dureeMatchMin(fmt, currentTournoi && currentTournoi.no_ad);
        if (estimMin) {
            var realMin = Math.round(avg / 60);
            var diff = realMin - estimMin;
            var hint = 'Estimation théorique du format : ' + estimMin + ' min/match · Réel : ' + realMin + ' min/match';
            if (diff > 0) hint += ' (+' + diff + ' min plus long que prévu)';
            else if (diff < 0) hint += ' (' + diff + ' min plus court que prévu)';
            else hint += ' (conforme à l\'estimation)';
            wrap.appendChild(el('p', { class: 'tournoi-hint', style: 'margin-top:0.4rem' }, hint));
        }

        return wrap;
    }

    // === Tableau récap des classements de poule (admin) ===
    function renderClassementsPoulesAdmin() {
        var fmt = currentTournoi && currentTournoi.format_score;
        var rule = FORMAT_RULES[fmt] || FORMAT_RULES.libre;
        var showSets = !rule.libre && !rule.superTbOnly;
        var homologue = !!(currentTournoi && currentTournoi.homologue);
        var tsClmt = tetesDeSerie();

        var wrap = el('div', { class: 'phase-section' });
        wrap.appendChild(el('h4', { class: 'phase-section-title' }, '📊 Classements de poule'));
        if (homologue) {
            wrap.appendChild(el('p', { class: 'tournoi-hint' },
                '🏅 Barème FFT : 2 pts victoire · 1 pt défaite · −1 disqualification · −2 WO. '
                + 'Départage : 2 paires à égalité → confrontation directe ; 3 paires ou plus → '
                + '±sets puis ±jeux sur toute la poule, puis entre les paires encore à égalité.'));
        }
        var grid = el('div', { class: 'classements-poules-grid' });
        poules.slice().sort(function (a, b) { return a.ordre - b.ordre; }).forEach(function (p) {
            var pcard = el('div', { class: 'classement-poule-card' });
            pcard.appendChild(el('h5', { class: 'classement-poule-title' }, p.nom));
            var classement = computeClassement(p.id);
            if (classement.length === 0) {
                pcard.appendChild(el('p', { class: 'poule-empty' }, '— aucune équipe —'));
                grid.appendChild(pcard);
                return;
            }
            var table = el('table', { class: 'poule-live-table' });
            var thead = el('tr', { class: 'poule-live-thead' });
            thead.appendChild(el('th', null, '#'));
            thead.appendChild(el('th', { style: 'text-align:left' }, 'Équipe'));
            thead.appendChild(el('th', { title: 'Matchs joués' }, 'MJ'));
            if (homologue) thead.appendChild(el('th', { title: 'Points (2 victoire / 1 défaite / −1 disq. / −2 WO)' }, 'Pts'));
            thead.appendChild(el('th', { title: 'Victoires' }, 'V'));
            if (showSets) thead.appendChild(el('th', { title: 'Diff. sets' }, '±S'));
            if (showSets) thead.appendChild(el('th', { title: 'Diff. jeux' }, '±J'));
            table.appendChild(thead);
            classement.forEach(function (s) {
                var row = el('tr');
                row.appendChild(el('td', { class: 'poule-pos' }, s.mj > 0 ? '#' + s.pos : '·'));
                var eqTd = el('td', { class: 'poule-eq' }, s.nom);
                var tsB = badgeTS(tsClmt, s.id);
                if (tsB) eqTd.appendChild(tsB);
                row.appendChild(eqTd);
                row.appendChild(el('td', { class: 'poule-stat' }, String(s.mj)));
                if (homologue) row.appendChild(el('td', { class: 'poule-stat poule-stat--pts' }, String(s.pts)));
                row.appendChild(el('td', { class: 'poule-stat poule-stat--v' }, String(s.v)));
                if (showSets) {
                    var ds = s.sg - s.sp;
                    row.appendChild(el('td', { class: 'poule-stat' }, (ds >= 0 ? '+' : '') + ds));
                }
                if (showSets) {
                    var dj = s.jg - s.jp;
                    row.appendChild(el('td', { class: 'poule-stat' }, (dj >= 0 ? '+' : '') + dj));
                }
                table.appendChild(row);
            });
            pcard.appendChild(table);
            grid.appendChild(pcard);
        });
        wrap.appendChild(grid);
        return wrap;
    }

    // === Classement final générique ===
    // Reconstruit les places à partir des brackets de phase finale présents.
    // Renvoie un tableau ordonné de { place, equipe_id, nom }. Slots non résolus = nom null.
    // Classement d'un mini-groupe joué en triangulaire (poules de classement).
    // Délègue au même moteur que les poules, pour que le barème et le départage
    // soient identiques partout.
    function classementBracketTriangulaire(ms) {
        var ids = {};
        ms.forEach(function (m) {
            if (m.equipe_a_id) ids[m.equipe_a_id] = true;
            if (m.equipe_b_id) ids[m.equipe_b_id] = true;
        });
        var fmt = currentTournoi && currentTournoi.format_score;
        var rule = FORMAT_RULES[fmt] || FORMAT_RULES.libre;
        return TournoiClassement.classerPoule({
            equipes: Object.keys(ids).map(function (id) {
                var e = equipes.find(function (x) { return x.id === id; });
                return { id: id, nom: e ? equipeAffichage(e) : '?' };
            }),
            matchs: ms.filter(function (m) { return m.status === 'termine'; }),
            compteSets: !rule.libre && !rule.superTbOnly,
            homologue: !!(currentTournoi && currentTournoi.homologue)
        });
    }

    function computeClassementFinal() {
        var byBracket = {};
        matchs.filter(function (m) { return m.phase === 'finale'; }).forEach(function (m) {
            (byBracket[m.bracket] = byBracket[m.bracket] || []).push(m);
        });
        Object.keys(byBracket).forEach(function (k) {
            byBracket[k].sort(function (a, b) { return a.ordre - b.ordre; });
        });

        var nomFor = function (id) {
            if (!id) return null;
            var e = equipes.find(function (x) { return x.id === id; });
            return e ? e.nom : null;
        };
        var winnerOf = function (m) {
            if (!m || m.status !== 'termine' || !m.vainqueur_id) return null;
            return m.vainqueur_id;
        };
        var loserOf = function (m) {
            if (!m || m.status !== 'termine' || !m.vainqueur_id) return null;
            return m.vainqueur_id === m.equipe_a_id ? m.equipe_b_id : m.equipe_a_id;
        };

        // Identifie les "entrants distincts" d'un bracket en regardant les matchs du premier round.
        // Retourne la liste d'ids (ou null pour les slots non résolus) — utilisé pour estimer
        // combien de places le bracket couvre.
        var entrantsBracket = function (ms) {
            var ids = new Set();
            var hasUnresolved = false;
            ms.forEach(function (m) {
                if (m.equipe_a_id) ids.add(m.equipe_a_id); else hasUnresolved = true;
                if (m.equipe_b_id) ids.add(m.equipe_b_id); else hasUnresolved = true;
            });
            // Si tous les matchs ont 2 équipes assignées : on a un compte exact des entrants directs.
            // Pour un bracket avec finale 'cachée' (round 2), on ne la compte pas.
            // Heuristique : on regarde le 1er round = matchs sans match précédent qui les alimente.
            return { count: ids.size + (hasUnresolved ? 0 : 0), hasUnresolved: hasUnresolved };
        };

        // Place une paire (gagnant/perdant) d'un match unique
        var pairPlaces = function (m, placeWin, placeLose, into) {
            into.push({ place: placeWin, equipe_id: winnerOf(m), nom: nomFor(winnerOf(m)) });
            into.push({ place: placeLose, equipe_id: loserOf(m), nom: nomFor(loserOf(m)) });
        };

        // Calcule les places couvertes par un bracket de N entrants (4 → 1-4, 3 → 1-3, 2 → 1-2, etc.)
        // En posant un offset = place de départ.
        // Retourne un array de { place, equipe_id, nom } pour ce bracket.
        var placesPourBracket = function (ms, offset, isPrincipal) {
            var out = [];
            if (ms.length === 0) return out;

            // Compter les équipes distinctes mentionnées sur les faces (ids + placeholders)
            // pour estimer la taille du bracket. Avec 2 demis (4 entrants) on a 2 matchs initiaux,
            // avec 1 barrage (3 entrants) on a 1 match initial, avec 1 finale (2 entrants) on a 1 match initial.
            // Avec quarts (8 entrants) on a 4 matchs initiaux.
            // Le 1er round = les matchs avec le plus petit ordre dont les équipes ne viennent pas d'un round précédent.
            // Approche simple : on prend le nombre de matchs initiaux comme = ceil(nb_entrants/2)
            // -> ici, on déduit nb_entrants depuis les autres infos.
            // Pour rester pragmatique on examine la composition.

            var nbMatchs = ms.length;

            // === Cas 1 match (bracket à 2 entrants) ===
            if (nbMatchs === 1) {
                pairPlaces(ms[0], offset, offset + 1, out);
                return out;
            }

            // === Cas 2 matchs ===
            // Soit bracket à 3 (barrage + finale)
            // Soit bracket à 4 sans 3e/4e (demis + finale, génériques rang_K) — donne places offset, offset+1, et les perdants des demis à départager
            // On ne peut pas trivialement distinguer sans regarder la composition.
            // Heuristique : si l'un des 2 matchs a UNE équipe en commun avec l'autre → barrage+finale (3 entrants).
            //               sinon → demis + finale (4 entrants, sans 3e/4e résolu).
            if (nbMatchs === 2) {
                var m1 = ms[0], m2 = ms[1];
                var equipesM1 = [m1.equipe_a_id, m1.equipe_b_id].filter(Boolean);
                var equipesM2 = [m2.equipe_a_id, m2.equipe_b_id].filter(Boolean);
                var commune = equipesM1.some(function (id) { return equipesM2.indexOf(id) >= 0; });
                if (commune) {
                    // Bracket à 3 : m1 = barrage, m2 = finale
                    pairPlaces(m2, offset, offset + 1, out); // gagnant finale = 1, perdant = 2
                    var perdantBarrage = loserOf(m1);
                    out.push({ place: offset + 2, equipe_id: perdantBarrage, nom: nomFor(perdantBarrage) });
                } else {
                    // 2 demis sans finale jouée (ou pas encore générée) : on ne sait pas les places exactes
                    out.push({ place: offset, equipe_id: null, nom: null });
                    out.push({ place: offset + 1, equipe_id: null, nom: null });
                    out.push({ place: offset + 2, equipe_id: loserOf(m1), nom: nomFor(loserOf(m1)) });
                    out.push({ place: offset + 3, equipe_id: loserOf(m2), nom: nomFor(loserOf(m2)) });
                }
                return out;
            }

            // === Cas 4 matchs (bracket à 4 entrants : 2 demis + finale + 3e/4e) ===
            if (nbMatchs === 4) {
                var demi1 = ms[0], demi2 = ms[1];
                var finaleM = null, petiteF = null;
                for (var i = 2; i < ms.length; i++) {
                    var m = ms[i];
                    var hw = m.equipe_a_id && m.equipe_b_id && demi1.vainqueur_id && demi2.vainqueur_id
                        && (m.equipe_a_id === demi1.vainqueur_id || m.equipe_a_id === demi2.vainqueur_id)
                        && (m.equipe_b_id === demi1.vainqueur_id || m.equipe_b_id === demi2.vainqueur_id);
                    if (hw) finaleM = m; else petiteF = m;
                }
                pairPlaces(finaleM, offset, offset + 1, out);
                pairPlaces(petiteF, offset + 2, offset + 3, out);
                return out;
            }

            // === Cas 3 matchs (bracket à 4 entrants : 2 demis + finale sans 3e/4e) ===
            if (nbMatchs === 3) {
                var d1 = ms[0], d2 = ms[1], finM = ms[2];
                pairPlaces(finM, offset, offset + 1, out);
                // Perdants des demis non départagés
                out.push({ place: offset + 2, equipe_id: loserOf(d1), nom: nomFor(loserOf(d1)) });
                out.push({ place: offset + 3, equipe_id: loserOf(d2), nom: nomFor(loserOf(d2)) });
                return out;
            }

            // === Cas 8 matchs : 4 quarts + 2 demis + finale + petite finale ===
            // (formats 4 TS + 2 poules de 3, et 4 TS + 2 poules de 4).
            // Les places 5-8 ne viennent PAS d'ici :
            // elles sortent du tableau de consolation, qui a ses propres brackets.
            if (nbMatchs === 8) {
                var finale8 = ms[6], petite8 = ms[7];
                pairPlaces(finale8, offset, offset + 1, out);
                pairPlaces(petite8, offset + 2, offset + 3, out);
                return out;
            }

            // === Fallback générique (bracket plus grand : quarts/demis/finale...) ===
            // On suppose une élimination directe : nbMatchs = nb_entrants - 1.
            // Les places sont déduites par le dernier match (finale) et les perdants à chaque round.
            // Implémentation simplifiée : finaleM est le dernier match.
            var finalGen = ms[ms.length - 1];
            pairPlaces(finalGen, offset, offset + 1, out);
            // Le reste : on liste les perdants en bloc sans hiérarchie fine
            ms.slice(0, -1).forEach(function (mm, idx) {
                var l = loserOf(mm);
                out.push({ place: offset + 2 + idx, equipe_id: l, nom: nomFor(l) });
            });
            return out;
        };

        var places = [];
        var offset = 1;

        // Matchs qui portent leur place en base (place_vainqueur).
        //
        // Prioritaire sur tout le reste : c'est une donnée, pas une déduction.
        // Les règles ci-dessous devinent les places à partir du nom du bracket
        // et du nombre d'entrants — ça marche pour les formats à poules, mais
        // pas pour un tableau de 16 dont le bracket « principal » contient les
        // 16es, 8es, quarts et demies : aucune place ne s'en déduit, et le
        // classement sortait vide.
        var avecPlace = matchs.filter(function (m) {
            return m.phase === 'finale' && m.place_vainqueur != null;
        });
        if (avecPlace.length) {
            avecPlace.sort(function (a, b) { return a.place_vainqueur - b.place_vainqueur; });
            avecPlace.forEach(function (m) {
                var w = winnerOf(m), l = loserOf(m);
                places.push({ place: m.place_vainqueur, equipe_id: w, nom: nomFor(w) });
                places.push({ place: m.place_vainqueur + 1, equipe_id: l, nom: nomFor(l) });
            });
            places.sort(function (a, b) { return a.place - b.place; });
            return places;
        }

        // Tableau principal
        var principal = byBracket['principal'] || [];
        if (principal.length > 0) {
            var partPrincipal = placesPourBracket(principal, offset, true);
            places = places.concat(partPrincipal);
            offset += partPrincipal.length;
        }

        // Mode maison 2p×4 : Tableau B (places 5-8) — même structure que le principal
        var tableauB = byBracket['tableau_b'] || [];
        if (tableauB.length > 0) {
            var partTableauB = placesPourBracket(tableauB, offset, true);
            places = places.concat(partTableauB);
            offset += partTableauB.length;
        }

        // Mode maison : brackets places_X_Y (1 match chacun, place déjà encodée dans le nom)
        var maisonBrackets = [
            { key: 'places_1_2', w: 1, l: 2 },
            { key: 'places_3_4', w: 3, l: 4 },
            { key: 'places_4_5', w: 4, l: 5 },
            { key: 'places_5_6', w: 5, l: 6 },
            { key: 'places_7_8', w: 7, l: 8 },
            { key: 'places_9_10', w: 9, l: 10 },
            { key: 'places_11_12', w: 11, l: 12 },
            { key: 'places_13_14', w: 13, l: 14 }
        ];
        maisonBrackets.forEach(function (b) {
            if (byBracket[b.key]) {
                var m = byBracket[b.key][0];
                places.push({ place: b.w, equipe_id: winnerOf(m), nom: nomFor(winnerOf(m)) });
                places.push({ place: b.l, equipe_id: loserOf(m), nom: nomFor(loserOf(m)) });
                offset = Math.max(offset, b.l + 1);
            }
        });

        // Triangulaires (3 matchs, 3 équipes) : classement par stats (V puis ±sets puis ±jeux)
        var triBrackets = [
            { key: 'places_5_7', start: 5 },
            { key: 'places_7_9', start: 7 },
            { key: 'places_10_12', start: 10 },
            { key: 'places_11_13', start: 11 },
            { key: 'places_9_11', start: 9 },
            { key: 'places_12_14', start: 12 }
        ];
        triBrackets.forEach(function (tb) {
            var ms = byBracket[tb.key];
            if (!ms || ms.length === 0) return;
            // Même moteur que les poules : barème FFT si le tournoi est homologué.
            var ranked = classementBracketTriangulaire(ms);
            ranked.forEach(function (l, idx) {
                places.push({ place: tb.start + idx, equipe_id: l.id, nom: nomFor(l.id) });
            });
            offset = Math.max(offset, tb.start + ranked.length);
        });

        // Poules de classement du format 9 équipes (triangulaires complets).
        // On réutilise le moteur de classement de poule : même barème, même départage
        // que les poules initiales (donc FFT si le tournoi est homologué).
        BRACKETS_3P3.forEach(function (b) {
            var ms = byBracket[b.bracket];
            if (!ms || ms.length === 0) return;
            var ranked = classementBracketTriangulaire(ms);
            ranked.forEach(function (l, idx) {
                places.push({ place: b.offset + idx, equipe_id: l.id, nom: nomFor(l.id) });
            });
            offset = Math.max(offset, b.offset + ranked.length);
        });

        // Brackets génériques rang_K (K=2, 3, 4, ...) — calculer dans l'ordre
        var rangBrackets = Object.keys(byBracket)
            .filter(function (k) { return k.indexOf('rang_') === 0; })
            .map(function (k) { return { key: k, n: parseInt(k.split('_')[1], 10) }; })
            .sort(function (a, b) { return a.n - b.n; });
        rangBrackets.forEach(function (rb) {
            var part = placesPourBracket(byBracket[rb.key], offset, false);
            places = places.concat(part);
            offset += part.length;
        });

        // Trier et dédupliquer par place
        places.sort(function (a, b) { return a.place - b.place; });
        var seen = {};
        return places.filter(function (p) {
            if (seen[p.place]) return false;
            seen[p.place] = true;
            return true;
        });
    }

    function bracketLabel(b) {
        if (b === 'principal') return '🏆 Tableau principal';
        if (b === 'classement_or') return '🥇 Poule Or · places 1-3';
        if (b === 'classement_argent') return '🥈 Poule Argent · places 4-6';
        if (b === 'classement_bronze') return '🥉 Poule Bronze · places 7-9';
        if (b === 'rang_2') return '🥈 Places 5-6';
        if (b === 'rang_3') return '🥉 Places 7-9';
        if (b === 'rang_4') return '🎾 Places 10-12';
        // Mode maison
        if (b === 'consolation_5_8') return '🎾 Consolation · places 5-8';
        if (b === 'consolation_9_12') return '🎾 Classement · places 9-12';
        if (b === 'consolation_13_16') return '🎾 Classement · places 13-16';
        if (b === 'places_15_16') return 'Match places 15-16';
        if (b === 'places_1_2') return '🏆 Finale · places 1-2';
        if (b === 'places_3_4') return '🥉 Match 3ᵉ place';
        if (b === 'places_4_5') return '🎾 Match places 4-5';
        if (b === 'places_5_6') return '🥈 Match places 5-6';
        if (b === 'places_7_8') return '🥉 Match places 7-8';
        if (b === 'places_9_10') return '🎾 Match places 9-10';
        if (b === 'places_11_12') return '🎾 Match places 11-12';
        if (b === 'places_5_7') return '🥈 Triangulaire · places 5-7';
        if (b === 'places_7_9') return '🥉 Triangulaire 3èmes · places 7-9';
        if (b === 'places_10_12') return '🎾 Triangulaire 4èmes · places 10-12';
        if (b === 'places_11_13') return '🎾 Triangulaire 3èmes · places 11-13';
        if (b === 'places_9_11') return '🎾 Triangulaire 3èmes · places 9-11';
        if (b === 'places_12_14') return '🎾 Triangulaire 4èmes · places 12-14';
        if (b === 'places_13_14') return '🎾 Match places 13-14';
        if (b === 'tableau_b') return '🥈 Tableau B · places 5-8';
        if (b && b.indexOf('places_') === 0) {
            var parts = b.replace('places_', '').split('_');
            return '🎾 Match places ' + parts.join('-');
        }
        if (!b) return 'Phase finale';
        var n = parseInt((b.split('_')[1] || '0'), 10);
        return '🎾 Places ' + (n * 3 + 1) + '+'; // approximation
    }

    // Ordre d'affichage des brackets : principal d'abord, puis rang_2, rang_3...
    // (liste des matchs et vue tableau).
    function ordreBracket(b) {
        if (!b) return 99;
        if (b === 'principal') return 0;
        if (b === 'consolation_5_8') return 5;
        if (b === 'consolation_9_12') return 9;
        if (b === 'consolation_13_16') return 13;
        if (b === 'places_13_14') return 13;
        if (b === 'places_15_16') return 15;
        if (b === 'classement_or') return 1;
        if (b === 'classement_argent') return 4;
        if (b === 'classement_bronze') return 7;
        // places_X_Y : on classe sur la première place du match.
        if (b.indexOf('places_') === 0) {
            var np = parseInt(b.split('_')[1], 10);
            if (!isNaN(np)) return np;
        }
        if (b.indexOf('rang_') === 0) return parseInt(b.split('_')[1], 10);
        return 99;
    }

    // Tours que l'admin créera ensuite, pour la vue tableau. On rejoue la vraie
    // règle (calculerTourSuivant) sur une copie où chaque match non joué a un
    // vainqueur symbolique « gagnant:<id> » et un perdant « perdant:<id> ».
    // Rien n'est écrit en base.
    function projeterPhaseFinale() {
        var muet = function () {};
        var symbolique = function (m) {
            var c = Object.assign({}, m);
            if (c.status !== 'termine' || !c.vainqueur_id) {
                c.equipe_a_id = 'gagnant:' + m.id;
                c.equipe_b_id = 'perdant:' + m.id;
                c.vainqueur_id = c.equipe_a_id;
                c.status = 'termine';
            }
            return c;
        };
        var sim = matchs.filter(function (m) { return m.phase === 'finale'; }).map(symbolique);
        var projetes = [];
        var n = 0;
        // 6 tours au plus : un tableau de 32 n'en a pas davantage.
        for (var tour = 0; tour < 6; tour++) {
            var brackets = [];
            sim.forEach(function (m) { if (m.bracket && brackets.indexOf(m.bracket) < 0) brackets.push(m.bracket); });
            var ajout = [];
            brackets.forEach(function (bk) {
                var suivants = null;
                try {
                    if (bracketTourComplet(bk, sim)) suivants = calculerTourSuivant(bk, sim, muet);
                } catch (err) {
                    suivants = null; // format inconnu : on n'annonce rien plutôt que du faux
                }
                (suivants || []).forEach(function (m) {
                    m.id = 'projete:' + (n++);
                    ajout.push(m);
                });
            });
            if (!ajout.length) break;
            ajout.forEach(function (m) {
                projetes.push(Object.assign({}, m));
                sim.push(symbolique(m));
            });
        }
        return projetes;
    }

    function renderMatchsSection() {
        var card = el('div', { class: 'tournoi-card' });
        card.appendChild(el('h3', { class: 'tournoi-section-title' }, '🎮 Matchs (' + matchs.length + ')'));

        // Bandeau rappel du format
        var fmt = currentTournoi.format_score || 'libre';
        var banner = el('div', { class: 'format-banner' });
        banner.appendChild(el('span', { class: 'format-banner-label' }, '🎾 ' + formatShortLabel(fmt) + (currentTournoi.no_ad ? ' · No-ad' : '')));
        var ex = formatExample(fmt);
        if (ex) banner.appendChild(el('span', { class: 'format-banner-example' }, ex));
        card.appendChild(banner);

        // Horaires théoriques : un tableau programmé sur des créneaux n'a pas
        // d'heure tant qu'on ne dit pas quand le tournoi commence.
        if (matchs.some(function (m) { return m.creneau != null || m.phase === 'poule'; })) {
            var barre = el('div', { class: 'horaires-barre' });
            barre.appendChild(el('span', { class: 'horaires-label' }, '🕐 Heures théoriques'));

            var inH = el('input', {
                type: 'time', class: 'tournoi-input horaires-input',
                value: (currentTournoi.heure_debut || '').slice(0, 5)
            });
            barre.appendChild(el('span', { class: 'horaires-sous' }, 'début'));
            barre.appendChild(inH);

            var inD = el('input', {
                type: 'number', min: '10', max: '180', step: '5',
                class: 'tournoi-input horaires-input',
                value: String(currentTournoi.duree_match_minutes || 45)
            });
            barre.appendChild(el('span', { class: 'horaires-sous' }, 'durée (min)'));
            barre.appendChild(inD);

            barre.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                onclick: function () { updateHoraires(inH.value, inD.value); }
            }, 'Appliquer'));

            if (currentTournoi.heure_debut && matchs.some(function (m) { return m.creneau != null; })) {
                var dernier = Math.max.apply(null, matchs
                    .filter(function (m) { return m.creneau != null; })
                    .map(function (m) { return m.creneau; }));
                var fin = window.TournoiTableau16
                    ? window.TournoiTableau16.heureCreneau(dernier + 1,
                        currentTournoi.heure_debut, currentTournoi.duree_match_minutes || 45)
                    : null;
                if (fin) barre.appendChild(el('span', { class: 'horaires-fin' }, 'fin prévue ' + fin));
            } else if (!currentTournoi.heure_debut) {
                barre.appendChild(el('span', { class: 'horaires-sous' },
                    '— renseigne l\'heure de début pour les afficher'));
            }
            card.appendChild(barre);
        }

        // Vue tableau : les tours en colonnes, comme un tableau affiché au mur.
        // La liste ci-dessous dit quand on joue ; le tableau dit où l'on va.
        if (window.TournoiBracketVue && isConfigTableau16()) {
            var vue = window.TournoiBracketVue.rendre({
                matchs: matchs,
                heureDe: heureTheorique,
                nomEquipe: function (id) {
                    var e = equipes.find(function (x) { return x.id === id; });
                    return e ? equipeAvecTS(e) : '?';
                },
                libelleVide: function (m, side) {
                    // Provenance plutôt que « ? » : le joueur éliminé veut savoir
                    // quel match décide de son prochain adversaire.
                    var srcId = side === 'a' ? m.equipe_a_source_match_id : m.equipe_b_source_match_id;
                    var type = side === 'a' ? m.equipe_a_source_type : m.equipe_b_source_type;
                    if (!srcId || !window.TournoiTableau16) return 'à venir';
                    var src = matchs.find(function (x) { return x.id === srcId; });
                    if (!src) return 'à venir';
                    var lib = window.TournoiTableau16.libelleTour(src.ordre);
                    if (!lib) return 'à venir';
                    return (type === 'gagnant' ? 'Vainqueur ' : 'Perdant ') + lib;
                }
            });
            if (vue) {
                var boite = el('details', { class: 'bracket-details', open: 'open' });
                boite.appendChild(el('summary', { class: 'bracket-summary' }, '🗂 Vue tableau'));
                boite.appendChild(vue);
                card.appendChild(boite);
            }
        } else if (window.TournoiBracketVue && window.TournoiBracketVue.rendreMultiChances
                   && matchs.some(function (m) { return m.phase === 'finale'; })) {
            // Tous les autres formats : vue « multi-chances », un bloc par
            // ensemble de places, avec les tours que l'admin créera ensuite.
            var vueMc = null;
            try {
                vueMc = window.TournoiBracketVue.rendreMultiChances({
                    matchs: matchs,
                    projetes: projeterPhaseFinale(),
                    ordreBloc: ordreBracket,
                    heureDe: heureTheorique,
                    libelleBracket: function (b) {
                        return b === 'principal' ? '🏆 Tableau principal · places 1-4' : bracketLabel(b);
                    },
                    nomEquipe: function (id) {
                        var e = equipes.find(function (x) { return x.id === id; });
                        return e ? equipeAvecTS(e) : '?';
                    },
                    libelleVide: function (m, side) {
                        var type = m['equipe_' + side + '_source_type'];
                        var ordre = m['equipe_' + side + '_source_ordre'];
                        var p = poules.find(function (x) { return x.id === m['equipe_' + side + '_source_poule_id']; });
                        if (type === 'rang_poule' && p && ordre) return ordre + (ordre === 1 ? 'er ' : 'e ') + p.nom;
                        if (type === 'meilleur_2e') return 'Meilleur 2e';
                        if (type === 'autres_2es') return 'Autre 2e';
                        return 'à venir';
                    }
                });
            } catch (err) {
                // La vue ne doit jamais empêcher d'afficher les matchs.
                console.error('[vue multi-chances]', err);
                vueMc = null;
            }
            if (vueMc) {
                var boiteMc = el('details', { class: 'bracket-details', open: 'open' });
                boiteMc.appendChild(el('summary', { class: 'bracket-summary' }, '🗂 Vue tableau'));
                boiteMc.appendChild(vueMc);
                card.appendChild(boiteMc);
            }
        }

        if (repechageTableau7(matchs, 1)) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--primary',
                style: 'margin:0.75rem 0;width:100%',
                onclick: tirerRepechee
            }, '🎲 Tirer au sort l\'équipe repêchée (4e quart contre la TS 1)'));
        }

        if (matchs.length === 0) {
            card.appendChild(el('p', { class: 'tournoi-empty' }, 'Aucun match. Génère les matchs depuis la section "Poules".'));
            return card;
        }

        var matchsPoule = matchs.filter(function (m) { return m.phase === 'poule'; });
        var matchsFinale = matchs.filter(function (m) { return m.phase === 'finale'; });

        // === Stats durées de match ===
        var matchsTermines = matchs.filter(function (m) { return m.status === 'termine' && m.started_at && m.finished_at; });
        if (matchsTermines.length > 0) {
            card.appendChild(renderStatsDurees(matchsTermines));
        }

        // === Classements de poule (tableaux récap) ===
        if (poules.length > 0 && matchsPoule.length > 0) {
            card.appendChild(renderClassementsPoulesAdmin());
        }

        // === Section Phase de poule ===
        if (matchsPoule.length > 0) {
            var pouleSection = el('div', { class: 'phase-section' });
            pouleSection.appendChild(el('h4', { class: 'phase-section-title' }, '🎾 Phase de poule'));
            // Regroupement par poule, et non par terrain : changer le terrain
            // d'un match ne doit pas le déplacer d'une section à l'autre. Le
            // terrain reste lisible et modifiable sur chaque carte de match.
            var parPoule = {};
            matchsPoule.forEach(function (m) {
                var cle = m.poule_id || 'sans';
                if (!parPoule[cle]) parPoule[cle] = [];
                parPoule[cle].push(m);
            });

            // Les poules dans leur ordre, puis les matchs sans poule.
            var clesOrdonnees = poules.slice()
                .sort(function (a, b) { return a.ordre - b.ordre; })
                .map(function (p) { return p.id; })
                .filter(function (id) { return parPoule[id]; });
            if (parPoule['sans']) clesOrdonnees.push('sans');

            clesOrdonnees.forEach(function (cle) {
                var p = poules.find(function (x) { return x.id === cle; });
                var titre = p
                    ? '🎾 ' + p.nom + (p.terrain ? ' · terrain ' + p.terrain : '')
                    : '🎾 Hors poule';
                var section = el('div', { class: 'terrain-section' });
                section.appendChild(el('h5', { class: 'terrain-title' }, titre));
                var list = el('div', { class: 'matchs-list' });
                parPoule[cle]
                    .slice()
                    .sort(function (a, b) { return a.ordre - b.ordre; })
                    .forEach(function (m) { list.appendChild(renderMatchAdmin(m)); });
                section.appendChild(list);
                pouleSection.appendChild(section);
            });
            card.appendChild(pouleSection);
        }

        // === Bouton "Lancer matchs retour" : visible s'il existe au moins une poule
        // qui a des matchs aller mais pas encore de matchs retour
        var poulesSansRetour = poules.filter(function (p) {
            var aAller = matchsPoule.some(function (m) { return m.poule_id === p.id && !m.is_retour; });
            var aRetour = matchsPoule.some(function (m) { return m.poule_id === p.id && m.is_retour; });
            return aAller && !aRetour;
        });
        if (poulesSansRetour.length > 0) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--outline',
                style: 'width:100%;margin-top:1rem',
                onclick: genererMatchsRetour,
                title: 'Crée les matchs retour (paires inversées). Si les poules ont des tailles différentes, tu peux choisir lesquelles. Le classement prendra en compte aller + retour.'
            }, '🔄 Lancer les matchs retour (optionnel)'));
        }

        // === Pré-générer le squelette dès maintenant (placeholders qui se rempliront au fil des résultats) ===
        if (matchsFinale.length === 0 && matchsPoule.length > 0 && (poules.length >= 2 || isConfig1p5() || isConfig1p4())) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--primary',
                style: 'width:100%;margin-top:1rem',
                onclick: async function () {
                    if (guardReadOnly()) return;
                    await squeletteAutoSelonConfig();
                    render();
                },
                title: 'Crée le squelette de phase finale avec placeholders (qui se rempliront automatiquement)'
            }, '🏆 Pré-générer la phase finale'));
        }

        // === Regénérer le squelette : visible si finale existante mais aucun match commencé ===
        if (matchsFinale.length > 0 && matchsFinale.every(function (m) { return m.status === 'en_attente'; })) {
            card.appendChild(el('button', {
                class: 'btn-live btn-live--outline',
                style: 'width:100%;margin-top:0.5rem',
                onclick: async function () {
                    if (guardReadOnly()) return;
                    if (!confirm('Supprimer la phase finale actuelle et la regénérer ?\n\nAucun match de la phase finale n\'a été commencé, donc rien à perdre.')) return;
                    await supa.from('matchs').delete().eq('tournoi_id', currentTournoi.id).eq('phase', 'finale');
                    matchs = matchs.filter(function (m) { return m.phase !== 'finale'; });
                    await squeletteAutoSelonConfig();
                    render();
                },
                title: 'Efface la phase finale actuelle et propose un nouveau format'
            }, '🔄 Regénérer la phase finale'));
        }

        // === Section Phase finale ===
        if (matchsFinale.length > 0) {
            var finaleSection = el('div', { class: 'phase-section phase-section--finale' });
            finaleSection.appendChild(el('h4', { class: 'phase-section-title' }, '🏆 Phase finale'));

            // Regrouper par bracket, puis par "round" (par terrain n'est pas utile ici)
            var byBracket = {};
            matchsFinale.forEach(function (m) {
                var b = m.bracket || 'autre';
                (byBracket[b] = byBracket[b] || []).push(m);
            });

            var bracketOrder = ordreBracket;
            Object.keys(byBracket).sort(function (a, b) { return bracketOrder(a) - bracketOrder(b); })
                .forEach(function (bk) {
                    var bcard = el('div', { class: 'bracket-card' });
                    bcard.appendChild(el('h5', { class: 'bracket-title' }, bracketLabel(bk)));
                    var list = el('div', { class: 'matchs-list' });
                    byBracket[bk].sort(function (a, b) { return a.ordre - b.ordre; })
                        .forEach(function (m) { list.appendChild(renderMatchAdmin(m)); });
                    bcard.appendChild(list);

                    // Bouton "générer le tour suivant" si le tour courant est complet
                    if (bracketTourComplet(bk)) {
                        bcard.appendChild(el('button', {
                            class: 'btn-live btn-live--outline btn-live--small',
                            style: 'margin-top:0.5rem;width:100%',
                            onclick: function () { genererTourSuivant(bk); }
                        }, '⏭️ Générer le tour suivant'));
                    } else if (bracketEstFini(bk)) {
                        bcard.appendChild(el('p', { class: 'bracket-done' }, '✅ Bracket terminé'));
                    }
                    finaleSection.appendChild(bcard);
                });

            card.appendChild(finaleSection);

            // Tableau final (classement des places)
            var classementFinal = computeClassementFinal();
            if (classementFinal.length > 0) {
                card.appendChild(renderClassementFinal(classementFinal));
            }
        }

        return card;
    }

    // ===== Résultats officiels =====
    // Place finale de chaque paire (podium et points FFT sur le site et dans l'espace
    // joueur). Préremplie depuis les matchs, corrigeable, modifiable même après clôture.
    function renderResultatsSection() {
        var card = el('div', { class: 'tournoi-card' });
        var places = equipes.filter(function (e) { return e.place_finale != null; }).length;
        var head = el('div', { class: 'annuaire-head' });
        head.appendChild(el('h3', { class: 'tournoi-section-title' },
            '🏅 Résultats officiels (' + places + '/' + equipes.length + ' placées)'));
        head.appendChild(el('button', {
            class: 'btn-live btn-live--outline btn-live--small',
            onclick: function () { resultatsReplie = !resultatsReplie; render(); }
        }, resultatsReplie ? '▸ Afficher' : '▾ Masquer'));
        card.appendChild(head);
        if (resultatsReplie) return card;

        var calcule = {};
        computeClassementFinal().forEach(function (p) { if (p.equipe_id) calcule[p.equipe_id] = p.place; });
        var cat = currentTournoi.categorie;
        var bareme = window.FFTBareme && cat && FFTBareme.CATEGORIES.indexOf(cat) >= 0 && currentTournoi.homologue;
        card.appendChild(el('p', { class: 'tournoi-hint' },
            'Préremplies avec le classement final des matchs quand il existe. Corrige si besoin puis enregistre : '
            + 'les résultats apparaissent sur le site (podiums) et dans l\'espace des joueurs'
            + (bareme ? ', avec les points FFT ' + cat + '.' : '.')));

        var inputs = {};
        var liste = equipes.slice().sort(function (a, b) {
            var pa = a.place_finale || calcule[a.id] || 999, pb = b.place_finale || calcule[b.id] || 999;
            return pa - pb || equipeAffichage(a).localeCompare(equipeAffichage(b), 'fr');
        });
        var table = el('div', { class: 'resultats-liste' });
        liste.forEach(function (eq) {
            var ligne = el('div', { class: 'resultats-ligne' });
            var valeur = eq.place_finale || calcule[eq.id] || '';
            var input = el('input', { type: 'number', min: '1', max: String(equipes.length), class: 'tournoi-input tournoi-input--mini resultats-place', value: valeur });
            inputs[eq.id] = input;
            var pts = el('span', { class: 'resultats-points' });
            function majPoints() {
                var p = parseInt(input.value, 10);
                pts.textContent = bareme && p ? FFTBareme.points(cat, p, equipes.length) + ' pts FFT' : '';
            }
            input.addEventListener('input', majPoints);
            majPoints();
            ligne.appendChild(input);
            ligne.appendChild(el('span', { class: 'resultats-nom' }, equipeAffichage2L(eq)));
            if (eq.place_finale == null && calcule[eq.id]) ligne.appendChild(el('span', { class: 'resultats-auto' }, 'calculée'));
            ligne.appendChild(pts);
            table.appendChild(ligne);
        });
        card.appendChild(table);
        card.appendChild(el('button', {
            class: 'btn-live btn-live--primary btn-live--small', style: 'margin-top:0.75rem',
            onclick: function () {
                var places = {}, vues = {}, doublon = null;
                Object.keys(inputs).forEach(function (id) {
                    var p = parseInt(inputs[id].value, 10);
                    places[id] = p > 0 ? p : null;
                    if (p > 0) { if (vues[p]) doublon = p; vues[p] = true; }
                });
                if (doublon && !confirm('La place ' + doublon + ' est attribuée à plusieurs équipes. Enregistrer quand même (ex aequo) ?')) return;
                enregistrerResultats(places, false);
            }
        }, '💾 Enregistrer les résultats'));
        return card;
    }

    // places : { equipe_id: place | null }. Pas de garde « tournoi clôturé » : les
    // résultats se corrigent aussi après la clôture.
    async function enregistrerResultats(places, silencieux) {
        var ids = Object.keys(places), n = 0;
        for (var k = 0; k < ids.length; k++) {
            var eq = equipes.find(function (e) { return e.id === ids[k]; });
            if (eq && eq.place_finale === places[ids[k]]) continue;
            var res = await supa.from('equipes').update({ place_finale: places[ids[k]] }).eq('id', ids[k]).select().single();
            if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); return; }
            var i = equipes.findIndex(function (e) { return e.id === ids[k]; });
            if (i >= 0) equipes[i] = res.data;
            n++;
        }
        await supa.from('tournois').update({ resultats_le: new Date().toISOString() }).eq('id', currentTournoi.id);
        if (!silencieux) { showToast(n ? 'Résultats enregistrés' : 'Rien à changer', 'ok'); render(); }
    }

    function renderClassementFinal(places) {
        var card = el('div', { class: 'classement-final-card' });
        card.appendChild(el('h4', { class: 'phase-section-title' }, '🥇 Classement final'));
        var table = el('table', { class: 'classement-final-table' });
        var medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
        places.forEach(function (p) {
            var row = el('tr', { class: p.equipe_id ? 'place-row' : 'place-row place-row--pending' });
            row.appendChild(el('td', { class: 'place-rank' }, (medals[p.place] || '') + ' ' + p.place + (p.place === 1 ? 'er' : 'e')));
            row.appendChild(el('td', { class: 'place-equipe' }, p.nom || '— en attente —'));
            table.appendChild(row);
        });
        card.appendChild(table);
        return card;
    }

    function placeholderLabel(sourceOrdre, sourceType, sourcePouleId) {
        if (!sourceType) return '?';
        if (sourceType === 'gagnant' || sourceType === 'perdant') {
            if (sourceOrdre == null) return '?';
            return (sourceType === 'gagnant' ? 'GM' : 'PM') + (sourceOrdre + 1);
        }
        if (sourceType === 'rang_poule') {
            var rangs = { 1: '1er', 2: '2e', 3: '3e', 4: '4e', 5: '5e' };
            var nomP = '?';
            if (sourcePouleId) {
                var p = poules.find(function (x) { return x.id === sourcePouleId; });
                if (p) nomP = p.nom;
            }
            return (rangs[sourceOrdre] || (sourceOrdre + 'e')) + ' ' + nomP;
        }
        if (sourceType === 'meilleur_2e') return 'Meilleur 2e';
        if (sourceType === 'autres_2es') return 'Autre 2e';
        return '?';
    }

    function equipeLabel(m, side) {
        var id = side === 'a' ? m.equipe_a_id : m.equipe_b_id;
        if (id) {
            var eq = equipes.find(function (e) { return e.id === id; });
            return eq ? equipeAffichage(eq) : '?';
        }
        var sOrdre = side === 'a' ? m.equipe_a_source_ordre : m.equipe_b_source_ordre;
        var sType = side === 'a' ? m.equipe_a_source_type : m.equipe_b_source_type;
        var sPouleId = side === 'a' ? m.equipe_a_source_poule_id : m.equipe_b_source_poule_id;
        return placeholderLabel(sOrdre, sType, sPouleId);
    }

    // Version 2 lignes (Node) pour les cartes de match : si équipe résolue → nom gros + prénom petit.
    function equipeLabelNode(m, side) {
        var id = side === 'a' ? m.equipe_a_id : m.equipe_b_id;
        if (id) {
            var eq = equipes.find(function (e) { return e.id === id; });
            if (eq) return equipeAffichage2L(eq);
        }
        return document.createTextNode(equipeLabel(m, side));
    }

    // Combien d'inputs de score afficher selon le format
    // Renvoie { nbSets, labels, hasSuperTb } ou { libre: true }
    function scoreInputsForFormat(format) {
        switch (format) {
            case 'format_a': // 3 sets gagnants, donc max 5 mais on en montre 3 par défaut (2 + éventuel 3e)
                return { nbSets: 3, labels: ['Set 1', 'Set 2', 'Set 3'], hasSuperTb: false };
            case 'format_b':
                return { nbSets: 3, labels: ['Set 1', 'Set 2', 'Super TB'], hasSuperTb: true };
            case 'format_c':
                return { nbSets: 3, labels: ['Set 1', 'Set 2', 'Super TB'], hasSuperTb: true };
            case 'format_d':
                return { nbSets: 1, labels: ['Set unique'], hasSuperTb: false };
            case 'format_e':
                return { nbSets: 1, labels: ['Super TB'], hasSuperTb: true };
            case '1set_7jeux':
            case '1set_6jeux':
            case '1set_5jeux':
            case '1set_4jeux':
                return { nbSets: 1, labels: ['Set unique'], hasSuperTb: false };
            case 'americano':
            case 'libre':
            default:
                return { libre: true };
        }
    }

    async function updateMatchTerrain(matchId, terrain) {
        var t = parseInt(terrain, 10);
        if (isNaN(t) || t < 1) t = null;
        var res = await supa.from('matchs').update({ terrain: t, updated_at: new Date().toISOString() }).eq('id', matchId).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return; }
        var i = matchs.findIndex(function (m) { return m.id === matchId; });
        if (i >= 0) matchs[i] = res.data;
        render();
    }

    // Met à jour une équipe sur une face d'un match (utilisé par drag & drop phase finale)
    async function updateMatchEquipeSide(matchId, side, newEquipeId) {
        var patch = {};
        patch[side === 'a' ? 'equipe_a_id' : 'equipe_b_id'] = newEquipeId;
        // Drag manuel : on neutralise les placeholders pour ne pas être réécrasé par le résolveur auto
        if (side === 'a') {
            patch.equipe_a_source_type = null;
            patch.equipe_a_source_ordre = null;
            patch.equipe_a_source_poule_id = null;
        } else {
            patch.equipe_b_source_type = null;
            patch.equipe_b_source_ordre = null;
            patch.equipe_b_source_poule_id = null;
        }
        patch.updated_at = new Date().toISOString();
        var res = await supa.from('matchs').update(patch).eq('id', matchId).select().single();
        if (res.error) { showToast('Erreur : ' + res.error.message, 'error'); console.error(res.error); return false; }
        var i = matchs.findIndex(function (m) { return m.id === matchId; });
        if (i >= 0) matchs[i] = res.data;
        return true;
    }

    // Swap d'équipes entre deux matchs (drag depuis un match vers une face d'un autre match)
    async function swapEquipesEntreMatchs(srcMatchId, srcSide, dstMatchId, dstSide) {
        if (guardReadOnly()) return;
        if (srcMatchId === dstMatchId && srcSide === dstSide) return;
        var src = matchs.find(function (m) { return m.id === srcMatchId; });
        var dst = matchs.find(function (m) { return m.id === dstMatchId; });
        if (!src || !dst) return;
        // Garde-fou : refuser si l'un des 2 matchs a déjà un résultat ou est en cours
        // (sinon on perdrait la cohérence des scores et du classement)
        if (src.status !== 'en_attente' || dst.status !== 'en_attente') {
            showToast('Impossible d\'échanger : un des matchs est en cours ou terminé.', 'error');
            return;
        }
        var srcEqId = srcSide === 'a' ? src.equipe_a_id : src.equipe_b_id;
        var dstEqId = dstSide === 'a' ? dst.equipe_a_id : dst.equipe_b_id;
        if (!srcEqId && !dstEqId) return;

        if (srcMatchId === dstMatchId) {
            // Swap A/B au sein du même match — neutralise les placeholders auto pour figer le choix manuel
            await supa.from('matchs').update({
                equipe_a_id: dst.equipe_b_id, equipe_b_id: dst.equipe_a_id,
                equipe_a_source_type: null, equipe_a_source_ordre: null, equipe_a_source_poule_id: null,
                equipe_b_source_type: null, equipe_b_source_ordre: null, equipe_b_source_poule_id: null,
                updated_at: new Date().toISOString()
            }).eq('id', dstMatchId);
            var res2 = await supa.from('matchs').select('*').eq('id', dstMatchId).single();
            var idx = matchs.findIndex(function (m) { return m.id === dstMatchId; });
            if (idx >= 0 && res2.data) matchs[idx] = res2.data;
            render();
            showToast('Équipes interverties', 'ok');
            return;
        }

        // Cross-match swap
        await Promise.all([
            updateMatchEquipeSide(srcMatchId, srcSide, dstEqId),
            updateMatchEquipeSide(dstMatchId, dstSide, srcEqId)
        ]);
        render();
        showToast('Équipes interverties entre matchs', 'ok');
    }

    function makeMatchEquipeDraggable(span, matchId, side) {
        var eqId = (function () {
            var m = matchs.find(function (m) { return m.id === matchId; });
            if (!m) return null;
            return side === 'a' ? m.equipe_a_id : m.equipe_b_id;
        })();
        if (!eqId) return; // Rien à drag si pas d'équipe assignée

        span.setAttribute('draggable', 'true');
        span.dataset.matchId = matchId;
        span.dataset.side = side;
        span.classList.add('match-equipe--draggable');

        span.addEventListener('dragstart', function (e) {
            e.dataTransfer.setData('text/plain', JSON.stringify({ matchId: matchId, side: side }));
            e.dataTransfer.effectAllowed = 'move';
            span.classList.add('dragging');
        });
        span.addEventListener('dragend', function () { span.classList.remove('dragging'); });

        span.addEventListener('dragover', function (e) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            span.classList.add('drop-target');
        });
        span.addEventListener('dragleave', function () { span.classList.remove('drop-target'); });
        span.addEventListener('drop', function (e) {
            e.preventDefault();
            span.classList.remove('drop-target');
            var data;
            try { data = JSON.parse(e.dataTransfer.getData('text/plain')); } catch (err) { return; }
            if (!data || !data.matchId) return;
            swapEquipesEntreMatchs(data.matchId, data.side, matchId, side);
        });
    }

    // Durée écoulée d'un match (en secondes) : depuis started_at jusqu'à finished_at (ou maintenant si en cours)
    function dureeMatchSecondes(m) {
        if (!m.started_at) return null;
        var startMs = new Date(m.started_at).getTime();
        if (isNaN(startMs)) return null;
        var endMs;
        if (m.status === 'termine' && m.finished_at) {
            endMs = new Date(m.finished_at).getTime();
        } else if (m.status === 'en_cours') {
            endMs = Date.now();
        } else {
            return null;
        }
        return Math.max(0, Math.round((endMs - startMs) / 1000));
    }

    function formatDureeMmSs(sec) {
        if (sec == null) return '';
        var m = Math.floor(sec / 60);
        var s = sec % 60;
        return m + ' min ' + (s < 10 ? '0' + s : s) + ' s';
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // Détermine si on peut sans risque échanger l'ordre de 2 matchs.
    // On refuse si l'un des 2 matchs a des dépendants (matchs qui référencent son ordre via
    // source_ordre + source_type), sinon on casserait les liens GM/PM du format croisé.
    function aDesDependants(match) {
        return matchs.some(function (mm) {
            if (mm.poule_id !== match.poule_id) return false;
            if (mm.equipe_a_source_ordre === match.ordre &&
                (mm.equipe_a_source_type === 'gagnant' || mm.equipe_a_source_type === 'perdant')) return true;
            if (mm.equipe_b_source_ordre === match.ordre &&
                (mm.equipe_b_source_type === 'gagnant' || mm.equipe_b_source_type === 'perdant')) return true;
            return false;
        });
    }

    // Swap l'ordre de 2 matchs (drag & drop dans une même poule, phase 'poule' uniquement).
    async function swapMatchsOrdre(idA, idB) {
        if (guardReadOnly()) return;
        var mA = matchs.find(function (m) { return m.id === idA; });
        var mB = matchs.find(function (m) { return m.id === idB; });
        if (!mA || !mB) return;
        if (mA.id === mB.id) return;
        // Refus si l'un des 2 matchs a des dépendants : on casserait les liens GM/PM
        if (aDesDependants(mA) || aDesDependants(mB)) {
            showToast('Impossible de réordonner : un des matchs a des dépendants (format croisé).', 'error');
            return;
        }
        // Échange en 2 étapes (contrainte unique éventuelle sur (poule_id, ordre) → on passe par un ordre temporaire)
        var ordreA = mA.ordre;
        var ordreB = mB.ordre;
        var tmpOrdre = -1 - Math.floor(Math.random() * 100000);
        var r1 = await supa.from('matchs').update({ ordre: tmpOrdre, updated_at: new Date().toISOString() }).eq('id', mA.id);
        if (r1.error) { showToast('Erreur étape 1 : ' + r1.error.message, 'error'); return; }
        var r2 = await supa.from('matchs').update({ ordre: ordreA, updated_at: new Date().toISOString() }).eq('id', mB.id);
        if (r2.error) {
            // Tentative de restauration de mA
            await supa.from('matchs').update({ ordre: ordreA, updated_at: new Date().toISOString() }).eq('id', mA.id);
            showToast('Erreur étape 2 : ' + r2.error.message, 'error');
            return;
        }
        var r3 = await supa.from('matchs').update({ ordre: ordreB, updated_at: new Date().toISOString() }).eq('id', mA.id);
        if (r3.error) {
            await supa.from('matchs').update({ ordre: ordreB, updated_at: new Date().toISOString() }).eq('id', mB.id);
            await supa.from('matchs').update({ ordre: ordreA, updated_at: new Date().toISOString() }).eq('id', mA.id);
            showToast('Erreur étape 3 : ' + r3.error.message, 'error');
            return;
        }
        // Maj cache local
        var iA = matchs.findIndex(function (m) { return m.id === idA; });
        var iB = matchs.findIndex(function (m) { return m.id === idB; });
        if (iA >= 0) matchs[iA].ordre = ordreB;
        if (iB >= 0) matchs[iB].ordre = ordreA;
        render();
        showToast('Ordre des matchs modifié', 'ok');
    }

    function makeMatchCardDraggable(card, m) {
        // On rend les matchs de phase 'poule' draggables (pas la phase finale qui a sa propre logique).
        if (m.phase !== 'poule') return;
        if (m.status === 'termine') return; // Pas de réordonnancement des matchs déjà joués
        card.setAttribute('draggable', 'true');
        card.classList.add('match-item--draggable');
        card.dataset.matchId = m.id;
        card.dataset.pouleId = m.poule_id;

        card.addEventListener('dragstart', function (e) {
            // Ne pas drag si on a cliqué dans un input/select/button (sinon on perd la saisie)
            var target = e.target;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'BUTTON' || target.tagName === 'OPTION')) {
                e.preventDefault();
                return;
            }
            e.dataTransfer.setData('text/plain', JSON.stringify({ matchId: m.id, pouleId: m.poule_id }));
            e.dataTransfer.effectAllowed = 'move';
            card.classList.add('dragging');
        });
        card.addEventListener('dragend', function () { card.classList.remove('dragging'); });
        card.addEventListener('dragover', function (e) {
            // On accepte le drop seulement si c'est un match de la même poule
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            card.classList.add('drop-target');
        });
        card.addEventListener('dragleave', function () { card.classList.remove('drop-target'); });
        card.addEventListener('drop', function (e) {
            e.preventDefault();
            card.classList.remove('drop-target');
            var data;
            try { data = JSON.parse(e.dataTransfer.getData('text/plain')); } catch (err) { return; }
            if (!data || !data.matchId || data.matchId === m.id) return;
            // Refuse si pas même poule
            if (data.pouleId !== m.poule_id) {
                showToast('On ne peut réordonner que dans la même poule', 'error');
                return;
            }
            swapMatchsOrdre(data.matchId, m.id);
        });
    }

    function renderMatchAdmin(m) {
        var eqA = equipes.find(function (e) { return e.id === m.equipe_a_id; });
        var eqB = equipes.find(function (e) { return e.id === m.equipe_b_id; });
        var poule = poules.find(function (p) { return p.id === m.poule_id; });
        var ready = !!(m.equipe_a_id && m.equipe_b_id);
        var fmt = currentTournoi && currentTournoi.format_score;
        var fmtInputs = scoreInputsForFormat(fmt);
        var isFinale = m.phase === 'finale';

        // Pointage : un match à venir dont les 4 joueurs sont là peut partir.
        var absents = (ready && m.status === 'en_attente') ? absentsEquipe(eqA).concat(absentsEquipe(eqB)) : null;
        var card = el('div', { class: 'match-item match-item--' + m.status + (ready ? '' : ' match-item--pending-dep')
            + (absents && absents.length === 0 ? ' match-item--prets' : '') });
        // Rendre la carte draggable pour réordonner (uniquement matchs poule non terminés)
        makeMatchCardDraggable(card, m);

        var header = el('div', { class: 'match-header' });
        var retourTag = m.is_retour ? ' · 🔄 retour' : '';
        var dragHandle = m.phase === 'poule' && m.status !== 'termine'
            ? '<span class="match-drag-handle" title="Glisser pour réordonner">⋮⋮</span> ' : '';
        // Sur un tableau de 16, « Match 5 » ne dit pas s'il s'agit d'un 16e ou
        // d'une demie. Le nom du tour est plus parlant, pour le JA comme pour
        // le public, et il remplace alors le numéro.
        var tour = (isFinale && isConfigTableau16() && window.TournoiTableau16)
            ? window.TournoiTableau16.libelleTour(m.ordre) : null;
        // Heure théorique du créneau, quand le tournoi en a une. Un match déjà
        // joué n'en a plus besoin : c'est son vrai horaire qui compte.
        var heure = (m.status === 'en_attente') ? heureEstimee(m) : null;
        var metaText = (poule ? poule.nom + ' · ' : '')
            + (heure ? '🕐 ' + heure + ' · ' : '')
            + (isFinale && !tour ? bracketLabel(m.bracket) + ' · ' : '')
            + (tour || 'Match ' + (m.ordre + 1))
            + retourTag + ' · ' + statusLabel(m.status)
            + (ready ? '' : ' · ⏸ en attente d\'un match parent');
        var metaSpan = el('span', { class: 'match-meta', html: dragHandle + escapeHtml(metaText) });
        header.appendChild(metaSpan);
        if (absents) {
            header.appendChild(absents.length === 0
                ? el('span', { class: 'match-presence match-presence--ok', title: 'Les 4 joueurs sont pointés présents' }, '✅ Prêt à lancer')
                : el('span', { class: 'match-presence', title: 'Pas encore pointés : ' + absents.join(', ') },
                    '⏳ Manque ' + absents.length + ' : ' + absents.join(', ')));
        }

        // Match gagné sans avoir été joué : on le signale, sinon l'absence de score intrigue.
        if (m.issue === 'wo' || m.issue === 'disqualification') {
            header.appendChild(el('span', {
                class: 'match-issue-badge',
                title: m.issue === 'wo'
                    ? 'Victoire par forfait — le perdant ne s\'est pas présenté'
                    : 'Victoire par disqualification de l\'adversaire'
            }, m.issue === 'wo' ? 'WO' : 'DISQ.'));
        }

        // Durée du match (chrono live si en cours, durée totale si terminé)
        var dureeSec = dureeMatchSecondes(m);
        if (dureeSec != null) {
            var dureeClass = m.status === 'en_cours' ? 'match-duree match-duree--live' : 'match-duree';
            header.appendChild(el('span', { class: dureeClass, 'data-match': m.id, 'data-start': m.started_at }, '⏱ ' + formatDureeMmSs(dureeSec)));
        }
        // Rappel du format directement dans la carte du match
        header.appendChild(el('span', { class: 'match-format-tag' }, '🎾 ' + formatShortLabel(fmt) + (currentTournoi && currentTournoi.no_ad ? ' · No-ad' : '')));

        // Dropdown terrain (modifiable sur tous les matchs)
        var nbT = currentTournoi.nb_terrains || 1;
        var terrainSel = el('select', {
            class: 'tournoi-input tournoi-input--mini match-terrain-select',
            title: 'Changer le terrain',
            onchange: function (e) { updateMatchTerrain(m.id, e.target.value); }
        });
        terrainSel.appendChild(el('option', { value: '' }, '🏟️ –'));
        for (var t = 1; t <= nbT; t++) {
            var opt = el('option', { value: t }, '🏟️ T' + t);
            if (m.terrain === t) opt.selected = true;
            terrainSel.appendChild(opt);
        }
        header.appendChild(terrainSel);
        card.appendChild(header);

        var body = el('div', { class: 'match-body' });
        var spanA = el('span', { class: 'match-equipe' + (eqA ? '' : ' match-equipe--placeholder') }, equipeLabelNode(m, 'a'));
        // Drag activé si le match n'a pas démarré (refusé sinon par swapEquipesEntreMatchs)
        if (m.status === 'en_attente') makeMatchEquipeDraggable(spanA, m.id, 'a');
        body.appendChild(spanA);

        // Si terminé : affiche le score, sinon inputs
        if (m.status === 'en_cours' || m.status === 'termine') {
            var scoreInputs = el('div', { class: 'match-score-inputs' });
            if (fmtInputs.libre) {
                // Champ texte unique par équipe
                scoreInputs.appendChild(el('input', {
                    type: 'text', id: 'score-a-' + m.id,
                    value: m.score_a || '',
                    class: 'tournoi-input score-input', placeholder: 'Score A'
                }));
                scoreInputs.appendChild(el('span', { class: 'match-vs' }, '–'));
                scoreInputs.appendChild(el('input', {
                    type: 'text', id: 'score-b-' + m.id,
                    value: m.score_b || '',
                    class: 'tournoi-input score-input', placeholder: 'Score B'
                }));
            } else {
                // N paires d'inputs, une par set/manche
                var splitter = /[\s,/;]+/;
                var aArr = (m.score_a || '').trim().split(splitter).filter(Boolean);
                var bArr = (m.score_b || '').trim().split(splitter).filter(Boolean);
                var grid = el('div', { class: 'sets-grid', 'data-match': m.id, 'data-nb': fmtInputs.nbSets });
                for (var i = 0; i < fmtInputs.nbSets; i++) {
                    var col = el('div', { class: 'set-col' });
                    col.appendChild(el('span', { class: 'set-label' }, fmtInputs.labels[i]));
                    var pair = el('div', { class: 'set-pair' });
                    pair.appendChild(el('input', {
                        type: 'number', min: '0',
                        class: 'tournoi-input score-input score-input--set set-input-a',
                        'data-idx': i,
                        value: aArr[i] || '',
                        placeholder: '–'
                    }));
                    pair.appendChild(el('span', { class: 'set-sep' }, '–'));
                    pair.appendChild(el('input', {
                        type: 'number', min: '0',
                        class: 'tournoi-input score-input score-input--set set-input-b',
                        'data-idx': i,
                        value: bArr[i] || '',
                        placeholder: '–'
                    }));
                    col.appendChild(pair);
                    grid.appendChild(col);
                }
                scoreInputs.appendChild(grid);
            }
            body.appendChild(scoreInputs);
        } else {
            body.appendChild(el('span', { class: 'match-vs' }, 'vs'));
        }

        var spanB = el('span', { class: 'match-equipe' + (eqB ? '' : ' match-equipe--placeholder') }, equipeLabelNode(m, 'b'));
        if (m.status === 'en_attente') makeMatchEquipeDraggable(spanB, m.id, 'b');
        body.appendChild(spanB);
        card.appendChild(body);

        // Actions
        var actions = el('div', { class: 'match-actions' });

        if (m.status === 'en_attente') {
            if (ready) {
                // Repos réglementaire : visible avant de lancer, pas seulement en alerte.
                var repos = controlerRepos(m);
                if (!repos.ok) {
                    var attente = Math.max.apply(null, repos.equipes.map(function (e) { return e.du - e.ecoule; }));
                    actions.appendChild(el('span', {
                        class: 'repos-alerte',
                        title: repos.equipes.map(function (e) {
                            return e.nom + ' : ' + e.ecoule + '/' + e.du + ' min';
                        }).join('\n')
                    }, '⏳ repos : encore ' + attente + ' min'));
                }
                actions.appendChild(el('button', { class: 'btn-live btn-live--primary btn-live--small', onclick: function () { startMatch(m.id); } }, '▶ Démarrer'));
            } else {
                actions.appendChild(el('span', { class: 'match-dep-hint' }, '⏳ équipes pas encore déterminées'));
            }
        } else if (m.status === 'en_cours' || m.status === 'termine') {
            // Vainqueur select
            var vSelect = el('select', { id: 'vainqueur-' + m.id, class: 'tournoi-input tournoi-input--mini' });
            vSelect.appendChild(el('option', { value: '' }, '— Vainqueur —'));
            if (eqA) {
                var optA = el('option', { value: eqA.id }, eqA.nom);
                if (m.vainqueur_id === eqA.id) optA.selected = true;
                vSelect.appendChild(optA);
            }
            if (eqB) {
                var optB = el('option', { value: eqB.id }, eqB.nom);
                if (m.vainqueur_id === eqB.id) optB.selected = true;
                vSelect.appendChild(optB);
            }
            actions.appendChild(vSelect);

            actions.appendChild(el('button', { class: 'btn-live btn-live--primary btn-live--small', onclick: function () { saveScore(m.id); } }, '💾 Valider'));
            // Défaites sans score : choisir le vainqueur dans le select, puis cliquer.
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                title: 'Victoire par forfait : le perdant ne s\'est pas présenté (barème FFT : -2 pts)',
                onclick: function () { saveIssue(m.id, 'wo'); }
            }, 'WO'));
            actions.appendChild(el('button', {
                class: 'btn-live btn-live--outline btn-live--small',
                title: 'Victoire par disqualification de l\'adversaire (barème FFT : -1 pt)',
                onclick: function () { saveIssue(m.id, 'disqualification'); }
            }, 'Disq.'));
            actions.appendChild(el('button', { class: 'btn-live btn-live--outline btn-live--small', onclick: function () { resetMatch(m.id); } }, '↺'));
        }

        card.appendChild(actions);
        return card;
    }

    function statusLabel(s) {
        if (s === 'en_attente') return '⏳ À jouer';
        if (s === 'en_cours') return '🔴 En cours';
        if (s === 'termine') return '✅ Terminé';
        return s;
    }

    // Tick chrono : rafraîchit les <span> .match-duree--live toutes les secondes
    // sans déclencher un re-render complet (qui perdrait la saisie en cours).
    setInterval(function () {
        var spans = document.querySelectorAll('.match-duree--live[data-start]');
        for (var i = 0; i < spans.length; i++) {
            var span = spans[i];
            var startStr = span.getAttribute('data-start');
            if (!startStr) continue;
            var startMs = new Date(startStr).getTime();
            if (isNaN(startMs)) continue;
            var sec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
            span.textContent = '⏱ ' + formatDureeMmSs(sec);
        }
    }, 1000);

    // ===== Export =====

    // init() est appelé deux fois au démarrage (connexion, puis restauration de l'onglet).
    // Un second rendu juste après le premier effaçait la saisie en cours : on partage le
    // chargement en cours, et on ne recharge pas si le dernier date de moins de 3 s.
    var chargementEnCours = null, dernierChargement = 0;
    function initUnique() {
        if (chargementEnCours) return chargementEnCours;
        if (Date.now() - dernierChargement < 3000) return Promise.resolve();
        els = {};
        chargementEnCours = loadActiveTournoi().finally(function () {
            chargementEnCours = null;
            dernierChargement = Date.now();
        });
        return chargementEnCours;
    }

    window.TournoiAdmin = {
        init: initUnique,
        reload: loadActiveTournoi
    };
})();
