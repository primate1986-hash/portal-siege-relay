// Portal Siege — servidor de relevo v2 (salas públicas y privadas)
// Uso: npm install ws && node server.js   (PORT por variable de entorno; Render/Railway lo ponen solo)
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_ROOMS = 200, MAX_PER_ROOM = 5, MAX_MSG = 256 * 1024;
const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rooms = new Map();   // code -> { host, peers: Map(id->ws), pub, name, hostName, n, started, diff, t }
let nextId = 1, nextRid = 1;

const send = (ws, o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
function genCode() { for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += A[Math.floor(Math.random() * A.length)]; if (!rooms.has(c)) return c; } }

// Lista de TODAS las salas (públicas y privadas). Nunca incluye el código: en las privadas funciona como contraseña.
function roomList() {
  const out = [];
  for (const r of rooms.values()) out.push({ id: r.rid, name: r.name, host: r.hostName, n: r.n, max: MAX_PER_ROOM, diff: r.diff, pub: r.pub, started: r.started, t: r.t });
  out.sort((a, b) => (a.started - b.started) || (b.t - a.t));
  return out.slice(0, 100).map(o => { delete o.t; return o; });
}
function closeRoom(code, why) {
  const r = rooms.get(code); if (!r) return;
  rooms.delete(code);
  for (const ws of r.peers.values()) { send(ws, { t: 'host_left' }); ws.room = null; }
}

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('Portal Siege relay OK v2 · salas: ' + rooms.size); });
const wss = new WebSocketServer({ server, maxPayload: MAX_MSG });

wss.on('connection', ws => {
  ws.alive = true; ws.on('pong', () => { ws.alive = true; });
  ws.room = null; ws.role = null; ws.id = 0; ws.bad = 0;

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;

    // Lista de salas públicas (se puede pedir sin estar en ninguna sala)
    if (m.t === 'list') { send(ws, { t: 'rooms', v: 2, rooms: roomList() }); return; }

    if (m.t === 'create') {
      if (ws.room) return;
      if (rooms.size >= MAX_ROOMS) { send(ws, { t: 'err', why: 'busy' }); return; }
      const code = genCode();
      rooms.set(code, { rid: 'r' + (nextRid++), host: ws, peers: new Map(), pub: !!m.pub, name: clean(m.name, 24) || 'Sala', hostName: clean(m.host, 14) || 'Anfitrión',
        n: 1, started: false, diff: clean(m.diff, 16), t: Date.now() });
      ws.room = code; ws.role = 'host';
      send(ws, { t: 'created', code, v: 2 });
      return;
    }

    if (m.t === 'join') {
      if (ws.room) return;
      const given = clean(m.code, 8).toUpperCase();
      let code = given, r = null;
      if (m.rid) {   // entrada desde la lista: pública entra directo, privada exige el código
        for (const [c, x] of rooms) if (x.rid === m.rid) { code = c; r = x; break; }
        if (r && !r.pub && given !== code) { if (++ws.bad >= 6) ws.close(); send(ws, { t: 'err', why: 'bad-code' }); return; }
      } else r = rooms.get(code);
      if (!r) { if (++ws.bad >= 6) ws.close(); send(ws, { t: 'err', why: 'no-room' }); return; }
      if (r.peers.size + 1 >= MAX_PER_ROOM) { send(ws, { t: 'err', why: 'full' }); return; }
      ws.id = nextId++; ws.room = code; ws.role = 'peer'; r.peers.set(ws.id, ws);
      send(ws, { t: 'joined' });
      send(r.host, { t: 'peer_in', id: ws.id });
      return;
    }

    const r = ws.room && rooms.get(ws.room); if (!r) return;

    if (m.t === 'meta' && ws.role === 'host') {           // el anfitrión actualiza lo que se ve en la lista
      r.n = Math.max(1, Math.min(MAX_PER_ROOM, m.n | 0)); r.started = !!m.started;
      if (m.diff !== undefined) r.diff = clean(m.diff, 16);
      return;
    }
    if (m.t === 'msg') {
      if (ws.role === 'peer') send(r.host, { t: 'peer_msg', id: ws.id, d: m.d });
      else if (m.to === '*') { for (const p of r.peers.values()) send(p, { t: 'msg', d: m.d }); }
      else { const p = r.peers.get(m.to); if (p) send(p, { t: 'msg', d: m.d }); }
      return;
    }
    if (m.t === 'kick' && ws.role === 'host') { const p = r.peers.get(m.id); if (p) { r.peers.delete(m.id); p.room = null; try { p.close(); } catch (e) {} } }
  });

  ws.on('close', () => {
    const code = ws.room; if (!code) return;
    const r = rooms.get(code); if (!r) return;
    if (ws.role === 'host') closeRoom(code);
    else if (r.peers.delete(ws.id)) send(r.host, { t: 'peer_out', id: ws.id });
  });
  ws.on('error', () => {});
});

// Mantiene vivas las conexiones y limpia las muertas (los hosts caídos cierran su sala)
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { try { ws.terminate(); } catch (e) {} continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } }, 25000);

server.listen(PORT, () => console.log('Relay escuchando en ' + PORT));
