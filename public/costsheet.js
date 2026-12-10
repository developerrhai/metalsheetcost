// Cost sheet tab: part-by-part cost breakup, like the customer's Excel cost sheet.
// Uses helpers from app.js ($, el, api, request, money, toast, guard, date).

const SHEET_TYPES = [['sheet', 'Sheet metal part'], ['tube', 'Tube part'], ['bought', 'Bought-out item'], ['manual', 'Fixed cost (from old sheet)']];
const PROCESS_FIELDS = [['cuts', 'Saw cuts'], ['degreeCuts', 'Angle cuts'], ['flowDrills', 'Flow-drill holes'], ['taps', 'Tapped holes'],
  ['drills', 'Drilled holes'], ['bends', 'Bends (strokes)'], ['forming', 'Forming (₹)'], ['milling', 'Milling (₹)']];
const PART_FIELDS = {
  sheet: [['thicknessMm', 'Thickness (mm)'], ['lengthMm', 'Flat length (mm)'], ['widthMm', 'Flat width (mm)'], ['cutLengthMm', 'Laser cut length (mm)'],
    ['laserMin', 'Laser minutes (blank = from cut length)'], ['nestCount', 'Parts per sheet (blank = automatic)'], ...PROCESS_FIELDS],
  tube: [['tubeKgPerLength', 'Tube weight, full length (kg)'], ['lengthMm', 'Length needed (mm)'], ['tubePerimeterMm', 'Tube perimeter (mm)'],
    ['nestCount', 'Parts per tube (blank = automatic)'], ...PROCESS_FIELDS],
  bought: [['price', 'Price per piece (₹)']],
  manual: [['price', 'Raw material per piece (₹)'], ['otherProcess', 'Process per piece (₹)'], ['areaM2', 'Coating area per piece (m²)']],
};
const NORM_GROUPS = [
  ['Material', [['rmRate', 'Raw material (₹/kg)'], ['scrapRate', 'Scrap sold (₹/kg)'], ['sheetLengthMm', 'Sheet length (mm)'], ['sheetWidthMm', 'Sheet width (mm)'],
    ['blankAllowanceMm', 'Gap around each part on the sheet (mm)'], ['tubeLengthMm', 'Tube full length (mm)']]],
  ['Process rates', [['laserPerMin', 'Laser (₹/min)'], ['laserMinPerMetrePerMm', 'Laser minutes per metre per mm thickness'], ['perCut', 'Saw cut (₹)'], ['perDegreeCut', 'Angle cut (₹)'],
    ['perFlowDrill', 'Flow-drill hole (₹)'], ['perTap', 'Tapped hole (₹)'], ['perDrill', 'Drilled hole (₹)'], ['perBendStroke', 'Bend stroke (₹)']]],
  ['Assembly and coating', [['consumablesPerShift', 'Weld wire, gas, power, wheels (₹ per shift)'], ['assembliesPerShift', 'Assemblies made per shift'],
    ['extraPerAssembly', 'Extra per assembly (₹)'], ['powderRatePerM2', 'Powder coating (₹/m²)']]],
  ['Margins (percent)', [['iccPct', 'Interest on material (of material)'], ['rejectionPct', 'Rejection'], ['overheadPct', 'Overhead (of process, assembly, coating)'],
    ['profitPct', 'Profit'], ['packagingPct', 'Packaging'], ['packagingFixed', 'Packaging, fixed (₹)'], ['transportPct', 'Transport']]],
];

let sheet = null; // what is on screen
let sheetResult = null;
let sheetTimer;
let sheetSaved = [];

const newPart = () => ({ name: '', qty: 1, type: 'sheet' });

function sheetBlank(extra = {}) {
  return { id: null, fileHash: null, partNumber: '', customer: '', note: '', parts: [newPart()], norms: structuredClone(sheetNorms), ...extra };
}

let sheetNorms;

async function showCostSheet() {
  sheetNorms ??= await api('sheet/norms');
  await loadSavedSheets();
  if (!sheet) openSheet(null);
  else renderSheet();
}

async function loadSavedSheets() {
  sheetSaved = await api('sheets');
  const list = $('sheetList');
  $('sheetListBox').hidden = !sheetSaved.length;
  list.replaceChildren(...sheetSaved.map((s) => el('button', { type: 'button', className: 'row sheet-row' },
    el('span', {}, el('strong', { textContent: s.partNumber || 'Cost sheet' }), el('small', { textContent: s.customer || 'No customer' })),
    el('span', { textContent: date(s.updatedAt) }),
    el('span', { className: 'amount', textContent: money(s.total) }),
  )));
  [...list.children].forEach((node, i) => node.addEventListener('click', guard(async () => {
    const full = await api(`sheets/${sheetSaved[i].id}`);
    openSheet({ ...sheetBlank(), ...full, norms: { ...sheetNorms, ...full.norms } });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  })));
}

function openSheet(value, banner) {
  sheet = value ?? sheetBlank();
  $('sheetBanner').hidden = !banner;
  if (banner) $('sheetBanner').replaceChildren(...banner);
  $('sheetWork').hidden = false;
  renderSheet();
  recalc();
}

/* ---------- drawing the editor ---------- */

function renderSheet() {
  $('sheetHeader').querySelector('[name=partNumber]').value = sheet.partNumber ?? '';
  $('sheetHeader').querySelector('[name=customer]').value = sheet.customer ?? '';
  $('sheetHeader').querySelector('[name=note]').value = sheet.note ?? '';
  $('sheetRemove').hidden = !sheet.id;
  $('sheetSaveState').textContent = sheet.id ? `Saved as cost sheet ${sheet.id}` : 'Not saved yet';
  renderParts();
  renderNorms();
}

function numberInput(value, onInput, attrs = {}) {
  const input = el('input', { type: 'number', min: 0, step: 'any', inputMode: 'decimal', value: value ?? '', ...attrs });
  input.addEventListener('input', () => { onInput(input.value); recalc(); });
  return input;
}

function renderParts() {
  $('sheetParts').replaceChildren(...sheet.parts.map((part, index) => {
    const name = el('input', { value: part.name ?? '', placeholder: 'Part name', maxLength: 80 });
    name.addEventListener('input', () => { part.name = name.value; recalc(); });
    const type = el('select', {}, ...SHEET_TYPES.map(([value, label]) => el('option', { value, textContent: label, selected: value === part.type })));
    type.addEventListener('change', () => { part.type = type.value; renderParts(); recalc(); });
    const remove = el('button', { type: 'button', className: 'btn ghost danger', textContent: 'Remove', title: 'Remove this part' });
    remove.addEventListener('click', () => { sheet.parts.splice(index, 1); renderParts(); recalc(); });
    const card = el('div', { className: 'card part-card' },
      el('div', { className: 'part-head' },
        el('label', { className: 'grow' }, 'Part', name),
        el('label', { className: 'qty' }, 'Qty in one assembly', numberInput(part.qty, (v) => { part.qty = v; }, { min: 1 })),
        el('label', {}, 'Type', type),
        remove),
      el('div', { className: 'grid' }, ...PART_FIELDS[part.type].map(([key, label]) =>
        el('label', {}, label, numberInput(part[key], (v) => { part[key] = v; })))),
      el('div', { className: 'part-sum muted' }));
    card.querySelector('.part-sum').dataset.index = index;
    return card;
  }));
}

function renderNorms() {
  const groups = NORM_GROUPS.map(([title, fields]) => el('div', {},
    el('h4', { textContent: title }),
    el('div', { className: 'grid' }, ...fields.map(([key, label]) =>
      el('label', {}, label, numberInput(sheet.norms[key], (v) => { sheet.norms[key] = v; }))))));
  const people = el('div', {}, el('h4', { textContent: 'People in assembly (per shift)' }),
    ...sheet.norms.people.map((p, i) => {
      const name = el('input', { value: p.name, placeholder: 'Job (welding, grinding…)' });
      name.addEventListener('input', () => { p.name = name.value; });
      const remove = el('button', { type: 'button', className: 'btn ghost danger', textContent: '×', title: 'Remove', ariaLabel: 'Remove this job' });
      remove.addEventListener('click', () => { sheet.norms.people.splice(i, 1); renderNorms(); recalc(); });
      return el('div', { className: 'people-row' }, name,
        el('label', {}, 'People', numberInput(p.count, (v) => { p.count = v; })),
        el('label', {}, 'Rate per person (₹/shift)', numberInput(p.ratePerPerson, (v) => { p.ratePerPerson = v; })), remove);
    }),
    el('button', { type: 'button', className: 'btn', textContent: '＋ Add a job', onclick: () => { sheet.norms.people.push({ name: '', count: 1, ratePerPerson: 0 }); renderNorms(); } }));
  $('sheetNorms').replaceChildren(...groups, people);
}

/* ---------- price ---------- */

function recalc() {
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(guard(async () => {
    const mine = sheet;
    try {
      const result = await api('sheet/calc', 'POST', mine);
      if (mine !== sheet) return;
      sheetResult = result;
      showSheetResult();
    } catch (error) {
      if (mine !== sheet) return;
      sheetResult = null;
      $('sheetTotal').textContent = '–';
      $('sheetLines').replaceChildren();
      $('sheetError').textContent = error.message;
      $('sheetError').hidden = false;
      for (const box of document.querySelectorAll('.part-sum')) box.textContent = '';
    }
  }), 350);
}

function showSheetResult() {
  $('sheetError').hidden = true;
  $('sheetTotal').textContent = money(sheetResult.total);
  $('sheetLines').replaceChildren(...sheetResult.lines.map((l) => el('div', { className: 'line' },
    el('span', { textContent: l.label }), el('span', { textContent: money(l.amount) }))));
  const a = sheetResult.assembly;
  $('sheetAssy').textContent = `Assembly labour: ${money(a.manpowerPerShift)} people + ${money(a.consumablesPerShift)} materials per shift, shared by ${sheet.norms.assembliesPerShift} assemblies. Coating area ${a.areaM2} m².`;
  sheetResult.parts.forEach((p, i) => {
    const box = document.querySelector(`.part-sum[data-index="${i}"]`);
    if (!box) return;
    const d = p.detail;
    const extra = p.type === 'sheet' || p.type === 'tube'
      ? ` · ${d.perSheet} per ${p.type === 'sheet' ? 'sheet' : 'tube'}, scrap ${d.scrapKg} kg` : '';
    box.textContent = `Material ${money(p.rmPerPc)} + process ${money(p.processPerPc)} = ${money(p.perPiece)} per piece × ${p.qty} = ${money(p.total)}${extra}`;
  });
}

/* ---------- reading a file ---------- */

async function readSheetFile(file) {
  if (file.size > 4 * 1024 * 1024) throw new Error('File is too large (4 MB maximum)');
  const isExcel = /\.xlsx$/i.test(file.name);
  $('sheetReading').hidden = false;
  $('sheetReadingText').textContent = isExcel ? 'Reading the Excel file…' : 'Reading the drawings. A big PDF can take a minute…';
  try {
    const result = await api('sheet/read', 'POST', { data: await toBase64(file), fileName: file.name });
    const notes = [];
    if (result.source === 'ai') {
      notes.push(el('strong', { textContent: 'The AI made a first draft from the drawings. Please check every part.' }));
      notes.push(el('p', { textContent: 'Tube weight is not on drawings, so enter it for tube parts. Flat sizes of bent parts and laser cut lengths are estimates.' }));
      if (result.assumptions?.length) notes.push(el('ul', {}, ...result.assumptions.slice(0, 8).map((t) => el('li', { textContent: t }))));
    } else {
      notes.push(el('strong', { textContent: 'The Excel cost sheet was read. Values come from the file, so you can change them and compare.' }));
    }
    openSheet({ ...sheetBlank(), ...result.sheet, fileHash: result.fileHash, norms: { ...sheetNorms, ...(result.sheet.norms ?? {}) } }, notes);
  } finally {
    $('sheetReading').hidden = true;
    $('sheetFile').value = '';
  }
}

/* ---------- save and download ---------- */

async function saveSheet() {
  if (!sheetResult) throw new Error('Fix the values first, until a price appears.');
  const saved = await api(sheet.id ? `sheets/${sheet.id}` : 'sheets', sheet.id ? 'PUT' : 'POST', sheet);
  sheet.id = saved.id;
  $('sheetRemove').hidden = false;
  $('sheetSaveState').textContent = `Saved as cost sheet ${sheet.id}`;
  await loadSavedSheets();
  toast('Cost sheet saved');
}

async function downloadSheet() {
  if (!sheetResult) throw new Error('Fix the values first, until a price appears.');
  const blob = await (await request('sheet/xlsx', 'POST', sheet)).blob();
  const link = el('a', { href: URL.createObjectURL(blob), download: `${(sheet.partNumber || 'cost-sheet').replace(/[^\w.-]+/g, '_')}-cost-sheet.xlsx` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}

/* ---------- events ---------- */

$('sheetFile').addEventListener('change', guard(async () => { if ($('sheetFile').files[0]) await readSheetFile($('sheetFile').files[0]); }));
for (const type of ['dragover', 'dragleave', 'drop']) {
  $('sheetDrop').addEventListener(type, (event) => {
    event.preventDefault();
    $('sheetDrop').classList.toggle('over', type === 'dragover');
    if (type === 'drop' && event.dataTransfer.files[0]) guard(() => readSheetFile(event.dataTransfer.files[0]))();
  });
}
$('sheetHeader').addEventListener('input', (event) => { if (event.target.name) sheet[event.target.name] = event.target.value; });
$('sheetAdd').addEventListener('click', () => { sheet.parts.push(newPart()); renderParts(); recalc(); });
$('sheetNew').addEventListener('click', () => { openSheet(null); });
$('sheetSave').addEventListener('click', guard(saveSheet));
$('sheetDownload').addEventListener('click', guard(downloadSheet));
$('sheetRemove').addEventListener('click', guard(async () => {
  if (!confirm(`Delete cost sheet ${sheet.partNumber || sheet.id}?`)) return;
  await api(`sheets/${sheet.id}`, 'DELETE');
  openSheet(null);
  await loadSavedSheets();
  toast('Cost sheet deleted');
}));
$('sheetNormsSave').addEventListener('click', guard(async () => {
  sheetNorms = await api('sheet/norms', 'PUT', sheet.norms);
  toast('Saved as the starting rates for new cost sheets');
}));
