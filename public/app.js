const $ = (id) => document.getElementById(id);
let password = sessionStorage.getItem('password') ?? '';
let rates;

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const say = (text) => { $('message').textContent = text; };
const rupees = (n) => 'Rs ' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function api(path, method = 'GET', body) {
  const response = await fetch('api/' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-app-password': password },
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

// [key, label, processes that use it (all if omitted)]
const FIELDS = [
  ['quantity', 'Quantity'],
  ['weightKg', 'Weight (kg)', ['casting', 'machining']],
  ['volumeCm3', 'Volume (cm3), used if no weight', ['casting', 'machining']],
  ['lengthMm', 'Length (mm)', ['machining']],
  ['widthMm', 'Width (mm)', ['machining']],
  ['heightMm', 'Height (mm)', ['machining']],
  ['machinedFaces', 'Machined faces', ['casting', 'machining']],
  ['holes', 'Holes'],
  ['thicknessMm', 'Thickness (mm)', ['sheet_metal']],
  ['flatLengthMm', 'Flat length (mm)', ['sheet_metal']],
  ['flatWidthMm', 'Flat width (mm)', ['sheet_metal']],
  ['cutLengthMm', 'Cut length (mm)', ['sheet_metal']],
  ['bends', 'Bends', ['sheet_metal']],
  ['weldLengthMm', 'Weld length (mm)', ['sheet_metal']],
  ['finishAreaM2', 'Finish area (m2)', ['sheet_metal']],
];

function select(name, options) {
  return el('select', { name, required: true },
    el('option', { value: '', textContent: 'Choose...' }),
    ...options.map(([value, textContent]) => el('option', { value, textContent })));
}

function buildForm() {
  const materials = Object.entries(rates.materials).map(([key, m]) => [key, m.label]);
  const processes = [['casting', 'Casting + machining'], ['machining', 'Machined from block'], ['sheet_metal', 'Sheet metal']];
  $('fields').replaceChildren(
    el('label', {}, 'Material', select('material', materials)),
    el('label', {}, 'Process', select('process', processes)),
    ...FIELDS.map(([name, label, uses]) => {
      const input = el('input', { name, type: 'number', min: 0, step: 'any', value: name === 'quantity' ? 1 : '' });
      const wrap = el('label', {}, label, input);
      if (uses) wrap.dataset.uses = uses.join(' ');
      return wrap;
    }));
  showRelevant();
}

function showRelevant() {
  const chosen = $('part').elements.process.value;
  for (const wrap of $('fields').querySelectorAll('[data-uses]')) {
    wrap.hidden = !wrap.dataset.uses.split(' ').includes(chosen);
  }
}

function buildRates() {
  const group = (title, object, path) => {
    const box = el('fieldset', {}, el('legend', { textContent: title }));
    for (const [key, value] of Object.entries(object)) {
      if (typeof value !== 'number') continue;
      const name = [...path, key].join('.');
      box.append(el('label', {}, key, el('input', { name, type: 'number', min: 0, step: 'any', value })));
    }
    return box;
  };
  $('rates').replaceChildren(
    ...Object.entries(rates.materials).map(([key, m]) => group(m.label, m, ['materials', key])),
    group('Machining', rates.machining, ['machining']),
    group('Casting', rates.casting, ['casting']),
    group('Sheet metal', rates.sheet, ['sheet']),
    group('Margins', rates, []));
}

async function open() {
  rates = await api('rates');
  sessionStorage.setItem('password', password);
  buildForm();
  buildRates();
  $('login').hidden = true;
  $('app').hidden = false;
  say('');
}

const toBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

function fill(part) {
  const form = $('part').elements;
  form.material.value = Object.hasOwn(rates.materials, part.material) ? part.material : '';
  form.process.value = part.process;
  for (const [name] of FIELDS) {
    if (name !== 'quantity') form[name].value = part[name] || '';
  }
  showRelevant();
  const list = (title, items = []) => (items.length
    ? [el('h3', { textContent: title }), el('ul', {}, ...items.map((textContent) => el('li', { textContent })))]
    : []);
  $('notes').replaceChildren(
    el('p', { textContent: `${part.partName} | Material on drawing: ${part.drawingMaterial || 'not stated'} | AI confidence: ${part.confidence}` }),
    el('p', { textContent: part.processReason }),
    ...list('Dimensions read', part.dimensionsRead),
    ...list('AI assumptions', part.assumptions));
}

function showQuote(q) {
  const row = (cells, className = '') => el('tr', { className }, ...cells.map((textContent) => el('td', { textContent })));
  $('quote').replaceChildren(
    ...q.lines.map((l) => row([l.label, l.detail, rupees(l.amount)])),
    row(['Per piece', `${q.weightKg} kg`, rupees(q.perPiece)], 'total'),
    row(['Total', `${q.quantity} pcs`, rupees(q.total)]),
    row(['GST', `${rates.gstPct}%`, rupees(q.gst)]),
    row(['Total with GST', '', rupees(q.totalWithGst)], 'total'));
  $('result').hidden = false;
}

const guard = (handler) => async (event) => {
  event.preventDefault();
  try { await handler(); } catch (error) { say(error.message); }
};

$('login').addEventListener('submit', guard(async () => { password = $('password').value; await open(); }));

$('file').addEventListener('change', () => {
  const file = $('file').files[0];
  const isImage = file?.type.startsWith('image/');
  $('preview').hidden = !isImage;
  if (isImage) $('preview').src = URL.createObjectURL(file);
  // A new drawing must not keep the previous part's values
  buildForm();
  $('notes').replaceChildren();
  $('result').hidden = true;
});

$('read').addEventListener('click', guard(async () => {
  const file = $('file').files[0];
  if (!file) throw new Error('Choose a drawing first');
  if (file.size > 4 * 1024 * 1024) throw new Error('File is too large (4 MB maximum)');
  $('read').disabled = true;
  $('file').disabled = true;
  say('Reading the drawing...');
  try {
    const { part } = await api('read', 'POST', { data: await toBase64(file), mimeType: file.type });
    fill(part);
    $('result').hidden = true;
    say('Check the values, then calculate.');
  } finally {
    $('read').disabled = false;
    $('file').disabled = false;
  }
}));

$('part').addEventListener('input', () => { showRelevant(); $('result').hidden = true; });

$('part').addEventListener('submit', guard(async () => {
  showQuote(await api('estimate', 'POST', Object.fromEntries(new FormData($('part')))));
  say('');
}));

$('ratesForm').addEventListener('submit', guard(async () => {
  const next = structuredClone(rates);
  for (const input of $('rates').querySelectorAll('input')) {
    const keys = input.name.split('.');
    const last = keys.pop();
    keys.reduce((object, key) => object[key], next)[last] = input.value;
  }
  rates = await api('rates', 'PUT', next);
  $('result').hidden = true;
  say('Rates saved.');
}));

$('print').addEventListener('click', () => window.print());

if (password) open().catch((error) => say(error.message));
