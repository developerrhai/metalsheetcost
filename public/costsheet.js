// Cost sheet tab: part-by-part cost breakup, like the customer's Excel cost sheet.
// Uses helpers from app.js ($, el, api, request, money, toast, guard, date).

const SHEET_TYPES = [['sheet', 'Sheet metal part'], ['tube', 'Tube part'], ['bought', 'Bought-out item'], ['manual', 'Fixed cost (from old sheet)']];
const PROCESS_FIELDS = [['cuts', 'Saw cuts'], ['degreeCuts', 'Angle cuts'], ['flowDrills', 'Flow-drill holes'], ['taps', 'Tapped holes'],
  ['drills', 'Drilled holes'], ['bends', 'Bends (strokes)'], ['forming', 'Forming (₹)'], ['milling', 'Milling (₹)']];
const PART_FIELDS = {
  sheet: [['thicknessMm', 'Thickness (mm)'], ['lengthMm', 'Flat length (mm)'], ['widthMm', 'Flat width (mm)'], ['cutLengthMm', 'Laser cut length (mm)'],
    ['laserMin', 'Laser minutes (blank = from cut length)'], ['nestCount', 'Parts per sheet (blank = automatic)'],
    ['sheetLengthMm', 'Sheet length (blank = standard)'], ['sheetWidthMm', 'Sheet width (blank = standard)'],
    ['rmRate', 'Material rate ₹/kg (blank = standard)'], ...PROCESS_FIELDS],
  tube: [['lengthMm', 'Length needed (mm)'], ['tubePerimeterMm', 'Tube perimeter (mm)'], ['thicknessMm', 'Wall thickness (mm)'], ['tubeKgPerLength', 'Tube weight, full length (kg)'],
    ['nestCount', 'Parts per tube (blank = automatic)'], ...PROCESS_FIELDS],
  bought: [['price', 'Price per piece (₹)']],
  manual: [['price', 'Raw material per piece (₹)'], ['otherProcess', 'Process per piece (₹)'], ['areaM2', 'Coating area per piece (m²)']],
};
const NORM_GROUPS = [
  ['Material', [['rmRate', 'Sheet material (₹/kg)'], ['tubeRmRate', 'Tube material (₹/kg, 0 = same as sheet)'], ['scrapRate', 'Scrap sold (₹/kg)'], ['sheetLengthMm', 'Sheet length (mm)'], ['sheetWidthMm', 'Sheet width (mm)'],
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

// A field the price cannot be worked out without, and that nothing has filled yet
function stillNeeded(part, key) {
  const has = (k) => part[k] !== undefined && part[k] !== null && part[k] !== '';
  if (has(key)) return false;
  if (part.type === 'sheet') return ['thicknessMm', 'lengthMm', 'widthMm'].includes(key) || (key === 'cutLengthMm' && !has('laserMin'));
  if (part.type === 'tube') return key === 'lengthMm' || (['tubePerimeterMm', 'thicknessMm'].includes(key) && !has('tubeKgPerLength'));
  return part.type === 'bought' && key === 'price';
}

function markField(box, part, key) {
  const from = part.auto?.[key];
  const needed = stillNeeded(part, key);
  box.classList.toggle('check-me', needed);
  box.classList.toggle('edited', Boolean(from) && !needed);
  box.querySelector('small').textContent = needed ? 'Please fill this' : from ? `Filled from ${from}` : '';
}

function partField(part, key, label) {
  const box = el('label', { className: 'field' }, label);
  const input = numberInput(part[key], (v) => {
    part[key] = v;
    if (part.auto) delete part.auto[key];
    for (const other of box.parentElement.children) markField(other, part, other.dataset.key);
  });
  input.name = key;
  box.append(input, el('small'));
  box.dataset.key = key;
  markField(box, part, key);
  return box;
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
    // A name seen before brings its values with it
    name.addEventListener('change', guard(async () => {
      const filled = await api('sheet/autofill', 'POST', { part });
      if (sheet.parts[index] !== part || !filled.auto) return;
      Object.assign(part, filled);
      renderParts();
      recalc();
    }));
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
      el('div', { className: 'grid' }, ...PART_FIELDS[part.type].map(([key, label]) => partField(part, key, label))),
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
    const weight = box.closest('.part-card').querySelector('[name=tubeKgPerLength]');
    if (weight) weight.placeholder = d.tubeKg ? `${d.tubeKg} (calculated)` : '';
    box.textContent = `Material ${money(p.rmPerPc)} + process ${money(p.processPerPc)} = ${money(p.perPiece)} per piece × ${p.qty} = ${money(p.total)}${extra}`;
  });
}

/* ---------- reading a file ---------- */

async function readSheetFile(file) {
  const isModel = isStep(file.name);
  if (file.size > (isModel ? 8 : 4) * 1024 * 1024) throw new Error(`File is too large (${isModel ? 8 : 4} MB maximum)`);
  const isExcel = /\.xlsx$/i.test(file.name);
  $('sheetReading').hidden = false;
  $('sheetReadingText').textContent = isModel ? 'Measuring the 3D model…' : isExcel ? 'Reading the Excel file…' : 'Reading the drawings. A big PDF can take a minute…';
  try {
    // STEP files are large text, so they are sent compressed
    const body = isModel ? await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob() : file;
    const result = await api('sheet/read', 'POST', { data: await toBase64(body), fileName: file.name });
    const notes = [];
    if (result.source === 'ai') {
      notes.push(el('strong', { textContent: 'The AI made a first draft from the drawings. Please check every part.' }));
      notes.push(el('p', { textContent: 'Tube weight is not on drawings, so enter it for tube parts. Flat sizes of bent parts and laser cut lengths are estimates.' }));
      if (result.assumptions?.length) notes.push(el('ul', {}, ...result.assumptions.slice(0, 8).map((t) => el('li', { textContent: t }))));
    } else if (result.source === 'model') {
      notes.push(el('strong', { textContent: 'Parts and sizes were measured from your 3D model. Please check them.' }));
      notes.push(el('p', { textContent: 'Tapped holes, welding and prices of bought items are not in the model, so add them yourself.' }));
      notes.push(el('ul', {}, ...result.notes.slice(0, 12).map((t) => el('li', { textContent: t }))));
    } else {
      notes.push(el('strong', { textContent: 'The Excel cost sheet was read. Values come from the file, so you can change them and compare.' }));
      notes.push(el('p', { textContent: 'Press “Save cost sheet” and the app will use these values to fill in new sheets.' }));
    }
    const past = result.sheet.parts.filter((p) => Object.keys(p.auto ?? {}).length).length;
    if (past) notes.push(el('p', { textContent: `${past} part(s) were filled in from your saved cost sheets (blue fields).` }));
    if (result.sheet.repeatOf) {
      notes.splice(0, notes.length,
        el('strong', { textContent: `You costed ${result.sheet.repeatOf} before, so your saved parts and rates are filled in.` }),
        el('p', { textContent: `Check whether the new file has changed. It shows: ${result.sheet.readParts.join(', ')}.` }));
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
