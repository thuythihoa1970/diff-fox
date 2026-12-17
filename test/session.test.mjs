import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { price, reviewed, attest, observations } from '../fixtures/review.mjs';
import { assess } from '../src/advice.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { localReview, restoreIssues, sessionKeys, portable } from '../src/session.mjs';
import { recordProof, proofKey } from '../src/decisions.mjs';
import { attachEvidence } from '../src/evidence.mjs';
const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));
test('A05 / A06 · remove executed tests, remove measured facts from the demo', () => {
  const { review, rows } = reviewed(sample);
  review.fixture = true;
  const a = assess(sample, rows, review);
  assert.equal(a.status, 'changes');
  assert.equal(a.cases.filter((t) => t.state === 'fail').length, 2);
  const bare = structuredClone(sample);
  delete bare.metadata.sampleCases;
  delete bare.metadata.examples;
  bare.metadata.checks = [];
  const result = assess(bare, rows, review);
  assert.equal(result.status, 'review');
  assert.ok(result.cases.every((c) => c.actual === undefined));
  assert.doesNotMatch(markdown(bare, rows, review, 'approve'), /21\.5892/);
});
test('A13 · legacy HEAD and old checkmarks are not comparable observations', () => {
  const m = price('0.80', [{ name: 'test', status: 'passed' }]),
    { review, rows } = reviewed(m);
  const keys = sessionKeys(m);
  review.notes.push({ location: 'x.ts', text: 'Keep me' });
  review.findings.old = { status: 'fail', note: 'Keep' };
  const old = JSON.stringify(review),
    saved = new Map([[keys.legacy[0], old]]);
  const restored = localReview(m, { evidence: null }, { getItem: (k) => saved.get(k) });
  assert.equal(saved.get(keys.legacy[0]), old);
  assert.equal(restored.notes[0].text, 'Keep me');
  assert.equal(restored.findings.old.status, 'fail');
  const result = assess(m, rows, restored);
  assert.equal(result.status, 'review');
  assert.equal(result.cases[0].before, undefined);
});
test('A15 · draft, browser and CLI core agree for equal reviewer state', () => {
  const m = price('0.90'),
    { review, rows } = reviewed(m);
  for (const status of ['review', 'ready', 'changes']) {
    if (status === 'ready') attest(m, rows, review);
    if (status === 'changes') review.testsFailed = true;
    const a = assess(m, rows, review);
    assert.equal(a.status, status);
    const doc = markdown(m, rows, review, 'approve');
    assert.ok(doc.includes(a.label));
    assert.ok(doc.includes(a.reason));
    assert.equal(doc.startsWith('## Đồng ý'), status === 'ready');
  }
});
test('Portable reports retain problems, omit private notes and never auto-attest', () => {
  const m = price(),
    { review, rows } = reviewed(m),
    r = rows[0];
  const s = attachEvidence(m, review, observations()).scenarios[0];
  review.proofs = {
    [proofKey(r, s)]: recordProof(m, r, s, {
      author: 'Reviewer',
      reference: 'run 4',
      expected: '90',
      mode: 'change',
    }),
  };
  review.notes.push({ location: 'x.ts', text: 'private only' });
  review.confirm = true;
  const advice = assess(m, rows, review);
  assert.equal(advice.status, 'changes');
  const report = JSON.parse(JSON.stringify(portable(m, review, advice)));
  assert.ok(!JSON.stringify(report).includes('private only'));
  assert.equal(portable(m, review, advice, true).sharedNotes[0].text, 'private only');
  assert.doesNotMatch(markdown(m, rows, review, 'comment'), /private only/);
  const review2 = { ...reviewed(report).review, ...restoreIssues(report.openIssues) };
  const again = assess(report, checklist(report, report.metadata.task), review2);
  assert.equal(again.status, 'changes');
  assert.equal(again.cases[0].state, 'unknown');
});
