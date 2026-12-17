import { fingerprint, validateEvidence } from './evidence.mjs';
import { importReview } from './ai.mjs';

// Session state never derives approval, scope confirmation or CI trust from a file.
export function preserveIssues(review, titles) {
  review.carried ??= [];
  review.findings ??= {};
  for (const title of new Set(titles)) {
    const id = 'carry:' + fingerprint(title);
    if (!review.carried.some((x) => x.id === id)) review.carried.push({ id, title });
    review.findings[id] = { status: 'fail' };
  }
}
export function restoreIssues(input) {
  if (!input) return {};
  const review = {};
  if (!Array.isArray(input) || input.some((t) => typeof t !== 'string' || !t.trim()))
    throw new Error('Danh sách vấn đề cần kiểm tra không hợp lệ.');
  preserveIssues(review, input);
  return review;
}

export function portable(model, review, advice, withNotes = false) {
  const { metadata, files, nodes, edges, stats, impacts, schema } = model;
  const result = {
    schema,
    files,
    nodes,
    edges,
    stats,
    impacts,
    metadata: { ...metadata, task: review.task },
    ai: review.ai || undefined,
    evidence: review.evidence || undefined,
  };
  result.openIssues = [
    ...new Set(
      advice.items
        .filter((f) => f.tier === 'block' && f.rule !== 'test' && f.rule !== 'syntax')
        .map((f) => f.title),
    ),
  ];
  // A list of non-authoritative observations. Never export arbitrary review state or credentials.
  result.observations = advice.cases
    .filter((c) => c.proof && !c.demo)
    .map((c) => ({
      key: c.key,
      criterion: c.row.text,
      requirementId: c.row.requirementId,
      actual: c.actual,
      before: c.before,
      expected: c.expected,
      mode: c.proof.mode,
      source: c.source,
      reference: c.proof.reference,
      date: c.proof.date,
      author: c.proof.author,
      ...(withNotes ? { steps: c.proof.steps } : {}),
    }));
  if (withNotes)
    result.sharedNotes = [
      ...review.notes,
      ...Object.entries(review.results)
        .filter(([, r]) => r.note)
        .map(([key, r]) => ({ location: key, text: r.note })),
      ...Object.entries(review.findings || {})
        .filter(([, r]) => r.note)
        .map(([key, r]) => ({ location: key, text: r.note })),
    ];
  return result;
}

export function restoreNotes(input) {
  if (!input) return [];
  if (
    !Array.isArray(input) ||
    input.some((n) => typeof n?.location !== 'string' || typeof n?.text !== 'string')
  )
    throw new Error('Ghi chú nhập không hợp lệ.');
  return input.map(({ location, text }) => ({ location, text }));
}

export function sessionKeys(input) {
  const tag = fingerprint(JSON.stringify(input));
  const keys = { active: 'difffox:v2:' + tag, legacy: ['difffox:v1:' + tag] };
  if (input.metadata.demo && input.metadata.sampleCases) {
    const metadata = { ...input.metadata };
    delete metadata.sampleCases;
    keys.legacy.push('difffox:v1:' + fingerprint(JSON.stringify({ ...input, metadata })));
  }
  return keys;
}
export function localReview(input, defaults, store, keys = sessionKeys(input)) {
  const current = store.getItem(keys.active);
  const raw = current || keys.legacy.map((k) => store.getItem(k)).find(Boolean);
  if (!raw) return defaults;
  const saved = JSON.parse(raw);
  if (!current) {
    // Preserve the original v1 key as a read-only backup.
    saved.confirm = false;
    saved.proofs = {};
    saved.evidence = defaults.evidence;
  }
  const result = { ...defaults, ...saved };
  if (result.ai) {
    try {
      result.ai = importReview(result.ai, input, result.task);
    } catch {
      result.ai = null;
      result.confirm = false;
      preserveIssues(result, ['Phản hồi AI cũ không còn khớp. Kiểm tra lại các nhận xét.']);
    }
  }
  if (result.evidence) {
    try {
      result.evidence = validateEvidence(result.evidence, input, result.task);
    } catch {
      result.confirm = false;
      result.evidence = null;
      result.proofs = {};
      preserveIssues(result, ['Bằng chứng lưu cục bộ không khớp phiên bản. Kiểm tra lại nguồn.']);
    }
  }
  return result;
}
