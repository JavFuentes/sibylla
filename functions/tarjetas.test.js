// Pruebas de tarjetas.js, sin red: el fetch se simula.
// Uso: npm --prefix functions test
const test = require('node:test');
const assert = require('node:assert/strict');
const { esVigente, _reiniciar } = require('./tarjetas');

const A = 'n-0123456789ab';
const B = 'n-ba9876543210';

function fetchFalso(respuestas) {
  const llamadas = [];
  const impl = async (url) => {
    llamadas.push(url);
    const r = respuestas.length > 1 ? respuestas.shift() : respuestas[0];
    if (r instanceof Error) throw r;
    return { ok: r.status === undefined || r.status === 200, status: r.status || 200, json: async () => r.body };
  };
  return { impl, llamadas };
}

test.beforeEach(() => { _reiniciar(); console.warn = () => {}; });

test('un id fuera de formato es falso y no lee la lista', async () => {
  const f = fetchFalso([{ body: { tarjetas: [A] } }]);
  for (const malo of ['n-card', 'no-existe-esta-tarjeta', 'n-0123456789AB', null, 7]) {
    assert.equal(await esVigente(malo, { fetchImpl: f.impl, ahora: 1000 }), false);
  }
  assert.equal(f.llamadas.length, 0);
});

test('una tarjeta de la lista es vigente, y la lista se cachea', async () => {
  const f = fetchFalso([{ body: { v: 1, tarjetas: [A, B] } }]);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 1000 }), true);
  assert.equal(await esVigente(B, { fetchImpl: f.impl, ahora: 2000 }), true);
  assert.equal(f.llamadas.length, 1);
});

test('una tarjeta ausente es falsa, y la lista se relee a lo sumo una vez por minuto', async () => {
  const f = fetchFalso([{ body: { tarjetas: [A] } }, { body: { tarjetas: [A] } }, { body: { tarjetas: [A, B] } }]);
  assert.equal(await esVigente(B, { fetchImpl: f.impl, ahora: 0 }), false);
  assert.equal(await esVigente(B, { fetchImpl: f.impl, ahora: 30_000 }), false);
  assert.equal(f.llamadas.length, 1);
  assert.equal(await esVigente(B, { fetchImpl: f.impl, ahora: 61_000 }), false);
  assert.equal(await esVigente(B, { fetchImpl: f.impl, ahora: 122_000 }), true); // build nuevo
  assert.equal(f.llamadas.length, 3);
});

test('si la lista no se puede leer, falla cerrada', async () => {
  const f = fetchFalso([new Error('sin red'), { status: 404, body: null }, { body: { otra: 1 } }]);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 0 }), false);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 61_000 }), false);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 122_000 }), false);
});

test('con la lista vieja y la relectura fallida, se usa la última buena', async () => {
  const f = fetchFalso([{ body: { tarjetas: [A] } }, new Error('caída')]);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 0 }), true);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 11 * 60_000 }), true);
  assert.equal(f.llamadas.length, 2);
});

test('la lista descarta ids fuera de formato', async () => {
  const f = fetchFalso([{ body: { tarjetas: ['n-XYZ', 'basura', A] } }]);
  assert.equal(await esVigente(A, { fetchImpl: f.impl, ahora: 0 }), true);
  _reiniciar();
  const g = fetchFalso([{ body: { tarjetas: ['n-XYZ'] } }]);
  assert.equal(await esVigente('n-XYZ', { fetchImpl: g.impl, ahora: 0 }), false);
});
