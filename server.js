const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const defaults = require('./src/default-rates.json');
const { estimate, validateRates, InputError } = require('./src/costing');
const { readDrawing, embedDrawing } = require('./src/gemini');
const { openStore } = require('./src/db');
const learning = require('./src/learning');
const { readStep } = require('./src/step');
const sheetCalc = require('./src/costsheet');
const customerFormat = require('./src/customerformat');

const STATUSES = ['draft', 'sent', 'won', 'lost'];
const BREAKS = [1, 10, 50, 100, 500];
const MAX_STEP_BYTES = 8 * 1024 * 1024;

// Trust the file's own bytes, not the name or the browser's label
function sniff(bytes) {
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  if (head.startsWith('%PDF')) return 'application/pdf';
  if (bytes.subarray(0, 64).toString('latin1').replace(/^[^A-Z]+/, '').startsWith('ISO-10303-21')) return 'model/step';
  return null;
}

const text = (value, max = 200) => String(value ?? '').trim().slice(0, max);

function createApp({ password, apiKey, model, dataDir, read = readDrawing, embed = embedDrawing, readSheet = sheetCalc.readSheetDrawing }) {
  // STEP files are large text, so the browser sends them compressed
  const unpack = (bytes) => {
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
    try {
      return zlib.gunzipSync(bytes, { maxOutputLength: MAX_STEP_BYTES });
    } catch {
      throw new InputError('The file is damaged or larger than 8 MB');
    }
  };
  // Without a password anyone could spend the Gemini key
  if (!password) throw new Error('APP_PASSWORD is required (set it in .env)');
  const app = express();
  const store = openStore(dataDir);
  const ratesFile = path.join(dataDir, 'rates.json');
  const modelFile = (fileHash) => `${store.filePath(fileHash)}.model.json`;
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  // A rate card saved before a new section was added still gets that section
  const loadRates = () => (fs.existsSync(ratesFile) ? { ...defaults, ...JSON.parse(fs.readFileSync(ratesFile, 'utf8')) } : defaults);
  const findJob = (id) => {
    const job = store.job(Number(id));
    if (!job) throw Object.assign(new Error('Quote not found'), { status: 404 });
    return job;
  };

  // Look-alike search is a bonus: if it fails, the drawing is still read
  async function vectorFor(fileHash, bytes, mimeType) {
    const known = store.vector(fileHash);
    if (known) return known;
    try {
      const vector = await embed({ data: bytes.toString('base64'), mimeType, apiKey });
      if (vector) store.saveVector(fileHash, vector);
      return vector;
    } catch (error) {
      console.error(error.message);
      return null;
    }
  }

  // Drawings checked before this feature existed are indexed a few at a time
  async function indexOldDrawings(jobs) {
    const missing = learning.reviewed(jobs).filter((j) => j.fileHash && !store.vector(j.fileHash)).slice(0, 3);
    for (const job of missing) {
      const reading = store.reading(job.fileHash);
      if (reading) await vectorFor(job.fileHash, fs.readFileSync(store.filePath(job.fileHash)), reading.mime);
    }
  }

  // Merges a request into a job. The price is recalculated only when part values are sent,
  // so changing a status never alters a price already given to a customer.
  function jobFrom(body, existing = { status: 'draft', verified: false }) {
    const job = { ...existing };
    if ('partName' in body) job.partName = text(body.partName);
    if ('customer' in body) job.customer = text(body.customer);
    if ('note' in body) job.note = text(body.note, 500);
    if ('verified' in body) job.verified = body.verified === true;
    if ('status' in body) {
      if (!STATUSES.includes(body.status)) throw new InputError('Unknown status');
      job.status = body.status;
    }
    if ('actualPrice' in body) {
      const price = body.actualPrice === '' || body.actualPrice === null ? null : Number(body.actualPrice);
      if (price !== null && !(price >= 0 && Number.isFinite(price))) throw new InputError('Actual price must be a number');
      job.actualPrice = price || null;
    }
    if ('fileHash' in body && body.fileHash) {
      const reading = store.reading(String(body.fileHash));
      if (!reading) throw new InputError('Upload the drawing again');
      job.fileHash = String(body.fileHash);
      job.ai = reading.ai;
    }
    if (body.part) {
      job.quote = estimate(body.part, loadRates());
      job.part = body.part;
    }
    if (!job.part) throw new InputError('Part values are missing');
    return job;
  }

  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', (req, res, next) => {
    res.set('cache-control', 'no-store');
    if (crypto.timingSafeEqual(hash(req.get('x-app-password') ?? ''), hash(password))) return next();
    res.status(401).json({ error: 'Wrong password' });
  });
  app.use(express.json({ limit: '6mb' }));

  app.get('/api/rates', (req, res) => res.json(loadRates()));

  app.put('/api/rates', (req, res) => {
    const rates = validateRates(req.body, defaults);
    fs.writeFileSync(ratesFile, JSON.stringify(rates, null, 2));
    res.json(rates);
  });

  app.post('/api/read', async (req, res, next) => {
    try {
      const { data, fileName, fresh } = req.body ?? {};
      const bytes = unpack(Buffer.from(String(data ?? ''), 'base64'));
      const mimeType = sniff(bytes);
      if (!mimeType) throw new InputError('Upload a PNG, JPG, WEBP, PDF or STEP (.stp) file');
      const fileHash = crypto.createHash('sha256').update(bytes).digest('hex');
      store.saveFile(fileHash, bytes);

      // A 3D model is measured, not guessed, so no AI is used
      if (mimeType === 'model/step') {
        const model = await readStep(bytes).catch((error) => { throw new InputError(error.message); });
        fs.writeFileSync(modelFile(fileHash), JSON.stringify(model));
        store.saveReading({ hash: fileHash, mime: mimeType, fileName: text(fileName), ai: null });
        const checked = !fresh && store.verifiedJobFor(fileHash);
        return res.json({
          fileHash, source: 'model', model,
          ...(checked && { fromNumber: checked.number, saved: { ...checked.part, partName: checked.partName } }),
        });
      }

      // Same drawing already checked by a person: reuse their values, no AI guesswork
      const known = !fresh && store.verifiedJobFor(fileHash);
      if (known) {
        if (!store.reading(fileHash)) store.saveReading({ hash: fileHash, mime: mimeType, fileName: text(fileName), ai: known.ai });
        const { quantity, ...values } = known.part;
        return res.json({
          fileHash, source: 'memory', fromNumber: known.number,
          part: { ...known.ai, ...values, partName: known.partName, uncertainFields: [] },
        });
      }

      if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
      const jobs = store.jobs();
      const lessons = learning.lessons(jobs);
      await indexOldDrawings(jobs);
      const matches = learning.lookAlikes(jobs, await vectorFor(fileHash, bytes, mimeType), store.vector, fileHash);
      const examples = matches.map(learning.describe);
      const result = await read({
        data: bytes.toString('base64'), mimeType, apiKey, model, lessons, examples,
        materialKeys: Object.keys(loadRates().materials),
      });
      store.saveReading({ hash: fileHash, mime: mimeType, fileName: text(fileName), ai: result.part, model: result.model });
      store.logAnswer({ hash: fileHash, model: result.model, answer: result.part, context: { lessons, examples }, usage: result.usage });
      res.json({
        fileHash, source: 'ai', part: result.part, lessonsUsed: lessons.length,
        lookAlikes: matches.map(({ job }) => ({ id: job.id, number: job.number, partName: job.partName })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/files/:hash', (req, res) => {
    const reading = store.reading(req.params.hash);
    if (!reading) return res.status(404).json({ error: 'Drawing not found' });
    res.set({ 'content-type': reading.mime, 'x-content-type-options': 'nosniff' });
    res.send(fs.readFileSync(store.filePath(req.params.hash)));
  });

  app.get('/api/model/:hash', (req, res) => {
    const reading = store.reading(req.params.hash);
    if (reading?.mime !== 'model/step') return res.status(404).json({ error: '3D model not found' });
    res.type('json').send(fs.readFileSync(modelFile(req.params.hash)));
  });

  app.post('/api/estimate', (req, res) => {
    const { part = {}, excludeId } = req.body ?? {};
    const rates = loadRates();
    const quote = estimate(part, rates);
    const jobs = store.jobs();
    const breaks = [...new Set([...BREAKS, quote.quantity])].sort((a, b) => a - b).map((quantity) => {
      const { perPiece, total } = estimate({ ...part, quantity }, rates);
      return { quantity, perPiece, total };
    });
    res.json({
      quote,
      breaks,
      similar: learning.similar(jobs, part, quote.weightKg, excludeId),
      calibration: learning.calibration(jobs.filter((j) => j.id !== excludeId), part),
    });
  });

  app.get('/api/jobs', (req, res) => res.json(store.jobs().map(({ ai, part, quote, ...job }) => ({
    ...job, material: part.material, process: part.process, quantity: quote.quantity, perPiece: quote.perPiece, total: quote.total,
  }))));

  app.get('/api/jobs/:id', (req, res) => res.json(findJob(req.params.id)));

  app.post('/api/jobs', (req, res) => res.status(201).json(store.insertJob(jobFrom(req.body ?? {}))));

  app.put('/api/jobs/:id', (req, res) => {
    const existing = findJob(req.params.id);
    res.json(store.updateJob(existing.id, jobFrom(req.body ?? {}, existing)));
  });

  app.delete('/api/jobs/:id', (req, res) => {
    store.deleteJob(findJob(req.params.id).id);
    res.json({ ok: true });
  });

  /* ---------- cost sheet: part-by-part cost breakup in the customer's format ---------- */

  const normsFile = path.join(dataDir, 'sheet-norms.json');
  // The newest cost sheet in the customer's layout is kept as the model for downloads
  const templateFile = path.join(dataDir, 'template.xlsx');
  const loadNorms = () => sheetCalc.cleanNorms(fs.existsSync(normsFile) ? JSON.parse(fs.readFileSync(normsFile, 'utf8')) : {});
  const sheetInput = (body) => ({
    partNumber: text(body.partNumber, 60), customer: text(body.customer, 80), note: text(body.note, 500),
    parts: Array.isArray(body.parts) ? body.parts.slice(0, 60) : [],
    norms: sheetCalc.cleanNorms(body.norms),
  });

  app.get('/api/sheet/norms', (req, res) => res.json(loadNorms()));
  app.put('/api/sheet/norms', (req, res) => {
    const norms = sheetCalc.cleanNorms(req.body);
    fs.writeFileSync(normsFile, JSON.stringify(norms, null, 2));
    res.json(norms);
  });

  // A PDF or image of the drawings is read by the AI; an Excel cost sheet is read exactly
  app.post('/api/sheet/read', async (req, res, next) => {
    try {
      const { data, fileName } = req.body ?? {};
      const bytes = unpack(Buffer.from(String(data ?? ''), 'base64'));
      const fileHash = crypto.createHash('sha256').update(bytes).digest('hex');
      const isExcel = bytes.subarray(0, 4).toString('latin1') === 'PK' + String.fromCharCode(3, 4);
      const mimeType = isExcel ? 'excel' : sniff(bytes);
      if (!mimeType) throw new InputError('Upload a STEP (.stp) model, a PDF, PNG, JPG or WEBP drawing, or an .xlsx cost sheet');
      store.saveFile(fileHash, bytes);
      if (isExcel) {
        const parsed = await sheetCalc.parseWorkbook(bytes);
        if (await customerFormat.isTemplate(bytes)) fs.writeFileSync(templateFile, bytes);
        return res.json({ fileHash, source: 'excel', sheet: { ...parsed, customer: '' } });
      }
      if (mimeType === 'model/step') {
        const measured = await readStep(bytes).catch((error) => { throw new InputError(error.message); });
        const norms = loadNorms();
        const draft = sheetCalc.draftFromModel(measured, norms, loadRates());
        const partNumber = text(fileName, 60).replace(/\.(stp|step)$/i, '');
        return res.json({ fileHash, source: 'model', notes: draft.notes, sheet: sheetCalc.autofill({ partNumber, customer: '', parts: draft.parts, norms }, store.sheetHistory()) });
      }
      if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
      const result = await readSheet({ data: bytes.toString('base64'), mimeType, apiKey, model });
      // The raw AI answer is kept as it came, so the app can learn from it later
      store.saveReading({ hash: fileHash, mime: mimeType, fileName: text(fileName), ai: result.sheet, model: result.model });
      store.logAnswer({ hash: fileHash, model: result.model, answer: result.sheet, context: { kind: 'cost-sheet' }, usage: result.usage });
      res.json({
        fileHash, source: 'ai', assumptions: result.sheet.assumptions ?? [], confidence: result.sheet.confidence,
        sheet: sheetCalc.autofill({ ...sheetCalc.draftFromAi(result.sheet), customer: text(result.sheet.customer, 80), norms: loadNorms() }, store.sheetHistory()),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/sheet/autofill', (req, res) => {
    const part = req.body?.part;
    if (!part || typeof part !== 'object') throw new InputError('Part is missing');
    res.json(sheetCalc.autofillPart(part, store.sheetHistory()));
  });

  app.post('/api/sheet/calc', (req, res) => {
    const input = sheetInput(req.body ?? {});
    res.json(sheetCalc.calcSheet(input));
  });

  app.post('/api/sheet/xlsx', async (req, res, next) => {
    try {
      const input = sheetInput(req.body ?? {});
      const result = sheetCalc.calcSheet(input);
      const theirs = fs.existsSync(templateFile)
        ? await customerFormat.buildCustomerWorkbook(fs.readFileSync(templateFile), input, result) : null;
      const file = theirs ?? await sheetCalc.buildWorkbook(input, result);
      res.set('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(file);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/sheets', (req, res) => res.json(store.sheets().map((s) => ({
    id: s.id, updatedAt: s.updated_at, partNumber: s.part_number, customer: s.customer, total: s.total,
  }))));
  const findSheet = (id) => {
    const sheet = store.sheet(Number(id));
    if (!sheet) throw Object.assign(new Error('Cost sheet not found'), { status: 404 });
    return sheet;
  };
  app.get('/api/sheets/:id', (req, res) => res.json(findSheet(req.params.id)));
  const saveSheet = (id, body) => {
    const input = sheetInput(body ?? {});
    const result = sheetCalc.calcSheet(input);
    return store.saveSheet(id, { fileHash: text(body.fileHash, 80) || null, partNumber: input.partNumber, customer: input.customer, total: result.total, input });
  };
  app.post('/api/sheets', (req, res) => res.status(201).json(saveSheet(null, req.body)));
  app.put('/api/sheets/:id', (req, res) => {
    findSheet(req.params.id);
    res.json(saveSheet(Number(req.params.id), req.body));
  });
  app.delete('/api/sheets/:id', (req, res) => {
    if (!store.deleteSheet(Number(req.params.id))) throw Object.assign(new Error('Cost sheet not found'), { status: 404 });
    res.json({ ok: true });
  });

  app.get('/api/insights', (req, res) => res.json(learning.insights(store.jobs())));

  app.use((error, req, res, next) => {
    const status = error instanceof InputError ? 400 : error.status ?? 502;
    if (status >= 500) console.error(error.message);
    res.status(status).json({ error: status === 413 ? 'File is too large (4 MB maximum)' : error.message });
  });
  app.locals.store = store;
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 5020);
  const host = process.env.HOST || '127.0.0.1';
  createApp({
    password: process.env.APP_PASSWORD,
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash,gemini-3.8-flash',
    dataDir: path.join(__dirname, 'data'),
  }).listen(port, host, () => console.log(`RHAITech cost estimator on http://${host}:${port}`));
}

module.exports = { createApp };
