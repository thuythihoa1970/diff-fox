import { taskLines } from './shared.mjs';

// The task owns identifiers. A scenario can only reference an existing requirement.
export function requirements(task) {
  const ids = new Set();
  return taskLines(task).map((raw, i) => {
    const explicit = raw.match(/^\[(REQ-[A-Z0-9_-]+)\]\s+/i);
    const id = explicit?.[1].toUpperCase() || 'REQ-' + String(i + 1).padStart(2, '0');
    if (ids.has(id)) throw new Error('Trùng mã yêu cầu ' + id);
    if (
      /^\[REQ-[A-Z0-9_-]+\]$/i.test(raw) ||
      !raw
        .slice(explicit?.[0].length || 0)
        .replace(/^\[design\]\s*/i, '')
        .replace(/\[[^\]]+\]\s*$/, '')
        .trim()
    )
      throw new Error(id + ' · Cần mô tả yêu cầu.');
    ids.add(id);
    return { id, raw, text: raw.slice(explicit?.[0].length || 0) };
  });
}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export function fingerprint(data) {
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < data.length; i++) {
    a = Math.imul(a ^ data.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ data.charCodeAt(i);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}
const cache = new WeakMap();
export function revisionOf(report) {
  const { repo, baseSha, headSha, dir } = report.metadata;
  if (sha.test(baseSha) && sha.test(headSha)) return [repo, dir || '.', baseSha, headSha].join(' / ');
  // Local snapshot identity for invalidation, never an identity for CI.
  if (!cache.has(report))
    cache.set(report, 'local-' + fingerprint(JSON.stringify([repo, report.files, report.nodes])));
  return cache.get(report);
}
const str = (s, label) => {
  if (typeof s !== 'string' || !s.trim() || s.length > 1000) throw new Error('Thiếu hoặc sai ' + label + '.');
  return s.trim();
};
function run(data, side) {
  if (data == null) return null;
  if (typeof data !== 'object' || !['passed', 'failed', 'pending'].includes(data.status))
    throw new Error('Trạng thái test không hợp lệ.');
  const money = Object.hasOwn(data, 'observedUSD');
  if (money && Object.hasOwn(data, 'observed')) throw new Error('Chỉ dùng một trường kết quả.');
  const value = money ? data.observedUSD : data.observed;
  if (
    value !== undefined &&
    !(
      (typeof value === 'string' && value.trim() && value.length <= 2000) ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      typeof value === 'boolean'
    )
  )
    throw new Error('Giá trị đo không hợp lệ.');
  if (money && (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)))
    throw new Error('observedUSD cần chuỗi thập phân.');
  const r = { runId: str(data.runId, side + '.runId'), status: data.status };
  if (value !== undefined) r[money ? 'observedUSD' : 'observed'] = value;
  for (const k of ['testRevision', 'environment', 'testId']) if (data[k] != null) r[k] = str(data[k], k);
  if (data.input !== undefined) r.input = data.input;
  return r;
}

export function validateEvidence(data, report, task = report.metadata.task || '') {
  const m = report.metadata;
  if (!sha.test(m.baseSha) || !sha.test(m.headSha))
    throw new Error('Báo cáo cục bộ thiếu SHA. Hãy lập biên bản thủ công.');
  if (
    data?.schema !== 2 ||
    data.repository !== m.repo ||
    data.baseSha !== m.baseSha ||
    data.headSha !== m.headSha ||
    (data.dir || '') !== (m.dir || '')
  )
    throw new Error('Sai schema, repository, thư mục hoặc SHA của base / HEAD. Giữ nguyên phiên hiện tại.');
  if (
    !Array.isArray(data.scenarios) ||
    !data.scenarios.length ||
    data.scenarios.length > 2000 ||
    JSON.stringify(data).length > 2000000
  )
    throw new Error('Cần 1–2.000 kịch bản, tối đa 2 triệu ký tự.');
  const reqs = new Set(
      requirements(task)
        .filter((x) => !/^\[design\]\s+/i.test(x.text))
        .map((x) => x.id),
    ),
    seen = new Set();
  const scenarios = data.scenarios.map((s) => {
    const id = str(s?.id, 'ID kịch bản');
    if (seen.has(id) || !reqs.has(s.requirementId) || !Object.hasOwn(s, 'input'))
      throw new Error(id + ' · Trùng kịch bản, sai mã yêu cầu hoặc thiếu input.');
    seen.add(id);
    const v = {
      id,
      requirementId: s.requirementId,
      testId: str(s.testId, 'testId'),
      testRevision: str(s.testRevision, 'testRevision'),
      environment: str(s.environment, 'environment'),
      input: s.input,
      base: run(s.base, 'base'),
      head: run(s.head, 'head'),
    };
    if (!v.base && !v.head) throw new Error(id + ' · Chưa có lần chạy.');
    if (s.path == null && s.line != null) throw new Error(id + ' · Cần đường dẫn cho dòng mã.');
    if (s.path != null) {
      const file = report.files.find((f) => f.path === s.path);
      const source = file?.current || file?.old || '';
      if (
        !source ||
        !Number.isSafeInteger(s.line) ||
        s.line < 1 ||
        s.line > source.split('\n').length - Number(source.endsWith('\n'))
      )
        throw new Error(id + ' · Vị trí mã không hợp lệ.');
      v.path = s.path;
      v.line = s.line;
    }
    return v;
  });
  // No trust, expectation, review state or policy is ever read from this file.
  return {
    schema: 2,
    repository: m.repo,
    baseSha: m.baseSha,
    headSha: m.headSha,
    ...(m.dir ? { dir: m.dir } : {}),
    scenarios,
  };
}
export function attachEvidence(report, review, data) {
  const evidence = validateEvidence(data, report, review.task);
  for (const old of review.evidence?.scenarios || []) {
    if (
      !evidence.scenarios.some(
        (s) => s.id === old.id && s.requirementId === old.requirementId && s.testId === old.testId,
      )
    )
      throw new Error(
        'Bộ CI mới thiếu kịch bản đang xét · ' + old.id + '. Nhập bộ đầy đủ hoặc mở báo cáo mới.',
      );
  }
  review.evidence = evidence;
  review.confirm = false;
  return evidence;
}
