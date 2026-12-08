// Live check: sends each sample drawing to Gemini and prices what it read.
const fs = require('node:fs');
const path = require('node:path');
const { readDrawing } = require('../src/gemini');
const { estimate } = require('../src/costing');
const rates = require('../src/default-rates.json');

(async () => {
  const dir = path.join(__dirname, '..', 'samples');
  for (const name of fs.readdirSync(dir)) {
    const bytes = fs.readFileSync(path.join(dir, name));
    // WhatsApp exports are sometimes JPEG data with a .png name
    const mimeType = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
    try {
      const { part, usage, model } = await readDrawing({
        data: bytes.toString('base64'),
        mimeType,
        materialKeys: Object.keys(rates.materials),
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.GEMINI_MODEL,
      });
      console.log(`\n=== ${name}`);
      console.log(JSON.stringify({ ...part, usage: usage && [usage.promptTokenCount, usage.candidatesTokenCount, usage.thoughtsTokenCount] }));
      // Material is often missing on practice drawings, so assume mild steel for this check
      const material = part.material === 'unknown' ? 'ms' : part.material;
      const quote = estimate({ ...part, material, quantity: 100 }, rates);
      console.log(`price per piece at qty 100 (${material}): Rs ${quote.perPiece}, weight ${quote.weightKg} kg`);
    } catch (error) {
      console.log(`\n=== ${name}\nFAILED: ${error.message}`);
    }
  }
})();
