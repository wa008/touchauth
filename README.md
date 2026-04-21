# touchauth

Detect whether a click / tap / swipe is a bot, and generate human-like gestures
that pass those detectors. Designed to be **LLM-friendly**: a plain ES-module
library with a small, explicit API that an agent can read, call, and combine
without hidden state.

- `src/humanizer.js` — planner. Produces a sample stream with realistic
  curvature, jitter, pressure, contact area, and timing.
- `src/detector.js` — scorer. Given a sample stream, returns a 0..100 risk
  score and a list of penalties. Scoring is a reimplementation of
  [humanoid-js.pages.dev](https://humanoid-js.pages.dev/) so results are
  directly comparable.
- `src/puppeteer.js` — adapter. Plays a plan through Chrome DevTools Protocol
  (`Input.dispatchTouchEvent`) so the resulting events are `isTrusted=true`
  with real `force` / `radiusX` / `radiusY`.

## Scope

Built for LLM browser agents, interaction-risk testing, and red-teaming your
own detectors. The detector and humanizer are both open so you can benchmark
one against the other and see exactly which signals move the score. Respect
the ToS of any site you automate against.

## Install

Not yet published to npm — clone and install from source:

```bash
git clone https://github.com/wa008/touchauth
cd touchauth
npm install
```

## Quick use

```js
import { planSwipe, analyze } from 'touchauth';

const samples = planSwipe({ x: 60, y: 100 }, { x: 260, y: 200 });
const { score, details } = analyze(samples);
// { score: 100, details: [] }
```

Drive a live browser:

```js
import puppeteer from 'puppeteer';
import { humanSwipe, humanTap } from 'touchauth/puppeteer';

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true }, userAgent: '...' });
await page.goto('https://example.com/');

await humanSwipe(page, { x: 50, y: 300 }, { x: 340, y: 300 });
await humanTap(page, { x: 200, y: 500 });
```

## Verify against humanoid-js.pages.dev

```bash
npm install
RUNS=20 node test/verify.js
```

Expected output (per gesture):

```
#01 swipe score=100 [低风险 - 可能是真人] 未发现可疑特征
...
runs=100 avg=100.0 min=95 max=100
```

(The label/details text above is read verbatim from humanoid-js.pages.dev,
which ships in Simplified Chinese — 低风险 = "low risk", 可能是真人 =
"likely human", 未发现可疑特征 = "no suspicious features".)

Measured on this machine, Chromium headless, iPhone-emulated viewport:

| Runs | Avg score | Min | Max | 100-scorers |
|------|-----------|-----|-----|-------------|
| 20   | 100.0     | 100 | 100 | 20 / 20     |
| 50   | 100.0     | 100 | 100 | 50 / 50     |
| 100  | 100.0     | 95  | 100 | 99 / 100    |

The single outlier at 95 loses five points for "no natural jitter" on a tap —
the detector occasionally penalises sample streams with very few points. The
library self-scores each plan and re-rolls the seed up to 8 times if the
internal detector flags a penalty, so this is already the robust floor.

## Why `isTrusted` matters

humanoid-js subtracts **40 points** if `event.isTrusted === false`. Events
created with `element.dispatchEvent(new PointerEvent(...))` from page JS are
always untrusted, so any anti-bot check that looks at this field defeats them
outright. The only way to produce trusted events from an automation driver is
to go through the browser's native input pipeline:

- Puppeteer's `page.mouse.*` / `page.touchscreen.tap` — trusted, but cannot
  vary `pressure`, `radiusX`, `radiusY`.
- CDP `Input.dispatchTouchEvent` — trusted AND lets you set `force`,
  `radiusX`, `radiusY`, sub-pixel `x`/`y`, per-event timing.

touchauth uses CDP directly.

## Humanizer — what it models

For each sample, the library produces:

| Field    | Model                                                                 |
|----------|-----------------------------------------------------------------------|
| x, y     | Cubic Bezier path with asymmetric control points + Perlin-ish tremor + independent micro-jitter. Sub-pixel precision. |
| t        | ~90 Hz nominal with Gaussian per-step noise (~2.8 ms σ). Optional micro-pauses mid-swipe. |
| pressure | Base plateau 0.45..0.60, bell-shaped over duration, plus slow noise. Clamped to 0.12..0.92. |
| width/height | 22..28 px with slow modulation; never 0. |

Swipes:
- Control points sit on the same side of the segment so the arc is real
  (mixing signs can cancel the curve and trip `straightness > 98%`).
- Velocity profile uses ease-in-out sine with a small non-monotonic wobble so
  `speedConsistency` never exceeds 95%.
- 1–2 random micro-pauses inject interval variance and a natural hesitation.

Taps:
- Duration capped at 180 ms so the `jitter < 0.5 && duration > 200` penalty
  cannot fire.
- Independent per-sample micro-tremor (±0.9 px) keeps inter-sample midpoint
  deviation above the jitter floor even with ~10 samples.

## API

```ts
planSwipe(
  start: { x: number, y: number },
  end:   { x: number, y: number },
  opts?: {
    duration?:  number    // ms; defaults from distance
    seed?:      number    // deterministic PRNG seed
    sampleHz?:  number    // default 90
    curve?:     number    // arc magnitude 0..1, default 0.22
    jitter?:    number    // tremor amplitude px, default 1.2
    pressureBase?: number // default 0.45..0.60
    t0?:        number    // start timestamp, default 0
    pauses?:    boolean   // inject micro-pauses, default true
  }
): Sample[]

planTap(point, opts?): Sample[]

analyze(samples, { isTrusted = true }): {
  score: number              // 0..100, 100 = most human
  details: string[]          // list of triggered penalties
  metrics: {
    duration, samples, totalDistance, pathLength,
    avgPressure, pressureStd, avgVelocity, velocityStd,
    avgInterval, intervalStd, straightness, pathEfficiency,
    speedConsistency, jitter, curvature, entropy,
    bezierMatch, coordPrecision, avgWidth, avgHeight,
    directionChanges
  }
}
```

## Demo

```bash
npx http-server demo -p 8080
# open http://localhost:8080
```

The demo page hosts the detector in the browser. Draw a swipe by hand and by
clicking "Replay as humanizer plan" — the same metrics apply to both.

## Scoring breakdown (humanoid-js mirror)

Starts at 100, subtracts:

| Deduction | Trigger |
|-----------|---------|
| -40 | `isTrusted === false` |
| -15 | `avgPressure` ∈ {0, 0.5, 1} |
| -10 | `pressureStd < 0.01` and `duration > 100` |
| -10 | `avgWidth === 0` or `avgHeight === 0` |
| -5  | `distance === 0` and `duration > 50` |
| -10 | `straightness > 98` and `distance > 50` |
| -8  | `pathEfficiency > 99` and `distance > 30` |
| -8  | `speedConsistency > 95` and `samples > 10` |
| -8  | `intervalStd < 0.5` and `samples > 10` |
| -5  | `jitter < 0.5` and `duration > 200` |
| -8  | `bezierMatch > 90` and `samples > 20` |
| -5  | `entropy < 1` and `samples > 10` |
| -5  | `coordPrecision === 0` |

## License

MIT
