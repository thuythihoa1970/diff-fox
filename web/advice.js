import { esc as h, ico, btn } from './ui.js';
import { aiResult } from './ai.js';
import { resolveCitationTarget } from './ai-state.js';
import { tiers } from '../src/advice.mjs';

const verdictIcon = { changes: 'CircleAlert', review: 'TriangleAlert', ready: 'CircleCheck' };
const counts = (t) =>
  [
    t.block && t.block + ' cần sửa',
    t.check && t.check + ' cần xác minh',
    t.tip && t.tip + ' cải thiện',
    t.accepted && t.accepted + ' đã xác minh',
  ]
    .filter(Boolean)
    .join(' · ');

export function banner(result, compact = false) {
  const { status, reason, items, label } = result;
  const detail = items[0]?.rule === 'test' ? items[0].detail : reason;
  return `<button type="button" data-action="advice" class="verdict ${status} ${compact ? 'compact' : ''}">
    <span class="verdict-icon">${ico(verdictIcon[status], 22)}</span>
    <span class="verdict-text"><strong>${label}</strong>
      <span title="${h(detail)}">${h(detail)}</span></span>
    <span class="see-suggestions">${items.length ? 'Xem đề xuất (' + items.length + ')' : 'Xem lý do'}${ico('ChevronRight', 16)}</span></button>`;
}

function card(item, i, nodes, model) {
  const files = model.files;
  const n = nodes.get(item.node);
  const file = files.findIndex((f) => item.location?.startsWith(f.path + ':'));
  const isAiCitation = item.rule === 'ai' && Boolean(item.quote);
  const nav = isAiCitation ? resolveCitationTarget(model, item) : null;
  const canInspect = isAiCitation ? nav.ok : Boolean(item.row || n || file >= 0);
  const attribute = 'data-i="' + i + '"';
  const canReview = (item.kind === 'check' || item.rule === 'ai') && item.rule !== 'test';
  return `<article class="proposal tier-${item.tier}">
    <div class="proposal-label"><span>${tiers[item.tier]}</span>
      <code>${h(item.location)}</code></div>
    <h3>${h(item.title)}</h3>
    ${item.prior ? '<small>Bạn đã xác nhận vấn đề này ở lượt review trước.</small>' : ''}
    ${item.quote ? `<p class="ai-trust">Khớp dòng mã · ${{ unverified: 'Chưa xác minh nội dung', confirmed: 'Reviewer xác nhận lỗi', dismissed: 'Reviewer đã chấp nhận thay đổi' }[item.reasoning]}<br>${item.origin === 'manual' ? 'Tự nhập' : 'API'} · ${h(item.provider)} · ${h(item.model)}${nav?.ok ? ` · Đích: ${h(nav.path)} (${nav.side === 'old' ? 'Trước PR' : 'Sau PR'} L${nav.line})` : ''}</p>` : ''}
    ${item.quote ? '<pre class="ai-quote">' + h(item.quote) + '</pre>' : ''}
    ${isAiCitation && !nav.ok ? `<p class="citation-invalid" role="status">Không thể điều hướng tới trích dẫn (${h(nav.reason)}): ${h(nav.message)}</p>` : ''}
    <p>${h(item.detail)}</p>
    ${(item.relatedCases || []).map((c) => `<p class="ai-compare">Đối chiếu ${h(c.test)} · Quan sát ${h(c.actual ?? 'chưa có')} · Kỳ vọng ${h(c.expected ?? 'chưa có')} · ${c.state === 'unknown' ? 'Cần kiểm tra' : c.state === 'pass' ? 'Đạt' : 'Vi phạm'}</p>`).join('')}
    <div class="suggestion">${ico('ListChecks', 19)}<span>${h(item.action)}</span></div>
    ${item.note ? `<p><strong>Reviewer</strong> · ${h(item.note)}</p>` : ''}
    <div class="row wrap">
      ${canInspect ? btn('inspect-advice', item.row ? 'Xem mục' : 'Xem mã', item.row ? 'Target' : 'CodeXml', 'outline', attribute) : ''}
      ${btn('copy-advice', 'Sao chép nhận xét', 'Copy', 'outline', attribute)}
      ${canReview ? btn('rate-advice', item.tier === 'check' ? 'Đánh giá' : 'Đổi đánh giá', 'ClipboardCheck', 'link', attribute) : ''}
    </div>
  </article>`;
}

export function board(result, model, nodes, filter = 'all', page = 0, ai, importMeta = null) {
  const { counts: c, items, pending } = result;
  const groups = [
    ['all', 'Tất cả', items.length],
    ['ai', 'AI', items.filter((f) => f.rule === 'ai').length],
    ...Object.keys(tiers).map((t) => [t, tiers[t], c[t]]),
  ].filter((g) => g[2]);
  const filtered = items
    .map((item, i) => ({ item, i }))
    .filter(
      ({ item }) => filter === 'all' || filter === item.tier || (filter === 'ai' && item.rule === 'ai'),
    );
  const size = 20;
  const visible = filtered.slice(page * size, (page + 1) * size);
  const controls =
    filtered.length <= size
      ? ''
      : `<div class="row wrap">
  ${page ? btn('page-advice', 'Trang trước', '', 'outline', 'data-i="' + (page - 1) + '"') : ''}
  <small>Trang ${page + 1} / ${Math.ceil(filtered.length / size)}</small>
  ${(page + 1) * size < filtered.length ? btn('page-advice', 'Trang tiếp', '', 'outline', 'data-i="' + (page + 1) + '"') : ''}</div>`;
  const checks = model.metadata.checks || [];
  const scope = checks.length
    ? `${checks.filter((c) => c.status === 'passed').length}/${checks.length} test đạt · ${model.metadata.demo ? 'Dữ liệu chạy trên PR mẫu' : 'Kết quả từ báo cáo đính kèm'}`
    : 'Chưa có kết quả test đính kèm. DiffFox không tự chạy code của PR.';
  const historyNotice =
    !ai && importMeta?.mode === 'readOnlyHistory' && importMeta?.verificationLimits?.length
      ? `<div class="ai-block-banner" role="status"><b>Lịch sử chỉ đọc</b><ul>${importMeta.verificationLimits.map((lim) => `<li>${h(lim)}</li>`).join('')}</ul></div>`
      : '';
  return `<div class="board">
      <div class="row heading-${result.status}">${ico(verdictIcon[result.status], 22)}<strong>${result.label}</strong></div>
      <p>${h(counts(c)) || h(result.reason)}</p>
      <small>${h(scope)}</small>${historyNotice}${aiResult(ai, model.files.length)}
      ${items.length ? `<div class="filter-bar">${groups.map(([v, t, k]) => btn('filter-advice', t + ' ' + k, '', filter === v ? 'selected' : '', `data-val="${v}" aria-pressed="${filter === v}"`)).join('')}</div>` : ''}
      <div class="proposals">${visible.map(({ item, i }) => card(item, i, nodes, model)).join('')}</div>${controls}
      ${pending.length ? `<div class="remaining"><h3>Việc cần làm trước khi merge</h3><ul>${pending.map((p) => '<li>' + h(p) + '</li>').join('')}</ul></div>` : ''}
      <p class="hint">Khuyến nghị dựa trên quy tắc phân tích mã, bằng chứng kiểm thử và kết quả bạn xác nhận. Gợi ý cải thiện không chặn merge.</p>
  </div>`;
}
