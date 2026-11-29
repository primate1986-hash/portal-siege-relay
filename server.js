// Portal Siege · servidor de relevo (sin dependencias, solo Node 18+).
// No tiene lógica de juego: solo agrupa jugadores por código de sala y reenvía mensajes entre
// el anfitrión y sus invitados. Así funciona aunque las redes móviles bloqueen conexiones directas.
//
// Protocolo (JSON por WebSocket):
//   cliente→servidor  {t:'create'} | {t:'join',code} | {t:'msg',to?,d} | {t:'kick',id}
//   servidor→anfitrión {t:'created',code} | {t:'peer_in',id} | {t:'peer_msg',id,d} | {t:'peer_out',id}
//   servidor→invitado  {t:'joined'} | {t:'msg',d} | {t:'host_left'} | {t:'err',why}
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 2567;
const MAX_CLIENTS_PER_ROOM = 8;     // tope duro; el juego limita a 5 jugadores por partida
const MAX_ROOMS = 500;
const MAX_PAYLOAD = 512 * 1024;
const MAX_MSGS_PER_SEC = 300;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const rooms = new Map();            // código -> { code, host, clients: Map(id -> Sock), nextId }
const socks = new Set();

// ---------- WebSocket mínimo (RFC 6455: texto, ping/pong, cierre, fragmentos) ----------
class Sock {
  constructor(socket) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.alive = true; this.closed = false;
    this.frags = []; this.fragLen = 0; this.count = 0;
    this.onmessage = () => {}; this.onclose = () => {};
    socket.setNoDelay(true);
    socket.on('data', d => this._data(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  _closed() { if (this.closed) return; this.closed = true; socks.delete(this); this.onclose(); }
  _write(op, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length; let h;
    if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
    else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    h[0] = 0x80 | op;
    this.socket.write(Buffer.concat([h, payload]));
  }
  send(obj) { this._write(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj))); }
  ping() { this._write(9, Buffer.alloc(0)); }
  close(code = 1000) {
    if (this.closed || this.socket.destroyed) return;
    const p = Buffer.alloc(2); p.writeUInt16BE(code); this._write(8, p); this.socket.end();
  }
  kill() { this.socket.destroy(); }
  _data(d) {
    this.alive = true;
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.kill();
        len = Number(big); off = 10;
      }
      if (len > MAX_PAYLOAD || !masked) return this.kill();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this._frame(fin, op, payload);
      if (this.closed) return;
    }
  }
  _frame(fin, op, p) {
    if (op === 8) return this.close();
    if (op === 9) return this._write(10, p);
    if (op === 10) return;
    if (op === 1 || op === 0) {
      if (op === 1) { this.frags = [p]; this.fragLen = p.length; }
      else { this.frags.push(p); this.fragLen += p.length; if (this.fragLen > MAX_PAYLOAD) return this.kill(); }
      if (fin) { const full = Buffer.concat(this.frags); this.frags = []; this.onmessage(full.toString('utf8')); }
    }
  }
}

// ---------- Salas ----------
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = ''; for (let i = 0; i < 5; i++) c += ALPHA[crypto.randomInt(ALPHA.length)];
    if (!rooms.has(c)) return c;
  }
}
function handle(s) {
  s.room = null; s.role = null; s.id = 0;
  s.onmessage = str => {
    if (++s.count > MAX_MSGS_PER_SEC) return s.kill();
    let m; try { m = JSON.parse(str); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'create') {
      if (s.room) return;
      if (rooms.size >= MAX_ROOMS) return s.send({ t: 'err', why: 'busy' });
      const code = newCode();
      const room = { code, host: s, clients: new Map(), nextId: 1 };
      rooms.set(code, room); s.room = room; s.role = 'host';
      s.send({ t: 'created', code });
    } else if (m.t === 'join') {
      if (s.room) return;
      const room = rooms.get(String(m.code || '').toUpperCase());
      if (!room) return s.send({ t: 'err', why: 'no-room' });
      if (room.clients.size >= MAX_CLIENTS_PER_ROOM) return s.send({ t: 'err', why: 'full' });
      const id = room.nextId++;
      s.id = id; s.room = room; s.role = 'client';
      room.clients.set(id, s);
      s.send({ t: 'joined' });
      room.host.send({ t: 'peer_in', id });
    } else if (m.t === 'msg' && s.room) {
      if (s.role === 'host') {
        if (m.to === '*') { const out = JSON.stringify({ t: 'msg', d: m.d }); for (const c of s.room.clients.values()) c.send(out); }
        else { const c = s.room.clients.get(m.to); if (c) c.send({ t: 'msg', d: m.d }); }
      } else {
        s.room.host.send({ t: 'peer_msg', id: s.id, d: m.d });
      }
    } else if (m.t === 'kick' && s.role === 'host') {
      const c = s.room.clients.get(m.id); if (c) c.close();
    }
  };
  s.onclose = () => {
    const room = s.room; if (!room) return;
    if (s.role === 'host') {
      rooms.delete(room.code);
      for (const c of room.clients.values()) { c.send({ t: 'host_left' }); c.close(); }
    } else {
      room.clients.delete(s.id);
      room.host.send({ t: 'peer_out', id: s.id });
    }
  };
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end('Portal Siege relay OK · salas activas: ' + rooms.size);
});
server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const s = new Sock(socket);
  socks.add(s); handle(s);
  if (head && head.length) s._data(head);
});

// Latido: mantiene viva la conexión en proxies (Render, etc.) y limpia sockets muertos.
setInterval(() => {
  for (const s of socks) { if (!s.alive) { s.kill(); continue; } s.alive = false; s.ping(); }
}, 25000);
// Contador de mensajes: se reinicia cada segundo (antes cada 25 s, lo que expulsaba a los jugadores a los ~20 s).
setInterval(() => { for (const s of socks) s.count = 0; }, 1000);

if (require.main === module) server.listen(PORT, () => console.log('Portal Siege relay escuchando en el puerto ' + PORT));
module.exports = server;
