// RAM-only browser/Node-testable controller for DF-607 local coding agent UI (PLAN v4).
// Never reads or writes localStorage / sessionStorage.
import {
  AGENT_FIXTURE_ID,
  computeContextFingerprint,
  formatAgentDraftNote,
  normalizeAgentLocale,
} from '../src/agent-core.mjs';

function makeRunId() {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
    return 'run-' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return 'run-' + Math.random().toString(16).slice(2, 14) + Date.now().toString(16);
}

export function createAgentUiController({
  fetcher = (...args) => globalThis.fetch(...args),
  baseUrl = '',
  sameOrigin = true,
  pairingCode = '',
  initialLocale = 'en',
  initialSource = 'fixture',
  onChange = null,
} = {}) {
  const state = {
    agentSessionId: null,
    contextEpoch: 1,
    sourceKind: initialSource,
    fixtureId: AGENT_FIXTURE_ID,
    headRef: 'feat/checkout-coupon',
    selectedPaths: [],
    excludedPaths: [],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: normalizeAgentLocale(initialLocale),
    agentId: 'claude',
    status: null,
    checking: false,
    previewing: false,
    running: false,
    confirmed: false,
    activeConfirmToken: null,
    previewData: null,
    inFlightRunId: null,
    lastResult: null,
    errorCode: null,
    errorMessage: null,
    contextSyncError: false,
    runSeq: 0,
    cancelledRunIds: new Set(),
    privateTainted: initialSource === 'github_private',
  };

  function emit() {
    onChange?.(getSnapshot());
  }

  function currentFingerprint() {
    return computeContextFingerprint({
      sourceKind: state.sourceKind,
      fixtureId: state.sourceKind === 'fixture' ? state.fixtureId : '',
      headRef: state.headRef,
      selectedPaths: state.selectedPaths,
      excludedPaths: state.excludedPaths,
      approvedContextIds: state.approvedContextIds,
      presetQuestionId: state.presetQuestionId,
      locale: state.locale,
      agentId: state.agentId,
    });
  }

  async function postJson(path, body, signal = undefined) {
    if (!sameOrigin && !pairingCode) {
      const err = new Error('Local bridge pairing required.');
      err.code = 'pairing_required';
      err.status = 403;
      throw err;
    }
    let res;
    try {
      res = await fetcher(baseUrl + path, {
        method: 'POST',
        signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: {
          'Content-Type': 'application/json',
          'X-DiffFox': sameOrigin ? 'local' : pairingCode,
        },
        body: JSON.stringify(body || {}),
      });
    } catch {
      const err = new Error('Could not reach local DiffFox bridge.');
      err.code = 'local_connection_error';
      err.status = 0;
      throw err;
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.code = data?.code || 'agent_runtime_error';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function getSnapshot() {
    return {
      agentSessionId: state.agentSessionId,
      contextEpoch: state.contextEpoch,
      contextFingerprint: currentFingerprint(),
      sourceKind: state.sourceKind,
      fixtureId: state.fixtureId,
      headRef: state.headRef,
      selectedPaths: [...state.selectedPaths],
      excludedPaths: [...state.excludedPaths],
      approvedContextIds: [...state.approvedContextIds],
      presetQuestionId: state.presetQuestionId,
      locale: state.locale,
      agentId: state.agentId,
      status: state.status,
      checking: state.checking,
      previewing: state.previewing,
      running: state.running,
      confirmed: state.confirmed,
      hasActiveToken: Boolean(state.activeConfirmToken),
      previewData: state.previewData,
      inFlightRunId: state.inFlightRunId,
      lastResult: state.lastResult,
      errorCode: state.errorCode,
      errorMessage: state.errorMessage,
      contextSyncError: state.contextSyncError,
      privateTainted: state.privateTainted,
      canUseDraft: Boolean(
        state.lastResult &&
          !state.lastResult.stale &&
          !state.lastResult.cancelled &&
          state.lastResult.verified?.ok,
      ),
      canRunNow: Boolean(
        !state.privateTainted &&
          state.sourceKind === 'fixture' &&
          state.confirmed &&
          state.activeConfirmToken &&
          state.previewData &&
          state.previewData.canRun &&
          !state.running,
      ),
    };
  }

  async function initSession() {
    if (state.agentSessionId) return state.agentSessionId;
    const data = await postJson('/api/agent/session', {});
    state.agentSessionId = data.agentSessionId;
    state.contextEpoch = Number.isInteger(data.contextEpoch) ? data.contextEpoch : 1;
    emit();
    return state.agentSessionId;
  }

  async function checkAgent(checkBinary = true) {
    state.checking = true;
    state.errorCode = null;
    state.errorMessage = null;
    emit();
    try {
      await initSession();
      const data = await postJson('/api/agent/status', {
        agentSessionId: state.agentSessionId,
        checkBinary,
      });
      state.status = data;
      if (data?.fixture?.paths && state.selectedPaths.length === 0) {
        state.selectedPaths = data.fixture.paths.filter((p) => !state.excludedPaths.includes(p));
      }
      if (data?.fixture?.headRef) {
        state.headRef = data.fixture.headRef;
      }
      return data;
    } catch (err) {
      state.errorCode = err?.code || 'agent_runtime_error';
      state.errorMessage = err?.message || '';
      return null;
    } finally {
      state.checking = false;
      emit();
    }
  }

  // Layer 1 (AC7 / AC25a): synchronously revoke RAM confirm token, lock send, mark result Stale,
  // and send best-effort /cancel + /context. Even if /context fails/500/timeouts, UI stays hard-locked.
  function onContextChanged(patch = {}) {
    const prevRunId = state.inFlightRunId;
    if (patch.sourceKind !== undefined) {
      state.sourceKind = patch.sourceKind;
      if (patch.sourceKind === 'github_private') state.privateTainted = true;
    }
    if (patch.headRef !== undefined) state.headRef = patch.headRef;
    if (Array.isArray(patch.selectedPaths)) state.selectedPaths = [...patch.selectedPaths];
    if (Array.isArray(patch.excludedPaths)) state.excludedPaths = [...patch.excludedPaths];
    if (Array.isArray(patch.approvedContextIds)) state.approvedContextIds = [...patch.approvedContextIds];
    if (patch.presetQuestionId !== undefined) state.presetQuestionId = patch.presetQuestionId;
    if (patch.locale !== undefined) state.locale = normalizeAgentLocale(patch.locale);
    if (patch.agentId !== undefined) state.agentId = patch.agentId;
    if (patch.privateTainted === true) state.privateTainted = true;

    // Synchronous hard lock before any async network call.
    state.activeConfirmToken = null;
    state.confirmed = false;
    state.previewData = null;
    state.errorCode = null;
    state.errorMessage = null;
    state.runSeq += 1;
    if (state.lastResult) {
      state.lastResult = { ...state.lastResult, stale: true };
    }
    if (prevRunId) {
      state.cancelledRunIds.add(prevRunId);
      state.inFlightRunId = null;
      state.running = false;
    }
    const nextFp = currentFingerprint();
    const sessionId = state.agentSessionId;
    emit();

    const pending = [];
    if (sessionId && prevRunId) {
      pending.push(
        postJson('/api/agent/cancel', { agentSessionId: sessionId, runId: prevRunId }).catch(() => null),
      );
    }
    if (sessionId) {
      pending.push(
        postJson('/api/agent/context', {
          agentSessionId: sessionId,
          sourceKind: state.sourceKind,
          contextFingerprint: nextFp,
          privateTainted: state.privateTainted,
        })
          .then((res) => {
            if (Number.isInteger(res?.contextEpoch)) {
              state.contextEpoch = Math.max(state.contextEpoch, res.contextEpoch);
            }
            state.contextSyncError = false;
            emit();
            return res;
          })
          .catch(() => {
            // Keep UI hard-locked even when /context fails, times out, or returns 500.
            state.activeConfirmToken = null;
            state.confirmed = false;
            state.previewData = null;
            state.contextSyncError = true;
            emit();
            return null;
          }),
      );
    }
    return Promise.all(pending);
  }

  function setConfirmed(value) {
    if (!state.activeConfirmToken || !state.previewData || !state.previewData.canRun) {
      state.confirmed = false;
    } else {
      state.confirmed = Boolean(value);
    }
    emit();
    return state.confirmed;
  }

  async function preview() {
    state.errorCode = null;
    state.errorMessage = null;
    state.confirmed = false;
    state.activeConfirmToken = null;
    state.previewData = null;
    if (state.privateTainted) {
      state.errorCode = 'private_content_blocked';
      emit();
      return null;
    }
    if (state.sourceKind !== 'fixture') {
      state.errorCode = 'source_not_allowed';
      emit();
      return null;
    }
    state.previewing = true;
    emit();
    const fpAtStart = currentFingerprint();
    try {
      await initSession();
      const data = await postJson('/api/agent/preview', {
        agentSessionId: state.agentSessionId,
        sourceRef: { kind: 'fixture', fixtureId: state.fixtureId },
        selectedPaths: state.selectedPaths,
        excludedPaths: state.excludedPaths,
        approvedContextIds: state.approvedContextIds,
        presetQuestionId: state.presetQuestionId,
        locale: state.locale,
        agentId: state.agentId,
      });
      // Discard preview if context shifted while waiting.
      if (currentFingerprint() !== fpAtStart) {
        return null;
      }
      state.contextEpoch = Number.isInteger(data.contextEpoch) ? data.contextEpoch : state.contextEpoch;
      state.previewData = data;
      state.activeConfirmToken = data.confirmToken;
      state.confirmed = false;
      return data;
    } catch (err) {
      state.errorCode = err?.code || 'agent_runtime_error';
      state.errorMessage = err?.message || '';
      return null;
    } finally {
      state.previewing = false;
      emit();
    }
  }

  async function run() {
    // Hard synchronous client guard (0 POST /api/agent/run if missing confirmation or token).
    if (
      state.privateTainted ||
      state.sourceKind !== 'fixture' ||
      !state.confirmed ||
      !state.activeConfirmToken ||
      !state.previewData ||
      !state.previewData.canRun ||
      state.running
    ) {
      return null;
    }

    const token = state.activeConfirmToken;
    const expectedEpoch = state.previewData.contextEpoch;
    const expectedFp = state.previewData.contextFingerprint;
    const expectedBundle = state.previewData.bundleHash;
    const runId = makeRunId();
    const mySeq = ++state.runSeq;

    // Single-use token cleared synchronously before dispatching request.
    state.activeConfirmToken = null;
    state.confirmed = false;
    state.running = true;
    state.inFlightRunId = runId;
    state.errorCode = null;
    state.errorMessage = null;
    emit();

    try {
      const data = await postJson('/api/agent/run', {
        agentSessionId: state.agentSessionId,
        confirmToken: token,
        runId,
        expectedContextFingerprint: expectedFp,
        expectedContextEpoch: expectedEpoch,
      });
      // Discard late output if cancelled or context changed during execution.
      if (
        state.runSeq !== mySeq ||
        state.cancelledRunIds.has(runId) ||
        !data?.ok ||
        data.bundleHash !== expectedBundle ||
        currentFingerprint() !== expectedFp
      ) {
        return null;
      }
      state.lastResult = {
        runId: data.runId,
        bundleHash: data.bundleHash,
        contextFingerprint: data.contextFingerprint,
        contextEpoch: data.contextEpoch,
        mode: data.mode,
        verified: data.verified,
        stale: false,
        cancelled: false,
      };
      return state.lastResult;
    } catch (err) {
      if (state.runSeq === mySeq && !state.cancelledRunIds.has(runId)) {
        state.errorCode = err?.code || 'agent_runtime_error';
        state.errorMessage = err?.message || '';
      }
      return null;
    } finally {
      if (state.inFlightRunId === runId) {
        state.inFlightRunId = null;
        state.running = false;
      }
      emit();
    }
  }

  async function cancel() {
    const runId = state.inFlightRunId;
    state.runSeq += 1;
    state.activeConfirmToken = null;
    state.confirmed = false;
    if (runId) {
      state.cancelledRunIds.add(runId);
      state.inFlightRunId = null;
      state.running = false;
      state.lastResult = null;
      state.errorCode = 'user_cancelled';
      emit();
      if (state.agentSessionId) {
        try {
          await postJson('/api/agent/cancel', {
            agentSessionId: state.agentSessionId,
            runId,
          });
        } catch {
          // Local cancel state stays active.
        }
      }
      return true;
    }
    emit();
    return false;
  }

  function dismissResult() {
    state.lastResult = null;
    state.errorCode = null;
    state.errorMessage = null;
    emit();
  }

  function buildDraftNote(lang = state.locale) {
    if (!state.lastResult || state.lastResult.stale || state.lastResult.cancelled || !state.lastResult.verified?.ok) {
      return '';
    }
    return formatAgentDraftNote(state.lastResult.verified, lang);
  }

  return {
    initSession,
    checkAgent,
    onContextChanged,
    setConfirmed,
    preview,
    run,
    cancel,
    dismissResult,
    buildDraftNote,
    getSnapshot,
    getCurrentFingerprint: currentFingerprint,
  };
}
