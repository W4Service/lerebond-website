// Règle valable pour tous les formats (demande du 15/12/2026, Guide FFT III.4) :
// TS 1 toujours sur la dernière ligne du tableau, TS 2 toujours sur la première.
// Exécute les vrais générateurs de quarts de l'admin.
var fs = require('fs');
var T = require('../js/tournoi-tirage.js');
var src = fs.readFileSync('../js/tournoi-admin.js', 'utf8');
var ko = 0;
function check(n, c) { console.log((c ? '  ok   ' : '  FAIL ') + n); if (!c) ko++; }
function f(nom) { return new RegExp('\\n    (async )?function ' + nom + '\\([\\s\\S]*?\\n    \\}').exec(src)[0]; }
function t(nom) { return new RegExp('\\n    var ' + nom + ' = \\[[\\s\\S]*?\\n    \\];').exec(src)[0]; }

var poules = ['A', 'B', 'C'].map(function (p, i) { return { id: p, ordre: i }; });
var ts = [1, 2, 3, 4].map(function (n) { return { id: 'TS' + n }; });
function lancer(corps, n) {
    var base = [];
    var supa = { from: function () { return { insert: function (l) { return { select: async function () { base = l; return { data: l }; } }; } }; } };
    return { r: new Function('TournoiTirage', 'ts', 'poules', 'supa',
        'var currentTournoi = { id: "T", nb_terrains: 3 }, matchs = []; function showToast(x) { throw new Error(x); }'
        + 'function tsHorsPoule() { return ts; } async function propagateRangPoule() {}'
        + 'function computeClassement(p) { return [1, 2, 3, 4].map(function (r) { return { id: p + r }; }); }'
        + 'var pickT = function (i) { return i % 3 + 1; };'
        + f('ts1EnBas') + corps)(T, ts, poules.slice(0, n), supa), base: function () { return base; } };
}
function lignes(quarts) {
    var cote = function (m, s) { return m['equipe_' + s + '_id'] || (m['equipe_' + s + '_source_poule_id'] ? m['equipe_' + s + '_source_poule_id'] + m['equipe_' + s + '_source_ordre'] : m['equipe_' + s + '_source_type']); };
    return quarts.slice(0, 4).map(function (m) { return cote(m, 'a') + '-' + cote(m, 'b'); }).join(' ');
}

(async function () {
    ['2p3', '2p4'].forEach(function (x) {
        [true, false].forEach(function (places) {
            var q = lancer(t('QUARTS_4TS_' + x.toUpperCase()) + f('buildQuarts4ts' + x)
                + '\nreturn buildQuarts4ts' + x + '(ts, poules, ' + places + ', pickT);', 2).r;
            check('4 TS + ' + x + (places ? ' avant' : ' après') + ' les poules', lignes(q) === 'TS2-A2 TS3-B1 TS4-A1 B2-TS1');
            check('  ordre et terrains inchangés', q.map(function (m) { return m.ordre + ':' + m.terrain; }).join() === '0:1,1:2,2:3,3:1');
        });
    });
    var l = lancer(t('QUARTS_4TS_3P3') + f('genererSquelette4ts3p3') + '\nreturn genererSquelette4ts3p3();', 3);
    await l.r;
    check('4 TS + 3p3', lignes(l.base()) === 'TS2-C1 TS3-B1 TS4-A1 meilleur_2e-TS1');

    var ok = true;
    for (var s = 0; s < 100; s++) {
        var q = lancer(f('placerQualifies') + f('buildQuarts2ts3p4')
            + '\nreturn buildQuarts2ts3p4(ts, ["A1", "A2", "B1", "B2", "C1", "C2"].map(function (i) { return { id: i, poule_id: i[0] }; }), pickT, ' + s + ');', 3).r;
        if (q[0].equipe_a_id !== 'TS2' || q[3].equipe_b_id !== 'TS1') ok = false;
    }
    check('2 TS + 3 poules de 4 (100 tirages)', ok);

    ok = true;
    for (var g = 0; g < 100; g++) {
        var p = T.preparerTirageTableau({ equipes: [1, 2, 3, 4, 5, 6, 7, 8].map(function (n) { return { id: n, nom: 'E' + n }; }), taille: 8, nbTS: 4, seed: g }).positions;
        if (p[1] !== 7 || p[2] !== 0) ok = false;
    }
    check('tirage du tableau de 8 (aussi 7 équipes et 6 TS + 2 poules de 4)', ok);

    // Tableau de 16 : proposition de départ, TS 1 en 16, TS 2 dans l'autre moitié.
    var bloc = /var ordre16 = [\s\S]*?ordre16\.forEach\(.*\n/.exec(src)[0];
    var tries = [], choix = [];
    for (var n = 1; n <= 16; n++) tries.push({ id: n });
    new Function('tries', 'choix', bloc)(tries, choix);
    check('tableau de 16 : TS 1 en position 16, TS 2 en 13, TS 3 et 4 en quarts', choix.slice(12).join() === '2,3,4,1' && new Set(choix).size === 16);
    process.exit(ko ? 1 : 0);
})().catch(function (e) { console.error('ECHEC', e); process.exit(1); });
