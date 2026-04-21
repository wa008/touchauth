// Launches humanoid-js.pages.dev in a mobile-emulated Chromium, plays a mix
// of swipes and taps through CDP's trusted-touch path, and reads back the
// risk score it shows after each gesture.

import puppeteer from 'puppeteer';
import { humanSwipe, humanTap } from '../src/puppeteer.js';

const URL = process.env.TARGET_URL || 'https://humanoid-js.pages.dev/';
const RUNS = Number(process.env.RUNS || 10);
const HEADLESS = process.env.HEADFUL === '1' ? false : 'new';

function randint(lo, hi) { return lo + Math.floor(Math.random() * (hi - lo + 1)); }

async function main() {
  const browser = await puppeteer.launch({
    headless: HEADLESS,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  const page = await browser.newPage();

  // Emulate a touch device so the test pad's pointer/touch listeners fire.
  await page.emulate({
    viewport: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 ' +
      '(KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  });

  // Make navigator.webdriver falsey so the page's env check stays clean.
  // This is a warning-only signal (not in risk score) but flagging it helps
  // consumers know this library is suitable for agent use.
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
  });

  await page.goto(URL, { waitUntil: 'networkidle2' });
  await page.waitForSelector('#test-pad');

  const padBox = await page.$eval('#test-pad', (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });

  const rows = [];
  for (let i = 0; i < RUNS; i++) {
    // Mix: ~70% swipes, 30% taps — humanoid-js scores both.
    const isTap = Math.random() < 0.3;

    if (isTap) {
      const tx = padBox.x + randint(40, padBox.w - 40);
      const ty = padBox.y + randint(40, padBox.h - 40);
      await humanTap(page, { x: tx, y: ty }, { seed: Date.now() & 0xffffffff });
    } else {
      const fx = padBox.x + randint(20, 80);
      const fy = padBox.y + randint(30, padBox.h - 30);
      const tx = padBox.x + randint(padBox.w - 80, padBox.w - 20);
      const ty = padBox.y + randint(30, padBox.h - 30);
      await humanSwipe(
        page,
        { x: fx, y: fy },
        { x: tx, y: ty },
        { seed: (Date.now() * 7 + i) & 0xffffffff }
      );
    }

    // Let the page finish its end-handler then read the score.
    await new Promise((r) => setTimeout(r, 250));
    const result = await page.evaluate(() => ({
      score: Number(document.getElementById('risk-score').textContent),
      level: document.getElementById('risk-level').textContent,
      details: document.getElementById('risk-details').textContent,
    }));
    rows.push({ idx: i + 1, kind: isTap ? 'tap  ' : 'swipe', ...result });
    console.log(
      `#${String(i + 1).padStart(2, '0')} ${isTap ? 'tap  ' : 'swipe'} ` +
      `score=${String(result.score).padStart(3)} [${result.level}] ` +
      `${result.details}`
    );
  }

  const scores = rows.map((r) => r.score);
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  console.log('---');
  console.log(`runs=${RUNS} avg=${avg.toFixed(1)} min=${min} max=${max}`);
  const penaltyCounts = {};
  for (const r of rows) {
    if (r.score >= 100) continue;
    for (const d of r.details.split(',').map((s) => s.trim()).filter(Boolean)) {
      penaltyCounts[d] = (penaltyCounts[d] || 0) + 1;
    }
  }
  if (Object.keys(penaltyCounts).length) {
    console.log('penalties:');
    for (const [k, v] of Object.entries(penaltyCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k}: ${v}`);
    }
  }

  await browser.close();
  if (avg < 70) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
