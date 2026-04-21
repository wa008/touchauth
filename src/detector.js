// touchauth/detector
// Scores a sample stream {x, y, t, pressure, width, height, isTrusted?} as
// human vs bot. The math mirrors humanoid-js.pages.dev (MIT-compatible reimpl)
// so scores are directly comparable.
//
// Why re-implement instead of just scraping? Two reasons:
//   1. Library consumers get a standalone detector they can drop into their
//      own page to build challenges.
//   2. The humanizer can self-test before we spend a puppeteer run.

function std(arr) {
  if (arr.length === 0) return 0;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.sqrt(arr.reduce((s, v) => s + (v - mean) ** 2, 0) / arr.length);
}

function entropyOf(arr) {
  if (arr.length < 2) return 0;
  const rounded = arr.map((v) => Math.round(v * 100) / 100);
  const counts = new Map();
  for (const v of rounded) counts.set(v, (counts.get(v) || 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / arr.length;
    if (p > 0) h -= p * Math.log2(p);
  }
  return h;
}

function bezierMatch(points) {
  if (points.length < 10) return 0;
  const a = points[0];
  const b = points[points.length - 1];
  const m = points[Math.floor(points.length / 2)];
  let totalDev = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const u = 1 - t;
    const ex = u * u * a.x + 2 * u * t * m.x + t * t * b.x;
    const ey = u * u * a.y + 2 * u * t * m.y + t * t * b.y;
    totalDev += Math.hypot(points[i].x - ex, points[i].y - ey);
  }
  const avgDev = totalDev / n;
  const span = Math.hypot(b.x - a.x, b.y - a.y);
  return Math.max(0, 100 - (avgDev / Math.max(span, 1)) * 500);
}

function decimalDigits(x) {
  const s = String(x);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/**
 * Compute all metrics + risk score for one gesture.
 * `samples` is a dense stream (one per pointer event). The first sample is
 * pointerdown, the last is pointerup.
 */
export function analyze(samples, { isTrusted = true } = {}) {
  if (!samples || samples.length < 2) {
    return { score: 0, details: ['insufficient samples'], metrics: null };
  }

  const first = samples[0];
  const last = samples[samples.length - 1];

  // Intervals between samples.
  const intervals = [];
  for (let i = 1; i < samples.length; i++) {
    intervals.push(samples[i].t - samples[i - 1].t);
  }

  // Velocities and path length.
  const velocities = [];
  let pathLength = 0;
  const angles = [];
  let directionChanges = 0;
  let lastDirection = null;
  for (let i = 1; i < samples.length; i++) {
    const dx = samples[i].x - samples[i - 1].x;
    const dy = samples[i].y - samples[i - 1].y;
    const d = Math.hypot(dx, dy);
    pathLength += d;
    const dt = Math.max(samples[i].t - samples[i - 1].t, 1);
    velocities.push((d / dt) * 1000);
    if (i >= 2) {
      const ang = Math.atan2(dy, dx) * 180 / Math.PI;
      angles.push(ang);
    }
    const dir = Math.sign(dx) * 10 + Math.sign(dy);
    if (lastDirection !== null && dir !== lastDirection && d > 2) directionChanges++;
    lastDirection = dir;
  }

  const pressures = samples.map((s) => s.pressure ?? 0);
  const avgPressure = pressures.reduce((a, b) => a + b, 0) / pressures.length;
  const pressureStd = std(pressures);

  const duration = last.t - first.t;
  const totalDistance = Math.hypot(last.x - first.x, last.y - first.y);
  const avgVelocity = velocities.length ? velocities.reduce((a, b) => a + b, 0) / velocities.length : 0;
  const velocityStd = std(velocities);
  const avgInterval = intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : 0;
  const intervalStd = std(intervals);

  const straightness = pathLength > 0 ? (totalDistance / pathLength) * 100 : 0;
  const pathEfficiency = straightness; // humanoid-js uses the same formula for both
  const speedConsistency = avgVelocity > 0 ? Math.max(0, 100 - (velocityStd / avgVelocity) * 100) : 0;

  // Jitter = how far midpoints deviate from the local line between neighbours.
  let jitter = 0;
  if (samples.length > 2) {
    for (let i = 2; i < samples.length; i++) {
      const p0 = samples[i - 2];
      const p1 = samples[i - 1];
      const p2 = samples[i];
      const ex = (p0.x + p2.x) / 2;
      const ey = (p0.y + p2.y) / 2;
      jitter += Math.hypot(p1.x - ex, p1.y - ey);
    }
    jitter /= samples.length - 2;
  }

  const curvature = angles.length > 1
    ? angles.reduce((s, a, i) => (i > 0 ? s + Math.abs(a - angles[i - 1]) : s), 0) / angles.length
    : 0;

  const entropy = entropyOf([...velocities.map((v) => v / 100), ...pressures]);
  const bezier = bezierMatch(samples);

  const avgWidth = samples.reduce((s, p) => s + (p.width || 0), 0) / samples.length;
  const avgHeight = samples.reduce((s, p) => s + (p.height || 0), 0) / samples.length;

  const coordPrecision = Math.max(
    ...samples.map((p) => Math.max(decimalDigits(p.x), decimalDigits(p.y)))
  );

  // --- Risk scoring (humanoid-js compatible) --------------------------------
  let score = 100;
  const details = [];
  const ded = (amount, reason) => { score -= amount; details.push(reason); };

  if (!isTrusted) ded(40, 'untrusted event');
  if (avgPressure === 0 || avgPressure === 0.5 || avgPressure === 1) ded(15, 'fixed pressure');
  if (pressureStd < 0.01 && duration > 100) ded(10, 'pressure never changes');
  if (avgWidth === 0 || avgHeight === 0) ded(10, 'zero contact area');
  if (totalDistance === 0 && duration > 50) ded(5, 'no displacement');
  if (straightness > 98 && totalDistance > 50) ded(10, 'too straight');
  if (pathEfficiency > 99 && totalDistance > 30) ded(8, 'path efficiency too high');
  if (speedConsistency > 95 && samples.length > 10) ded(8, 'speed too consistent');
  if (intervalStd < 0.5 && samples.length > 10) ded(8, 'interval too uniform');
  if (jitter < 0.5 && duration > 200) ded(5, 'no jitter');
  if (bezier > 90 && samples.length > 20) ded(8, 'bezier-like curve');
  if (entropy < 1 && samples.length > 10) ded(5, 'low entropy');
  if (coordPrecision === 0) ded(5, 'no coord precision');

  return {
    score: Math.max(0, score),
    details,
    metrics: {
      duration,
      samples: samples.length,
      totalDistance,
      pathLength,
      avgPressure,
      pressureStd,
      avgVelocity,
      velocityStd,
      avgInterval,
      intervalStd,
      straightness,
      pathEfficiency,
      speedConsistency,
      jitter,
      curvature,
      entropy,
      bezierMatch: bezier,
      coordPrecision,
      avgWidth,
      avgHeight,
      directionChanges,
    },
  };
}
