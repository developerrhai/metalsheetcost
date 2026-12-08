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

async function serve(t, read, embed = async () => null) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhai-'));
  const app = createApp({ password: 'pw', apiKey: 'k', model: 'm', dataDir, read, embed });
  const server = app.listen(0);
  t.after(() => { server.close(); app.locals.store.close(); });
  const call = async (url, method = 'GET', body, pw = 'pw') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-app-password': pw },
      body: body && JSON.stringify(body),
    });
    const type = response.headers.get('content-type');
    return { status: response.status, type, body: type.includes('json') ? await response.json() : null };
  };
  return Object.assign(call, { dataDir });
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

test('similar checked drawings are given to the AI, and raw answers are kept', async (t) => {
  const seen = [];
  // Last byte decides the fake "look" of a drawing: 1 and 2 are alike, 9 is different
  const embed = async ({ data }) => (Buffer.from(data, 'base64').at(-1) === 9 ? [0, 1] : [1, 0.1 * Buffer.from(data, 'base64').at(-1)]);
  const call = await serve(t, async ({ examples }) => { seen.push(examples); return { part: AI }; }, embed);
  const png = (n) => Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from([n])]).toString('base64');

  const first = (await call('read', 'POST', { data: png(1) })).body;
  await call('jobs', 'POST', { fileHash: first.fileHash, part: { ...AI, holes: 7 }, partName: 'Bracket', note: 'always cast', verified: true });

  const alike = (await call('read', 'POST', { data: png(2) })).body;
  assert.strictEqual(alike.lookAlikes.length, 1);
  assert.match(seen[1][0], /"Bracket": process casting, material ms, .*holes 7.*always cast/);

  const other = (await call('read', 'POST', { data: png(9) })).body;
  assert.strictEqual(other.lookAlikes.length, 0);
  assert.deepStrictEqual(seen[2], []);

  await call('read', 'POST', { data: png(9), fresh: true });
  const log = new (require('better-sqlite3'))(path.join(call.dataDir, 'app.db'), { readonly: true });
  assert.strictEqual(log.prepare('SELECT COUNT(*) AS n FROM ai_log').get().n, 4);
  log.close();
});

// Test models have known sizes (made with exact dimensions in a CAD tool)
const model = (name) => fs.readFileSync(path.join(__dirname, 'models', name)).toString('base64');
const near = (actual, expected, tolerance = 0.5) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not near ${expected}`);

test('a tilted plate and a bent bracket are measured correctly', async (t) => {
  const call = await serve(t, async () => { throw new Error('AI must not be used for 3D files'); });
  const plate = (await call('read', 'POST', { data: model('plate-rotated.stp') })).body.model.parts[0].values;
  assert.strictEqual(plate.process, 'sheet_metal');
  assert.strictEqual(plate.thicknessMm, 3);
  assert.strictEqual(plate.holes, 4);
  near(plate.flatLengthMm, 200);
  near(plate.flatWidthMm, 100);
  near(plate.cutLengthMm, 600 + 4 * Math.PI * 10);

  const zipped = require('node:zlib').gzipSync(Buffer.from(model('bracket.step'), 'base64')).toString('base64');
  const bracket = (await call('read', 'POST', { data: zipped })).body.model.parts[0].values;
  assert.strictEqual(bracket.thicknessMm, 2);
  assert.strictEqual(bracket.bends, 1);
  assert.strictEqual(bracket.holes, 2);
  near(bracket.flatLengthMm, 126.3);

  assert.strictEqual((await call('read', 'POST', { data: Buffer.from('ISO-10303-21; junk').toString('base64') })).status, 400);
});

test('an assembly is split into parts, priced, saved and remembered', async (t) => {
  const call = await serve(t);
  const first = (await call('read', 'POST', { data: model('assembly.step') })).body;
  assert.deepStrictEqual(first.model.parts.map((p) => [p.qty, p.hardware]), [[1, false], [2, false], [4, true]]);
  assert.strictEqual((await call('model/' + first.fileHash)).body.parts.length, 3);

  const components = first.model.parts.map((p) => ({ ...p.values, name: p.name, qty: p.qty, material: 'ms', type: p.hardware ? 'buy' : 'make' }));
  const part = { process: 'assembly', material: 'mixed', quantity: 5, components };
  const missing = await call('estimate', 'POST', { part });
  assert.match(missing.body.error, /M8 bolt: Enter the buying price/);

  components[2].price = 6;
  const { quote } = (await call('estimate', 'POST', { part })).body;
  assert.strictEqual(quote.lines.find((l) => l.label === 'M8 bolt').amount, 24);
  assert.strictEqual(quote.lines.find((l) => l.label === 'Fitting and assembly').amount, 70); // 7 pieces x 2 min at Rs 300/hour
  assert.strictEqual(quote.total, Math.round(quote.perPiece * 5 * 100) / 100);

  await call('jobs', 'POST', { fileHash: first.fileHash, part, verified: true });
  const again = (await call('read', 'POST', { data: model('assembly.step') })).body;
  assert.strictEqual(again.saved.components[2].price, 6);
  // 3D measurements are not AI readings, so they do not count towards AI accuracy
  assert.strictEqual((await call('insights')).body.accuracy, null);
});
