'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const http = require('node:http');

class FakeSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = []; this.alive = true; this.bufferedAmount = 0; }
  send(raw) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(JSON.parse(raw)); }
  close(code, reason) { if (this.readyState === 3) return; this.closeCode = code; this.closeReason = reason; this.readyState = 3; this.emit('close'); }
  terminate() { this.close(1006, 'terminated'); }
  ping() { this.emit('ping'); }
  take(type) { const i = this.sent.findIndex(x => x.t === type); return i < 0 ? null : this.sent.splice(i, 1)[0]; }
  last(type) { return [...this.sent].reverse().find(x => x.t === type) || null; }
}
class FakeWSS extends EventEmitter {
  static instance;
  constructor(opts) { super(); this.options = opts; this.clients = new Set(); this.server = opts.server; FakeWSS.instance = this; }
  connect(ip = '127.0.0.1', headers = {}) { const s = new FakeSocket(); this.clients.add(s); s.once('close', () => this.clients.delete(s)); this.emit('connection', s, { headers, socket: { remoteAddress: ip } }); return s; }
  close(cb) { for (const s of [...this.clients]) s.close(1001, 'test end'); if (cb) cb(); }
}
FakeSocket.OPEN = 1; FakeSocket.CONNECTING = 0;

const originalLoad = Module._load;
let httpServer;
let port;
function send(ws, obj) { ws.emit('message', Buffer.from(JSON.stringify(obj)), false); }
function response(ws, type) { const v = ws.take(type); assert.ok(v, `expected ${type}, got ${JSON.stringify(ws.sent)}`); return v; }
function makeRoom(host, pub, name = 'Test') {
  send(host, { t: 'create', pub, name, host: 'Host', diff: 'Normal' });
  return response(host, 'created').code;
}
function join(host, code, name = 'Guest') {
  const p = host; // the host socket is only used to make the peer_in event visible
  const peer = FakeWSS.instance.connect('10.0.0.' + (FakeWSS.instance.clients.size + 1));
  send(peer, { t: 'join', code }); response(peer, 'joined');
  const incoming = response(p, 'peer_in');
  return { peer, id: incoming.id };
}

test('relay: public/private listing, 2/3/5 players, disconnect, reconnect and kick', async t => {
  process.env.RANK_FILE = 'off';   // los tests del relay no escriben en disco
  process.env.PORT = String(20000 + Math.floor(Math.random() * 20000));
  process.env.TRUSTED_PROXY_HOPS = '1';   // un proxy de confianza (como Render): se usa el último valor de X-Forwarded-For
  port = Number(process.env.PORT);
  Module._load = function(request, parent, isMain) {
    if (request === 'ws') return { WebSocketServer: FakeWSS, WebSocket: FakeSocket };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('./server.js');
  Module._load = originalLoad;
  httpServer = FakeWSS.instance.server;
  await new Promise(resolve => setTimeout(resolve, 80));

  await t.test('health endpoint responds with v2.3', async () => {
    const body = await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${port}/health`, res => {
      let data = ''; res.on('data', d => data += d); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    }).on('error', reject));
    assert.equal(body.status, 200);
    const h = JSON.parse(body.body); assert.equal(h.version, '2.4.1'); assert.equal(typeof h.ranking, 'number'); assert.equal(h.rankingStore, 'memory'); assert.equal(h.rankingLoaded, true);
    assert.equal(typeof h.uptimeSec, 'number'); assert.ok(h.uptimeSec >= 0); assert.ok(!Number.isNaN(Date.parse(h.startedAt)));
  });

  await t.test('private rooms never appear in public directory; code join works', () => {
    const host = FakeWSS.instance.connect('10.1.0.1');
    const code = makeRoom(host, false, 'Hidden room');
    const lister = FakeWSS.instance.connect('10.1.0.2');
    send(lister, { t: 'list' });
    const rooms = response(lister, 'rooms').rooms;
    assert.equal(rooms.some(r => r.name === 'Hidden room'), false);
    const p = FakeWSS.instance.connect('10.1.0.3');
    send(p, { t: 'join', code }); response(p, 'joined'); response(host, 'peer_in');
    p.close(1000, 'test'); host.close(1000, 'test'); lister.close(1000, 'test');
  });

  await t.test('public directory exposes public rooms and supports joining by room id', () => {
    const host = FakeWSS.instance.connect('10.1.1.1'); makeRoom(host, true, 'Listed public');
    const lister = FakeWSS.instance.connect('10.1.1.2'); send(lister, { t: 'list' });
    const room = response(lister, 'rooms').rooms.find(r => r.name === 'Listed public');
    assert.ok(room && room.pub);
    const peer = FakeWSS.instance.connect('10.1.1.3'); send(peer, { t: 'join', rid: room.id });
    response(peer, 'joined'); response(host, 'peer_in');
    peer.close(1000, 'done'); response(host, 'peer_out'); host.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('2-player room and guest disconnect update listing and permit reconnection', () => {
    const host = FakeWSS.instance.connect('10.2.0.1');
    const code = makeRoom(host, true, 'Public two');
    let peer = FakeWSS.instance.connect('10.2.0.2');
    send(peer, { t: 'join', code }); response(peer, 'joined'); response(host, 'peer_in');
    peer.close(1000, 'disconnect'); response(host, 'peer_out');
    const lister = FakeWSS.instance.connect('10.2.0.3'); send(lister, { t: 'list' });
    assert.equal(response(lister, 'rooms').rooms.find(r => r.name === 'Public two').n, 1);
    peer = FakeWSS.instance.connect('10.2.0.4'); send(peer, { t: 'join', code }); response(peer, 'joined'); response(host, 'peer_in');
    peer.close(1000, 'done'); host.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('3-player room relays messages only within its room', () => {
    const host = FakeWSS.instance.connect('10.3.0.1'); const code = makeRoom(host, true, 'Public three');
    const a = FakeWSS.instance.connect('10.3.0.2'); send(a, { t: 'join', code }); response(a, 'joined'); const aid = response(host, 'peer_in').id;
    const b = FakeWSS.instance.connect('10.3.0.3'); send(b, { t: 'join', code }); response(b, 'joined'); const bid = response(host, 'peer_in').id;
    send(a, { t: 'msg', d: { t: 'hello', name: 'A' } });
    const pm = response(host, 'peer_msg'); assert.equal(pm.id, aid); assert.equal(pm.d.name, 'A');
    send(host, { t: 'msg', to: '*', d: { t: 'lobby', players: [{pid:0,name:'Host'}] } });
    assert.equal(response(a, 'msg').d.t, 'lobby'); assert.equal(response(b, 'msg').d.t, 'lobby');
    send(host, { t: 'kick', id: aid }); response(host, 'peer_out');
    assert.equal(a.readyState, 3); assert.ok(a.closeReason === 'Removed by host');
    b.close(1000, 'done'); response(host, 'peer_out'); host.close(1000, 'done');
    assert.ok(aid !== bid);
  });

  await t.test('5-player room enforces cap; sixth player rejected', () => {
    const host = FakeWSS.instance.connect('10.4.0.1'); const code = makeRoom(host, true, 'Public five');
    const peers = [];
    for (let i = 0; i < 4; i++) {
      const p = FakeWSS.instance.connect(`10.4.0.${i+2}`); send(p, { t: 'join', code }); response(p, 'joined'); response(host, 'peer_in'); peers.push(p);
    }
    const lister = FakeWSS.instance.connect('10.4.0.8'); send(lister, { t: 'list' });
    assert.equal(response(lister, 'rooms').rooms.find(r => r.name === 'Public five').n, 5);
    const extra = FakeWSS.instance.connect('10.4.0.9'); send(extra, { t: 'join', code }); assert.equal(response(extra, 'err').why, 'full');
    for (const p of peers) p.close(1000, 'done');
    for (let i = 0; i < 4; i++) response(host, 'peer_out');
    host.close(1000, 'done'); extra.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('host disconnect migrates authority when a recent checkpoint exists', () => {
    const host = FakeWSS.instance.connect('10.5.0.1'); const code = makeRoom(host, true, 'Migrating room');
    const a = FakeWSS.instance.connect('10.5.0.2'); send(a, { t: 'join', code, name: 'Alice' }); response(a, 'joined'); response(host, 'peer_in');
    const b = FakeWSS.instance.connect('10.5.0.3'); send(b, { t: 'join', code, name: 'Bob' }); response(b, 'joined'); response(host, 'peer_in');
    const checkpoint = { wave: 7, core: 12345, monsters: [{ id: 9, hp: 50 }], party: [{ leader: 1, members: [1, 2] }], trade: { phase: 'prep', escrow: true } };
    send(host, { t: 'checkpoint', d: checkpoint });
    host.close(1000, 'host quit');
    const promotion = response(a, 'promote');
    assert.deepEqual(promotion.checkpoint, checkpoint);
    assert.equal(a.role, 'host');
    assert.ok(b.sent.some(x => x.t === 'host_changed'));
    send(a, { t: 'msg', to: '*', d: { t: 'lobby', players: [] } });
    assert.ok(b.sent.some(x => x.t === 'msg' && x.d.t === 'lobby'));
    a.close(1000, 'second host quit without publishing a new checkpoint');
    assert.ok(b.sent.some(x => x.t === 'host_left'), 'stale checkpoint must not be reused');
    b.close(1000, 'last player quit');
  });

  await t.test('host disconnect without a recent checkpoint still closes the room safely', () => {
    const host = FakeWSS.instance.connect('10.5.1.1'); const code = makeRoom(host, true, 'No checkpoint');
    const a = FakeWSS.instance.connect('10.5.1.2'); send(a, { t: 'join', code }); response(a, 'joined'); response(host, 'peer_in');
    host.close(1000, 'host quit');
    assert.equal(a.readyState, 3);
    assert.ok(a.sent.some(x => x.t === 'host_left'));
  });

  await t.test('relay rejects unknown game envelope', () => {
    const host = FakeWSS.instance.connect('10.6.0.1'); const code = makeRoom(host, true, 'Protocol');
    const p = FakeWSS.instance.connect('10.6.0.2'); send(p, { t: 'join', code }); response(p, 'joined'); response(host, 'peer_in');
    send(p, { t: 'msg', d: { t: 'arbitrary-admin-command' } });
    assert.equal(response(p, 'err').why, 'unknown-relay-message');
    p.close(1000, 'done'); response(host, 'peer_out'); host.close(1000, 'done');
  });

  await t.test('bad-message strikes decay: occasional unrelated faults over a long session do not get a player kicked', () => {
    const host = FakeWSS.instance.connect('10.7.0.1'); const code = makeRoom(host, true, 'Decay');
    const p = FakeWSS.instance.connect('10.7.0.2'); send(p, { t: 'join', code }); response(p, 'joined'); response(host, 'peer_in');
    for (let i = 0; i < 4; i++) send(p, { t: 'msg', d: { t: 'arbitrary-admin-command' } });   // 4 faltas
    assert.equal(p.readyState, 1);
    p.badAt = Date.now() - 61000;                                                              // pasan >60 s sin faltas
    send(p, { t: 'msg', d: { t: 'arbitrary-admin-command' } });
    assert.equal(p.readyState, 1, 'strikes older than the window must be forgiven');
    for (let i = 0; i < 5; i++) send(p, { t: 'msg', d: { t: 'arbitrary-admin-command' } });   // ráfaga seguida: sí se expulsa
    assert.equal(p.readyState, 3, 'a burst of faults is still punished');
    response(host, 'peer_out'); host.close(1000, 'done');
  });

  await t.test('TRUSTED_PROXY_HOPS=1: a spoofed first X-Forwarded-For value cannot bypass the create rate limit', () => {
    // El cliente falsifica el primer valor; el proxy de confianza añade al final la IP real (la misma en todas).
    const hdr = fake => ({ 'x-forwarded-for': fake + ', 203.0.113.9' });
    let limited = 0;
    for (let i = 0; i < 5; i++) {
      const w = FakeWSS.instance.connect('10.8.0.1', hdr('198.51.100.' + i));
      send(w, { t: 'create', pub: false });
      if (w.sent.some(x => x.t === 'err' && x.why === 'rate-limit')) limited++;
      w.close(1000, 'x');
    }
    assert.ok(limited >= 2, 'burst of 3 creates per IP: the 4th and 5th must be rate-limited (got ' + limited + ')');
  });

  FakeWSS.instance.close();
  await new Promise(resolve => httpServer.close(resolve));
});
