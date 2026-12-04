// Tableau direct de 7 équipes (demande du 04/12/2026) : TS 1 exemptée de quart.
// Joue un tournoi complet avec les vraies fonctions de l'admin (plan des matchs,
// propagation des résultats, classement final) sur une base simulée.
var fs = require('fs');
var T = require('../js/tournoi-tirage.js');
var V = require('../js/tournoi-bracket-vue.js');
var ko = 0;
function check(n, c) { console.log((c ? '  ok   ' : '  FAIL ') + n); if (!c) ko++; }

var src = fs.readFileSync('../js/tournoi-admin.js', 'utf8');
var srcClient = fs.readFileSync('../js/tournoi-client.js', 'utf8');
var srcPrint = fs.readFileSync('../js/tournoi-print.js', 'utf8');
// Fonction déclarée à 4 espaces d'indentation, jusqu'à son accolade fermante.
function extraire(texte, nom) {
    var m = new RegExp('\\n    (async )?function ' + nom + '\\([\\s\\S]*?\\n    \\}').exec(texte);
    if (!m) throw new Error('introuvable : ' + nom);
    return m[0];
}

function eq7() {
    var a = [];
    for (var i = 1; i <= 7; i++) a.push({ id: 'E' + i, nom: 'TS' + i });
    return a;
}

console.log('=== Tirage ===');
var ok = { ts1: true, ts2: true, ts34: true, vide: true, rejeu: true }, posTS3 = {}, quart3 = {};
for (var s = 0; s < 400; s++) {
    var o = { equipes: eq7(), taille: 8, nbTS: 4, seed: s };
    var p = T.preparerTirageTableau(o).positions;
    if (p.E1 !== 7) ok.ts1 = false;
    if (p.E2 !== 0) ok.ts2 = false;
    if ((p.E3 < 4) === (p.E4 < 4)) ok.ts34 = false;
    var pris = Object.keys(p).map(function (k) { return p[k]; }).sort().join('');
    if (pris !== '0123457') ok.vide = false;
    if (!T.verifierTirageTableau(o, p)) ok.rejeu = false;
    posTS3[p.E3] = true;
    Object.keys(p).forEach(function (k) { if (p[k] === 5) quart3[k] = true; });
}
check('TS 1 en bas, sans adversaire (place 6 vide), 7 places distinctes', ok.ts1 && ok.vide);
check('TS 2 à l\'autre bout, TS 3 et 4 une par moitié', ok.ts2 && ok.ts34);
check('TS 3 et les autres équipes vraiment tirées au sort',
      Object.keys(posTS3).length === 2 && Object.keys(quart3).sort().join() === 'E5,E6,E7');
check('un tirage se rejoue avec sa graine', ok.rejeu);

// Admin simulé : `supa` écrit dans le tableau `base`, comme Supabase.
function admin(n) {
    var base = [];
    var supa = { from: function () { return { update: function (patch) { return { eq: function (c, id) {
        var m = base.find(function (x) { return x.id === id; });
        Object.assign(m, patch);
        var r = { then: undefined, select: function () { return { single: async function () { return { data: Object.assign({}, m) }; } }; } };
        return r;
    } }; } }; } };
    var corps = 'var poules = [], matchs = [], currentTournoi = { id: "T", nb_terrains: ' + n + ', homologue: true };'
        + 'var equipes = eqs; var BRACKETS_3P3 = []; function showToast() {} function classementGlobal() { return []; }'
        + 'function trierParStats(l) { return l; } function equipeAffichage(e) { return e.nom; }'
        + 'function classementBracketTriangulaire(ms) { var v = {}; ms.forEach(function (m) { [m.equipe_a_id, m.equipe_b_id].forEach(function (i) { if (i) v[i] = v[i] || 0; }); if (m.vainqueur_id) v[m.vainqueur_id]++; });'
        + ' return Object.keys(v).sort(function (a, b) { return v[b] - v[a]; }).map(function (i) { return { id: i }; }); }'
        + (src.match(/\n    function isConfig\w+\(\) \{[\s\S]*?\n    \}/g) || []).join('\n')
        + ['planTableau7', 'propagateFinale', 'bracketTourComplet', 'bracketEstFini', 'computeClassementFinal'].map(function (f) { return extraire(src, f); }).join('\n')
        + '\nreturn { plan: planTableau7, propager: propagateFinale, complet: bracketTourComplet, classement: computeClassementFinal,'
        + ' poser: function (l) { matchs = l; }, matchs: function () { return matchs; } };';
    var a = new Function('supa', 'eqs', corps)(supa, eq7());
    a.base = base;
    return a;
}

(async function () {
    console.log('\n=== Tournoi complet, la meilleure paire gagne toujours ===');
    var pos = T.preparerTirageTableau({ equipes: eq7(), taille: 8, nbTS: 4, seed: 5 }).positions;
    var ordre8 = new Array(8);
    Object.keys(pos).forEach(function (id) { ordre8[pos[id]] = id; });
    var a = admin(3), n = 0;
    var plan = a.plan(ordre8, 3, function () { return 'm' + (n++); });
    plan.forEach(function (m) { m.created_at = '2026-12-04T13:00:00+00:00'; a.base.push(m); });
    a.poser(plan.map(function (m) { return Object.assign({}, m); }));
    check('10 matchs : 7 au tableau principal, 3 pour les places 5-7',
          plan.length === 10 && plan.filter(function (m) { return m.bracket === 'principal'; }).length === 7);
    check('toutes les lignes ont les mêmes colonnes (insertion groupée)',
          plan.every(function (m) { return Object.keys(m).join() === Object.keys(plan[0]).join(); }));
    check('TS 1 absente des quarts et déjà placée en demie',
          plan.slice(0, 3).every(function (m) { return m.equipe_a_id && m.equipe_b_id && m.equipe_a_id !== 'E1' && m.equipe_b_id !== 'E1'; })
          && plan[4].equipe_b_id === 'E1');
    check('terrains valables avec un seul terrain',
          a.plan(ordre8, 1, function () { return 'x'; }).every(function (m) { return m.terrain === 1; }));

    var joues = {}, genere = false;
    for (var i = 0; i < 10; i++) {
        var m = a.matchs().find(function (x) { return x.ordre === i; });
        if (!m.equipe_a_id || !m.equipe_b_id) { check('match ' + (i + 1) + ' rempli avant d\'être joué', false); break; }
        [m.equipe_a_id, m.equipe_b_id].forEach(function (e) { joues[e] = (joues[e] || 0) + 1; });
        m.status = 'termine';
        m.vainqueur_id = m.equipe_a_id < m.equipe_b_id ? m.equipe_a_id : m.equipe_b_id;
        Object.assign(a.base.find(function (x) { return x.id === m.id; }), { status: m.status, vainqueur_id: m.vainqueur_id });
        await a.propager();
        if (a.complet(m.bracket)) genere = true;
    }
    check('aucun tour en trop n\'est généré', !genere);
    check('3 matchs par équipe, 2 pour la TS 1',
          joues.E1 === 2 && ['E2', 'E3', 'E4', 'E5', 'E6', 'E7'].every(function (e) { return joues[e] === 3; }));
    var cl = a.classement();
    check('classement complet de 1 à 7, sans doublon',
          cl.map(function (x) { return x.place; }).join('') === '1234567'
          && Object.keys(cl.reduce(function (o, x) { o[x.equipe_id] = 1; return o; }, {})).length === 7);
    check('TS 1 et TS 2 en finale', cl[0].equipe_id === 'E1' && cl[1].equipe_id === 'E2');

    console.log('\n=== Autres écrans ===');
    var vue = V.planMultiChances(a.matchs(), [], function (b) { return b === 'principal' ? 0 : 5; });
    check('vue tableau : 3 quarts / 2 demies / finale et petite finale, même une fois joués',
          vue.blocs[0].colonnes.map(function (c) { return c.length; }).join('/') === '3/2/2');
    check('page publique et impression savent lire 3 quarts',
          /nb === 8 \|\| nb === 7/.test(srcClient) && /principal\.length === 7\) principal = principal\.slice\(3\)/.test(srcPrint));

    console.log('\n=== Pointage : saisir un joueur manquant ===');
    function pointage(eq, fiches, reponses) {
        var ecrit = null;
        var f = new Function('eq', 'joueurs', 'reponses', 'ecrire',
            'var equipes = [eq]; function guardReadOnly() { return false; } function showToast() {} function render() {}'
            + 'function prompt() { return reponses.shift(); } function rangFFT() { return null; }'
            + 'async function upsertJoueur(n, p) { joueurs.push({ id: "J9", nom: n, prenom: p }); return "J9"; }'
            + 'var supa = { from: function () { return { update: function (p) { ecrire(p); return { eq: function () { return { select: function () { return { single: async function () { return { data: Object.assign({}, eq, p) }; } }; } }; } }; } }; } };'
            + ['findJoueur', 'equipeAffichage', 'nomsJoueurs', 'saisirJoueurManquant'].map(function (x) { return extraire(src, x); }).join('\n')
            + '\nreturn saisirJoueurManquant(eq, "j2", "");');
        return f(eq, fiches, reponses, function (p) { ecrit = p; }).then(function () { return ecrit; });
    }
    var r1 = await pointage({ id: 'A', nom: 'WAGET / ?', joueur_j1_id: 'J1' }, [{ id: 'J1', nom: 'WAGET', prenom: 'N' }], ['Romain', 'NOGENT']);
    check('partenaire ajouté, poids existant gardé', JSON.stringify(r1) === '{"joueur_j2_id":"J9","nom":"WAGET / NOGENT"}');
    var r2 = await pointage({ id: 'B', nom: 'Julie / ?' }, [], ['Marc']);
    check('équipe loisir sans fiche : seul le nom change', JSON.stringify(r2) === '{"nom":"Julie / Marc"}');
    check('annulation : rien n\'est écrit', (await pointage({ id: 'B', nom: 'Julie / ?' }, [], [null])) === null);

    console.log(ko ? '\n' + ko + ' échec(s)' : '\nTout est bon');
    process.exit(ko ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
