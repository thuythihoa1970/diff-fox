import { collectContext, extractSideSource } from '../src/context.mjs';
import { DEFAULT_LIMITS, computeTaskVersion, planReview } from '../src/plan.mjs';
import {
  formatPromptForPacket,
  makeExecutionKey,
  packetHash,
  retryPlannedReview,
  runPlannedReview,
  sanitizeOutgoingPacket,
} from '../src/run-core.mjs';
import { classifyPacketOutcomeState, combinePlannedReview, verifyPacketReview } from '../src/ai.mjs';
import { modelName, providerName } from '../src/models.mjs';
import { normalizeRevokedScope } from '../src/session.mjs';
import { ignored, utf8ByteLength } from '../src/shared.mjs';

export { classifyPacketOutcomeState };

const MISSING_DETAIL_LABELS = Object.freeze({
  not_in_report_nodes: 'Không có nút nguồn trong báo cáo phân tích',
  deleted_in_side: 'Hàm không tồn tại ở phía này',
  inseparable_same_line: 'Nhiều khai báo cùng dòng, không thể tách đoạn riêng',
  skipped_by_analyzer: 'Bị bộ phân tích bỏ qua hoặc không đọc được mã',
  invalid_side: 'Phía nguồn không hợp lệ',
  span_out_of_bounds: 'Khoảng dòng vượt ngoài phạm vi khai báo',
});

const APPROVAL_DETAIL_LABELS = Object.freeze({
  no_matching_approval: 'Chưa được reviewer chọn duyệt',
  content_hash_mismatch: 'Nội dung mã đã thay đổi, cần duyệt lại',
  source_version_mismatch: 'Phiên bản commit đã đổi, cần duyệt lại',
  span_mismatch: 'Khoảng dòng đã đổi, cần duyệt lại',
  side_mismatch: 'Phía được duyệt không khớp',
  approval_task_version_missing: 'Thiếu phiên bản task trong phê duyệt',
  approval_task_version_mismatch: 'Task đã đổi, phê duyệt cũ hết hiệu lực',
  selection_task_version_mismatch: 'Task đã đổi, cần duyệt lại ngữ cảnh',
});

const BLOCK_REASON_LABELS = Object.freeze({
  empty_selection: 'Chưa chọn tệp thay đổi nào có nội dung hợp lệ để gửi.',
  max_requests_exceeded:
    'Riêng các tệp thay đổi chính đã vượt quá giới hạn số lượt (maxRequests). DiffFox không tự bỏ thay đổi chính hay tự tăng giới hạn; hãy bỏ chọn/loại bớt tệp hoặc chủ động tăng số lượt tối đa.',
  packet_budget_exceeded: 'Nội dung vượt giới hạn ký tự hoặc byte cho mỗi gói.',
  invalid_limits: 'Giới hạn ngân sách không hợp lệ (cần số nguyên dương).',
  invalid_task: 'Chưa có yêu cầu task hợp lệ.',
  task_too_long: 'Nội dung yêu cầu task vượt quá giới hạn 6.000 ký tự.',
  ambiguous_path: 'Có đường dẫn bị trùng sau chuẩn hóa trong báo cáo.',
  plan_confirmation_required: 'Cần xác nhận đúng kế hoạch và đích nhận trước khi gửi.',
  plan_changed_reconfirmation_required: 'Phạm vi, task hoặc giới hạn đã thay đổi; cần xác nhận lại.',
  provider_or_model_changed: 'Nhà cung cấp hoặc model đã đổi; cần xác nhận lại đích nhận mới.',
});

export function describeReason(reason, detail = null) {
  if (reason === 'excluded_path') return 'Thuộc đường dẫn bị loại vĩnh viễn';
  if (reason === 'outside_selection') return 'Nằm ngoài các tệp thay đổi đang chọn';
  if (reason === 'budget_exceeded') return 'Bị chặn do vượt ngân sách gói/lượt';
  if (reason === 'missing_source') {
    return MISSING_DETAIL_LABELS[detail] || 'Thiếu nguồn mã hợp lệ';
  }
  if (reason === 'not_approved') {
    return APPROVAL_DETAIL_LABELS[detail] || 'Chưa được reviewer chọn duyệt';
  }
  return reason || 'Không xác định';
}

export function describeBlockReason(blockReason) {
  if (!blockReason) return '';
  return BLOCK_REASON_LABELS[blockReason] || `Kế hoạch bị chặn (${blockReason}).`;
}

export function classifyRunOutcome(ai) {
  if (!ai || typeof ai !== 'object') return null;
  if (ai.runStatus === undefined) {
    return {
      key: 'legacy',
      label: ai.manual ? 'Phản hồi tự nhập (v0.4)' : 'AI review (v0.4)',
      tone: 'muted',
      detail: 'Kết quả theo định dạng cũ (chưa có manifest ngữ cảnh v0.5).',
    };
  }
  if (ai.runStatus === 'blocked') {
    return {
      key: 'blocked',
      label: 'Bị chặn trước mạng',
      tone: 'error',
      detail: describeBlockReason(ai.blockReason),
    };
  }
  if (ai.runStatus === 'cancelled') {
    return {
      key: 'cancelled',
      label: 'Đã hủy',
      tone: 'warn',
      detail: ai.liveStateUnavailable
        ? 'Đã dừng vì không xác minh được phạm vi hiện hành.'
        : ai.revokedMidRun
          ? 'Đã dừng giữa chừng do thu hồi hoặc thay đổi phạm vi.'
          : 'Đã hủy trước hoặc trong khi gửi.',
    };
  }
  if (ai.runStatus === 'failed') {
    return {
      key: 'failed',
      label: 'Lỗi',
      tone: 'error',
      detail: 'Các gói đã gửi không trả về kết quả hợp lệ.',
    };
  }
  if (ai.runStatus === 'partial') {
    return {
      key: 'partial',
      label: 'Dở dang',
      tone: 'warn',
      detail: 'Chỉ hoàn tất một phần số gói; kết quả chưa bao phủ toàn bộ kế hoạch.',
    };
  }
  if (ai.runStatus === 'completed') {
    if (ai.complete === true && !ai.hasPartialScope) {
      return {
        key: 'completed_full',
        label: 'Hoàn tất đầy đủ',
        tone: 'ok',
        detail: 'Đã nhận đủ kết quả hợp lệ cho toàn bộ gói và phạm vi đã chọn.',
      };
    }
    return {
      key: 'completed_partial_scope',
      label: 'Hoàn tất (phạm vi một phần)',
      tone: 'warn',
      detail: 'Các gói đã gửi đều hoàn tất, nhưng còn tệp/ngữ cảnh chưa gửi hoặc phụ thuộc xuyên gói.',
    };
  }
  return {
    key: 'failed',
    label: 'Lỗi',
    tone: 'error',
    detail: 'Trạng thái lượt chạy không xác định.',
  };
}

function splitLines1Based(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function resolveCitationTarget(report, citation) {
  if (!report || typeof report !== 'object' || !citation || typeof citation !== 'object') {
    return {
      ok: false,
      reason: 'invalid_citation',
      message: 'Thiếu dữ liệu trích dẫn để điều hướng.',
    };
  }
  const path = typeof citation.file === 'string' && citation.file ? citation.file : citation.path;
  const side = citation.side;
  const line = citation.line;
  const rawQuote = citation.quote;
  const quote = typeof rawQuote === 'string' ? rawQuote.trim() : '';
  const nodeId = typeof citation.nodeId === 'string' && citation.nodeId ? citation.nodeId : citation.node || null;

  if (
    typeof path !== 'string' ||
    !path ||
    (side !== 'old' && side !== 'current') ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !quote ||
    /[\r\n]/.test(rawQuote)
  ) {
    return {
      ok: false,
      reason: 'invalid_citation',
      message: 'Trích dẫn thiếu tệp, phía (old/current), số dòng hoặc đoạn mã hợp lệ.',
    };
  }

  const files = Array.isArray(report.files) ? report.files : [];
  const nodes = Array.isArray(report.nodes) ? report.nodes : [];
  const fileIndex = files.findIndex((f) => f && f.path === path);

  if (nodeId) {
    const node = nodes.find((n) => n && n.id === nodeId);
    if (!node) {
      return {
        ok: false,
        reason: 'missing_source',
        message: `Không tìm thấy khai báo ${nodeId} trong báo cáo.`,
      };
    }
    if (node.path !== path) {
      return {
        ok: false,
        reason: 'path_mismatch',
        message: `Khai báo ${nodeId} thuộc ${node.path}, không khớp ${path}.`,
      };
    }
    const ext = extractSideSource(node, side);
    if (!ext.ok) {
      return {
        ok: false,
        reason: 'missing_source',
        missingDetail: ext.missingDetail,
        message: `Không có mã nguồn phía ${side === 'old' ? 'Trước PR' : 'Sau PR'} cho ${node.name}: ${describeReason('missing_source', ext.missingDetail)}.`,
      };
    }
    const row = ext.lines.find(([ln]) => ln === line);
    if (!row) {
      return {
        ok: false,
        reason: 'line_out_of_bounds',
        message: `Dòng ${line} nằm ngoài phạm vi L${ext.line}-L${ext.endLine} của ${node.name}.`,
      };
    }
    if (!row[1].includes(quote)) {
      return {
        ok: false,
        reason: 'quote_mismatch',
        message: `Trích dẫn tại ${path}:${line} (${side}) không khớp mã nguồn của ${node.name}.`,
      };
    }
    return {
      ok: true,
      targetType: 'node',
      nodeId: node.id,
      fileIndex,
      path,
      side,
      line,
      lineText: row[1],
      quote,
      snippetId: citation.snippetId ?? null,
    };
  }

  // No explicit nodeId: search non-module nodes at (path, side, line) whose exact line matches quote.
  const nodeMatches = [];
  for (const node of nodes) {
    if (!node || node.path !== path || node.kind === 'module') continue;
    const ext = extractSideSource(node, side);
    if (!ext.ok) continue;
    const row = ext.lines.find(([ln]) => ln === line);
    if (row && row[1].includes(quote)) {
      nodeMatches.push({ node, lineText: row[1] });
    }
  }
  if (nodeMatches.length === 1) {
    return {
      ok: true,
      targetType: 'node',
      nodeId: nodeMatches[0].node.id,
      fileIndex,
      path,
      side,
      line,
      lineText: nodeMatches[0].lineText,
      quote,
      snippetId: citation.snippetId ?? null,
    };
  }
  if (nodeMatches.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous_target',
      message: `Có ${nodeMatches.length} khai báo cùng khớp ${path}:${line} (${side}); cần định danh nút để không nhảy nhầm.`,
    };
  }

  if (fileIndex >= 0) {
    const file = files[fileIndex];
    const sideText = file?.[side];
    const lines = splitLines1Based(sideText);
    if (lines.length === 0) {
      return {
        ok: false,
        reason: 'missing_side_source',
        message: `Tệp ${path} không có nội dung phía ${side === 'old' ? 'Trước PR' : 'Sau PR'}.`,
      };
    }
    if (line > lines.length) {
      return {
        ok: false,
        reason: 'line_out_of_bounds',
        message: `Dòng ${line} vượt quá số dòng (${lines.length}) của ${path} phía ${side === 'old' ? 'Trước PR' : 'Sau PR'}.`,
      };
    }
    const lineText = lines[line - 1];
    if (!lineText.includes(quote)) {
      return {
        ok: false,
        reason: 'quote_mismatch',
        message: `Nội dung dòng ${line} của ${path} (${side}) không chứa đoạn trích dẫn.`,
      };
    }
    return {
      ok: true,
      targetType: 'file',
      nodeId: null,
      fileIndex,
      path,
      side,
      line,
      lineText,
      quote,
      snippetId: citation.snippetId ?? null,
    };
  }

  // Path absent from report.files; diagnose against nodes on this path if any exist.
  const samePathNodes = nodes.filter((n) => n && n.path === path);
  if (samePathNodes.length > 0) {
    let sawLine = false;
    let sawSide = false;
    for (const node of samePathNodes) {
      const ext = extractSideSource(node, side);
      if (!ext.ok) continue;
      sawSide = true;
      if (ext.lines.some(([ln]) => ln === line)) {
        sawLine = true;
      }
    }
    return {
      ok: false,
      reason: !sawSide ? 'missing_side_source' : sawLine ? 'quote_mismatch' : 'line_out_of_bounds',
      message: !sawSide
        ? `Không có mã nguồn phía ${side === 'old' ? 'Trước PR' : 'Sau PR'} cho ${path}.`
        : sawLine
          ? `Trích dẫn tại ${path}:${line} (${side}) không khớp mã nguồn.`
          : `Dòng ${line} không thuộc đoạn nguồn có sẵn của ${path}.`,
    };
  }

  return {
    ok: false,
    reason: 'missing_source',
    message: `Không tìm thấy nguồn mã cho ${path} trong báo cáo.`,
  };
}

function normalizeLimits(rawLimits) {
  const raw = rawLimits && typeof rawLimits === 'object' ? rawLimits : {};
  return {
    maxPacketChars:
      raw.maxPacketChars === undefined ? DEFAULT_LIMITS.maxPacketChars : raw.maxPacketChars,
    maxPayloadBytes:
      raw.maxPayloadBytes === undefined ? DEFAULT_LIMITS.maxPayloadBytes : raw.maxPayloadBytes,
    maxRequests: raw.maxRequests === undefined ? DEFAULT_LIMITS.maxRequests : raw.maxRequests,
  };
}

function buildApprovalEntry(cand, taskVersion) {
  return {
    id: cand.snippetId,
    nodeId: cand.nodeId,
    path: cand.path,
    side: cand.side,
    span: { ...cand.span },
    sourceVersion: cand.sourceVersion,
    contentHash: cand.contentHash,
    taskVersion,
  };
}

export function createAiSessionState({
  report,
  task = '',
  provider = 'ollama',
  model = null,
  limits = {},
  existing = null,
  revokedScope = null,
} = {}) {
  const reportFiles = Array.isArray(report?.files) ? report.files : [];
  const initProvider = providerName(provider);
  const initModel = modelName(initProvider, model);
  const seedRevoked = normalizeRevokedScope({
    excludedPaths: [
      ...(revokedScope?.excludedPaths || []),
      ...(Array.isArray(existing?.selection?.excludedPaths) ? existing.selection.excludedPaths : []),
    ],
    revokedPaths: revokedScope?.revokedPaths || [],
    revokedSnippetIds: revokedScope?.revokedSnippetIds || [],
    revokedSpans: revokedScope?.revokedSpans || [],
  });

  const rawPriorDisclosures = Array.isArray(existing?.allSentDisclosures)
    ? existing.allSentDisclosures
    : Array.isArray(existing?.sentDisclosure)
      ? existing.sentDisclosure
      : [];
  const seededDisclosures = rawPriorDisclosures
    .filter((d) => d && typeof d === 'object')
    .map((d) => ({
      ...d,
      files: Array.isArray(d.files) ? d.files.map((f) => ({ ...f })) : [],
      context: Array.isArray(d.context)
        ? d.context.map((c) => ({
            ...c,
            span: c.span ? { ...c.span } : { startLine: 1, endLine: 1 },
          }))
        : [],
    }));
  const initialRunSeq = seededDisclosures.reduce(
    (maxTok, d) => (Number.isSafeInteger(d.runToken) && d.runToken > maxTok ? d.runToken : maxTok),
    0,
  );

  const state = {
    report,
    task: typeof task === 'string' ? task : '',
    provider: initProvider,
    model: initModel,
    limits: normalizeLimits(limits),
    changedPaths: reportFiles.map((f) => f.path).filter((p) => typeof p === 'string' && !ignored(p)),
    excludedPaths: [...seedRevoked.excludedPaths],
    approvedContexts: [],
    confirmedPlanId: null,
    confirmedExecutionKey: null,
    confirmationInvalidatedReason: null,
    manualParts: new Map(),
    copiedParts: new Set(),
    invalidatedManualPlanId: null,
    revokedPaths: new Set(seedRevoked.revokedPaths),
    revokedSnippetIds: new Set(seedRevoked.revokedSnippetIds),
    revokedSpans: seedRevoked.revokedSpans.map((sp) => ({ ...sp })),
    runSeq: initialRunSeq,
    latestAppliedRunToken: initialRunSeq,
    inFlightRun: null,
    sentDisclosures: seededDisclosures,
    lastResult: existing || null,
    plan: null,
    collected: null,
    executionKey: null,
    sanitizedPackets: [],
  };

  function getSelection() {
    return {
      changedPaths: [...state.changedPaths],
      excludedPaths: [...state.excludedPaths],
      approvedContexts: state.approvedContexts.map((a) => ({ ...a, span: { ...a.span } })),
      taskVersion: computeTaskVersion(state.task),
    };
  }

  function recompute(trackDiffFromPrev = true) {
    const prevPlanId = state.plan?.planId ?? null;
    const prevExecKey = state.executionKey ?? null;
    const prevChangedSet = new Set(state.plan?.selection?.changedPaths || []);
    const prevApprovedIds = new Set(state.approvedContexts.map((a) => a.id));

    const selection = getSelection();
    const collected = collectContext(state.report, {
      changedPaths: selection.changedPaths,
      excludedPaths: selection.excludedPaths,
      task: state.task,
    });
    const plan = planReview(state.report, state.task, selection, state.limits);
    const executionKey = makeExecutionKey(plan.planId, state.provider, state.model);

    let sanitizedPackets = [];
    if (plan.planStatus === 'ready' && !plan.blockedBeforeNetwork) {
      sanitizedPackets = plan.packets.map((pkt) => sanitizeOutgoingPacket(pkt, plan.limits));
    }

    if (trackDiffFromPrev && prevPlanId !== null) {
      const planChanged = plan.planId !== prevPlanId;
      const execChanged = executionKey !== prevExecKey;
      if (planChanged || execChanged) {
        if (state.confirmedPlanId !== null || state.confirmedExecutionKey !== null) {
          state.confirmationInvalidatedReason = planChanged
            ? 'plan_changed_reconfirmation_required'
            : 'provider_or_model_changed';
        }
        state.confirmedPlanId = null;
        state.confirmedExecutionKey = null;

        if (state.manualParts.size > 0 || state.copiedParts.size > 0) {
          state.invalidatedManualPlanId = prevPlanId;
          state.manualParts.clear();
          state.copiedParts.clear();
        }

        const nextChangedSet = new Set(plan.selection.changedPaths);
        for (const p of prevChangedSet) {
          if (!nextChangedSet.has(p)) state.revokedPaths.add(p);
        }
        for (const ex of state.excludedPaths) state.revokedPaths.add(ex);
        for (const item of state.plan?.manifest?.items || []) {
          if (item.planStatus === 'planned' && !prevApprovedIds.has(item.id)) {
            state.revokedSnippetIds.add(item.id);
          }
        }
      }
    }

    state.collected = collected;
    state.plan = plan;
    state.executionKey = executionKey;
    state.sanitizedPackets = sanitizedPackets;
    return state.plan;
  }

  recompute(false);

  function isConfirmed() {
    return (
      state.plan?.planStatus === 'ready' &&
      !state.plan?.blockedBeforeNetwork &&
      state.confirmedPlanId === state.plan.planId &&
      state.confirmedExecutionKey === state.executionKey
    );
  }

  function confirmCurrentPlan() {
    if (state.plan?.planStatus !== 'ready' || state.plan?.blockedBeforeNetwork) {
      return { ok: false, reason: state.plan?.blockReason || 'blocked' };
    }
    state.confirmedPlanId = state.plan.planId;
    state.confirmedExecutionKey = state.executionKey;
    state.confirmationInvalidatedReason = null;
    return {
      ok: true,
      planId: state.confirmedPlanId,
      executionKey: state.confirmedExecutionKey,
    };
  }

  function clearConfirmation(reason = null) {
    state.confirmedPlanId = null;
    state.confirmedExecutionKey = null;
    if (reason) state.confirmationInvalidatedReason = reason;
  }

  function toggleChangedFile(path, checked) {
    if (typeof path !== 'string' || !path) return state.plan;
    const set = new Set(state.changedPaths);
    if (checked) {
      set.add(path);
    } else {
      set.delete(path);
      state.revokedPaths.add(path);
    }
    state.changedPaths = [...set];
    return recompute(true);
  }

  function setAllChangedFiles(selectAll) {
    if (selectAll) {
      const excluded = new Set(state.excludedPaths);
      state.changedPaths = reportFiles
        .map((f) => f.path)
        .filter((p) => typeof p === 'string' && !ignored(p) && !excluded.has(p));
    } else {
      for (const p of state.changedPaths) state.revokedPaths.add(p);
      state.changedPaths = [];
    }
    return recompute(true);
  }

  function recordRevokedSnippet(entryOrId) {
    const id = typeof entryOrId === 'string' ? entryOrId : entryOrId?.id;
    if (typeof id === 'string' && id) state.revokedSnippetIds.add(id);
    const entry =
      typeof entryOrId === 'object' && entryOrId
        ? entryOrId
        : state.approvedContexts.find((a) => a.id === id) ||
          state.plan?.manifest?.items?.find((i) => i.id === id);
    if (entry?.span && Number.isSafeInteger(entry.span.startLine) && Number.isSafeInteger(entry.span.endLine)) {
      state.revokedSpans.push({
        path: entry.path || (entry.nodeId?.includes('::') ? entry.nodeId.split('::')[0] : null),
        nodeId: entry.nodeId ?? null,
        side: entry.side ?? null,
        startLine: entry.span.startLine,
        endLine: entry.span.endLine,
      });
    }
  }

  function toggleExcludedPath(path, excluded) {
    if (typeof path !== 'string' || !path) return state.plan;
    const exSet = new Set(state.excludedPaths);
    if (excluded) {
      exSet.add(path);
      state.revokedPaths.add(path);
      const removedApprovals = state.approvedContexts.filter((a) => a.path === path);
      for (const a of removedApprovals) recordRevokedSnippet(a);
      state.approvedContexts = state.approvedContexts.filter((a) => a.path !== path);
    } else {
      exSet.delete(path);
    }
    state.excludedPaths = [...exSet];
    return recompute(true);
  }

  function toggleContextSnippet(snippetId, checked) {
    if (typeof snippetId !== 'string' || !snippetId) return state.plan;
    if (checked) {
      const cand = state.collected?.candidates?.find((c) => c.snippetId === snippetId);
      if (!cand) return state.plan;
      const tv = computeTaskVersion(state.task);
      const entry = buildApprovalEntry(cand, tv);
      const rest = state.approvedContexts.filter((a) => a.id !== snippetId);
      state.approvedContexts = [...rest, entry];
    } else {
      if (state.approvedContexts.some((a) => a.id === snippetId)) {
        recordRevokedSnippet(snippetId);
      }
      state.approvedContexts = state.approvedContexts.filter((a) => a.id !== snippetId);
    }
    return recompute(true);
  }

  function clearApprovedContexts() {
    for (const a of state.approvedContexts) recordRevokedSnippet(a);
    state.approvedContexts = [];
    return recompute(true);
  }

  function setTask(nextTask) {
    const str = typeof nextTask === 'string' ? nextTask : '';
    if (str === state.task) return state.plan;
    const prevTv = computeTaskVersion(state.task);
    const nextTv = computeTaskVersion(str);
    state.task = str;
    if (prevTv !== nextTv && state.approvedContexts.length > 0) {
      for (const a of state.approvedContexts) recordRevokedSnippet(a);
      state.approvedContexts = [];
    }
    return recompute(true);
  }

  function setLimits(nextLimits = {}) {
    state.limits = normalizeLimits({ ...state.limits, ...(nextLimits || {}) });
    return recompute(true);
  }

  function setProvider(nextProvider, nextModel = null) {
    const p = providerName(nextProvider);
    const m = modelName(p, nextModel ?? state.model);
    state.provider = p;
    state.model = m;
    return recompute(true);
  }

  function setModel(nextModel) {
    state.model = modelName(state.provider, nextModel);
    return recompute(true);
  }

  function getChangedFileRows() {
    const reportFileByPath = new Map(reportFiles.map((f) => [f.path, f]));
    const manifestByPath = new Map((state.plan?.manifest?.files || []).map((f) => [f.path, f]));
    const selectedSet = new Set(state.changedPaths);
    const excludedSet = new Set(state.excludedPaths);
    const rows = [];
    const seen = new Set();
    for (const f of reportFiles) {
      seen.add(f.path);
      const mf = manifestByPath.get(f.path);
      const oldLines = splitLines1Based(f.old).length;
      const currentLines = splitLines1Based(f.current).length;
      rows.push({
        path: f.path,
        oldLines,
        currentLines,
        selected: selectedSet.has(f.path) && !excludedSet.has(f.path) && !ignored(f.path),
        excluded: excludedSet.has(f.path) || ignored(f.path),
        planStatus: mf?.planStatus || 'omitted',
        reason: mf?.reason || null,
        reasonLabel: mf?.reason ? describeReason(mf.reason, mf.missingDetail) : 'Sẽ gửi cả hai phía',
        packetParts: mf?.packetParts || [],
      });
    }
    for (const mf of state.plan?.manifest?.files || []) {
      if (seen.has(mf.path)) continue;
      const rf = reportFileByPath.get(mf.path);
      rows.push({
        path: mf.path,
        oldLines: splitLines1Based(rf?.old).length,
        currentLines: splitLines1Based(rf?.current).length,
        selected: false,
        excluded: mf.reason === 'excluded_path',
        planStatus: mf.planStatus,
        reason: mf.reason || null,
        reasonLabel: mf.reason ? describeReason(mf.reason, mf.missingDetail) : '',
        packetParts: mf.packetParts || [],
      });
    }
    return rows;
  }

  function getContextRows() {
    const candById = new Map((state.collected?.candidates || []).map((c) => [c.snippetId, c]));
    const approvedIds = new Set(state.approvedContexts.map((a) => a.id));
    const items = state.plan?.manifest?.items || [];
    return items.map((item) => {
      const cand = candById.get(item.id);
      const startLine = item.span?.startLine ?? cand?.span?.startLine ?? null;
      const endLine = item.span?.endLine ?? cand?.span?.endLine ?? null;
      const lineRange =
        Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine)
          ? `L${startLine}-L${endLine}`
          : null;
      const sideLabel =
        item.side === 'old' ? 'Trước PR (old)' : item.side === 'current' ? 'Sau PR (current)' : '—';
      const canSelect = Boolean(cand) && item.reason !== 'excluded_path' && item.reason !== 'outside_selection';
      return {
        id: item.id,
        snippetId: item.id,
        nodeId: item.nodeId ?? null,
        entryId: item.entryId ?? null,
        symbol: cand?.name || item.nodeId?.split('::')[1] || item.path || item.id,
        kind: item.kind,
        path: item.path ?? null,
        side: item.side ?? null,
        sideLabel,
        span: item.span || cand?.span || null,
        lineRange,
        selected: approvedIds.has(item.id),
        selectable: canSelect,
        planStatus: item.planStatus,
        reason: item.reason ?? null,
        missingDetail: item.missingDetail ?? null,
        approvalDetail: item.approvalDetail ?? null,
        reasonLabel:
          item.planStatus === 'planned'
            ? `Sẽ gửi ở phần ${(item.packetParts || []).join(', ')}`
            : describeReason(item.reason, item.missingDetail || item.approvalDetail),
        packetParts: item.packetParts || [],
      };
    });
  }

  function getUncoveredSummary() {
    const manifestFiles = state.plan?.manifest?.files || [];
    const manifestItems = state.plan?.manifest?.items || [];
    return {
      omittedFiles: manifestFiles.filter((f) => f.planStatus === 'omitted'),
      blockedFiles: manifestFiles.filter((f) => f.planStatus === 'blocked'),
      omittedSnippets: manifestItems.filter((i) => i.planStatus === 'omitted'),
      blockedSnippets: manifestItems.filter((i) => i.planStatus === 'blocked'),
      crossPacketDependencies: state.plan?.manifest?.crossPacketDependencies || [],
      skippedFiles: Array.isArray(state.report?.metadata?.skipped) ? state.report.metadata.skipped : [],
      excluded: state.plan?.manifest?.excluded || [],
    };
  }

  function getSanitizedPackets() {
    return state.sanitizedPackets.map((p) => structuredClone(p));
  }

  function getPromptForPart(partIndex) {
    const pkt = state.sanitizedPackets[partIndex];
    if (!pkt) return null;
    return formatPromptForPacket(pkt, state.plan.limits, { planId: state.plan.planId });
  }

  function markManualCopied(partIndex) {
    const pkt = state.sanitizedPackets[partIndex];
    if (!pkt) return false;
    state.copiedParts.add(pkt.part);
    return true;
  }

  function importManualPart(partIndex, rawText) {
    if (state.plan?.planStatus !== 'ready' || state.plan?.blockedBeforeNetwork) {
      throw new Error(describeBlockReason(state.plan?.blockReason || 'blocked'));
    }
    const cleanPacket = state.sanitizedPackets[partIndex];
    if (!cleanPacket) {
      throw new Error('Không tìm thấy gói dữ liệu hợp lệ ở phần này.');
    }
    const verified = verifyPacketReview(rawText, cleanPacket, {
      expectedPlanId: state.plan.planId,
      expectedPart: cleanPacket.part,
      requirePlanId: true,
      requirePart: true,
      allPackets: state.sanitizedPackets,
      revokedSnippetIds: state.revokedSnippetIds,
      revokedPaths: state.revokedPaths,
    });
    if (verified.stalePlan) {
      throw new Error(
        'Phản hồi thiếu hoặc sai planId (stale_plan). Hãy sao chép lại prompt mới kèm đúng planId.',
      );
    }
    if (verified.partMismatch) {
      throw new Error(
        `Phản hồi thiếu hoặc lệch chỉ số gói (cross_packet_citation); cần "part": ${cleanPacket.part}.`,
      );
    }
    if (verified.allRejected || verified.deliveryStatus !== 'completed_valid') {
      const firstReason = verified.rejectedDetails[0]?.reason || 'invalid_citation';
      throw new Error(`Phản hồi không có nhận xét khớp gói (${firstReason}).`);
    }
    const outcome = {
      part: cleanPacket.part,
      total: cleanPacket.total,
      planId: state.plan.planId,
      provider: state.provider,
      model: state.model,
      packetHash: packetHash(cleanPacket),
      deliveryStatus: 'imported_manual',
      providerState: 'not_called',
      attempted: verified.attempted,
      valid: verified.valid,
      rejected: verified.rejected,
      rejectedDetails: verified.rejectedDetails,
      summary: verified.summary,
      impact: verified.impact,
      issues: verified.issues,
      error: null,
      errorCode: null,
      reused: false,
      stalePlan: false,
      partMismatch: false,
    };
    state.manualParts.set(cleanPacket.part, outcome);
    return outcome;
  }

  function finalizeManualReview() {
    if (state.plan?.planStatus !== 'ready' || state.plan?.blockedBeforeNetwork) {
      throw new Error(describeBlockReason(state.plan?.blockReason || 'blocked'));
    }
    if (state.manualParts.size !== state.sanitizedPackets.length) {
      throw new Error('Chưa nhập đủ kết quả cho tất cả các phần trong kế hoạch.');
    }
    const ordered = state.sanitizedPackets.map((pkt) => state.manualParts.get(pkt.part));
    const combined = combinePlannedReview(state.plan, ordered, {
      provider: state.provider,
      model: state.model,
      task: state.task,
      executionKey: state.executionKey,
      manual: true,
    });
    const myToken = ++state.runSeq;
    state.latestAppliedRunToken = myToken;
    combined.runToken = myToken;
    combined.sentDisclosure = [];
    combined.reusedDisclosures = [];
    combined.allSentDisclosures = getSentDisclosure();
    combined.priorSessionDisclosures = getSentDisclosure().filter((d) => d.runToken !== myToken);
    state.lastResult = combined;
    return combined;
  }

  function getSentDisclosure(runToken = null) {
    const list =
      runToken === null
        ? state.sentDisclosures
        : state.sentDisclosures.filter((d) => d.runToken === runToken);
    return list.map((d) => ({
      ...d,
      files: d.files.map((f) => ({ ...f })),
      context: d.context.map((c) => ({ ...c, span: { ...c.span } })),
    }));
  }

  async function executeRun({ isRetry = false, previousResult = null, transport, signal, timeoutMs, onProgress } = {}) {
    const lockedPlanId = state.plan?.planId;
    const lockedExecutionKey = state.executionKey;
    const lockedProvider = state.provider;
    const lockedModel = state.model;
    const lockedTask = state.task;
    const lockedSelection = getSelection();
    const lockedLimits = { ...state.limits };

    if (!isConfirmed()) {
      const args = {
        report: state.report,
        task: lockedTask,
        selection: lockedSelection,
        limits: lockedLimits,
        expectedPlanId: state.confirmedPlanId,
        expectedExecutionKey: state.confirmedExecutionKey,
        requireExecutionKey: true,
        provider: lockedProvider,
        model: lockedModel,
        transport,
        signal,
        timeoutMs,
      };
      const blockedRes = isRetry
        ? await retryPlannedReview(previousResult, args)
        : await runPlannedReview(args);
      blockedRes.sentDisclosure = [];
      blockedRes.reusedDisclosures = [];
      blockedRes.allSentDisclosures = getSentDisclosure();
      blockedRes.priorSessionDisclosures = getSentDisclosure();
      return blockedRes;
    }

    const myToken = ++state.runSeq;
    state.inFlightRun = {
      runToken: myToken,
      planId: lockedPlanId,
      executionKey: lockedExecutionKey,
      provider: lockedProvider,
      model: lockedModel,
    };

    const runArgs = {
      report: state.report,
      task: lockedTask,
      selection: lockedSelection,
      limits: lockedLimits,
      expectedPlanId: lockedPlanId,
      expectedExecutionKey: lockedExecutionKey,
      requireExecutionKey: true,
      provider: lockedProvider,
      model: lockedModel,
      transport,
      signal,
      timeoutMs,
      getCurrentState: () => ({
        report: state.report,
        task: state.task,
        selection: getSelection(),
        limits: { ...state.limits },
        provider: state.provider,
        model: state.model,
      }),
      onPacketDispatch: (info) => {
        const json = JSON.stringify(info.packet);
        const record = {
          id: `${myToken}:${info.part}`,
          runToken: myToken,
          planId: info.planId,
          executionKey: info.executionKey,
          provider: info.provider,
          model: info.model,
          part: info.part,
          total: info.total,
          packetHash: info.packetHash,
          files: (info.packet.files || []).map((f) => ({
            path: f.path,
            oldCount: f.old?.length || 0,
            currentCount: f.current?.length || 0,
          })),
          context: (info.packet.context || []).map((c) => ({
            id: c.id,
            path: c.path,
            side: c.side,
            span: { ...c.span },
          })),
          chars: json.length,
          bytes: utf8ByteLength(json),
          serverDispatched: true,
          providerState: 'pending',
          providerCalled: null,
          providerDelivery: 'pending',
          deliveryStatus: 'in_flight',
          localServerRejected: false,
          errorCode: null,
        };
        state.sentDisclosures.push(record);
        onProgress?.({
          phase: 'dispatch',
          runToken: myToken,
          part: info.part,
          total: info.total,
          disclosures: getSentDisclosure(myToken),
        });
      },
      onPacketSettled: (outcome, meta = null) => {
        const rec = state.sentDisclosures.find(
          (d) => d.runToken === myToken && d.part === outcome.part,
        );
        if (rec) {
          const validMetaState =
            meta?.providerState && ['not_called', 'called', 'unknown'].includes(meta.providerState)
              ? meta.providerState
              : null;
          const providerState =
            validMetaState ||
            (outcome.deliveryStatus === 'not_sent' || outcome.deliveryStatus === 'cancelled_before_send'
              ? 'not_called'
              : outcome.deliveryStatus === 'transport_unknown' ||
                  outcome.deliveryStatus === 'aborted_in_flight'
                ? 'unknown'
                : 'called');
          rec.deliveryStatus = outcome.deliveryStatus;
          rec.errorCode = outcome.errorCode ?? null;
          rec.providerState = providerState;
          rec.providerCalled =
            providerState === 'called' ? true : providerState === 'not_called' ? false : null;
          rec.localServerRejected = Boolean(
            meta?.localServerRejected || outcome.deliveryStatus === 'not_sent',
          );
          rec.providerDelivery =
            providerState === 'not_called'
              ? 'not_sent_to_provider'
              : providerState === 'unknown'
                ? 'unknown'
                : outcome.deliveryStatus;
        }
        onProgress?.({
          phase: 'settled',
          runToken: myToken,
          part: outcome.part,
          total: outcome.total,
          outcome,
          disclosures: getSentDisclosure(myToken),
        });
      },
    };

    try {
      const result = isRetry
        ? await retryPlannedReview(previousResult, runArgs)
        : await runPlannedReview(runArgs);
      const reusedDisclosures = [];
      for (const o of result.partOutcomes || []) {
        if (!o?.reused) continue;
        const match = [...state.sentDisclosures]
          .reverse()
          .find(
            (d) =>
              d.runToken !== myToken &&
              d.planId === result.planId &&
              d.part === o.part &&
              d.packetHash === o.packetHash &&
              (d.providerState === 'called' || d.deliveryStatus === 'completed_valid'),
          );
        if (match) {
          reusedDisclosures.push({
            ...match,
            files: match.files.map((f) => ({ ...f })),
            context: match.context.map((c) => ({ ...c, span: { ...c.span } })),
            reused: true,
            reusedFromRunToken: match.runToken,
            reusedInRunToken: myToken,
          });
        } else {
          const pkt = state.plan?.packets?.find((p) => p.part === o.part);
          reusedDisclosures.push({
            id: `${previousResult?.runToken ?? 'prev'}:${o.part}`,
            runToken: previousResult?.runToken ?? null,
            planId: result.planId,
            executionKey: result.executionKey ?? null,
            provider: result.provider,
            model: result.model,
            part: o.part,
            total: o.total,
            packetHash: o.packetHash ?? null,
            files: (pkt?.files || []).map((f) => ({
              path: f.path,
              oldCount: f.old?.length || 0,
              currentCount: f.current?.length || 0,
            })),
            context: (pkt?.context || []).map((c) => ({
              id: c.id,
              path: c.path,
              side: c.side,
              span: { ...c.span },
            })),
            providerState: 'called',
            providerCalled: true,
            providerDelivery: o.deliveryStatus,
            deliveryStatus: o.deliveryStatus,
            localServerRejected: false,
            errorCode: null,
            reused: true,
            reusedFromRunToken: previousResult?.runToken ?? null,
            reusedInRunToken: myToken,
          });
        }
      }

      result.runToken = myToken;
      result.sentDisclosure = getSentDisclosure(myToken);
      result.reusedDisclosures = reusedDisclosures;
      result.allSentDisclosures = getSentDisclosure();
      result.priorSessionDisclosures = getSentDisclosure().filter((d) => d.runToken !== myToken);

      const supersededByNewerRun =
        state.latestAppliedRunToken > myToken ||
        (state.inFlightRun && state.inFlightRun.runToken > myToken);
      if (supersededByNewerRun) {
        result.staleRunIgnored = true;
      } else {
        state.latestAppliedRunToken = myToken;
        state.lastResult = result;
      }
      return result;
    } finally {
      if (state.inFlightRun?.runToken === myToken) {
        state.inFlightRun = null;
      }
    }
  }

  return {
    getState: () => ({
      task: state.task,
      provider: state.provider,
      model: state.model,
      limits: { ...state.limits },
      approvedContexts: state.approvedContexts.map((a) => ({ ...a, span: { ...a.span } })),
      plan: state.plan,
      collected: state.collected,
      executionKey: state.executionKey,
      confirmed: isConfirmed(),
      confirmedPlanId: state.confirmedPlanId,
      confirmedExecutionKey: state.confirmedExecutionKey,
      confirmationInvalidatedReason: state.confirmationInvalidatedReason,
      invalidatedManualPlanId: state.invalidatedManualPlanId,
      manualImportedCount: state.manualParts.size,
      copiedParts: [...state.copiedParts],
      inFlightRun: state.inFlightRun ? { ...state.inFlightRun } : null,
      lastResult: state.lastResult,
    }),
    getSelection,
    getRevokedScope: () =>
      normalizeRevokedScope({
        excludedPaths: state.excludedPaths,
        revokedPaths: [...state.revokedPaths],
        revokedSnippetIds: [...state.revokedSnippetIds],
        revokedSpans: state.revokedSpans,
      }),
    getExecutionKey: () => state.executionKey,
    getChangedFileRows,
    getContextRows,
    getUncoveredSummary,
    getSanitizedPackets,
    getPromptForPart,
    toggleChangedFile,
    setAllChangedFiles,
    toggleExcludedPath,
    toggleContextSnippet,
    clearApprovedContexts,
    setTask,
    setLimits,
    setProvider,
    setModel,
    isConfirmed,
    confirmCurrentPlan,
    clearConfirmation,
    markManualCopied,
    importManualPart,
    finalizeManualReview,
    getSentDisclosure,
    runApiReview: (opts = {}) => executeRun({ ...opts, isRetry: false, previousResult: null }),
    retryApiReview: (previousResult, opts = {}) =>
      executeRun({ ...opts, isRetry: true, previousResult }),
  };
}
