// Writes a cost sheet in the customer's own Excel layout, with live formulas.
// The layout and colours are copied from one of their cost sheets (the template), which stays
// on the server and is never part of the code.
const ExcelJS = require('exceljs');

const label = (sheet, row, column = 'C') => {
  const v = sheet.getCell(`${column}${row}`).value;
  const t = v && typeof v === 'object' ? v.result ?? (v.richText ?? []).map((r) => r.text).join('') : v;
  return String(t ?? '').trim().toLowerCase();
};

// Finds the rows of the template by their labels, because the number of parts differs from file to file
function anchors(main, parts) {
  const find = (column, test, from = 1) => {
    for (let r = from; r <= main.rowCount; r += 1) if (test(label(main, r, column))) return r;
    return 0;
  };
  const header = find('B', (v) => v === 'sr no');
  const assy = find('C', (v) => v === 'assy cost');
  const final = find('C', (v) => v.startsWith('final cost/assy'));
  const found = {
    header, assy, final,
    manpower: find('C', (v) => v === 'total manpower', assy),
    material: find('C', (v) => v === 'material', assy),
    shift: find('C', (v) => v.startsWith('grand total'), assy),
    perShift: find('C', (v) => v.startsWith('assy/'), assy),
    assyCost: find('C', (v) => v === 'final assy cost', assy),
    area: find('C', (v) => v.startsWith('area'), assy),
    rate: find('C', (v) => v.startsWith('rate/'), assy),
  };
  const sheet = parts.find((s) => label(s, 3, 'AH').startsWith('laser'));
  return header && assy && final && found.assyCost && sheet ? { ...found, partSheet: sheet } : null;
}

async function loadTemplate(buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  const [main, ...parts] = book.worksheets;
  const at = anchors(main, parts);
  return at && { main, ...at };
}

const isTemplate = async (buffer) => Boolean(await loadTemplate(buffer).catch(() => null));

const style = (cell) => structuredClone(cell.style ?? {});
const COLUMNS = (sheet) => Math.max(sheet.columnCount, 30);

function copyColumns(from, to) {
  for (let c = 1; c <= COLUMNS(from); c += 1) {
    const source = from.getColumn(c);
    if (source.width) to.getColumn(c).width = source.width;
  }
}

// Copies the look of one template row. Text is copied only when asked, so old numbers never carry over.
function copyRow(from, to, fromRow, toRow, { text = false } = {}) {
  const source = from.getRow(fromRow);
  const target = to.getRow(toRow);
  if (source.height) target.height = source.height;
  for (let c = 1; c <= COLUMNS(from); c += 1) {
    const cell = source.getCell(c);
    target.getCell(c).style = style(cell);
    if (text && (!cell.isMerged || cell.master === cell)) {
      const v = cell.value;
      if (typeof v === 'string' || (v && v.richText)) target.getCell(c).value = v;
      else if (v && typeof v.text === 'string') target.getCell(c).value = v.text; // a heading that is a link
    }
  }
}

const f = (formula, result) => ({ formula, result: Number.isFinite(result) ? result : undefined });
const ref = (name) => `'${name.replace(/'/g, "''")}'`;

function sheetName(name, used) {
  const base = String(name).replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 28) || 'Part';
  let result = base;
  for (let i = 2; used.has(result.toLowerCase()); i += 1) result = `${base} ${i}`;
  used.add(result.toLowerCase());
  return result;
}

// One sheet per sheet-metal part, a copy of the template's part sheet with this part's values
function partSheet(book, template, name, input, part, norms) {
  const to = book.addWorksheet(name, { pageSetup: structuredClone(template.pageSetup ?? {}) });
  copyColumns(template, to);
  for (const range of template.model.merges ?? []) to.mergeCells(range);
  const last = Math.max(template.rowCount, 20);
  for (let r = 1; r <= last; r += 1) {
    const source = template.getRow(r);
    if (source.height) to.getRow(r).height = source.height;
    for (let c = 1; c <= 62; c += 1) {
      const cell = source.getCell(c);
      const target = to.getRow(r).getCell(c);
      target.style = style(cell);
      if (cell.isMerged && cell.master !== cell) continue;
      // Rows 9 to 17 hold extra parts in the original; each part here has its own sheet
      const spare = r >= 9 && r <= 17 && c <= 51;
      if (spare) continue;
      if (cell.formula) target.value = { formula: cell.formula };
      else if (cell.value !== null && cell.value !== undefined) target.value = cell.value;
    }
  }
  const set = (address, value) => { to.getCell(address).value = value; };
  const sheetL = Number(input.sheetLengthMm) || norms.sheetLengthMm;
  const sheetW = Number(input.sheetWidthMm) || norms.sheetWidthMm;
  const gap = norms.blankAllowanceMm;
  set('V4', Number(input.rmRate) || norms.rmRate);
  set('X4', norms.scrapRate);
  set('AH4', norms.laserPerMin);
  set('AI4', norms.perBendStroke);
  set('A5', `PART NAME :- ${part.name}`);
  set('A8', 1);
  set('B8', null);
  set('C8', part.name);
  set('D8', 1);
  set('E8', 'CR');
  set('G8', Number(input.thicknessMm));
  set('H8', sheetL);
  set('I8', sheetW);
  set('L8', Number(input.lengthMm));
  set('M8', Number(input.widthMm));
  set('P8', f(`L8+${gap}`, Number(input.lengthMm) + gap));
  set('Q8', f(`M8+${gap}`, Number(input.widthMm) + gap));
  set('W8', Number(input.nestCount) || f('MAX(INT(S8)*INT(T8),INT(U8)*INT(V8))', part.detail.perSheet));
  set('AD8', f('AB8+AB9+AB10+AB11+AB12+AB13+AB14+AB16', part.rmPerPc));
  set('AH8', f(`AH4*${part.laserMin}`, part.process.laser));
  set('AI8', f(`AI4*${Number(input.bends) || 0}`, part.process.bending));
}

async function buildCustomerWorkbook(templateBuffer, input, result) {
  const t = await loadTemplate(templateBuffer);
  if (!t) return null;
  const { norms } = input;
  const book = new ExcelJS.Workbook();
  book.calcProperties = { fullCalcOnLoad: true };
  const used = new Set();
  const s = book.addWorksheet(sheetName(input.partNumber || 'Cost sheet', used), { pageSetup: structuredClone(t.main.pageSetup ?? {}) });
  copyColumns(t.main, s);
  const set = (address, value) => { s.getCell(address).value = value; };

  // Heading rows and the rates above the table
  for (let r = 1; r <= t.header; r += 1) copyRow(t.main, s, r, r, { text: true });
  const H = t.header;
  const R = H - 1; // the rate row
  const D = H - 4; // date row
  set(`B${D}`, 'DATE');
  // Today's date in India, whatever the server's clock zone is
  set(`C${D}`, new Date(new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)));
  s.getCell(`C${D}`).numFmt = 'dd-mm-yyyy';
  set(`B${D + 1}`, 1);
  set(`C${D + 1}`, input.partNumber ?? '');
  const tubeRate = norms.tubeRmRate || norms.rmRate;
  const rates = { K: tubeRate, L: norms.scrapRate, Q: norms.perCut, R: norms.perDegreeCut, S: norms.perFlowDrill, T: norms.perTap, U: norms.perDrill, Y: norms.perBendStroke };
  for (const [column, value] of Object.entries(rates)) set(`${column}${R}`, value);

  const first = H + 1;
  const names = result.parts.map((p) => (p.type === 'sheet' ? sheetName(p.name, used) : null));
  result.parts.forEach((p, i) => {
    const r = first + i;
    const raw = input.parts[i];
    copyRow(t.main, s, p.type === 'tube' ? H + 1 : H + 2, r);
    const count = (column, key) => {
      const n = Number(raw[key]) || 0;
      set(`${column}${r}`, f(`${column}$${R}*${n}`, n * rates[column]));
    };
    set(`B${r}`, i + 1);
    set(`C${r}`, p.name);
    count('Q', 'cuts');
    count('R', 'degreeCuts');
    count('S', 'flowDrills');
    count('T', 'taps');
    count('U', 'drills');
    set(`W${r}`, p.process.milling + p.process.other);
    set(`X${r}`, p.process.forming);
    if (p.type === 'sheet') {
      set(`N${r}`, f(`${ref(names[i])}!AD8`, p.rmPerPc));
      set(`V${r}`, f(`${ref(names[i])}!AH8`, p.process.laser));
      set(`Y${r}`, f(`${ref(names[i])}!AI8`, p.process.bending));
      set(`AC${r}`, f(`${ref(names[i])}!AC18*O${r}`, p.areaTotalM2));
    } else {
      set(`V${r}`, p.process.laser);
      count('Y', 'bends');
      if (p.type === 'tube') {
        set(`D${r}`, norms.tubeLengthMm);
        set(`E${r}`, Number(raw.lengthMm));
        set(`F${r}`, p.detail.tubeKg);
        set(`G${r}`, f(`F${r}/(D${r}/E${r})`, p.detail.finishKg));
        set(`H${r}`, Number(raw.nestCount) || f(`INT(D${r}/E${r})`, p.detail.perSheet));
        set(`I${r}`, f(`H${r}*G${r}`, p.detail.tubeKg - p.detail.scrapKg));
        set(`J${r}`, f(`F${r}-I${r}`, p.detail.scrapKg));
        set(`K${r}`, f(`F${r}*K$${R}`, p.detail.tubeKg * tubeRate));
        set(`L${r}`, f(`L$${R}*J${r}`, p.detail.scrapKg * norms.scrapRate));
        set(`M${r}`, f(`K${r}-L${r}`, p.rmPerPc * p.detail.perSheet));
        set(`N${r}`, f(`M${r}/H${r}`, p.rmPerPc));
        const perimeter = Number(raw.tubePerimeterMm) || 0;
        set(`AC${r}`, f(`E${r}*${perimeter}/1000000*O${r}`, p.areaTotalM2));
      } else {
        set(`N${r}`, p.rmPerPc);
        set(`AC${r}`, p.areaTotalM2);
      }
    }
    set(`O${r}`, p.qty);
    set(`P${r}`, f(`O${r}*N${r}`, p.rmTotal));
    set(`Z${r}`, f(`Q${r}+R${r}+S${r}+T${r}+V${r}+U${r}+Y${r}+X${r}+W${r}`, p.processPerPc));
    set(`AA${r}`, f(`Z${r}*O${r}`, p.processTotal));
    set(`AB${r}`, f(`AA${r}+P${r}`, p.total));
  });

  const lastPart = first + result.parts.length - 1;
  const sums = lastPart + 1;
  const total = (key) => result.parts.reduce((a, p) => a + p[key], 0);
  copyRow(t.main, s, t.assy - 3, sums);
  set(`P${sums}`, f(`SUM(P${first}:P${lastPart})`, total('rmTotal')));
  set(`AA${sums}`, f(`SUM(AA${first}:AA${lastPart})`, total('processTotal')));
  set(`AB${sums}`, f(`SUM(AB${first}:AB${lastPart})`, total('total')));
  set(`AC${sums}`, f(`SUM(AC${first}:AC${lastPart})`, result.assembly.areaM2));

  // Assembly: people, their materials, and how many assemblies a shift makes
  const assy = sums + 3;
  copyRow(t.main, s, t.assy, assy, { text: true });
  const templatePeople = t.manpower - t.assy - 2;
  const consumables = Array.from({ length: Math.max(templatePeople, 1) }, (_, i) => t.main.getCell(`O${t.assy + 1 + i}`));
  const valueOf = (cell) => Number(cell.value?.result ?? cell.value) || 0;
  const sameConsumables = norms.people.length === consumables.length
    && consumables.reduce((a, c) => a + valueOf(c), 0) === norms.consumablesPerShift;
  norms.people.forEach((person, i) => {
    const r = assy + 1 + i;
    const from = t.assy + 1 + Math.min(i, consumables.length - 1);
    copyRow(t.main, s, from, r, { text: sameConsumables });
    set(`B${r}`, i + 1);
    set(`C${r}`, person.name);
    set(`K${r}`, person.count);
    set(`L${r}`, person.count * person.ratePerPerson);
    if (sameConsumables) {
      const cell = consumables[i];
      set(`O${r}`, cell.formula ? f(cell.formula, valueOf(cell)) : valueOf(cell));
    } else {
      set(`O${r}`, i ? 0 : norms.consumablesPerShift);
    }
  });
  const people = norms.people.length;
  const lastPerson = assy + people;
  const lines = {
    manpower: lastPerson + 2, material: lastPerson + 3, shift: lastPerson + 4, perShift: lastPerson + 5, assyCost: lastPerson + 6,
    area: lastPerson + 10, rate: lastPerson + 11,
  };
  // Empty rows too, so the borders run on as they do in theirs
  copyRow(t.main, s, t.assy - 2, sums + 1);
  copyRow(t.main, s, t.assy - 1, sums + 2);
  copyRow(t.main, s, t.manpower - 1, lines.manpower - 1);
  for (const step of [1, 2, 3]) copyRow(t.main, s, t.assyCost + step, lines.assyCost + step, { text: true });
  copyRow(t.main, s, t.final - 1, lines.rate + 1);
  for (const [key, r] of Object.entries(lines)) copyRow(t.main, s, t[key] || t.assyCost, r, { text: true });
  const sum = (column) => (people ? `SUM(${column}${assy + 1}:${column}${lastPerson})` : '0');
  set(`K${lines.manpower}`, f(sum('L'), result.assembly.manpowerPerShift));
  set(`K${lines.material}`, f(sum('O'), norms.consumablesPerShift));
  set(`K${lines.shift}`, f(`K${lines.manpower}+K${lines.material}`, result.assembly.shiftTotal));
  set(`K${lines.perShift}`, norms.assembliesPerShift);
  set(`K${lines.assyCost}`, f(`K${lines.shift}/K${lines.perShift}`, result.assembly.shiftTotal / norms.assembliesPerShift));
  set(`C${lines.area}`, 'Area sqm');
  set(`K${lines.area}`, f(`AC${sums}`, result.assembly.areaM2));
  set(`C${lines.rate}`, 'Rate/sqm AW');
  set(`K${lines.rate}`, norms.powderRatePerM2);

  // The final row, with the same formulas as theirs
  const titles = lines.rate + 2;
  const values = titles + 1;
  copyRow(t.main, s, t.final, titles, { text: true });
  copyRow(t.main, s, t.final + 1, values);
  const amount = Object.fromEntries(result.lines.map((l) => [l.label, l.amount]));
  const base = `K${values}+L${values}+M${values}+N${values}`;
  const row = {
    K: f(`P${sums}`, amount['Raw material']),
    L: f(`AA${sums}`, amount.Process),
    M: f(`K${lines.assyCost}${norms.extraPerAssembly ? `+${norms.extraPerAssembly}` : ''}`, amount.Assembly),
    N: f(`K${lines.area}*K${lines.rate}`, amount['Powder coating']),
    O: f(`${norms.packagingPct}%*SUM(K${values}:N${values})${norms.packagingFixed ? `+${norms.packagingFixed}` : ''}`, amount.Packaging),
    P: f(`${norms.iccPct}%*K${values}`, amount['ICC on material']),
    Q: f(`${norms.rejectionPct}%*(${base})`, amount.Rejection),
    R: f(`${norms.overheadPct}%*(L${values}+M${values}+N${values})`, amount.Overhead),
    S: f(`${norms.profitPct}%*(${base})`, amount.Profit),
    T: f(`(${base}+O${values}+P${values}+Q${values}+R${values}+S${values})*${norms.transportPct}%`, amount.Transport),
    U: f(`SUM(K${values}:T${values})`, result.total),
  };
  for (const [column, value] of Object.entries(row)) set(`${column}${values}`, value);
  s.mergeCells(`U${titles}:V${titles}`);
  s.mergeCells(`U${values}:V${values}`);

  result.parts.forEach((p, i) => { if (names[i]) partSheet(book, t.partSheet, names[i], input.parts[i], p, norms); });
  return Buffer.from(await book.xlsx.writeBuffer());
}

module.exports = { buildCustomerWorkbook, isTemplate };
