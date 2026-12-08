const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const defaults = require('./src/default-rates.json');
const { estimate, validateRates, InputError } = require('./src/costing');
const { readDrawing } = require('./src/gemini');

const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

function createApp({ password, apiKey, model, ratesFile, read = readDrawing }) {
  // Without a password anyone could spend the Gemini key
  if (!password) throw new Error('APP_PASSWORD is required (set it in .env)');
  const app = express();
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  const loadRates = () => (fs.existsSync(ratesFile) ? JSON.parse(fs.readFileSync(ratesFile, 'utf8')) : defaults);

  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', (req, res, next) => {
    if (crypto.timingSafeEqual(hash(req.get('x-app-password') ?? ''), hash(password))) return next();
    res.status(401).json({ error: 'Wrong password' });
  });
  app.use(express.json({ limit: '6mb' }));

  app.get('/api/rates', (req, res) => res.json(loadRates()));

  app.put('/api/rates', (req, res) => {
    const rates = validateRates(req.body, defaults);
    fs.mkdirSync(path.dirname(ratesFile), { recursive: true });
    fs.writeFileSync(ratesFile, JSON.stringify(rates, null, 2));
    res.json(rates);
  });

  app.post('/api/read', async (req, res, next) => {
    try {
      const { data, mimeType } = req.body ?? {};
      if (!data || !TYPES.includes(mimeType)) throw new InputError('Upload a PNG, JPG, WEBP or PDF file');
      if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
      res.json(await read({ data, mimeType, apiKey, model, materialKeys: Object.keys(loadRates().materials) }));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/estimate', (req, res) => res.json(estimate(req.body ?? {}, loadRates())));

  app.use((error, req, res, next) => {
    const status = error instanceof InputError ? 400 : error.status ?? 502;
    if (status >= 500) console.error(error.message);
    res.status(status).json({ error: status === 413 ? 'File is too large (4 MB maximum)' : error.message });
  });
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 5020);
  const host = process.env.HOST || '127.0.0.1';
  createApp({
    password: process.env.APP_PASSWORD,
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash,gemini-3.8-flash',
    ratesFile: path.join(__dirname, 'data', 'rates.json'),
  }).listen(port, host, () => console.log(`RHAITech cost estimator on http://${host}:${port}`));
}

module.exports = { createApp };
