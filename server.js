// Portal Siege — servidor relay v2.5 (reconexión inmediata por token y reserva de 60 s)
// npm install && npm start (PORT lo asigna Render/Railway).
'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const MAX_ROOMS = 200;
const MAX_PER_ROOM = 5;
const MAX_CONNECTIONS = 1000;
const MAX_MSG = 256 * 1024;
const MAX_RELAY_DATA = 220 * 1024;
const RESUME_GRACE_MS = Math.max(50, Number(process.env.PS_RESUME_GRACE_MS) || 60000);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();
const ipBuckets = new Map();
let nextId = 1;
let nextRid = 1;

const send = (ws, data) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try { ws.send(JSON.stringify(data)); return true; } catch (_) { return false; }
};
const clean = (value, max) => String(value == null ? '' : value)
  .replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const finiteInt = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
};

function token(bucket, rate, burst) {
  const now = Date.now();
  bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0, now - bucket.at) * rate / 1000);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}
function ipKey(req) {
  // En Render el proxy establece X-Forwarded-For. Si no está, usar la IP del socket.
  const forwarded = req.headers['x-forwarded-for'];
  const ip = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
  return ip || req.socket.remoteAddress || 'unknown';
}
function ipLimit(ip, key, rate, burst) {
  let entry = ipBuckets.get(ip);
  if (!entry) { entry = {}; ipBuckets.set(ip, entry); }
  const b = entry[key] || (entry[key] = { tokens: burst, at: Date.now() });
  return token(b, rate, burst);
}
function genCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 5; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
}
function roomList() {
  // Privadas son realmente privadas: nunca se publican ni filtran metadatos.
  return [...rooms.values()]
    .filter(room => room.pub && !room.closing)
    .map(room => ({
      id: room.rid, name: room.name, host: room.hostName,
      n: 1 + room.peers.size + room.suspended.size, max: MAX_PER_ROOM, diff: room.diff,
      pub: true, started: room.started, _t: room.t
    }))
    .sort((a, b) => (Number(a.started) - Number(b.started)) || (b._t - a._t))
    .slice(0, 100)
    .map(({ _t, ...room }) => room);
}
function detachSocket(ws) {
  ws.room = null;
  ws.role = null;
}
function promoteHost(room, oldHost) {
  if (!room || room.closing || room.host !== oldHost) return false;
  // El siguiente jugador conectado asume la autoridad usando el último checkpoint
  // válido. No se descarta por antigüedad: en móviles el anfitrión puede quedar
  // suspendido en segundo plano y dejar de publicar checkpoints antes de que
  // el relay detecte el cierre del socket. Rechazarlo aquí expulsaba a toda la sala.
  if (!room.checkpoint || typeof room.checkpoint !== 'object') return false;
  const candidate = [...room.peers.values()].find(peer => peer.readyState === WebSocket.OPEN);
  if (!candidate) return false;
  room.peers.delete(candidate.id);
  room.host = candidate;
  candidate.role = 'host';
  room.hostName = clean(candidate.playerName || room.hostName, 14) || room.hostName;
  room.hostGeneration = (room.hostGeneration || 1) + 1;
  const roster = [...room.peers.values()].map(peer => ({ id: peer.id, name: clean(peer.playerName || 'Jugador', 14), disconnected: false }))
    .concat([...room.suspended.values()].map(peer => ({ id: peer.id, name: clean(peer.playerName || 'Jugador', 14), disconnected: true }))); 
  const checkpoint = room.checkpoint;
  const checkpointAgeMs = Math.max(0, Date.now() - (room.checkpointAt || Date.now()));
  // Se conserva como respaldo hasta que el nuevo anfitrión publique otro.
  // Así, si el sucesor también se desconecta antes de su primer checkpoint,
  // todavía existe un estado recuperable y no se destruye la sala.
  send(candidate, { t: 'promote', v: 1, generation: room.hostGeneration, checkpoint, checkpointAgeMs, checkpointStale: checkpointAgeMs > 5000, peers: roster });
  for (const peer of room.peers.values()) send(peer, { t: 'host_changed', v: 1, generation: room.hostGeneration });
  room.n = 1 + room.peers.size + room.suspended.size;
  room.t = Date.now();
  return true;
}
function closeRoom(code, reason = 'host-left') {
  const room = rooms.get(code);
  if (!room || room.closing) return;
  room.closing = true;
  rooms.delete(code);
  for (const pending of room.suspended.values()) clearTimeout(pending.timer);
  room.suspended.clear();
  for (const peer of room.peers.values()) {
    detachSocket(peer);
    send(peer, { t: 'host_left', why: reason });
    try { if (peer.readyState === WebSocket.OPEN) peer.close(1000, 'Room closed'); } catch (_) {}
  }
  room.peers.clear();
  if (room.host) detachSocket(room.host);
}
function removePeer(ws, room) {
  if (!room || !room.peers.has(ws.id)) { detachSocket(ws); return; }
  room.peers.delete(ws.id);
  detachSocket(ws);
  room.n = 1 + room.peers.size + room.suspended.size;
  send(room.host, { t: 'peer_out', id: ws.id });
}
function suspendPeer(ws, room) {
  if (!room || !room.peers.has(ws.id)) { detachSocket(ws); return; }
  room.peers.delete(ws.id);
  const id = ws.id;
  const pending = {
    id, tokenHash: ws.resumeTokenHash, playerName: ws.playerName || 'Jugador',
    expiresAt: Date.now() + RESUME_GRACE_MS, timer: null
  };
  pending.timer = setTimeout(() => {
    if (room.suspended.get(id) !== pending) return;
    room.suspended.delete(id);
    room.n = 1 + room.peers.size + room.suspended.size;
    if (!room.closing) send(room.host, { t: 'peer_out', id, why: 'resume-timeout' });
  }, RESUME_GRACE_MS);
  if (pending.timer.unref) pending.timer.unref();
  room.suspended.set(id, pending);
  room.n = 1 + room.peers.size + room.suspended.size;
  detachSocket(ws);
  send(room.host, { t: 'peer_pause', id, name: pending.playerName, expiresAt: pending.expiresAt, graceMs: RESUME_GRACE_MS });
}
function resumePeer(ws, message) {
  const code = clean(message.code, 8).toUpperCase();
  const room = rooms.get(code);
  const tokenValue = typeof message.token === 'string' ? message.token : '';
  if (!room || room.closing || !/^[A-Fa-f0-9]{64}$/.test(tokenValue)) { reject(ws, 'resume-expired'); return; }

  // Un corte de red móvil/Wi-Fi puede dejar el WebSocket anterior aparentemente
  // conectado durante varios segundos. En ese intervalo el cliente ya intenta
  // volver, pero v2.4 solo buscaba tokens en `suspended` y rechazaba la sesión.
  // Comprobamos el token también contra el peer activo y reemplazamos su socket
  // conservando el mismo ID de transporte y la misma plaza lógica.
  const candidate = crypto.createHash('sha256').update(tokenValue).digest();
  const matches = item => {
    const expected = Buffer.from(item.resumeTokenHash || item.tokenHash || []);
    return expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate);
  };

  let pending = null;
  for (const item of room.suspended.values()) {
    if (matches(item)) { pending = item; break; }
  }

  let id, playerName, tokenHash;
  if (pending) {
    if (pending.expiresAt < Date.now()) { reject(ws, 'resume-expired'); return; }
    clearTimeout(pending.timer);
    room.suspended.delete(pending.id);
    id = pending.id; playerName = pending.playerName; tokenHash = pending.tokenHash;
  } else {
    let active = null;
    for (const peer of room.peers.values()) {
      if (peer.role === 'peer' && matches(peer)) { active = peer; break; }
    }
    if (!active) { reject(ws, 'resume-expired'); return; }
    id = active.id; playerName = active.playerName || 'Jugador'; tokenHash = active.resumeTokenHash;
    // Evitar que el cierre del socket sustituido genere una segunda reserva.
    room.peers.delete(id);
    detachSocket(active);
    try { if (active.readyState === WebSocket.OPEN) active.close(4001, 'Session resumed on new connection'); } catch (_) {}
    // Notificar pausa y reanudación en orden para que el anfitrión vuelva a
    // enlazar el mismo proxy/PID, sin eliminarlo ni duplicarlo.
    send(room.host, { t: 'peer_pause', id, name: playerName, expiresAt: Date.now(), graceMs: RESUME_GRACE_MS, replaced: true });
  }

  ws.id = id; ws.room = code; ws.role = 'peer'; ws.playerName = playerName;
  ws.resumeTokenHash = tokenHash;
  room.peers.set(id, ws);
  room.n = 1 + room.peers.size + room.suspended.size;
  send(ws, { t: 'resumed', id, name: playerName, started: room.started, hostGeneration: room.hostGeneration || 1 });
  send(room.host, { t: 'peer_resume', id, name: playerName });
}

function reject(ws, why, close = false) {
  send(ws, { t: 'err', why });
  if (close) { try { ws.close(1008, 'Policy violation'); } catch (_) {} }
}

const server = http.createServer((req, res) => {
  if (req.url !== '/' && req.url !== '/health') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found'); return;
  }
  const body = JSON.stringify({ ok: true, service: 'portal-siege-relay', version: '2.6.0', rooms: rooms.size,
    publicRooms: [...rooms.values()].filter(r => r.pub && !r.closing).length,
    connections: wss ? wss.clients.size : 0 });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
});

let wss;
wss = new WebSocketServer({ server, maxPayload: MAX_MSG, perMessageDeflate: false, clientTracking: true });
wss.on('connection', (ws, req) => {
  if (wss.clients.size > MAX_CONNECTIONS) { ws.close(1013, 'Server busy'); return; }
  ws.alive = true; ws.room = null; ws.role = null; ws.id = 0; ws.bad = 0;
  ws.ip = ipKey(req);
  ws.msgBucket = { tokens: 120, at: Date.now() };
  ws.listBucket = { tokens: 2, at: Date.now() };
  ws.kickBucket = { tokens: 5, at: Date.now() };
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (raw, isBinary) => {
    if (isBinary || raw.length > MAX_MSG) { reject(ws, 'bad-message', true); return; }
    if (!token(ws.msgBucket, 80, 120)) { reject(ws, 'rate-limit', true); return; }
    let message;
    try { message = JSON.parse(raw.toString()); } catch (_) { if (++ws.bad >= 4) reject(ws, 'bad-json', true); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.t !== 'string') {
      if (++ws.bad >= 4) reject(ws, 'bad-message', true); return;
    }

    if (message.t === 'list') {
      if (!token(ws.listBucket, 1, 2)) { reject(ws, 'rate-limit'); return; }
      send(ws, { t: 'rooms', v: 2, rooms: roomList() }); return;
    }

    if (message.t === 'create') {
      if (ws.room) { reject(ws, 'already-in-room'); return; }
      if (!ipLimit(ws.ip, 'create', 3 / 60, 3)) { reject(ws, 'rate-limit'); return; }
      if (rooms.size >= MAX_ROOMS) { reject(ws, 'busy'); return; }
      const code = genCode();
      const room = { rid: 'r' + (nextRid++), host: ws, peers: new Map(), suspended: new Map(), pub: message.pub === true,
        name: clean(message.name, 24) || 'Sala', hostName: clean(message.host, 14) || 'Anfitrión',
        n: 1, started: false, diff: clean(message.diff, 16), t: Date.now(), closing: false, checkpoint: null, checkpointAt: 0, hostGeneration: 1 };
      rooms.set(code, room); ws.room = code; ws.role = 'host';
      send(ws, { t: 'created', code, v: 2 }); return;
    }

    if (message.t === 'resume') {
      if (ws.room) { reject(ws, 'already-in-room'); return; }
      resumePeer(ws, message); return;
    }

    if (message.t === 'join') {
      if (ws.room) { reject(ws, 'already-in-room'); return; }
      if (!ipLimit(ws.ip, 'join', 10 / 60, 10)) { reject(ws, 'rate-limit'); return; }
      const given = clean(message.code, 8).toUpperCase();
      if (given && !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(given)) { reject(ws, 'bad-code'); return; }
      let code = given, room = null;
      if (typeof message.rid === 'string' && message.rid.length <= 32) {
        for (const [candidate, item] of rooms) {
          if (item.rid === message.rid) { code = candidate; room = item; break; }
        }
        // Los IDs solo sirven para salas públicas. Las privadas exigen su código secreto.
        if (room && (!room.pub || given !== '')) {
          if (!room.pub || given !== code) {
            if (++ws.bad >= 6) reject(ws, 'bad-code', true); else reject(ws, 'bad-code');
            return;
          }
        }
      } else {
        room = rooms.get(code);
      }
      if (!room || room.closing) {
        if (++ws.bad >= 6) reject(ws, 'no-room', true); else reject(ws, 'no-room');
        return;
      }
      if (room.started) { reject(ws, 'started'); return; }
      if (room.peers.size + room.suspended.size + 1 >= MAX_PER_ROOM) { reject(ws, 'full'); return; }
      ws.id = nextId++; ws.room = code; ws.role = 'peer'; ws.playerName = clean(message.name, 14) || 'Jugador';
      const resumeToken = crypto.randomBytes(32).toString('hex');
      ws.resumeTokenHash = crypto.createHash('sha256').update(resumeToken).digest();
      room.peers.set(ws.id, ws); room.n = 1 + room.peers.size + room.suspended.size;
      send(ws, { t: 'joined', id: ws.id, token: resumeToken, code }); send(room.host, { t: 'peer_in', id: ws.id }); return;
    }

    const room = ws.room && rooms.get(ws.room);
    if (!room || room.closing) return;

    if (message.t === 'meta' && ws.role === 'host') {
      if (message.host !== undefined) room.hostName = clean(message.host, 14) || room.hostName;
      room.started = room.started || message.started === true;
      if (message.diff !== undefined) room.diff = clean(message.diff, 16);
      room.n = 1 + room.peers.size + room.suspended.size;
      room.t = Date.now(); return;
    }

    if (message.t === 'checkpoint' && ws.role === 'host') {
      let bytes = 0;
      try { bytes = Buffer.byteLength(JSON.stringify(message.d)); } catch (_) { return; }
      if (!message.d || typeof message.d !== 'object' || Array.isArray(message.d) || bytes > MAX_RELAY_DATA) {
        reject(ws, 'bad-checkpoint'); return;
      }
      room.checkpoint = message.d;
      room.checkpointAt = Date.now();
      return;
    }

    if (message.t === 'msg') {
      const d = message.d;
      if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.t !== 'string' || d.t.length > 24) {
        if (++ws.bad >= 5) reject(ws, 'bad-relay-message', true); return;
      }
      let bytes;
      try { bytes = Buffer.byteLength(JSON.stringify(d)); } catch (_) { return; }
      if (bytes > MAX_RELAY_DATA) { reject(ws, 'message-too-large', true); return; }
      const allowed = new Set(['hello','p','lk','hit','st','pk','dp','hl','lobby','start','s','lkb','pkok','pkno','heal','dmg','end','welcome','full']);
      if (!allowed.has(d.t) && !d.t.startsWith('pt_') && !d.t.startsWith('tr_')) {
        ws.bad++;
        reject(ws, 'unknown-relay-message', ws.bad >= 5); return;
      }
      if (ws.role === 'peer') {
        if (d.t === 'hello' && room.started) { reject(ws, 'started'); return; }
        send(room.host, { t: 'peer_msg', id: ws.id, d });
      } else if (ws.role === 'host') {
        if (message.to === '*') {
          for (const peer of room.peers.values()) send(peer, { t: 'msg', d });
        } else {
          const target = room.peers.get(finiteInt(message.to, 1, Number.MAX_SAFE_INTEGER, -1));
          if (target) send(target, { t: 'msg', d });
        }
      }
      return;
    }

    if (message.t === 'kick' && ws.role === 'host') {
      if (!token(ws.kickBucket, 1, 5)) { reject(ws, 'rate-limit'); return; }
      const peer = room.peers.get(finiteInt(message.id, 1, Number.MAX_SAFE_INTEGER, -1));
      if (peer) {
        room.peers.delete(peer.id);
        send(room.host, { t: 'peer_out', id: peer.id, why: 'kicked' });
        detachSocket(peer);
        try { if (peer.readyState === WebSocket.OPEN) peer.close(1000, 'Removed by host'); } catch (_) {}
      } else {
        const pending = room.suspended.get(finiteInt(message.id, 1, Number.MAX_SAFE_INTEGER, -1));
        if (pending) { clearTimeout(pending.timer); room.suspended.delete(pending.id); send(room.host, { t: 'peer_out', id: pending.id, why: 'kicked' }); }
      }
      room.n = 1 + room.peers.size + room.suspended.size;
      return;
    }

    if (message.t === 'leave' && ws.role === 'peer') { removePeer(ws, room); try { ws.close(1000, 'Player left'); } catch (_) {} return; }

    if (++ws.bad >= 5) reject(ws, 'unknown-command', true);
  });

  ws.on('close', () => {
    const code = ws.room;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) { detachSocket(ws); return; }
    if (ws.role === 'host') { if (!promoteHost(room, ws)) closeRoom(code, 'host-left'); }
    else if (ws.role === 'peer') suspendPeer(ws, room);
  });
  ws.on('error', () => { /* close realiza la limpieza idempotente */ });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { try { ws.terminate(); } catch (_) {} continue; }
    ws.alive = false;
    try { ws.ping(); } catch (_) { try { ws.terminate(); } catch (_) {} }
  }
}, 25000);
if (heartbeat.unref) heartbeat.unref();
const bucketCleanup = setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [ip, data] of ipBuckets) {
    const newest = Math.max(0, ...Object.values(data).map(b => b.at || 0));
    if (newest < cutoff) ipBuckets.delete(ip);
  }
}, 5 * 60 * 1000);
if (bucketCleanup.unref) bucketCleanup.unref();

server.listen(PORT, () => console.log('Portal Siege relay v2.6 escuchando en ' + PORT));
function shutdown() {
  clearInterval(heartbeat); clearInterval(bucketCleanup);
  for (const code of [...rooms.keys()]) closeRoom(code, 'server-shutdown');
  for (const ws of wss.clients) { try { ws.close(1001, 'Server shutdown'); } catch (_) {} }
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
