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

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex').toString('base64');

async function serve(t, read) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhai-'));
  const app = createApp({ password: 'pw', apiKey: 'k', model: 'm', dataDir, read });
  const server = app.listen(0);
  t.after(() => { server.close(); app.locals.store.close(); });
  return async (url, method = 'GET', body, pw = 'pw') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-app-password': pw },
      body: body && JSON.stringify(body),
    });
    const type = response.headers.get('content-type');
    return { status: response.status, type, body: type.includes('json') ? await response.json() : null };
  };
}

const AI = { partName: 'Bracket', material: 'ms', process: 'casting', weightKg: 1, holes: 3, machinedFaces: 8 };

test('password, file type check and rate card', async (t) => {
  const call = await serve(t, async () => ({ part: AI }));
  assert.strictEqual((await call('rates', 'GET', undefined, 'no')).status, 401);
  assert.strictEqual((await call('read', 'POST', { data: Buffer.from('<html>').toString('base64') })).status, 400);
  assert.strictEqual((await call('rates', 'PUT', { ...rates, profitPct: 20 })).status, 200);
  assert.strictEqual((await call('rates')).body.profitPct, 20);
});

test('corrections are saved, reused and sent to the AI as lessons', async (t) => {
  const seen = [];
  const call = await serve(t, async ({ lessons }) => { seen.push(lessons); return { part: AI }; });
  const first = (await call('read', 'POST', { data: PNG, fileName: 'a.png' })).body;
  assert.strictEqual(first.source, 'ai');
  assert.strictEqual((await call('files/' + first.fileHash)).type, 'image/png');

  const part = { ...AI, holes: 5, quantity: 10 };
  const job = (await call('jobs', 'POST', { fileHash: first.fileHash, part, partName: 'Bracket', verified: true, status: 'draft' })).body;
  assert.match(job.number, /^RT-[0-9]{4}-0001$/);

  const again = (await call('read', 'POST', { data: PNG })).body;
  assert.strictEqual(again.source, 'memory');
  assert.strictEqual(again.part.holes, 5);
  assert.strictEqual(seen.length, 1);

  await call('read', 'POST', { data: PNG, fresh: true });
  assert.match(seen[1].join(' '), /holes was read as 3, correct was 5/);

  const insights = (await call('insights')).body;
  assert.strictEqual(insights.accuracy, 80);
  assert.deepStrictEqual(insights.corrected, [{ field: 'holes', count: 1 }]);
});

test('a status change keeps the quoted price, and actual prices calibrate new ones', async (t) => {
  const call = await serve(t, async () => ({ part: AI }));
  const part = { ...AI, quantity: 1 };
  const jobs = [];
  for (let i = 0; i < 3; i++) jobs.push((await call('jobs', 'POST', { part })).body);
  await call('rates', 'PUT', { ...rates, profitPct: 50 });
  const sent = (await call('jobs/' + jobs[0].id, 'PUT', { status: 'sent' })).body;
  assert.strictEqual(sent.quote.perPiece, jobs[0].quote.perPiece);
  assert.strictEqual((await call('estimate', 'POST', { part })).body.calibration.factor, null);
  for (const job of jobs) await call('jobs/' + job.id, 'PUT', { actualPrice: job.quote.perPiece * 1.2 });
  const result = (await call('estimate', 'POST', { part })).body;
  assert.ok(Math.abs(result.calibration.factor - 1.2) < 0.001);
  assert.strictEqual(result.similar.length, 3);
  assert.deepStrictEqual(result.breaks.map((b) => b.quantity), [1, 10, 50, 100, 500]);
  assert.strictEqual((await call('jobs/' + jobs[0].id, 'DELETE')).status, 200);
  assert.strictEqual((await call('jobs/' + jobs[0].id)).status, 404);
  assert.strictEqual((await call('jobs', 'POST', { part, status: 'paid' })).status, 400);
});

test('a busy model falls back to the next one, other errors do not', async () => {
  const busy = async ({ model }) => {
    if (model === 'a') throw Object.assign(new Error('503'), { busy: true });
    return { model };
  };
  assert.strictEqual((await readDrawing({ model: 'a,b', ask: busy })).model, 'b');
  await assert.rejects(readDrawing({ model: 'a,b', ask: async () => { throw new Error('bad key'); } }), /bad key/);
});
