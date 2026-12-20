// Portal Siege — servidor relay v2.4.1 (relay + ranking global)
// npm install && npm start (PORT lo asigna Render/Railway).
'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { createRanking } = require('./ranking');

const PORT = Number(process.env.PORT) || 8080;
const MAX_ROOMS = 200;
const MAX_PER_ROOM = 5;
const MAX_CONNECTIONS = 1000;
const MAX_MSG = 256 * 1024;
const MAX_RELAY_DATA = 220 * 1024;
const VERSION = '2.4.1';
const STARTED_AT = Date.now();
// Faltas leves (JSON roto, mensaje desconocido…): se acumulan solo dentro de una ventana; pasado ese tiempo sin faltas se perdonan.
const BAD_WINDOW_MS = 60 * 1000;
// Proxies de confianza delante del servidor (Render, etc.). 0 = comportamiento anterior (primer valor de X-Forwarded-For).
// Con N > 0 se toma el valor N-ésimo CONTANDO DESDE LA DERECHA: el que añadió tu propio proxy y el cliente no puede falsificar.
const TRUSTED_PROXY_HOPS = Math.max(0, Math.floor(Number(process.env.TRUSTED_PROXY_HOPS) || 0));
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
  const forwarded = req.headers['x-forwarded-for'];
  const list = typeof forwarded === 'string' ? forwarded.split(',').map(x => x.trim()).filter(Boolean) : [];
  let ip = '';
  if (list.length) ip = TRUSTED_PROXY_HOPS > 0 ? (list[list.length - TRUSTED_PROXY_HOPS] || list[0]) : list[0];
  return ip || req.socket.remoteAddress || 'unknown';
}
// Registra una falta leve y devuelve cuántas lleva dentro de la ventana de BAD_WINDOW_MS.
function strike(ws) {
  const now = Date.now();
  if (now - (ws.badAt || 0) > BAD_WINDOW_MS) ws.bad = 0;
  ws.badAt = now;
  ws.bad += 1;
  return ws.bad;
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
      n: 1 + room.peers.size, max: MAX_PER_ROOM, diff: room.diff,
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
  // El siguiente jugador conectado asume la autoridad. Solo se permite si
  // existe un checkpoint reciente enviado explícitamente por el anfitrión.
  if (!room.checkpoint || Date.now() - room.checkpointAt > 5000) return false;
  const candidate = [...room.peers.values()].find(peer => peer.readyState === WebSocket.OPEN);
  if (!candidate) return false;
  room.peers.delete(candidate.id);
  room.host = candidate;
  candidate.role = 'host';
  room.hostName = clean(candidate.playerName || room.hostName, 14) || room.hostName;
  room.hostGeneration = (room.hostGeneration || 1) + 1;
  const roster = [...room.peers.values()].map(peer => ({ id: peer.id, name: clean(peer.playerName || 'Jugador', 14) }));
  const checkpoint = room.checkpoint;
  room.checkpoint = null; room.checkpointAt = 0; // el nuevo anfitrión debe publicar su propio estado
  send(candidate, { t: 'promote', v: 1, generation: room.hostGeneration, checkpoint, peers: roster });
  for (const peer of room.peers.values()) send(peer, { t: 'host_changed', v: 1, generation: room.hostGeneration });
  room.n = 1 + room.peers.size;
  room.t = Date.now();
  return true;
}
function closeRoom(code, reason = 'host-left') {
  const room = rooms.get(code);
  if (!room || room.closing) return;
  room.closing = true;
  rooms.delete(code);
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
  send(room.host, { t: 'peer_out', id: ws.id });
}
function reject(ws, why, close = false) {
  send(ws, { t: 'err', why });
  if (close) { try { ws.close(1008, 'Policy violation'); } catch (_) {} }
}

const ranking = createRanking({ ipOf: ipKey });   // /score y /ranking (ver ranking.js)
const server = http.createServer((req, res) => {
  if (ranking.handle(req, res)) return;
  if (req.url !== '/' && req.url !== '/health') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found'); return;
  }
  const body = JSON.stringify({ ok: true, service: 'portal-siege-relay', version: VERSION, startedAt: new Date(STARTED_AT).toISOString(), uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000), rooms: rooms.size, ranking: ranking.size(), rankingStore: ranking.stats().store, rankingLoaded: ranking.stats().loaded, rankingPending: ranking.stats().pending, rankingError: ranking.stats().lastError || undefined,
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
    try { message = JSON.parse(raw.toString()); } catch (_) { if (strike(ws) >= 4) reject(ws, 'bad-json', true); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.t !== 'string') {
      if (strike(ws) >= 4) reject(ws, 'bad-message', true); return;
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
      const room = { rid: 'r' + (nextRid++), host: ws, peers: new Map(), pub: message.pub === true,
        name: clean(message.name, 24) || 'Sala', hostName: clean(message.host, 14) || 'Anfitrión',
        n: 1, started: false, diff: clean(message.diff, 16), t: Date.now(), closing: false, checkpoint: null, checkpointAt: 0, hostGeneration: 1 };
      rooms.set(code, room); ws.room = code; ws.role = 'host';
      send(ws, { t: 'created', code, v: 2 }); return;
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
            if (strike(ws) >= 6) reject(ws, 'bad-code', true); else reject(ws, 'bad-code');
            return;
          }
        }
      } else {
        room = rooms.get(code);
      }
      if (!room || room.closing) {
        if (strike(ws) >= 6) reject(ws, 'no-room', true); else reject(ws, 'no-room');
        return;
      }
      if (room.started) { reject(ws, 'started'); return; }
      if (room.peers.size + 1 >= MAX_PER_ROOM) { reject(ws, 'full'); return; }
      ws.id = nextId++; ws.room = code; ws.role = 'peer'; ws.playerName = clean(message.name, 14) || 'Jugador';
      room.peers.set(ws.id, ws);
      send(ws, { t: 'joined' }); send(room.host, { t: 'peer_in', id: ws.id }); return;
    }

    const room = ws.room && rooms.get(ws.room);
    if (!room || room.closing) return;

    if (message.t === 'meta' && ws.role === 'host') {
      if (message.host !== undefined) room.hostName = clean(message.host, 14) || room.hostName;
      room.started = room.started || message.started === true;
      if (message.diff !== undefined) room.diff = clean(message.diff, 16);
      room.n = 1 + room.peers.size;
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
        if (strike(ws) >= 5) reject(ws, 'bad-relay-message', true); return;
      }
      let bytes;
      try { bytes = Buffer.byteLength(JSON.stringify(d)); } catch (_) { return; }
      if (bytes > MAX_RELAY_DATA) { reject(ws, 'message-too-large', true); return; }
      const allowed = new Set(['hello','p','lk','hit','st','pk','dp','hl','lobby','start','s','lkb','pkok','pkno','heal','dmg','end','welcome','full']);
      if (!allowed.has(d.t) && !d.t.startsWith('pt_') && !d.t.startsWith('tr_')) {
        reject(ws, 'unknown-relay-message', strike(ws) >= 5); return;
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
        send(room.host, { t: 'peer_out', id: peer.id });
        detachSocket(peer);
        try { if (peer.readyState === WebSocket.OPEN) peer.close(1000, 'Removed by host'); } catch (_) {}
        room.n = 1 + room.peers.size;
      }
      return;
    }

    if (strike(ws) >= 5) reject(ws, 'unknown-command', true);
  });

  ws.on('close', () => {
    const code = ws.room;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) { detachSocket(ws); return; }
    if (ws.role === 'host') { if (!promoteHost(room, ws)) closeRoom(code, 'host-left'); }
    else if (ws.role === 'peer') removePeer(ws, room);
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

server.listen(PORT, () => console.log('Portal Siege relay v' + VERSION + ' escuchando en ' + PORT + (TRUSTED_PROXY_HOPS ? ' (proxies de confianza: ' + TRUSTED_PROXY_HOPS + ')' : '')));
function shutdown() {
  clearInterval(heartbeat); clearInterval(bucketCleanup);
  const rankFlush = Promise.race([Promise.resolve(ranking.flush()).catch(() => {}), new Promise(r => setTimeout(r, 3000))]);   // guarda lo pendiente antes de salir (máx. 3 s)
  for (const code of [...rooms.keys()]) closeRoom(code, 'server-shutdown');
  for (const ws of wss.clients) { try { ws.close(1001, 'Server shutdown'); } catch (_) {} }
  wss.close(() => server.close(() => rankFlush.then(() => process.exit(0))));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
