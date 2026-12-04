/* ============================================
   TOURNOI TV — vue ultra-simple pour TV / Android TV / Chromecast
   Compatible navigateurs anciens (pas de SDK Supabase, juste HTTP REST)
   ============================================ */
(function () {
    if (!window.REBOND_CONFIG || !window.REBOND_CONFIG.SUPABASE_URL || !window.REBOND_CONFIG.SUPABASE_ANON_KEY) {
        document.body.innerHTML = '<div class="tv-error">Config Supabase manquante.</div>';
        return;
    }

    var API = window.REBOND_CONFIG.SUPABASE_URL + '/rest/v1';
    var KEY = window.REBOND_CONFIG.SUPABASE_ANON_KEY;

    // Petit fetch HTTP via XHR, compatible navigateurs anciens
    function get(path, cb) {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', API + path, true);
        xhr.setRequestHeader('apikey', KEY);
        xhr.setRequestHeader('Authorization', 'Bearer ' + KEY);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4) return;
            if (xhr.status >= 200 && xhr.status < 300) {
                try { cb(null, JSON.parse(xhr.responseText)); }
                catch (e) { cb(e); }
            } else {
                cb(new Error('HTTP ' + xhr.status + ' : ' + xhr.responseText));
            }
        };
        xhr.send();
    }

    // Récupère séquentiellement (parallèle = plus de code, on garde simple)
    function loadAll() {
        get('/tournois?status=eq.actif&order=created_at.desc&limit=1', function (err, tournois) {
            if (err) return showError(err);
            if (!tournois || tournois.length === 0) {
                // Pas de tournoi en cours : l'écran annonce les prochains (au lieu de rester vide).
                document.body.setAttribute('data-etat', 'idle');
                document.body.setAttribute('data-has-live', 'no');
                document.getElementById('t-kicker').textContent = 'Le Rebond · Padel';
                document.getElementById('t-title').textContent = 'Prochains tournois';
                document.getElementById('t-subtitle').textContent = 'Homologués FFT et tournois loisirs · inscrivez votre paire';
                document.getElementById('results-section').style.display = 'none';
                renderIdle();
                return;
            }
            document.body.setAttribute('data-etat', 'actif');
            document.getElementById('t-kicker').textContent = 'Tournoi en cours';
            var tournoi = tournois[0];

            // Tirage au sort : dès qu'un tirage est en cours, la roue prend l'écran.
            // Le règlement veut un tirage « devant témoins » — c'est ici qu'il se montre.
            demarrerTirageTV(tournoi.id);

            get('/poules?tournoi_id=eq.' + tournoi.id + '&order=ordre', function (err, poules) {
                if (err) return showError(err);
                get('/equipes?tournoi_id=eq.' + tournoi.id, function (err, equipes) {
                    if (err) return showError(err);
                    get('/matchs?tournoi_id=eq.' + tournoi.id + '&order=ordre', function (err, matchs) {
                        if (err) return showError(err);
                        // Récupérer aussi les joueurs (pour affichage propre Nom1 / Nom2)
                        get('/joueurs', function (err, joueurs) {
                            // En cas d'erreur (table absente, droits), on continue sans joueurs
                            render(tournoi, poules || [], equipes || [], matchs || [], joueurs || []);
                        });
                    });
                });
            });
        });
    }

    var JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
    var JOURS_LONGS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
    var MOIS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
    var MOIS_LONGS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    function isoJour(d) {
        return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    function dateFr(iso) {
        var p = String(iso || '').split('-');
        if (p.length !== 3) return iso || '';
        var d = new Date(+p[0], +p[1] - 1, +p[2]);
        return JOURS_LONGS[d.getDay()] + ' ' + d.getDate() + ' ' + MOIS_LONGS[d.getMonth()];
    }
    function heureFr(h) {
        if (!h) return '';
        var p = String(h).split(':');
        return parseInt(p[0], 10) + 'h' + (p[1] && p[1] !== '00' ? p[1] : '');
    }

    // === Écran d'attente : prochains tournois du calendrier ===
    var idleCache = null, idleCacheAt = 0, qrFait = false;
    function renderIdle() {
        if (!qrFait && window.QRCode) {
            qrFait = true;
            try {
                new QRCode(document.getElementById('idle-qr'), {
                    text: 'https://le-rebond.fr/tournois/', width: 300, height: 300,
                    colorDark: '#2a030c', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M
                });
            } catch (e) { /* QR facultatif */ }
        }
        // Le calendrier change rarement : relu toutes les 5 minutes au plus.
        if (idleCache && Date.now() - idleCacheAt < 5 * 60 * 1000) return afficherIdle(idleCache);
        get('/tournois_calendrier?date=gte.' + isoJour(new Date()) + '&status=eq.planifie' +
            '&order=date.asc,heure_debut.asc&limit=6' +
            '&select=id,nom,date,heure_debut,categorie,genre,homologue,nb_equipes_max,inscrits,complet,prix_par_joueur',
        function (err, rows) {
            if (err) return showError(err);
            idleCache = rows || []; idleCacheAt = Date.now();
            afficherIdle(idleCache);
        });
    }
    function afficherIdle(rows) {
        var zone = document.getElementById('idle-liste');
        if (!rows.length) {
            zone.innerHTML = '<div class="idle-vide">Le prochain tournoi sera bientôt annoncé.<br>Restez connectés !</div>';
            return;
        }
        var auj = isoJour(new Date());
        var html = '';
        rows.forEach(function (t) {
            var p = String(t.date).split('-');
            var d = new Date(+p[0], +p[1] - 1, +p[2]);
            var meta = [];
            if (t.heure_debut) meta.push((t.date === auj ? "Aujourd'hui · " : '') + heureFr(t.heure_debut));
            if (t.homologue) meta.push('Homologué FFT');
            if (t.prix_par_joueur) meta.push(String(t.prix_par_joueur).replace('.0', '').replace('.', ',') + ' € / joueur');
            var past = '', cls = 'idle-pastille';
            if (t.complet) { past = 'Complet'; cls += ' idle-pastille--complet'; }
            else if (t.nb_equipes_max) {
                var reste = t.nb_equipes_max - (t.inscrits || 0);
                past = reste + ' place' + (reste > 1 ? 's' : '');
                cls += ' idle-pastille--ok';
            }
            html += '<div class="idle-ligne' + (t.date === auj ? ' idle-ligne--auj' : '') + '">' +
                '<div class="idle-date"><span class="j">' + JOURS[d.getDay()] + '</span><span class="n">' + d.getDate() +
                '</span><span class="m">' + MOIS[d.getMonth()] + '</span></div>' +
                '<div class="idle-infos"><div class="idle-nom">' + escape(t.nom || 'Tournoi') + '</div>' +
                '<div class="idle-meta">' + escape(meta.join(' · ')) + '</div></div>' +
                (past ? '<div class="' + cls + '">' + past + '</div>' : '') +
                '</div>';
        });
        zone.innerHTML = html;
    }

    function showError(err) {
        var c = document.getElementById('live-matchs');
        if (c) c.innerHTML = '<div class="tv-error">Erreur : ' + (err.message || err) + '</div>';
    }

    function formatLabel(f) {
        switch (f) {
            case 'format_a': return 'Format A · 3 sets de 6 jeux';
            case 'format_b': return 'Format B · 2 sets de 6 jeux + super TB';
            case 'format_c': return 'Format C · 2 sets de 4 jeux + super TB';
            case 'format_d': return 'Format D · 1 set de 9 jeux';
            case 'format_e': return 'Format E · super TB à 10';
            case '1set_7jeux': return '1 set à 7 jeux';
            case '1set_6jeux': return '1 set à 6 jeux';
            case '1set_5jeux': return '1 set à 5 jeux';
            case '1set_4jeux': return '1 set à 4 jeux';
            case 'americano': return 'Americano';
        }
        return null;
    }

    var FORMAT_HAS_SETS = {
        format_a: true, format_b: true, format_c: true, format_d: true,
        format_e: false,
        '1set_7jeux': true, '1set_6jeux': true, '1set_5jeux': true, '1set_4jeux': true,
        americano: false, libre: false
    };

    function findEq(equipes, id) {
        for (var i = 0; i < equipes.length; i++) if (equipes[i].id === id) return equipes[i];
        return null;
    }
    function findJoueur(joueurs, id) {
        if (!id || !joueurs) return null;
        for (var i = 0; i < joueurs.length; i++) if (joueurs[i].id === id) return joueurs[i];
        return null;
    }
    // Numéro TS devant le nom (posé par TournoiClassement.numeroterTS au chargement).
    function avecTS(e, nom) {
        return (e.ts ? 'TS' + e.ts + ' · ' : '') + nom;
    }
    function eqName(equipes, id) {
        var e = findEq(equipes, id);
        return e ? avecTS(e, e.nom) : '?';
    }
    // Renvoie [ligne1, ligne2] pour l'affichage 2 lignes (utilisé dans les cartes de match).
    // Ligne 1 (gros) = noms de famille J1 / J2. Ligne 2 (petit) = prénoms J1 · J2.
    function eqLines(equipes, joueurs, id) {
        var e = findEq(equipes, id);
        if (!e) return ['?', ''];
        var j1 = findJoueur(joueurs, e.joueur_j1_id);
        var j2 = findJoueur(joueurs, e.joueur_j2_id);
        if (j1 || j2) {
            var n1 = j1 && j1.nom ? j1.nom : (j1 && j1.prenom ? j1.prenom : ((e.nom || '').split('/')[0] || '?'));
            var n2 = j2 && j2.nom ? j2.nom : (j2 && j2.prenom ? j2.prenom : ((e.nom || '').split('/')[1] || '?'));
            var l1 = String(n1).trim() + ' / ' + String(n2).trim();
            var prenoms = [];
            if (j1 && j1.prenom) prenoms.push(j1.prenom);
            if (j2 && j2.prenom) prenoms.push(j2.prenom);
            var l2 = prenoms.join(' · ');
            return [avecTS(e, l1), l2];
        }
        var parts = (e.nom || '').split('/');
        return [
            avecTS(e, (parts[0] || e.nom || '?').trim()),
            (parts[1] || '').trim()
        ];
    }

    // Variante utilisée dans le classement de poule : un prénom par ligne (plus de place).
    // Ligne 1 = prénom J1, ligne 2 = prénom J2.
    function eqLinesCompact(equipes, joueurs, id) {
        var e = findEq(equipes, id);
        if (!e) return ['?', ''];
        var j1 = findJoueur(joueurs, e.joueur_j1_id);
        var j2 = findJoueur(joueurs, e.joueur_j2_id);
        if (j1 || j2) {
            var p1 = j1 && j1.prenom ? j1.prenom : (j1 && j1.nom ? j1.nom : ((e.nom || '').split('/')[0] || '?'));
            var p2 = j2 && j2.prenom ? j2.prenom : (j2 && j2.nom ? j2.nom : ((e.nom || '').split('/')[1] || '?'));
            return [avecTS(e, String(p1).trim()), String(p2).trim()];
        }
        // Fallback : split sur " / "
        var parts = (e.nom || '').split('/');
        return [
            avecTS(e, (parts[0] || e.nom || '?').trim()),
            (parts[1] || '').trim()
        ];
    }
    function manche(raw) {
        if (raw == null) return NaN;
        var m = String(raw).match(/^(\d+)/);
        return m ? parseInt(m[1], 10) : NaN;
    }

    // Classement de poule : délègue à TournoiClassement (source unique partagée
    // avec l'admin et la page joueurs).
    function computeClassement(pouleId, equipes, matchs, hasSets, homologue) {
        var eqs = [];
        for (var i = 0; i < equipes.length; i++) {
            if (equipes[i].poule_id === pouleId) eqs.push({ id: equipes[i].id, nom: equipes[i].nom });
        }
        var ms = [];
        for (var k = 0; k < matchs.length; k++) {
            var m = matchs[k];
            if (m.poule_id === pouleId && m.phase === 'poule' && m.status === 'termine') ms.push(m);
        }
        return TournoiClassement.classerPoule({
            equipes: eqs, matchs: ms,
            compteSets: !!hasSets,
            homologue: !!homologue,
            nomPourId: function (eqId) {
                for (var ei = 0; ei < equipes.length; ei++) {
                    if (equipes[ei].id === eqId) return equipes[ei].nom;
                }
                return null;
            }
        });
    }

    function escape(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // Cherche un match parent dans la liste 'matchs' par poule_id + ordre.
    function trouveMatchParent(matchs, pouleId, ordre) {
        if (pouleId == null || ordre == null) return null;
        for (var i = 0; i < matchs.length; i++) {
            var mm = matchs[i];
            if (mm.phase !== 'poule') continue;
            if (mm.poule_id !== pouleId) continue;
            if (mm.ordre !== ordre) continue;
            return mm;
        }
        return null;
    }

    // Si l'équipe n'est pas encore assignée (placeholder en attente d'un résultat),
    // construit un label parlant. Retourne { line1, line2 } pour qu'on puisse afficher les
    // 2 paires possibles sur 2 lignes (ex: "Marc/Paul ou", "Jean/Luc").
    function placeholderForSide(m, side, poules, matchs, equipes, joueurs) {
        var srcType = side === 'a' ? m.equipe_a_source_type : m.equipe_b_source_type;
        var srcOrdre = side === 'a' ? m.equipe_a_source_ordre : m.equipe_b_source_ordre;
        var srcPouleId = side === 'a' ? m.equipe_a_source_poule_id : m.equipe_b_source_poule_id;
        if (!srcType) return null;

        // gagnant/perdant : on cherche le match parent et on affiche les 2 équipes
        if (srcType === 'gagnant' || srcType === 'perdant') {
            var parent = trouveMatchParent(matchs || [], m.poule_id, srcOrdre);
            if (parent && parent.equipe_a_id && parent.equipe_b_id) {
                var l_a = eqLines(equipes, joueurs, parent.equipe_a_id);
                var l_b = eqLines(equipes, joueurs, parent.equipe_b_id);
                // Format compact : 2 lignes avec "ou" entre
                return {
                    line1: l_a[0] + ' ou',
                    line2: l_b[0],
                    type: srcType  // pour distinguer en CSS si besoin
                };
            }
            // Fallback : pas de match parent ou pas d'équipes → label texte
            var prefix = (srcType === 'gagnant') ? 'Gagnant M' : 'Perdant M';
            return { line1: prefix + ((srcOrdre || 0) + 1), line2: '', type: srcType };
        }

        if (srcType === 'rang_poule') {
            var rangs = { 1: '1er', 2: '2e', 3: '3e', 4: '4e', 5: '5e' };
            var nomP = '?';
            if (srcPouleId) {
                for (var i = 0; i < poules.length; i++) if (poules[i].id === srcPouleId) { nomP = poules[i].nom; break; }
            }
            return { line1: (rangs[srcOrdre] || (srcOrdre + 'e')) + ' ' + nomP, line2: '', type: srcType };
        }
        if (srcType === 'meilleur_2e') return { line1: 'Meilleur 2e', line2: '', type: srcType };
        if (srcType === 'autres_2es') return { line1: 'Autre 2e', line2: '', type: srcType };
        return null;
    }

    function renderEquipeLines(equipes, joueurs, m, side, poules, matchs) {
        var id = side === 'a' ? m.equipe_a_id : m.equipe_b_id;
        var clsExtra = '';
        // Marquer le gagnant en vert si match terminé
        if (m && m.status === 'termine' && m.vainqueur_id === id) clsExtra = ' tv-eq-winner';

        // Si pas d'équipe assignée, on tente d'afficher un placeholder parlant
        if (!id) {
            var ph = placeholderForSide(m, side, poules || [], matchs || [], equipes, joueurs);
            if (ph) {
                var ll1 = '<span class="tv-eq-line tv-eq-line--1">' + escape(ph.line1) + '</span>';
                var ll2 = ph.line2 ? '<span class="tv-eq-line tv-eq-line--2">' + escape(ph.line2) + '</span>' : '';
                return '<div class="tv-match-equipe tv-eq-' + side + ' tv-eq-placeholder">' + ll1 + ll2 + '</div>';
            }
            return '<div class="tv-match-equipe tv-eq-' + side + ' tv-eq-placeholder">' +
                '<span class="tv-eq-line tv-eq-line--1">?</span>' +
                '</div>';
        }

        var lines = eqLines(equipes, joueurs, id);
        var l1 = '<span class="tv-eq-line tv-eq-line--1">' + escape(lines[0]) + '</span>';
        var l2 = lines[1] ? '<span class="tv-eq-line tv-eq-line--2">' + escape(lines[1]) + '</span>' : '';
        return '<div class="tv-match-equipe tv-eq-' + side + clsExtra + '">' + l1 + l2 + '</div>';
    }

    function renderMatchCard(m, poules, equipes, joueurs, opts, matchs) {
        opts = opts || {};
        var poule = null;
        for (var pi = 0; pi < poules.length; pi++) if (poules[pi].id === m.poule_id) { poule = poules[pi]; break; }
        var meta = (poule ? poule.nom + ' · ' : '') + (m.terrain ? 'Terrain ' + m.terrain : '');
        if (opts.bracket) meta = (opts.bracket + ' · ') + meta;
        var scoreLine = '';
        if (m.status === 'en_cours' || m.status === 'termine') {
            scoreLine = '<div class="tv-match-score">' + escape(m.score_a || '–') + ' : ' + escape(m.score_b || '–') + '</div>';
        } else {
            scoreLine = '<div class="tv-match-score tv-match-score--vs">vs</div>';
        }
        var cls = 'tv-match';
        if (m.status === 'en_attente') cls += ' tv-match--upcoming';
        else if (m.status === 'termine') cls += ' tv-match--done';
        return '<div class="' + cls + '">' +
            '<div class="tv-match-meta">' + escape(meta) + '</div>' +
            '<div class="tv-match-body">' +
                renderEquipeLines(equipes, joueurs, m, 'a', poules, matchs) +
                scoreLine +
                renderEquipeLines(equipes, joueurs, m, 'b', poules, matchs) +
            '</div></div>';
    }

    function bracketLabel(b) {
        if (b === 'principal') return '🏆 Principal';
        if (b === 'classement_or') return '🥇 Poule Or · 1-3';
        if (b === 'classement_argent') return '🥈 Poule Argent · 4-6';
        if (b === 'classement_bronze') return '🥉 Poule Bronze · 7-9';
        if (b === 'tableau_b') return '🥈 Tableau B · 5-8';
        if (b === 'rang_2') return '🥈 Places 5-7';
        if (b === 'rang_3') return '🥉 Places 8-10';
        if (b === 'rang_4') return 'Places 11-13';
        if (b === 'consolation_5_8') return '🎾 Consolation · 5-8';
        if (b === 'consolation_9_12') return '🎾 Classement · 9-12';
        if (b === 'consolation_13_16') return '🎾 Classement · 13-16';
        if (b === 'places_15_16') return 'Places 15-16';
        if (b === 'places_1_2') return '🏆 Finale · 1-2';
        if (b === 'places_3_4') return 'Match 3ᵉ place';
        if (b === 'places_4_5') return 'Places 4-5';
        if (b === 'places_5_6') return 'Places 5-6';
        if (b === 'places_5_7') return 'Triangulaire · 5-7';
        if (b === 'places_7_8') return 'Places 7-8';
        if (b === 'places_9_10') return 'Places 9-10';
        if (b === 'places_11_12') return 'Places 11-12';
        if (b === 'places_9_11') return 'Triangulaire 3es · 9-11';
        if (b === 'places_12_14') return 'Triangulaire 4es · 12-14';
        if (b === 'places_13_14') return 'Places 13-14';
        return b || '';
    }

    function renderPoulesGrid(poules, equipes, matchs, joueurs, hasSets, homologue) {
        var poulesHtml = '';
        if (poules.length === 0) {
            return '<div class="tv-empty">Pas de poules</div>';
        }
        for (var pi2 = 0; pi2 < poules.length; pi2++) {
            var p = poules[pi2];
            var clmt = computeClassement(p.id, equipes, matchs, hasSets, homologue);
            var rows = '';
            rows += '<tr>' +
                '<th class="col-pos">#</th>' +
                '<th class="left">Équipe</th>' +
                '<th class="col-mj">MJ</th>' +
                (homologue ? '<th class="col-pts">Pts</th>' : '') +
                '<th class="col-v">V</th>' +
                (hasSets ? '<th class="col-s">±S</th>' : '') +
                (hasSets ? '<th class="col-j">±J</th>' : '') +
                '</tr>';
            for (var ci = 0; ci < clmt.length; ci++) {
                var s = clmt[ci];
                var ds = s.sg - s.sp;
                var dj = s.jg - s.jp;
                // Classement de poule : 1 prénom par ligne (plus de place horizontale)
                var lines = eqLinesCompact(equipes, joueurs, s.id);
                var nomCell = '<span class="tv-eq-line tv-eq-line--1">' + escape(lines[0]) + '</span>';
                if (lines[1]) nomCell += '<span class="tv-eq-line tv-eq-line--2">' + escape(lines[1]) + '</span>';
                rows += '<tr>' +
                    '<td class="pos">' + (s.mj > 0 ? '#' + s.pos : '·') + '</td>' +
                    '<td class="equipe">' + nomCell + '</td>' +
                    '<td class="col-mj">' + s.mj + '</td>' +
                    (homologue ? '<td class="pts col-pts">' + s.pts + '</td>' : '') +
                    '<td class="v col-v">' + s.v + '</td>' +
                    (hasSets ? '<td class="col-s">' + (ds >= 0 ? '+' : '') + ds + '</td>' : '') +
                    (hasSets ? '<td class="col-j">' + (dj >= 0 ? '+' : '') + dj + '</td>' : '') +
                    '</tr>';
            }
            poulesHtml += '<div class="tv-poule">' +
                '<div class="tv-poule-nom">' + escape(p.nom) + (p.terrain ? ' · T' + p.terrain : '') + '</div>' +
                '<table class="tv-poule-table">' + rows + '</table>' +
                '</div>';
        }
        return poulesHtml;
    }

    // Détermine le mode d'affichage TV selon tv_mode + état des matchs
    function determineMode(tournoi, matchs) {
        var force = tournoi.tv_mode || 'auto';
        if (force === 'poule' || force === 'finale') return force;
        // Auto : on bascule en finale dès que tous les matchs de poule sont terminés ET qu'il y a au moins un match finale
        var matchsPoule = matchs.filter(function (m) { return m.phase === 'poule'; });
        var matchsFinale = matchs.filter(function (m) { return m.phase === 'finale'; });
        if (matchsFinale.length > 0) {
            // Un tournoi en tableau direct n'a aucun match de poule : exiger
            // qu'il y en ait de terminés laissait l'écran en mode poule, donc
            // vide. Pas de poule du tout = il n'y a rien à attendre.
            if (matchsPoule.length === 0) return 'finale';
            if (matchsPoule.every(function (m) { return m.status === 'termine'; })) return 'finale';
        }
        return 'poule';
    }

    function render(tournoi, poules, equipes, matchs, joueurs) {
        joueurs = joueurs || [];
        // Garde : un ancien tournoi-classement.js peut rester 10 min en cache sur la télé.
        if (TournoiClassement.numeroterTS) TournoiClassement.numeroterTS(equipes, tournoi.mode_classement === 'fft');
        // Header
        document.getElementById('t-title').textContent = tournoi.nom || 'Tournoi';
        var subParts = [];
        if (tournoi.date) subParts.push(dateFr(tournoi.date));
        var fmt = formatLabel(tournoi.format_score);
        if (fmt) subParts.push('🎾 ' + fmt);
        if (tournoi.no_ad) subParts.push('No-ad');
        document.getElementById('t-subtitle').textContent = subParts.join(' · ');

        var mode = determineMode(tournoi, matchs);
        var hasSets = !!FORMAT_HAS_SETS[tournoi.format_score];

        var enCours = [];
        for (var i = 0; i < matchs.length; i++) if (matchs[i].status === 'en_cours') enCours.push(matchs[i]);
        // Toggle layout selon présence de matchs en cours
        document.body.setAttribute('data-has-live', enCours.length > 0 ? 'yes' : 'no');

        if (mode === 'finale') {
            renderModeFinale(tournoi, poules, equipes, matchs, joueurs, enCours);
        } else {
            renderModePoule(tournoi, poules, equipes, matchs, joueurs, enCours, hasSets);
        }

        // Bandeau "Derniers résultats" en bas (commun aux 2 modes)
        renderDerniersResultats(matchs, poules, equipes, joueurs);
    }

    // === MODE POULE : classement (gauche) + matchs en cours + prochains (droite) ===
    function renderModePoule(tournoi, poules, equipes, matchs, joueurs, enCours, hasSets) {
        document.body.setAttribute('data-mode', 'poule');
        document.body.setAttribute('data-nb-poules', String(poules.length));

        // Section live
        var liveHtml = '';
        if (enCours.length === 0) {
            liveHtml = '<div class="tv-live-empty">Aucun match en cours</div>';
        } else {
            for (var k = 0; k < enCours.length; k++) {
                liveHtml += renderMatchCard(enCours[k], poules, equipes, joueurs, null, matchs);
            }
        }
        document.getElementById('live-matchs').innerHTML = liveHtml;

        // Prochains matchs à lancer (en_attente, avec ou sans équipes assignées — on affiche
        // les placeholders type "Gagnant M1", "PM2", "1er Poule A" pour les matchs avec dépendances).
        // Regroupés par terrain puis entrelacés (round-robin) pour qu'on voie tous les terrains.
        var byTerrain = {};
        for (var p = 0; p < matchs.length; p++) {
            var m = matchs[p];
            if (m.phase !== 'poule') continue;
            if (m.status !== 'en_attente') continue;
            var t = m.terrain || 0;
            (byTerrain[t] = byTerrain[t] || []).push(m);
        }
        var terrainKeys = Object.keys(byTerrain).map(Number).sort(function (a, b) { return a - b; });
        terrainKeys.forEach(function (t) {
            byTerrain[t].sort(function (a, b) { return a.ordre - b.ordre; });
        });
        // Round-robin : 1 match du terrain 1, puis 1 du 2, puis 1 du 3, puis 2e du 1, etc.
        var prochains = [];
        var idx = 0;
        var anyLeft = true;
        while (anyLeft) {
            anyLeft = false;
            for (var ti = 0; ti < terrainKeys.length; ti++) {
                var list = byTerrain[terrainKeys[ti]];
                if (idx < list.length) {
                    prochains.push(list[idx]);
                    anyLeft = true;
                }
            }
            idx++;
        }
        var prochainsHtml = '';
        if (prochains.length === 0) {
            prochainsHtml = '<div class="tv-empty">Tous les matchs sont joués ou en cours</div>';
        } else {
            // Limite plus élevée si pas de match en cours (on a plus de place)
            var maxProchains = enCours.length === 0 ? 8 : 5;
            for (var q = 0; q < Math.min(prochains.length, maxProchains); q++) {
                prochainsHtml += renderMatchCard(prochains[q], poules, equipes, joueurs, null, matchs);
            }
        }
        document.getElementById('upcoming-matchs').innerHTML = prochainsHtml;
        document.body.setAttribute('data-droite', (enCours.length || prochains.length) ? 'oui' : 'non');

        // Classements
        document.getElementById('poules-list').innerHTML = renderPoulesGrid(poules, equipes, matchs, joueurs, hasSets, tournoi.homologue);
        document.getElementById('poules-section-title').textContent = 'Classements de poule';
    }

    // === MODE FINALE : brackets en haut, classement final en bas ===
    function renderModeFinale(tournoi, poules, equipes, matchs, joueurs, enCours) {
        document.body.setAttribute('data-mode', 'finale');

        // En direct
        var liveHtml = '';
        if (enCours.length === 0) {
            liveHtml = '<div class="tv-live-empty">Aucun match en cours</div>';
        } else {
            for (var k = 0; k < enCours.length; k++) {
                var m = enCours[k];
                liveHtml += renderMatchCard(m, poules, equipes, joueurs, { bracket: m.phase === 'finale' ? bracketLabel(m.bracket) : '' }, matchs);
            }
        }
        document.getElementById('live-matchs').innerHTML = liveHtml;

        // Prochains matchs phase finale : entrelacés par terrain pour qu'on voie tous les terrains
        var byTerrainF = {};
        matchs.forEach(function (m) {
            if (m.phase !== 'finale' || m.status !== 'en_attente') return;
            var t = m.terrain || 0;
            (byTerrainF[t] = byTerrainF[t] || []).push(m);
        });
        var terrainKeysF = Object.keys(byTerrainF).map(Number).sort(function (a, b) { return a - b; });
        terrainKeysF.forEach(function (t) {
            byTerrainF[t].sort(function (a, b) { return a.ordre - b.ordre; });
        });
        var prochains = [];
        var idxF = 0;
        var anyLeftF = true;
        while (anyLeftF) {
            anyLeftF = false;
            for (var tiF = 0; tiF < terrainKeysF.length; tiF++) {
                var listF = byTerrainF[terrainKeysF[tiF]];
                if (idxF < listF.length) {
                    prochains.push(listF[idxF]);
                    anyLeftF = true;
                }
            }
            idxF++;
        }
        var prochainsHtml = '';
        if (prochains.length === 0) {
            prochainsHtml = '<div class="tv-empty">Aucun match programmé</div>';
        } else {
            var maxProchains = enCours.length === 0 ? 8 : 5;
            for (var q = 0; q < Math.min(prochains.length, maxProchains); q++) {
                var mp = prochains[q];
                prochainsHtml += renderMatchCard(mp, poules, equipes, joueurs, { bracket: bracketLabel(mp.bracket) }, matchs);
            }
        }
        document.getElementById('upcoming-matchs').innerHTML = prochainsHtml;
        // Rien en cours ni à venir : le tableau prend toute la largeur.
        document.body.setAttribute('data-droite', (enCours.length || prochains.length) ? 'oui' : 'non');

        // Bloc principal : matchs de phase finale groupés par bracket
        document.getElementById('poules-section-title').textContent = 'Tableau final';
        var byBracket = {};
        matchs.forEach(function (m) {
            if (m.phase !== 'finale') return;
            (byBracket[m.bracket] = byBracket[m.bracket] || []).push(m);
        });
        var bracketOrder = function (b) {
            if (b === 'principal') return 0;
            if (b === 'consolation_5_8') return 5;
            if (b === 'consolation_9_12') return 9;
            if (b === 'consolation_13_16') return 13;
            if (b === 'places_13_14') return 13;
            if (b === 'places_15_16') return 15;
            if (b === 'classement_or') return 1;
            if (b === 'classement_argent') return 4;
            if (b === 'classement_bronze') return 7;
            // places_X_Y : on classe sur la première place du match (places_1_2 en tête).
            if (b.indexOf('places_') === 0) {
                var np = parseInt(b.split('_')[1], 10);
                if (!isNaN(np)) return np;
            }
            if (b === 'rang_2') return 5;
            if (b === 'rang_3') return 7;
            if (b === 'rang_4') return 9;
            return 99;
        };
        var keys = Object.keys(byBracket).sort(function (a, b) { return bracketOrder(a) - bracketOrder(b); });
        var html = '';
        keys.forEach(function (bk) {
            var ms = byBracket[bk].slice().sort(function (a, b) { return a.ordre - b.ordre; });
            html += '<div class="tv-bracket">' +
                '<div class="tv-bracket-title">' + escape(bracketLabel(bk)) + '</div>' +
                '<div class="tv-bracket-matchs">';
            ms.forEach(function (m) {
                html += renderMatchCard(m, poules, equipes, joueurs, null, matchs);
            });
            html += '</div></div>';
        });
        document.getElementById('poules-list').innerHTML = html;
    }

    // === Bandeau "Derniers résultats" ===
    function renderDerniersResultats(matchs, poules, equipes, joueurs) {
        var termines = matchs.filter(function (m) {
            return m.status === 'termine' && m.vainqueur_id && m.finished_at;
        });
        // Tri par finished_at décroissant (les plus récents d'abord)
        termines.sort(function (a, b) {
            if (a.finished_at && b.finished_at) {
                return b.finished_at.localeCompare(a.finished_at);
            }
            return b.ordre - a.ordre;
        });
        var section = document.getElementById('results-section');
        if (termines.length === 0) {
            section.style.display = 'none';
            return;
        }
        // Affiche 4 derniers résultats
        var html = '';
        var nb = Math.min(termines.length, 4);
        for (var i = 0; i < nb; i++) {
            html += '<div class="tv-result-card">';
            html += renderMatchCard(termines[i], poules, equipes, joueurs).replace(/^<div class="tv-match[^"]*">/, '').replace(/<\/div>$/, '');
            html += '</div>';
        }
        document.getElementById('results-list').innerHTML = html;
        section.style.display = '';
    }

    // Démarrage
    loadAll();
    // Refresh JS toutes les 10 secondes (sans recharger la page = pas de "flash")
    // En complément du <meta refresh> qui recharge complètement toutes les 60s.
    // === Roue de tirage au sort ===
    var tirageTV = null;
    function demarrerTirageTV(tournoiId) {
        if (!window.TournoiTirageTV) return;          // module absent : on ignore
        var conteneur = document.getElementById('tirage-overlay');
        if (!conteneur) return;
        if (tirageTV) return;                          // déjà démarré
        tirageTV = new window.TournoiTirageTV({
            api: API, key: KEY, conteneur: conteneur
        });
        tirageTV.demarrer(tournoiId);
    }

    setInterval(loadAll, 10000);
})();
