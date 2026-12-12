'use strict';
// Simulates a family voting with noisy, individual tastes, and reports how well
// the app recovers the true consensus top 13. Run: node test/sim.js
const R = require('../lib/rank');
function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rng = mulberry(42);
const gauss = () => { let u = 0, v = 0; while (!u) u = rng(); while (!v) v = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

const P = 150, K = 13, VOTERS = +process.argv[2] || 8, PER = +process.argv[3] || 70, RANDOM = process.argv[4] === 'random';
const ids = Array.from({ length: P }, (_, i) => 'p' + i);
const quality = ids.map(() => gauss() * 1.2);                       // shared "objective" appeal
const taste = Array.from({ length: VOTERS }, () => ids.map(() => gauss() * 0.7)); // personal quirks
const util = (v, i) => quality[i] + taste[v][i];
const truth = ids.map((id, i) => ({ id, q: quality[i] })).sort((a, b) => b.q - a.q).slice(0, K).map(x => x.id);

const votes = [], seen = Array.from({ length: VOTERS }, () => new Set()), cnt = Array.from({ length: VOTERS }, () => new Map());
const last = Array(VOTERS).fill(null);
let model = R.buildModel(ids, votes, K, rng);
const report = at => {
  const top = model.rows.slice(0, K).map(r => r.id);
  const hit = top.filter(id => truth.includes(id)).length;
  const sortedQ = [...quality].sort((a, b) => b - a);
  const best = sortedQ.slice(0, K).reduce((s, x) => s + x, 0) / K;
  const got = top.reduce((s, id) => s + quality[+id.slice(1)], 0) / K;
  const avg = quality.reduce((s, x) => s + x, 0) / P;
  const eff = (got - avg) / (best - avg);
  console.log(`perPerson=${(at / VOTERS).toFixed(0).padStart(3)}  exact overlap=${String(hit).padStart(2)}/13  quality captured=${(eff * 100).toFixed(0)}% of the best possible 13`);
};
for (let round = 0; round < PER; round++) {
  for (let v = 0; v < VOTERS; v++) {
    let pair = R.pickPair(model, ids, seen[v], cnt[v], last[v], rng);
    if (RANDOM) { const x = Math.floor(rng() * P); let y; do { y = Math.floor(rng() * P); } while (y === x); pair = [ids[x], ids[y]]; }
    const [a, b] = pair;
    const pa = 1 / (1 + Math.exp(-(util(v, +a.slice(1)) - util(v, +b.slice(1)))));
    const w = rng() < pa ? a : b;
    votes.push({ v: 'v' + v, a, b, w });
    seen[v].add(a < b ? a + '|' + b : b + '|' + a);
    for (const id of pair) cnt[v].set(id, 1 + (cnt[v].get(id) || 0));
    last[v] = pair;
  }
  if ((round + 1) % 10 === 0 || round === 0 || round === 4) { model = R.buildModel(ids, votes, K, rng); if (round > 0) report(votes.length); }
  else if (round % 2 === 0) model = R.buildModel(ids, votes, K, rng);
}
