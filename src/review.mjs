import { assess, tiers } from './advice.mjs';
import { revisionOf } from './evidence.mjs';
import { requirements } from './evidence.mjs';

export const locationOf = (node) =>
  node.path + ':' + (node.current || node.old).line + (node.current ? '' : ' (trước PR)');
export function checklist(model, task, links = {}) {
  const rows = requirements(task).map(({ id, raw, text }, i) => {
    const design = /^\[design\]\s+/i.test(text);
    text = text.replace(/^\[design\]\s+/i, '');
    const key = 'task:' + i + ':' + raw;
    const hint = text.match(/\[([^\]]+)\]\s*$/)?.[1];
    const words = new Set(text.match(/[\w$.]+/g) || []);
    const candidates = model.nodes.filter((n) =>
      hint ? n.name === hint || n.id === hint : n.name.length >= 4 && words.has(n.name),
    );
    const ids = links[key] ?? candidates.map((n) => n.id);
    return {
      key,
      kind: 'task',
      requirementId: id,
      design,
      text: hint && candidates.length ? text.slice(0, text.lastIndexOf('[')).trim() : text,
      ids,
      manual: links[key] !== undefined,
    };
  });
  const lookup = new Map(model.nodes.map((n) => [n.id, n]));
  for (const impact of model.impacts) {
    if (impact.test) continue;
    rows.push({
      key: 'impact:' + impact.id,
      kind: 'impact',
      text: lookup.get(impact.id).name,
      ids: [...new Set([...(impact.current || []), ...(impact.old || [])])],
      impact,
    });
  }
  return rows;
}

export function canApprove(model, rows, review) {
  return assess(model, rows, review).status === 'ready';
}

const clean = (s) =>
  String(s ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|~]/g, '\\$&');
export function markdown(model, rows, review, decision, summary = '', signals) {
  const m = model.metadata;
  const nodes = new Map(model.nodes.map((n) => [n.id, n]));
  const advice = assess(model, rows, review, signals);
  if (decision === 'approve' && advice.status !== 'ready') decision = 'comment';
  const label = { comment: 'Bình luận', changes: 'Yêu cầu thay đổi', approve: 'Đồng ý merge' }[decision];
  const out = [
    '## ' + label + ' · ' + clean(m.title),
    '',
    clean(m.repo) + ' · ' + clean(m.base) + ' → ' + clean(m.head),
    m.baseSha && m.headSha ? clean(m.baseSha) + ' → ' + clean(m.headSha) : '',
    '',
  ];
  if (summary.trim()) out.push(summary.trim(), '');
  out.push('### Khuyến nghị của DiffFox · ' + advice.label, '');
  out.push(clean(advice.reason), '', '### Đối chiếu hành vi', '', clean(revisionOf(model)), '');
  for (const c of advice.cases) {
    const status = { pass: 'Đạt', fail: 'Vi phạm', unknown: 'Chưa đủ bằng chứng' }[c.state];
    out.push(
      '- **' + status + '** · ' + clean(c.row.requirementId) + ' · ' + clean(c.row.text),
      '  - Trước ' +
        clean(c.before ?? '—') +
        ' · Sau ' +
        clean(c.actual ?? '—') +
        ' · Kỳ vọng ' +
        clean(c.expected ?? '—'),
      '  - ' + clean(c.reason),
    );
    if (c.scenario)
      out.push(
        '  - ' +
          clean(c.scenario.testId) +
          ' · ' +
          clean(c.scenario.base?.runId ?? '—') +
          ' / ' +
          clean(c.scenario.head?.runId ?? '—') +
          (c.scenario.path ? ' · ' + clean(c.scenario.path) + ':' + c.scenario.line : ''),
      );
    if (c.proof)
      out.push(
        '  - ' +
          c.source +
          ' · ' +
          clean(c.proof.author) +
          ' · ' +
          clean(c.proof.reference) +
          ' · ' +
          clean(c.proof.date || ''),
      );
    else out.push('  - Cần đối chiếu nguồn và ghi nhận kết quả.');
  }
  out.push('');
  if (review.ai) {
    const ai = review.ai;
    out.push(
      '**' +
        (ai.manual ? 'Phản hồi tự nhập' : 'AI review') +
        ' · ' +
        clean(ai.provider) +
        ' · ' +
        clean(ai.model) +
        '**',
      '',
      ai.files.length + ' tệp · ' + ai.summaries.length + ' lượt · ' + ai.rejected + ' nhận xét bị loại',
      '',
    );
    for (const part of ai.summaries) out.push('- ' + clean(part.summary), '  - ' + clean(part.impact));
    out.push('', 'Reviewer cần kiểm tra lập luận và ảnh hưởng do model nêu.', '');
  }
  for (const item of advice.items) {
    if (item.row) continue;
    out.push(
      '- **' +
        tiers[item.tier] +
        '** · ' +
        clean(item.title) +
        (item.location ? ' · ' + clean(item.location) : ''),
    );
    if (item.prior) out.push('  - Vấn đề từ lượt trước được reviewer giữ lại.');
    if (item.quote)
      out.push(
        '  - Trích dẫn · ' +
          clean(item.quote) +
          ' · ' +
          (item.reasoning === 'unverified' ? 'Chưa xác minh nội dung' : 'Reviewer đã đánh giá'),
      );
    out.push('  - ' + clean(item.detail));
    if (item.tier !== 'accepted') out.push('  - ' + clean(item.action));
    if (review.shareNotes && item.note) out.push('  - Reviewer · ' + clean(item.note));
  }
  if (advice.pending.length) out.push('', advice.pending.join(' '));
  if (model.metadata.checks?.length)
    out.push(
      '',
      'Nguồn kết quả kiểm thử · ' + (model.metadata.demo ? 'PR mẫu' : 'Báo cáo đính kèm theo commit'),
    );
  out.push('');
  for (const kind of ['task', 'impact']) {
    const list = rows.filter((r) => r.kind === kind);
    if (!list.length) continue;
    out.push(kind === 'task' ? '### Yêu cầu' : '### Ảnh hưởng tiềm ẩn đến luồng cũ', '');
    for (const r of list) {
      const result = review.results[r.key] || {};
      const state = { pass: 'Đã xác nhận', fail: 'Có vấn đề' }[result.status] || 'Chưa xác nhận';
      out.push('- [' + (result.status === 'pass' ? 'x' : ' ') + '] **' + state + '** · ' + clean(r.text));
      if (r.impact) {
        for (const [side, name] of [
          ['old', 'Trước'],
          ['current', 'Sau'],
        ])
          if (r.impact[side])
            out.push(
              '  - ' + name + ' · ' + r.impact[side].map((id) => clean(nodes.get(id).name)).join(' → '),
            );
      }
      if (r.ids.length) out.push('  - ' + r.ids.map((id) => clean(locationOf(nodes.get(id)))).join(', '));
      if (review.shareNotes && result.note?.trim()) out.push('  - ' + clean(result.note));
    }
    out.push('');
  }
  if (review.shareNotes && review.notes.length) {
    out.push('### Nhận xét theo dòng', '');
    for (const note of review.notes) out.push('- **' + clean(note.location) + '** · ' + clean(note.text));
    out.push('');
  }
  out.push(
    'Đã xem ' +
      review.viewed.filter((p) => model.files.some((f) => f.path === p)).length +
      '/' +
      model.files.length +
      ' tệp trong phạm vi.',
  );
  if (m.dir) out.push('Phạm vi thư mục · ' + clean(m.dir));
  if (m.skipped?.length)
    out.push(
      (review.outside ? 'Đã tự kiểm tra ngoài phân tích · ' : 'Ngoài phân tích · ') +
        m.skipped.map(clean).join(', '),
    );
  if (model.stats.diagnostics.length) out.push('Lỗi cú pháp · ' + model.stats.diagnostics.length);
  out.push('Đồ thị tĩnh chỉ hỗ trợ truy vết. DiffFox không chạy kiểm thử của PR.');
  return out.join('\n').replace(/\n{3,}/g, '\n');
}
