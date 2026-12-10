const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { calcPart, calcSheet, cleanNorms, parseWorkbook, nest, draftFromModel, autofill } = require('../src/costsheet');
const { createApp } = require('../server');
const { buildCustomerWorkbook, isTemplate } = require('../src/customerformat');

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
  // material 100 only: ICC 1.5, rejection 5, packaging 25, profit 10, transport 2% of 141.5
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l.amount]));
  assert.strictEqual(by['ICC on material'], 1.5);
  assert.strictEqual(by.Rejection, 5);
  assert.strictEqual(by.Profit, 10);
  assert.strictEqual(by.Transport, 2.83);
  assert.strictEqual(r.total, 144.33);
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
  const broken = await call('sheet/read', 'POST', { data: Buffer.from('ISO-10303-21;').toString('base64') });
  assert.strictEqual(broken.status, 400);
  const bad = await call('sheet/calc', 'POST', { parts: [{ name: 'x', type: 'sheet' }] });
  assert.strictEqual(bad.status, 400);
});

test('a STEP model fills the part list without the AI', async (t) => {
  const call = await serve(t, async () => { throw new Error('the AI must not be used'); });
  const data = fs.readFileSync(path.join(__dirname, 'models', 'assembly.step')).toString('base64');
  const read = await call('sheet/read', 'POST', { data, fileName: 'table.step' });
  assert.strictEqual(read.body.source, 'model');
  assert.strictEqual(read.body.sheet.partNumber, 'table');
  assert.ok(read.body.sheet.parts.length > 1);
  const priced = await call('sheet/calc', 'POST', read.body.sheet);
  assert.strictEqual(priced.status, 200);
  assert.ok(priced.body.total > 0);
});

test('a flat part bigger than the standard sheet gets its own sheet size and a warning', () => {
  const model = { parts: [{ name: 'wall', qty: 1, hardware: false, values: { process: 'sheet_metal', thicknessMm: 1, flatLengthMm: 4147, flatWidthMm: 1500, cutLengthMm: 40000, bends: 4 } }] };
  const draft = draftFromModel(model, norms, require('../src/default-rates.json'));
  assert.deepStrictEqual([draft.parts[0].sheetLengthMm, draft.parts[0].sheetWidthMm], [4200, 1600]);
  assert.match(draft.notes.join(' '), /bigger than the standard sheet/);
  assert.ok(calcSheet({ parts: draft.parts }).total > 0);
});

test('tube weight is worked out from the section, as in the customer sheet', () => {
  // 40 x 40 x 2 tube: the customer sheet says 14.318 kg per 6 m
  const p = calcPart({ name: 'tube', type: 'tube', thicknessMm: 2, tubePerimeterMm: 160, lengthMm: 703 }, norms);
  assert.strictEqual(p.detail.tubeKg, 14.318);
  assert.strictEqual(p.rmPerPc, 148.76); // the sheet rounds to 14.32 kg and gets 148.78
});

test('empty fields are filled from past sheets, and known values are kept', () => {
  const history = [{
    partNumber: 'PN1', customer: 'Steelcase', norms: cleanNorms({ assembliesPerShift: 40 }),
    parts: [{ name: 'Z Bracket', type: 'sheet', thicknessMm: 3, lengthMm: 120, widthMm: 80, laserMin: 0.59, bends: 2 }, { name: 'leveller', type: 'bought', price: 10 }],
  }];
  const draft = {
    partNumber: 'NEW', customer: '', norms,
    parts: [
      { name: 'z-bracket', type: 'sheet', thicknessMm: 3, lengthMm: 120, widthMm: 80, laserMin: '', bends: 4 },
      { name: 'other name, same size', type: 'sheet', thicknessMm: 3, lengthMm: 80, widthMm: 120 },
      { name: 'Z Bracket', type: 'sheet', thicknessMm: 2, lengthMm: 500, widthMm: 300 },
      { name: 'Leveller', type: 'bought', price: '' },
    ],
  };
  const filled = autofill(draft, history);
  assert.strictEqual(filled.parts[0].laserMin, 0.59);
  assert.strictEqual(filled.parts[0].bends, 4); // what the drawing says wins
  assert.strictEqual(filled.parts[0].auto.laserMin, 'PN1');
  assert.strictEqual(filled.parts[1].laserMin, 0.59);
  assert.strictEqual(filled.parts[2].laserMin, undefined); // same name, different size
  assert.strictEqual(filled.parts[3].price, 10);
  assert.strictEqual(filled.norms.assembliesPerShift, 20);

  // The same part number again: the saved sheet comes back whole
  const repeat = autofill({ ...draft, partNumber: 'pn-1' }, history);
  assert.deepStrictEqual(repeat.parts.map((p) => p.name), ['Z Bracket', 'leveller']);
  assert.strictEqual(repeat.parts[1].auto.price, 'PN1');
  assert.strictEqual(repeat.norms.assembliesPerShift, 40);
  assert.strictEqual(repeat.customer, 'Steelcase');
  assert.strictEqual(repeat.readParts.length, 4);
});

test('the Excel download follows the customer layout, with live formulas', async () => {
  const template = new ExcelJS.Workbook();
  const main = template.addWorksheet('sheet1');
  Object.entries({ B5: 'Sr No', B6: 1, B7: 2, C10: 'Assy Cost', C11: 'Welding', O11: 100, C13: 'Total Manpower', C14: 'Material', C15: 'Grand Total/12 Hr Shift', C16: 'Assy/12 Hr', C17: 'Final Assy Cost', C19: 'Area sqm', C20: 'Rate/sqm AW', C22: 'Final Cost/Assy', K22: 'RM Cost', U22: 'Grand total' })
    .forEach(([a, v]) => { main.getCell(a).value = v; });
  const part = template.addWorksheet('plate');
  part.getCell('AH3').value = 'LASER (MIN)';
  part.getCell('AB8').value = { formula: 'Z8-AA8' };
  const buffer = Buffer.from(await template.xlsx.writeBuffer());
  assert.strictEqual(await isTemplate(buffer), true);
  assert.strictEqual(await isTemplate(await sampleWorkbook()), false);

  const input = {
    partNumber: 'PN7', norms: cleanNorms({ rmRate: 85, tubeRmRate: 95 }),
    parts: [
      { name: 'post', type: 'tube', qty: 2, thicknessMm: 2, tubePerimeterMm: 160, lengthMm: 685, taps: 2 },
      { name: 'cover', type: 'sheet', qty: 1, thicknessMm: 2, lengthMm: 810, widthMm: 200, laserMin: 5.28, bends: 2, rmRate: 74 },
      { name: 'nut', type: 'bought', qty: 20, price: 3 },
    ],
  };
  const result = calcSheet(input);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await buildCustomerWorkbook(buffer, input, result));
  assert.deepStrictEqual(book.worksheets.map((w) => w.name), ['PN7', 'cover']);
  const s = book.worksheets[0];
  assert.strictEqual(s.getCell('C7').value, 'cover');
  assert.strictEqual(s.getCell('N7').value.formula, "'cover'!AD8");
  assert.strictEqual(s.getCell('K6').value.formula, 'F6*K$4');
  assert.strictEqual(s.getCell('K4').value, 95);
  assert.strictEqual(book.getWorksheet('cover').getCell('V4').value, 74);
  assert.strictEqual(book.getWorksheet('cover').getCell('AH8').value.formula, 'AH4*5.28');
  let total;
  s.eachRow((row) => { const u = row.getCell('U').value; if (u?.formula?.startsWith('SUM(K')) total = u.result; });
  assert.strictEqual(total, result.total);
});
