// Pure cost maths: same part + same rates always gives the same price.

const PROCESSES = ['casting', 'machining', 'sheet_metal'];

class InputError extends Error {}

const round = (n) => Math.round(n * 100) / 100;

function num(value, name) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isFinite(n) || n < 0) throw new InputError(`${name} must be a number, 0 or more`);
  return n;
}

function estimate(part, rates) {
  const material = Object.hasOwn(rates.materials, part.material) ? rates.materials[part.material] : null;
  if (!material) throw new InputError('Choose a material');
  if (!PROCESSES.includes(part.process)) throw new InputError('Choose a process');

  const quantity = num(part.quantity, 'Quantity') || 1;
  if (!Number.isInteger(quantity)) throw new InputError('Quantity must be a whole number');

  const lines = [];
  const add = (label, amount, detail) => {
    if (amount > 0) lines.push({ label, amount: round(amount), detail });
  };
  const need = (value, name) => {
    const n = num(value, name);
    if (!n) throw new InputError(`${name} is needed for this process`);
    return n;
  };
  const holes = num(part.holes, 'Holes');
  const faces = num(part.machinedFaces, 'Machined faces');
  const volumeWeight = (num(part.volumeCm3, 'Volume') * material.density) / 1000;
  const m = rates.machining;
  // Drilling and facing, shared by cast and machined parts
  const featureMinutes = holes * m.minutesPerHole + faces * m.minutesPerFace;
  const setupPerPiece = ((m.setupMinutes / 60) * m.hourRate) / quantity;
  let weightKg;

  if (part.process === 'casting') {
    weightKg = num(part.weightKg, 'Weight') || volumeWeight;
    if (!weightKg) throw new InputError('Weight or volume is needed for casting');
    const pour = weightKg * (1 + rates.casting.extraWeightPct / 100);
    add('Casting', pour * material.casting, `${round(pour)} kg x Rs ${material.casting}/kg`);
    const minutes = featureMinutes * material.machiningFactor;
    add('Machining', (minutes / 60) * m.hourRate, `${round(minutes)} min x Rs ${m.hourRate}/hour`);
    add('Machine setup', setupPerPiece, `shared over ${quantity} pcs`);
    add('Pattern / die', rates.casting.patternCost / quantity, `Rs ${rates.casting.patternCost} shared over ${quantity} pcs`);
  } else if (part.process === 'machining') {
    const l = need(part.lengthMm, 'Length');
    const w = need(part.widthMm, 'Width');
    const h = need(part.heightMm, 'Height');
    const stockCm3 = (l * w * h * (1 + m.stockAllowancePct / 100)) / 1000;
    weightKg = num(part.weightKg, 'Weight') || volumeWeight;
    if (!weightKg) throw new InputError('Weight or volume is needed for machining');
    const finishedCm3 = (weightKg * 1000) / material.density;
    if (finishedCm3 > stockCm3) throw new InputError('Weight or volume is too large for the length, width and height');
    const stockKg = (stockCm3 * material.density) / 1000;
    add('Raw block', stockKg * material.bar, `${round(stockKg)} kg x Rs ${material.bar}/kg`);
    const minutes = ((stockCm3 - finishedCm3) / m.removalCm3PerMinute + featureMinutes) * material.machiningFactor;
    add('Machining', (minutes / 60) * m.hourRate, `${round(minutes)} min x Rs ${m.hourRate}/hour`);
    add('Machine setup', setupPerPiece, `shared over ${quantity} pcs`);
  } else {
    const s = rates.sheet;
    if (!material.sheet) throw new InputError(`No sheet rate for ${material.label}`);
    const t = need(part.thicknessMm, 'Thickness');
    const l = need(part.flatLengthMm, 'Flat length');
    const w = need(part.flatWidthMm, 'Flat width');
    weightKg = (l * w * t * material.density) / 1e6;
    const bought = weightKg * (1 + s.scrapPct / 100);
    add('Sheet material', bought * material.sheet, `${round(bought)} kg x Rs ${material.sheet}/kg`);
    // Without a measured cut length, assume the outline of the blank only
    const cutM = (num(part.cutLengthMm, 'Cut length') || 2 * (l + w)) / 1000;
    add('Laser cutting', cutM * t * s.cutPerMetrePerMm, `${round(cutM)} m, ${t} mm thick`);
    add('Piercing', holes * s.perPierce, `${holes} x Rs ${s.perPierce}`);
    const bends = num(part.bends, 'Bends');
    add('Bending', bends * s.perBend, `${bends} x Rs ${s.perBend}`);
    const weldM = num(part.weldLengthMm, 'Weld length') / 1000;
    add('Welding', weldM * s.weldPerMetre, `${round(weldM)} m x Rs ${s.weldPerMetre}/m`);
    const area = num(part.finishAreaM2, 'Finish area');
    add('Finishing', area * s.finishPerM2, `${area} m2 x Rs ${s.finishPerM2}/m2`);
    add('Setup', s.setupCost / quantity, `Rs ${s.setupCost} shared over ${quantity} pcs`);
  }

  const direct = lines.reduce((sum, line) => sum + line.amount, 0);
  const overhead = (direct * rates.overheadPct) / 100;
  add('Overhead', overhead, `${rates.overheadPct}%`);
  add('Profit', ((direct + overhead) * rates.profitPct) / 100, `${rates.profitPct}%`);

  const perPiece = round(lines.reduce((sum, line) => sum + line.amount, 0));
  const total = round(perPiece * quantity);
  const gst = round((total * rates.gstPct) / 100);
  return { lines, gstPct: rates.gstPct, weightKg: round(weightKg), quantity, perPiece, total, gst, totalWithGst: round(total + gst) };
}

// A saved rate card must have the same shape as the default one, with sensible numbers.
function validateRates(input, template, path = 'rates') {
  if (typeof template === 'number') {
    const n = Number(input);
    if (input === '' || input === null || !Number.isFinite(n) || n < 0) {
      throw new InputError(`${path} must be a number, 0 or more`);
    }
    if (/density|hourRate|removalCm3PerMinute|machiningFactor/.test(path) && n === 0) {
      throw new InputError(`${path} cannot be 0`);
    }
    return n;
  }
  if (typeof template === 'string') return String(input ?? template);
  if (!input || typeof input !== 'object') throw new InputError(`${path} is missing`);
  return Object.fromEntries(
    Object.keys(template).map((key) => [key, validateRates(input[key], template[key], `${path}.${key}`)]),
  );
}

module.exports = { estimate, validateRates, InputError };
