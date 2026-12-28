import { providers, preferences, modelName } from '../src/models.mjs';
import {
  classifyPacketOutcomeState,
  classifyRunOutcome,
  createAiSessionState,
  describeBlockReason,
} from './ai-state.js';
import { esc as h, ico, btn, $ } from './ui.js';
import { isPrivateGitHubModel } from '../src/github-private-state.mjs';

const PREF = 'difffox:ai:settings:1';
let pref;
try {
  const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(PREF) : null;
  pref = preferences(saved ? JSON.parse(saved) : undefined);
} catch {
  pref = preferences();
}
const discovered = new Map();
const hasLoc = typeof location !== 'undefined';
const same =
  hasLoc &&
  location.protocol === 'http:' &&
  ['127.0.0.1', 'localhost'].includes(location.hostname);
let pairing = '',
  ctrl = null;
const base = same ? '' : 'http://127.0.0.1:4173';
const command =
  'npm start -- --pair ' +
  (hasLoc && location.protocol === 'file:' ? 'file' : hasLoc ? location.origin : 'file');
const attr = (v) => 'data-val="' + h(v) + '"';
function remember() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREF, JSON.stringify(pref));
    }
  } catch {}
}
const id = () => pref.provider;
const current = () => pref.models[id()];
const provider = () => providers[id()];
export function cancelAI() {
  ctrl?.abort();
  ctrl = null;
}

// Private GitHub sessions must never reach /api/ai; this lock is enforced at the request point.
let aiLocked = false;
export function setAiLocked(locked) {
  aiLocked = Boolean(locked);
  if (aiLocked) cancelAI();
}
export const isAiLocked = () => aiLocked;

export async function requestLocalApi(data, signal, opts = {}) {
  const { code = pairing, sameOrigin = same, baseUrl = base, fetcher = fetch } = opts;
  if (aiLocked) {
    const err = new Error('AI is disabled for private GitHub sessions.');
    err.code = 'ai_private_session_blocked';
    err.deliveryStatus = 'not_sent';
    err.providerState = 'not_called';
    err.providerCalled = false;
    err.localServerRejected = true;
    throw err;
  }
  if (!sameOrigin && !code) {
    const err = new Error('Ghép nối với DiffFox cục bộ hoặc chọn cách dùng thủ công.');
    err.code = 'pairing_required';
    err.deliveryStatus = 'not_sent';
    err.providerState = 'not_called';
    err.providerCalled = false;
    err.localServerRejected = true;
    throw err;
  }
  let response;
  try {
    response = await fetcher(baseUrl + '/api/ai', {
      method: 'POST',
      signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', 'X-DiffFox': sameOrigin ? 'local' : code },
      body: JSON.stringify(data),
    });
  } catch {
    if (signal?.aborted) {
      const abortErr = new Error('Đã huỷ yêu cầu.');
      abortErr.name = 'AbortError';
      abortErr.code = 'aborted_in_flight';
      abortErr.deliveryStatus = 'aborted_in_flight';
      abortErr.providerState = 'unknown';
      abortErr.providerCalled = null;
      abortErr.localServerRejected = false;
      throw abortErr;
    }
    const netErr = new Error(
      'Không kết nối được. Chạy npm start, rồi mở http://127.0.0.1:4173 trong trình duyệt.',
    );
    netErr.code = 'local_connection_error';
    netErr.deliveryStatus = 'transport_unknown';
    netErr.providerState = 'unknown';
    netErr.providerCalled = null;
    netErr.localServerRejected = false;
    throw netErr;
  }
  let result;
  try {
    result = await response.json();
  } catch {
    const parseErr = new Error('Dùng bản chạy bằng npm start hoặc ghép nối với dịch vụ cục bộ.');
    parseErr.status = response.status;
    parseErr.code = 'invalid_local_response';
    parseErr.deliveryStatus = 'transport_unknown';
    parseErr.providerState = 'unknown';
    parseErr.providerCalled = null;
    parseErr.localServerRejected = false;
    throw parseErr;
  }
  if (!response.ok) {
    const err = new Error(result?.error || 'Kết nối không thành công.');
    err.status = response.status;
    err.code = result?.code || 'http_' + response.status;
    let providerState;
    if (response.status === 403 || response.status === 413) {
      providerState = 'not_called';
    } else if (['not_called', 'called', 'unknown'].includes(result?.providerState)) {
      providerState = result.providerState;
    } else if (result?.deliveryStatus === 'not_sent' || result?.providerCalled === false) {
      providerState = 'not_called';
    } else if (
      result?.deliveryStatus === 'transport_unknown' ||
      result?.deliveryStatus === 'aborted_in_flight'
    ) {
      providerState = 'unknown';
    } else if (result?.providerCalled === true) {
      providerState = 'called';
    } else {
      providerState = 'unknown';
    }
    err.providerState = providerState;
    err.providerCalled = providerState === 'called' ? true : providerState === 'not_called' ? false : null;
    err.localServerRejected = providerState === 'not_called';
    err.deliveryStatus =
      providerState === 'not_called'
        ? 'not_sent'
        : result?.deliveryStatus || (providerState === 'unknown' ? 'transport_unknown' : 'sent_no_valid_result');
    throw err;
  }
  return result;
}

export function createLocalApiTransport(session, apiOpts = {}) {
  return async (prov, mod, packet, opts = {}) => {
    const res = await requestLocalApi(
      {
        action: 'review',
        packetVersion: 'context-v1',
        provider: prov,
        model: mod,
        limits: {
          maxPacketChars: opts?.maxPacketChars ?? session.getState().limits.maxPacketChars,
          maxPayloadBytes: opts?.maxPayloadBytes ?? session.getState().limits.maxPayloadBytes,
          maxRequests: session.getState().limits.maxRequests,
        },
        packet,
      },
      opts?.signal,
      apiOpts,
    );
    return res.text;
  };
}

async function api(data, signal, code = pairing) {
  return requestLocalApi(data, signal, { code });
}

function disclosureProviderState(d) {
  const ds = d?.deliveryStatus;
  if (ds === 'in_flight' || (d?.providerState === 'pending' && !ds)) {
    return 'pending';
  }
  if (ds === 'transport_unknown') {
    return 'unknown';
  }
  if (ds === 'completed_valid') {
    return 'called';
  }
  if (
    ds === 'not_sent' ||
    ds === 'cancelled_before_send' ||
    ds === 'imported_manual' ||
    ds === 'copied_manual'
  ) {
    return 'not_called';
  }
  if (ds === 'aborted_in_flight') {
    return d?.providerState === 'called' ? 'called' : 'unknown';
  }
  if (ds === 'sent_no_valid_result') {
    return d?.providerState === 'unknown' ? 'unknown' : 'called';
  }
  if (['pending', 'not_called', 'called', 'unknown'].includes(d?.providerState)) {
    return d.providerState;
  }
  if (d?.providerCalled === false || d?.localServerRejected === true) {
    return 'not_called';
  }
  if (d?.providerCalled === null) {
    return 'unknown';
  }
  if (d?.providerCalled === true) return 'called';
  return 'unknown';
}

export function renderSentDisclosureHtml(disclosures = [], opts = {}) {
  const list = Array.isArray(disclosures) ? disclosures : [];
  const reusedDisclosures = Array.isArray(opts?.reusedDisclosures) ? opts.reusedDisclosures : [];
  const priorDisclosures = Array.isArray(opts?.priorDisclosures) ? opts.priorDisclosures : [];
  const manual = Boolean(opts?.manual);

  const renderItems = (items, includeRunPrefix = false) =>
    items
      .map((d) => {
        const files = (d.files || []).map((f) => h(f.path)).join(', ') || 'Không có tệp';
        const ctxs =
          (d.context || []).map((c) => `${h(c.path)} (${h(c.side)} L${c.span.startLine}-L${c.span.endLine})`).join(', ') ||
          'Không có ngữ cảnh bổ sung';
        const st = disclosureProviderState(d);
        const runTag = includeRunPrefix && Number.isSafeInteger(d.runToken) ? `Lượt #${d.runToken} · ` : '';
        const statusText =
          st === 'not_called'
            ? `Máy chủ cục bộ từ chối trước provider (${h(d.errorCode || 'not_sent')} · not_sent · 0 lượt gọi provider)`
            : st === 'pending'
              ? `${h(d.provider)} / ${h(d.model)} · đang chờ phản hồi`
              : st === 'unknown'
                ? `${h(d.provider)} / ${h(d.model)} · ${h(d.deliveryStatus || 'transport_unknown')} (chưa xác định)`
                : `${h(d.provider)} / ${h(d.model)} · ${h(d.deliveryStatus)}`;
        return `<li><b>${runTag}Gói ${d.part}/${d.total}</b> · ${statusText}<br><small>Tệp: ${files} · Ngữ cảnh: ${ctxs}</small></li>`;
      })
      .join('');

  const renderBucketHtml = (items, includeRunPrefix = false) => {
    const called = items.filter((d) => disclosureProviderState(d) === 'called');
    const pending = items.filter((d) => disclosureProviderState(d) === 'pending');
    const unknown = items.filter((d) => disclosureProviderState(d) === 'unknown');
    const notCalled = items.filter((d) => disclosureProviderState(d) === 'not_called');
    return `${called.length ? `<p><b>Dữ liệu đã chuyển cho provider (${called.length} gói):</b></p><ul>${renderItems(called, includeRunPrefix)}</ul>` : '<p><b>Dữ liệu đã chuyển cho provider:</b> 0 gói.</p>'}
    ${pending.length ? `<p><b>Đang chờ phản hồi (${pending.length} gói — chưa xác nhận đã tới provider):</b></p><ul>${renderItems(pending, includeRunPrefix)}</ul>` : ''}
    ${unknown.length ? `<p><b>Chưa xác định đã tới provider hay chưa (${unknown.length} gói — mất kết nối hoặc hủy giữa chừng):</b></p><ul>${renderItems(unknown, includeRunPrefix)}</ul>` : ''}
    ${notCalled.length ? `<p><b>Chắc chắn chưa gọi provider — máy chủ cục bộ chặn trước khi gửi (${notCalled.length} gói · 0 lượt gọi provider):</b></p><ul>${renderItems(notCalled, includeRunPrefix)}</ul>` : ''}`;
  };

  if (list.length === 0 && reusedDisclosures.length === 0 && priorDisclosures.length === 0) {
    if (manual) {
      return '<div class="ai-disclosure"><p><b>Lượt hiện tại (nhập thủ công):</b> DiffFox không gọi API trong lượt này.</p></div>';
    }
    return '<div class="ai-disclosure"><small>Chưa có gói nào được gửi qua API trong phiên này.</small></div>';
  }

  const currentHtml =
    list.length > 0
      ? renderBucketHtml(list, false)
      : manual
        ? '<p><b>Lượt hiện tại (nhập thủ công):</b> DiffFox không gọi API trong lượt này.</p>'
        : '<p><b>Lượt hiện tại:</b> Không phát thêm gói API mới trong lượt này (0 lượt gọi mới).</p>';

  const reusedHtml = reusedDisclosures.length
    ? `<div class="ai-disclosure-reused"><p><b>Gói tái sử dụng từ lượt trước (${reusedDisclosures.length} gói · không gửi lại):</b></p><ul>${reusedDisclosures
        .map((d) => {
          const files = (d.files || []).map((f) => h(f.path)).join(', ') || 'Không có tệp';
          const ctxs =
            (d.context || []).map((c) => `${h(c.path)} (${h(c.side)} L${c.span.startLine}-L${c.span.endLine})`).join(', ') ||
            'Không có ngữ cảnh bổ sung';
          const fromTag = Number.isSafeInteger(d.reusedFromRunToken)
            ? `tái sử dụng từ lượt #${d.reusedFromRunToken}`
            : 'tái sử dụng từ lượt trước';
          return `<li><b>Gói ${d.part}/${d.total}</b> · ${fromTag} · ${h(d.provider)} / ${h(d.model)}<br><small>Tệp: ${files} · Ngữ cảnh: ${ctxs}</small></li>`;
        })
        .join('')}</ul></div>`
    : '';

  const priorHtml = priorDisclosures.length
    ? `<details class="ai-disclosure-history" open><summary><b>Lịch sử phát dữ liệu các lượt trước trong phiên (${priorDisclosures.length} gói)</b></summary>${renderBucketHtml(priorDisclosures, true)}</details>`
    : '';

  return `<div class="ai-disclosure">${currentHtml}${reusedHtml}${priorHtml}</div>`;
}

export function renderRevokeControlsHtml(changedRows = [], ctxRows = []) {
  const buttonLocal = (action, labelHtml, extra = '') =>
    btn('ai-local', labelHtml, 'X', 'outline tiny', extra).replace(
      'data-action="ai-local"',
      'data-ai="' + action + '"',
    );
  return (
    changedRows.map((f) => buttonLocal('revoke-file', 'Thu hồi ' + h(f.path), attr(f.path))).join('') +
    ctxRows.map((c) => buttonLocal('revoke-ctx', 'Thu hồi ' + h(c.symbol), attr(c.id))).join('')
  );
}

export function renderPlanSummaryHtml(session) {
  const s = session.getState();
  const plan = s.plan;
  const uncovered = session.getUncoveredSummary();
  const tok = plan.limits.tokenEstimate;
  const costText =
    tok.costStatus === 'estimated' && tok.costUSD !== null
      ? `$${tok.costUSD} (ước lượng)`
      : 'Chưa có bảng giá (unknown)';
  const uncoveredParts = [];
  if (uncovered.omittedFiles.length) uncoveredParts.push(`${uncovered.omittedFiles.length} tệp bị loại/chưa chọn`);
  if (uncovered.omittedSnippets.length)
    uncoveredParts.push(`${uncovered.omittedSnippets.length} đoạn ngữ cảnh chưa duyệt/bị loại`);
  if (uncovered.blockedSnippets.length)
    uncoveredParts.push(`${uncovered.blockedSnippets.length} đoạn bị chặn ngân sách`);
  if (uncovered.crossPacketDependencies.length)
    uncoveredParts.push(`${uncovered.crossPacketDependencies.length} phụ thuộc xuyên gói`);
  if (uncovered.skippedFiles.length)
    uncoveredParts.push(`${uncovered.skippedFiles.length} tệp ngoài phân tích`);

  const primaryMeta = Number.isSafeInteger(plan.limits.primaryRequests)
    ? ` (chính ${plan.limits.primaryRequests})`
    : '';
  const budgetBlockedSnippets =
    plan.planStatus === 'ready'
      ? uncovered.blockedSnippets.filter((i) => i.reason === 'budget_exceeded')
      : [];
  const blockedFiles = uncovered.blockedFiles || [];
  const b08aHint =
    plan.planStatus === 'blocked' && plan.blockReason === 'max_requests_exceeded'
      ? `<small>Thay đổi chính cần ${Number.isSafeInteger(plan.limits.primaryRequests) ? plan.limits.primaryRequests : plan.limits.requiredRequests} lượt (đầy đủ ${plan.limits.requiredRequests} lượt), vượt giới hạn ${plan.limits.maxRequests} lượt. Bỏ chọn/loại bớt tệp đang chọn${blockedFiles.length ? ` (ví dụ: ${h(blockedFiles[0].path)})` : ''} hoặc chủ động tăng số lượt tối đa.</small>`
      : '';
  const b08bPreview = budgetBlockedSnippets
    .slice(0, 10)
    .map((i) => {
      const spanTxt = i.span ? ` L${i.span.startLine}-L${i.span.endLine}` : '';
      return `<li><code>${h(i.id)}</code> (${h(i.side || 'any')}${h(spanTxt)}) · budget_exceeded</li>`;
    })
    .join('');
  const b08bOverflow =
    budgetBlockedSnippets.length > 10
      ? `<li>…và ${budgetBlockedSnippets.length - 10} đoạn ngữ cảnh phụ khác bị lược.</li>`
      : '';
  const b08bBanner =
    budgetBlockedSnippets.length > 0
      ? `<div class="ai-block-banner" role="status"><b>Phạm vi một phần (đã lược ${budgetBlockedSnippets.length} đoạn ngữ cảnh phụ · budget_exceeded)</b><p>Giữ đủ các tệp thay đổi chính${primaryMeta}. Đã đo lại: ${plan.limits.plannedRequests}/${plan.limits.maxRequests} gói · ${plan.budget.totalChars.toLocaleString('vi-VN')} ký tự · ${plan.budget.totalBytes.toLocaleString('vi-VN')} bytes · ~${tok.estimatedInputTokens.toLocaleString('vi-VN')} token ước lượng. Không tự gửi; cần xác nhận lại kế hoạch mới.</p><ul>${b08bPreview}${b08bOverflow}</ul></div>`
      : '';

  return `<div class="ai-budget-box" data-plan-id="${h(plan.planId)}" data-plan-status="${h(plan.planStatus)}">
    ${
      plan.planStatus === 'blocked'
        ? `<div class="ai-block-banner" role="alert"><b>Bị chặn trước mạng (${h(plan.blockReason)})</b><p>${h(describeBlockReason(plan.blockReason))}</p>${b08aHint}</div>`
        : b08bBanner
    }
    <div class="ai-budget-grid">
      <div><small>Số gói</small><b>${plan.limits.plannedRequests}/${plan.limits.maxRequests}</b><small>Cần ${plan.limits.requiredRequests} lượt${h(primaryMeta)}</small></div>
      <div><small>Kích thước (UTF-16 / UTF-8)</small><b>${plan.budget.totalChars.toLocaleString('vi-VN')} ký tự</b><small>${plan.budget.totalBytes.toLocaleString('vi-VN')} bytes</small></div>
      <div><small>Token đầu vào (ước lượng)</small><b>~${tok.estimatedInputTokens.toLocaleString('vi-VN')}</b><small>${h(costText)}</small></div>
      <div><small>Phần chưa bao phủ</small><b>${uncovered.omittedFiles.length + uncovered.omittedSnippets.length + uncovered.blockedSnippets.length}</b><small>${h(uncoveredParts.join(' · ') || 'Không có phần bị lược trong phạm vi')}</small></div>
    </div>
  </div>`;
}

export function aiResult(ai, total) {
  if (!ai) return '';
  const outcome = classifyRunOutcome(ai);
  const files = Array.isArray(ai.files) ? ai.files : [];
  const summaries = Array.isArray(ai.summaries) ? ai.summaries : [];
  const issues = Array.isArray(ai.issues) ? ai.issues : [];
  const isV05 = ai.runStatus !== undefined;
  const completedCount = Array.isArray(ai.completedParts) ? ai.completedParts.length : summaries.length;
  const totalParts = Array.isArray(ai.partOutcomes) ? ai.partOutcomes.length : summaries.length;
  const omittedFiles = (ai.manifest?.files || []).filter((f) => f.planStatus !== 'planned').length;
  const omittedCtx = (ai.summary?.snippets?.omitted || 0) + (ai.summary?.snippets?.blocked || 0);
  const crossDeps = (ai.manifest?.crossPacketDependencies || []).length;
  const stateCounts = { called: 0, not_called: 0, unknown: 0, reused: 0, imported_manual: 0, copied_manual: 0 };
  if (isV05 && Array.isArray(ai.partOutcomes)) {
    for (const o of ai.partOutcomes) {
      const st = classifyPacketOutcomeState(o);
      stateCounts[st] = (stateCounts[st] || 0) + 1;
    }
  }
  const stateSummary = [
    stateCounts.called && `${stateCounts.called} đã gửi provider`,
    stateCounts.not_called && `${stateCounts.not_called} chưa gửi`,
    stateCounts.unknown && `${stateCounts.unknown} chưa rõ tới provider`,
    stateCounts.reused && `${stateCounts.reused} dùng lại`,
    stateCounts.imported_manual && `${stateCounts.imported_manual} nhập thủ công`,
    stateCounts.copied_manual && `${stateCounts.copied_manual} đã chép prompt`,
  ]
    .filter(Boolean)
    .join(' · ');
  const vLimits = Array.isArray(ai.verificationLimits) ? ai.verificationLimits : [];

  return `<section class="ai-report">
    <div class="row wrap">${ico('Sparkles')}<b>${ai.manual ? 'Phản hồi tự nhập' : 'AI review'} · ${h(providers[ai.provider]?.label || ai.provider)}</b>
      <code>${h(ai.model)}</code>
      ${outcome ? `<span class="ai-badge ${outcome.tone}">${h(outcome.label)}</span>` : ''}
    </div>
    <small>${files.length} tệp · ${isV05 ? `${completedCount}/${totalParts} gói` : `${summaries.length} lượt`} · ${issues.length} nhận xét khớp dòng mã${ai.rejected ? ' · ' + ai.rejected + ' bị loại' : ''}${ai.deliveryStatus ? ' · ' + h(ai.deliveryStatus) : ''}</small>
    ${stateSummary ? `<small>Trạng thái gói: ${h(stateSummary)}</small>` : ''}
    ${outcome && isV05 ? `<p>${h(outcome.detail)}</p>` : ''}
    ${isV05 && (omittedFiles || omittedCtx || crossDeps) ? `<small>Chưa bao phủ: ${omittedFiles} tệp loại/ngoài phạm vi · ${omittedCtx} đoạn ngữ cảnh chưa gửi · ${crossDeps} phụ thuộc xuyên gói.</small>` : ''}
    ${
      ai.verificationMode === 'readOnlyHistory' || vLimits.length
        ? `<div class="ai-block-banner" role="status"><b>Lịch sử chỉ đọc (đã khóa thử lại gói cũ)</b><ul>${vLimits.map((lim) => `<li>${h(lim)}</li>`).join('')}</ul></div>`
        : ''
    }
    ${
      isV05 &&
      (Array.isArray(ai.sentDisclosure) ||
        Array.isArray(ai.reusedDisclosures) ||
        Array.isArray(ai.priorSessionDisclosures))
        ? renderSentDisclosureHtml(ai.sentDisclosure || [], {
            manual: Boolean(ai.manual),
            reusedDisclosures: ai.reusedDisclosures || [],
            priorDisclosures: ai.priorSessionDisclosures || [],
          })
        : ''
    }
    ${summaries.map((s, i) => `<details ${i === 0 ? 'open' : ''}><summary>${summaries.length > 1 ? 'Phần ' + (s.part || i + 1) + ' · ' : ''}Luồng xử lý và ảnh hưởng</summary><p>${h(s.summary)}</p><p>${h(s.impact)}</p></details>`).join('')}
    <details><summary>Tệp trong prompt (${files.length})</summary><div class="ai-path-list">${files.map((f) => '<code>' + h(f) + '</code>').join('')}</div></details>
    <small>${total > files.length ? total - files.length + ' tệp thay đổi nằm ngoài phạm vi. ' : ''}Các phần được đọc riêng. Đã kiểm tra vị trí trích dẫn. Reviewer cần xác minh lập luận của model.</small>
  </section>`;
}

export function configureAI({ report, task, existing, revokedScope = null, modal, apply, onRevoke }) {
  if (aiLocked || isPrivateGitHubModel(report)) return false;
  const session = createAiSessionState({
    report,
    task,
    provider: id(),
    model: current(),
    existing,
    revokedScope,
  });
  let manual = false,
    packetIndex = 0,
    custom = false,
    inFlightMode = false,
    lastProgress = null;
  const dialog = $('#dialog');

  function syncSettingsFromDom() {
    if ($('#ai-task')) session.setTask($('#ai-task').value);
    const typed = $('#ai-model-id');
    if (typed) {
      try {
        const nextM = modelName(id(), typed.value);
        pref.models[id()] = nextM;
        session.setModel(nextM);
        remember();
      } catch {}
    }
  }

  function saveModel() {
    if ($('#ai-model-id')) {
      pref.models[id()] = modelName(id(), $('#ai-model-id').value);
    }
    const valid = modelName(id(), current());
    session.setModel(valid);
    remember();
  }

  function page(title, html, actions) {
    modal(title, html + '<div id="ai-error" role="alert"></div>', actions);
    dialog.classList.add('ai-dialog');
    dialog.onclick = async (e) => {
      const b = e.target.closest('[data-ai]');
      if (!b) return;
      const { ai, val } = b.dataset;
      const error = $('#ai-error');
      if (error) error.textContent = '';
      try {
        await act(ai, val, b);
      } catch (err) {
        if (error?.isConnected) {
          error.textContent = err.message;
          error.scrollIntoView({ block: 'nearest' });
        }
      }
    };
  }

  function button(action, label, icon = '', cls = 'outline', extra = '') {
    return btn('ai-local', label, icon, cls, extra).replace(
      'data-action="ai-local"',
      'data-ai="' + action + '"',
    );
  }

  function optionsHtml() {
    const models = discovered.get(id());
    const names = [...new Set([...(models || provider().presets), current()])];
    return `<div class="model-pick">
      <label>Model cho ${h(provider().label)}
       <select id="ai-model">${names.map((m) => `<option value="${h(m)}" ${m === current() && !custom ? 'selected' : ''}>${h(m)}</option>`).join('')}
         <option value="" ${custom ? 'selected' : ''}>Nhập model ID khác…</option></select></label>
      ${button('list', 'Tải danh sách', 'RotateCcw', 'outline')}
    </div>
    ${custom ? '<label>Model ID<input id="ai-model-id" autocomplete="off" spellcheck="false" placeholder="Tên model trên tài khoản của bạn"></label>' : ''}
    <small>${models ? models.length + ' model từ nhà cung cấp. Kiểm tra quyền dùng model đã chọn.' : 'Tên gợi ý. Tải danh sách để xem model trên tài khoản hoặc máy của bạn.'} Đổi nhà cung cấp hoặc model sẽ hủy xác nhận cũ.</small>`;
  }

  function bindModelOptions() {
    $('#model-opts').innerHTML = optionsHtml();
    $('#ai-model').onchange = (e) => {
      if (e.target.value) {
        custom = false;
        pref.models[id()] = e.target.value;
        session.setModel(e.target.value);
        remember();
      } else {
        custom = true;
      }
      bindModelOptions();
      refreshEditSummary();
      $('#ai-model-id')?.focus();
    };
    if ($('#ai-model-id')) {
      $('#ai-model-id').onchange = () => {
        syncSettingsFromDom();
        refreshEditSummary();
      };
    }
  }

  function scopeBodyHtml() {
    const fileRows = session.getChangedFileRows();
    const ctxRows = session.getContextRows();
    const s = session.getState();
    const selectedCtxCount = ctxRows.filter((c) => c.selected).length;
    const selectedFilesCount = fileRows.filter((f) => f.selected).length;
    return `<details class="ai-scope" open>
      <summary id="scope-summary">Tệp thay đổi (${selectedFilesCount}/${fileRows.length}) · Ngữ cảnh bổ sung (${selectedCtxCount}/${ctxRows.length})</summary>
      <div class="ai-scope-group">
        <div class="row wrap"><b>Tệp thay đổi</b><div class="grow"></div>
          ${button('all', 'Chọn tất cả', '', 'link tiny')}${button('none', 'Bỏ chọn', '', 'link tiny')}</div>
        <div class="file-picks">
          ${
            fileRows
              .map(
                (f) => `<div class="ai-scope-item">
                  <label class="tick"><input type="checkbox" data-changed-path="${h(f.path)}" ${f.selected ? 'checked' : ''} ${f.excluded ? 'disabled' : ''}>
                    <span>${h(f.path)}</span>
                  </label>
                  <div class="ai-scope-meta">
                    <small>Trước ${f.oldLines} dòng · Sau ${f.currentLines} dòng · ${h(f.planStatus)}${f.packetParts.length ? ' (gói ' + f.packetParts.join(', ') + ')' : ''}</small>
                    <small>${h(f.reasonLabel)}</small>
                    <label class="tick tiny-tick"><input type="checkbox" data-exclude-path="${h(f.path)}" ${f.excluded ? 'checked' : ''}>Loại vĩnh viễn</label>
                  </div>
                </div>`,
              )
              .join('') || '<p>Không có tệp thay đổi.</p>'
          }
        </div>
      </div>
      <div class="ai-scope-group">
        <div class="row wrap"><b>Ngữ cảnh bổ sung (mặc định không tự chọn)</b><div class="grow"></div>
          ${selectedCtxCount ? button('clear-ctx', 'Bỏ hết ngữ cảnh', '', 'link tiny') : ''}</div>
        <div class="file-picks ai-context-list">
          ${
            ctxRows
              .map(
                (c) => `<div class="ai-scope-item">
                  <label class="tick"><input type="checkbox" data-ctx-id="${h(c.id)}" ${c.selected ? 'checked' : ''} ${c.selectable ? '' : 'disabled'}>
                    <span>${h(c.symbol)} · <code>${h(c.path || '')}</code></span>
                  </label>
                  <div class="ai-scope-meta">
                    <small>${h(c.sideLabel)} · ${h(c.lineRange || '—')} · ${h(c.kind || '')} · <b>${h(c.planStatus)}</b>${c.packetParts.length ? ' (gói ' + c.packetParts.join(', ') + ')' : ''}</small>
                    <small>${h(c.reasonLabel)}</small>
                  </div>
                </div>`,
              )
              .join('') || '<small>Không có ngữ cảnh bổ sung nào được phát hiện cho các tệp đã chọn.</small>'
          }
        </div>
      </div>
      <div id="plan-summary">${renderPlanSummaryHtml(session)}</div>
      ${
        s.confirmationInvalidatedReason
          ? `<p class="warning-text">Xác nhận trước đã bị hủy (${h(describeBlockReason(s.confirmationInvalidatedReason))}).</p>`
          : ''
      }
    </details>`;
  }

  function bindScopeHandlers() {
    for (const el of dialog.querySelectorAll('[data-changed-path]')) {
      el.onchange = () => {
        session.toggleChangedFile(el.dataset.changedPath, el.checked);
        if (!el.checked) onRevoke?.(session.getRevokedScope());
        refreshEditScope();
      };
    }
    for (const el of dialog.querySelectorAll('[data-exclude-path]')) {
      el.onchange = () => {
        session.toggleExcludedPath(el.dataset.excludePath, el.checked);
        if (el.checked) onRevoke?.(session.getRevokedScope());
        refreshEditScope();
      };
    }
    for (const el of dialog.querySelectorAll('[data-ctx-id]')) {
      el.onchange = () => {
        session.toggleContextSnippet(el.dataset.ctxId, el.checked);
        if (!el.checked) onRevoke?.(session.getRevokedScope());
        refreshEditScope();
      };
    }
  }

  function refreshEditSummary() {
    const summaryEl = $('#plan-summary');
    if (summaryEl) summaryEl.innerHTML = renderPlanSummaryHtml(session);
  }

  function refreshEditScope() {
    const container = $('#ai-scope-container');
    if (!container) return;
    container.innerHTML = scopeBodyHtml();
    bindScopeHandlers();
  }

  function edit() {
    inFlightMode = false;
    const label = provider().label;
    const s = session.getState();
    const access = provider().key
      ? `Đặt <code>${provider().key}</code> trong môi trường chạy DiffFox rồi khởi động lại. Không nhập API key ở đây.`
      : 'Bật Ollama trên máy chạy DiffFox và chọn model đã cài. Với mã riêng tư, hãy dùng model chạy hoàn toàn cục bộ.';
    page(
      'AI review',
      `<div class="ai-config">
      ${existing ? `<div class="previous-ai">${ico('Sparkles', 16)} Lần trước · ${h(existing.model)} ${btn('advice', 'Xem kết quả', '', 'link tiny')}</div>` : ''}
      <h3>Nhà cung cấp</h3><div class="providers">
        ${Object.entries(providers)
          .map(([k, v]) =>
            button(
              'provider',
              `<span class="mark-${k}">${ico({ openai: 'Network', anthropic: 'Sun', gemini: 'Sparkles', ollama: 'Server' }[k], 19)}</span>${h(v.label)}`,
              '',
              k === id() ? 'picked' : '',
              attr(k) + ' aria-pressed="' + (k === id()) + '"',
            ),
          )
          .join('')}
      </div><div id="model-opts"></div>
      <div class="local-ai"><div class="row wrap"><b>${ico(same || pairing ? 'PlugZap' : 'Unplug', 16)} ${same ? 'Dịch vụ cục bộ' : pairing ? 'Đã ghép nối' : 'Kết nối với máy của bạn'}</b>
        ${!same && pairing ? button('disconnect', 'Ngắt kết nối', '', 'link tiny') : ''}</div>
      ${
        !same && !pairing
          ? `<p>Trong thư mục mã nguồn DiffFox, chạy lệnh sau và nhập mã dùng cho phiên này.</p>
        <pre>${h(command)}</pre>
        <div class="pair-service"><input id="pair-code" type="password" aria-label="Mã ghép nối" placeholder="Mã ghép nối từ terminal" autocomplete="off">${button('connect', 'Ghép nối', 'PlugZap')}</div>`
          : ''
      }
      <p>${access}</p><small id="ai-status"></small></div>
      <label>Yêu cầu task<textarea rows="3" id="ai-task" placeholder="Mỗi dòng một tiêu chí cần kiểm tra">${h(s.task)}</textarea></label>
      <details class="ai-limits-panel">
        <summary>Ngân sách gói & số lượt (tối đa ${h(s.limits.maxRequests)} lượt · ${h(s.limits.maxPacketChars)} ký tự · ${h(s.limits.maxPayloadBytes)} bytes)</summary>
        <div class="ai-limits-grid">
          <label>Số lượt tối đa<input id="lim-requests" type="number" min="1" step="1" value="${h(s.limits.maxRequests)}"></label>
          <label>Ký tự UTF-16/gói<input id="lim-chars" type="number" min="1" step="1" value="${h(s.limits.maxPacketChars)}"></label>
          <label>Bytes UTF-8/gói<input id="lim-bytes" type="number" min="1" step="1" value="${h(s.limits.maxPayloadBytes)}"></label>
        </div>
      </details>
      <div id="ai-scope-container">${scopeBodyHtml()}</div>
      <small>${label === 'Ollama' ? 'Gọi Ollama qua máy cục bộ.' : 'Khi bấm chạy, chỉ nội dung đã chọn và đã duyệt mới được gửi tới ' + label + ' và có thể phát sinh phí API.'}</small>
      </div>`,
      button('manual', 'Dùng thủ công', 'Copy', 'link') +
        button('save', 'Lưu lựa chọn', '', 'outline') +
        button('preview', 'Xem trước', 'Eye', 'primary'),
    );
    bindModelOptions();
    bindScopeHandlers();
    $('#ai-task').oninput = () => {
      session.setTask($('#ai-task').value);
      refreshEditScope();
    };
    const updateLimitsFromDom = () => {
      session.setLimits({
        maxRequests: Number($('#lim-requests').value),
        maxPacketChars: Number($('#lim-chars').value),
        maxPayloadBytes: Number($('#lim-bytes').value),
      });
      refreshEditScope();
    };
    $('#lim-requests').oninput = updateLimitsFromDom;
    $('#lim-chars').oninput = updateLimitsFromDom;
    $('#lim-bytes').oninput = updateLimitsFromDom;
  }

  async function connect(action, b) {
    const who = id();
    let code = pairing;
    if (action === 'connect') {
      const value = $('#pair-code').value.trim();
      if (!/^[a-f0-9]{36}$/.test(value)) throw new Error('Nhập mã 36 ký tự được in bởi lệnh ghép nối.');
      code = value;
    }
    cancelAI();
    const job = (ctrl = new AbortController());
    b.disabled = true;
    $('#ai-status').className = '';
    $('#ai-status').textContent = 'Đang kết nối…';
    try {
      const res = await api(
        { action: action === 'list' ? 'models' : 'status', provider: who },
        job.signal,
        code,
      );
      if (job.signal.aborted || !b.isConnected) return;
      if (action === 'connect') pairing = code;
      if (action === 'list') {
        if (!Array.isArray(res.models) || !res.models.length)
          throw new Error('Không thấy model. Hãy kiểm tra quyền API hoặc cài model Ollama.');
        discovered.set(
          who,
          res.models.map((name) => modelName(who, name)),
        );
        custom = false;
        bindModelOptions();
        $('#ai-status').textContent = 'Đã tải ' + res.models.length + ' model. Chọn model muốn sử dụng.';
      } else {
        syncSettingsFromDom();
        edit();
        $('#ai-status').textContent = res.ready
          ? 'Đã kết nối dịch vụ DiffFox.'
          : 'Đã ghép nối. Cần cấu hình ' + provider().key + '.';
      }
    } catch (e) {
      if (job.signal.aborted) return;
      if (b.isConnected) {
        $('#ai-status').textContent = e.message;
        $('#ai-status').className = 'error';
      }
    } finally {
      b.disabled = false;
    }
  }

  function preview() {
    const s = session.getState();
    const plan = s.plan;
    const pkts = session.getSanitizedPackets();
    if (plan.planStatus !== 'ready' || plan.blockedBeforeNetwork || pkts.length === 0) {
      edit();
      const error = $('#ai-error');
      if (error) error.textContent = describeBlockReason(plan.blockReason || 'blocked');
      return;
    }
    if (packetIndex >= pkts.length) packetIndex = 0;
    const prompt = session.getPromptForPart(packetIndex);
    const confirmed = session.isConfirmed();

    page(
      manual ? 'Review thủ công' : 'Xem trước dữ liệu gửi AI',
      `<div class="ai-config">
      <h3>${provider().label} · ${h(s.model)}</h3>
      <small>Kế hoạch: <code>${h(plan.planId)}</code> · Khóa gửi: <code>${h(s.executionKey)}</code></small>
      ${renderPlanSummaryHtml(session)}
      ${
        s.invalidatedManualPlanId
          ? `<p class="warning-text">Prompt thủ công và bản dán thuộc kế hoạch cũ (<code>${h(s.invalidatedManualPlanId)}</code>) đã bị hủy; hãy sao chép lại prompt mới.</p>`
          : ''
      }
      ${
        s.confirmationInvalidatedReason
          ? `<p class="warning-text">${h(describeBlockReason(s.confirmationInvalidatedReason))}</p>`
          : ''
      }
      ${
        manual
          ? '<p>Sao chép chính xác prompt từ kế hoạch hiện tại sang công cụ AI của bạn và dán JSON phản hồi theo đúng <code>planId</code> và số phần. Không gọi mạng.</p>'
          : `<p>${id() === 'ollama' ? 'Đích đến là dịch vụ Ollama trên máy chạy DiffFox.' : 'Khi bấm chạy, chỉ nội dung gói đã lọc bên dưới được gửi tới ' + provider().label + '.'} Mỗi lượt cố định đúng nhà cung cấp và model đang chọn.</p>`
      }
      ${!manual && !same && !pairing ? '<p class="warning-text">Quay lại để ghép nối dịch vụ cục bộ nếu muốn gọi API. Bạn cũng có thể dùng thủ công với prompt bên dưới.</p>' : ''}
      ${existing ? '<p class="warning-text">Kết quả mới sẽ thay thế lượt AI trước sau khi hoàn tất. Các vấn đề bạn đã xác nhận vẫn được giữ.</p>' : ''}
      <div class="row wrap"><b>Phần ${packetIndex + 1} / ${pkts.length}</b>
      ${pkts.length > 1 ? `<select id="part" aria-label="Chọn phần">${pkts.map((_, i) => `<option value="${i}" ${i === packetIndex ? 'selected' : ''}>Phần ${i + 1}</option>`).join('')}</select>` : ''}
      ${button('copy', 'Sao chép prompt', 'Copy', 'link tiny')}</div>
      <textarea id="full-prompt" rows="${manual ? 5 : 10}" readonly aria-label="Nội dung gửi AI">${h(prompt)}</textarea>
      ${
        manual
          ? `<label>Phản hồi JSON cho Phần ${packetIndex + 1}/${pkts.length}<textarea id="ai-output" rows="6" placeholder="Dán JSON do model trả về"></textarea></label>`
          : `<div class="ai-confirm-box"><label class="tick"><input type="checkbox" id="confirm-execution" ${confirmed ? 'checked' : ''}>Tôi đã kiểm tra phạm vi, ngân sách, phần chưa bao phủ và xác nhận gửi tới <b>${h(provider().label)} · ${h(s.model)}</b> theo kế hoạch <code>${h(plan.planId)}</code>.</label></div>`
      }
      <small>Kiểm tra kỹ dữ liệu nhạy cảm trong task, tên hàm và mã nguồn trước khi chia sẻ.</small></div>`,
      button('edit', 'Quay lại') +
        (manual
          ? button(
              'import',
              packetIndex === pkts.length - 1 ? 'Nhập kết quả' : 'Nhận phần này',
              'Check',
              'primary',
            )
          : !same && !pairing
            ? button('to-manual', 'Dùng thủ công', 'Copy', 'primary')
            : button(
                'run',
                'Chạy AI review · ' + pkts.length + ' lượt',
                'Sparkles',
                'primary',
                confirmed ? '' : 'disabled',
              )),
    );
    if ($('#part')) {
      $('#part').onchange = (e) => {
        packetIndex = Number(e.target.value);
        preview();
      };
    }
    if ($('#confirm-execution')) {
      $('#confirm-execution').onchange = (e) => {
        if (e.target.checked) session.confirmCurrentPlan();
        else session.clearConfirmation();
        const runBtn = dialog.querySelector('[data-ai="run"]');
        if (runBtn) runBtn.disabled = !session.isConfirmed();
      };
    }
  }

  function renderRunning() {
    const s = session.getState();
    const runInfo = s.inFlightRun;
    const total = runInfo ? s.plan.packets.length : 0;
    const done = lastProgress?.phase === 'settled' ? lastProgress.part : 0;
    const currentPart = lastProgress?.part || 1;
    const changedRows = session.getChangedFileRows().filter((f) => f.selected);
    const ctxRows = session.getContextRows().filter((c) => c.selected);
    const disclosures = runInfo ? session.getSentDisclosure(runInfo.runToken) : session.getSentDisclosure();
    const priorDisclosures = runInfo
      ? session.getSentDisclosure().filter((d) => d.runToken !== runInfo.runToken)
      : [];

    page(
      'Đang review',
      `<div class="ai-config">
      <h3>${h(providers[runInfo?.provider || id()].label)} · ${h(runInfo?.model || s.model)}</h3>
      <p id="ai-progress">Đang xử lý gói ${currentPart} / ${Math.max(total, 1)}</p>
      <progress id="ai-bar" value="${done}" max="${Math.max(total, 1)}"></progress>
      <div class="ai-scope-group">
        <b>Thu hồi giữa lượt chạy (chặn ngay các gói tiếp theo)</b>
        <div id="ai-revoke-controls" class="row wrap">
          ${renderRevokeControlsHtml(changedRows, ctxRows)}
        </div>
      </div>
      ${renderSentDisclosureHtml(disclosures, { priorDisclosures })}
      <small>Thu hồi hoặc dừng sẽ chặn các gói tiếp theo. Các gói đã gửi đi được liệt kê rõ ở trên.</small>
      </div>`,
      button('stop', 'Dừng', 'X', 'danger'),
    );
  }

  function renderOutcome(result) {
    inFlightMode = false;
    const outcome = classifyRunOutcome(result);
    const disclosures = result.sentDisclosure || session.getSentDisclosure();
    const retryLocked = result.retryReusable === false || result.verificationMode === 'readOnlyHistory';
    const canRetry =
      !retryLocked &&
      (result.runStatus === 'partial' || (result.runStatus === 'cancelled' && !result.revokedMidRun));
    const canViewPartial = result.runStatus === 'partial' && Array.isArray(result.completedParts) && result.completedParts.length > 0;
    const failedMessages = (result.partOutcomes || [])
      .filter((p) => p.error)
      .map((p) => `Gói ${p.part}: ${p.error}`)
      .slice(0, 4);

    page(
      outcome ? outcome.label : 'Kết quả review',
      `<div class="ai-config">
      <div class="row wrap"><h3>${h(providers[result.provider]?.label || result.provider)} · ${h(result.model)}</h3>
        ${outcome ? `<span class="ai-badge ${outcome.tone}">${h(outcome.label)}</span>` : ''}
      </div>
      <p>${h(outcome?.detail || '')}</p>
      ${result.blockReason ? `<div class="ai-block-banner">${h(describeBlockReason(result.blockReason))}</div>` : ''}
      ${result.revokedMidRun ? '<p class="warning-text">Đã thu hồi hoặc thay đổi phạm vi giữa chừng: các phản hồi cũ không được áp dụng cho phạm vi mới; các lỗi đã xác nhận trước đó vẫn được giữ nguyên.</p>' : ''}
      ${failedMessages.length ? `<div class="ai-errors-list">${failedMessages.map((m) => `<p class="error">${h(m)}</p>`).join('')}</div>` : ''}
      ${renderSentDisclosureHtml(disclosures, {
        manual: Boolean(result.manual),
        reusedDisclosures: result.reusedDisclosures || [],
        priorDisclosures: result.priorSessionDisclosures || [],
      })}
      </div>`,
      button('edit', result.revokedMidRun ? 'Xem lại kế hoạch mới & xác nhận' : 'Cấu hình lại') +
        (canViewPartial ? button('apply-partial', 'Xem kết quả dở dang', 'Eye', 'outline') : '') +
        (canRetry ? button('retry-confirm', 'Xác nhận & thử lại phần còn thiếu', 'RotateCcw', 'primary') : ''),
    );
  }

  async function runExecution(retryFrom = null) {
    if (!session.isConfirmed()) {
      const error = $('#ai-error');
      if (error) error.textContent = describeBlockReason('plan_confirmation_required');
      return;
    }
    const job = (ctrl = new AbortController());
    inFlightMode = true;
    lastProgress = null;
    renderRunning();

    const transport = createLocalApiTransport(session);

    const runFn = retryFrom
      ? (opts) => session.retryApiReview(retryFrom, opts)
      : (opts) => session.runApiReview(opts);

    const result = await runFn({
      transport,
      signal: job.signal,
      onProgress: (ev) => {
        lastProgress = ev;
        if (inFlightMode && dialog.open) renderRunning();
      },
    });
    inFlightMode = false;

    if (result.staleRunIgnored) {
      return;
    }
    if (result.runStatus === 'completed' && !result.revokedMidRun && !result.liveStateUnavailable) {
      onRevoke?.(session.getRevokedScope());
      apply(result);
      return;
    }
    if (dialog.open) {
      renderOutcome(result);
    }
  }

  async function act(action, val, b) {
    if (action === 'provider') {
      cancelAI();
      syncSettingsFromDom();
      pref.provider = val;
      remember();
      custom = false;
      session.setProvider(val, current());
      edit();
    } else if (action === 'list' || action === 'connect') {
      syncSettingsFromDom();
      await connect(action, b);
    } else if (action === 'disconnect') {
      pairing = '';
      discovered.clear();
      syncSettingsFromDom();
      edit();
    } else if (action === 'save') {
      saveModel();
      dialog.close();
    } else if (action === 'all' || action === 'none') {
      syncSettingsFromDom();
      session.setAllChangedFiles(action === 'all');
      if (action === 'none') onRevoke?.(session.getRevokedScope());
      refreshEditScope();
    } else if (action === 'clear-ctx') {
      session.clearApprovedContexts();
      onRevoke?.(session.getRevokedScope());
      refreshEditScope();
    } else if (action === 'preview' || action === 'manual') {
      syncSettingsFromDom();
      saveModel();
      cancelAI();
      manual = action === 'manual';
      packetIndex = 0;
      preview();
    } else if (action === 'edit') {
      cancelAI();
      edit();
    } else if (action === 'stop') {
      cancelAI();
    } else if (action === 'revoke-file') {
      session.toggleChangedFile(val, false);
      onRevoke?.(session.getRevokedScope());
      if (inFlightMode) renderRunning();
    } else if (action === 'revoke-ctx') {
      session.toggleContextSnippet(val, false);
      onRevoke?.(session.getRevokedScope());
      if (inFlightMode) renderRunning();
    } else if (action === 'copy') {
      try {
        await navigator.clipboard.writeText($('#full-prompt').value);
        session.markManualCopied(packetIndex);
        b.textContent = 'Đã sao chép';
      } catch {
        $('#full-prompt').select();
        session.markManualCopied(packetIndex);
        b.textContent = 'Nhấn Ctrl/Cmd + C';
      }
    } else if (action === 'to-manual') {
      packetIndex = 0;
      manual = true;
      preview();
    } else if (action === 'run') {
      await runExecution(null);
    } else if (action === 'retry-confirm') {
      const prev = session.getState().lastResult;
      if (session.getState().plan.planStatus === 'ready') {
        session.confirmCurrentPlan();
        await runExecution(prev);
      } else {
        edit();
      }
    } else if (action === 'apply-partial') {
      const prev = session.getState().lastResult;
      if (prev && prev.runStatus === 'partial') {
        onRevoke?.(session.getRevokedScope());
        apply(prev);
      }
    } else if (action === 'import') {
      session.importManualPart(packetIndex, $('#ai-output').value);
      const totalPkts = session.getSanitizedPackets().length;
      if (packetIndex === totalPkts - 1) {
        const combined = session.finalizeManualReview();
        onRevoke?.(session.getRevokedScope());
        apply(combined);
      } else {
        packetIndex++;
        preview();
      }
    }
  }

  dialog.addEventListener(
    'close',
    () => {
      dialog.onclick = null;
      cancelAI();
    },
    { once: true },
  );
  edit();
}
