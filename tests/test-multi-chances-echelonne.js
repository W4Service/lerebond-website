// Vue tableau multi-chances sur un tableau à entrées échelonnées (P25 du
// 07/12/2026, 15 équipes) : 6 en 16es, 5 en 8es (dont un 8e sans 16e), 4 en
// quarts. Les tours doivent rester alignés en colonnes même quand une équipe
// entre plus tard, et la finale + petite finale fermer le tableau principal.
var V = require('../js/tournoi-bracket-vue.js');
var ko = 0;
function check(n, c) { console.log((c ? '  ok   ' : '  FAIL ') + n); if (!c) ko++; }

var plan = [
    // ref, bracket, a, b  (['T', n] = équipe d'entrée, ['W'|'L', ref] = vainqueur/perdant)
    ['H1', 'principal', ['T', 1], ['T', 2]], ['H2', 'principal', ['T', 3], ['T', 4]],
    ['H3', 'principal', ['T', 5], ['T', 6]], ['O1', 'principal', ['T', 7], ['T', 8]],
    ['O2', 'principal', ['T', 9], ['W', 'H3']], ['O3', 'principal', ['T', 10], ['W', 'H2']],
    ['O4', 'principal', ['T', 11], ['W', 'H1']], ['Q1', 'principal', ['T', 12], ['W', 'O1']],
    ['Q2', 'principal', ['T', 13], ['W', 'O2']], ['Q3', 'principal', ['T', 14], ['W', 'O3']],
    ['Q4', 'principal', ['T', 15], ['W', 'O4']],
    ['S1', 'principal', ['W', 'Q1'], ['W', 'Q2']], ['S2', 'principal', ['W', 'Q3'], ['W', 'Q4']],
    ['F', 'places_1_2', ['W', 'S1'], ['W', 'S2']], ['P3', 'places_3_4', ['L', 'S1'], ['L', 'S2']],
    ['C5a', 'consolation_5_8', ['L', 'Q1'], ['L', 'Q2']], ['C5b', 'consolation_5_8', ['L', 'Q3'], ['L', 'Q4']],
    ['P5', 'places_5_6', ['W', 'C5a'], ['W', 'C5b']], ['P7', 'places_7_8', ['L', 'C5a'], ['L', 'C5b']],
    ['C9a', 'consolation_9_12', ['L', 'O1'], ['L', 'O2']], ['C9b', 'consolation_9_12', ['L', 'O3'], ['L', 'O4']],
    ['P9', 'places_9_10', ['W', 'C9a'], ['W', 'C9b']], ['P11', 'places_11_12', ['L', 'C9a'], ['L', 'C9b']],
    ['T1', 'places_13_15', ['L', 'H1'], ['L', 'H2']], ['T2', 'places_13_15', ['L', 'H1'], ['L', 'H3']],
    ['T3', 'places_13_15', ['L', 'H2'], ['L', 'H3']]
];
var matchs = plan.map(function (l, i) {
    var m = { id: l[0], phase: 'finale', bracket: l[1], ordre: i, status: 'en_attente', created_at: 'T0' };
    [['a', l[2]], ['b', l[3]]].forEach(function (c) {
        var s = c[1];
        m['equipe_' + c[0] + '_id'] = s[0] === 'T' ? 'E' + s[1] : null;
        m['equipe_' + c[0] + '_source_match_id'] = s[0] === 'T' ? null : s[1];
        m['equipe_' + c[0] + '_source_type'] = s[0] === 'T' ? null : (s[0] === 'W' ? 'gagnant' : 'perdant');
    });
    return m;
});
var ordreBloc = function (b) {
    if (b === 'principal') return 0;
    var n = parseInt(b.split('_')[1], 10);
    return isNaN(n) ? 99 : n;
};

var p = V.planMultiChances(matchs, [], ordreBloc);
var ids = function (ms) { return ms.map(function (m) { return m.id; }).sort().join(','); };
var principal = p.blocs[0];

console.log('Tableau à entrées échelonnées 6 / 5 / 4');
check('le bloc principal vient en premier', principal.bracket === 'principal');
check('finale et petite finale dans le bloc principal',
    !p.blocs.some(function (b) { return b.bracket === 'places_1_2' || b.bracket === 'places_3_4'; }));
check('5 colonnes : 16es, 8es, quarts, demies, finale', principal.colonnes.length === 5);
check('16es seuls dans la 1re colonne', ids(principal.colonnes[0]) === 'H1,H2,H3');
check('les 4 huitièmes ensemble, même celui sans 16e', ids(principal.colonnes[1]) === 'O1,O2,O3,O4');
check('les 4 quarts ensemble', ids(principal.colonnes[2]) === 'Q1,Q2,Q3,Q4');
check('demies', ids(principal.colonnes[3]) === 'S1,S2');
check('finale + petite finale', ids(principal.colonnes[4]) === 'F,P3');
check('consolation 5-8 : demies puis places', p.blocs.some(function (b) {
    return b.bracket === 'consolation_5_8' && b.colonnes.length === 2 && ids(b.colonnes[1]) === 'P5,P7';
}));
check('triangulaire 13-15 sur une seule colonne', p.blocs.some(function (b) {
    return b.bracket === 'places_13_15' && b.colonnes.length === 1 && b.colonnes[0].length === 3;
}));
check('26 matchs numérotés', Object.keys(p.numero).length === 26);

process.exit(ko ? 1 : 0);
