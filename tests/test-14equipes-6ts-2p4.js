// Format 14 équipes : 6 TS exemptées + 2 poules de 4 (demande du 15/12/2026).
// Joue des tournois complets avec les vraies fonctions de l'admin : squelette,
// propagation des rangs de poule, tours suivants, classement final.
var fs = require('fs');
var T = require('../js/tournoi-tirage.js');
var src = fs.readFileSync('../js/tournoi-admin.js', 'utf8');
var ko = 0;
function check(n, c) { console.log((c ? '  ok   ' : '  FAIL ') + n); if (!c) ko++; }
function extraire(nom) {
    var m = new RegExp('\\n    (async )?function ' + nom + '\\([\\s\\S]*?\\n    \\}').exec(src);
    if (!m) throw new Error('introuvable : ' + nom);
    return m[0];
}
function table(nom) { return new RegExp('\\n    var ' + nom + ' = \\[[\\s\\S]*?\\n    \\];').exec(src)[0]; }

// 14 équipes, E01 la plus forte ; les 6 premières hors poule, le reste en serpentin.
function admin() {
    var eqs = [];
    for (var i = 1; i <= 14; i++) {
        eqs.push({ id: 'E' + (i < 10 ? '0' : '') + i, nom: 'N' + i, points_j1: i * 10, points_j2: 0,
                   poule_id: i <= 6 ? null : ['A', 'B', 'B', 'A'][(i - 7) % 4] });
    }
    var base = [], n = 0;
    var supa = { from: function () { return {
        insert: function (l) { return { select: async function () {
            var d = l.map(function (m) { var x = Object.assign({ id: 'm' + (n++), created_at: 'T0' }, m); base.push(x); return Object.assign({}, x); });
            return { data: d };
        } }; },
        update: function (patch) { return { eq: function (c, id) { return { select: function () { return { single: async function () {
            return { data: Object.assign({}, Object.assign(base.find(function (x) { return x.id === id; }), patch)) };
        } }; } }; } }; }
    }; } };
    var corps = 'var poules = [{ id: "B", ordre: 1, nom: "Poule B" }, { id: "A", ordre: 0, nom: "Poule A" }], matchs = [], BRACKETS_3P3 = [];'
        + 'var currentTournoi = { id: "T", nb_terrains: 3, homologue: true, mode_classement: "fft" };'
        + 'function showToast(t, k) { if (k === "error") throw new Error(t); }'
        + 'function trierParStats(l) { return l; } function equipeAffichage(e) { return e.nom; }'
        + 'function classementBracketTriangulaire() { return []; }'
        + 'function computeClassement(p) { var v = {}; equipes.forEach(function (e) { if (e.poule_id === p) v[e.id] = 0; });'
        + ' matchs.forEach(function (m) { if (m.poule_id === p && m.vainqueur_id) v[m.vainqueur_id]++; });'
        + ' return Object.keys(v).sort(function (a, b) { return v[b] - v[a] || (a < b ? -1 : 1); }).map(function (i) { return { id: i }; }); }'
        + 'function classementGlobal() { var r = []; poules.forEach(function (p) { computeClassement(p.id).forEach(function (c, i) { r.push({ equipe_id: c.id, rang: i + 1 }); }); }); return r; }'
        + (src.match(/\n    function isConfig\w+\(\) \{[\s\S]*?\n    \}/g) || []).join('\n')
        + table('BAS_6TS_2P4')
        + ['equipePoids', 'comparerForce', 'trierParForce', 'tetesDeSerie', 'tsHorsPoule', 'entrants6ts2p4', 'poser6ts2p4', 'propagateRangPoule',
           'calculerTourSuivant', 'bracketTourComplet', 'bracketEstFini', 'computeClassementFinal'].map(extraire).join('\n')
        + '\nreturn { entrants: entrants6ts2p4, poser: poser6ts2p4, propager: propagateRangPoule, complet: bracketTourComplet, suivant: calculerTourSuivant,'
        + ' classement: computeClassementFinal, ts: tetesDeSerie, applicable: isConfig6ts2p4, matchs: function () { return matchs; } };';
    var a = new Function('supa', 'equipes', corps)(supa, eqs);
    a.eqs = eqs; a.base = base; a.supa = supa;
    return a;
}

// Tirage réel, puis ordre des entrants du haut vers le bas du tableau.
function tirer(a, graine) {
    var plan = T.preparerTirageTableau({ equipes: a.entrants().map(function (e) { return { id: e.id, nom: e.libelle || e.nom }; }), taille: 8, nbTS: 4, seed: graine });
    var o = new Array(8);
    Object.keys(plan.positions).forEach(function (id) { o[plan.positions[id]] = id; });
    return { ordre8: o, etapes: plan.etapes };
}

async function jouer(gagne, graine) {
    var a = admin(), r = { a: a, joues: {}, vides: 0 };
    var liste = a.matchs();
    ['A', 'B'].forEach(function (p) {
        var ids = a.eqs.filter(function (e) { return e.poule_id === p; }).map(function (e) { return e.id; });
        ids.forEach(function (x, i) { ids.slice(i + 1).forEach(function (y) {
            liste.push({ id: p + x + y, phase: 'poule', poule_id: p, status: 'en_attente', equipe_a_id: x, equipe_b_id: y });
        }); });
    });
    r.tirage = tirer(a, graine);
    await a.poser(r.tirage.ordre8);
    r.pose = a.base.map(function (m) { return Object.assign({}, m); });
    var fini = async function (m) {
        if (!m.equipe_a_id || !m.equipe_b_id || m.equipe_a_id === m.equipe_b_id) { r.vides++; return; }
        [m.equipe_a_id, m.equipe_b_id].forEach(function (e) { r.joues[e] = (r.joues[e] || 0) + 1; });
        m.status = 'termine'; m.vainqueur_id = gagne(m.equipe_a_id, m.equipe_b_id);
        Object.assign(a.base.find(function (x) { return x.id === m.id; }) || {}, { status: m.status, vainqueur_id: m.vainqueur_id });
    };
    for (var i = 0; i < 12; i++) { await fini(a.matchs()[i]); await a.propager(); }
    for (var garde = 0; garde < 10; garde++) {
        var reste = a.matchs().filter(function (m) { return m.status !== 'termine'; });
        for (var k = 0; k < reste.length; k++) await fini(reste[k]);
        var brackets = Array.from(new Set(a.matchs().filter(function (m) { return m.phase === 'finale'; }).map(function (m) { return m.bracket; })));
        var ajout = 0;
        for (var b = 0; b < brackets.length; b++) {
            if (!a.complet(brackets[b])) continue;
            var suiv = a.suivant(brackets[b], a.matchs(), function (t) { throw new Error(t); });
            (await a.supa.from('matchs').insert(suiv).select()).data.forEach(function (m) { a.matchs().push(m); ajout++; });
        }
        if (!ajout) break;
    }
    r.finale = a.matchs().filter(function (m) { return m.phase === 'finale'; });
    r.cl = a.classement();
    return r;
}

(async function () {
    console.log('=== Tableau posé ===');
    var r = await jouer(function (x, y) { return x < y ? x : y; }, 3);
    var q = r.pose.filter(function (m) { return m.bracket === 'principal'; });
    check('format reconnu (2 poules de 4 + 6 hors poule)', r.a.applicable());
    check('4 quarts + 3 matchs de classement', q.length === 4 && r.pose.length === 7);
    check('les 8 entrants : TS1 à TS6 et les 1ers de poule',
        r.a.entrants().map(function (e) { return e.libelle || e.id; }).join() === 'E01,E02,E03,E04,E05,E06,1er Poule A,1er Poule B');
    check('2es, 3es et 4es pour les places 9-10, 11-12 et 13-14', r.pose.slice(4).map(function (m) {
        return m.bracket + ':' + m.equipe_a_source_ordre + m.equipe_a_source_poule_id + m.equipe_b_source_ordre + m.equipe_b_source_poule_id;
    }).join(' ') === 'places_9_10:2A2B places_11_12:3A3B places_13_14:4A4B');
    check('TS1 à TS6 = équipes hors poule', r.a.eqs.every(function (e, i) { return r.a.ts()[e.id].rang === i + 1; }));
    check('la meilleure paire gagne toujours : TS1 et TS2 en finale, TS3 et TS4 ensuite',
        r.cl.slice(0, 4).map(function (c) { return c.equipe_id; }).join() === 'E01,E02,E03,E04');

    console.log('\n=== Tirage des quarts (400 graines) ===');
    var d = { bouts: true, ts34: true, reste: true, texte: true }, haut = {}, face1 = {}, face2 = {};
    for (var s = 0; s < 400; s++) {
        var t = tirer(r.a, s), o = t.ordre8;
        if (o[7] !== 'E01' || o[0] !== 'E02') d.bouts = false;
        if ([o[3], o[4]].sort().join() !== 'E03,E04') d.ts34 = false;
        if ([o[1], o[2], o[5], o[6]].sort().join() !== '1er:A,1er:B,E05,E06') d.reste = false;
        t.etapes.forEach(function (e) { if (e.phase === 'ts_tirage' && e.commentaire.indexOf('TS ' + (e.equipe === 'E03' ? 3 : 4)) !== 0) d.texte = false; });
        haut[o[3]] = face1[o[6]] = face2[o[1]] = true;
    }
    check('TS1 toujours tout en bas, TS2 toujours tout en haut', d.bouts);
    check('TS3 et TS4 tirées au sort, une par moitié', d.ts34 && Object.keys(haut).length === 2);
    check('TS5, TS6 et les 1ers de poule sur les 4 places restantes', d.reste);
    check('TS1 et TS2 peuvent tomber sur chacune des 4', Object.keys(face1).length === 4 && Object.keys(face2).length === 4);
    check('le commentaire TV annonce la bonne TS', d.texte);

    console.log('\n=== 300 tournois aux résultats tirés au hasard ===');
    var bons = { nb: true, places: true, vides: true, min: true };
    for (var g = 0; g < 300; g++) {
        var h = T.makeRng(g + 1);
        var x = await jouer(function (p, s) { return h() < 0.5 ? p : s; }, g);
        if (x.finale.length !== 15) bons.nb = false;
        if (x.vides) bons.vides = false;
        if (x.cl.map(function (c) { return c.place; }).join() !== '1,2,3,4,5,6,7,8,9,10,11,12,13,14'
            || new Set(x.cl.map(function (c) { return c.equipe_id; })).size !== 14) bons.places = false;
        if (x.a.eqs.some(function (e) { return x.joues[e.id] < 3; })) bons.min = false;
    }
    check('15 matchs de phase finale (27 avec les poules)', bons.nb);
    check('chaque match a ses 2 équipes au moment d\'être joué', bons.vides);
    check('classement complet de 1 à 14, sans doublon', bons.places);
    check('3 matchs au moins par équipe', bons.min);

    console.log('\n=== Branchements ===');
    check('format au catalogue', /id: 'maison_6ts_2p4'[\s\S]{0,900}compo: \{ poules: \[4, 4\], horsPoule: 6 \}/.test(src));
    check('tirage annulé : la phase finale n\'est pas annoncée générée', src.indexOf('if (await format.squelette() === false) return;') > 0);
    check('places 13-14 sur la feuille imprimée',
        fs.readFileSync('../js/tournoi-print.js', 'utf8').indexOf("addSinglePair('places_13_14', 13, 14)") > 0);
    check('places 13-14 au classement public',
        fs.readFileSync('../js/tournoi-client.js', 'utf8').indexOf("{ key: 'places_13_14', w: 13, l: 14 }") > 0);
    process.exit(ko ? 1 : 0);
})().catch(function (e) { console.error('ECHEC', e); process.exit(1); });
