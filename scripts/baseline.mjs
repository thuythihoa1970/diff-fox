import { price, reviewed, callers, wrongClaim } from '../fixtures/review.mjs';
import { packets, parseReview } from '../src/ai.mjs';
import { assess } from '../src/advice.mjs';
const report = price(),
  wide = callers(100),
  plan = (m) => packets(m, m.metadata.task);
const snapshot = (m) => {
  const { rows, review } = reviewed(m);
  return assess(m, rows, review).status;
};
console.log(
  JSON.stringify(
    {
      missing: snapshot(report),
      unrelated: snapshot(price('0.80', [{ name: 'lint', status: 'passed' }])),
      intendedWithoutProof: snapshot(price('0.90')),
      citationAccepted: parseReview(
        JSON.stringify({ summary: 'Giảm giá', impact: 'Giá', findings: [wrongClaim] }),
        plan(report)[0],
      ).issues.length,
      indistinguishable: JSON.stringify(plan(callers())) === JSON.stringify(plan(callers(1, true))),
      routes: wide.impacts.length,
      checklist: reviewed(wide).rows.length,
      provided: new Set(plan(wide)[0].callers.map((c) => c.route[0])).size,
    },
    null,
    2,
  ),
);
