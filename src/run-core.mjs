// Browser-safe pure execution core for planned reviews (B09: zero providers/Node/network imports).
import { DEFAULT_LIMITS, DELIVERY_STATUSES, planReview } from './plan.mjs';
import { contentHash } from './context.mjs';
import { combinePlannedReview, instructions, verifyPacketReview } from './ai.mjs';
import { modelName, providerName } from './models.mjs';
import { redactSecrets, utf8ByteLength } from './shared.mjs';

export const ALLOWED_PACKET_KEYS = Object.freeze(['part', 'total', 'requirements', 'files', 'context']);

const ALLOWED_FILE_KEYS = new Set(['path', 'old', 'current', 'split']);
const ALLOWED_FILE_SPLIT_KEYS = new Set(['chunkIndex', 'chunkTotal', 'parentPath']);
const ALLOWED_CONTEXT_KEYS = new Set([
  'id',
  'nodeId',
  'kind',
  'path',
  'side',
  'symbol',
  'span',
  'sourceRefs',
  'lines',
  'split',
]);
const ALLOWED_CONTEXT_SPLIT_KEYS = new Set(['chunkIndex', 'chunkTotal', 'parentSnippetId']);
const ALLOWED_SPAN_KEYS = new Set(['startLine', 'endLine', 'startCol', 'endCol', 'excerptMode']);
const ALLOWED_SOURCE_REF_KEYS = new Set(['snippetId', 'side', 'sourceVersion', 'contentHash']);

function runError(message, code, deliveryStatus = 'not_sent') {
  const err = new Error(message);
  err.code = code;
  err.deliveryStatus = deliveryStatus;
  return err;
}

function assertAllowedKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw runError('Định dạng ' + label + ' không hợp lệ.', 'invalid_packet_field', 'not_sent');
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw runError(
        'Trường không được phép trong gói gửi: ' + label + '.' + key,
        'forbidden_packet_field',
        'not_sent',
      );
    }
  }
}

function sanitizeLinePairs(rows, label) {
  if (!Array.isArray(rows)) {
    throw runError('Thiếu mảng dòng hợp lệ trong ' + label + '.', 'invalid_packet_field', 'not_sent');
  }
  return rows.map((row) => {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !Number.isSafeInteger(row[0]) ||
      row[0] < 1 ||
      typeof row[1] !== 'string'
    ) {
      throw runError('Dòng không hợp lệ trong ' + label + '.', 'invalid_packet_field', 'not_sent');
    }
    return [row[0], row[1]];
  });
}

function sanitizeSpan(span) {
  assertAllowedKeys(span, ALLOWED_SPAN_KEYS, 'context.span');
  if (
    !Number.isSafeInteger(span.startLine) ||
    !Number.isSafeInteger(span.endLine) ||
    span.startLine < 1 ||
    span.endLine < span.startLine
  ) {
    throw runError('Phạm vi dòng span không hợp lệ.', 'invalid_packet_field', 'not_sent');
  }
  // Preserve DF-503 line-only span restriction: reject column slicing coordinates.
  if ((span.startCol ?? null) !== null || (span.endCol ?? null) !== null) {
    throw runError('Chưa hỗ trợ cắt theo cột (startCol/endCol).', 'forbidden_column_span', 'not_sent');
  }
  return {
    startLine: span.startLine,
    endLine: span.endLine,
    startCol: null,
    endCol: null,
    excerptMode: typeof span.excerptMode === 'string' ? span.excerptMode : 'node_code',
  };
}

function sanitizeFileEntry(entry) {
  assertAllowedKeys(entry, ALLOWED_FILE_KEYS, 'files[]');
  if (typeof entry.path !== 'string' || !entry.path) {
    throw runError('Thiếu đường dẫn tệp trong gói gửi.', 'invalid_packet_field', 'not_sent');
  }
  const clean = {
    path: entry.path,
    old: sanitizeLinePairs(entry.old, 'files[].old'),
    current: sanitizeLinePairs(entry.current, 'files[].current'),
  };
  if (entry.split !== undefined) {
    assertAllowedKeys(entry.split, ALLOWED_FILE_SPLIT_KEYS, 'files[].split');
    clean.split = {
      chunkIndex: entry.split.chunkIndex,
      chunkTotal: entry.split.chunkTotal,
      parentPath: entry.split.parentPath,
    };
  }
  return clean;
}

function sanitizeContextEntry(entry) {
  assertAllowedKeys(entry, ALLOWED_CONTEXT_KEYS, 'context[]');
  if (
    typeof entry.id !== 'string' ||
    !entry.id ||
    typeof entry.nodeId !== 'string' ||
    !entry.nodeId ||
    typeof entry.path !== 'string' ||
    !entry.path ||
    !['old', 'current', 'both'].includes(entry.side)
  ) {
    throw runError('Thiếu định danh ngữ cảnh hợp lệ.', 'invalid_packet_field', 'not_sent');
  }
  if (!Array.isArray(entry.sourceRefs) || entry.sourceRefs.length === 0) {
    throw runError('Thiếu sourceRefs trong đoạn ngữ cảnh.', 'invalid_packet_field', 'not_sent');
  }
  const sourceRefs = entry.sourceRefs.map((ref) => {
    assertAllowedKeys(ref, ALLOWED_SOURCE_REF_KEYS, 'context[].sourceRefs[]');
    return {
      snippetId: ref.snippetId,
      side: ref.side,
      sourceVersion: ref.sourceVersion,
      contentHash: ref.contentHash,
    };
  });
  const clean = {
    id: entry.id,
    nodeId: entry.nodeId,
    kind: entry.kind,
    path: entry.path,
    side: entry.side,
    symbol: entry.symbol,
    span: sanitizeSpan(entry.span),
    sourceRefs,
    lines: sanitizeLinePairs(entry.lines, 'context[].lines'),
  };
  if (entry.split !== undefined) {
    assertAllowedKeys(entry.split, ALLOWED_CONTEXT_SPLIT_KEYS, 'context[].split');
    clean.split = {
      chunkIndex: entry.split.chunkIndex,
      chunkTotal: entry.split.chunkTotal,
      parentSnippetId: entry.split.parentSnippetId,
    };
  }
  return clean;
}

export function sanitizeOutgoingPacket(packet, limits = DEFAULT_LIMITS) {
  assertAllowedKeys(packet, new Set(ALLOWED_PACKET_KEYS), 'packet');
  if (
    !Number.isSafeInteger(packet.part) ||
    !Number.isSafeInteger(packet.total) ||
    packet.part < 1 ||
    packet.total < packet.part
  ) {
    throw runError('Chỉ số gói part/total không hợp lệ.', 'invalid_packet_field', 'not_sent');
  }
  if (!Array.isArray(packet.requirements) || packet.requirements.some((r) => typeof r !== 'string')) {
    throw runError('Danh sách requirements không hợp lệ.', 'invalid_packet_field', 'not_sent');
  }
  if (!Array.isArray(packet.files) || !Array.isArray(packet.context)) {
    throw runError('Thiếu mảng files hoặc context.', 'invalid_packet_field', 'not_sent');
  }

  const clean = {
    part: packet.part,
    total: packet.total,
    requirements: [...packet.requirements],
    files: packet.files.map(sanitizeFileEntry),
    context: packet.context.map(sanitizeContextEntry),
  };

  if (limits !== null) {
    const maxPacketChars =
      Number.isSafeInteger(limits?.maxPacketChars) && limits.maxPacketChars > 0
        ? limits.maxPacketChars
        : DEFAULT_LIMITS.maxPacketChars;
    const maxPayloadBytes =
      Number.isSafeInteger(limits?.maxPayloadBytes) && limits.maxPayloadBytes > 0
        ? limits.maxPayloadBytes
        : DEFAULT_LIMITS.maxPayloadBytes;
    const json = JSON.stringify(clean);
    if (json.length > maxPacketChars || utf8ByteLength(json) > maxPayloadBytes) {
      throw runError(
        'Gói dữ liệu vượt quá giới hạn ký tự hoặc byte cho phép.',
        'packet_budget_exceeded',
        'not_sent',
      );
    }
  }
  return clean;
}

export function formatPromptForPacket(packet, limits = DEFAULT_LIMITS, opts = {}) {
  const clean = sanitizeOutgoingPacket(packet, limits);
  const planId = typeof opts?.planId === 'string' && opts.planId.trim() ? opts.planId.trim() : null;
  const bindingHeader = planId
    ? `\nInclude exact top-level fields "planId":"${planId}" and "part":${clean.part} in your JSON response (part ${clean.part}/${clean.total}).`
    : '';
  return instructions + bindingHeader + '\n\n' + JSON.stringify(clean);
}

export function packetHash(packet) {
  const clean = sanitizeOutgoingPacket(packet, null);
  return contentHash(JSON.stringify(clean));
}

export function makeExecutionKey(planId, provider, model) {
  const providerId = providerName(provider);
  const modelId = modelName(providerId, model);
  return 'exec:' + contentHash(JSON.stringify({ planId, provider: providerId, model: modelId }));
}

function sanitizeErrorMessage(err, env = {}) {
  const raw = typeof err?.message === 'string' ? err.message : String(err || 'Lỗi không xác định.');
  const msg = redactSecrets(raw, { env, redactLocalPaths: true });
  return (
    msg
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 300) || 'Lỗi không xác định.'
  );
}

function classifyTransportError(err, signal) {
  if (err?.deliveryStatus && DELIVERY_STATUSES.includes(err.deliveryStatus)) {
    if (signal?.aborted && err.deliveryStatus === 'transport_unknown') {
      return 'aborted_in_flight';
    }
    return err.deliveryStatus;
  }
  if (signal?.aborted || err?.name === 'AbortError') return 'aborted_in_flight';
  if (
    err?.name === 'TimeoutError' ||
    /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|network/i.test(String(err?.message || ''))
  ) {
    return 'transport_unknown';
  }
  return 'sent_no_valid_result';
}

function buildCancelledOutcome(plan, pkt, hash, providerId, modelId, error = null, errorCode = null) {
  return {
    part: pkt.part,
    total: pkt.total,
    planId: plan.planId,
    provider: providerId,
    model: modelId,
    packetHash: hash,
    deliveryStatus: 'cancelled_before_send',
    providerState: 'not_called',
    attempted: 0,
    valid: 0,
    rejected: 0,
    rejectedDetails: [],
    summary: '',
    impact: '',
    issues: [],
    error,
    errorCode,
    reused: false,
    stalePlan: false,
    partMismatch: false,
  };
}

function isReusablePartOutcome(prevPart, pkt, pktHash, plan, providerId, modelId, allPackets) {
  if (!prevPart || typeof prevPart !== 'object') return false;
  if (prevPart.deliveryStatus !== 'completed_valid') return false;
  if (prevPart.planId !== plan.planId) return false;
  let prevProv, prevMod;
  try {
    prevProv = providerName(prevPart.provider);
    prevMod = modelName(prevProv, prevPart.model);
  } catch {
    return false;
  }
  if (prevProv !== providerId || prevMod !== modelId) return false;
  if (prevPart.part !== pkt.part || prevPart.total !== pkt.total) return false;
  if (prevPart.packetHash !== pktHash) return false;

  // Re-verify cached issues strictly against the current packet before reuse.
  try {
    const rawCached = JSON.stringify({
      planId: plan.planId,
      part: pkt.part,
      summary: prevPart.summary || 'Kết quả đã xác minh',
      impact: prevPart.impact || 'Phạm vi gói không đổi',
      findings: Array.isArray(prevPart.issues) ? prevPart.issues : [],
    });
    const recheck = verifyPacketReview(rawCached, pkt, {
      expectedPlanId: plan.planId,
      expectedPart: pkt.part,
      allPackets,
    });
    return (
      recheck.deliveryStatus === 'completed_valid' && recheck.issues.length === (prevPart.issues?.length || 0)
    );
  } catch {
    return false;
  }
}

function isAuthorizedPreviousResult(previousResult) {
  if (!previousResult || typeof previousResult !== 'object') return false;
  if (typeof previousResult.planId !== 'string' || !previousResult.planId.trim()) return false;
  if (previousResult.blockedBeforeNetwork === true) return false;
  if (previousResult.runStatus === 'blocked') return false;
  if (previousResult.revokedMidRun === true) return false;
  if (previousResult.liveStateUnavailable === true) return false;
  if (previousResult.planStatus !== 'ready') return false;
  return true;
}

export async function executePlannedReview({
  isRetry = false,
  previousResult = null,
  report,
  task,
  selection = {},
  limits = {},
  expectedPlanId,
  expectedExecutionKey,
  requireExecutionKey = false,
  provider,
  model,
  transport,
  signal,
  timeoutMs,
  env = {},
  fetcher,
  continueOnPacketError = true,
  getCurrentState,
  getCurrentSelection,
  onPacketDispatch,
  onPacketSettled,
} = {}) {
  const providerId = providerName(provider);
  const modelId = modelName(providerId, model);

  // Always rebuild the plan from current report/task/selection/limits; never trust pre-built packets.
  const freshPlan = planReview(report, task, selection, limits);
  const executionKey = makeExecutionKey(freshPlan.planId, providerId, modelId);

  const prevPlanId =
    previousResult && typeof previousResult === 'object' && typeof previousResult.planId === 'string'
      ? previousResult.planId
      : null;

  const priorDisclosures = [];
  if (previousResult && typeof previousResult === 'object') {
    const rawPrior = Array.isArray(previousResult.allSentDisclosures)
      ? previousResult.allSentDisclosures
      : Array.isArray(previousResult.sentDisclosure)
        ? previousResult.sentDisclosure
        : [];
    for (const d of rawPrior) {
      if (!d || typeof d !== 'object') continue;
      priorDisclosures.push({
        ...d,
        files: Array.isArray(d.files) ? d.files.map((f) => ({ ...f })) : [],
        context: Array.isArray(d.context)
          ? d.context.map((c) => ({ ...c, span: c.span ? { ...c.span } : { startLine: 1, endLine: 1 } }))
          : [],
      });
    }
  }
  const attachDisclosures = (combined, sentDisclosure = [], reusedDisclosures = []) => {
    const cloneList = (arr) =>
      arr.map((d) => ({
        ...d,
        files: Array.isArray(d.files) ? d.files.map((f) => ({ ...f })) : [],
        context: Array.isArray(d.context)
          ? d.context.map((c) => ({ ...c, span: c.span ? { ...c.span } : { startLine: 1, endLine: 1 } }))
          : [],
      }));
    const sent = cloneList(sentDisclosure);
    const reused = cloneList(reusedDisclosures);
    const prior = cloneList(priorDisclosures);
    combined.sentDisclosure = sent;
    combined.reusedDisclosures = reused;
    combined.priorSessionDisclosures = prior;
    combined.allSentDisclosures = [...prior, ...sent];
    return combined;
  };

  let invalidatedPreviousPlan = null;
  if (isRetry && prevPlanId && prevPlanId !== freshPlan.planId) {
    invalidatedPreviousPlan = {
      planId: prevPlanId,
      provider: previousResult.provider ?? null,
      model: previousResult.model ?? null,
      reason: 'plan_changed_reconfirmation_required',
    };
  }

  // Unified fail-closed gate for both runPlannedReview and retryPlannedReview.
  if (freshPlan.planStatus !== 'ready' || freshPlan.blockedBeforeNetwork) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: freshPlan.blockReason || 'blocked',
        invalidatedPreviousPlan,
        nextPlan: null,
      }),
    );
  }

  const prevAuthorized = isRetry && isAuthorizedPreviousResult(previousResult);

  if (typeof expectedPlanId !== 'string' || !expectedPlanId.trim()) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: 'plan_confirmation_required',
        invalidatedPreviousPlan,
        nextPlan: freshPlan,
      }),
    );
  }

  if (freshPlan.planId !== expectedPlanId) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: 'plan_changed_reconfirmation_required',
        invalidatedPreviousPlan: {
          planId: prevPlanId ?? expectedPlanId,
          provider: previousResult?.provider ?? null,
          model: previousResult?.model ?? null,
          reason: 'plan_changed_reconfirmation_required',
        },
        nextPlan: freshPlan,
      }),
    );
  }

  if (requireExecutionKey && (typeof expectedExecutionKey !== 'string' || !expectedExecutionKey.trim())) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: 'plan_confirmation_required',
        invalidatedPreviousPlan,
        nextPlan: freshPlan,
      }),
    );
  }

  if (expectedExecutionKey !== undefined && expectedExecutionKey !== null && expectedExecutionKey !== executionKey) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: 'provider_or_model_changed',
        invalidatedPreviousPlan: {
          planId: prevPlanId ?? expectedPlanId,
          provider: previousResult?.provider ?? null,
          model: previousResult?.model ?? null,
          reason: 'provider_or_model_changed',
        },
        nextPlan: freshPlan,
      }),
    );
  }

  // Prevent mixing outputs from two providers/models sharing the same planId on retry.
  if (isRetry) {
    if (prevAuthorized && prevPlanId === freshPlan.planId) {
      let prevProvider = null;
      let prevModel = null;
      let sameSource = false;
      try {
        prevProvider = providerName(previousResult.provider);
        prevModel = modelName(prevProvider, previousResult.model);
        sameSource = prevProvider === providerId && prevModel === modelId;
      } catch {
        sameSource = false;
      }
      if (!sameSource) {
        return attachDisclosures(
          combinePlannedReview(freshPlan, [], {
            provider: providerId,
            model: modelId,
            task,
            executionKey,
            blockReason: 'provider_or_model_changed',
            invalidatedPreviousPlan: {
              planId: prevPlanId,
              provider: previousResult.provider ?? null,
              model: previousResult.model ?? null,
              reason: 'provider_or_model_changed',
            },
            nextPlan: freshPlan,
          }),
        );
      }
    } else if (prevPlanId && prevPlanId !== freshPlan.planId) {
      invalidatedPreviousPlan = {
        planId: prevPlanId,
        provider: previousResult.provider ?? null,
        model: previousResult.model ?? null,
        reason: 'plan_changed_reconfirmed',
      };
    }
  }

  // Pre-send strict allowlist & dual-budget validation for every packet.
  const sanitizedPackets = [];
  const pktHashes = [];
  try {
    for (const pkt of freshPlan.packets) {
      const clean = sanitizeOutgoingPacket(pkt, freshPlan.limits);
      sanitizedPackets.push(clean);
      pktHashes.push(contentHash(JSON.stringify(clean)));
    }
  } catch (err) {
    return attachDisclosures(
      combinePlannedReview(freshPlan, [], {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        blockReason: err?.code || 'invalid_packet',
        invalidatedPreviousPlan,
        nextPlan: null,
      }),
    );
  }

  const reusableByPart = new Map();
  if (prevAuthorized && !invalidatedPreviousPlan && prevPlanId === freshPlan.planId) {
    for (const prevPart of previousResult.partOutcomes || []) {
      const pkt = sanitizedPackets.find((p) => p.part === prevPart?.part);
      if (!pkt) continue;
      const hash = pktHashes[pkt.part - 1];
      if (isReusablePartOutcome(prevPart, pkt, hash, freshPlan, providerId, modelId, sanitizedPackets)) {
        reusableByPart.set(pkt.part, {
          ...structuredClone(prevPart),
          provider: providerId,
          model: modelId,
          providerState: 'called',
          reused: true,
        });
      }
    }
  }

  const checkLivePlan = async () => {
    const usingGetCurrentState = typeof getCurrentState === 'function';
    const usingGetCurrentSelection = !usingGetCurrentState && typeof getCurrentSelection === 'function';
    if (!usingGetCurrentState && !usingGetCurrentSelection) {
      return { ok: true, changed: false, unavailable: false, livePlan: null, reason: null, error: null };
    }
    const failUnavailable = (message) => ({
      ok: false,
      changed: true,
      unavailable: true,
      livePlan: null,
      reason: 'live_state_unavailable',
      error: message,
    });
    let state;
    try {
      state = usingGetCurrentState ? await getCurrentState() : await getCurrentSelection();
    } catch (err) {
      return failUnavailable(sanitizeErrorMessage(err, env));
    }
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return failUnavailable('Không đọc được trạng thái quyền hiện hành.');
    }
    let liveReport = report;
    let liveTask = task;
    let liveSelection = selection;
    let liveLimits = limits;
    let liveProvider = providerId;
    let liveModel = modelId;
    if (usingGetCurrentState) {
      const hasAnyStateKey = ['report', 'task', 'selection', 'limits', 'provider', 'model'].some((k) =>
        Object.hasOwn(state, k),
      );
      if (!hasAnyStateKey) {
        return failUnavailable('Trạng thái quyền hiện hành không hợp lệ.');
      }
      if (Object.hasOwn(state, 'report')) {
        if (!state.report || typeof state.report !== 'object' || Array.isArray(state.report)) {
          return failUnavailable('Báo cáo trạng thái hiện hành không hợp lệ.');
        }
        liveReport = state.report;
      }
      if (Object.hasOwn(state, 'task')) {
        if (typeof state.task !== 'string') {
          return failUnavailable('Task hiện hành không hợp lệ.');
        }
        liveTask = state.task;
      }
      if (Object.hasOwn(state, 'selection')) {
        if (!state.selection || typeof state.selection !== 'object' || Array.isArray(state.selection)) {
          return failUnavailable('Phạm vi chọn hiện hành không hợp lệ.');
        }
        liveSelection = state.selection;
      }
      if (Object.hasOwn(state, 'limits')) {
        if (!state.limits || typeof state.limits !== 'object' || Array.isArray(state.limits)) {
          return failUnavailable('Giới hạn hiện hành không hợp lệ.');
        }
        liveLimits = state.limits;
      }
      if (Object.hasOwn(state, 'provider') || Object.hasOwn(state, 'model')) {
        try {
          liveProvider = Object.hasOwn(state, 'provider') ? providerName(state.provider) : providerId;
          liveModel = Object.hasOwn(state, 'model')
            ? modelName(liveProvider, state.model)
            : modelName(liveProvider, modelId);
        } catch (err) {
          return failUnavailable(sanitizeErrorMessage(err, env));
        }
      }
    } else {
      liveSelection = state;
    }
    try {
      const livePlan = planReview(liveReport, liveTask, liveSelection, liveLimits);
      const liveExecutionKey = makeExecutionKey(livePlan.planId, liveProvider, liveModel);
      if (livePlan.planId !== freshPlan.planId || liveExecutionKey !== executionKey) {
        return {
          ok: true,
          changed: true,
          unavailable: false,
          livePlan,
          reason: 'revoked_mid_run',
          error: null,
        };
      }
      return { ok: true, changed: false, unavailable: false, livePlan, reason: null, error: null };
    } catch (err) {
      return failUnavailable(sanitizeErrorMessage(err, env));
    }
  };

  const outcomes = [];
  const runDisclosures = [];
  const reusedDisclosures = [];
  const pushOutcome = (outcome, meta = null) => {
    const rec = !outcome?.reused ? runDisclosures.find((d) => d.part === outcome.part) : null;
    if (rec) {
      const pState =
        meta?.providerState && ['not_called', 'called', 'unknown'].includes(meta.providerState)
          ? meta.providerState
          : outcome.providerState || 'unknown';
      rec.deliveryStatus = outcome.deliveryStatus;
      rec.errorCode = outcome.errorCode ?? null;
      rec.providerState = pState;
      rec.providerCalled = pState === 'called' ? true : pState === 'not_called' ? false : null;
      rec.localServerRejected = Boolean(meta?.localServerRejected || outcome.deliveryStatus === 'not_sent');
      rec.providerDelivery =
        pState === 'not_called'
          ? 'not_sent_to_provider'
          : pState === 'unknown'
            ? 'unknown'
            : outcome.deliveryStatus;
    }
    outcomes.push(outcome);
    onPacketSettled?.(outcome, meta);
  };
  let revokedMidRun = false;
  let revokedNextPlan = null;
  let liveStateUnavailable = false;
  let liveStateError = null;
  const sendPacket =
    typeof transport === 'function'
      ? transport
      : () => {
          throw runError('Thiếu hàm truyền tải gói review.', 'transport_required', 'not_sent');
        };

  const markRemainingCancelled = (startIndex, error = null, errorCode = null) => {
    for (let j = startIndex; j < sanitizedPackets.length; j++) {
      pushOutcome(
        buildCancelledOutcome(
          freshPlan,
          sanitizedPackets[j],
          pktHashes[j],
          providerId,
          modelId,
          error,
          errorCode,
        ),
        { providerState: 'not_called', providerCalled: false, localServerRejected: false },
      );
    }
  };

  if (signal?.aborted) {
    markRemainingCancelled(0, 'Đã dừng review trước khi gửi.', 'cancelled_before_send');
    return attachDisclosures(
      combinePlannedReview(freshPlan, outcomes, {
        provider: providerId,
        model: modelId,
        task,
        executionKey,
        invalidatedPreviousPlan,
      }),
      runDisclosures,
      reusedDisclosures,
    );
  }

  for (let i = 0; i < sanitizedPackets.length; i++) {
    const pkt = sanitizedPackets[i];
    const hash = pktHashes[i];

    if (signal?.aborted) {
      markRemainingCancelled(i, 'Đã dừng review.', 'cancelled_before_send');
      break;
    }

    const preCheck = await checkLivePlan();
    if (preCheck.unavailable) {
      liveStateUnavailable = true;
      liveStateError = preCheck.error;
      markRemainingCancelled(i, preCheck.error, 'live_state_unavailable');
      break;
    }
    if (preCheck.changed) {
      revokedMidRun = true;
      revokedNextPlan = preCheck.livePlan;
      markRemainingCancelled(i, 'Quyền hoặc phạm vi đã thay đổi trước khi gửi gói.', 'revoked_mid_run');
      break;
    }

    const cached = reusableByPart.get(pkt.part);
    if (cached) {
      const priorMatch = [...priorDisclosures]
        .reverse()
        .find(
          (d) =>
            d.planId === freshPlan.planId &&
            d.part === pkt.part &&
            d.packetHash === hash &&
            (d.providerState === 'called' || d.deliveryStatus === 'completed_valid'),
        );
      reusedDisclosures.push(
        priorMatch
          ? {
              ...priorMatch,
              files: priorMatch.files.map((f) => ({ ...f })),
              context: priorMatch.context.map((c) => ({ ...c, span: { ...c.span } })),
              reused: true,
            }
          : {
              planId: freshPlan.planId,
              provider: providerId,
              model: modelId,
              part: pkt.part,
              total: pkt.total,
              packetHash: hash,
              files: (pkt.files || []).map((f) => ({
                path: f.path,
                oldCount: f.old?.length || 0,
                currentCount: f.current?.length || 0,
              })),
              context: (pkt.context || []).map((c) => ({
                id: c.id,
                path: c.path,
                side: c.side,
                span: { ...c.span },
              })),
              providerState: 'called',
              providerCalled: true,
              providerDelivery: cached.deliveryStatus,
              deliveryStatus: cached.deliveryStatus,
              localServerRejected: false,
              errorCode: null,
              reused: true,
            },
      );
      pushOutcome(cached);
      continue;
    }

    const pktJson = JSON.stringify(pkt);
    runDisclosures.push({
      part: pkt.part,
      total: pkt.total,
      planId: freshPlan.planId,
      provider: providerId,
      model: modelId,
      packetHash: hash,
      files: (pkt.files || []).map((f) => ({
        path: f.path,
        oldCount: f.old?.length || 0,
        currentCount: f.current?.length || 0,
      })),
      context: (pkt.context || []).map((c) => ({
        id: c.id,
        path: c.path,
        side: c.side,
        span: { ...c.span },
      })),
      chars: pktJson.length,
      bytes: utf8ByteLength(pktJson),
      serverDispatched: true,
      providerState: 'pending',
      providerCalled: null,
      providerDelivery: 'pending',
      deliveryStatus: 'in_flight',
      localServerRejected: false,
      errorCode: null,
    });

    onPacketDispatch?.({
      part: pkt.part,
      total: pkt.total,
      packet: structuredClone(pkt),
      packetHash: hash,
      planId: freshPlan.planId,
      executionKey,
      provider: providerId,
      model: modelId,
    });

    let raw;
    try {
      raw = await sendPacket(providerId, modelId, structuredClone(pkt), {
        env,
        fetcher,
        signal,
        timeoutMs,
        maxPacketChars: freshPlan.limits.maxPacketChars,
        maxPayloadBytes: freshPlan.limits.maxPayloadBytes,
      });
    } catch (err) {
      const deliveryStatus = classifyTransportError(err, signal);
      const providerState =
        err?.providerState && ['not_called', 'called', 'unknown'].includes(err.providerState)
          ? err.providerState
          : deliveryStatus === 'not_sent' || deliveryStatus === 'cancelled_before_send'
            ? 'not_called'
            : deliveryStatus === 'transport_unknown' || deliveryStatus === 'aborted_in_flight'
              ? 'unknown'
              : err?.providerCalled === false
                ? 'not_called'
                : err?.providerCalled === true
                  ? 'called'
                  : 'unknown';
      const providerCalled =
        providerState === 'called' ? true : providerState === 'not_called' ? false : null;
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus,
          providerState,
          attempted: 0,
          valid: 0,
          rejected: 0,
          rejectedDetails: [],
          summary: '',
          impact: '',
          issues: [],
          error: sanitizeErrorMessage(err, env),
          errorCode: err?.code || deliveryStatus,
          reused: false,
          stalePlan: false,
          partMismatch: false,
        },
        {
          providerState,
          providerCalled,
          localServerRejected: Boolean(err?.localServerRejected || providerState === 'not_called'),
        },
      );

      const postErrCheck = await checkLivePlan();
      if (postErrCheck.unavailable) {
        liveStateUnavailable = true;
        liveStateError = postErrCheck.error;
        markRemainingCancelled(i + 1, postErrCheck.error, 'live_state_unavailable');
        break;
      }
      if (postErrCheck.changed) {
        revokedMidRun = true;
        revokedNextPlan = postErrCheck.livePlan;
        markRemainingCancelled(i + 1, 'Quyền hoặc phạm vi đã thay đổi giữa chừng.', 'revoked_mid_run');
        break;
      }

      if (deliveryStatus === 'aborted_in_flight' || signal?.aborted || !continueOnPacketError) {
        markRemainingCancelled(i + 1);
        break;
      }
      continue;
    }

    if (signal?.aborted) {
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus: 'aborted_in_flight',
          providerState: 'called',
          attempted: 0,
          valid: 0,
          rejected: 0,
          rejectedDetails: [],
          summary: '',
          impact: '',
          issues: [],
          error: 'Đã dừng review.',
          errorCode: 'aborted_in_flight',
          reused: false,
          stalePlan: false,
          partMismatch: false,
        },
        { providerState: 'called', providerCalled: true, localServerRejected: false },
      );
      const postAbortCheck = await checkLivePlan();
      if (postAbortCheck.unavailable) {
        liveStateUnavailable = true;
        liveStateError = postAbortCheck.error;
        markRemainingCancelled(i + 1, postAbortCheck.error, 'live_state_unavailable');
        break;
      }
      if (postAbortCheck.changed) {
        revokedMidRun = true;
        revokedNextPlan = postAbortCheck.livePlan;
      }
      markRemainingCancelled(i + 1);
      break;
    }

    const postCheck = await checkLivePlan();
    if (postCheck.unavailable) {
      liveStateUnavailable = true;
      liveStateError = postCheck.error;
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus: 'sent_no_valid_result',
          providerState: 'called',
          attempted: 0,
          valid: 0,
          rejected: 0,
          rejectedDetails: [],
          summary: '',
          impact: '',
          issues: [],
          error: postCheck.error,
          errorCode: 'live_state_unavailable',
          reused: false,
          stalePlan: false,
          partMismatch: false,
        },
        { providerState: 'called', providerCalled: true, localServerRejected: false },
      );
      markRemainingCancelled(i + 1, postCheck.error, 'live_state_unavailable');
      break;
    }
    if (postCheck.changed) {
      revokedMidRun = true;
      revokedNextPlan = postCheck.livePlan;
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus: 'sent_no_valid_result',
          providerState: 'called',
          attempted: 0,
          valid: 0,
          rejected: 0,
          rejectedDetails: [],
          summary: '',
          impact: '',
          issues: [],
          error: 'Quyền đã bị thu hồi khi gói đang xử lý.',
          errorCode: 'revoked_mid_run',
          reused: false,
          stalePlan: true,
          partMismatch: false,
        },
        { providerState: 'called', providerCalled: true, localServerRejected: false },
      );
      markRemainingCancelled(i + 1, 'Quyền đã bị thu hồi giữa chừng.', 'revoked_mid_run');
      break;
    }

    try {
      const verified = verifyPacketReview(raw, pkt, {
        expectedPlanId: freshPlan.planId,
        expectedPart: pkt.part,
        allPackets: sanitizedPackets,
      });
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus: verified.deliveryStatus,
          providerState: 'called',
          attempted: verified.attempted,
          valid: verified.valid,
          rejected: verified.rejected,
          rejectedDetails: verified.rejectedDetails,
          summary: verified.summary,
          impact: verified.impact,
          issues: verified.issues,
          error: verified.stalePlan
            ? 'Phản hồi thuộc planId cũ.'
            : verified.partMismatch
              ? 'Phản hồi lệch chỉ số gói.'
              : verified.allRejected
                ? 'Toàn bộ trích dẫn không khớp dữ liệu gói.'
                : null,
          errorCode: verified.stalePlan
            ? 'stale_plan'
            : verified.partMismatch
              ? 'cross_packet_citation'
              : verified.allRejected
                ? 'all_citations_rejected'
                : null,
          reused: false,
          stalePlan: verified.stalePlan,
          partMismatch: verified.partMismatch,
        },
        { providerState: 'called', providerCalled: true, localServerRejected: false },
      );
      if (verified.deliveryStatus !== 'completed_valid' && !continueOnPacketError) {
        markRemainingCancelled(i + 1);
        break;
      }
    } catch (err) {
      pushOutcome(
        {
          part: pkt.part,
          total: pkt.total,
          planId: freshPlan.planId,
          provider: providerId,
          model: modelId,
          packetHash: hash,
          deliveryStatus: 'sent_no_valid_result',
          providerState: 'called',
          attempted: 0,
          valid: 0,
          rejected: 0,
          rejectedDetails: [],
          summary: '',
          impact: '',
          issues: [],
          error: sanitizeErrorMessage(err, env),
          errorCode: err?.code || 'invalid_response',
          reused: false,
          stalePlan: false,
          partMismatch: false,
        },
        { providerState: 'called', providerCalled: true, localServerRejected: false },
      );
      if (!continueOnPacketError) {
        markRemainingCancelled(i + 1);
        break;
      }
    }
  }

  return attachDisclosures(
    combinePlannedReview(freshPlan, outcomes, {
      provider: providerId,
      model: modelId,
      task,
      executionKey,
      revokedMidRun,
      liveStateUnavailable,
      liveStateError,
      invalidatedPreviousPlan,
      nextPlan: revokedMidRun ? revokedNextPlan : null,
    }),
    runDisclosures,
    reusedDisclosures,
  );
}

export async function runPlannedReview(options = {}) {
  return executePlannedReview({ ...options, isRetry: false, previousResult: null });
}

export async function retryPlannedReview(previousResult, options = {}) {
  return executePlannedReview({ ...options, isRetry: true, previousResult });
}
