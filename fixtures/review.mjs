import { analyze } from '../src/analyze.mjs';
import { checklist } from '../src/review.mjs';
export const meta = {
  repo: 'example/storefront',
  title: 'Discount',
  task: 'Giảm đúng 10% [price]',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
};
export function price(multiplier = '0.80', checks = []) {
  const src = (out) => new Map([['price.ts', 'export function price(total:number) { return ' + out + '; }']]);
  return analyze(src('total'), src('total * ' + multiplier), { ...meta, checks });
}
export function reviewed(report) {
  const rows = checklist(report, report.metadata.task);
  return {
    rows,
    review: {
      task: report.metadata.task,
      results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
      viewed: report.files.map((f) => f.path),
      confirm: true,
      findings: {},
      notes: [],
    },
  };
}
export function observations(value = '80') {
  return {
    schema: 2,
    repository: meta.repo,
    baseSha: meta.baseSha,
    headSha: meta.headSha,
    scenarios: [
      {
        id: 'discount-100',
        requirementId: 'REQ-01',
        testId: 'checkout.discount',
        testRevision: 'suite-v1',
        environment: 'node-22',
        input: { total: 100 },
        path: 'price.ts',
        line: 1,
        base: { runId: 'base-1', observedUSD: '100', status: 'passed' },
        head: { runId: 'head-2', observedUSD: value, status: value === '90' ? 'passed' : 'failed' },
      },
    ],
  };
}
export const wrongClaim = {
  path: 'price.ts',
  side: 'current',
  line: 1,
  quote: 'return total * 0.80;',
  requirement: 1,
  severity: 'high',
  title: 'Giảm 80%',
  why: '100 chỉ còn 20.',
  fix: 'Xem lại.',
  test: 'Đơn 100.',
};
export function callers(count = 1, round = false) {
  const src = (after) =>
    new Map([
      [
        'pricing.ts',
        'export function calculateTotal(x:number){return ' +
          (after ? 'x*1.08' : 'Math.round(x*1.08*100)/100') +
          ';}',
      ],
      ...Array.from({ length: count }, (_, i) => [
        'route' + i + '.ts',
        "import {calculateTotal} from './pricing'; export function renewPlan" +
          i +
          '(x:number){return ' +
          (round ? 'Math.round(calculateTotal(x)*100)/100' : 'calculateTotal(x)') +
          ';}',
      ]),
    ]);
  return analyze(src(false), src(true), { ...meta, task: 'Giữ làm tròn khi gia hạn.' });
}

import { proofKey, recordProof } from '../src/decisions.mjs';
// Explicit reviewer-controlled positive evidence, used only by tests of other gates.
export function attest(model, rows, review) {
  review.proofs = {};
  for (const row of rows.filter((r) => r.kind === 'task')) {
    review.proofs[proofKey(row, null)] = recordProof(model, row, null, {
      author: 'Fixture reviewer',
      reference: 'Fixture log 1',
      steps: 'Use the test fixture',
      expected: 'ok',
      actual: 'ok',
      mode: 'change',
    });
  }
  return review;
}
