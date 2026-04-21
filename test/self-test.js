// Run the humanizer through our own detector to get a quick sanity score
// without launching a browser. Scores should be close to what humanoid-js
// returns (the scoring math is mirrored).
import { planSwipe, planTap } from '../src/humanizer.js';
import { analyze } from '../src/detector.js';

const runs = 20;
const swipeScores = [];
const tapScores = [];
for (let i = 0; i < runs; i++) {
  const sw = planSwipe({ x: 60, y: 100 }, { x: 260, y: 200 }, { seed: i * 31 + 7 });
  swipeScores.push(analyze(sw, { isTrusted: true }));
  const tp = planTap({ x: 180, y: 150 }, { seed: i * 17 + 3 });
  tapScores.push(analyze(tp, { isTrusted: true }));
}

function summarize(results, label) {
  const scores = results.map((r) => r.score);
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  console.log(`${label}: avg=${avg.toFixed(1)} min=${min} max=${max}`);
  const allDetails = results.flatMap((r) => r.details);
  const counts = {};
  for (const d of allDetails) counts[d] = (counts[d] || 0) + 1;
  if (Object.keys(counts).length) {
    console.log('  penalties hit:');
    for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${k}: ${v}/${runs}`);
    }
  }
}

summarize(swipeScores, 'swipe');
summarize(tapScores, 'tap');
