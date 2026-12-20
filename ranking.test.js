'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRanking, validate, maxLevelForWave } = require('./ranking');

const rec = (o = {}) => ({ id: 'abcdef12' + Math.random().toString(36).slice(2, 8), name: 'Ana', d: 'normal', wave: 10, won: false, lvl: 14, ...o });

test('plausibilidad: la curva del juego deja pasar partidas reales y corta las imposibles', () => {
  assert.ok(maxLevelForWave(1) >= 4 && maxLevelForWave(1) <= 12);      // real: ~4 tras la oleada 1
  assert.ok(maxLevelForWave(40) >= 33 && maxLevelForWave(40) <= 70);   // real: ~33 en la 40
  assert.equal(validate(rec({ d: 'normal', wave: 40, lvl: 33 })).ok, true);
  assert.equal(validate(rec({ wave: 1, lvl: 99 })).why, 'implausible');
  assert.equal(validate(rec({ wave: 999 })).why, 'implausible');
  assert.equal(validate(rec({ d: 'insane', wave: 120, lvl: 60 })).ok, true);          // Insane es infinito
  assert.equal(validate(rec({ d: 'hard', wave: 42 })).why, 'implausible');            // el máximo finito es 41
});
test('validación de forma', () => {
  assert.equal(validate(null).why, 'bad-body');
  assert.equal(validate(rec({ id: 'x' })).why, 'bad-id');
  assert.equal(validate(rec({ d: 'god' })).why, 'bad-difficulty');
  assert.equal(validate(rec({ wave: 1.5 })).why, 'bad-numbers');
  assert.equal(validate(rec({ wave: '10' })).ok, true);                                // se coacciona como Number(); el cliente envía números
  assert.equal(validate(rec({ d: 'insane', won: true, wave: 50, lvl: 40 })).why, 'implausible');   // Insane no tiene victoria
  assert.equal(validate(rec({ won: true, wave: 30 })).why, 'implausible');             // ganar exige llegar a la 40
  assert.equal(validate(rec({ won: true, wave: 41, lvl: 34 })).ok, true);
  const nm = validate(rec({ name: '<img src=x onerror=1>"\'`&' })).rec.name;
  assert.match(nm, /^[^<>&"'`]+$/); assert.ok(nm.length <= 14); assert.equal(nm, 'img src=x oner');
  assert.equal(validate(rec({ name: '   ' })).rec.name, 'Jugador');
  assert.equal(validate(rec({ name: 'x'.repeat(50) })).rec.name.length, 14);
});
test('orden, un registro por jugador y solo mejora', () => {
  const r = createRanking({ file: null });
  const a = rec({ id: 'aaaaaaaa1', name: 'A', wave: 10, lvl: 15 }), b = rec({ id: 'bbbbbbbb1', name: 'B', wave: 12, lvl: 14 });
  assert.equal(r.submit(a, '1.1.1.1').rank, 1);
  assert.equal(r.submit(b, '1.1.1.2').rank, 1);                                  // B (12) supera a A (10)
  assert.deepEqual(r.top('normal').map(x => x.name), ['B', 'A']);
  r.submit({ ...a, wave: 8 }, '1.1.1.1');                                         // peor: no reemplaza
  assert.equal(r.top('normal').find(x => x.name === 'A').wave, 10);
  r.submit({ ...a, wave: 20, lvl: 20 }, '1.1.1.1');                               // mejor: reemplaza y pasa a la cabeza
  assert.deepEqual(r.top('normal').map(x => x.name), ['A', 'B']);
  assert.equal(r.size(), 2);
  assert.ok(r.top('normal').every(x => !('id' in x) && !('ih' in x)), 'no se exponen id ni huella de IP');
  const tie1 = rec({ id: 'cccccccc1', name: 'C', wave: 30, lvl: 25 }), tie2 = rec({ id: 'dddddddd1', name: 'D', wave: 30, lvl: 25 });
  r.submit(tie1, '2.2.2.2'); r.submit(tie2, '2.2.2.3');
  const names = r.top('normal').map(x => x.name); assert.ok(names.indexOf('C') < names.indexOf('D'), 'empate: gana quien llegó antes');
  r.submit({ ...tie1, name: 'Nuevo' }, '2.2.2.2');                                // renombrar sin mejorar sí se permite
  assert.ok(r.top('normal').some(x => x.name === 'Nuevo'));
});
test('tablas independientes por dificultad', () => {
  const r = createRanking({ file: null });
  r.submit(rec({ d: 'easy' }), '3.3.3.3'); r.submit(rec({ d: 'hard' }), '3.3.3.4');
  assert.equal(r.top('easy').length, 1); assert.equal(r.top('hard').length, 1); assert.equal(r.top('normal').length, 0);
});
test('límites: por IP (frecuencia y nº de identificadores) y tabla llena', () => {
  const r = createRanking({ file: null });
  for (let i = 0; i < 5; i++) assert.equal(r.submit(rec({ id: 'spam000' + i + 'zz' }), '4.4.4.4').ok, true);
  assert.equal(r.submit(rec({ id: 'spam0006zz' }), '4.4.4.4').why, 'too-many');   // 5 ids por IP y tabla
  const r2 = createRanking({ file: null });
  let limited = 0; for (let i = 0; i < 15; i++) if (r2.submit(rec({ id: 'rate' + i + 'abcdef' }), '5.5.5.5').why === 'rate-limit') limited++;
  assert.ok(limited >= 1, 'más de 10 envíos seguidos desde una IP se limitan');
  const r3 = createRanking({ file: null, maxPerBoard: 2 });
  r3.submit(rec({ id: 'full0001aa', wave: 5, lvl: 8 }), '6.6.6.1'); r3.submit(rec({ id: 'full0002aa', wave: 6, lvl: 9 }), '6.6.6.2');
  assert.equal(r3.submit(rec({ id: 'full0003aa', wave: 3, lvl: 6 }), '6.6.6.3').stored, false);   // no supera al último
  assert.equal(r3.submit(rec({ id: 'full0004aa', wave: 9, lvl: 12 }), '6.6.6.4').stored, true);    // expulsa al peor
  assert.equal(r3.size(), 2);
});
test('persistencia: guarda de forma atómica y recarga; tolera archivo corrupto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rank-')), file = path.join(dir, 'sub', 'ranking.json');
  const a = createRanking({ file }); a.submit(rec({ id: 'persist001', name: 'Pepe', wave: 15, lvl: 17 }), '7.7.7.7'); a.flush();
  assert.ok(fs.existsSync(file) && !fs.existsSync(file + '.tmp'));
  const b = createRanking({ file }); assert.equal(b.top('normal')[0].name, 'Pepe');
  fs.writeFileSync(file, '{ esto no es json'); const c = createRanking({ file }); assert.equal(c.size(), 0);
  fs.writeFileSync(file, JSON.stringify({ v: 1, boards: { normal: [{ id: 'evil00001', name: '<b>x</b>', wave: 9999, lvl: 1 }, { id: 'good00001', name: 'Ok', wave: 5, lvl: 8 }] } }));
  const d = createRanking({ file }); assert.deepEqual(d.top('normal').map(x => x.name), ['Ok'], 'los registros inválidos del archivo se descartan');
});

function call(port, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: url, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { let b = null; try { b = d ? JSON.parse(d) : null; } catch (_) { b = d; } resolve({ status: res.statusCode, headers: res.headers, body: b }); });
    });
    req.setTimeout(4000, () => { resolve({ status: 'timeout' }); req.destroy(); });
    req.on('error', reject); if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body)); req.end();
  });
}
test('HTTP: /score, /ranking, CORS preflight y límites', async () => {
  const r = createRanking({ file: null });
  const srv = http.createServer((q, s) => { if (!r.handle(q, s)) { s.writeHead(404); s.end('x'); } });
  await new Promise(ok => srv.listen(0, ok)); const port = srv.address().port;
  try {
    const pre = await call(port, 'OPTIONS', '/score', null, { Origin: 'http://localhost', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' });
    assert.equal(pre.status, 204); assert.equal(pre.headers['access-control-allow-origin'], '*'); assert.match(pre.headers['access-control-allow-headers'], /Content-Type/i);
    const ok = await call(port, 'POST', '/score', rec({ id: 'http00001a', name: 'Web', wave: 11, lvl: 15 }));
    assert.equal(ok.status, 200); assert.equal(ok.body.ok, true); assert.equal(ok.body.rank, 1); assert.equal(ok.headers['access-control-allow-origin'], '*');
    const top = await call(port, 'GET', '/ranking?d=normal'); assert.equal(top.status, 200); assert.deepEqual(top.body.map(x => x.name), ['Web']);
    assert.equal(top.headers['cache-control'], 'no-store'); assert.equal(top.headers['access-control-allow-origin'], '*');
    assert.equal((await call(port, 'GET', '/ranking?d=nada')).status, 400);
    assert.equal((await call(port, 'GET', '/ranking')).status, 400);
    assert.equal((await call(port, 'POST', '/score', '{ roto')).status, 400);
    assert.equal((await call(port, 'POST', '/score', rec({ wave: 1, lvl: 99 }))).status, 400);
    assert.equal((await call(port, 'PUT', '/score', {})).status, 405);
    const big = await call(port, 'POST', '/score', JSON.stringify({ id: 'big00001aa', pad: 'x'.repeat(5000) })).catch(e => ({ status: 'cerrado' }));
    assert.ok(big.status === 413 || big.status === 'cerrado', 'cuerpo > 2 KB rechazado, no se queda colgado (got ' + big.status + ')');
    assert.equal((await call(port, 'GET', '/otra-cosa').catch(() => ({}))).status, 404);
  } finally { await new Promise(ok => srv.close(ok)); }
});
