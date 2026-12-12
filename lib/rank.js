'use strict';
// Ranking engine: Bradley-Terry model fitted over everyone's votes, with
// per-voter weighting, uncertainty estimates, and adaptive pair selection.
// Pure functions, no I/O, so it can be simulated and tested.

const PRIOR_GAMES = 1.0; // virtual games vs. an "average" photo; shrinks photos with little data

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// votes: [{v, a, b, w}]  w === a | b | null (null = tie / can't decide)
// Skipped votes must be filtered out by the caller.
function voterWeights(votes) {
  const counts = new Map();
  for (const x of votes) counts.set(x.v, (counts.get(x.v) || 0) + 1);
  const ref = Math.max(30, median([...counts.values()]));
  const w = new Map();
  for (const [v, n] of counts) w.set(v, Math.min(1, Math.max(0.25, ref / n)));
  return w;
}

function fit(ids, votes, weights) {
  const N = ids.length;
  const idx = new Map(ids.map((id, i) => [id, i]));
  const nij = new Float64Array(N * N); // weighted games between i and j
  const win = new Float64Array(N);      // weighted wins (tie = 0.5 each)
  const appear = new Int32Array(N);     // raw appearances
  for (const x of votes) {
    const i = idx.get(x.a), j = idx.get(x.b);
    if (i === undefined || j === undefined || i === j) continue;
    const w = weights ? (weights.get(x.v) ?? 1) : 1;
    nij[i * N + j] += w; nij[j * N + i] += w;
    if (x.w === x.a) win[i] += w;
    else if (x.w === x.b) win[j] += w;
    else { win[i] += w / 2; win[j] += w / 2; }
    appear[i]++; appear[j]++;
  }
  const p = new Float64Array(N).fill(1);
  const nxt = new Float64Array(N);
  for (let it = 0; it < 150; it++) {
    let maxd = 0;
    for (let i = 0; i < N; i++) {
      let den = PRIOR_GAMES / (p[i] + 1);
      const row = i * N;
      for (let j = 0; j < N; j++) {
        const n = nij[row + j];
        if (n) den += n / (p[i] + p[j]);
      }
      nxt[i] = (win[i] + PRIOR_GAMES / 2) / den;
    }
    let lg = 0;
    for (let i = 0; i < N; i++) lg += Math.log(nxt[i]);
    const g = Math.exp(lg / N);
    for (let i = 0; i < N; i++) {
      const v = nxt[i] / g;
      maxd = Math.max(maxd, Math.abs(Math.log(v / p[i])));
      p[i] = v;
    }
    if (maxd < 1e-6) break;
  }
  const score = new Float64Array(N), se = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    score[i] = Math.log(p[i]);
    let info = PRIOR_GAMES * p[i] / ((p[i] + 1) ** 2);
    for (let j = 0; j < N; j++) {
      const n = nij[i * N + j];
      if (n) info += n * p[i] * p[j] / ((p[i] + p[j]) ** 2);
    }
    se[i] = 1 / Math.sqrt(info);
  }
  return { ids, idx, score, se, appear, nij };
}

function randn(rng) {
  let u = 0, v = 0;
  while (!u) u = rng(); while (!v) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// How likely is each photo to truly belong in the top k, given our uncertainty?
function topKProbability(m, k, rng = Math.random, draws = 300) {
  const N = m.ids.length;
  const hits = new Float64Array(N);
  const kk = Math.min(k, N);
  const sample = new Float64Array(N);
  const order = new Array(N);
  for (let d = 0; d < draws; d++) {
    for (let i = 0; i < N; i++) { sample[i] = m.score[i] + m.se[i] * randn(rng); order[i] = i; }
    order.sort((a, b) => sample[b] - sample[a]);
    for (let r = 0; r < kk; r++) hits[order[r]]++;
  }
  return Array.from(hits, h => h / draws);
}

// Full model of the whole family's taste.
function buildModel(ids, votes, k, rng) {
  const weights = voterWeights(votes);
  const m = fit(ids, votes, weights);
  const pIn = topKProbability(m, k, rng);
  const rows = ids.map((id, i) => ({ id, score: m.score[i], se: m.se[i], n: m.appear[i], pIn: pIn[i] }));
  rows.sort((a, b) => b.score - a.score);
  rows.forEach((r, i) => { r.rank = i + 1; });
  const byId = new Map(rows.map(r => [r.id, r]));
  return { rows, byId, weights, k };
}

// How settled is the top k? locked = photos almost surely in the top k, contested = still undecided.
function status(model) {
  let locked = 0, contested = 0;
  for (const r of model.rows) {
    if (r.pIn >= 0.9) locked++;
    else if (r.pIn > 0.1) contested++;
  }
  return { locked, contested };
}

function pickWeighted(items, weightFn, rng) {
  let tot = 0;
  const ws = items.map(it => { const w = Math.max(0, weightFn(it)); tot += w; return w; });
  if (tot <= 0) return items[Math.floor(rng() * items.length)];
  let r = rng() * tot;
  for (let i = 0; i < items.length; i++) { r -= ws[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

// Choose the next duel for one voter. Spends votes where they matter most:
// photos near the top-k boundary, with few comparisons so far, that this voter hasn't judged.
// seen: Set of "a|b" (sorted) pairs this voter already decided; seenCount: Map photo -> times shown to voter
function pickPair(model, activeIds, seen, seenCount, last, rng = Math.random) {
  if (activeIds.length < 2) return null;
  const info = id => model.byId.get(id) || { score: 0, n: 0, pIn: 0.1 };
  const need = id => {
    const r = info(id);
    return (0.15 + 4 * r.pIn * (1 - r.pIn)) / Math.sqrt(1 + r.n);
  };
  const key = (a, b) => a < b ? a + '|' + b : b + '|' + a;
  const fresh = id => (seenCount.get(id) ? 1 : 1.6);
  const isLast = id => (last && (last[0] === id || last[1] === id)) ? 0.15 : 1;

  const A = pickWeighted(activeIds, id => need(id) * fresh(id) * isLast(id), rng);
  const sA = info(A).score;
  let cands = activeIds.filter(id => id !== A && !seen.has(key(A, id)));
  if (!cands.length) cands = activeIds.filter(id => id !== A);
  const explore = rng() < 0.25; // sometimes an unrelated matchup, for calibration & variety
  const B = pickWeighted(cands, id => {
    const close = explore ? 1 : Math.exp(-((info(id).score - sA) ** 2) / (2 * 0.9 * 0.9));
    return close * need(id) * fresh(id) * isLast(id);
  }, rng);
  return rng() < 0.5 ? [A, B] : [B, A];
}

// Build the final k with optional pins, exclusions, and a cap per trip for variety.
function selectFinal(rows, photoMeta, { k = 13, maxPerTrip = 0 } = {}) {
  const chosen = [], skipped = [];
  const perTrip = new Map();
  const meta = id => photoMeta.get(id) || {};
  const tripOf = id => (meta(id).trip || '').trim().toLowerCase();
  const take = (r, pinned) => {
    chosen.push({ ...r, pinned });
    const t = tripOf(r.id);
    if (t) perTrip.set(t, (perTrip.get(t) || 0) + 1);
  };
  for (const r of rows) if (meta(r.id).pinned && !meta(r.id).excluded) take(r, true);
  for (const r of rows) {
    if (chosen.length >= k) break;
    const m = meta(r.id);
    if (m.excluded || m.pinned) continue;
    const t = tripOf(r.id);
    if (maxPerTrip && t && (perTrip.get(t) || 0) >= maxPerTrip) { skipped.push({ id: r.id, why: 'trip cap' }); continue; }
    take(r, false);
  }
  chosen.sort((a, b) => b.score - a.score);
  return { chosen: chosen.slice(0, k), skipped };
}

// ---- Trends ----

// Per-voter taste: their own fit, agreement with the group, signature picks.
function voterInsights(ids, votes, model) {
  const byVoter = new Map();
  for (const x of votes) { if (!byVoter.has(x.v)) byVoter.set(x.v, []); byVoter.get(x.v).push(x); }
  const out = new Map();
  for (const [v, vs] of byVoter) {
    let agree = 0, decisive = 0;
    for (const x of vs) {
      if (x.w == null) continue;
      const loser = x.w === x.a ? x.b : x.a;
      const rw = model.byId.get(x.w), rl = model.byId.get(loser);
      if (!rw || !rl) continue;
      decisive++; if (rw.score >= rl.score) agree++;
    }
    const my = fit(ids, vs, null);
    const rows = ids.map((id, i) => ({ id, s: my.score[i], n: my.appear[i], g: model.byId.get(id)?.score ?? 0 }));
    const seenRows = rows.filter(r => r.n >= 2);
    const favorites = [...rows].filter(r => r.n >= 1).sort((a, b) => b.s - a.s).slice(0, 5).map(r => r.id);
    const signature = [...seenRows].sort((a, b) => (b.s - b.g) - (a.s - a.g)).slice(0, 3).filter(r => r.s - r.g > 0.3).map(r => r.id);
    out.set(v, { votes: vs.length, agreement: decisive ? agree / decisive : null, favorites, signature });
  }
  return out;
}

// Photos the family disagrees about most: spread of per-person win rates.
function divisive(ids, votes) {
  const per = new Map(); // photo -> voter -> [wins, games]
  const add = (id, v, w) => {
    if (!per.has(id)) per.set(id, new Map());
    const m = per.get(id);
    const e = m.get(v) || [0, 0];
    e[0] += w; e[1] += 1; m.set(v, e);
  };
  for (const x of votes) {
    const wa = x.w === x.a ? 1 : x.w === x.b ? 0 : 0.5;
    add(x.a, x.v, wa); add(x.b, x.v, 1 - wa);
  }
  const res = [];
  for (const id of ids) {
    const m = per.get(id); if (!m) continue;
    const rates = [...m].filter(([, e]) => e[1] >= 2).map(([v, e]) => ({ v, r: e[0] / e[1] }));
    if (rates.length < 3) continue;
    const mean = rates.reduce((s, x) => s + x.r, 0) / rates.length;
    const sd = Math.sqrt(rates.reduce((s, x) => s + (x.r - mean) ** 2, 0) / rates.length);
    rates.sort((a, b) => b.r - a.r);
    res.push({ id, sd, mean, fans: rates.slice(0, 2).filter(x => x.r >= 0.7).map(x => x.v), critics: rates.slice(-2).filter(x => x.r <= 0.3).map(x => x.v) });
  }
  return res.sort((a, b) => b.sd - a.sd).slice(0, 10);
}

// Average taste by label (trip, photographer).
function groupStats(model, labelOf, k) {
  const g = new Map();
  for (const r of model.rows) {
    const label = (labelOf(r.id) || '').trim() || '(none)';
    const e = g.get(label) || { label, photos: 0, sum: 0, top: 0, top30: 0 };
    e.photos++; e.sum += r.score; if (r.rank <= k) e.top++; if (r.rank <= 30) e.top30++;
    g.set(label, e);
  }
  return [...g.values()].map(e => ({ label: e.label, photos: e.photos, avg: e.sum / e.photos, top: e.top, top30: e.top30 }))
    .sort((a, b) => b.avg - a.avg);
}

module.exports = { fit, voterWeights, buildModel, status, pickPair, selectFinal, voterInsights, divisive, groupStats };
