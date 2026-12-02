// Portal Siege — servidor relay v2.8 (reconexión inmediata por token y reserva de 60 s)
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
const PROMOTION_ACK_MS = Math.max(1000, Number(process.env.PS_PROMOTION_ACK_MS) || 7000);
const MAX_MIGRATION_QUEUE = 128;
const MAX_EVENT_DEDUP = 8192;
const EVENT_DEDUP_TTL_MS = 10 * 60 * 1000;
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
function migrationRoster(room, candidate) {
  return [...room.peers.values()].filter(peer => peer !== candidate).map(peer => ({
    id: peer.id, name: clean(peer.playerName || 'Jugador', 14), disconnected: false
  })).concat([...room.suspended.values()].map(peer => ({
    id: peer.id, name: clean(peer.playerName || 'Jugador', 14), disconnected: true
  })));
}

function validateCheckpoint(cp) {
  if (!cp || typeof cp !== 'object' || Array.isArray(cp) || cp.v !== 1) return false;
  if (!Number.isFinite(cp.at) || !Number.isSafeInteger(cp.generation) || cp.generation < 1) return false;
  const g = cp.game;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return false;
  if (!Number.isSafeInteger(g.wave) || g.wave < 1 || g.wave > 100000) return false;
  for (const key of ['waveTimer','nextWaveTimer','coreHP','maxCoreHP']) if (!Number.isFinite(g[key])) return false;
  if (g.coreHP < 0 || g.maxCoreHP <= 0 || g.coreHP > g.maxCoreHP * 10) return false;
  if (!Array.isArray(g.batchQueue) || !Array.isArray(g.enemies)) return false;
  for (const key of ['projectiles','groundDrops','beams','arrowRains']) if (g[key] !== undefined && !Array.isArray(g[key])) return false;
  if (g.enemies.length > 5000 || g.batchQueue.length > 5000) return false;
  for (const key of ['enemies','projectiles','groundDrops','beams','arrowRains']) {
    for (const item of (g[key] || [])) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      for (const field of ['x','y','hp','maxHp']) if (item[field] !== undefined && !Number.isFinite(item[field])) return false;
    }
  }
  if (cp.players !== undefined && (!Array.isArray(cp.players) || cp.players.length > MAX_PER_ROOM || cp.players.some(p => !p || !Number.isInteger(p.pid) || p.pid < 0 || p.pid >= MAX_PER_ROOM || typeof p.name !== 'string'))) return false;
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(cp)); } catch (_) { return false; }
  return bytes > 0 && bytes <= MAX_RELAY_DATA;
}
function rememberCheckpoint(room, cp) {
  if (!validateCheckpoint(cp) || cp.generation !== (room.hostGeneration || 1)) return false;
  if (room.checkpoint && room.checkpoint !== cp) room.checkpointBackup = room.checkpoint;
  room.checkpoint = cp;
  room.checkpointAt = Date.now();
  return true;
}
function isDeduplicatedClientEvent(room, peerId, d) {
  if (!d || typeof d.eid !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(d.eid)) return false;
  const now = Date.now();
  const seen = room.eventSeen || (room.eventSeen = new Map());
  if (!room.eventSweepAt || now - room.eventSweepAt >= 30000) {
    room.eventSweepAt = now;
    for (const [oldKey, at] of seen) { if (now - at > EVENT_DEDUP_TTL_MS) seen.delete(oldKey); else break; }
  }
  const key = `${peerId}:${d.eid}`;
  if (seen.has(key)) return true;
  seen.set(key, now);
  while (seen.size > MAX_EVENT_DEDUP) seen.delete(seen.keys().next().value);
  return false;
}

function finishMigration(room, candidate, generation) {
  const migration = room && room.migration;
  if (!migration || migration.candidate !== candidate || migration.generation !== generation || room.closing) return false;
  clearTimeout(migration.timer);
  room.migration = null;
  room.host = candidate;
  candidate.role = 'host';
  room.hostGeneration = generation;
  room.hostName = clean(candidate.playerName || room.hostName, 14) || room.hostName;
  room.n = 1 + room.peers.size + room.suspended.size;
  room.t = Date.now();
  // La autoridad solo se anuncia después de que el cliente confirma la restauración.
  for (const peer of room.peers.values()) send(peer, { t: 'host_changed', v: 1, generation });
  // Los mensajes iniciales del sucesor (meta/lobby/party) se retienen hasta confirmar.
  for (const item of migration.outbound) {
    if (item.t === 'msg') {
      if (item.to === '*') for (const peer of room.peers.values()) send(peer, { t: 'msg', d: item.d });
      else {
        const target = room.peers.get(item.to);
        if (target) send(target, { t: 'msg', d: item.d });
      }
    } else if (item.t === 'meta') {
      if (item.host !== undefined) room.hostName = clean(item.host, 14) || room.hostName;
      room.started = room.started || item.started === true;
      if (item.diff !== undefined) room.diff = clean(item.diff, 16);
    } else if (item.t === 'checkpoint') {
      rememberCheckpoint(room, item.d);
    }
  }
  for (const item of (migration.inbound || [])) {
    const peer = room.peers.get(item.id);
    if (peer) send(candidate, { t: 'peer_msg', id: item.id, d: item.d });
  }
  return true;
}
function tryNextPromotion(room) {
  const migration = room && room.migration;
  if (!migration || room.closing) return false;
  clearTimeout(migration.timer);
  migration.candidate = null;
  while (migration.candidates.length) {
    const candidate = migration.candidates.shift();
    if (!candidate || candidate.readyState !== WebSocket.OPEN || candidate.role !== 'peer') continue;
    room.peers.delete(candidate.id);
    candidate.role = 'candidate';
    migration.candidate = candidate;
    const checkpoint = room.checkpoint;
    const checkpointAgeMs = Math.max(0, Date.now() - (room.checkpointAt || Date.now()));
    const sent = send(candidate, {
      t: 'promote', v: 1, generation: migration.generation, checkpoint, checkpointBackup: room.checkpointBackup || null,
      checkpointAgeMs, checkpointStale: checkpointAgeMs > 5000,
      peers: migrationRoster(room, candidate)
    });
    if (!sent) {
      candidate.role = 'peer';
      migration.candidate = null;
      continue;
    }
    migration.timer = setTimeout(() => {
      if (!room.migration || room.migration.candidate !== candidate) return;
      // Un sucesor que no confirma no puede seguir ocupando el puesto de anfitrión.
      migration.candidate = null;
      candidate.role = null;
      detachSocket(candidate);
      try { if (candidate.readyState === WebSocket.OPEN) candidate.close(4002, 'Host promotion timeout'); } catch (_) {}
      tryNextPromotion(room);
    }, PROMOTION_ACK_MS);
    if (migration.timer.unref) migration.timer.unref();
    return true;
  }
  closeRoom(migration.code, 'host-migration-failed');
  return false;
}
function promoteHost(room, oldHost) {
  if (!room || room.closing || room.host !== oldHost) return false;
  if (!validateCheckpoint(room.checkpoint)) return false;
  const candidates = [...room.peers.values()]
    .filter(peer => peer.readyState === WebSocket.OPEN && peer.role === 'peer')
    .sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0) || a.id - b.id);
  if (!candidates.length) return false;
  // La sala entra en estado de migración. Ningún candidato es autoridad hasta confirmar.
  const code = oldHost.room || [...rooms.entries()].find(([, value]) => value === room)?.[0];
  room.host = null;
  detachSocket(oldHost);
  room.migration = {
    code,
    candidates, candidate: null, generation: (room.hostGeneration || 1) + 1,
    timer: null, outbound: []
  };
  return tryNextPromotion(room);
}

function closeRoom(code, reason = 'host-left') {
  const room = rooms.get(code);
  if (!room || room.closing) return;
  room.closing = true;
  if (room.migration && room.migration.timer) clearTimeout(room.migration.timer);
  room.migration = null;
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
  const body = JSON.stringify({ ok: true, service: 'portal-siege-relay', version: '2.8.0', rooms: rooms.size,
    publicRooms: [...rooms.values()].filter(r => r.pub && !r.closing).length,
    connections: wss ? wss.clients.size : 0 });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
});

let wss;
wss = new WebSocketServer({ server, maxPayload: MAX_MSG, perMessageDeflate: false, clientTracking: true });
wss.on('connection', (ws, req) => {
  if (wss.clients.size > MAX_CONNECTIONS) { ws.close(1013, 'Server busy'); return; }
  ws.alive = true; ws.room = null; ws.role = null; ws.id = 0; ws.bad = 0; ws.connectedAt = Date.now();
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
        n: 1, started: false, diff: clean(message.diff, 16), t: Date.now(), closing: false, checkpoint: null, checkpointBackup: null, checkpointAt: 0, eventSeen: new Map(), hostGeneration: 1, migration: null };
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

    // Confirmación explícita: solo el candidato actualmente designado puede cerrar la migración.
    if (message.t === 'promote_ack' && ws.role === 'candidate') {
      const migration = room.migration;
      const generation = finiteInt(message.generation, 1, Number.MAX_SAFE_INTEGER, -1);
      if (!migration || migration.candidate !== ws || generation !== migration.generation) {
        reject(ws, 'stale-promotion-ack'); return;
      }
      if (!finishMigration(room, ws, generation)) { reject(ws, 'promotion-failed'); return; }
      send(ws, { t: 'promoted', v: 1, generation });
      return;
    }

    // Durante la espera solo se almacenan mensajes iniciales del candidato; no se
    // permite que otro socket suplante al nuevo anfitrión.
    if (ws.role === 'candidate') {
      const migration = room.migration;
      if (!migration || migration.candidate !== ws) { reject(ws, 'not-promotion-candidate'); return; }
      if (message.t === 'msg' || message.t === 'meta' || message.t === 'checkpoint') {
        if (migration.outbound.length >= MAX_MIGRATION_QUEUE) { reject(ws, 'migration-queue-full'); return; }
        if (message.t === 'msg') {
          const d = message.d;
          if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.t !== 'string' || d.t.length > 24) { reject(ws, 'bad-relay-message'); return; }
          let bytes; try { bytes = Buffer.byteLength(JSON.stringify(d)); } catch (_) { return; }
          if (bytes > MAX_RELAY_DATA) { reject(ws, 'message-too-large'); return; }
          migration.outbound.push({ t: 'msg', to: message.to === '*' ? '*' : finiteInt(message.to, 1, Number.MAX_SAFE_INTEGER, -1), d });
        } else if (message.t === 'meta') migration.outbound.push({ t: 'meta', host: message.host, started: message.started, diff: message.diff });
        else {
          let bytes; try { bytes = Buffer.byteLength(JSON.stringify(message.d)); } catch (_) { return; }
          if (!validateCheckpoint(message.d)) { reject(ws, 'bad-checkpoint'); return; }
          migration.outbound.push({ t: 'checkpoint', d: message.d });
        }
      }
      return;
    }

    if (message.t === 'meta' && ws.role === 'host') {
      if (message.host !== undefined) room.hostName = clean(message.host, 14) || room.hostName;
      room.started = room.started || message.started === true;
      if (message.diff !== undefined) room.diff = clean(message.diff, 16);
      room.n = 1 + room.peers.size + room.suspended.size;
      room.t = Date.now(); return;
    }

    if (message.t === 'checkpoint' && ws.role === 'host') {
      if (!rememberCheckpoint(room, message.d)) { reject(ws, 'bad-checkpoint'); return; }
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
        if (isDeduplicatedClientEvent(room, ws.id, d)) return;
        if (room.migration) {
          const q = room.migration.inbound || (room.migration.inbound = []);
          if (q.length < MAX_MIGRATION_QUEUE) q.push({ id: ws.id, d });
        } else send(room.host, { t: 'peer_msg', id: ws.id, d });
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
    else if (ws.role === 'candidate') {
      const migration = room.migration;
      if (migration && migration.candidate === ws) { migration.candidate = null; tryNextPromotion(room); }
    }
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

server.listen(PORT, () => console.log('Portal Siege relay v2.8 escuchando en ' + PORT));
function shutdown() {
  clearInterval(heartbeat); clearInterval(bucketCleanup);
  for (const code of [...rooms.keys()]) closeRoom(code, 'server-shutdown');
  for (const ws of wss.clients) { try { ws.close(1001, 'Server shutdown'); } catch (_) {} }
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
