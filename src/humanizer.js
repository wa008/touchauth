// touchauth/humanizer
// Generates human-like touch/swipe/click trajectories.
//
// Output: array of samples { x, y, t, pressure, width, height }
//   - x, y: sub-pixel coordinates
//   - t:    absolute timestamp in ms, monotonically increasing
//   - pressure: 0..1 (humans vary 0.2..0.8)
//   - width/height: contact patch px (humans ~10..50)
//
// The caller decides how to feed these into the browser. For trusted
// isTrusted=true events, use `puppeteer.js` (CDP Input.dispatchTouchEvent).

const TAU = Math.PI * 2;

// Mulberry32 — small deterministic PRNG so runs are reproducible when seeded.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v);
}

// Smooth Perlin-ish 1D noise via cubic-interpolated random lattice.
function makeNoise1D(rand) {
  const grid = new Array(256).fill(0).map(() => rand() * 2 - 1);
  const fade = (x) => x * x * (3 - 2 * x);
  return (u) => {
    const i = Math.floor(u) & 255;
    const j = (i + 1) & 255;
    const f = fade(u - Math.floor(u));
    return grid[i] * (1 - f) + grid[j] * f;
  };
}

// Ease-in-out curve for the overall velocity profile along a swipe.
function easeInOutSine(t) {
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

function lerp(a, b, t) { return a + (b - a) * t; }

// Cubic Bezier evaluator.
function cubic(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/**
 * Plan a swipe from (x0,y0) to (x1,y1).
 *
 * @param {{x:number,y:number}} start
 * @param {{x:number,y:number}} end
 * @param {object} [opts]
 * @param {number} [opts.duration] total time in ms; if omitted, sized by distance + jitter
 * @param {number} [opts.seed]      deterministic PRNG seed
 * @param {number} [opts.sampleHz]  target sampling rate (Hz); actual intervals are jittered
 * @param {number} [opts.curve]     how "arc-y" the path is (0..1, default 0.15)
 * @param {number} [opts.jitter]    pixel jitter amplitude (default 1.2)
 * @param {number} [opts.pressureBase] baseline pressure (default ~0.5)
 * @param {number} [opts.t0]        starting timestamp (default 0)
 * @param {boolean} [opts.pauses]   inject 1-2 small micro-pauses mid-swipe
 * @returns {Array<{x:number,y:number,t:number,pressure:number,width:number,height:number}>}
 */
export function planSwipe(start, end, opts = {}) {
  const seed = opts.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rand = mulberry32(seed);

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);

  // Realistic finger swipe: ~600..1400 px/s. Add per-run variation.
  const baseSpeed = 800 + (rand() - 0.5) * 400;
  const duration = opts.duration ?? Math.max(180, (dist / baseSpeed) * 1000 + (rand() * 120));

  // Target ~90 Hz sampling with jitter; humanoid-js accepts 8-16ms so use ~11ms nominal.
  const sampleHz = opts.sampleHz ?? 90;
  const nominalDt = 1000 / sampleHz;
  const nSamples = Math.max(16, Math.round(duration / nominalDt));

  // Perpendicular offset for the "arc" of the swipe — people rarely move in straight lines.
  // Enforce a minimum magnitude so we don't accidentally draw a near-straight line,
  // which would spike straightness/pathEfficiency in the detector.
  const curveScale = opts.curve ?? 0.22;
  const curveMag = (0.7 + rand() * 0.35) * curveScale * dist;
  const curveAmt = curveMag * (rand() < 0.5 ? -1 : 1);
  const perpX = -dy / (dist || 1);
  const perpY = dx / (dist || 1);

  // Two control points bias the curve so it is NOT a clean quadratic Bezier
  // (humanoid-js penalizes bezierMatch > 90). We intentionally break symmetry.
  const c1Along = 0.28 + rand() * 0.12;
  const c2Along = 0.62 + rand() * 0.14;
  // Both control points sit on the same side of the line so the arc is real
  // (mixing signs can cancel out and leave a near-straight path).
  const c1OffAmp = curveAmt * (0.9 + rand() * 0.5);
  const c2OffAmp = curveAmt * (0.7 + rand() * 0.5);

  const p0x = start.x, p0y = start.y;
  const p3x = end.x,   p3y = end.y;
  const p1x = lerp(p0x, p3x, c1Along) + perpX * c1OffAmp;
  const p1y = lerp(p0y, p3y, c1Along) + perpY * c1OffAmp;
  const p2x = lerp(p0x, p3x, c2Along) + perpX * c2OffAmp;
  const p2y = lerp(p0y, p3y, c2Along) + perpY * c2OffAmp;

  // Jitter noise (hand tremor).
  const noiseX = makeNoise1D(rand);
  const noiseY = makeNoise1D(rand);
  const jitterAmp = opts.jitter ?? 1.2;

  // One or two micro-pauses (humans momentarily hesitate).
  const pauses = [];
  if (opts.pauses !== false && duration > 250) {
    const count = rand() < 0.4 ? 2 : 1;
    for (let i = 0; i < count; i++) {
      pauses.push({ at: 0.2 + rand() * 0.6, extra: 20 + rand() * 60 });
    }
  }

  const t0 = opts.t0 ?? 0;
  const pressureBase = opts.pressureBase ?? (0.45 + rand() * 0.15);

  const samples = [];
  let tAcc = 0;

  for (let i = 0; i < nSamples; i++) {
    const u = i / (nSamples - 1);
    // Non-uniform time progression: ease in, slight mid-lag, ease out.
    let ut = easeInOutSine(u);
    // Add slight non-monotonic wiggle to the velocity profile.
    ut += 0.015 * Math.sin(TAU * u * (1 + rand() * 0.5));
    ut = Math.max(0, Math.min(1, ut));

    // Time step. Base ~ nominalDt, add Gaussian jitter, bounded.
    let dt;
    if (i === 0) {
      dt = 0;
    } else {
      // Gaussian jitter of ~2.5ms on inter-sample gaps so intervalStd clears
      // humanoid-js's 0.5ms "too uniform" floor.
      dt = nominalDt + gaussian(rand) * 2.5;
      dt = Math.max(5, Math.min(24, dt));
      for (const p of pauses) {
        const pu = p.at;
        if (Math.abs(u - pu) < 1 / nSamples) dt += p.extra;
      }
    }
    tAcc += dt;

    // Cubic-Bezier position along the path.
    let x = cubic(p0x, p1x, p2x, p3x, ut);
    let y = cubic(p0y, p1y, p2y, p3y, ut);

    // Tremor jitter (smooth, not white noise).
    const jx = noiseX(i * 0.15) * jitterAmp;
    const jy = noiseY(i * 0.15 + 100) * jitterAmp;
    x += jx;
    y += jy;

    // Pressure: rises to a plateau, dips slightly, falls at release.
    // Base bell curve 0..1 over duration, scaled into [0.25, 0.75] with noise.
    const bell = Math.sin(Math.PI * u);
    let pressure = pressureBase + bell * 0.25 + (noiseX(i * 0.08 + 50) * 0.06);
    pressure = Math.max(0.12, Math.min(0.92, pressure));

    // Contact patch width/height (finger): ~22..34 px with slight modulation.
    const width = 24 + noiseX(i * 0.07 + 10) * 4 + (rand() - 0.5) * 1.5;
    const height = 26 + noiseY(i * 0.07 + 70) * 4 + (rand() - 0.5) * 1.5;

    samples.push({
      x: round(x, 2),
      y: round(y, 2),
      t: t0 + tAcc,
      pressure: round(pressure, 3),
      width: round(width, 1),
      height: round(height, 1)
    });
  }

  return samples;
}

/**
 * Plan a "tap" — a short press with micro-jitter, no intentional displacement.
 * humanoid-js still scores taps; the important things are pressure variation,
 * non-zero contact area, and a small amount of position wobble.
 */
export function planTap(point, opts = {}) {
  const seed = opts.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rand = mulberry32(seed);

  // 70..180ms — stays under humanoid-js's "no jitter" penalty threshold (200ms),
  // since tap samples are near-stationary and can't accrue real jitter.
  const duration = opts.duration ?? 70 + rand() * 110;
  const sampleHz = opts.sampleHz ?? 90;
  const nSamples = Math.max(6, Math.round((duration / 1000) * sampleHz));
  const t0 = opts.t0 ?? 0;

  const noiseX = makeNoise1D(rand);
  const noiseY = makeNoise1D(rand);

  const samples = [];
  let tAcc = 0;
  for (let i = 0; i < nSamples; i++) {
    const u = i / (nSamples - 1);
    let dt = i === 0 ? 0 : 1000 / sampleHz + gaussian(rand) * 2.8;
    dt = Math.max(5, Math.min(24, dt));
    tAcc += dt;

    // Position jitter around the target. Mix smooth noise (finger drift) with
    // a small independent component (micro-tremor) so the detector's jitter
    // metric — which looks at midpoint deviation between neighbouring samples —
    // stays above the 0.5 px "no natural jitter" threshold.
    const jx = noiseX(i * 0.2) * 1.3 + (rand() - 0.5) * 1.8;
    const jy = noiseY(i * 0.2 + 10) * 1.3 + (rand() - 0.5) * 1.8;

    // Pressure bell.
    const bell = Math.sin(Math.PI * u);
    const pressure = Math.max(0.18, Math.min(0.85, 0.35 + bell * 0.35 + (rand() - 0.5) * 0.08));

    samples.push({
      x: round(point.x + jx, 2),
      y: round(point.y + jy, 2),
      t: t0 + tAcc,
      pressure: round(pressure, 3),
      width: round(23 + (rand() - 0.5) * 3, 1),
      height: round(25 + (rand() - 0.5) * 3, 1)
    });
  }
  return samples;
}

function round(v, d) {
  const m = 10 ** d;
  return Math.round(v * m) / m;
}

export { mulberry32 as _mulberry32 };
