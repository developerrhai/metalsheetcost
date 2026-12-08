// Pure cost maths: same part + same rates always gives the same price.

const PROCESSES = ['casting', 'machining', 'sheet_metal'];

class InputError extends Error {}

const round = (n) => Math.round(n * 100) / 100;

function num(value, name) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isFinite(n) || n < 0) throw new InputError(`${name} must be a number, 0 or more`);
  return n;
}

// Direct cost of making one piece, before overhead and profit
function makeLines(part, rates, quantity) {
  const material = Object.hasOwn(rates.materials, part.material) ? rates.materials[part.material] : null;
  if (!material) throw new InputError('Choose a material');
  if (!PROCESSES.includes(part.process)) throw new InputError('Choose a process');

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

  return { lines, weightKg };
}

// Cost of one assembly: parts made, parts bought, then fitting, welding and finishing
function assemblyLines(part, rates, quantity) {
  const components = Array.isArray(part.components) ? part.components : [];
  if (!components.length || components.length > 200) throw new InputError('An assembly needs 1 to 200 parts');
  const lines = [];
  const add = (label, amount, detail) => {
    if (amount > 0) lines.push({ label, amount: round(amount), detail });
  };
  let weightKg = 0;
  let pieces = 0;
  for (const item of components) {
    const name = String(item?.name || 'Part').slice(0, 80);
    try {
      const each = num(item.qty, 'Quantity');
      if (!Number.isInteger(each) || !each) throw new InputError('Quantity must be a whole number, 1 or more');
      pieces += each;
      if (item.type === 'buy') {
        if (item.price === undefined || item.price === '' || item.price === null) throw new InputError('Enter the buying price');
        const price = num(item.price, 'Price');
        add(name, price * each, `bought out: ${each} x Rs ${price}`);
      } else {
        const made = makeLines(item, rates, each * quantity);
        const cost = made.lines.reduce((sum, line) => sum + line.amount, 0);
        weightKg += made.weightKg * each;
        add(name, cost * each, `made: ${each} x Rs ${round(cost)}`);
      }
    } catch (error) {
      if (error instanceof InputError) throw new InputError(`${name}: ${error.message}`);
      throw error;
    }
  }
  const a = rates.assembly;
  const blank = part.assemblyMinutes === undefined || part.assemblyMinutes === '' || part.assemblyMinutes === null;
  const minutes = blank ? pieces * a.minutesPerPart : num(part.assemblyMinutes, 'Fitting time');
  add('Fitting and assembly', (minutes / 60) * a.hourRate, `${round(minutes)} min x Rs ${a.hourRate}/hour`);
  const weldM = num(part.weldLengthMm, 'Weld length') / 1000;
  add('Welding', weldM * rates.sheet.weldPerMetre, `${round(weldM)} m x Rs ${rates.sheet.weldPerMetre}/m`);
  const area = num(part.finishAreaM2, 'Finish area');
  add('Finishing', area * rates.sheet.finishPerM2, `${area} m2 x Rs ${rates.sheet.finishPerM2}/m2`);
  return { lines, weightKg };
}

function estimate(part, rates) {
  const quantity = num(part.quantity, 'Quantity') || 1;
  if (!Number.isInteger(quantity)) throw new InputError('Quantity must be a whole number');
  const { lines, weightKg } = part.process === 'assembly' ? assemblyLines(part, rates, quantity) : makeLines(part, rates, quantity);
  const add = (label, amount, detail) => {
    if (amount > 0) lines.push({ label, amount: round(amount), detail });
  };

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
