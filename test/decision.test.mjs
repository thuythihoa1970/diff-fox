import test from 'node:test';
import assert from 'node:assert/strict';
import { price, observations, reviewed, attest } from '../fixtures/review.mjs';
import { assess } from '../src/advice.mjs';
import { recordProof, proofKey, changeTask } from '../src/decisions.mjs';
import { attachEvidence } from '../src/evidence.mjs';
import { checklist, markdown } from '../src/review.mjs';
const author = { author: 'Reviewer', reference: 'CI #21', mode: 'change', expected: '90' };
function example(value = '80', edit = () => {}) {
  const model = price(value === '90' ? '0.90' : '0.80'),
    { rows, review } = reviewed(model),
    d = observations(value);
  edit(d.scenarios[0]);
  const s = attachEvidence(model, review, d).scenarios[0];
  review.confirm = true;
  const check = () => assess(model, rows, review);
  const verify = () => {
    review.proofs = { [proofKey(rows[0], s)]: recordProof(model, rows[0], s, author) };
  };
  return { model, rows, review, check, verify };
}
for (const [id, checks] of [
  ['A01', []],
  ['A02', [{ name: 'lint', status: 'passed' }]],
]) {
  test(id + ' · checking every box and unrelated passing checks cannot justify a discount', () => {
    const m = price('0.80', checks),
      { review, rows } = reviewed(m);
    assert.equal(assess(m, rows, review).status, 'review');
    assert.doesNotMatch(markdown(m, rows, review, 'approve'), /## Đồng ý/);
  });
}
test('A03 / A04 · verified run changes the verdict in both directions', () => {
  for (const [v, status] of [
    ['80', 'changes'],
    ['90', 'ready'],
  ]) {
    const f = example(v);
    assert.equal(f.check().status, 'review');
    f.verify();
    assert.equal(f.check().status, status);
  }
});
test('A09 · claimed source alone, pending and contradictory runs cannot pass', () => {
  const a = example('90');
  assert.equal(a.check().status, 'review');
  const b = example('90', (s) => (s.head.status = 'pending'));
  b.verify();
  assert.equal(b.check().status, 'review');
  const c = example('90', (s) => (s.head.environment = 'different'));
  c.verify();
  assert.equal(c.check().status, 'review');
  const d = example('90', (s) => (s.base.status = s.head.status = 'failed'));
  d.verify();
  assert.equal(d.check().status, 'changes');
});
test('A12 · changed criteria invalidate prior confirmation and references', () => {
  const f = example('90');
  f.verify();
  assert.equal(f.check().status, 'ready');
  const next = '[REQ-01] Giảm 30%';
  changeTask(f.review, next, f.rows);
  const rows = checklist(f.model, next);
  assert.equal(assess(f.model, rows, f.review).status, 'review');
  assert.equal(f.review.confirm, false);
});
test('A14 · evidence needs a reviewer, version, steps and measured value, even without AI', () => {
  const model = price('0.90'),
    { rows, review } = reviewed(model),
    r = rows[0];
  assert.throws(() => recordProof(model, r, null, { ...author, steps: '' }));
  review.proofs = {
    [proofKey(r)]: recordProof(model, r, null, { ...author, steps: 'Đơn 100', actual: '90' }),
  };
  assert.equal(assess(model, rows, review).status, 'ready');
  assert.equal(
    assess({ ...model, metadata: { ...model.metadata, headSha: 'c'.repeat(40) } }, rows, review).status,
    'review',
  );
});

import { packets, parseReview, combine, replaceAI } from '../src/ai.mjs';
import { wrongClaim } from '../fixtures/review.mjs';
test('A10 / A11 · a matching quote cannot prove the math or erase a human blocker', () => {
  const m = price(),
    { review, rows } = reviewed(m);
  const plan = packets(m, review.task);
  const simulate = (findings) =>
    combine(
      [parseReview(JSON.stringify({ summary: 'Test', impact: 'Price', findings }), plan[0])],
      'ollama',
      'test',
      plan,
      review.task,
      true,
    );
  replaceAI(review, simulate([wrongClaim]), m);
  const suggestion = assess(m, rows, review).items.find((f) => f.rule === 'ai');
  assert.equal(suggestion.citation, 'matched');
  assert.equal(suggestion.reasoning, 'unverified');
  assert.equal(assess(m, rows, review).cases[0].state, 'unknown');
  review.findings[suggestion.id] = { status: 'fail', note: 'Confirmed' };
  replaceAI(review, simulate([]), m);
  assert.equal(assess(m, rows, review).status, 'changes');
});

test('All scenarios for one criterion must be verified and retained across imports', () => {
  const m = price('0.90'),
    { rows, review } = reviewed(m),
    data = observations('90'),
    more = observations('80').scenarios[0];
  more.id = 'discount-repeat';
  more.input = { total: 100, repeat: true };
  data.scenarios.push(more);
  const bundle = attachEvidence(m, review, data),
    [a, b] = bundle.scenarios;
  const set = (s) => (review.proofs[proofKey(rows[0], s)] = recordProof(m, rows[0], s, author));
  review.proofs = {};
  review.confirm = true;
  set(a);
  assert.equal(assess(m, rows, review).status, 'review');
  set(b);
  assert.equal(assess(m, rows, review).status, 'changes');
  assert.throws(() => attachEvidence(m, review, observations('90')), /thiếu kịch bản/);
  assert.equal(review.evidence, bundle);
  assert.equal(assess(m, rows, review).status, 'changes');
  const next = structuredClone(data);
  next.scenarios[1].head = { status: 'passed', runId: 'rerun', observedUSD: '90' };
  const changed = attachEvidence(m, review, next);
  review.confirm = true;
  assert.deepEqual(
    assess(m, rows, review).cases.map((c) => c.state),
    ['pass', 'unknown'],
  );
  set(changed.scenarios[1]);
  assert.equal(assess(m, rows, review).status, 'ready');
  review.evidence.repository = 'a/second-project';
  assert.equal(assess(m, rows, review).status, 'review');
});
test('Design criteria require a separate reason and a human verdict', () => {
  const m = price('0.90');
  m.metadata.task = '[REQ-01] [design] Keep pricing in a separate module [price]';
  const { rows, review } = reviewed(m),
    r = rows[0];
  assert.equal(r.design, true);
  assert.throws(() => attachEvidence(m, review, observations('90')));
  const values = {
    ...author,
    mode: 'design',
    reference: 'ADR 12',
    actual: 'Separate pricing module',
    expected: 'Module boundary',
    outcome: 'pass',
  };
  assert.throws(() => recordProof(m, r, null, values));
  const add = (outcome) =>
    (review.proofs = {
      [proofKey(r)]: recordProof(m, r, null, { ...values, steps: 'Compared imports with ADR', outcome }),
    });
  assert.throws(() => add(''));
  add('fail');
  assert.equal(assess(m, rows, review).status, 'changes');
  add('pass');
  assert.equal(assess(m, rows, review).status, 'ready');
});
test('Manual records reject truncation and cannot verify preservation without a baseline', () => {
  const m = price(),
    { rows } = reviewed(m);
  const values = { ...author, mode: 'preserve', steps: 'run checkout', actual: '90' };
  assert.throws(() => recordProof(m, rows[0], null, values));
  assert.throws(() => recordProof(m, rows[0], null, { ...values, before: '90', expected: '0'.repeat(2001) }));
});
