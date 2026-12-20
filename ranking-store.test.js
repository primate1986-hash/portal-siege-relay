'use strict';
// Pruebas de la persistencia en Upstash contra un servidor REST SIMULADO (no se contacta con Upstash real).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createRanking, createUpstashStore } = require('./ranking');

const TOKEN = 'tok_secreto_123';
function fakeUpstash() {
  const hashes = new Map(); const state = { calls: 0, cmds: 0, fail: 0, auth: [], log: [] };
  const srv = http.createServer((q, s) => {
    let body = ''; q.on('data', c => body += c); q.on('end', () => {
      state.calls++; state.auth.push(q.headers.authorization);
      if (q.headers.authorization !== 'Bearer ' + TOKEN) { s.writeHead(401); s.end(JSON.stringify({ error: 'Unauthorized' })); return; }
      if (state.fail > 0) { state.fail--; s.writeHead(503); s.end('down'); return; }
      if (q.url !== '/pipeline') { s.writeHead(404); s.end('{}'); return; }
      const cmds = JSON.parse(body); state.cmds += cmds.length;
      const out = cmds.map(([cmd, key, ...a]) => {
        state.log.push(cmd);
        const h = hashes.get(key) || new Map();
        if (cmd === 'HSET') { h.set(a[0], a[1]); hashes.set(key, h); return { result: 1 }; }
        if (cmd === 'HDEL') { return { result: h.delete(a[0]) ? 1 : 0 }; }
        if (cmd === 'HGETALL') { return { result: [...h.entries()].flat() }; }
        return { error: 'ERR unknown command' };
      });
      s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(out));
    });
  });
  return new Promise(ok => srv.listen(0, () => ok({ srv, state, hashes, url: 'http://127.0.0.1:' + srv.address().port }))).then(x => x);
}
const rec = (o = {}) => ({ id: 'abcdef12' + Math.random().toString(36).slice(2, 8), name: 'Ana', d: 'normal', wave: 10, won: false, lvl: 14, ...o });
const mk = (f, o = {}) => createRanking({ file: null, store: createUpstashStore({ url: f.url, token: TOKEN, timeoutMs: 2000 }), ...o });

test('las marcas sobreviven a un "reinicio": se guardan en el almacén y otra instancia las recupera', async () => {
  const f = await fakeUpstash();
  try {
    const a = mk(f); await a.ready;
    a.submit(rec({ id: 'persist0001', name: 'Pepe', wave: 20, lvl: 22 }), '1.1.1.1');
    a.submit(rec({ id: 'persist0002', name: 'Eva', d: 'hard', wave: 5, lvl: 8 }), '1.1.1.2');
    await a.flush();
    assert.equal(a.stats().pending, 0);
    const b = mk(f); await b.ready;                                   // instancia nueva = servidor reiniciado
    assert.equal(b.stats().loaded, true);
    assert.deepEqual(b.top('normal').map(x => x.name), ['Pepe']);
    assert.deepEqual(b.top('hard').map(x => x.name), ['Eva']);
    assert.ok(f.state.auth.every(x => x === 'Bearer ' + TOKEN));
  } finally { f.srv.close(); }
});
test('agrupa escrituras (pipeline) y las lecturas del ranking no gastan comandos', async () => {
  const f = await fakeUpstash();
  try {
    const a = mk(f); await a.ready; const base = f.state.cmds;
    for (let i = 0; i < 5; i++) a.submit(rec({ id: 'batch000' + i + 'zz', wave: 5 + i, lvl: 9 + i }), '2.2.2.' + i);
    await a.flush();
    assert.equal(f.state.cmds - base, 5, '5 marcas = 5 HSET');
    const calls = f.state.calls; for (let i = 0; i < 50; i++) a.top('normal');
    assert.equal(f.state.calls, calls, 'leer el ranking sale de memoria: 0 peticiones');
  } finally { f.srv.close(); }
});
test('si el almacén falla, la marca queda pendiente y se guarda al recuperarse (sin perderla)', async () => {
  const f = await fakeUpstash();
  try {
    const a = mk(f); await a.ready;
    f.state.fail = 2;                                                 // las dos siguientes peticiones devuelven 503
    a.submit(rec({ id: 'retry00001', name: 'Luz', wave: 12, lvl: 15 }), '3.3.3.3');
    await a.flush();
    assert.equal(a.stats().pending, 1); assert.match(a.stats().lastError, /HTTP 503/);
    assert.equal(a.top('normal')[0].name, 'Luz', 'el ranking en memoria sigue funcionando');
    await a.flush(); await a.flush();                                 // 2.º fallo y luego éxito
    assert.equal(a.stats().pending, 0); assert.equal(a.stats().lastError, '');
    const b = mk(f); await b.ready; assert.equal(b.top('normal')[0].name, 'Luz');
  } finally { f.srv.close(); }
});
test('si el almacén no responde al arrancar, el servidor funciona y recupera los datos al volver (sin perder lo nuevo)', async () => {
  const f = await fakeUpstash();
  try {
    const seed = mk(f); await seed.ready; seed.submit(rec({ id: 'seed000001', name: 'Vieja', wave: 30, lvl: 25 }), '4.4.4.4'); await seed.flush();
    f.state.fail = 1;                                                 // la primera carga falla
    const a = mk(f); await a.ready;
    assert.equal(a.stats().loaded, false); assert.match(a.stats().lastError, /carga/);
    assert.equal(a.submit(rec({ id: 'new0000001', name: 'Nueva', wave: 3, lvl: 6 }), '4.4.4.5').ok, true, 'acepta marcas aunque aún no haya cargado');
    const t0 = Date.now(); while (!a.stats().loaded && Date.now() - t0 < 9000) await new Promise(ok => setTimeout(ok, 100));
    assert.equal(a.stats().loaded, true, 'reintenta la carga sola');
    assert.deepEqual(a.top('normal').map(x => x.name), ['Vieja', 'Nueva'], 'recupera lo antiguo y conserva lo nuevo');
    await a.flush(); assert.equal(a.stats().pending, 0);
    const b = mk(f); await b.ready; assert.deepEqual(b.top('normal').map(x => x.name), ['Vieja', 'Nueva'], 'lo nuevo también quedó guardado');
  } finally { f.srv.close(); }
});
test('token incorrecto: no se cae, informa del error y no filtra el token', async () => {
  const f = await fakeUpstash();
  try {
    const bad = createRanking({ file: null, store: createUpstashStore({ url: f.url, token: 'otro', timeoutMs: 2000 }) });
    await bad.ready;
    assert.equal(bad.stats().loaded, false); assert.match(bad.stats().lastError, /HTTP 401/);
    assert.ok(!JSON.stringify(bad.stats()).includes('otro') && !JSON.stringify(bad.stats()).includes(TOKEN));
    assert.equal(bad.submit(rec(), '5.5.5.5').ok, true);
  } finally { f.srv.close(); }
});
test('expulsar al peor de una tabla llena también lo borra del almacén (HDEL)', async () => {
  const f = await fakeUpstash();
  try {
    const a = mk(f, { maxPerBoard: 2 }); await a.ready;
    a.submit(rec({ id: 'full0001aa', wave: 5, lvl: 8 }), '6.6.6.1'); a.submit(rec({ id: 'full0002aa', wave: 6, lvl: 9 }), '6.6.6.2'); await a.flush();
    a.submit(rec({ id: 'full0003aa', wave: 9, lvl: 12 }), '6.6.6.3'); await a.flush();
    assert.ok(f.state.log.includes('HDEL'));
    const b = mk(f, { maxPerBoard: 2 }); await b.ready; assert.equal(b.size(), 2);
    assert.ok(!b.top('normal').some(x => x.wave === 5), 'el peor no vuelve tras reiniciar');
  } finally { f.srv.close(); }
});
test('adopción de datos del almacén: se validan; un registro manipulado se descarta', async () => {
  const f = await fakeUpstash();
  try {
    f.hashes.set('ps:rank:normal', new Map([['evil00001', JSON.stringify({ name: '<b>x</b>', wave: 9999, lvl: 1, won: false, t: 1 })], ['good00001', JSON.stringify({ name: 'Ok', wave: 5, lvl: 8, won: false, t: 2 })], ['roto00001', '{no es json']]));
    const a = mk(f); await a.ready;
    assert.deepEqual(a.top('normal').map(x => x.name), ['Ok']);
  } finally { f.srv.close(); }
});
test('sin variables de entorno no hay almacén externo (modo memoria/archivo)', () => {
  const saved = { u: process.env.UPSTASH_REDIS_REST_URL, t: process.env.UPSTASH_REDIS_REST_TOKEN };
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try { assert.equal(createRanking({ file: null }).stats().store, 'memory'); }
  finally { if (saved.u) process.env.UPSTASH_REDIS_REST_URL = saved.u; if (saved.t) process.env.UPSTASH_REDIS_REST_TOKEN = saved.t; }
});
