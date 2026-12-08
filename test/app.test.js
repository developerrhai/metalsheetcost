const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { estimate, validateRates } = require('../src/costing');
const rates = require('../src/default-rates.json');
const { createApp } = require('../server');
const { readDrawing } = require('../src/gemini');

test('casting price is itemised and adds up', () => {
  const q = estimate({ process: 'casting', material: 'ss304', weightKg: 2, holes: 5, machinedFaces: 3, quantity: 100 }, rates);
  assert.strictEqual(q.lines[0].amount, 1045); // 2.2 kg x 475
  assert.strictEqual(q.perPiece, Math.round(q.lines.reduce((s, l) => s + l.amount, 0) * 100) / 100);
  assert.strictEqual(q.total, Math.round(q.perPiece * 100 * 100) / 100);
});

test('sheet metal price uses blank weight and bends', () => {
  const q = estimate({ process: 'sheet_metal', material: 'ms', thicknessMm: 2, flatLengthMm: 500, flatWidthMm: 200, bends: 4 }, rates);
  assert.strictEqual(q.weightKg, 1.57);
  assert.strictEqual(q.lines.find((l) => l.label === 'Bending').amount, 48);
});

test('a larger quantity lowers the price per piece', () => {
  const part = { process: 'casting', material: 'ms', weightKg: 1 };
  assert.ok(estimate({ ...part, quantity: 500 }, rates).perPiece < estimate({ ...part, quantity: 1 }, rates).perPiece);
});

test('missing or impossible values are rejected', () => {
  assert.throws(() => estimate({ process: 'casting', material: 'unknown' }, rates), /material/);
  assert.throws(() => estimate({ process: 'casting', material: 'toString' }, rates), /material/);
  assert.throws(() => estimate({ process: 'casting', material: 'ms' }, rates), /Weight or volume/);
  assert.throws(() => estimate({ process: 'machining', material: 'ms', lengthMm: 10, widthMm: 10, heightMm: 10, weightKg: 5 }, rates), /too large/);
  assert.throws(() => estimate({ process: 'casting', material: 'ms', weightKg: -1 }, rates), /Weight/);
  assert.throws(() => validateRates({ ...rates, profitPct: -1 }, rates), /profitPct/);
});

test('API needs the password, reads a drawing and saves rates', async (t) => {
  const ratesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rhai-')), 'rates.json');
  const server = createApp({ password: 'pw', apiKey: 'k', model: 'm', ratesFile, read: async () => ({ part: { material: 'ms' } }) }).listen(0);
  t.after(() => server.close());
  const call = (url, method = 'GET', body, pw = 'pw') => fetch(`http://127.0.0.1:${server.address().port}/api/${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-app-password': pw },
    body: body && JSON.stringify(body),
  });
  assert.strictEqual((await call('rates', 'GET', undefined, 'no')).status, 401);
  assert.strictEqual((await call('read', 'POST', { data: 'AA==', mimeType: 'text/html' })).status, 400);
  assert.strictEqual((await (await call('read', 'POST', { data: 'AA==', mimeType: 'image/png' })).json()).part.material, 'ms');
  assert.strictEqual((await call('rates', 'PUT', { ...rates, profitPct: 20 })).status, 200);
  assert.strictEqual((await (await call('rates')).json()).profitPct, 20);
});

test('a busy model falls back to the next one, other errors do not', async () => {
  const busy = async ({ model }) => {
    if (model === 'a') throw Object.assign(new Error('503'), { busy: true });
    return { model };
  };
  assert.strictEqual((await readDrawing({ model: 'a,b', ask: busy })).model, 'b');
  await assert.rejects(readDrawing({ model: 'a,b', ask: async () => { throw new Error('bad key'); } }), /bad key/);
});
