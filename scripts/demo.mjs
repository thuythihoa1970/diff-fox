// A reproducible, offline maintainer walkthrough. All confirmations here are synthetic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { price, reviewed, observations, wrongClaim } from '../fixtures/review.mjs';
import { assess } from '../src/advice.mjs';
import { recordProof, proofKey } from '../src/decisions.mjs';
import { attachEvidence } from '../src/evidence.mjs';
import { packets, parseReview, combine, replaceAI } from '../src/ai.mjs';
import { markdown } from '../src/review.mjs';
import { portable, restoreIssues } from '../src/session.mjs';

function show(id, model, { rows, review }, expected) {
  const result = assess(model, rows, review);
  assert.equal(result.status, expected);
  const draft = markdown(model, rows, review, 'approve');
  assert.ok(draft.includes(result.label) && draft.includes(result.reason));
  assert.equal(draft.startsWith('## Đồng ý merge'), expected === 'ready');
  console.log('\n' + id + ' · ' + result.label + '\n' + result.reason);
  for (const c of result.cases)
    console.log(
      '  ' +
        c.row.requirementId +
        ' · ' +
        (c.scenario?.testId ?? c.row.text) +
        ' · ' +
        (c.before ?? '—') +
        ' → ' +
        (c.actual ?? '—') +
        ' · kỳ vọng ' +
        (c.expected ?? '—') +
        ' · ' +
        c.reason,
    );
  return result;
}
console.log('DiffFox 0.4 · Mô phỏng reviewer và nguồn CI. Không gửi dữ liệu tới nhà cung cấp AI.');
const demo = JSON.parse(readFileSync(new URL('../web/sample.json', import.meta.url), 'utf8'));
const demoReview = reviewed(demo);
demoReview.review.fixture = true;
show('A05 · Gia hạn', demo, demoReview, 'changes');
const stripped = structuredClone(demo);
delete stripped.metadata.sampleCases;
delete stripped.metadata.examples;
stripped.metadata.checks = [];
show('A06 · Bỏ số đo', stripped, reviewed(stripped), 'review');

const correct = price('0.90'),
  ok = reviewed(correct);
const scenario = attachEvidence(correct, ok.review, observations('90')).scenarios[0];
const requirement = ok.rows[0];
ok.review.proofs = {
  [proofKey(requirement, scenario)]: recordProof(correct, requirement, scenario, {
    author: 'Reviewer mẫu',
    reference: 'Fixture CI',
    mode: 'change',
    expected: '90',
  }),
};
ok.review.confirm = true;
show('A04 · Đổi có chủ đích', correct, ok, 'ready');

const incorrect = price(),
  bad = reviewed(incorrect),
  plan = packets(incorrect, bad.review.task);
const mock = JSON.stringify({ summary: 'Nhận xét mô phỏng', impact: 'Giá', findings: [wrongClaim] });
replaceAI(
  bad.review,
  combine([parseReview(mock, plan[0])], 'ollama', 'mock', plan, bad.review.task, true),
  incorrect,
);
const result = show('A10 · AI suy luận sai', incorrect, bad, 'review');
const finding = result.items.find((f) => f.rule === 'ai');
assert.equal(finding.reasoning, 'unverified');
console.log('  ' + finding.quote + ' · ' + wrongClaim.why + ' · Khớp dòng mã · Chưa xác minh nội dung');
bad.review.findings[finding.id] = { status: 'fail', note: 'Đã đối chiếu với yêu cầu 90.' };
const json = JSON.stringify(portable(incorrect, bad.review, assess(incorrect, bad.rows, bad.review)));
const reread = JSON.parse(json),
  fresh = reviewed(reread);
Object.assign(fresh.review, restoreIssues(reread.openIssues), { ai: reread.ai, confirm: false });
show('A15 · Mở lại vấn đề đã xác nhận', reread, fresh, 'changes');
console.log('\nKết luận trong Markdown khớp với cùng trạng thái review ở cả 5 bước.');
