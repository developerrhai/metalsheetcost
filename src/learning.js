// How the app improves with use. No model training: it learns from the shop's own records.

const COMMON = ['holes'];
const FIELDS = {
  casting: ['weightKg', 'volumeCm3', 'machinedFaces', ...COMMON],
  machining: ['weightKg', 'volumeCm3', 'lengthMm', 'widthMm', 'heightMm', 'machinedFaces', ...COMMON],
  sheet_metal: ['thicknessMm', 'flatLengthMm', 'flatWidthMm', 'cutLengthMm', 'bends', 'weldLengthMm', 'finishAreaM2', ...COMMON],
};
const MIN_PRICES = 3;

const differs = (a, b) => Math.abs(a - b) > 0.02 * Math.max(Math.abs(a), Math.abs(b));
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Every field the AI read, with whether the estimator changed it
function compare(ai, part) {
  if (!ai || !part) return [];
  const rows = [];
  // "unknown" means the drawing did not say, which is not an AI mistake
  if (ai.material !== 'unknown') rows.push({ field: 'material', ai: ai.material, user: part.material, changed: ai.material !== part.material });
  rows.push({ field: 'process', ai: ai.process, user: part.process, changed: ai.process !== part.process });
  for (const field of FIELDS[part.process] ?? []) {
    const a = Number(ai[field]) || 0;
    const b = Number(part[field]) || 0;
    if (a || b) rows.push({ field, ai: a, user: b, changed: differs(a, b) });
  }
  return rows;
}

const corrections = (ai, part) => compare(ai, part).filter((row) => row.changed);

// A drawing quoted several times counts once, using its latest checked values
function reviewed(jobs) {
  const seen = new Set();
  return jobs.filter((job) => {
    if (!job.verified || !job.ai) return false;
    if (job.fileHash && seen.has(job.fileHash)) return false;
    seen.add(job.fileHash);
    return true;
  });
}

// Short notes from checked quotes, added to the prompt for the next drawing
function lessons(jobs, limit = 8) {
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 200);
  const lines = [];
  const direction = {};
  for (const job of reviewed(jobs)) {
    const fixed = corrections(job.ai, job.part);
    for (const c of fixed) {
      if (typeof c.ai !== 'number') continue;
      direction[c.field] ??= { high: 0, low: 0 };
      direction[c.field][c.ai > c.user ? 'high' : 'low'] += 1;
    }
    if (lines.length >= limit || (!fixed.length && !job.note)) continue;
    const changes = fixed.map((c) => `${c.field} was read as ${c.ai}, correct was ${c.user}`).join('; ');
    lines.push(`Part "${clean(job.partName)}" (${job.part.process}, ${job.part.material}): ${[changes, clean(job.note)].filter(Boolean).join('. Estimator note: ')}`);
  }
  for (const [field, { high, low }] of Object.entries(direction)) {
    if (high >= 3 && high > low * 2) lines.push(`Overall you tend to read ${field} too HIGH for this shop.`);
    if (low >= 3 && low > high * 2) lines.push(`Overall you tend to read ${field} too LOW for this shop.`);
  }
  return lines;
}

// Compares prices really charged or paid with what the rate card predicted
function calibration(jobs, part) {
  const priced = jobs.filter((j) => j.actualPrice > 0 && j.quote?.perPiece > 0 && j.part.process === part.process);
  const sameMaterial = priced.filter((j) => j.part.material === part.material);
  const pool = sameMaterial.length >= MIN_PRICES ? sameMaterial : priced;
  if (pool.length < MIN_PRICES) return { factor: null, count: pool.length, needed: MIN_PRICES - pool.length };
  return { factor: median(pool.map((j) => j.actualPrice / j.quote.perPiece)), count: pool.length, needed: 0 };
}

function similar(jobs, part, weightKg, excludeId) {
  return jobs
    .filter((j) => j.id !== excludeId && j.part.process === part.process && j.part.material === part.material && j.quote.weightKg > 0)
    .map((j) => ({
      job: j,
      distance: Math.abs(Math.log(j.quote.weightKg / weightKg)) + 0.08 * Math.abs((Number(j.part.holes) || 0) - (Number(part.holes) || 0)),
    }))
    .filter((m) => m.distance < 0.5)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(({ job }) => ({
      id: job.id, number: job.number, partName: job.partName, createdAt: job.createdAt, status: job.status,
      weightKg: job.quote.weightKg, quantity: job.quote.quantity, perPiece: job.quote.perPiece, actualPrice: job.actualPrice,
    }));
}

const cosine = (a, b) => {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return ab / Math.sqrt(aa * bb);
};

// Retrieval: the checked drawings that look most like the new one
function lookAlikes(jobs, vector, vectorOf, ownHash, limit = 3, minimum = 0.85) {
  if (!vector) return [];
  return reviewed(jobs)
    .filter((j) => j.fileHash && j.fileHash !== ownHash)
    .map((job) => {
      const other = vectorOf(job.fileHash);
      return { job, score: other ? cosine(vector, other) : 0 };
    })
    .filter((m) => m.score >= minimum)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// The confirmed facts of one past part, as a line for the AI
function describe({ job }) {
  const { part } = job;
  const values = (FIELDS[part.process] ?? []).filter((f) => Number(part[f])).map((f) => `${f} ${part[f]}`);
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 200);
  const note = job.note ? `. Estimator note: ${clean(job.note)}` : '';
  return `"${clean(job.partName)}": process ${part.process}, material ${part.material}, ${values.join(', ')}${note}`;
}

function insights(jobs) {
  const checked = reviewed(jobs);
  const score = (list) => {
    const rows = list.flatMap((j) => compare(j.ai, j.part));
    return rows.length ? Math.round((100 * rows.filter((r) => !r.changed).length) / rows.length) : null;
  };
  const byAge = [...checked].sort((a, b) => b.id - a.id);
  const counts = {};
  for (const job of checked) for (const c of corrections(job.ai, job.part)) counts[c.field] = (counts[c.field] ?? 0) + 1;
  const won = jobs.filter((j) => j.status === 'won');
  const decided = jobs.filter((j) => j.status === 'won' || j.status === 'lost');
  return {
    total: jobs.length,
    checked: checked.length,
    accuracy: score(checked),
    recentAccuracy: byAge.length > 10 ? score(byAge.slice(0, 10)) : null,
    olderAccuracy: byAge.length > 10 ? score(byAge.slice(10)) : null,
    corrected: Object.entries(counts).map(([field, count]) => ({ field, count })).sort((a, b) => b.count - a.count),
    wonValue: won.reduce((sum, j) => sum + j.quote.total, 0),
    winRate: decided.length ? Math.round((100 * won.length) / decided.length) : null,
    lessons: lessons(jobs).length,
    calibration: [...Object.keys(FIELDS), 'assembly'].map((process) => {
      const priced = jobs.filter((j) => j.actualPrice > 0 && j.part.process === process && j.quote.perPiece > 0);
      return {
        process,
        count: priced.length,
        factor: priced.length >= MIN_PRICES ? median(priced.map((j) => j.actualPrice / j.quote.perPiece)) : null,
      };
    }),
  };
}

module.exports = { compare, corrections, lessons, calibration, similar, insights, reviewed, lookAlikes, describe };
