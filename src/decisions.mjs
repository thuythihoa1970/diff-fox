import { revisionOf, fingerprint } from './evidence.mjs';
import { compare, observed, modes } from './behavior.mjs';

export const proofKey = (row, s) => JSON.stringify([row.key, s?.id ?? null]);
const binding = (model, row, s) =>
  JSON.stringify([
    revisionOf(model),
    row.key,
    row.text,
    row.requirementId,
    row.ids,
    s ? fingerprint(JSON.stringify(s)) : null,
  ]);
const field = (v) => {
  if (typeof v !== 'string') return '';
  if (v.length > 2000) throw new Error('Mỗi trường chỉ nhận tối đa 2.000 ký tự.');
  return v.trim();
};

// Created by a reviewer action, never by a model response or an observations file.
export function recordProof(model, row, s, values) {
  const entry = { binding: binding(model, row, s), date: new Date().toISOString(), mode: values.mode };
  const fields = ['author', 'reference', 'expected'];
  if (!s) fields.push('steps', 'actual');
  if (row.design) {
    if (s || values.mode !== 'design' || !['pass', 'fail'].includes(values.outcome))
      throw new Error('Cần quyết định thiết kế và tham chiếu cụ thể.');
    entry.outcome = values.outcome;
  } else if (!Object.hasOwn(modes, values.mode) || values.mode === 'design')
    throw new Error('Chọn loại thay đổi hành vi.');
  for (const k of fields) {
    entry[k] = field(values[k]);
    if (!entry[k]) throw new Error('Điền đủ người kiểm tra, nguồn, kỳ vọng và các trường của biên bản.');
  }
  if (!s && values.mode === 'preserve' && !field(values.before))
    throw new Error('Cần cả giá trị trước PR để xác nhận giữ nguyên.');
  if (!s) entry.before = field(values.before);
  return entry;
}

function manual(p) {
  if (p.mode === 'design')
    return {
      state: p.outcome,
      reason: p.outcome === 'pass' ? 'Reviewer xác nhận thiết kế.' : 'Thiết kế chưa đạt.',
    };
  if (p.actual !== p.expected) return { state: 'fail', reason: 'Kết quả quan sát khác kỳ vọng.' };
  if (p.mode === 'preserve' && p.before !== p.actual)
    return { state: 'unknown', reason: 'Giá trị trước và sau khác nhau. Xác minh lại yêu cầu.' };
  return { state: 'pass', reason: 'Biên bản thủ công khớp kỳ vọng.' };
}

export function evaluate(model, rows, review) {
  const evidence = review.evidence === undefined ? model.evidence : review.evidence;
  const m = model.metadata;
  const wrongScope =
    evidence &&
    (evidence.repository !== m.repo ||
      evidence.baseSha !== m.baseSha ||
      evidence.headSha !== m.headSha ||
      (evidence.dir || '') !== (m.dir || ''));
  const byId = new Map();
  const demo =
    review.fixture === true &&
    model.metadata.demo &&
    review.task === model.metadata.task &&
    model.metadata.sampleCases;
  for (const s of demo || evidence?.scenarios || []) {
    if (!byId.has(s.requirementId)) byId.set(s.requirementId, []);
    byId.get(s.requirementId).push(s);
  }
  const cases = [];
  for (const row of rows.filter((r) => r.kind === 'task')) {
    const scenarios = byId.get(row.requirementId);
    for (const scenario of scenarios || [null]) {
      const key = proofKey(row, scenario),
        p = review.proofs?.[key];
      let proof = null;
      if (!wrongScope && p?.binding === binding(model, row, scenario) && !isNaN(Date.parse(p.date))) {
        try {
          proof = { ...recordProof(model, row, scenario, p), date: p.date };
        } catch {}
      }
      if (demo)
        proof = {
          mode: scenario.mode,
          expected: scenario.expected,
          author: 'DiffFox',
          reference: 'npm run sample',
        };
      const detail = proof
        ? scenario
          ? compare(scenario, proof.mode, proof.expected)
          : manual(proof)
        : {
            state: 'unknown',
            reason: wrongScope
              ? 'Sai phạm vi hoặc phiên bản. Hãy nhập lại kết quả CI.'
              : p
                ? 'Bằng chứng đã cũ. Cần xác minh lại.'
                : scenario
                  ? 'Đối chiếu nguồn và nhập kỳ vọng.'
                  : row.design
                    ? 'Cần biên bản đánh giá thiết kế.'
                    : 'Chưa có bằng chứng hành vi.',
          };
      cases.push({
        ...detail,
        key,
        row,
        scenario,
        proof,
        source: demo ? 'Test mẫu' : scenario ? 'CI' : 'Thủ công',
        demo: !!demo,
        before: scenario ? observed(scenario.base) : proof?.before,
        actual: scenario ? observed(scenario.head) : proof?.actual,
        expected: proof?.expected,
      });
    }
  }
  return cases;
}

export function changeTask(review, task, rows) {
  if (review.task === task) return;
  // Never transfer a pass to changed criteria or a different input set.
  for (const r of rows.filter((r) => r.kind === 'task'))
    if (review.results[r.key]?.status === 'pass') delete review.results[r.key].status;
  review.task = task;
  review.confirm = false;
  review.proofs = {};
  review.evidence = null;
}
