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
  connect(ip = '127.0.0.1') { const s = new FakeSocket(); this.clients.add(s); s.once('close', () => this.clients.delete(s)); this.emit('connection', s, { headers: {}, socket: { remoteAddress: ip } }); return s; }
  close(cb) { for (const s of [...this.clients]) s.close(1001, 'test end'); if (cb) cb(); }
}
FakeSocket.OPEN = 1; FakeSocket.CONNECTING = 0;

const originalLoad = Module._load;
let httpServer;
let port;
function send(ws, obj) { ws.emit('message', Buffer.from(JSON.stringify(obj)), false); }
function response(ws, type) { const v = ws.take(type); assert.ok(v, `expected ${type}, got ${JSON.stringify(ws.sent)}`); return v; }
function checkpoint(extra = {}) { return Object.assign({ v: 1, at: Date.now(), generation: 1, game: { wave: 7, waveTimer: 1, nextWaveTimer: 2, batchQueue: [], coreHP: 1000, maxCoreHP: 1000, enemies: [], projectiles: [], groundDrops: [], beams: [], arrowRains: [] }, players: [] }, extra); }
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
  process.env.PORT = String(20000 + Math.floor(Math.random() * 20000));
  process.env.PS_RESUME_GRACE_MS = '100';
  process.env.PS_PROMOTION_ACK_MS = '1200';
  port = Number(process.env.PORT);
  Module._load = function(request, parent, isMain) {
    if (request === 'ws') return { WebSocketServer: FakeWSS, WebSocket: FakeSocket };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('./server.js');
  Module._load = originalLoad;
  httpServer = FakeWSS.instance.server;
  await new Promise(resolve => setTimeout(resolve, 80));

  await t.test('health endpoint responds with v2.8', async () => {
    const body = await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${port}/health`, res => {
      let data = ''; res.on('data', d => data += d); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    }).on('error', reject));
    assert.equal(body.status, 200); assert.equal(JSON.parse(body.body).version, '2.8.0');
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
    peer.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('player disconnect reserves slot and resumes with same transport ID for 60-second grace', () => {
    const host = FakeWSS.instance.connect('10.2.0.1');
    const code = makeRoom(host, true, 'Public two');
    let peer = FakeWSS.instance.connect('10.2.0.2');
    send(peer, { t: 'join', code, name: 'Guest' }); const joined = response(peer, 'joined'); const id = response(host, 'peer_in').id;
    assert.equal(joined.id, id); assert.match(joined.token, /^[a-f0-9]{64}$/);
    peer.close(1006, 'network cut'); assert.equal(response(host, 'peer_pause').id, id);
    const lister = FakeWSS.instance.connect('10.2.0.3'); send(lister, { t: 'list' });
    assert.equal(response(lister, 'rooms').rooms.find(r => r.name === 'Public two').n, 2);
    peer = FakeWSS.instance.connect('10.2.0.4'); send(peer, { t: 'resume', code, token: joined.token });
    const resumed = response(peer, 'resumed'); assert.equal(resumed.id, id); assert.equal(resumed.started, false);
    assert.equal(response(host, 'peer_resume').id, id);
    send(host, { t: 'msg', to: id, d: { t: 'welcome', pid: 1 } });
    assert.equal(response(peer, 'msg').d.t, 'welcome');
    peer.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('resume succeeds immediately while old socket is still registered as active', () => {
    const host = FakeWSS.instance.connect('10.2.0.11'); const code = makeRoom(host, true, 'Fast resume');
    const oldPeer = FakeWSS.instance.connect('10.2.0.12');
    send(oldPeer, { t: 'join', code, name: 'FastGuest' });
    const joined = response(oldPeer, 'joined'); const id = response(host, 'peer_in').id;
    // Simula cambio Wi-Fi/datos: el servidor aún cree que el socket viejo sigue vivo.
    const newPeer = FakeWSS.instance.connect('10.2.0.13');
    send(newPeer, { t: 'resume', code, token: joined.token });
    const resumed = response(newPeer, 'resumed');
    assert.equal(resumed.id, id);
    assert.equal(oldPeer.readyState, 3, 'old socket is replaced');
    assert.equal(response(host, 'peer_pause').id, id);
    assert.equal(response(host, 'peer_resume').id, id);
    send(host, { t: 'msg', to: id, d: { t: 'welcome', pid: 2 } });
    assert.equal(response(newPeer, 'msg').d.t, 'welcome');
    newPeer.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done');
  });

  await t.test('expired resume token removes the reserved player after grace period', async () => {
    const host = FakeWSS.instance.connect('10.2.1.1'); const code = makeRoom(host, true, 'Expiry');
    const peer = FakeWSS.instance.connect('10.2.1.2'); send(peer, { t: 'join', code }); const joined = response(peer, 'joined'); const id = response(host, 'peer_in').id;
    peer.close(1006, 'lost'); assert.equal(response(host, 'peer_pause').id, id);
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(response(host, 'peer_out').id, id);
    const attempt = FakeWSS.instance.connect('10.2.1.3'); send(attempt, { t: 'resume', code, token: joined.token });
    assert.equal(response(attempt, 'err').why, 'resume-expired');
    attempt.close(1000, 'done'); host.close(1000, 'done');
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
    b.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done');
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
    peers[0].close(1006, 'temporary outage'); response(host, 'peer_pause');
    const extra = FakeWSS.instance.connect('10.4.0.9'); send(extra, { t: 'join', code }); assert.equal(response(extra, 'err').why, 'full');
    for (const p of peers.slice(1)) p.close(1000, 'done');
    for (let i = 0; i < 3; i++) response(host, 'peer_pause');
    host.close(1000, 'done'); extra.close(1000, 'done'); lister.close(1000, 'done');
  });

  await t.test('host disconnect promotes with a stale checkpoint and preserves room', () => {
    const host = FakeWSS.instance.connect('10.5.0.1'); const code = makeRoom(host, true, 'Migrating room');
    const a = FakeWSS.instance.connect('10.5.0.2'); send(a, { t: 'join', code, name: 'Alice' }); response(a, 'joined'); response(host, 'peer_in');
    const b = FakeWSS.instance.connect('10.5.0.3'); send(b, { t: 'join', code, name: 'Bob' }); response(b, 'joined'); response(host, 'peer_in');
    const savedCheckpoint = checkpoint({ marker: 'primary', game: Object.assign(checkpoint().game, { enemies: [{ id: 9, hp: 50, x: 1, y: 2 }] }) });
    send(host, { t: 'checkpoint', d: savedCheckpoint });
    const realNow = Date.now; Date.now = () => realNow() + 12000;
    try { host.close(1000, 'host quit after mobile background suspension'); }
    finally { Date.now = realNow; }
    const promotion = response(a, 'promote');
    assert.deepEqual(promotion.checkpoint, savedCheckpoint);
    assert.equal(promotion.checkpointBackup, null);
    assert.equal(promotion.checkpointStale, true);
    assert.ok(promotion.checkpointAgeMs >= 12000);
    assert.equal(a.role, 'candidate', 'candidate is not host before restore acknowledgement');
    assert.equal(b.sent.some(x => x.t === 'host_changed'), false, 'other clients are not notified prematurely');
    send(a, { t: 'promote_ack', generation: promotion.generation + 1 });
    assert.equal(response(a, 'err').why, 'stale-promotion-ack');
    send(a, { t: 'msg', to: '*', d: { t: 'lobby', players: [] } });
    send(a, { t: 'promote_ack', generation: promotion.generation });
    assert.equal(response(a, 'promoted').generation, promotion.generation);
    assert.equal(a.role, 'host');
    assert.ok(b.sent.some(x => x.t === 'host_changed' && x.generation === promotion.generation));
    assert.ok(b.sent.some(x => x.t === 'msg' && x.d.t === 'lobby'), 'queued startup messages flush after acknowledgement');
    // El checkpoint anterior se conserva como respaldo hasta que el sucesor publique uno nuevo.
    a.close(1000, 'successor quit before first checkpoint');
    const secondPromotion = response(b, 'promote');
    assert.deepEqual(secondPromotion.checkpoint, savedCheckpoint);
    send(b, { t: 'promote_ack', generation: secondPromotion.generation });
    assert.equal(response(b, 'promoted').generation, secondPromotion.generation);
    assert.equal(b.role, 'host');
    b.close(1000, 'last player quit');
  });


  await t.test('suspended player can resume after host migration', () => {
    const host = FakeWSS.instance.connect('10.5.2.1'); const code = makeRoom(host, true, 'Migration with suspended peer');
    const a = FakeWSS.instance.connect('10.5.2.2'); send(a, { t: 'join', code, name: 'Alice' }); const aj = response(a, 'joined'); const aid = response(host, 'peer_in').id;
    const b = FakeWSS.instance.connect('10.5.2.3'); send(b, { t: 'join', code, name: 'Bob' }); response(b, 'joined'); response(host, 'peer_in');
    const saved = checkpoint({ marker: 'live' }); send(host, { t: 'checkpoint', d: saved });
    a.close(1006, 'temporary outage'); assert.equal(response(host, 'peer_pause').id, aid);
    host.close(1000, 'host outage');
    const promotion = response(b, 'promote');
    assert.ok(promotion.peers.some(peer => peer.id === aid && peer.disconnected));
    send(b, { t: 'promote_ack', generation: promotion.generation }); response(b, 'promoted');
    const a2 = FakeWSS.instance.connect('10.5.2.4'); send(a2, { t: 'resume', code, token: aj.token });
    assert.equal(response(a2, 'resumed').id, aid);
    assert.equal(response(b, 'peer_resume').id, aid);
    b.close(1000, 'new host left before publishing a fresh checkpoint');
    const nextPromotion = response(a2, 'promote');
    assert.equal(nextPromotion.checkpoint.marker, 'live');
    send(a2, { t: 'promote_ack', generation: nextPromotion.generation }); response(a2, 'promoted');
    assert.equal(a2.role, 'host');
    a2.close(1000, 'done');
  });

  await t.test('failed promotion candidate falls back to the next connected player', () => {
    const host = FakeWSS.instance.connect('10.5.3.1'); const code = makeRoom(host, true, 'Candidate fallback');
    const a = FakeWSS.instance.connect('10.5.3.2'); send(a, { t: 'join', code, name: 'First' }); response(a, 'joined'); response(host, 'peer_in');
    const b = FakeWSS.instance.connect('10.5.3.3'); send(b, { t: 'join', code, name: 'Second' }); response(b, 'joined'); response(host, 'peer_in');
    const saved = checkpoint({ marker: 'recoverable' }); send(host, { t: 'checkpoint', d: saved });
    host.close(1000, 'host outage');
    const firstAttempt = response(a, 'promote');
    assert.equal(a.role, 'candidate');
    a.close(1006, 'candidate lost connection during restore');
    const secondAttempt = response(b, 'promote');
    assert.equal(secondAttempt.checkpoint.marker, 'recoverable');
    assert.equal(secondAttempt.generation, firstAttempt.generation);
    send(b, { t: 'promote_ack', generation: secondAttempt.generation });
    response(b, 'promoted');
    assert.equal(b.role, 'host');
    b.close(1000, 'done');
  });

  await t.test('promotion acknowledgement timeout advances to the next candidate', async () => {
    const host = FakeWSS.instance.connect('10.5.4.1'); const code = makeRoom(host, true, 'Promotion timeout');
    const a = FakeWSS.instance.connect('10.5.4.2'); send(a, { t: 'join', code, name: 'Slow candidate' }); response(a, 'joined'); response(host, 'peer_in');
    const b = FakeWSS.instance.connect('10.5.4.3'); send(b, { t: 'join', code, name: 'Ready candidate' }); response(b, 'joined'); response(host, 'peer_in');
    send(host, { t: 'checkpoint', d: checkpoint({ marker: 'timeout-recovery' }) });
    host.close(1000, 'host outage');
    const first = response(a, 'promote');
    await new Promise(resolve => setTimeout(resolve, 1300));
    const second = response(b, 'promote');
    assert.equal(second.generation, first.generation);
    send(b, { t: 'promote_ack', generation: second.generation }); response(b, 'promoted');
    assert.equal(b.role, 'host');
    b.close(1000, 'done');
  });

  await t.test('room without any checkpoint cannot invent game state', () => {
    const host = FakeWSS.instance.connect('10.5.1.1'); const code = makeRoom(host, true, 'No checkpoint');
    const a = FakeWSS.instance.connect('10.5.1.2'); send(a, { t: 'join', code }); response(a, 'joined'); response(host, 'peer_in');
    host.close(1000, 'host quit before first checkpoint');
    assert.equal(a.readyState, 3);
    assert.ok(a.sent.some(x => x.t === 'host_left'));
  });

  await t.test('two checkpoint slots rotate and invalid checkpoints are rejected', () => {
    const host = FakeWSS.instance.connect('10.5.5.1'); const code = makeRoom(host, true, 'Checkpoint backups');
    const a = FakeWSS.instance.connect('10.5.5.2'); send(a, { t: 'join', code }); response(a, 'joined'); response(host, 'peer_in');
    const first = checkpoint({ marker: 'backup-1' });
    const second = checkpoint({ marker: 'backup-2' });
    send(host, { t: 'checkpoint', d: first });
    send(host, { t: 'checkpoint', d: { v: 1, game: { enemies: 'corrupt' } } });
    assert.equal(response(host, 'err').why, 'bad-checkpoint');
    send(host, { t: 'checkpoint', d: second });
    host.close(1000, 'host outage');
    const promotion = response(a, 'promote');
    assert.equal(promotion.checkpoint.marker, 'backup-2');
    assert.equal(promotion.checkpointBackup.marker, 'backup-1');
    send(a, { t: 'promote_ack', generation: promotion.generation }); response(a, 'promoted');
    a.close(1000, 'done');
  });

  await t.test('duplicate client event IDs are relayed only once', () => {
    const host = FakeWSS.instance.connect('10.5.6.1'); const code = makeRoom(host, true, 'Deduplicate events');
    const peer = FakeWSS.instance.connect('10.5.6.2'); send(peer, { t: 'join', code }); response(peer, 'joined'); response(host, 'peer_in');
    const event = { t: 'hit', id: 12, a: 50, eid: 'session_00000001' };
    send(peer, { t: 'msg', d: event });
    assert.equal(response(host, 'peer_msg').d.eid, event.eid);
    send(peer, { t: 'msg', d: event });
    assert.equal(host.sent.some(x => x.t === 'peer_msg' && x.d.eid === event.eid), false);
    send(peer, { t: 'msg', d: Object.assign({}, event, { eid: 'session_00000002' }) });
    assert.equal(response(host, 'peer_msg').d.eid, 'session_00000002');
    peer.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done');
  });

  await t.test('relay rejects unknown game envelope', () => {
    const host = FakeWSS.instance.connect('10.6.0.1'); const code = makeRoom(host, true, 'Protocol');
    const p = FakeWSS.instance.connect('10.6.0.2'); send(p, { t: 'join', code }); response(p, 'joined'); response(host, 'peer_in');
    send(p, { t: 'msg', d: { t: 'arbitrary-admin-command' } });
    assert.equal(response(p, 'err').why, 'unknown-relay-message');
    p.close(1000, 'done'); response(host, 'peer_pause'); host.close(1000, 'done');
  });

  FakeWSS.instance.close();
  await new Promise(resolve => httpServer.close(resolve));
});
