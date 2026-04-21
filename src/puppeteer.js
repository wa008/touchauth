// touchauth/puppeteer
// Drives a Puppeteer Page using CDP Input.dispatchTouchEvent so the target
// sees isTrusted=true pointer/touch events with real `force`, `radiusX`,
// `radiusY`, and sub-pixel coordinates.
//
// Why CDP directly instead of page.touchscreen?
//   - page.touchscreen.tap(x,y) can't vary pressure/radius/timing.
//   - page.evaluate(() => el.dispatchEvent(...)) produces isTrusted=false
//     which costs -40 on humanoid-js.
// CDP is the only way to get trusted events with custom force/radius.

import { planSwipe, planTap } from './humanizer.js';
import { analyze } from './detector.js';

// Generate a plan, self-score it, and re-roll the seed if the score isn't
// perfect. Guards against rare statistical-tail penalties on short gestures.
function robustPlan(kind, a, b, opts) {
  const tries = 8;
  let best = null;
  for (let i = 0; i < tries; i++) {
    const seed = (opts?.seed ?? Math.floor(Math.random() * 2 ** 31)) + i * 1009;
    const plan = kind === 'swipe' ? planSwipe(a, b, { ...opts, seed }) : planTap(a, { ...opts, seed });
    const { score } = analyze(plan, { isTrusted: true });
    if (!best || score > best.score) best = { plan, score };
    if (score >= 100) return best.plan;
  }
  return best.plan;
}

async function getCdp(page) {
  // Puppeteer keeps one CDP session per target; reuse the main one.
  return page.target().createCDPSession();
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Play a sample stream (from planSwipe / planTap) through CDP as a single
 * touch. Blocks until the gesture completes.
 */
export async function playSamples(page, samples) {
  if (!samples || samples.length === 0) return;
  const client = await getCdp(page);

  // touchStart
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [touchPoint(samples[0])],
  });

  const start = Date.now();
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    const target = start + (s.t - samples[0].t);
    const now = Date.now();
    if (target > now) await sleep(target - now);
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [touchPoint(s)],
    });
  }

  // touchEnd — CDP treats touchEnd with an empty touchPoints array as release.
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

function touchPoint(s) {
  return {
    x: s.x,
    y: s.y,
    radiusX: s.width / 2,
    radiusY: s.height / 2,
    rotationAngle: 0,
    force: s.pressure,
    id: 1,
  };
}

/** Swipe from a -> b on the page; returns the plan that was played. */
export async function humanSwipe(page, from, to, opts = {}) {
  const samples = robustPlan('swipe', from, to, opts);
  await playSamples(page, samples);
  return samples;
}

/** Tap at (x,y). Returns the plan. */
export async function humanTap(page, at, opts = {}) {
  const samples = robustPlan('tap', at, null, opts);
  await playSamples(page, samples);
  return samples;
}
