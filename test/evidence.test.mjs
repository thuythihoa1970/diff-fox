import { test } from 'node:test';
import assert from 'node:assert/strict';
import { price, observations, reviewed } from '../fixtures/review.mjs';
import { validateEvidence, attachEvidence, requirements, revisionOf } from '../src/evidence.mjs';
test('A08 · Invalid input cannot replace the active session or supply trust', () => {
  const m = price(),
    { review } = reviewed(m),
    d = observations();
  d.trusted = true;
  d.scenarios[0].expected = '80';
  d.scenarios[0].optional = true;
  const saved = attachEvidence(m, review, d);
  assert.equal(saved.trusted, undefined);
  assert.equal(saved.scenarios[0].expected, undefined);
  for (const patch of [
    { headSha: 'c'.repeat(40) },
    { baseSha: 'd'.repeat(40) },
    { repository: 'other' },
    { dir: 'sub' },
    { scenarios: [...d.scenarios, ...d.scenarios] },
    { scenarios: [{ ...d.scenarios[0], requirementId: 'REQ-404' }] },
  ]) {
    assert.throws(() => attachEvidence(m, review, { ...d, ...patch }));
    assert.equal(review.evidence, saved);
  }
  assert.throws(() => requirements('[REQ-03] a\n[REQ-03] b'));
});
test('Local snapshots cannot inherit Git CI results', () => {
  const m = price();
  delete m.metadata.headSha;
  assert.throws(() => validateEvidence(observations(), m), /SHA/);
  const n = price('0.90');
  delete n.metadata.headSha;
  assert.notEqual(revisionOf(m), revisionOf(n));
});

test('Reject dangling line references, empty requirements and out of range lines', () => {
  const m = price(),
    data = observations();
  data.scenarios[0].line = 2;
  assert.throws(() => validateEvidence(data, m), /vị trí/i);
  delete data.scenarios[0].path;
  assert.throws(() => validateEvidence(data, m));
  for (const task of ['[REQ-01]', '[REQ-01] [design]', '[REQ-01] [price]'])
    assert.throws(() => requirements(task));
});
