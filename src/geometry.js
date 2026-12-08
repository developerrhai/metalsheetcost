// Measures one solid from its triangle mesh. Pure maths, no AI. All lengths in mm.

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const size = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => scale(a, 1 / (size(a) || 1));

const MAX_SHEET_MM = 12;

function triangles(mesh) {
  const p = mesh.attributes.position.array;
  const index = mesh.index.array;
  const point = (i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
  const list = [];
  for (let i = 0; i < index.length; i += 3) {
    const a = point(index[i]);
    const b = point(index[i + 1]);
    const c = point(index[i + 2]);
    const n = cross(sub(b, a), sub(c, a));
    const length = size(n);
    list.push({ points: [a, b, c], area: length / 2, normal: scale(n, 1 / (length || 1)), volume: dot(a, cross(b, c)) / 6 });
  }
  return list;
}

// Says whether a face is flat, cylindrical (with its axis and radius) or something else
function classify(list) {
  const used = list.filter((t) => t.area > 1e-9);
  if (!used.length) return null;
  const area = used.reduce((s, t) => s + t.area, 0);
  const points = used.flatMap((t) => t.points);
  const first = used[0].normal;
  if (used.every((t) => dot(t.normal, first) > 0.999)) {
    const normal = unit(used.reduce((s, t) => add(s, scale(t.normal, t.area)), [0, 0, 0]));
    return { type: 'plane', area, normal, offset: dot(points[0], normal), points };
  }

  let widest = [0, 0, 0];
  for (const t of used) {
    const c = cross(first, t.normal);
    if (size(c) > size(widest)) widest = c;
  }
  // Average over all triangles, so rounding in one of them does not tilt the axis
  let sum = [0, 0, 0];
  for (const t of used) {
    for (const other of [first, used[used.length >> 1].normal]) {
      const c = cross(other, t.normal);
      sum = add(sum, scale(c, dot(c, widest) < 0 ? -1 : 1));
    }
  }
  const axis = unit(sum);
  if (used.some((t) => Math.abs(dot(t.normal, axis)) > 0.08)) return { type: 'other', area, points };

  // Fit a circle to the points seen along the axis
  const u = unit(cross(axis, Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const v = cross(axis, u);
  // Work around the face's own middle: far from the file's origin small tilts add up
  const middleOfFace = scale(points.reduce(add, [0, 0, 0]), 1 / points.length);
  const flat = points.map((p) => [dot(sub(p, middleOfFace), u), dot(sub(p, middleOfFace), v)]);
  const mx = flat.reduce((s, p) => s + p[0], 0) / flat.length;
  const my = flat.reduce((s, p) => s + p[1], 0) / flat.length;
  let sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  for (const [px, py] of flat) {
    const x = px - mx, y = py - my, z = x * x + y * y;
    sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z;
  }
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-12) return { type: 'other', area, points };
  const cx = (sxz * syy - syz * sxy) / (2 * det);
  const cy = (syz * sxx - sxz * sxy) / (2 * det);
  const radius = Math.sqrt(cx * cx + cy * cy + sz / flat.length);
  if (flat.some(([px, py]) => Math.abs(Math.hypot(px - mx - cx, py - my - cy) - radius) > Math.max(0.02 * radius, 0.05))) {
    return { type: 'other', area, points };
  }
  const center = add(middleOfFace, add(scale(u, mx + cx), scale(v, my + cy)));
  const along = points.map((p) => dot(p, axis));
  const from = Math.min(...along);
  const to = Math.max(...along);
  const t = used[0];
  const middle = scale(add(add(t.points[0], t.points[1]), t.points[2]), 1 / 3);
  const offset = sub(middle, center);
  const radial = sub(offset, scale(axis, dot(offset, axis)));
  const inner = dot(t.normal, radial) < 0; // surface faces its own axis: a hole or inside of a bend
  const angle = area / (radius * Math.max(to - from, 1e-9));
  return { type: 'cylinder', area, axis, center, radius, from, to, inner, angle, points };
}

// Two cylinder faces share an axis line
const coaxial = (a, b) => {
  if (Math.abs(dot(a.axis, b.axis)) < 0.999) return false;
  const d = sub(b.center, a.center);
  return size(sub(d, scale(a.axis, dot(d, a.axis)))) < Math.max(0.3, 0.03 * a.radius);
};

// CAD files often split one hole or bend into several faces
function merge(cylinders) {
  const groups = [];
  for (const c of cylinders) {
    const found = groups.find((g) => {
      if (g.inner !== c.inner || Math.abs(g.radius - c.radius) > 0.1 || !coaxial(g, c)) return false;
      const [from, to] = dot(g.axis, c.axis) > 0 ? [c.from, c.to] : [-c.to, -c.from];
      return Math.abs(g.from - from) < 0.5 && Math.abs(g.to - to) < 0.5;
    });
    if (found) found.angle += c.angle;
    else groups.push({ ...c });
  }
  return groups;
}

function hull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length > 1 && turn(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

// Smallest box around the part, so a tilted part in an assembly measures the same
function boundingBox(points, normals) {
  const step = Math.max(1, Math.floor(points.length / 6000));
  const sample = points.filter((_, i) => i % step === 0);
  let best;
  for (const n of [...normals, [1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const u = unit(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
    const v = cross(n, u);
    const heights = points.map((p) => dot(p, n));
    const height = heights.reduce((m, x) => Math.max(m, x), -Infinity) - heights.reduce((m, x) => Math.min(m, x), Infinity);
    const outline = hull(sample.map((p) => [dot(p, u), dot(p, v)]));
    outline.forEach((a, i) => {
      const b = outline[(i + 1) % outline.length];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 1e-6) return;
      const ex = (b[0] - a[0]) / length, ey = (b[1] - a[1]) / length;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [px, py] of outline) {
        const x = px * ex + py * ey, y = py * ex - px * ey;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      const edge = add(scale(u, ex), scale(v, ey));
      const lined = normals.some((m) => Math.abs(dot(m, edge)) > 0.999);
      const score = (x1 - x0) * (y1 - y0) * height * (lined ? 1 : 1.1);
      if (!best || score < best.score) best = { score, sides: [x1 - x0, y1 - y0, height] };
    });
  }
  return best.sides.sort((a, b) => b - a);
}

// Smallest gap between a large flat face and the one behind it
function sheetThickness(planes) {
  const large = [...planes].sort((a, b) => b.area - a.area).slice(0, 12);
  for (const face of large) {
    let t = Infinity;
    for (const other of planes) {
      if (dot(face.normal, other.normal) > -0.999) continue;
      const gap = face.offset + other.offset;
      if (gap > 0.05 && gap < t && other.area > 0.3 * face.area) t = gap;
    }
    if (t <= MAX_SHEET_MM) return t;
  }
  return 0;
}

function measure(mesh) {
  const all = triangles(mesh);
  const area = all.reduce((s, t) => s + t.area, 0);
  const volume = Math.abs(all.reduce((s, t) => s + t.volume, 0));
  const ranges = mesh.brep_faces?.length ? mesh.brep_faces : [];
  const faces = ranges.map((f) => classify(all.slice(f.first, f.last + 1))).filter(Boolean);
  const planes = faces.filter((f) => f.type === 'plane');
  const cylinders = merge(faces.filter((f) => f.type === 'cylinder'));
  const points = all.flatMap((t) => t.points);
  const sides = boundingBox(points, [...planes].sort((a, b) => b.area - a.area).slice(0, 8).map((p) => p.normal));
  const holes = cylinders.filter((c) => c.inner && c.angle > 5.6);

  const result = {
    volumeCm3: volume / 1000,
    surfaceAreaM2: area / 1e6,
    lengthMm: sides[0], widthMm: sides[1], heightMm: sides[2],
    holes: holes.length,
    holeDiametersMm: holes.map((h) => Math.round(h.radius * 20) / 10),
    flatFaces: planes.length,
  };

  const t = sheetThickness(planes);
  // A sheet part has (almost) the same thickness everywhere: volume = half the surface x thickness
  const evenness = t ? (2 * volume) / (area * t) : 0;
  const isSheet = t > 0 && evenness > 0.7 && evenness < 1.05 && sides[1] > 6 * t;

  if (isSheet) {
    const bends = cylinders.filter((c) => c.inner && c.angle < 5.6
      && cylinders.some((o) => !o.inner && Math.abs(o.radius - c.radius - t) < 0.15 * t && coaxial(c, o)));
    const holeArea = holes.reduce((s, h) => s + Math.PI * h.radius ** 2, 0);
    const blankArea = volume / t + holeArea;
    let flatLength = sides[0];
    let flatWidth = sides[1];
    if (bends.length) {
      // Estimate of the unfolded blank: keep the width along the bend, stretch the other side
      const along = points.map((p) => dot(p, bends[0].axis));
      flatWidth = along.reduce((m, x) => Math.max(m, x), -Infinity) - along.reduce((m, x) => Math.min(m, x), Infinity);
      flatLength = blankArea / flatWidth;
    }
    Object.assign(result, {
      thicknessMm: t,
      bends: bends.length,
      flatLengthMm: Math.max(flatLength, flatWidth),
      flatWidthMm: Math.min(flatLength, flatWidth),
      // Everything that is not one of the two big skins is a cut edge
      cutLengthMm: Math.max(0, (area - (2 * volume) / t) / t),
    });
  }

  result.process = isSheet ? 'sheet_metal' : volume / (sides[0] * sides[1] * sides[2]) < 0.3 ? 'casting' : 'machining';
  result.machinedFaces = isSheet ? 0 : Math.min(planes.length, 6);
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === 'number') result[key] = Math.round(value * (key === 'surfaceAreaM2' ? 1e4 : 100)) / (key === 'surfaceAreaM2' ? 1e4 : 100);
  }
  return result;
}

module.exports = { measure };
