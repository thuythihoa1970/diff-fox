import test from 'node:test';
import assert from 'node:assert/strict';
import { observations } from '../fixtures/review.mjs';
import { compare } from '../src/behavior.mjs';
const run = (x) => observations(x).scenarios[0];
test('A03 · incorrect discount is caught even when a test reports success', () => {
  const s = run('80');
  s.head.status = 'passed';
  assert.equal(compare(s, 'change', '90').state, 'fail');
});
test('A04 · intended 100 → 90 is valid', () => {
  assert.equal(compare(run('90'), 'change', '90.00').state, 'pass');
});
test('A05 · cents are never rounded before comparison', () => {
  const s = run('21.5892');
  s.base.observedUSD = '21.59';
  s.head.status = 'passed';
  assert.match(compare(s, 'preserve', '21.59').reason, /Hồi quy/);
  s.head.observedUSD = '21.5900';
  assert.equal(compare(s, 'preserve', '21.59').state, 'pass');
});
test('A07 · distinguish a pre-existing failure from a regression', () => {
  const s = run('80');
  s.base.status = 'failed';
  assert.match(compare(s, 'change', '90').reason, /đã lỗi trước/);
  assert.equal(compare(s, 'change', '90').state, 'fail');
});
test('A16 · input, environment, suite and units must agree', () => {
  for (const ch of [
    { input: { total: 99 } },
    { environment: 'node-20' },
    { testRevision: 'suite-v2' },
    { testId: 'other' },
  ]) {
    const s = run('90');
    Object.assign(s.head, ch);
    assert.equal(compare(s, 'change', '90').state, 'unknown');
  }
  const s = run('90');
  delete s.base.observedUSD;
  s.base.observed = '100';
  assert.equal(compare(s, 'change', '90').state, 'unknown');
});
test('Only new functionality can pass without a baseline', () => {
  const s = run('90');
  s.base = null;
  assert.equal(compare(s, 'new', '90').state, 'pass');
  assert.equal(compare(s, 'change', '90').state, 'unknown');
  s.head.status = 'failed';
  assert.doesNotMatch(compare(s, 'change', '90').reason, /Hồi quy/);
});
