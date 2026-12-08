// Reads STEP (.stp) files. Runs in a worker thread so a big model never freezes the app.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { measure } = require('./geometry');

const HARDWARE = /\b(bolt|screw|nut|washer|rivet|bearing|circlip|dowel|stud|spring|o-?ring|m\d{1,2}(x\d+)?)\b/i;
const MAX_VIEW_TRIANGLES = 120000;
const MAX_PARTS = 200;

// Turns the CAD file into a list of different parts, with how many of each, plus a 3D preview
async function parse(bytes) {
  const occt = await require('occt-import-js')();
  const result = occt.ReadStepFile(bytes, { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.001, angularDeflection: 0.2 });
  if (!result.success || !result.meshes.length) throw new Error('No 3D solid was found in this STEP file');

  const parts = [];
  const meshes = [];
  let triangleCount = 0;
  for (const mesh of result.meshes) {
    const values = measure(mesh);
    if (!values.volumeCm3) continue;
    const name = String(mesh.name || '').replace(/^Open CASCADE STEP translator.*$/, '').replace(/[\s_-]+\d+$/, '').slice(0, 80);
    // Same size and shape means the same part used again
    const key = [values.volumeCm3, values.surfaceAreaM2, values.holes, values.flatFaces].join('|');
    let index = parts.findIndex((p) => p.key === key);
    if (index < 0) {
      if (parts.length >= MAX_PARTS) throw new Error(`This assembly has more than ${MAX_PARTS} different parts`);
      index = parts.push({ key, name: name || `Part ${parts.length + 1}`, qty: 0, hardware: HARDWARE.test(name), values }) - 1;
    }
    parts[index].qty += 1;
    triangleCount += mesh.index.array.length / 3;
    if (triangleCount <= MAX_VIEW_TRIANGLES) {
      meshes.push({
        part: index,
        position: mesh.attributes.position.array.map((n) => Math.round(n * 100) / 100),
        index: Array.from(mesh.index.array),
      });
    }
  }
  if (!parts.length) throw new Error('No 3D solid was found in this STEP file');
  return {
    parts: parts.map(({ key, ...part }) => part),
    meshes: triangleCount <= MAX_VIEW_TRIANGLES ? meshes : [],
  };
}

let queue = Promise.resolve();

// One file at a time: the server is shared with other apps
function readStep(bytes, timeoutMs = 90_000) {
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: bytes });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('This model is too complex to read. Try a smaller assembly.'));
    }, timeoutMs);
    // Ending the worker straight away gives its memory back
    const done = (fn, value) => { clearTimeout(timer); fn(value); worker.terminate(); };
    worker.once('message', (m) => done(m.error ? reject : resolve, m.error ? new Error(m.error) : m.model));
    worker.once('error', () => done(reject, new Error('This STEP file could not be read')));
    worker.once('exit', () => done(reject, new Error('This STEP file could not be read')));
  });
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

if (!isMainThread && parentPort) {
  parse(new Uint8Array(workerData)).then(
    (model) => parentPort.postMessage({ model }),
    (error) => parentPort.postMessage({ error: error.message }),
  );
}

module.exports = { readStep };
