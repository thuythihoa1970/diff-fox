import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { analyze } from '../src/analyze.mjs';
const read = (dir) => new Map(readdirSync(dir).map((file) => [file, readFileSync(dir + '/' + file, 'utf8')]));
async function fixture(side, file) {
  const result = await build({
    entryPoints: ['sample/' + side + '/' + file + '.ts'],
    bundle: true,
    write: false,
    format: 'esm',
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
  );
}
const model = analyze(read('sample/base'), read('sample/head'), {
  demo: true,
  repo: 'northstar/storefront',
  pr: '248',
  title: 'Áp dụng mã giảm giá khi thanh toán',
  base: 'main',
  head: 'feat/checkout-coupon',
  task: readFileSync('sample/task.md', 'utf8').trim(),
  skipped: [],
});
// Execute only the small, repository-owned demonstration fixtures.
model.metadata.examples = {};
for (const [file, name, arg] of [
  ['billing', 'renewPlan', 19.99],
  ['cart', 'previewCart', [10.01, 9.98]],
]) {
  const proof = { call: name + '(' + JSON.stringify(arg) + ')' };
  for (const side of ['base', 'head']) {
    const result = await build({
      entryPoints: ['sample/' + side + '/' + file + '.ts'],
      bundle: true,
      write: false,
      format: 'esm',
    });
    const module = await import(
      'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
    );
    proof[side === 'base' ? 'before' : 'after'] = Number(module[name](arg).toFixed(8));
  }
  model.metadata.examples[name] = proof;
}
const before = await fixture('base', 'checkout'),
  after = await fixture('head', 'checkout');
const coupon = await fixture('head', 'coupon');
const cents = (x) => String(Number(x.toFixed(8)));
function observation(requirementId, testId, input, x, y, expected, mode, path, line) {
  const run = (value, side) => ({
    runId: 'sample/' + side + '/' + testId,
    observedUSD: cents(value),
    status: side === 'head' && cents(value) !== expected ? 'failed' : 'passed',
  });
  return {
    id: testId,
    requirementId,
    testId,
    input,
    testRevision: 'sample-04',
    environment: 'Node · sample/',
    base: x == null ? null : run(x, 'base'),
    head: run(y, 'head'),
    mode,
    expected,
    path,
    line,
  };
}
model.metadata.sampleCases = [
  observation(
    'REQ-01',
    'applyCoupon',
    { amount: 100, code: 'SAVE10' },
    null,
    coupon.applyCoupon(100, 'SAVE10'),
    '90',
    'new',
    'coupon.ts',
    3,
  ),
  observation(
    'REQ-02',
    'submitOrder',
    { amount: 100, code: 'SAVE10' },
    before.submitOrder(100, 'SAVE10').total,
    after.submitOrder(100, 'SAVE10').total,
    '97.2',
    'change',
    'pricing.ts',
    5,
  ),
  ...Object.entries(model.metadata.examples).map(([name, e]) =>
    observation('REQ-03', name, e.call, e.before, e.after, '21.59', 'preserve', 'pricing.ts', 6),
  ),
];
// The acceptance criterion explicitly requires preserving the rounded output.
const examples = Object.values(model.metadata.examples);
const mismatch = examples.filter((e) => e.before !== e.after);
model.metadata.checks = [
  {
    name: 'Giữ cách làm tròn khi không dùng mã',
    status: mismatch.length ? 'failed' : 'passed',
    detail: mismatch.map((e) => e.call + ' trả về ' + e.after + ' thay vì ' + e.before + '.').join(' '),
    path: 'pricing.ts',
    line: 6,
    symbol: 'pricing.ts::calculateTotal',
    suggestion:
      'Khôi phục bước làm tròn tổng sau thuế trong calculateTotal. Thử lại cả hai luồng với đơn 19.99 USD không dùng mã, kết quả mong đợi là 21.59 USD.',
  },
];
writeFileSync('web/sample.json', JSON.stringify(model, null, 2) + '\n');
console.log(
  model.nodes.map((n) => [n.name, n.state]),
  model.edges.length,
  model.impacts,
);
