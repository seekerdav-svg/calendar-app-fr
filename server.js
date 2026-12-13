'use strict';
// Family Calendar Picker: zero-dependency Node server.
// Voters open "/", organizer opens "/admin" with a secret key. Data lives in DATA_DIR.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./lib/rank');

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PHOTOS = path.join(DATA, 'photos');
fs.mkdirSync(PHOTOS, { recursive: true });

// ---------- admin key ----------
const keyFile = path.join(DATA, 'admin_key.txt');
let ADMIN_KEY = process.env.ADMIN_KEY || '';
if (!ADMIN_KEY) {
  if (fs.existsSync(keyFile)) ADMIN_KEY = fs.readFileSync(keyFile, 'utf8').trim();
  else { ADMIN_KEY = crypto.randomBytes(9).toString('base64url'); fs.writeFileSync(keyFile, ADMIN_KEY + '\n', { mode: 0o600 }); }
}
const isAdmin = req => {
  const k = String(req.headers['x-admin-key'] || '');
  const a = Buffer.from(k), b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ---------- state ----------
const stateFile = path.join(DATA, 'state.json');
const voteFile = path.join(DATA, 'votes.jsonl');
let state = { photos: [], voters: {}, settings: { title: 'Family Favorites', open: true, k: 13, maxPerTrip: 0, showMine: true, calendarLabels: true } };
if (fs.existsSync(stateFile)) {
  const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state = { ...state, ...s, settings: { ...state.settings, ...s.settings } };
}
function saveState() {
  const tmp = stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, stateFile);
}
// votes: replayed from an append-only log; {undo:true} lines cancel the voter's latest vote
let votes = [];
function loadVotes() {
  votes = [];
  if (!fs.existsSync(voteFile)) return;
  for (const line of fs.readFileSync(voteFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let x; try { x = JSON.parse(line); } catch { continue; }
    if (x.undo) { for (let i = votes.length - 1; i >= 0; i--) if (votes[i].v === x.v) { votes.splice(i, 1); break; } }
    else votes.push(x);
  }
}
loadVotes();
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
{ let changed = false;
  for (const p of state.photos) if (!p.sha) { try { p.sha = sha(fs.readFileSync(path.join(PHOTOS, p.id + '.jpg'))); changed = true; } catch {} }
  if (changed) saveState(); }
const appendVote = x => fs.appendFileSync(voteFile, JSON.stringify(x) + '\n');
const rewriteVotes = () => { fs.writeFileSync(voteFile, votes.map(v => JSON.stringify(v)).join('\n') + (votes.length ? '\n' : '')); };

// ---------- model (cached) ----------
let dirty = true, cache = null;
const activePhotos = () => state.photos.filter(p => !p.excluded);
function counted() { // votes that count toward the model (decided or tied, on existing photos)
  const ids = new Set(state.photos.map(p => p.id));
  return votes.filter(v => !v.s && ids.has(v.a) && ids.has(v.b));
}
function model() {
  if (dirty || !cache) {
    const ids = state.photos.map(p => p.id);
    const vs = counted();
    cache = { m: R.buildModel(ids, vs, state.settings.k), vs, ids };
    dirty = false;
  }
  return cache;
}
const touch = () => { dirty = true; };

// ---------- helpers ----------
const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(b); };
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJson = async (req, limit = 1e5) => { const b = await readBody(req, limit); try { return b.length ? JSON.parse(b) : {}; } catch { throw Object.assign(new Error('bad json'), { code: 400 }); } };
const clean = (s, n = 60) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const photoUrl = p => '/photos/' + p.id + '.jpg';
const pairKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;

function voterStats(vid) {
  const mine = votes.filter(v => v.v === vid);
  return { votes: mine.filter(v => !v.s).length };
}
function nextPairFor(vid, last) {
  const { m } = model();
  const act = activePhotos().map(p => p.id);
  const seen = new Set(), seenCount = new Map();
  for (const v of votes) if (v.v === vid) {
    seen.add(pairKey(v.a, v.b));
    seenCount.set(v.a, 1 + (seenCount.get(v.a) || 0)); seenCount.set(v.b, 1 + (seenCount.get(v.b) || 0));
  }
  const pair = R.pickPair(m, act, seen, seenCount, last);
  return pair ? pair.map(id => ({ id, url: photoUrl(state.photos.find(p => p.id === id)) })) : null;
}
function pairPayload(vid, last) {
  const pair = state.settings.open ? nextPairFor(vid, last) : null;
  return { pair, open: state.settings.open, title: state.settings.title, ...voterStats(vid) };
}

// ---------- public API ----------
async function publicApi(req, res, url) {
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/info') return json(res, 200, { title: state.settings.title, open: state.settings.open, photos: activePhotos().length });
  if (req.method === 'POST' && p === '/api/join') {
    const { name } = await readJson(req);
    const nm = clean(name, 30);
    if (!nm) return json(res, 400, { error: 'Please enter your name.' });
    let id = Object.keys(state.voters).find(k => state.voters[k].name.toLowerCase() === nm.toLowerCase());
    if (!id) { id = crypto.randomBytes(8).toString('hex'); state.voters[id] = { name: nm, created: Date.now() }; saveState(); }
    return json(res, 200, { voter: id, name: state.voters[id].name });
  }
  if (req.method === 'GET' && p === '/api/pair') {
    const vid = url.searchParams.get('voter');
    if (!state.voters[vid]) return json(res, 401, { error: 'unknown voter' });
    return json(res, 200, pairPayload(vid, null));
  }
  if (req.method === 'POST' && p === '/api/vote') {
    const b = await readJson(req);
    if (!state.voters[b.voter]) return json(res, 401, { error: 'unknown voter' });
    if (!state.settings.open) return json(res, 200, pairPayload(b.voter, null));
    const ids = new Set(state.photos.map(x => x.id));
    if (!ids.has(b.a) || !ids.has(b.b) || b.a === b.b) return json(res, 400, { error: 'bad pair' });
    if (b.winner != null && b.winner !== b.a && b.winner !== b.b) return json(res, 400, { error: 'bad winner' });
    const rec = { t: Date.now(), v: b.voter, a: b.a, b: b.b, w: b.winner ?? null };
    if (b.skip) { rec.s = 1; rec.w = null; }
    votes.push(rec); appendVote(rec); touch();
    return json(res, 200, pairPayload(b.voter, [b.a, b.b]));
  }
  if (req.method === 'POST' && p === '/api/undo') {
    const b = await readJson(req);
    if (!state.voters[b.voter]) return json(res, 401, { error: 'unknown voter' });
    for (let i = votes.length - 1; i >= 0; i--) if (votes[i].v === b.voter) {
      const [old] = votes.splice(i, 1); appendVote({ undo: true, v: b.voter }); touch();
      return json(res, 200, { undone: { a: old.a, b: old.b }, ...voterStats(b.voter) });
    }
    return json(res, 200, { undone: null, ...voterStats(b.voter) });
  }
  if (req.method === 'GET' && p === '/api/me') {
    const vid = url.searchParams.get('voter');
    if (!state.voters[vid]) return json(res, 401, { error: 'unknown voter' });
    const mine = counted().filter(v => v.v === vid);
    let favorites = [];
    if (state.settings.showMine && mine.length >= 15) {
      const ins = R.voterInsights(state.photos.map(x => x.id), mine, model().m).get(vid);
      favorites = ins.favorites.map(id => ({ id, url: '/photos/' + id + '.jpg' }));
    }
    return json(res, 200, { name: state.voters[vid].name, votes: mine.length, favorites });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- admin API ----------
function adminState() {
  const { m, vs, ids } = model();
  const meta = new Map(state.photos.map(p => [p.id, p]));
  const voterName = id => state.voters[id]?.name || '?';
  const finalSel = R.selectFinal(m.rows.filter(r => !meta.get(r.id)?.excluded), meta, { k: state.settings.k, maxPerTrip: state.settings.maxPerTrip });
  const ins = R.voterInsights(ids, vs, m);
  const people = Object.entries(state.voters).map(([id, v]) => {
    const i = ins.get(id) || { votes: 0, agreement: null, favorites: [], signature: [] };
    return { id, name: v.name, votes: i.votes, weight: m.weights.get(id) ?? 1, agreement: i.agreement, favorites: i.favorites, signature: i.signature };
  }).sort((a, b) => b.votes - a.votes);
  return {
    settings: state.settings,
    photos: state.photos.map(p => {
      const r = m.byId.get(p.id);
      const first = state.photos.find(q => q.sha && q.sha === p.sha);
      return { ...p, dupOf: first && first.id !== p.id ? first.id : null, url: photoUrl(p), score: r.score, se: r.se, rank: r.rank, n: r.n, pIn: r.pIn };
    }),
    final: finalSel.chosen.map(r => r.id), skipped: finalSel.skipped,
    status: R.status(m), totalVotes: vs.length,
    people, divisive: R.divisive(ids, vs).map(d => ({ ...d, fans: d.fans.map(voterName), critics: d.critics.map(voterName) })),
    trips: R.groupStats(m, id => meta.get(id)?.trip, state.settings.k),
    photographers: R.groupStats(m, id => meta.get(id)?.by, state.settings.k),
  };
}
async function adminApi(req, res, url) {
  const p = url.pathname;
  if (!isAdmin(req)) return json(res, 401, { error: 'bad admin key' });
  if (req.method === 'GET' && p === '/api/admin/state') return json(res, 200, adminState());
  if (req.method === 'POST' && p === '/api/admin/photos') {
    const buf = await readBody(req, 12e6);
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return json(res, 400, { error: 'expected a JPEG' });
    const h = k => decodeURIComponent(String(req.headers[k] || ''));
    const hash = sha(buf), fp = [clean(h('x-filename'), 120), +req.headers['x-ow'] || 0, +req.headers['x-oh'] || 0, +req.headers['x-mod'] || 0].join('|');
    const same = state.photos.find(p => p.sha === hash || (+req.headers['x-mod'] && p.fp === fp));
    if (same) return json(res, 200, { dup: true, of: same.id });
    const id = crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(path.join(PHOTOS, id + '.jpg'), buf);
    state.photos.push({ id, sha: hash, fp, orig: clean(h('x-filename'), 120), trip: clean(h('x-trip')), by: clean(h('x-by')), w: +req.headers['x-w'] || 0, h: +req.headers['x-h'] || 0, ow: +req.headers['x-ow'] || 0, oh: +req.headers['x-oh'] || 0, added: Date.now() });
    saveState(); touch();
    return json(res, 200, { id });
  }
  let m;
  if ((m = p.match(/^\/api\/admin\/photos\/([a-f0-9]{12})$/))) {
    const ph = state.photos.find(x => x.id === m[1]);
    if (!ph) return json(res, 404, { error: 'no such photo' });
    if (req.method === 'PATCH') {
      const b = await readJson(req);
      for (const k of ['trip', 'by', 'orig']) if (typeof b[k] === 'string') ph[k] = clean(b[k], 120);
      for (const k of ['pinned', 'excluded']) if (typeof b[k] === 'boolean') ph[k] = b[k];
      if (ph.excluded) ph.pinned = false;
      saveState(); touch(); return json(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      state.photos = state.photos.filter(x => x !== ph);
      try { fs.unlinkSync(path.join(PHOTOS, ph.id + '.jpg')); } catch {}
      saveState(); touch(); return json(res, 200, { ok: true });
    }
  }
  if (req.method === 'POST' && p === '/api/admin/dedupe') {
    const seenSha = new Set(), drop = [];
    for (const ph of state.photos) { if (ph.sha && seenSha.has(ph.sha)) drop.push(ph); else if (ph.sha) seenSha.add(ph.sha); }
    for (const ph of drop) try { fs.unlinkSync(path.join(PHOTOS, ph.id + '.jpg')); } catch {}
    state.photos = state.photos.filter(x => !drop.includes(x));
    saveState(); touch(); return json(res, 200, { removed: drop.length });
  }
  if (req.method === 'POST' && p === '/api/admin/settings') {
    const b = await readJson(req), s = state.settings;
    if (typeof b.title === 'string') s.title = clean(b.title, 80) || s.title;
    if (typeof b.open === 'boolean') s.open = b.open;
    if (typeof b.showMine === 'boolean') s.showMine = b.showMine;
    if (typeof b.calendarLabels === 'boolean') s.calendarLabels = b.calendarLabels;
    if (Number.isFinite(b.k)) s.k = Math.min(60, Math.max(1, Math.round(b.k)));
    if (Number.isFinite(b.maxPerTrip)) s.maxPerTrip = Math.min(13, Math.max(0, Math.round(b.maxPerTrip)));
    saveState(); touch(); return json(res, 200, s);
  }
  if (req.method === 'DELETE' && (m = p.match(/^\/api\/admin\/voters\/([a-f0-9]{16})$/))) {
    delete state.voters[m[1]];
    votes = votes.filter(v => v.v !== m[1]); rewriteVotes(); saveState(); touch();
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/admin/final.csv') {
    const a = adminState(), by = new Map(a.photos.map(x => [x.id, x]));
    const esc = s => '"' + String(s ?? '').replace(/"/g, '""') + '"';
    const rows = [['slot', 'original_filename', 'trip', 'photographer', 'rank', 'original_width_px', 'original_height_px']];
    const cal = state.settings.calendarLabels && a.final.length === 13;
    a.final.forEach((id, i) => { const x = by.get(id); rows.push([cal ? (i === 0 ? 'cover' : 'month ' + i) : '#' + (i + 1), x.orig, x.trip, x.by, x.rank, x.ow || '', x.oh || '']); });
    res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="final-picks.csv"' });
    return res.end(rows.map(r => r.map(esc).join(',')).join('\n'));
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- static ----------
const PUB = path.join(__dirname, 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
function serveFile(res, file, headers = {}) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', ...headers });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (p.startsWith('/api/admin/')) return await adminApi(req, res, url);
    if (p.startsWith('/api/')) return await publicApi(req, res, url);
    let m;
    if ((m = p.match(/^\/photos\/([a-f0-9]{12})\.jpg$/))) return serveFile(res, path.join(PHOTOS, m[1] + '.jpg'), { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' });
    if (p === '/' || p === '/index.html') return serveFile(res, path.join(PUB, 'index.html'), { 'cache-control': 'no-cache' });
    if (p === '/admin') return serveFile(res, path.join(PUB, 'admin.html'), { 'cache-control': 'no-store' });
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (!res.headersSent) json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message });
    if (!e.code) console.error(e);
  }
});
server.listen(PORT, () => {
  console.log(`\nFamily Calendar Picker running on port ${PORT}`);
  console.log(`  Share with family:  http://localhost:${PORT}/`);
  console.log(`  Your admin page:    http://localhost:${PORT}/admin   (key: ${ADMIN_KEY})\n`);
});
