const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { calcPart, calcSheet, cleanNorms, parseWorkbook, nest } = require('../src/costsheet');
const { createApp } = require('../server');

const norms = cleanNorms();

test('a sheet part follows the customer cost sheet: weight, scrap and process cost', () => {
  // "power bkt" in the customer's PN32138 file: 2 mm, 250 x 130, 84 parts on a 2500 x 1250 sheet
  const p = calcPart({ name: 'power bkt', type: 'sheet', thicknessMm: 2, lengthMm: 250, widthMm: 130, nestCount: 84, laserMin: 2.438, bends: 2 }, norms);
  assert.strictEqual(p.detail.perSheet, 84);
  assert.strictEqual(p.rmPerPc, 47.43); // 0.584 kg x 85 less scrap at 30
  assert.strictEqual(p.process.laser, 36.57);
  assert.strictEqual(p.processPerPc, 46.57);
});

test('a tube part uses the whole tube and gets scrap back', () => {
  // Tube PN32138: 14.32 kg per 6 m, 703 mm needed, 8 pieces per tube
  const p = calcPart({ name: 'tube', type: 'tube', tubeKgPerLength: 14.32, lengthMm: 703, tubePerimeterMm: 160, flowDrills: 12, taps: 12, drills: 4, cuts: 2 }, norms);
  assert.strictEqual(p.rmPerPc, 148.78);
  assert.strictEqual(p.processPerPc, 186);
  assert.strictEqual(p.perPiece, 334.78);
});

test('margins follow the customer formulas', () => {
  const r = calcSheet({ parts: [{ name: 'x', type: 'bought', price: 100 }], norms: { people: [], consumablesPerShift: 0 } });
  // material 100 only: ICC 1.5, rejection 5, packaging 5, profit 10, transport 2% of 121.5
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l.amount]));
  assert.strictEqual(by['ICC on material'], 1.5);
  assert.strictEqual(by.Rejection, 5);
  assert.strictEqual(by.Profit, 10);
  assert.strictEqual(by.Transport, 2.43);
  assert.strictEqual(r.total, 123.93);
});

test('assembly labour is shared by the assemblies made in one shift', () => {
  const r = calcSheet({ parts: [{ name: 'x', type: 'bought', price: 1 }] });
  assert.strictEqual(r.assembly.shiftTotal, 5540);
  assert.strictEqual(r.assembly.perAssembly, 277);
});

test('nesting tries both directions and bad input is explained', () => {
  assert.strictEqual(nest(100, 50, 2500, 1250), 25 * 25);
  assert.throws(() => calcPart({ name: 'big', type: 'sheet', thicknessMm: 2, lengthMm: 3000, widthMm: 2000 }, norms), /bigger than/);
  assert.throws(() => calcPart({ name: 'a', type: 'sheet', thicknessMm: 2 }, norms), /enter thickness/);
  assert.throws(() => calcPart({ name: 'a', type: 'bought', price: -1 }, norms), /price/);
  assert.throws(() => calcSheet({ parts: [] }), /at least one part/);
});

async function sampleWorkbook() {
  const book = new ExcelJS.Workbook();
  const s = book.addWorksheet('sheet1');
  s.getCell('C2').value = 'PN1';
  s.getCell('K4').value = 85; s.getCell('L4').value = 30;
  s.getCell('Q4').value = 5; s.getCell('T4').value = 3; s.getCell('V4').value = 15; s.getCell('Y4').value = 5;
  s.getCell('B5').value = 'Sr No';
  Object.entries({ B6: 1, C6: 'PN1', D6: 6000, E6: 703, F6: 14.32, H6: 8, O6: 1, Q6: 10, T6: 36, AC6: 0.112 }).forEach(([a, v]) => { s.getCell(a).value = v; });
  Object.entries({ B7: 2, C7: 'bracket', N7: 45.29, O7: 2, V7: 24.75, Y7: 10, Z7: 34.75, AC7: 0.01 }).forEach(([a, v]) => { s.getCell(a).value = v; });
  Object.entries({ B8: 3, C8: 'leveller', N8: 10, O8: 2 }).forEach(([a, v]) => { s.getCell(a).value = v; });
  s.getCell('C10').value = 'Assy Cost';
  Object.entries({ C11: 'Welding', K11: 2, L11: 1600, C12: 'Grinding', K12: 1, L12: 800, C13: 'Total Manpower', K13: 2400, C14: 'Material', K14: 1000, C15: 'Assy/12 Hr', K15: 10, C16: 'Rate/sqm AW', K16: 250 })
    .forEach(([a, v]) => { s.getCell(a).value = v; });
  const part = book.addWorksheet('bracket');
  Object.entries({ K8: 2, L8: 100, M8: 50, W8: 120 }).forEach(([a, v]) => { part.getCell(a).value = v; });
  return Buffer.from(await book.xlsx.writeBuffer());
}

test('an Excel cost sheet is read back into parts and rates', async () => {
  const parsed = await parseWorkbook(await sampleWorkbook());
  assert.strictEqual(parsed.partNumber, 'PN1');
  assert.deepStrictEqual(parsed.parts.map((p) => p.type), ['tube', 'sheet', 'bought']);
  assert.strictEqual(parsed.parts[0].taps, 12);
  assert.strictEqual(parsed.parts[0].cuts, 2);
  assert.strictEqual(parsed.parts[1].thicknessMm, 2);
  assert.strictEqual(parsed.parts[1].nestCount, 120);
  assert.strictEqual(parsed.parts[1].laserMin, 1.65);
  assert.strictEqual(parsed.norms.assembliesPerShift, 10);
  assert.strictEqual(parsed.norms.consumablesPerShift, 1000);
  assert.strictEqual(parsed.norms.powderRatePerM2, 250);
  assert.deepStrictEqual(parsed.norms.people, [{ name: 'Welding', count: 2, ratePerPerson: 800 }, { name: 'Grinding', count: 1, ratePerPerson: 800 }]);
  await assert.rejects(() => parseWorkbook(Buffer.from('not a workbook')), /could not be opened/);
});

async function serve(t, readSheet) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhai-sheet-'));
  const app = createApp({ password: 'pw', apiKey: 'k', model: 'm', dataDir, readSheet, read: async () => { throw new Error('unused'); }, embed: async () => null });
  const server = app.listen(0);
  t.after(() => { server.close(); app.locals.store.close(); });
  return async (url, method = 'GET', body, raw = false) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-app-password': 'pw' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, response, body: raw ? null : await response.json().catch(() => null) };
  };
}

test('cost sheets can be read from a drawing, priced, saved, downloaded and deleted', async (t) => {
  const ai = {
    partNumber: 'PN9', customer: '', assumptions: ['flat size estimated'], confidence: 'medium',
    parts: [{ name: 'plate', qty: 2, type: 'sheet', material: 'CRCA', thicknessMm: 2, lengthMm: 200, widthMm: 100, cutLengthMm: 700, bends: 2, drills: 0, taps: 0, tubePerimeterMm: 0, notes: '' }],
  };
  const call = await serve(t, async () => ({ sheet: ai, model: 'm' }));
  const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
  const read = await call('sheet/read', 'POST', { data: pdf, fileName: 'a.pdf' });
  assert.strictEqual(read.body.source, 'ai');
  assert.strictEqual(read.body.sheet.parts[0].name, 'plate');
  assert.strictEqual(read.body.sheet.norms.rmRate, 85);

  const priced = (await call('sheet/calc', 'POST', read.body.sheet)).body;
  assert.ok(priced.total > 0);
  assert.strictEqual(priced.parts[0].qty, 2);

  const saved = await call('sheets', 'POST', { ...read.body.sheet, fileHash: read.body.fileHash });
  assert.strictEqual(saved.status, 201);
  assert.strictEqual((await call('sheets')).body[0].total, priced.total);
  const changed = await call(`sheets/${saved.body.id}`, 'PUT', { ...saved.body, customer: 'Steelcase' });
  assert.strictEqual(changed.body.customer, 'Steelcase');

  const file = await call('sheet/xlsx', 'POST', saved.body, true);
  assert.match(file.response.headers.get('content-type'), /spreadsheetml/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(await file.response.arrayBuffer()));
  const text = JSON.stringify(book.getWorksheet('Cost sheet').getSheetValues());
  assert.match(text, /Grand total/);
  assert.match(text, new RegExp(String(priced.total).replace('.', '\\.')));

  assert.strictEqual((await call(`sheets/${saved.body.id}`, 'DELETE')).status, 200);
  assert.strictEqual((await call(`sheets/${saved.body.id}`)).status, 404);
});

test('an Excel upload is read without the AI, and other files are refused', async (t) => {
  const call = await serve(t, async () => { throw new Error('the AI must not be used'); });
  const excel = await call('sheet/read', 'POST', { data: (await sampleWorkbook()).toString('base64'), fileName: 'a.xlsx' });
  assert.strictEqual(excel.body.source, 'excel');
  assert.strictEqual(excel.body.sheet.parts.length, 3);
  const text = await call('sheet/read', 'POST', { data: Buffer.from('hello').toString('base64') });
  assert.strictEqual(text.status, 400);
  const step = await call('sheet/read', 'POST', { data: Buffer.from('ISO-10303-21;').toString('base64') });
  assert.strictEqual(step.status, 400);
  const bad = await call('sheet/calc', 'POST', { parts: [{ name: 'x', type: 'sheet' }] });
  assert.strictEqual(bad.status, 400);
});
