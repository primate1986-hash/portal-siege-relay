// Portal Siege — ranking global (módulo del relay, v1)
// Contrato con el cliente:  POST /score {id,name,d,wave,won,lvl}  ·  GET /ranking?d=easy|normal|hard|insane  -> [{name,wave,won,lvl,t}]
// Límite honesto: el cliente es código público, así que NO se puede impedir una puntuación falsa de un cliente modificado.
// Aquí solo hay disuasión barata: validación de forma, plausibilidad de nivel/oleada, límite por IP y un registro por jugador (id).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIFFS = ['easy', 'normal', 'hard', 'insane'];
const MAX_WAVE_FINITE = 41;          // el juego pasa a la 41 al ganar (startWave(41) → victoria)
const MAX_WAVE_INSANE = 500;
const MAX_BODY = 2048;
const PER_IP_PER_BOARD = 5;          // identificadores distintos por IP en una misma tabla
const KILLS_SLACK = 240;             // el diseño da ~60 monstruos/oleada; se admite 4x (élites, jefes, party…)

// Misma curva que el juego (07-experience.js): sirve para saber hasta qué nivel se puede llegar en N oleadas.
const xpToNext = L => Math.round(20 * Math.pow(L, 1.6));
const xpPerKill = w => Math.max(1, Math.round(5 * Math.pow(w, 0.6)));
function maxLevelForWave(w) {
  let xp = 0;
  for (let k = 1; k <= w; k++) xp += KILLS_SLACK * xpPerKill(k);
  let L = 1;
  while (xp >= xpToNext(L)) { xp -= xpToNext(L); L++; }
  return L + 2;
}

const cmp = (a, b) => b.wave - a.wave || (b.won ? 1 : 0) - (a.won ? 1 : 0) || b.lvl - a.lvl || a.t - b.t;   // igual que rankCmp del cliente
const cleanName = v => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);

// -> { ok:true, rec } | { ok:false, why }
function validate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: 'bad-body' };
  if (typeof raw.id !== 'string' || !/^[a-z0-9]{8,40}$/i.test(raw.id)) return { ok: false, why: 'bad-id' };
  if (!DIFFS.includes(raw.d)) return { ok: false, why: 'bad-difficulty' };
  const wave = Number(raw.wave), lvl = Number(raw.lvl);
  if (!Number.isInteger(wave) || !Number.isInteger(lvl) || wave < 1 || lvl < 1) return { ok: false, why: 'bad-numbers' };
  const insane = raw.d === 'insane';
  if (wave > (insane ? MAX_WAVE_INSANE : MAX_WAVE_FINITE)) return { ok: false, why: 'implausible' };
  if (lvl > maxLevelForWave(wave)) return { ok: false, why: 'implausible' };
  const won = raw.won === true;
  if (won && (insane || wave < 40)) return { ok: false, why: 'implausible' };   // Insane no tiene final; ganar exige llegar a la 40
  return { ok: true, rec: { id: raw.id, name: cleanName(raw.name) || 'Jugador', d: raw.d, wave, won, lvl } };
}

// ---------- Almacén externo: Upstash Redis por REST (sin librerías: solo fetch) ----------
// Modelo de datos: un hash por dificultad, `ps:rank:<d>`, campo = id del jugador, valor = JSON {name,wave,won,lvl,t}.
function createUpstashStore({ url, token, fetchImpl, timeoutMs = 8000 }) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('Falta fetch (Node >= 18)');
  const base = String(url).replace(/\/+$/, '');
  async function exec(cmds) {          // pipeline: varios comandos en una sola petición HTTP
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await f(base + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds), signal: ctl.signal });
      if (!r.ok) throw new Error('Upstash HTTP ' + r.status);          // (el mensaje nunca incluye el token)
      const out = await r.json();
      if (!Array.isArray(out) || out.length !== cmds.length) throw new Error('respuesta inesperada de Upstash');
      for (const o of out) if (o && o.error) throw new Error('Upstash: ' + String(o.error).slice(0, 120));
      return out.map(o => o && o.result);
    } finally { clearTimeout(to); }
  }
  async function loadAll() {
    const res = await exec(DIFFS.map(d => ['HGETALL', 'ps:rank:' + d]));
    const out = {};
    DIFFS.forEach((d, i) => {
      const raw = res[i] || [], list = [];
      const pairs = Array.isArray(raw) ? Array.from({ length: Math.floor(raw.length / 2) }, (_, k) => [raw[2 * k], raw[2 * k + 1]]) : Object.entries(raw);
      for (const [id, val] of pairs) { try { list.push({ id, ...JSON.parse(val) }); } catch (_) { /* valor corrupto: se ignora */ } }
      out[d] = list;
    });
    return out;
  }
  return { kind: 'upstash', exec, loadAll };
}
function storeFromEnv() {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  if (!/^https:\/\//i.test(url)) { console.error('[ranking] UPSTASH_REDIS_REST_URL debe empezar por https:// — se ignora'); return null; }
  return createUpstashStore({ url, token });
}

function createRanking(opts = {}) {
  const store = opts.store !== undefined ? opts.store : storeFromEnv();
  const envFile = process.env.RANK_FILE;
  // Con almacén externo no se usa archivo salvo que se pida expresamente (opts.file).
  const file = opts.file !== undefined ? opts.file : (store ? null : (envFile === 'off' ? null : (envFile || path.join(__dirname, 'data', 'ranking.json'))));
  const maxPerBoard = opts.maxPerBoard || 500;
  const ipOf = opts.ipOf || (req => (req.socket && req.socket.remoteAddress) || 'unknown');
  const salt = crypto.randomBytes(8).toString('hex');
  const ihash = ip => crypto.createHash('sha256').update(salt + ip).digest('hex').slice(0, 12);
  const boards = {}; DIFFS.forEach(d => { boards[d] = new Map(); });
  const buckets = new Map();   // límite de envíos por IP
  let dirty = false, timer = null;
  // --- estado del almacén externo ---
  const pending = new Map();   // 'd|id' -> {d,id,v}: cambios aún no confirmados por el almacén (se reintentan)
  let ver = 0, loaded = !store, lastError = '', flushing = false, storeTimer = null, failStreak = 0, loadFails = 0;

  function allow(ip) {
    const now = Date.now();
    const b = buckets.get(ip) || { tokens: 10, at: now };
    b.tokens = Math.min(10, b.tokens + (now - b.at) * (10 / 60000)); b.at = now; buckets.set(ip, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.at > 120000) buckets.delete(k);
    return true;
  }
  const publicRec = r => ({ name: r.name, wave: r.wave, won: r.won, lvl: r.lvl, t: r.t });
  function adopt(d, r) {   // incorpora un registro cargado (archivo o almacén); si ya hay uno del mismo id, se queda el mejor
    const v = validate({ ...r, d });
    if (!v.ok) return;
    const rec = { ...v.rec, t: Number(r.t) || Date.now(), ih: '' }, old = boards[d].get(rec.id);
    if (!old || cmp(rec, old) < 0) boards[d].set(rec.id, rec);
  }
  function loadFile() {
    if (!file) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const d of DIFFS) for (const r of (data && data.boards && Array.isArray(data.boards[d]) ? data.boards[d] : [])) adopt(d, r);
    } catch (e) { if (e.code !== 'ENOENT') console.error('[ranking] no se pudo leer ' + file + ': ' + e.message); }
  }
  function flushFile() {
    if (!file || !dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const out = { v: 1, boards: {} };
      for (const d of DIFFS) out.boards[d] = [...boards[d].values()].map(r => ({ id: r.id, ...publicRec(r) }));
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(out)); fs.renameSync(tmp, file);   // escritura atómica
    } catch (e) { dirty = true; console.error('[ranking] no se pudo guardar: ' + e.message); }
  }
  const backoff = n => Math.min(60000, 2000 * Math.pow(2, Math.min(n, 5)));
  function scheduleStore(ms) { if (storeTimer) return; storeTimer = setTimeout(() => { storeTimer = null; flushStore(); }, ms); if (storeTimer.unref) storeTimer.unref(); }
  async function flushStore() {
    if (!store || flushing) return;
    flushing = true;
    try {
      while (pending.size) {
        const batch = [...pending.entries()].slice(0, 100);
        const cmds = batch.map(([, p]) => { const r = boards[p.d].get(p.id); return r ? ['HSET', 'ps:rank:' + p.d, p.id, JSON.stringify(publicRec(r))] : ['HDEL', 'ps:rank:' + p.d, p.id]; });
        await store.exec(cmds);
        for (const [k, p] of batch) if (pending.get(k) && pending.get(k).v === p.v) pending.delete(k);   // si cambió durante el envío, se queda pendiente
        failStreak = 0; lastError = '';
      }
    } catch (e) {
      lastError = String(e && e.message || e).slice(0, 160); failStreak++;
      console.error('[ranking] no se pudo guardar en el almacén (se reintenta): ' + lastError);
      scheduleStore(backoff(failStreak));
    } finally { flushing = false; }
    if (pending.size && !lastError) scheduleStore(0);
  }
  async function loadStore() {
    try {
      const data = await store.loadAll();
      for (const d of DIFFS) for (const r of (data[d] || [])) adopt(d, r);
      loaded = true; loadFails = 0; lastError = '';
      if (pending.size) scheduleStore(0);
    } catch (e) {
      lastError = 'carga: ' + String(e && e.message || e).slice(0, 140); loadFails++;
      console.error('[ranking] no se pudo cargar desde el almacén (se reintenta): ' + lastError);
      const t = setTimeout(loadStore, backoff(loadFails)); if (t.unref) t.unref();
    }
  }
  function touch(d, id) {
    dirty = true;
    if (!timer) { timer = setTimeout(() => { timer = null; flushFile(); }, 5000); if (timer.unref) timer.unref(); }
    if (store) { pending.set(d + '|' + id, { d, id, v: ++ver }); scheduleStore(1500); }   // agrupa varias marcas en un solo envío
  }
  async function flush() { flushFile(); if (store) { if (storeTimer) { clearTimeout(storeTimer); storeTimer = null; } await flushStore(); } }
  loadFile();
  const ready = store ? loadStore() : Promise.resolve();

  function sorted(d) { return [...boards[d].values()].sort(cmp); }
  function top(d, n = 20) { return sorted(d).slice(0, n).map(publicRec); }
  function size() { return DIFFS.reduce((s, d) => s + boards[d].size, 0); }
  function stats() { return { records: size(), store: store ? store.kind : (file ? 'file' : 'memory'), loaded, pending: pending.size, lastError }; }

  // -> { ok:true, rank:number|null, stored:boolean } | { ok:false, why }
  function submit(raw, ip) {
    const v = validate(raw);
    if (!v.ok) return v;
    if (!allow(ip)) return { ok: false, why: 'rate-limit' };
    const rec = { ...v.rec, t: Date.now(), ih: ihash(ip) }, board = boards[rec.d], old = board.get(rec.id);
    let stored = false;
    if (old) {
      if (cmp(rec, old) < 0) { board.set(rec.id, { ...rec, ih: old.ih || rec.ih }); stored = true; }
      else if (old.name !== rec.name) { old.name = rec.name; stored = true; }       // cambiar de nombre sí se permite
    } else {
      let same = 0; for (const r of board.values()) if (r.ih === rec.ih) same++;
      if (same >= PER_IP_PER_BOARD) return { ok: false, why: 'too-many' };
      if (board.size >= maxPerBoard) {                                              // tabla llena: solo entra quien supere al último
        const worst = sorted(rec.d).pop();
        if (cmp(rec, worst) < 0) { board.delete(worst.id); touch(rec.d, worst.id); board.set(rec.id, rec); stored = true; }
      } else { board.set(rec.id, rec); stored = true; }
    }
    if (stored) touch(rec.d, rec.id);
    const i = sorted(rec.d).findIndex(r => r.id === rec.id);
    return { ok: true, rank: i < 0 ? null : i + 1, stored };
  }

  // Devuelve true si la petición era del ranking (y ya está respondida).
  function handle(req, res) {
    let url; try { url = new URL(req.url, 'http://x'); } catch (_) { return false; }
    if (url.pathname !== '/score' && url.pathname !== '/ranking') return false;
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
    const json = (code, body, extra) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors, ...extra }); res.end(JSON.stringify(body)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return true; }   // el POST con JSON desde otro origen lanza un preflight
    if (url.pathname === '/ranking') {
      if (req.method !== 'GET') { json(405, { ok: false, why: 'method' }); return true; }
      const d = url.searchParams.get('d');
      if (!DIFFS.includes(d)) { json(400, { ok: false, why: 'bad-difficulty' }); return true; }
      json(200, top(d, 20)); return true;   // sin caché: tras terminar una partida el jugador debe ver su marca al instante
    }
    if (req.method !== 'POST') { json(405, { ok: false, why: 'method' }); return true; }
    let size = 0, chunks = [], aborted = false;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { if (aborted) return; aborted = true; res.once('finish', () => req.destroy()); json(413, { ok: false, why: 'too-large' }, { Connection: 'close' }); } else if (!aborted) chunks.push(c); });   // primero se responde 413 y luego se corta la subida
    req.on('end', () => {
      if (aborted) return;
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { json(400, { ok: false, why: 'bad-json' }); return; }
      const r = submit(body, ipOf(req));
      json(r.ok ? 200 : (r.why === 'rate-limit' || r.why === 'too-many' ? 429 : 400), r);
    });
    req.on('error', () => {});
    return true;
  }
  return { submit, top, size, stats, ready, handle, flush, _validate: validate };
}
module.exports = { createRanking, createUpstashStore, validate, maxLevelForWave, DIFFS };
