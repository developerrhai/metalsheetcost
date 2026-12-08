// Small 3D preview of a STEP model: drag to turn, scroll to zoom, click a part in the list to highlight it.
function createViewer(box, meshes) {
  const canvas = document.createElement('canvas');
  canvas.className = 'model';
  canvas.setAttribute('aria-label', '3D model. Drag to rotate, scroll to zoom.');
  const gl = meshes.length && canvas.getContext('webgl', { antialias: true });
  if (!gl) {
    const note = document.createElement('div');
    note.className = 'none';
    note.textContent = meshes.length ? '3D view is not supported by this browser' : 'Model is too large to preview. The values are still measured.';
    box.replaceChildren(note);
    return null;
  }
  box.replaceChildren(canvas);

  const data = [];
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    const point = (i) => mesh.position.slice(i * 3, i * 3 + 3);
    for (let i = 0; i < mesh.index.length; i += 3) {
      const [a, b, c] = [point(mesh.index[i]), point(mesh.index[i + 1]), point(mesh.index[i + 2])];
      const u = b.map((v, k) => v - a[k]);
      const v = c.map((w, k) => w - a[k]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const length = Math.hypot(...n) || 1;
      for (const p of [a, b, c]) {
        data.push(...p, n[0] / length, n[1] / length, n[2] / length, mesh.part);
        p.forEach((value, k) => { low[k] = Math.min(low[k], value); high[k] = Math.max(high[k], value); });
      }
    }
  }
  const center = low.map((v, k) => (v + high[k]) / 2);
  const radius = Math.hypot(...high.map((v, k) => v - low[k])) / 2 || 1;

  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    return s;
  };
  const program = gl.createProgram();
  gl.attachShader(program, shader(gl.VERTEX_SHADER, `
    attribute vec3 position, normal; attribute float part;
    uniform mat3 turn; uniform vec3 center; uniform float radius, zoom, aspect, chosen;
    varying float light, marked;
    void main() {
      vec3 p = turn * (position - center) / radius;
      light = 0.35 + 0.65 * abs(dot(turn * normal, normalize(vec3(0.3, 0.5, 0.8))));
      marked = abs(part - chosen) < 0.5 ? 1.0 : 0.0;
      gl_Position = vec4(p.x * zoom / max(aspect, 1.0), p.y * zoom * min(aspect, 1.0), -p.z * 0.5, 1.0);
    }`));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, `
    precision mediump float; varying float light, marked;
    void main() { gl_FragColor = vec4(mix(vec3(0.66, 0.72, 0.82), vec3(1.0, 0.62, 0.12), marked) * light, 1.0); }`));
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
  for (const [name, count, offset] of [['position', 3, 0], ['normal', 3, 12], ['part', 1, 24]]) {
    const location = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, count, gl.FLOAT, false, 28, offset);
  }
  gl.enable(gl.DEPTH_TEST);
  const uniform = (name) => gl.getUniformLocation(program, name);

  let yaw = -0.6;
  let pitch = -1.0;
  let zoom = 0.95;
  let chosen = -1;

  function draw() {
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    gl.viewport(0, 0, width, height);
    gl.clearColor(0.933, 0.941, 0.961, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cx = Math.cos(pitch), sx = Math.sin(pitch);
    // Turn around the model's vertical (Z) axis, then tilt towards the viewer
    gl.uniformMatrix3fv(uniform('turn'), false, [cy, sy * cx, sy * sx, -sy, cy * cx, cy * sx, 0, -sx, cx]);
    gl.uniform3fv(uniform('center'), center);
    gl.uniform1f(uniform('radius'), radius);
    gl.uniform1f(uniform('zoom'), zoom);
    gl.uniform1f(uniform('aspect'), width / height);
    gl.uniform1f(uniform('chosen'), chosen);
    gl.drawArrays(gl.TRIANGLES, 0, data.length / 7);
  }

  let last;
  canvas.addEventListener('pointerdown', (e) => { last = [e.clientX, e.clientY]; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointerup', () => { last = null; });
  canvas.addEventListener('pointermove', (e) => {
    if (!last) return;
    yaw += (e.clientX - last[0]) * 0.01;
    pitch += (e.clientY - last[1]) * 0.01;
    last = [e.clientX, e.clientY];
    draw();
  });
  const scaleBy = (factor) => { zoom = Math.min(12, Math.max(0.2, zoom * factor)); draw(); };
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); scaleBy(e.deltaY < 0 ? 1.15 : 1 / 1.15); }, { passive: false });
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);

  return {
    zoom(direction) {
      if (direction === 0) { yaw = -0.6; pitch = -1.0; zoom = 0.95; draw(); } else scaleBy(direction > 0 ? 1.3 : 1 / 1.3);
    },
    highlight(part) { chosen = part; draw(); },
    // Browsers allow only a few 3D contexts, so free this one
    close() { observer.disconnect(); gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}
