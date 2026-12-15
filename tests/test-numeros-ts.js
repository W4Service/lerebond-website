// Numéro TS1, TS2… jusqu'à la dernière équipe, à côté des noms (demande du 04/12/2026).
var fs = require('fs');
var C = require('../js/tournoi-classement.js');
var ko = 0;
function check(n, c) { console.log((c ? '  ok   ' : '  FAIL ') + n); if (!c) ko++; }
var ordre = function (l) { return l.map(function (e) { return e.nom + (e.ts || '-'); }).join(' '); };

var fft = C.numeroterTS([{ nom: 'C', points_j1: 100, points_j2: 5 }, { nom: 'A', points_j1: 1, points_j2: 2 },
    { nom: 'Z' }, { nom: 'B', points_j1: 1, points_j2: 2 }], true);
check('FFT : petit poids devant, ex aequo par nom, sans points = sans numéro', ordre(fft) === 'C3 A1 Z- B2');
check('loisir : niveau le plus haut devant', ordre(C.numeroterTS([{ nom: 'A', niveau: 3 }, { nom: 'B', niveau: 8 }], false)) === 'A2 B1');
check('nom affiché', C.nomTS({ ts: 7 }, 'X / Y') === 'TS7 · X / Y' && C.nomTS({}, 'X / Y') === 'X / Y');

// L'admin a son propre calcul : il doit donner les mêmes numéros.
var src = fs.readFileSync('../js/tournoi-admin.js', 'utf8');
var f = function (n) { return new RegExp('\\n    function ' + n + '\\([\\s\\S]*?\\n    \\}').exec(src)[0]; };
var eqs = [];
for (var i = 0; i < 12; i++) eqs.push({ id: 'E' + i, nom: 'N' + i, points_j1: (i * 7) % 12, points_j2: 1 });
var admin = new Function('equipes', 'var poules = [], currentTournoi = { mode_classement: "fft" };'
    + 'function isConfig4ts2p3() { return false; } var isConfig4ts3p3 = isConfig4ts2p3, isConfig4ts2p4 = isConfig4ts2p3, isConfig6ts2p4 = isConfig4ts2p3;'
    + 'function equipeAffichage(e) { return e.nom; }'
    + ['equipePoids', 'comparerForce', 'trierParForce', 'tetesDeSerie'].map(f).join('') + '\nreturn tetesDeSerie();')(eqs);
C.numeroterTS(eqs, true);
check('admin, télé et site : mêmes numéros, pour les 12 équipes',
      eqs.every(function (e) { return admin[e.id] && admin[e.id].rang === e.ts; }));
process.exit(ko ? 1 : 0);
