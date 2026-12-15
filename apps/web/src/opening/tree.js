const OPENING = document.documentElement.hasAttribute("data-opening");
// While Baton loads, the opening holds on the logo: it bobs and petals keep falling.
// `doneAt` is the logo-clock second the parent said loading finished.
const NOT_YET = 1e9;
const LOAD = { ready: !OPENING, doneAt: NOT_YET };
if (OPENING)
  window.addEventListener("message", (e) => {
    if (e.source === parent && e.data === "baton:loaded") LOAD.ready = true;
  });
// The opening fills the screen: the grid widens to its aspect, so the tree's
// outer branches (cut off by the square demo) come back into view.
const WIDE = OPENING ? Math.max(1, innerWidth / Math.max(1, innerHeight)) : 1;
const DURATION = 22.33,
  // The opening plays 1.5x as fast as the demo.
  SPEED = OPENING ? 1.5 : 1,
  BASE_COLS = 150,
  COLS = Math.round(BASE_COLS * WIDE),
  ROWS = 100,
  PHRASE = "santaro-baton-";
// Seconds, downward pitch (radians), zoom, screen x/y of the orbit target.
const CAMERA_KEYFRAMES = [
  [0, 0.04, 1, 0.48, 0.36],
  [8.5, 0.11, 1, 0.48, 0.36],
  [9.4, 0.12, 1.04, 0.482, 0.38],
  [10.15, 0.15, 1.18, 0.49, 0.427],
  [11, 0.24, 1.35, 0.53, 0.42],
  [12.2, 0.55, 1.55, 0.5, 0.54],
  [13.2, 0.95, 1.18, 0.5, 0.52],
  [14.5, 0.98, 0.94, 0.5, 0.52],
  [15.5, 0.86, 0.88, 0.5, 0.52],
  [16.5, 0.42, 1.0, 0.48, 0.45],
  [17.4, 0.14, 1.06, 0.48, 0.41],
  [19, 0.12, 1.0, 0.48, 0.43],
  [19.6, 0.13, 0.96, 0.49, 0.45],
  [20.4, 0.18, 0.98, 0.49, 0.45],
  [21.2, 0.22, 0.99, 0.5, 0.4],
  [22.33, 0.25, 0.95, 0.5, 0.36],
];
// One continuous turntable: barely moving while the tree grows, then a steady spin that
// eases down (but never stops) as the two clouds come round to face the viewer.
const SPIN = {
  start: 9.5,
  full: 11.5,
  slowFrom: 15.5,
  slowBy: 18,
  idle: 0.012,
  fast: 0.45,
  slow: 0.06,
  offset: -0.05,
};
// Integral of a smoothstep from a to b: how far a rate that fades in over [a,b] has carried.
function ramp01(a, b, t) {
  const w = b - a,
    u = Math.min(1, Math.max(0, (t - a) / w));
  return w * (u ** 3 - u ** 4 / 2) + Math.max(0, t - b);
}
function yawAt(t) {
  const { start, full, slowFrom, slowBy, idle, fast, slow, offset } = SPIN;
  return (
    offset + idle * t + fast * ramp01(start, full, t) - (fast - slow) * ramp01(slowFrom, slowBy, t)
  );
}
// The opening stops when the camera has swung round to look square at the back of the tree
// (half a turn). yawAt only ever grows, so bisect for that moment.
function backViewTime() {
  let lo = 0,
    hi = DURATION;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (yawAt(mid) < Math.PI) lo = mid;
    else hi = mid;
  }
  return hi;
}
const OPENING_END = backViewTime();
// Fritsch-Carlson cubic: velocity stays continuous through keyframes, without overshoot.
function spline(table) {
  const n = table.length,
    tracks = table[0].slice(1).map((_, j) => {
      const y = table.map((r) => r[j + 1]),
        d = [];
      for (let i = 0; i < n - 1; i++) d.push((y[i + 1] - y[i]) / (table[i + 1][0] - table[i][0]));
      const m = y.map((_, i) =>
        i === 0 || i === n - 1 || d[i - 1] * d[i] <= 0 ? 0 : 2 / (1 / d[i - 1] + 1 / d[i]),
      );
      return { y, m };
    });
  return (t) => {
    let i = 0;
    while (i < n - 2 && t > table[i + 1][0]) i++;
    const h = table[i + 1][0] - table[i][0],
      u = Math.min(1, Math.max(0, (t - table[i][0]) / h));
    const u2 = u * u,
      u3 = u2 * u;
    return tracks.map(
      ({ y, m }) =>
        (2 * u3 - 3 * u2 + 1) * y[i] +
        (u3 - 2 * u2 + u) * h * m[i] +
        (-2 * u3 + 3 * u2) * y[i + 1] +
        (u3 - u2) * h * m[i + 1],
    );
  };
}
// Each row gives the shadow, midtone and sunlit blossom colours.
const COLOUR_KEYFRAMES = [
  [9, "#ed90b8", "#ffcada", "#fff1f5"],
  [10.2, "#c92a6c", "#ff74b2", "#ffdcec"],
  [19, "#c92a6c", "#ff6fae", "#ffd4e8"],
  [19.4, "#b65e41", "#e8895a", "#f0a050"],
  [20.5, "#b65e41", "#e8895a", "#f0a050"],
  [20.92, "#821635", "#c8285a", "#f65177"],
];
const params = new URLSearchParams(OPENING ? "opening=1&chrome=0" : location.search);
const clamp = (x) => Math.min(1, Math.max(0, x));
const mix = (a, b, u) => a + (b - a) * u;
function ease(a, b, t) {
  const u = clamp((t - a) / (b - a));
  return u * u * (3 - 2 * u);
}
function track(table, t) {
  let i = 1;
  while (i < table.length - 1 && t > table[i][0]) i++;
  const a = table[i - 1],
    b = table[i],
    u = ease(a[0], b[0], t);
  return a.slice(1).map((v, j) => mix(v, b[j + 1], u));
}
let seed = 0x31bb79c1;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
const signed = () => 2 * rand() - 1,
  TAU = Math.PI * 2;
const wood = [],
  flowers = [];
// Sample the surface of a bent, tapered limb. Child limbs start on its centreline.
function limb(a, b, r0, r1, start, end, bow, level) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz),
    h = Math.hypot(dx, dz);
  const ux = h ? dz / h : 1,
    uz = h ? -dx / h : 0;
  const vx = (uz * dy) / len,
    vy = h / len,
    vz = (-ux * dy) / len;
  const steps = Math.ceil(len * 320),
    kink = signed() * 0.009;
  for (let i = 0; i <= steps; i++) {
    const u = i / steps,
      curve = Math.sin(Math.PI * u),
      rad = mix(r0, r1, u);
    const x = a[0] + dx * u + kink * curve,
      y = a[1] + dy * u + bow * curve,
      z = a[2] + dz * u;
    const count = Math.max(2, Math.ceil(rad * 1550));
    for (let j = 0; j < count; j++) {
      const angle = (TAU * (j + rand() * 0.5)) / count,
        c = rad * Math.cos(angle),
        s = rad * Math.sin(angle);
      wood.push([
        x + ux * c + vx * s,
        y + vy * s,
        z + uz * c + vz * s,
        mix(start, end, u),
        clamp(0.55 + 0.26 * Math.cos(angle) + 0.33 * signed() - 0.08 * level),
        rand(),
      ]);
    }
  }
}
// Skeleton and blossom clumps are traced in screen coordinates of the front view.
// world() undoes the camera so a traced point lands where it was traced, at any depth.
function world(u, v, z) {
  const s = 1 - z / 2.9;
  return [((u - 0.48) / 1.08) * s, 0.48 + (0.36 - v) * s, z];
}
const skeleton = [];
// Short stubby nubs give the limbs a natural silhouette without a dense lattice.
function twig(a, angle, length, radius, level, start) {
  const b = [
    a[0] + Math.cos(angle) * length,
    a[1] + Math.sin(angle) * length,
    a[2] + signed() * length * 0.6,
  ];
  const end = start + 0.35 + rand() * 0.2;
  limb(a, b, radius, radius * 0.55, start, end, signed() * 0.004, level);
}
// path: traced [u,v] points. depth: how far the tip swings towards (+) or away from the viewer.
function bough(path, depth, r0, r1, start, end, spurs = 1) {
  const n = path.length - 1,
    step = (end - start) / n;
  const points = path.map(([u, v], i) =>
    world(u, v, (depth * i) / n + (path.root ?? 0) * (1 - i / n)),
  );
  for (let i = 1; i <= n; i++) {
    const a = points[i - 1],
      b = points[i],
      ra = mix(r0, r1, (i - 1) / n),
      rb = mix(r0, r1, i / n);
    limb(a, b, ra, rb, start + step * (i - 1), start + step * i, signed() * 0.008, 1);
    skeleton.push(b);
    const heading = Math.atan2(b[1] - a[1], b[0] - a[0]);
    // Tufts follow the outer limbs in little fans with a common attachment.
    // The central leader and inner arms keep their exposed lengths.
    const fans = spurs === 2 && (path[i][0] < 0.34 || path[i][0] > 0.63);
    const count = fans ? Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * 86) : 0;
    for (let j = 0; j < count; j++) {
      const u = (j + 0.2 + rand() * 0.6) / count,
        p = a.map((v, k) => mix(v, b[k], u));
      const birth = start + step * (i - 1 + u),
        side = rand() < 0.5 ? 1 : -1;
      const spread = 0.021 + rand() * 0.041;
      for (let k = 0; k < 4; k++) {
        twig(
          p,
          heading + side * (0.42 + 0.32 * k + rand() * 0.3),
          spread * (0.62 + 0.45 * rand()),
          0.0042 + rand() * 0.003,
          2,
          birth,
        );
      }
    }
  }
  const last = points[n],
    prev = points[n - 1];
  const heading = Math.atan2(last[1] - prev[1], last[0] - prev[0]);
  if (spurs === 2)
    for (const side of [-1, 1])
      twig(last, heading + side * 0.45, 0.02 + rand() * 0.016, r1 * 0.65, 2, end - 0.2);
}
// A side branch starts at its parent's depth.
const from = (depth, path) => Object.assign(path, { root: depth });
bough(
  [
    [0.5, 0.85],
    [0.505, 0.757],
    [0.514, 0.691],
    [0.521, 0.637],
    [0.536, 0.6],
  ],
  0,
  0.021,
  0.016,
  2.02,
  4.32,
  0,
);
// Long lower arms carry the smaller, rising limbs.
bough(
  [
    [0.536, 0.6],
    [0.485, 0.572],
    [0.42, 0.542],
    [0.36, 0.522],
    [0.3, 0.512],
    [0.19, 0.512],
    [0.08, 0.52],
    [0.042, 0.55],
  ],
  0.12,
  0.016,
  0.005,
  4.3,
  7.65,
  2,
);
bough(
  from(0.035, [
    [0.42, 0.542],
    [0.38, 0.47],
    [0.35, 0.405],
    [0.29, 0.365],
    [0.22, 0.327],
    [0.17, 0.28],
    [0.145, 0.238],
  ]),
  -0.12,
  0.013,
  0.004,
  5.26,
  7.62,
  2,
);
bough(
  from(-0.045, [
    [0.29, 0.365],
    [0.225, 0.371],
    [0.16, 0.37],
    [0.105, 0.398],
  ]),
  0.04,
  0.009,
  0.003,
  6.44,
  7.84,
  2,
);
bough(
  from(0.083, [
    [0.19, 0.512],
    [0.12, 0.475],
    [0.05, 0.449],
  ]),
  -0.06,
  0.009,
  0.003,
  6.69,
  7.72,
  2,
);
// The narrow leader rises through the left fan and splits near the top.
bough(
  from(-0.018, [
    [0.38, 0.47],
    [0.36, 0.385],
    [0.36, 0.3],
    [0.367, 0.237],
    [0.395, 0.183],
    [0.4, 0.14],
  ]),
  0,
  0.007,
  0.002,
  5.65,
  7.91,
  1,
);
bough(
  from(0, [
    [0.367, 0.237],
    [0.427, 0.222],
    [0.465, 0.194],
  ]),
  0,
  0.004,
  0.0017,
  7.0,
  7.96,
  1,
);
bough(
  from(0, [
    [0.36, 0.3],
    [0.405, 0.305],
    [0.455, 0.299],
    [0.502, 0.302],
  ]),
  0.01,
  0.0035,
  0.0018,
  6.6,
  7.85,
  1,
);
bough(
  from(0, [
    [0.36, 0.3],
    [0.345, 0.228],
    [0.3, 0.2],
    [0.25, 0.185],
  ]),
  0,
  0.0035,
  0.0017,
  6.6,
  7.94,
  1,
);
bough(
  [
    [0.536, 0.6],
    [0.6, 0.574],
    [0.66, 0.54],
    [0.735, 0.512],
    [0.81, 0.49],
    [0.9, 0.453],
    [0.99, 0.446],
  ],
  -0.13,
  0.019,
  0.006,
  4.3,
  7.64,
  2,
);
bough(
  from(-0.044, [
    [0.66, 0.54],
    [0.685, 0.46],
    [0.665, 0.395],
    [0.633, 0.342],
    [0.583, 0.308],
  ]),
  0.11,
  0.014,
  0.004,
  5.4,
  7.6,
  2,
);
bough(
  from(-0.065, [
    [0.735, 0.512],
    [0.763, 0.451],
    [0.795, 0.398],
    [0.78, 0.35],
  ]),
  -0.14,
  0.012,
  0.004,
  5.95,
  7.67,
  2,
);
bough(
  from(-0.108, [
    [0.9, 0.453],
    [0.933, 0.405],
    [0.989, 0.368],
  ]),
  0.08,
  0.011,
  0.004,
  7.06,
  7.8,
  2,
);
bough(
  from(-0.12, [
    [0.95, 0.451],
    [0.972, 0.482],
    [1.01, 0.51],
  ]),
  -0.06,
  0.008,
  0.004,
  7.41,
  7.88,
  2,
);
bough(
  from(-0.087, [
    [0.81, 0.49],
    [0.796, 0.55],
    [0.778, 0.59],
  ]),
  0.09,
  0.008,
  0.003,
  6.52,
  7.66,
  2,
);
// Depth-facing limbs stay within the side masses in the front view.
bough(
  from(0.035, [
    [0.42, 0.542],
    [0.36, 0.49],
    [0.3, 0.445],
  ]),
  0.28,
  0.01,
  0.003,
  5.26,
  7.1,
);
bough(
  from(-0.044, [
    [0.66, 0.54],
    [0.7, 0.47],
    [0.745, 0.43],
  ]),
  -0.28,
  0.01,
  0.003,
  5.4,
  7.2,
);
// Blossom clumps as [x, y, radius] in pixels of a 640px trace of the 10.15 s frame.
const CLUMPS = [
  // left cloud
  [190, 62, 48],
  [252, 88, 52],
  [196, 135, 66],
  [266, 160, 44],
  [75, 88, 36],
  [124, 96, 36],
  [40, 172, 50],
  [62, 228, 52],
  [134, 228, 58],
  [36, 372, 48],
  [96, 378, 34],
  [170, 334, 54],
  [224, 352, 42],
  [142, 292, 42],
  [20, 120, 30],
  [212, 42, 26],
  // right cloud
  [420, 140, 46],
  [382, 172, 36],
  [462, 192, 58],
  [522, 202, 54],
  [480, 262, 62],
  [542, 270, 60],
  [604, 88, 36],
  [612, 150, 52],
  [590, 222, 58],
  [600, 320, 58],
  [560, 352, 54],
  [622, 392, 48],
  [598, 450, 36],
  [500, 312, 46],
  [644, 250, 48],
  [628, 46, 26],
];
// Clumps that stay shut until the camera pushes in, so the front-on gap survives until then.
const LATE = [
  [300, 150, 0.24],
  [350, 200, -0.26],
  [300, 250, -0.14],
  [390, 280, 0.22],
  [250, 230, 0.2],
  [360, 120, 0.02],
];
const clumps = [];
for (const [px, py, pr] of CLUMPS) {
  const u = 0.536 + (px / 640 - 0.555) / 1.18,
    v = 0.6 + (py / 640 - 0.71) / 1.18;
  const flat = world(u, v, 0);
  // Take depth from the nearest branch so the clump stays attached as the tree turns.
  const near = skeleton.reduce((a, b) =>
    Math.hypot(a[0] - flat[0], a[1] - flat[1]) < Math.hypot(b[0] - flat[0], b[1] - flat[1]) ? a : b,
  );
  clumps.push({
    at: world(u, v, near[2] + signed() * 0.05),
    r: (pr * 1.22) / 640 / 1.18 / 1.08,
    late: false,
  });
}
for (const [px, py, z] of LATE) {
  const u = 0.536 + (px / 640 - 0.555) / 1.18,
    v = 0.6 + (py / 640 - 0.71) / 1.18;
  clumps.push({ at: world(u, v, z), r: 0.074, late: true });
}
// Each clump is a ragged ball lit from above, so every lump reads separately.
for (const {
  at: [cx, cy, cz],
  r,
  late,
} of clumps) {
  const distance = Math.min(Math.hypot(cx + 0.17, cy - 0.39), Math.hypot(cx - 0.19, cy - 0.43));
  const birth = late ? 11.15 + 0.5 * rand() : 8.85 + 1.05 * distance + 0.12 * rand();
  const tint = signed() * 0.14,
    count = Math.round(420 * (r / 0.06) ** 2);
  for (let k = 0; k < count; k++) {
    const v = signed(),
      theta = rand() * TAU,
      ring = Math.sqrt(1 - v * v);
    // Ragged, lacy silhouette: angular lobes, spiky outliers, and small dark holes.
    const lobe =
      1 +
      0.32 * Math.sin(3 * theta + cx * 40) * Math.cos(2 * v * Math.PI + cy * 40) +
      0.22 * Math.sin(7 * theta + cz * 50);
    const rho = (rand() < 0.22 ? 1 + rand() * 0.48 : Math.cbrt(rand())) * lobe;
    const sx = ring * Math.cos(theta) * rho,
      sy = v * rho,
      sz = ring * Math.sin(theta) * rho;
    if (Math.sin(sx * 9 + cx * 80) * Math.cos(sy * 9 + cy * 80) * Math.sin(sz * 9 + cz * 80) > 0.38)
      continue;
    flowers.push([
      cx + r * sx,
      cy + r * sy,
      cz + r * sz,
      birth + 0.38 * Math.min(1, rho) + 0.07 * rand(),
      clamp(0.52 + sy * 0.4 + sz * 0.2 + tint + signed() * 0.24),
      rand(),
      Math.min(11, Math.floor(Math.hypot(cx, cz) * 23)),
      late,
    ]);
  }
}
const particles = (n) => Array.from({ length: n }, () => [rand(), rand(), rand(), rand(), rand()]);
const ground = particles(880),
  sparks = particles(130),
  petals = particles(1500),
  embers = particles(230);
// Sample once per spatial voxel. The same glyph that drifts in becomes permanent bark.
const voxels = [],
  occupied = new Set();
for (const [x, y, z, birth, shade, noise] of wood) {
  const key =
    (Math.floor(x * 165) + 128) * 65536 +
    (Math.floor(y * 118) + 64) * 256 +
    Math.floor(z * 68) +
    96;
  if (occupied.has(key)) continue;
  occupied.add(key);
  const landing = birth + 0.13 * rand(),
    flight = 0.48 + 1.05 * rand();
  voxels.push({
    x,
    y,
    z,
    landing,
    flight,
    shade,
    noise,
    sourceX: birth < 4.3 ? 0.04 + signed() * 0.25 : signed() * 0.6,
    sourceY: 0.72 + rand() * 0.3,
    sway: signed() * 0.09,
  });
}
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const colourRows = COLOUR_KEYFRAMES.map(([t, ...c]) => [t, ...c.flatMap(rgb)]);
function surface(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}
const grid = surface(COLS, ROWS),
  gc = grid.getContext("2d"),
  pixels = gc.createImageData(COLS, ROWS);
const depth = new Float32Array(COLS * ROWS),
  data = pixels.data;
function cell(x, y, z, c, light = 1) {
  const col = Math.floor((x - 0.5) * BASE_COLS + COLS / 2),
    row = Math.floor(y * ROWS);
  if (col < 0 || col >= COLS || row < 0 || row >= ROWS) return;
  const i = row * COLS + col;
  if (z < depth[i]) return;
  depth[i] = z;
  const k = i * 4;
  data[k] = c[0] * light;
  data[k + 1] = c[1] * light;
  data[k + 2] = c[2] * light;
  data[k + 3] = 255;
}
function ramp(a, b, c) {
  return Array.from({ length: 64 }, (_, i) =>
    a.map((v, j) => (i < 32 ? mix(v, b[j], i / 32) : mix(b[j], c[j], (i - 32) / 31))),
  );
}
const camera = spline(CAMERA_KEYFRAMES);
const bark = ramp(rgb("#893f37"), rgb("#e68a65"), rgb("#ffe1a9"));
const grass = rgb("#3a4526"),
  petal = rgb("#c2306a"),
  sparkColours = ["#fff6e1", "#ffc5db", "#ffd04e"].map(rgb);
// Pinpoints of white, soft pink and warm gold for the whirlpool; pink, peach and white for the motes.
const orbitColours = ["#ffffff", "#ffb8d0", "#ffc84a"].map(rgb),
  moteColours = ["#ff8fb8", "#ffb894", "#fff1ea"].map(rgb);
// spin: the turntable's own clock, which keeps going after the opening freezes the timeline.
function paintGrid(t, spin = t) {
  depth.fill(-Infinity);
  data.fill(0);
  const [pitch, zoom, panX, panY] = camera(t),
    yaw = yawAt(spin);
  const co = Math.cos(yaw),
    si = Math.sin(yaw),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch);
  const late = 0.62 * ease(21.2, 22.33, t);
  function project(x, y, z, c, light, drift = 0) {
    x *= 1.08;
    const side = x * co - z * si,
      forward = x * si + z * co,
      up = y - 0.48;
    const d = forward * cp + up * sp,
      scale = zoom / (1 - d / 2.9);
    cell(
      panX + side * scale,
      panY - (up * cp - forward * sp) * scale - drift,
      d,
      c,
      light * (0.92 + 0.24 * d),
    );
  }
  const lift = 0.24 * (1 - ease(2, 8.45, t));
  const grassLight =
    ease(1.9, 2.45, t) * (1 - ease(8.8, 9.6, t)) +
    0.32 * ease(19, 19.5, t) * (1 - ease(20.4, 21, t));
  if (grassLight > 0)
    for (const [u, v, n] of ground) {
      const r = Math.sqrt(u);
      cell(
        0.52 + 0.3 * r * Math.cos(TAU * v),
        0.83 - lift + 0.06 * r * Math.sin(TAU * v) + 0.085 * ease(18, 19, t),
        -8,
        grass,
        grassLight * (0.14 + 0.44 * n),
      );
    }
  // Leftover motes swirl loosely above the seed; age runs negative before the loop point, so
  // every term below depends only on age and the picture is identical either side of the join.
  if (t < 3.8 || t > 21.4)
    for (const [u, v, n, w, h] of embers) {
      const age = t < 3.8 ? t : t - DURATION,
        height = 0.005 + 0.275 * v;
      const radius =
        (0.018 + 0.23 * Math.sqrt(u) * Math.sin(Math.PI * (0.12 + 0.76 * v))) *
        (1 + 0.12 * Math.sin(h * TAU * 3 + age * 1.3));
      const angle = w * TAU + height * 7 + age * (2.1 + 1.5 * (1 - u));
      if (n > 0.61) continue;
      cell(
        0.56 + Math.cos(angle) * radius + 0.016 * Math.cos(n * 40 + age * 1.1),
        height +
          Math.sin(angle) * radius * 0.22 +
          0.014 * Math.sin(w * 40 + age * 1.7) -
          age * 0.018,
        -3 + Math.sin(angle),
        moteColours[h < 0.4 ? 0 : h < 0.75 ? 1 : 2],
        (0.23 + 0.48 * n) *
          (0.72 + 0.28 * Math.sin(angle)) *
          (1 - ease(2, 3.8, age)) *
          ease(-0.9, -0.12, age),
      );
    }
  if (t < 2.25 || t > 21.7) {
    const age = t > 21.7 ? t - DURATION : t;
    const fade = (1 - ease(1.65, 2.25, age)) * ease(-0.63, -0.06, age);
    for (let i = 0; i < 22; i++)
      if (i % 5 < 2)
        cell(
          0.48 + 0.005 * Math.sin(i + age),
          0.3 + i * 0.0104,
          1,
          sparkColours[2],
          fade * (0.14 + i * 0.014) * (1 - ease(1.65, 2.25, age)),
        );
    // A tilted whirlpool: it bursts open, spins faster and drains into the seed.
    const burst = ease(0.12, 0.55, t),
      tighten = ease(0.55, 1.6, t),
      spin = 2.4 * t + 2.3 * t * t;
    for (const [u, v, n, w] of sparks) {
      const radius = (0.02 + 0.19 * Math.sqrt(u)) * mix(1, 0.08, tighten) * burst;
      // A short trail behind each spark makes the rotation visible.
      for (let tail = 0; tail < 2; tail++) {
        const angle = v * TAU + spin * (1.25 - 0.5 * u) - tail * 0.11;
        const x = 0.48 + Math.cos(angle) * radius;
        const y =
          mix(0.551, 0.56, burst) +
          0.028 * tighten +
          Math.sin(angle) * radius * 0.36 +
          (n - 0.5) * 0.05 * burst * (1 - tighten);
        if (age > 0.12 && w < 0.8 + 0.2 * Math.cos(t * 16 + v * TAU)) {
          // The near half of the ring (sin > 0) burns bright and the far half dims.
          const colour = orbitColours[t > 1.25 ? 2 : Math.floor(n * 3)],
            z = 2 + Math.sin(angle) - tail * 0.1;
          const light =
            fade *
            (0.7 + 0.3 * n) *
            mix(0.6, 1.05, 0.5 + 0.5 * Math.sin(angle)) *
            (1 - tail * 0.65);
          // One glyph cell is a thin letter, so each spark takes two neighbouring cells.
          cell(x, y, z, colour, light);
          if (w > 0.7) cell(x + 1 / BASE_COLS, y, z, colour, 0.6 * light);
        }
      }
    }
    for (let i = -1; i <= 1; i++)
      for (let j = 0; j < 2; j++)
        cell(
          0.48 + i / BASE_COLS,
          mix(0.551, 0.59, ease(0.6, 2, age)) + j / ROWS,
          3,
          sparkColours[i === 0 && age > 0.3 ? 0 : 2],
          fade,
        );
  }
  const woodFade = 1 - ease(18.95, 20.72, t);
  if (t > 2 && woodFade > 0)
    for (const v of voxels) {
      const { x, y, z, landing, shade, noise } = v;
      const dt = landing - t;
      if (dt > 0) {
        if (dt >= v.flight) continue;
        const u = dt / v.flight,
          lateral = u * u * (3 - 2 * u);
        const flicker = 0.54 + 0.46 * Math.sin(t * 10 + noise * 63);
        const light =
          ease(2, 2.45, t) *
          (1 - ease(0.8, 1, u)) *
          (0.09 + 0.77 * flicker * flicker) *
          (0.04 + 0.96 * noise ** 3);
        project(
          mix(x, v.sourceX, lateral) + v.sway * Math.sin(Math.PI * u),
          mix(y, v.sourceY, u) + lift,
          z,
          moteColours[Math.floor(noise * 3)],
          light,
        );
      } else if (noise < woodFade * woodFade) {
        const trunkWidth = landing < 4.3 ? 0.46 + 0.54 * ease(2.85, 4.9, t) : 1;
        project(
          mix(0.021, x, trunkWidth),
          y + lift,
          z,
          bark[Math.floor(shade * 63)],
          woodFade * (1 - 0.9 * ease(0.7, 1.36, pitch)),
        );
      }
    }
  if (t > 8.9) {
    // Delay the crimson wave toward the perimeter.
    const palettes = Array.from({ length: 12 }, (_, i) => {
      const c = track(colourRows, t - (t > 20.4 ? i * 0.027 : 0));
      return ramp(c.slice(0, 3), c.slice(3, 6), c.slice(6, 9));
    });
    // Thin the cloud as it lifts away, leaving a sparse ghost at the loop point.
    const fresh = rgb("#ffe3ed"),
      survival = (1 - late) ** 2.2 * (1 - ease(21.55, 22.24, t));
    for (const [x, y, z, birth, n, w, band, isLate] of flowers) {
      if (t < birth || w >= survival) continue;
      // The clumps that closed the middle shed again, reopening the gap over the trunk.
      if (isLate && w < ease(15.8, 17.4, t)) continue;
      const age = t - birth,
        shimmer = 0.5 + 0.5 * Math.sin(yaw * 9 + w * 40 + x * 35 + z * 35);
      const idx = Math.floor(clamp(n * 0.55 + shimmer * 0.45) * 63);
      project(
        x + late * (n - 0.5) * 0.65,
        y,
        z,
        age < 0.12 ? fresh : palettes[band][idx],
        1 - 0.6 * late,
        late * (0.07 + n * 0.17),
      );
    }
  }
  const rain = ease(14.45, 15.4, t) * (1 - ease(18.95, 19.4, t));
  if (rain > 0)
    for (const [u, v, n, w, h] of petals) {
      if (h > rain * mix(0.15, 1, ease(16.9, 17.8, t))) continue;
      const fall = (v + (t - 14.45) * (0.16 + 0.13 * n)) % 1,
        side = ease(15.8, 17, t);
      cell(
        mix(0.14, u * 0.99, side) + (1 - side) * u * 0.73 + 0.025 * Math.sin(fall * 6 + w * 12 + t),
        mix(0.49, 0.43, side) + fall * mix(0.37, 0.61, side),
        w * 0.9 - 0.45,
        petal,
        rain * (0.38 + 0.6 * n) * Math.sin(Math.PI * fall),
      );
    }
  if (OPENING && spin > OPENING_END) {
    // The loading rain: the same petals, falling across the whole screen until Baton is ready.
    const wall = (spin - OPENING_END) / SPEED,
      pour =
        ease(LOGO_REVEAL * 0.5, LOGO_REVEAL + 0.8, wall) *
        (1 - ease(LOAD.doneAt, LOAD.doneAt + 0.9, wall));
    if (pour > 0)
      for (const [u, v, n, w, h] of petals) {
        if (h > pour * 0.55) continue;
        const fall = (v + wall * (0.1 + 0.08 * n)) % 1;
        cell(
          u * 0.99 + 0.025 * Math.sin(fall * 6 + w * 12 + wall),
          0.43 + fall * 0.61,
          w * 0.9 - 0.45,
          petal,
          pour * (0.38 + 0.6 * n) * Math.sin(Math.PI * fall),
        );
      }
  }
  LOGO.shown = false;
  if (OPENING && spin > OPENING_END) paintLogo((spin - OPENING_END) / SPEED);
  gc.putImageData(pixels, 0, 0);
  if (LOGO.shown) logoGc.putImageData(logoPixels, 0, 0);
}

// The Baton wordmark, drawn on its own glyph grid LOGO_DENSITY times finer than the tree's,
// so thin details such as the split between the t's stem and its baton survive. It glitches
// in out of the blossom colours when the tree reaches its back view, then holds still in
// front of the tree, which keeps turning at full brightness.
const LOGO_DENSITY = 2,
  FINE_COLS = COLS * LOGO_DENSITY,
  FINE_ROWS = ROWS * LOGO_DENSITY,
  LOGO = {
    cols: Math.round(BASE_COLS * 0.6 * LOGO_DENSITY),
    rows: 0,
    col0: 0,
    row0: 0,
    cells: [],
    ready: false,
    shown: false,
  },
  LOGO_REVEAL = 1.1,
  // Fine columns a glitch tear can throw a glyph sideways.
  LOGO_TEAR = 16,
  logoInk = rgb("#f2e9df"),
  logoBlossom = ["#ff8fb8", "#c2306a", "#ffe3ed", "#ffb894"].map(rgb),
  logoGhost = rgb("#ff2a6d");
const logoGrid = surface(FINE_COLS, FINE_ROWS),
  logoGc = logoGrid.getContext("2d"),
  logoPixels = logoGc.createImageData(FINE_COLS, FINE_ROWS),
  logoData = logoPixels.data;
/** Opaque pixels of the source, shrunk by `r` so hairline gaps open up to a glyph's width. */
function logoMask(image, r) {
  const w = image.naturalWidth,
    h = image.naturalHeight,
    c = surface(w, h),
    x = c.getContext("2d", { willReadFrequently: true });
  x.drawImage(image, 0, 0);
  const alpha = x.getImageData(0, 0, w, h).data,
    solid = new Uint8Array(w * h),
    across = new Uint8Array(w * h),
    mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) solid[i] = alpha[i * 4 + 3] > 128 ? 1 : 0;
  // A square erosion, done as a horizontal then a vertical minimum.
  for (let y = 0; y < h; y++)
    for (let xx = 0; xx < w; xx++) {
      let all = 1;
      for (let d = -r; d <= r && all; d++)
        all = solid[y * w + Math.min(w - 1, Math.max(0, xx + d))];
      across[y * w + xx] = all;
    }
  for (let y = 0; y < h; y++)
    for (let xx = 0; xx < w; xx++) {
      let all = 1;
      for (let d = -r; d <= r && all; d++)
        all = across[Math.min(h - 1, Math.max(0, y + d)) * w + xx];
      mask[y * w + xx] = all;
    }
  return { mask, w, h };
}
(function loadLogo() {
  const source = document.documentElement.dataset.logo;
  if (!OPENING || !source) return;
  const image = new Image();
  image.onload = () => {
    const cols = LOGO.cols,
      // A cell is two-thirds as wide as it is tall.
      rows = Math.max(1, Math.round((cols * (2 / 3) * image.naturalHeight) / image.naturalWidth));
    const { mask, w, h } = logoMask(image, Math.max(1, Math.round(image.naturalHeight / 80)));
    LOGO.rows = rows;
    LOGO.col0 = Math.round(FINE_COLS / 2 - cols / 2);
    LOGO.row0 = Math.round(FINE_ROWS / 2 - rows / 2);
    for (let row = 0; row < rows; row++)
      for (let col = 0; col < cols; col++) {
        // Light a cell when most of the (eroded) wordmark covers it.
        const x0 = Math.floor((col * w) / cols),
          x1 = Math.max(x0 + 1, Math.floor(((col + 1) * w) / cols)),
          y0 = Math.floor((row * h) / rows),
          y1 = Math.max(y0 + 1, Math.floor(((row + 1) * h) / rows));
        let on = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) on += mask[y * w + x];
        if (on / ((x1 - x0) * (y1 - y0)) >= 0.45)
          LOGO.cells.push({
            col: LOGO.col0 + col,
            row: LOGO.row0 + row,
            reveal: rand(),
            hue: rand(),
          });
      }
    LOGO.ready = true;
  };
  image.src = source;
})();
// Fine rows the settled logo floats up or down while Baton loads.
let bob = 0;
const BOB_ROWS = 5;
function put(col, row, c, light) {
  row += bob;
  if (col < 0 || col >= FINE_COLS || row < 0 || row >= FINE_ROWS) return;
  const k = (row * FINE_COLS + col) * 4;
  logoData[k] = Math.min(255, c[0] * light);
  logoData[k + 1] = Math.min(255, c[1] * light);
  logoData[k + 2] = Math.min(255, c[2] * light);
  logoData[k + 3] = 255;
}
// The letters stand in front of the tree: clear the tree glyph a settled logo glyph covers.
function occlude(col, row) {
  row += bob;
  const k = (Math.floor(row / LOGO_DENSITY) * COLS + Math.floor(col / LOGO_DENSITY)) * 4;
  data[k] = data[k + 1] = data[k + 2] = 0;
}
// Cheap deterministic noise, so a glitch frame looks the same however often it is drawn.
function hash(a, b) {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function paintLogo(wall) {
  logoData.fill(0);
  LOGO.shown = LOGO.ready;
  if (!LOGO.ready) return;
  // A slow sine bob once the glitch has settled, easing back to rest when loading is done.
  const float =
    ease(LOGO_REVEAL, LOGO_REVEAL + 0.8, wall) * (1 - ease(LOAD.doneAt, LOAD.doneAt + 0.6, wall));
  bob = Math.round(Math.sin((wall - LOGO_REVEAL) * 2.6) * BOB_ROWS * float);
  const p = clamp(wall / LOGO_REVEAL),
    // The tears jump every 55 ms, like a bad signal.
    beat = Math.floor(wall / 0.055);
  for (const { col, row, reveal, hue } of LOGO.cells) {
    const front = p * 1.3 - reveal;
    if (front < 0) {
      // Not yet arrived: now and then a stray blossom-coloured glyph flickers in.
      if (hash(beat, col * 7 + row) < 0.06 * p)
        put(
          col + Math.round((hash(row, beat) - 0.5) * LOGO_TEAR * 2),
          row,
          logoBlossom[Math.floor(hue * 4)],
          0.8,
        );
      continue;
    }
    const settle = clamp(front / 0.3);
    if (settle >= 1) {
      occlude(col, row);
      put(col, row, logoInk, 1);
      continue;
    }
    const tear = Math.round((hash(row, beat) - 0.5) * LOGO_TEAR * (1 - settle)),
      colour = logoBlossom[Math.floor(hue * 4)].map((v, i) => mix(v, logoInk[i], settle)),
      flicker = 0.55 + 0.45 * hash(beat, col + row * 31);
    put(col + tear, row, colour, flicker * (0.75 + 0.25 * settle));
    if (hue < 0.35)
      put(col + tear + (hash(col, beat) < 0.5 ? -1 : 1), row, logoGhost, 0.5 * (1 - settle));
  }
}
const lamp = params.get("glow") !== "0";
// Cache the entire phase-aligned glyph grid as one alpha atlas. One mask blit
// colours every glyph, including partially occluded silhouettes at cell boundaries.
function renderer(canvas) {
  const ctx = canvas.getContext("2d", { alpha: false });
  let atlas, layer, lc, bg, haze, logoAtlas, logoLayer, logoLc;
  function resize() {
    const box = canvas.getBoundingClientRect();
    const size = Math.max(1, Math.round(box.height * devicePixelRatio));
    const width = Math.max(1, Math.round(box.width * devicePixelRatio));
    if (atlas && canvas.width === width && canvas.height === size) return;
    canvas.width = width;
    canvas.height = size;
    atlas = surface(width, size);
    layer = surface(width, size);
    lc = layer.getContext("2d");
    const ac = atlas.getContext("2d");
    ac.fillStyle = "#fff";
    ac.font = `bold ${size / 90}px Consolas,"Cascadia Mono",monospace`;
    ac.textBaseline = "alphabetic";
    for (let row = 0; row < ROWS; row++)
      for (let col = 0; col < COLS; col++)
        ac.fillText(
          PHRASE[(col + row * 3) % PHRASE.length],
          (col * width) / COLS,
          ((row + 0.86) * size) / ROWS,
          width / COLS,
        );
    bg = surface(width, size);
    const b = bg.getContext("2d");
    b.fillStyle = "#0a0508";
    b.fillRect(0, 0, width, size);
    if (lamp) {
      b.scale(size, size);
      b.translate(0.42 - 0.5 + width / size / 2, 0.78);
      b.scale(0.12, 0.08);
      const g = b.createRadialGradient(0, 0, 0, 0, 0, 2.15);
      for (const [s, c] of [
        [0, "#ff4020bb"],
        [0.18, "#fd40248c"],
        [0.46, "#c6301940"],
        [0.72, "#90221615"],
        [1, "#78171000"],
      ])
        g.addColorStop(s, c);
      b.fillStyle = g;
      b.fillRect(-2.15, -2.15, 4.3, 4.3);
    }
    haze = surface(COLS, ROWS);
    logoAtlas = undefined;
    logoLayer = surface(width, size);
    logoLc = logoLayer.getContext("2d");
  }
  // Glyphs for the logo's finer grid, only around the wordmark, once it has loaded.
  function logoGlyphs() {
    const width = canvas.width,
      size = canvas.height;
    logoAtlas = surface(width, size);
    const ac = logoAtlas.getContext("2d");
    ac.fillStyle = "#fff";
    ac.font = `bold ${size / (90 * LOGO_DENSITY)}px Consolas,"Cascadia Mono",monospace`;
    ac.textBaseline = "alphabetic";
    const c0 = Math.max(0, LOGO.col0 - LOGO_TEAR - 2),
      c1 = Math.min(FINE_COLS, LOGO.col0 + LOGO.cols + LOGO_TEAR + 2);
    for (let row = LOGO.row0; row < LOGO.row0 + LOGO.rows; row++)
      for (let col = c0; col < c1; col++)
        ac.fillText(
          PHRASE[(col + row * 3) % PHRASE.length],
          (col * width) / FINE_COLS,
          ((row + 0.86) * size) / FINE_ROWS,
          width / FINE_COLS,
        );
  }
  return (t, spin = t) => {
    resize();
    paintGrid(t, spin);
    const s = canvas.width,
      sh = canvas.height;
    lc.globalCompositeOperation = "copy";
    lc.imageSmoothingEnabled = false;
    lc.drawImage(grid, 0, 0, s, sh);
    lc.globalCompositeOperation = "destination-in";
    lc.drawImage(atlas, 0, 0);
    ctx.drawImage(bg, 0, 0);
    ctx.drawImage(layer, 0, 0);
    if (LOGO.shown) {
      if (!logoAtlas) logoGlyphs();
      logoLc.globalCompositeOperation = "copy";
      logoLc.imageSmoothingEnabled = false;
      logoLc.drawImage(logoGrid, 0, 0, s, sh);
      logoLc.globalCompositeOperation = "destination-in";
      logoLc.drawImage(logoAtlas, 0, 0);
      ctx.drawImage(logoLayer, 0, 0);
    }
    const hc = haze.getContext("2d");
    hc.clearRect(0, 0, COLS, ROWS);
    hc.filter = "blur(0.8px)";
    hc.drawImage(grid, 0, 0);
    if (LOGO.shown) hc.drawImage(logoGrid, 0, 0, COLS, ROWS);
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = 0.34;
    ctx.drawImage(haze, 0, 0, s, sh);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  };
}
const wrap = (t) => ((t % DURATION) + DURATION) % DURATION;
const main = document.querySelector("main"),
  sheet = params.get("sheet");
let running = false,
  time = 0,
  origin = 0,
  request = 0,
  draw;
// Logo-clock seconds the logo rests after loading before Baton is told the opening is complete.
const SETTLE = 0.9;
let announced = false;
function frame(now) {
  const elapsed = ((now - origin) * SPEED) / 1000;
  if (OPENING && elapsed >= OPENING_END) {
    // The timeline holds at the back view; the turntable, logo and loading rain move on
    // for as long as Baton is still loading.
    time = OPENING_END;
    const wall = (elapsed - OPENING_END) / SPEED;
    // Loading can finish early; the logo still glitches in fully before it settles.
    if (LOAD.ready && LOAD.doneAt === NOT_YET) LOAD.doneAt = Math.max(wall, LOGO_REVEAL + 0.4);
    draw(time, elapsed);
    if (!announced && wall >= LOAD.doneAt + SETTLE) {
      announced = true;
      parent.postMessage("baton:tree-complete", parent.location.origin);
    }
    request = requestAnimationFrame(frame);
    return;
  }
  time = wrap(((now - origin) * SPEED) / 1000);
  draw(time);
  request = requestAnimationFrame(frame);
}
window.renderAt = (t) => {
  cancelAnimationFrame(request);
  running = false;
  time = wrap(Number(t) || 0);
  draw(time);
};
if (sheet !== null) {
  const panel = document.createElement("section");
  panel.id = "sheet";
  main.replaceWith(panel);
  const tiles = sheet
    .split(",")
    .map(Number)
    .filter(Number.isFinite)
    .map((t) => {
      const tile = document.createElement("figure"),
        c = document.createElement("canvas"),
        caption = document.createElement("figcaption");
      caption.textContent = `${t} s`;
      tile.append(c, caption);
      panel.append(tile);
      return { draw: renderer(c), time: wrap(t) };
    });
  draw = () => {
    for (const tile of tiles) tile.draw(tile.time);
  };
  draw();
  window.addEventListener("resize", draw);
} else {
  if (params.get("chrome") === "0") main.classList.add("bare");
  draw = renderer(main.querySelector("canvas"));
  const play = () => {
    running = true;
    origin = performance.now() - (time * 1000) / SPEED;
    request = requestAnimationFrame(frame);
  };
  window.renderAt(params.get("t"));
  if (!params.has("t")) play();
  window.addEventListener("resize", () => draw(time));
  window.addEventListener("keydown", (e) => {
    if (params.has("opening") || e.code !== "Space") return;
    e.preventDefault();
    if (e.repeat) return;
    if (running) window.renderAt(((performance.now() - origin) * SPEED) / 1000);
    else play();
  });
}
