// Servidor de ranking global de Portal Siege: Survivor (sin dependencias).
// GET  /ranking?d=easy|normal|hard|insane  -> top 50
// POST /score  {id,name,d,wave,won,lvl}    -> guarda la mejor marca de cada jugador por dificultad
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'ranking.json');
const MAXW = { easy: 40, normal: 40, hard: 40, insane: 999 };
let db = {}; try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
for (const d of Object.keys(MAXW)) db[d] = db[d] || [];
const cmp = (a, b) => b.wave - a.wave || (b.won ? 1 : 0) - (a.won ? 1 : 0) || b.lvl - a.lvl || a.t - b.t;
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(db), () => {}); } }, 10000);
const hits = new Map();
const limited = ip => { const n = Date.now(), a = (hits.get(ip) || []).filter(t => n - t < 60000); a.push(n); hits.set(ip, a); return a.length > 30; };
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };
http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  if (limited(ip)) return send(res, 429, { error: 'demasiadas peticiones' });
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && u.pathname === '/ranking') {
    const d = u.searchParams.get('d');
    if (!MAXW[d]) return send(res, 400, { error: 'dificultad' });
    return send(res, 200, db[d].slice(0, 50).map(({ name, wave, won, lvl }) => ({ name, wave, won, lvl })));
  }
  if (req.method === 'POST' && u.pathname === '/score') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let r; try { r = JSON.parse(body); } catch (e) { return send(res, 400, { error: 'json' }); }
      const name = String(r.name || '').replace(/[<>&"'`]/g, '').trim().slice(0, 14);
      const wave = r.wave | 0, lvl = r.lvl | 0, id = String(r.id || '');
      if (!name || !MAXW[r.d] || wave < 1 || wave > MAXW[r.d] || lvl < 1 || lvl > 999 || id.length < 8 || id.length > 40) return send(res, 400, { error: 'datos' });
      const rec = { id, name, wave, lvl, won: !!r.won && r.d !== 'insane' && wave === 40, t: Date.now() };
      const list = db[r.d], i = list.findIndex(x => x.id === id);
      if (i >= 0) { if (cmp(rec, list[i]) < 0) list[i] = rec; else list[i].name = name; } else list.push(rec);
      list.sort(cmp); list.length = Math.min(list.length, 200); dirty = true;
      send(res, 200, { ok: true });
    });
    return;
  }
  send(res, 200, { ok: true, service: 'portal-siege-ranking' });
}).listen(PORT, () => console.log('Ranking en puerto ' + PORT));
