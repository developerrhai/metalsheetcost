const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
};
const money = (n) => '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const PROCESS = { casting: 'Casting + machining', machining: 'Machined from block', sheet_metal: 'Sheet metal', assembly: 'Assembly' };
const MAKE = Object.entries(PROCESS).filter(([key]) => key !== 'assembly');
const isStep = (name) => /\.(stp|step)$/i.test(name ?? '');
const materialName = (key) => (key === 'mixed' ? 'Several materials' : rates.materials[key]?.label ?? key);

// [key, label, processes that use it (all if omitted)]
const FIELDS = [
  ['quantity', 'Quantity'],
  ['weightKg', 'Weight (kg)', ['casting', 'machining']],
  ['volumeCm3', 'Volume (cm³)', ['casting', 'machining']],
  ['lengthMm', 'Length (mm)', ['machining']],
  ['widthMm', 'Width (mm)', ['machining']],
  ['heightMm', 'Height (mm)', ['machining']],
  ['machinedFaces', 'Machined faces', ['casting', 'machining']],
  ['thicknessMm', 'Thickness (mm)', ['sheet_metal']],
  ['flatLengthMm', 'Flat length (mm)', ['sheet_metal']],
  ['flatWidthMm', 'Flat width (mm)', ['sheet_metal']],
  ['cutLengthMm', 'Cut length (mm)', ['sheet_metal']],
  ['bends', 'Bends', ['sheet_metal']],
  ['weldLengthMm', 'Weld length (mm)', ['sheet_metal']],
  ['finishAreaM2', 'Finish area (m²)', ['sheet_metal']],
  ['holes', 'Holes'],
];
const LABELS = Object.fromEntries([['material', 'Material'], ['process', 'Process'], ...FIELDS.map(([k, l]) => [k, l])]);

let password = sessionStorage.getItem('password') ?? '';
let rates;
// The estimate on screen
let current;
let history = [];

const blank = () => ({ assembly: null, viewer: null, check: [], jobId: null, saved: null, fileHash: null, ai: null, zoom: 0, url: null, dirty: false, priced: false });

/* ---------- server ---------- */

async function request(path, method = 'GET', body) {
  const response = await fetch('api/' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-app-password': password },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && !$('app').hidden) signOut();
    throw new Error(data.error ?? `Request failed (${response.status})`);
  }
  return response;
}
const api = async (...args) => (await request(...args)).json();

let toastTimer;
function toast(message, isError = false) {
  const box = $('toast');
  box.textContent = message;
  box.className = isError ? 'error' : '';
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, isError ? 7000 : 3500);
}
const guard = (handler) => async (event) => {
  event?.preventDefault();
  try { await handler(event); } catch (error) { toast(error.message, true); }
};

/* ---------- sign in and navigation ---------- */

async function enter() {
  rates = await api('rates');
  sessionStorage.setItem('password', password);
  $('login').hidden = true;
  $('app').hidden = false;
  newEstimate();
  await route();
}

function signOut() {
  password = '';
  sessionStorage.removeItem('password');
  $('password').value = '';
  $('app').hidden = true;
  $('login').hidden = false;
}

async function route() {
  const [view, id] = (location.hash.slice(1) || 'new').split('/');
  const name = ['costsheet', 'history', 'insights', 'rates'].includes(view) ? view : 'new';
  for (const section of ['new', 'costsheet', 'history', 'insights', 'rates']) $('view-' + section).hidden = section !== name;
  for (const link of document.querySelectorAll('nav a')) link.classList.toggle('active', link.dataset.view === name);
  if (name === 'costsheet') await showCostSheet();
  if (name === 'history') await showHistory();
  if (name === 'insights') await showInsights();
  if (name === 'rates') showRates();
  if (view === 'job' && Number(id) !== current.jobId) await openJob(Number(id));
  if (view === 'new' && current.jobId) newEstimate();
}

/* ---------- the estimate screen ---------- */

function fieldBox(name, label, control, uses) {
  const box = el('label', { className: 'field' }, label, control, el('small'));
  box.dataset.name = name;
  if (uses) box.dataset.uses = uses.join(' ');
  return box;
}

function buildForm() {
  const select = (name, options) => el('select', { name },
    el('option', { value: '', textContent: 'Choose…' }),
    ...options.map(([value, textContent]) => el('option', { value, textContent })));
  $('fields').replaceChildren(
    fieldBox('material', 'Material', select('material', Object.entries(rates.materials).map(([k, m]) => [k, m.label]))),
    fieldBox('process', 'Process', select('process', MAKE)),
    ...FIELDS.map(([name, label, uses]) => fieldBox(name, label,
      el('input', { name, type: 'number', min: 0, step: 'any', inputMode: 'decimal', value: name === 'quantity' ? 1 : '' }), uses)));
  showRelevant();
}

const partValues = () => (current.assembly
  ? structuredClone(current.assembly)
  : Object.fromEntries(new FormData($('part'))));

function showRelevant() {
  const chosen = $('part').elements.process.value;
  for (const box of $('fields').querySelectorAll('[data-uses]')) box.hidden = !box.dataset.uses.split(' ').includes(chosen);
}

// Marks values the AI was unsure about, and values the person changed
function markFields() {
  const values = partValues();
  for (const box of $('fields').children) {
    const name = box.dataset.name;
    const read = current.ai?.[name];
    const numeric = !['material', 'process'].includes(name);
    const had = current.ai && name !== 'quantity' && read !== undefined && read !== 'unknown';
    const changed = had && (numeric ? Math.abs((Number(values[name]) || 0) - (Number(read) || 0)) > 0.0001 : values[name] !== read);
    const unsure = !changed && (current.ai?.uncertainFields ?? current.check).includes(name);
    box.classList.toggle('edited', Boolean(changed));
    box.classList.toggle('check-me', Boolean(unsure));
    box.querySelector('small').textContent = changed
      ? `Changed. AI read ${numeric ? Number(read) || 'nothing' : (name === 'process' ? PROCESS[read] : rates.materials[read]?.label ?? read)}`
      : unsure ? 'Please check this' : '';
  }
}

function setStep(step) {
  [1, 2, 3].forEach((n) => { $('step' + n).className = n < step ? 'done' : n === step ? 'on' : ''; });
}

function newEstimate() {
  if (current?.url) URL.revokeObjectURL(current.url);
  current?.viewer?.close();
  current = blank();
  $('fields').hidden = false;
  $('assembly').hidden = true;
  $('title').textContent = 'New estimate';
  $('subtitle').textContent = 'Upload a drawing or 3D model, check the values, get the price.';
  $('drop').hidden = false;
  $('manual').parentElement.hidden = false;
  $('work').hidden = true;
  $('reading').hidden = true;
  $('file').value = '';
  $('save').reset();
  $('remove').hidden = true;
  $('print').disabled = true;
  $('banner').hidden = true;
  $('aiNotes').hidden = true;
  buildForm();
  clearPrice();
  setStep(1);
}

function openWork() {
  $('drop').hidden = true;
  $('manual').parentElement.hidden = true;
  $('work').hidden = false;
  setStep(2);
}

function showDrawing(blob) {
  if (current.url) URL.revokeObjectURL(current.url);
  current.url = blob ? URL.createObjectURL(blob) : null;
  current.zoom = 0;
  const isPdf = blob?.type === 'application/pdf';
  let view;
  if (!blob) view = el('div', { className: 'none', textContent: 'No drawing attached' });
  else if (isPdf) view = el('iframe', { src: current.url, title: 'Drawing' });
  else view = el('img', { src: current.url, alt: 'Drawing', className: 'fit' });
  $('canvas').replaceChildren(view);
  for (const id of ['zoomIn', 'zoomOut', 'zoomFit']) $(id).hidden = !blob || isPdf;
  $('reread').hidden = !blob;
}

function showModel(model) {
  showDrawing(null);
  current.viewer = createViewer($('canvas'), model.meshes);
  for (const id of ['zoomIn', 'zoomOut', 'zoomFit']) $(id).hidden = !current.viewer;
}

function zoom(direction) {
  if (current.viewer) return current.viewer.zoom(direction);
  const image = $('canvas').querySelector('img');
  if (!image) return;
  if (direction === 0) current.zoom = 0;
  else {
    const now = current.zoom || image.clientWidth / image.naturalWidth || 1;
    current.zoom = Math.min(6, Math.max(0.2, now * (direction > 0 ? 1.35 : 1 / 1.35)));
  }
  image.classList.toggle('fit', !current.zoom);
  image.style.width = current.zoom ? `${image.naturalWidth * current.zoom}px` : '';
}

const toBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

// Shrinks very large photos so they can be uploaded, and reports small ones
async function prepare(file) {
  if (isStep(file.name)) {
    if (file.size > 8 * 1024 * 1024) throw new Error('STEP file is too large (8 MB maximum)');
    const packed = await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    if (packed.size > 4 * 1024 * 1024) throw new Error('This model is too detailed to upload. Export a smaller assembly.');
    return { blob: file, upload: packed, step: true };
  }
  if (file.type === 'application/pdf') {
    if (file.size > 4 * 1024 * 1024) throw new Error('PDF is too large (4 MB maximum)');
    return { blob: file };
  }
  if (!file.type.startsWith('image/')) throw new Error('Choose a PNG, JPG, WEBP or PDF file');
  const bitmap = await createImageBitmap(file);
  const longest = Math.max(bitmap.width, bitmap.height);
  if (file.size <= 3.5 * 1024 * 1024) return { blob: file, small: longest < 900 };
  const scale = Math.min(1, 3000 / longest);
  const canvas = el('canvas', { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return { blob: await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9)) };
}

function banner(message, warn) {
  $('banner').textContent = message;
  $('banner').className = warn ? 'banner warn' : 'banner';
  $('banner').hidden = !message;
}

async function readFile(file, fresh = false) {
  const { blob, small, step, upload = blob } = await prepare(file);
  if (!fresh) newEstimate();
  const job = current;
  job.file = blob;
  job.fileName = file.name || 'pasted-drawing.png';
  openWork();
  showDrawing(step ? null : blob);
  if (step) $('reread').hidden = true;
  $('readingText').textContent = step ? 'Measuring the 3D model…' : 'Reading the drawing…';
  banner('');
  $('reading').hidden = false;
  const started = Date.now();
  const timer = setInterval(() => { $('elapsed').textContent = `${Math.round((Date.now() - started) / 1000)} s, usually under 40 s`; }, 500);
  // Stops values being typed, then overwritten, while the AI is working
  for (const id of ['part', 'save']) $(id).inert = true;
  try {
    const result = await api('read', 'POST', { data: await toBase64(upload), fileName: job.fileName, fresh });
    if (job !== current) return;
    job.fileHash = result.fileHash;
    if (step) fillModel(result); else fill(result, small);
  } catch (error) {
    if (job === current) {
      banner(step ? 'This 3D file could not be read. Check that it is a STEP file with solid parts, or type the values yourself.'
        : 'The AI could not read this drawing. Press "Read again with AI", or type the values yourself.', true);
    }
    throw error;
  } finally {
    clearInterval(timer);
    if (job === current) {
      $('reading').hidden = true;
      for (const id of ['part', 'save']) $(id).inert = false;
    }
  }
}

function fill(result, small) {
  const part = result.part;
  current.ai = result.source === 'memory' ? null : part;
  current.dirty = true;
  const form = $('part').elements;
  form.material.value = Object.hasOwn(rates.materials, part.material) ? part.material : '';
  form.process.value = part.process ?? '';
  for (const [name] of FIELDS) if (name !== 'quantity') form[name].value = Number(part[name]) || '';
  $('save').elements.partName.value = part.partName ?? '';
  $('save').elements.verified.checked = false;
  showRelevant();
  markFields();
  showNotes(part);

  if (result.source === 'memory') {
    banner(`You already checked this drawing (quote ${result.fromNumber}). Your confirmed values are filled in.`);
  } else if (small) {
    banner('This image is small, so the AI may misread numbers. Check every value, or upload a sharper copy.', true);
  } else if (!form.material.value) {
    banner('The drawing does not state a material. Choose one to see the price.', true);
  } else {
    const used = result.lessonsUsed ? ` It used ${result.lessonsUsed} lesson(s) from your past corrections.` : '';
    banner(`Drawing read. Yellow fields need a check.${used}`);
  }
  if (result.lookAlikes?.length) {
    $('banner').append(' Compared with similar drawings you checked before: ',
      ...result.lookAlikes.flatMap((m, i) => [i ? ', ' : '', el('a', { href: `#job/${m.id}`, target: '_blank', textContent: `${m.number} ${m.partName ?? ''}`.trim() })]),
      '.');
  }
  reprice();
}

/* ---------- 3D models: one part or an assembly ---------- */

// Values measured from one solid, in the shape the price needs
function componentFrom(item) {
  const v = item.values;
  return {
    type: item.hardware ? 'buy' : 'make', price: '', material: '', process: v.process,
    volumeCm3: v.volumeCm3, lengthMm: v.lengthMm, widthMm: v.widthMm, heightMm: v.heightMm,
    holes: v.holes, machinedFaces: v.machinedFaces, bends: v.bends ?? 0, cutLengthMm: v.cutLengthMm ?? '',
    // If someone switches a solid part to sheet metal, start from its outside size
    thicknessMm: v.thicknessMm ?? v.heightMm, flatLengthMm: v.flatLengthMm ?? v.lengthMm, flatWidthMm: v.flatWidthMm ?? v.widthMm,
  };
}

// Values that are estimates even on an exact model
const doubtful = (values) => ['process', ...(values.process === 'sheet_metal'
  ? (values.bends ? ['flatLengthMm', 'flatWidthMm'] : [])
  : ['machinedFaces'])];

function fillModel(result) {
  const { model, saved } = result;
  current.dirty = true;
  showModel(model);
  const fileName = current.fileName.replace(/\.[^.]+$/, '');
  const single = model.parts.length === 1 && model.parts[0].qty === 1;
  $('save').elements.partName.value = saved?.partName || fileName;

  if (saved ? saved.process === 'assembly' : !single) {
    const { partName, ...values } = saved ?? {};
    current.assembly = saved ? values : {
      process: 'assembly', material: 'mixed', quantity: 1, assemblyMinutes: '', weldLengthMm: '', finishAreaM2: '',
      components: model.parts.map((p, i) => ({ name: p.name, qty: p.qty, model: i, ...componentFrom(p) })),
    };
    showAssembly();
  } else {
    const values = saved ?? componentFrom(model.parts[0]);
    const form = $('part').elements;
    form.material.value = Object.hasOwn(rates.materials, values.material) ? values.material : '';
    form.process.value = values.process;
    for (const [name] of FIELDS) if (name !== 'quantity') form[name].value = Number(values[name]) || '';
    current.check = saved ? [] : doubtful(model.parts[0].values);
    showRelevant();
    markFields();
    showModelNotes(model.parts[0].values);
  }

  if (saved) banner(`You already checked this model (quote ${result.fromNumber}). Your confirmed values are filled in.`);
  else if (single) banner('Measured from your 3D model. Choose the material to see the price. Check the yellow fields.');
  else {
    const buy = current.assembly.components.filter((c) => c.type === 'buy').length;
    banner(`Assembly found: ${model.parts.length} different parts. Choose the material${buy ? `, and enter a price for ${buy} bought-out item(s)` : ''}.`);
  }
  reprice();
}

function showModelNotes(v) {
  $('notesTitle').textContent = 'What was measured from the model';
  $('notes').replaceChildren(
    el('p', { textContent: `Outside size ${v.lengthMm} x ${v.widthMm} x ${v.heightMm} mm. Volume ${v.volumeCm3} cm³. Surface ${v.surfaceAreaM2} m² (use it for painting or plating).` }),
    el('p', { textContent: v.holeDiametersMm.length ? `Hole diameters (mm): ${v.holeDiametersMm.join(', ')}` : 'No round through holes found.' }),
    el('p', { textContent: v.bends ? 'The flat size of a bent part is an estimate. Confirm it with your unfold.' : '' }));
  $('aiNotes').hidden = false;
}

function showAssembly() {
  const data = current.assembly;
  const input = (label, value, extra = {}) => el('label', {}, label,
    el('input', { type: 'number', min: 0, step: 'any', value: value ?? '', ...extra }));
  const bind = (node, key, index) => {
    const control = node.querySelector('input, select');
    control.dataset.key = key;
    if (index !== undefined) control.dataset.index = index;
    return node;
  };
  const choose = (label, options, value) => {
    const select = el('select', {}, ...options.map(([v, textContent]) => el('option', { value: v, textContent })));
    select.value = value;
    return el('label', {}, label, select);
  };
  const materials = [['', 'Choose…'], ...Object.entries(rates.materials).map(([k, m]) => [k, m.label])];

  const rows = data.components.map((c, i) => {
    const fields = FIELDS.filter(([name, , uses]) => name !== 'quantity' && (!uses || uses.includes(c.process)));
    const row = el('div', { className: 'component' },
      el('div', { className: 'component-head' },
        bind(el('label', {}, 'Part', el('input', { value: c.name, maxLength: 80 })), 'name', i),
        bind(input('Qty', c.qty, { min: 1, step: 1 }), 'qty', i),
        bind(choose('Source', [['make', 'We make it'], ['buy', 'We buy it']], c.type), 'type', i)),
      c.type === 'buy'
        ? el('div', { className: 'grid' }, bind(input('Buying price each (₹)', c.price), 'price', i))
        : el('div', {},
          el('div', { className: 'grid' }, bind(choose('Material', materials, c.material), 'material', i), bind(choose('Process', MAKE, c.process), 'process', i)),
          el('details', {}, el('summary', { textContent: 'Measured values' }),
            el('div', { className: 'grid' }, ...fields.map(([name, label]) => bind(input(label, c[name]), name, i))))));
    for (const type of ['pointerenter', 'focusin']) row.addEventListener(type, () => current.viewer?.highlight(c.model ?? -1));
    row.addEventListener('pointerleave', () => current.viewer?.highlight(-1));
    return row;
  });

  $('assembly').replaceChildren(
    el('div', { className: 'grid' },
      bind(input('Number of assemblies', data.quantity, { min: 1, step: 1 }), 'quantity'),
      bind(choose('Material for all made parts', materials, ''), 'allMaterial')),
    el('h4', { textContent: 'Parts list' }),
    ...rows,
    el('h4', { textContent: 'Putting it together' }),
    el('div', { className: 'grid' },
      bind(input('Fitting time (minutes)', data.assemblyMinutes, { placeholder: 'Automatic' }), 'assemblyMinutes'),
      bind(input('Weld length (mm)', data.weldLengthMm), 'weldLengthMm'),
      bind(input('Paint or plating area (m²)', data.finishAreaM2), 'finishAreaM2')));
  $('fields').hidden = true;
  $('assembly').hidden = false;
  $('aiNotes').hidden = true;
}

function editAssembly({ dataset, value }) {
  const { key, index } = dataset;
  if (!key) return;
  const data = current.assembly;
  if (key === 'allMaterial') {
    if (value) for (const c of data.components) c.material = value;
    for (const select of $('assembly').querySelectorAll('select[data-key="material"]')) if (value) select.value = value;
  } else if (index === undefined) data[key] = value;
  else {
    data.components[index][key] = value;
    // These change which boxes the row shows
    if (key === 'type' || key === 'process') showAssembly();
  }
}

function showNotes(part) {
  $('notesTitle').textContent = 'What the AI read and assumed';
  const list = (title, items) => (items?.length
    ? [el('h4', { textContent: title }), el('ul', {}, ...items.map((textContent) => el('li', { textContent })))]
    : []);
  $('notes').replaceChildren(
    el('p', { textContent: `Material on drawing: ${part.drawingMaterial || 'not stated'}. AI confidence: ${part.confidence ?? '-'}.` }),
    el('p', { textContent: part.processReason ?? '' }),
    el('h4', { textContent: 'Dimensions read' }),
    el('div', { className: 'chips' }, ...(part.dimensionsRead ?? []).map((textContent) => el('span', { textContent }))),
    ...list('Assumptions', part.assumptions));
  $('aiNotes').hidden = !part.dimensionsRead;
}

/* ---------- live price ---------- */

function clearPrice(message = '') {
  current.priced = false;
  $('perPiece').textContent = '–';
  $('totals').textContent = message;
  $('breakdown').replaceChildren();
  for (const id of ['calibration', 'breaksBox', 'similarBox']) $(id).hidden = true;
}

let priceTimer;
let priceRun = 0;
function reprice() {
  clearTimeout(priceTimer);
  const run = ++priceRun;
  priceTimer = setTimeout(async () => {
    const job = current;
    const values = partValues();
    if (!values.material || !values.process) return clearPrice('Choose material and process to see the price.');
    try {
      const result = await api('estimate', 'POST', { part: values, excludeId: job.jobId ?? undefined });
      if (run === priceRun && job === current) showPrice(result);
    } catch (error) {
      if (run === priceRun && job === current) clearPrice(error.message);
    }
  }, 300);
}

function bars(rows, format) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return rows.map((r) => el('div', { className: 'bar-row', title: r.detail ?? '' },
    el('span', { textContent: r.label }),
    el('div', { className: 'track' }, el('div', { className: 'bar', style: `width:${(100 * r.value) / max}%` })),
    el('span', { className: 'val', textContent: format(r.value) })));
}

function showPrice({ quote, breaks, similar, calibration }) {
  current.priced = true;
  // A saved price stays as quoted until a value is changed
  const shown = current.saved && !current.dirty ? current.saved.quote : quote;
  $('perPiece').textContent = money(shown.perPiece);
  $('totals').textContent = `${shown.quantity} pc: ${money(shown.total)}, with ${shown.gstPct}% GST ${money(shown.totalWithGst)}. Weight ${shown.weightKg} kg each.`;
  $('breakdown').replaceChildren(...bars(shown.lines.map((l) => ({ label: l.label, value: l.amount, detail: `${l.label}: ${l.detail}` })), money));

  $('calibration').hidden = !calibration.factor;
  if (calibration.factor) {
    $('calibration').textContent = `Based on ${calibration.count} actual prices you recorded, a realistic price is about ${money(quote.perPiece * calibration.factor)} per piece.`;
  }

  $('breaks').replaceChildren(...breaks.map((b) => {
    const button = el('button', { type: 'button', className: b.quantity === quote.quantity ? 'on' : '' },
      el('span', { textContent: `${b.quantity} pc` }), el('strong', { textContent: money(b.perPiece) }));
    button.addEventListener('click', () => {
      if (current.assembly) {
        current.assembly.quantity = b.quantity;
        $('assembly').querySelector('[data-key="quantity"]').value = b.quantity;
      } else $('part').elements.quantity.value = b.quantity;
      changed();
    });
    return button;
  }));
  $('breaksBox').hidden = false;

  $('similar').replaceChildren(...similar.map((s) => el('a', { className: 'row', href: `#job/${s.id}` },
    el('span', {}, s.partName || 'Unnamed part', el('small', { textContent: `${s.number}, ${date(s.createdAt)}` })),
    el('span', {}, `${s.weightKg} kg`, el('small', { textContent: `${s.quantity} pc` })),
    el('span', { className: `badge ${s.status}`, textContent: s.status }),
    el('span', { className: 'amount' }, money(s.perPiece), s.actualPrice ? el('small', { textContent: `actual ${money(s.actualPrice)}` }) : null))));
  $('similarBox').hidden = !similar.length;
}

function changed() {
  current.dirty = true;
  $('print').disabled = true;
  showRelevant();
  markFields();
  reprice();
}

/* ---------- saving, opening, printing ---------- */

async function saveQuote() {
  const form = $('save').elements;
  const body = {
    partName: form.partName.value,
    customer: form.customer.value,
    status: form.status.value,
    actualPrice: form.actualPrice.value,
    note: form.note.value,
    verified: form.verified.checked,
  };
  if (!current.jobId || current.dirty) body.part = partValues();
  if (!current.jobId) body.fileHash = current.fileHash;
  const job = current;
  const saved = job.jobId ? await api(`jobs/${job.jobId}`, 'PUT', body) : await api('jobs', 'POST', body);
  if (job !== current) return;
  Object.assign(current, { jobId: saved.id, saved, dirty: false });
  window.history.replaceState(null, '', `#job/${saved.id}`);
  showSaved();
  reprice();
  toast(`Saved as ${saved.number}`);
}

function showSaved() {
  const job = current.saved;
  $('title').textContent = job.partName || 'Unnamed part';
  $('subtitle').textContent = `Quote ${job.number}, ${date(job.createdAt)}`;
  $('print').disabled = false;
  $('remove').hidden = false;
  setStep(4);
}

async function openJob(id) {
  const saved = await api(`jobs/${id}`);
  newEstimate();
  const job = current;
  Object.assign(job, { jobId: saved.id, saved, fileHash: saved.fileHash, ai: saved.ai });
  openWork();
  const form = $('part').elements;
  if (saved.part.process === 'assembly') {
    job.assembly = structuredClone(saved.part);
    showAssembly();
  } else {
    for (const [name, value] of Object.entries(saved.part)) if (form[name]) form[name].value = value;
  }
  const save = $('save').elements;
  for (const name of ['partName', 'customer', 'status', 'note', 'actualPrice']) save[name].value = saved[name] ?? '';
  save.verified.checked = saved.verified;
  showRelevant();
  markFields();
  if (saved.ai) showNotes(saved.ai);
  showSaved();
  showDrawing(null);
  reprice();
  if (saved.fileHash) {
    const blob = await (await request(`files/${saved.fileHash}`)).blob();
    if (job !== current) return;
    job.file = blob;
    job.fileName = 'drawing';
    if (blob.type !== 'model/step') return showDrawing(blob);
    const model = await api(`model/${saved.fileHash}`);
    if (job === current) showModel(model);
  }
}

// The customer copy never shows internal costs or margin
function printQuote() {
  const job = current.saved;
  const q = job.quote;
  const row = (cells, tag = 'td') => el('tr', {}, ...cells.map((textContent) => el(tag, { textContent })));
  $('printQuote').replaceChildren(
    el('header', {},
      el('div', {}, el('h1', { textContent: 'RHAITech' }), el('p', { textContent: 'Quotation' })),
      el('div', {}, el('p', { textContent: `No. ${job.number}` }), el('p', { textContent: `Date: ${date(job.updatedAt)}` }))),
    el('p', { textContent: `To: ${job.customer || '________________'}` }),
    el('table', {},
      row(['Description', 'Quantity', 'Rate per piece', 'Amount'], 'th'),
      row([job.part.process === 'assembly'
        ? `${job.partName || 'Assembly'} (assembly of: ${job.part.components.map((c) => `${c.name} x ${c.qty}`).join(', ')})`
        : `${job.partName || 'Machine part'} (${materialName(job.part.material)}, ${PROCESS[job.part.process]})`, q.quantity, money(q.perPiece), money(q.total)]),
      row([`GST ${q.gstPct}%`, '', '', money(q.gst)]),
      row(['Total', '', '', money(q.totalWithGst)], 'th')),
    el('p', { textContent: 'This quotation is valid for 15 days. Final price may change after technical review.' }));
  window.print();
}

/* ---------- history, learning, rate card ---------- */

async function showHistory() {
  history = await api('jobs');
  renderHistory();
}

function renderHistory() {
  const term = $('search').value.trim().toLowerCase();
  const status = $('statusFilter').value;
  const rows = history.filter((j) => (!status || j.status === status)
    && `${j.partName} ${j.customer} ${j.number}`.toLowerCase().includes(term));
  $('history').replaceChildren(...(rows.length ? rows.map((j) => el('a', { className: 'row', href: `#job/${j.id}` },
    el('span', {}, el('strong', { textContent: j.partName || 'Unnamed part' }), el('small', { textContent: `${j.number}, ${date(j.createdAt)}${j.customer ? ', ' + j.customer : ''}` })),
    el('span', {}, materialName(j.material), el('small', { textContent: `${PROCESS[j.process]}, ${j.quantity} pc` })),
    el('span', { className: `badge ${j.status}`, textContent: j.status }),
    el('span', { className: 'amount' }, money(j.total), el('small', { textContent: `${money(j.perPiece)} each` }))))
    : [el('div', { className: 'card empty', textContent: history.length ? 'No quotes match your search.' : 'No saved quotes yet. Create your first estimate.' })]));
}

async function showInsights() {
  const data = await api('insights');
  const tile = (label, value, note) => el('div', { className: 'card tile' },
    el('div', { className: 'label', textContent: label }), el('div', { className: 'num', textContent: value }), el('small', { textContent: note }));
  const trend = data.recentAccuracy === null ? 'Share of AI values you kept' : `Last 10: ${data.recentAccuracy}%, earlier: ${data.olderAccuracy}%`;
  $('insights').replaceChildren(
    el('div', { className: 'tiles' },
      tile('AI reading accuracy', data.accuracy === null ? '–' : `${data.accuracy}%`, data.accuracy === null ? 'Save a checked quote to start' : trend),
      tile('Checked quotes', data.checked, `of ${data.total} saved`),
      tile('Lessons in use', data.lessons, 'Sent with each new drawing, plus similar checked drawings'),
      tile('Won value', money(data.wonValue), data.winRate === null ? 'Mark quotes won or lost' : `Win rate ${data.winRate}%`)),
    el('div', { className: 'two' },
      el('div', { className: 'card' }, el('h3', { textContent: 'Values you correct most' }),
        ...(data.corrected.length
          ? bars(data.corrected.map((c) => ({ label: LABELS[c.field], value: c.count })), (n) => `${n} time${n > 1 ? 's' : ''}`)
          : [el('p', { className: 'muted', textContent: 'No corrections recorded yet.' })])),
      el('div', { className: 'card' }, el('h3', { textContent: 'Price calibration' }),
        ...data.calibration.map((c) => el('p', {}, el('strong', { textContent: `${PROCESS[c.process]}: ` }),
          c.factor ? `actual prices run ${Math.round(c.factor * 100)}% of the rate card (${c.count} records)` : `${c.count} of 3 actual prices recorded`)),
        el('p', { className: 'muted', textContent: 'Enter the actual price on a saved quote. After 3 for a process, new estimates also show a realistic price.' }))));
}

const RATE_LABELS = {
  density: 'Density (g/cm³)', sheet: 'Sheet price (₹/kg)', bar: 'Block or bar price (₹/kg)', casting: 'Casting price (₹/kg)', machiningFactor: 'Machining difficulty (1 = mild steel)',
  hourRate: 'Machine rate (₹/hour)', setupMinutes: 'Setup time (minutes)', minutesPerHole: 'Minutes per hole', minutesPerFace: 'Minutes per face', removalCm3PerMinute: 'Metal removal (cm³/minute)', stockAllowancePct: 'Extra block size (%)',
  extraWeightPct: 'Extra metal poured (%)', patternCost: 'Pattern or die cost (₹)',
  scrapPct: 'Scrap (%)', cutPerMetrePerMm: 'Cutting (₹/metre per mm thick)', perPierce: 'Per pierce (₹)', perBend: 'Per bend (₹)', weldPerMetre: 'Welding (₹/metre)', finishPerM2: 'Finishing (₹/m²)', setupCost: 'Setup cost (₹)',
  minutesPerPart: 'Fitting time per piece (minutes)',
  overheadPct: 'Overhead (%)', profitPct: 'Profit (%)', gstPct: 'GST (%)',
};

function showRates() {
  const label = (key, path) => (path[0] === 'assembly' && key === 'hourRate' ? 'Fitter rate (₹/hour)' : RATE_LABELS[key] ?? key);
  const group = (title, object, path) => el('div', { className: 'card' }, el('h3', { textContent: title }),
    el('div', { className: 'grid' }, ...Object.entries(object).filter(([, v]) => typeof v === 'number').map(([key, value]) =>
      el('label', {}, label(key, path), el('input', { name: [...path, key].join('.'), type: 'number', min: 0, step: 'any', required: true, value })))));
  $('rates').replaceChildren(
    group('Margins and tax', rates, []),
    group('Machining', rates.machining, ['machining']),
    group('Casting', rates.casting, ['casting']),
    group('Sheet metal', rates.sheet, ['sheet']),
    group('Assembly', rates.assembly, ['assembly']),
    ...Object.entries(rates.materials).map(([key, m]) => group(m.label, m, ['materials', key])));
}

/* ---------- events ---------- */

$('login').addEventListener('submit', guard(async () => { password = $('password').value; await enter(); }));
$('logout').addEventListener('click', signOut);
window.addEventListener('hashchange', guard(async () => { if (!$('app').hidden) await route(); }));
document.querySelector('nav a[data-view="new"]').addEventListener('click', () => { if (current.jobId) newEstimate(); });

$('file').addEventListener('change', guard(async () => { if ($('file').files[0]) await readFile($('file').files[0]); }));
for (const type of ['dragover', 'dragleave', 'drop']) {
  $('drop').addEventListener(type, (event) => {
    event.preventDefault();
    $('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop' && event.dataTransfer.files[0]) guard(() => readFile(event.dataTransfer.files[0]))();
  });
}
// A file dropped outside the box must not replace the app
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
document.addEventListener('paste', (event) => {
  const file = event.clipboardData?.files[0];
  if (file && !$('app').hidden && !$('view-new').hidden && !$('drop').hidden) guard(() => readFile(file))();
});

$('manual').addEventListener('click', () => { openWork(); showDrawing(null); current.dirty = true; clearPrice('Choose material and process to see the price.'); });
$('change').addEventListener('click', () => { window.history.replaceState(null, '', '#new'); newEstimate(); });
$('reread').addEventListener('click', guard(async () => {
  if (current.jobId) {
    // A saved quote keeps its history, so a re-read starts a new one
    const { file, fileName } = current;
    window.history.replaceState(null, '', '#new');
    newEstimate();
    current.file = file;
    current.fileName = fileName;
  }
  await readFile(new File([current.file], current.fileName, { type: current.file.type }), true);
}));
$('zoomIn').addEventListener('click', () => zoom(1));
$('zoomOut').addEventListener('click', () => zoom(-1));
$('zoomFit').addEventListener('click', () => zoom(0));

$('part').addEventListener('input', (event) => {
  if (current.assembly) editAssembly(event.target);
  changed();
});
$('part').addEventListener('submit', (event) => event.preventDefault());
$('save').addEventListener('input', () => { if (current.jobId) $('print').disabled = true; });
$('save').addEventListener('submit', guard(async () => {
  if (!current.priced) throw new Error('Fill in the values until a price appears, then save.');
  const button = $('save').querySelector('.primary');
  button.disabled = true;
  try { await saveQuote(); } finally { button.disabled = false; }
}));
$('print').addEventListener('click', printQuote);
$('remove').addEventListener('click', guard(async () => {
  if (!confirm(`Delete quote ${current.saved.number}?`)) return;
  await api(`jobs/${current.jobId}`, 'DELETE');
  newEstimate();
  location.hash = '#history';
  toast('Quote deleted');
}));

$('search').addEventListener('input', renderHistory);
$('statusFilter').addEventListener('change', renderHistory);

$('ratesForm').addEventListener('submit', guard(async () => {
  const next = structuredClone(rates);
  for (const input of $('rates').querySelectorAll('input')) {
    const keys = input.name.split('.');
    const last = keys.pop();
    keys.reduce((object, key) => object[key], next)[last] = input.value;
  }
  rates = await api('rates', 'PUT', next);
  if (!current.jobId && !$('work').hidden) reprice();
  toast('Rates saved');
}));

if (password) enter().catch((error) => { signOut(); toast(error.message, true); });
