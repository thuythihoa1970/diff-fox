import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';

import { analyze } from '../src/analyze.mjs';
import { sha256Hex16, utf8ByteLength } from '../src/shared.mjs';
import { computeTaskVersion, planReview } from '../src/plan.mjs';
import { combinePlannedReview, instructions } from '../src/ai.mjs';
import {
  ALLOWED_PACKET_KEYS,
  formatPromptForPacket,
  makeExecutionKey,
  sanitizeOutgoingPacket,
} from '../src/run-core.mjs';
import { server } from '../src/server.mjs';
import {
  classifyRunOutcome,
  createAiSessionState,
  resolveCitationTarget,
} from '../web/ai-state.js';
import {
  aiResult,
  createLocalApiTransport,
  renderPlanSummaryHtml,
  renderRevokeControlsHtml,
  renderSentDisclosureHtml,
} from '../web/ai.js';
import {
  MASKED_CODE_SPECIFIER,
  MASKED_NAME,
  MASKED_NOTE,
  MASKED_PATH,
  buildFlowContextIndex,
  captureReturnAnchor,
  clampScrollPosition,
  formatRowNoteState,
  isRectInsideContainer,
  maskExcludedCode,
  maskExcludedImportsInLine,
  renderFlowStatusHtml,
  resolveReturnTarget,
} from '../web/flow-state.js';
import { mergeRevokedScope } from '../src/session.mjs';
import { CANARIES, leakAndExclusion, roundingPair, sameLineAccessors, wideCallers100 } from '../fixtures/context.mjs';
import { meta } from '../fixtures/review.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

function makeDeferred() {
  let resolveFn, rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeValidReplyForPacket(pkt, extra = {}) {
  const firstFile = pkt.files?.[0];
  const firstCtx = pkt.context?.[0];
  let finding = null;
  if (firstFile && firstFile.current?.length) {
    const row = firstFile.current.find(([, txt]) => txt.trim()) || firstFile.current[0];
    finding = {
      severity: 'medium',
      requirement: 1,
      path: firstFile.path,
      side: 'current',
      line: row[0],
      quote: row[1].trim(),
      title: `Kiểm tra ${firstFile.path} phần ${pkt.part}`,
      why: 'Đối chiếu thay đổi với tiêu chí.',
      fix: 'Giữ kiểm tra biên.',
      test: 'Thêm test đơn vị cho nhánh mới.',
    };
  } else if (firstCtx && firstCtx.lines?.length) {
    const row = firstCtx.lines[0];
    const side = firstCtx.side === 'both' ? 'current' : firstCtx.side;
    finding = {
      severity: 'medium',
      requirement: 1,
      path: firstCtx.path,
      side,
      line: row[0],
      quote: row[1].trim(),
      snippetId: firstCtx.sourceRefs?.find((r) => r.side === side)?.snippetId || firstCtx.id,
      nodeId: firstCtx.nodeId,
      title: `Kiểm tra ngữ cảnh ${firstCtx.symbol}`,
      why: 'Kiểm tra hàm gọi sau thay đổi.',
      fix: 'Bổ sung assert cho caller.',
      test: 'Chạy regression test.',
    };
  }
  return JSON.stringify({
    summary: `Tóm tắt phần ${pkt.part}/${pkt.total}`,
    impact: `Ảnh hưởng phần ${pkt.part}/${pkt.total}`,
    findings: finding ? [finding] : [],
    ...extra,
  });
}

function makeTwoPacketReport() {
  const task = 'Kiểm tra tách 2 gói và thu hồi in-flight.';
  const baseFiles = new Map([
    ['a.ts', 'export function fnA(x: number) { return x; }'],
    ['b.ts', 'export function fnB(x: number) { return x; }'],
  ]);
  const headFiles = new Map([
    ['a.ts', 'export function fnA(x: number) {\n  // MARKER_A\n  return x + 1;\n}'],
    ['b.ts', 'export function fnB(x: number) {\n  // MARKER_B\n  return x + 2;\n}'],
  ]);
  const report = analyze(baseFiles, headFiles, { ...meta, task });
  const single = planReview(report, task, { changedPaths: ['a.ts'] });
  const oneChars = JSON.stringify(single.packets[0]).length;
  const limits = {
    maxPacketChars: oneChars + 25,
    maxPayloadBytes: oneChars + 200,
    maxRequests: 5,
  };
  return { report, task, limits };
}

async function dispatchHttp(httpServer, { method = 'POST', url = '/api/ai', headers = {}, body }) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(payload, 'utf8')]);
  req.url = url;
  req.method = method;
  req.socket = { localPort: 4173 };
  req.headers = {
    host: '127.0.0.1:4173',
    origin: 'http://127.0.0.1:4173',
    'content-type': 'application/json',
    'x-difffox': 'local',
    ...headers,
  };

  const res = new EventEmitter();
  const resHeaders = {};
  res.writableEnded = false;
  res.destroyed = false;
  res.statusCode = 200;
  res.setHeader = (k, v) => {
    resHeaders[k.toLowerCase()] = v;
  };
  let rawBody = '';
  const done = new Promise((resolveDone) => {
    res.writeHead = (status, hdrs = {}) => {
      res.statusCode = status;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[k.toLowerCase()] = v;
      }
      return res;
    };
    res.end = (chunk = '') => {
      if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      res.writableEnded = true;
      res.emit('close');
      resolveDone();
    };
  });

  httpServer.emit('request', req, res);
  await done;
  return {
    status: res.statusCode,
    headers: resHeaders,
    text: rawBody,
    json: () => JSON.parse(rawBody),
  };
}

test('DF-506.1 · pure SHA-256/UTF-8 parity with node:crypto and strict browser isolation', () => {
  const samples = [
    '',
    'a',
    'abc',
    'Kiểm tra tiếng Việt có dấu 🚀✨',
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(63),
    'x'.repeat(64),
    'x'.repeat(65),
    'y'.repeat(128),
    JSON.stringify({ a: 1, b: ['đoạn mã', '🎉'] }),
  ];
  for (const s of samples) {
    const expectedHash = createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
    assert.equal(sha256Hex16(s), expectedHash);
    assert.equal(utf8ByteLength(s), Buffer.byteLength(s, 'utf8'));
  }

  for (const rel of ['src/context.mjs', 'src/plan.mjs', 'src/run-core.mjs', 'web/ai-state.js']) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.equal(/node:crypto|providers\.mjs|server\.mjs|from ['"]typescript['"]/.test(src), false, rel);
    assert.equal(/\bBuffer\.byteLength\b|\bprocess\.env\b/.test(src), false, rel);
  }
  const webAiSrc = readFileSync(resolve(ROOT, 'web/ai.js'), 'utf8');
  assert.equal(/from ['"]\.\.\/src\/ai\.mjs['"]/.test(webAiSrc), false);
});

test('DF-506.2 · separates changed files vs additional context with 0 auto-approvals on roundingPair & sameLineAccessors', () => {
  const rp = roundingPair();
  const sessionRp = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });

  const fileRows = sessionRp.getChangedFileRows();
  const ctxRows = sessionRp.getContextRows();
  assert.equal(fileRows.some((f) => f.path === 'pricing.ts' && f.selected), true);
  assert.equal(ctxRows.length > 0, true);
  assert.equal(ctxRows.every((c) => c.selected === false), true);
  assert.equal(sessionRp.getState().approvedContexts.length, 0);

  for (const row of ctxRows) {
    assert.ok(row.path);
    assert.ok(row.side === 'old' || row.side === 'current');
    assert.match(row.lineRange, /^L\d+-L\d+$/);
    assert.equal(row.planStatus, 'omitted');
    assert.equal(row.reason, 'not_approved');
    assert.ok(row.reasonLabel);
  }

  // sameLineAccessors: getter and setter share line 2; approving getter current leaves setter & old omitted.
  const sla = sameLineAccessors();
  const sessionSla = createAiSessionState({
    report: sla.report,
    task: sla.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  const slaCtx = sessionSla.getContextRows();
  assert.equal(slaCtx.every((c) => c.selected === false), true);
  const getterCur = slaCtx.find((c) => c.nodeId === 'billing.ts::A.price' && c.side === 'current');
  assert.ok(getterCur);
  sessionSla.toggleContextSnippet(getterCur.id, true);

  const afterApprove = sessionSla.getContextRows();
  const getterCurAfter = afterApprove.find((c) => c.id === getterCur.id);
  const setterCurAfter = afterApprove.find(
    (c) => c.nodeId === 'billing.ts::A.price@2' && c.side === 'current',
  );
  assert.equal(getterCurAfter.planStatus, 'planned');
  assert.equal(setterCurAfter.planStatus, 'omitted');
  assert.equal(setterCurAfter.reason, 'not_approved');

  // excludedPaths always wins over changedPaths
  sessionSla.toggleExcludedPath('pricing.ts', true);
  const pricingRow = sessionSla.getChangedFileRows().find((f) => f.path === 'pricing.ts');
  assert.equal(pricingRow.selected, false);
  assert.equal(pricingRow.excluded, true);
  assert.equal(pricingRow.reason, 'excluded_path');
});

test('DF-506.3 · offline 0 network, unified Preview/Manual/Copy/API payloads, manual invalidation & executionKey lock', async (t) => {
  const originalFetch = globalThis.fetch;
  let realFetchCalls = 0;
  globalThis.fetch = async () => {
    realFetchCalls++;
    throw new Error('Network call forbidden during offline planning');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const rp = roundingPair();
  const session = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });

  // Approve renewPlan current in preview, switch to manual, deselect renewPlan, copy again -> matches API packet
  const renewCur = session
    .getContextRows()
    .find((c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current');
  assert.ok(renewCur);
  session.toggleContextSnippet(renewCur.id, true);
  const oldPlanId = session.getState().plan.planId;
  const oldPacket = session.getSanitizedPackets()[0];
  const oldPrompt = session.getPromptForPart(0);
  session.markManualCopied(0);
  assert.equal(
    oldPrompt,
    formatPromptForPacket(oldPacket, session.getState().plan.limits, { planId: oldPlanId }),
  );
  assert.equal(oldPrompt.includes(oldPlanId), true);
  assert.equal(oldPrompt.includes('"part":1'), true);

  // Deselect context -> old manual prompt invalidated; new prompt matches new API packet exactly
  session.toggleContextSnippet(renewCur.id, false);
  const newPlanId = session.getState().plan.planId;
  assert.notEqual(newPlanId, oldPlanId);
  assert.equal(session.getState().invalidatedManualPlanId, oldPlanId);
  assert.equal(session.getState().manualImportedCount, 0);
  const newPacket = session.getSanitizedPackets()[0];
  const newPrompt = session.getPromptForPart(0);
  assert.equal(
    newPrompt,
    formatPromptForPacket(newPacket, session.getState().plan.limits, { planId: newPlanId }),
  );
  assert.equal(newPrompt.includes(newPlanId), true);
  assert.equal(newPrompt.endsWith('\n\n' + JSON.stringify(newPacket)), true);
  assert.equal(newPrompt.startsWith(instructions), true);
  assert.deepEqual(Object.keys(newPacket).sort(), [...ALLOWED_PACKET_KEYS].sort());
  assert.equal(newPacket.context.length, 0);

  // Strict manual rejection: missing or null planId/part MUST fail even with empty findings or matching A citations
  const pricingOnlyFinding = JSON.parse(makeValidReplyForPacket(newPacket)).findings[0];
  const missingBothWithFinding = JSON.stringify({
    summary: 'Old A+B summary',
    impact: 'Old A+B impact',
    findings: [pricingOnlyFinding],
  });
  const missingBothEmptyFindings = JSON.stringify({
    summary: 'Old A+B summary',
    impact: 'Old A+B impact',
    findings: [],
  });
  assert.throws(() => session.importManualPart(0, missingBothWithFinding), /stale_plan/);
  assert.throws(() => session.importManualPart(0, missingBothEmptyFindings), /stale_plan/);

  // Null / old planId with valid part -> stale_plan (even with findings: [])
  assert.throws(
    () =>
      session.importManualPart(
        0,
        JSON.stringify({ planId: null, part: 1, summary: 'S', impact: 'I', findings: [] }),
      ),
    /stale_plan/,
  );
  assert.throws(
    () => session.importManualPart(0, makeValidReplyForPacket(oldPacket, { planId: oldPlanId, part: 1 })),
    /stale_plan/,
  );
  assert.throws(
    () =>
      session.importManualPart(
        0,
        JSON.stringify({ planId: oldPlanId, part: 1, summary: 'S', impact: 'I', findings: [] }),
      ),
    /stale_plan/,
  );

  // Valid planId with missing, null, or mismatched part -> cross_packet_citation (even with findings: [])
  assert.throws(
    () =>
      session.importManualPart(
        0,
        JSON.stringify({ planId: newPlanId, summary: 'S', impact: 'I', findings: [] }),
      ),
    /cross_packet_citation/,
  );
  assert.throws(
    () =>
      session.importManualPart(
        0,
        JSON.stringify({ planId: newPlanId, part: null, summary: 'S', impact: 'I', findings: [] }),
      ),
    /cross_packet_citation/,
  );
  assert.throws(
    () => session.importManualPart(0, makeValidReplyForPacket(newPacket, { planId: newPlanId, part: 2 })),
    /cross_packet_citation/,
  );

  // Ungrounded citation from revoked scope (even with newPlanId and part: 1) is rejected
  assert.throws(
    () =>
      session.importManualPart(
        0,
        JSON.stringify({
          planId: newPlanId,
          part: 1,
          summary: 'Old',
          impact: 'Old',
          findings: [
            {
              severity: 'high',
              requirement: 1,
              path: 'billing.ts',
              side: 'current',
              line: 3,
              quote: 'const raw = calculateTotal(x);',
              title: 'Revoked context',
              why: 'Old scope',
              fix: 'Fix',
              test: 'Test',
            },
          ],
        }),
      ),
    /path_not_in_packet|all_citations_rejected/,
  );

  // Valid manual import requires BOTH exact planId and part -> sets deliveryStatus = 'imported_manual'
  session.importManualPart(0, makeValidReplyForPacket(newPacket, { planId: newPlanId, part: 1 }));
  const manualCombined = session.finalizeManualReview();
  assert.equal(manualCombined.runStatus, 'completed');
  assert.equal(manualCombined.deliveryStatus, 'imported_manual');
  assert.equal(manualCombined.manual, true);

  // executionKey lock: changing model or provider with identical planId invalidates confirmation and blocks (0 calls)
  const confirmedPlanId = session.getState().plan.planId;
  session.confirmCurrentPlan();
  assert.equal(session.isConfirmed(), true);

  let transportCalls = 0;
  const mockTransport = async () => {
    transportCalls++;
    return makeValidReplyForPacket(newPacket);
  };

  session.setModel('gpt-5.4');
  assert.equal(session.getState().plan.planId, confirmedPlanId);
  assert.equal(session.isConfirmed(), false);
  const blockedModel = await session.runApiReview({ transport: mockTransport });
  assert.equal(blockedModel.runStatus, 'blocked');
  assert.equal(blockedModel.blockReason, 'plan_confirmation_required');
  assert.equal(transportCalls, 0);

  session.confirmCurrentPlan();
  session.setProvider('anthropic', 'claude-sonnet-5-5');
  assert.equal(session.getState().plan.planId, confirmedPlanId);
  assert.equal(session.isConfirmed(), false);
  const blockedProvider = await session.runApiReview({ transport: mockTransport });
  assert.equal(blockedProvider.runStatus, 'blocked');
  assert.equal(blockedProvider.blockReason, 'plan_confirmation_required');
  assert.equal(transportCalls, 0);

  // Reconfirming sends exactly 1 call with locked executionKey
  session.confirmCurrentPlan();
  const okRun = await session.runApiReview({ transport: mockTransport });
  assert.equal(okRun.runStatus, 'completed');
  assert.equal(okRun.executionKey, makeExecutionKey(confirmedPlanId, 'anthropic', 'claude-sonnet-5-5'));
  assert.equal(transportCalls, 1);
  assert.equal(realFetchCalls, 0);
});

test('DF-506.4 · mid-run in-flight revocation blocks Packet 2, isolates late reply from Run 2, and strips 7 CANARIES on retry', async () => {
  const { report, task, limits } = makeTwoPacketReport();
  const session = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits,
  });
  assert.equal(session.getSanitizedPackets().length, 2);
  session.confirmCurrentPlan();

  const p1Deferred = makeDeferred();
  const p1Dispatched = makeDeferred();
  const sentPayloadsRun1 = [];
  const run1Promise = session.runApiReview({
    transport: async (_p, _m, pkt) => {
      sentPayloadsRun1.push(pkt);
      if (pkt.part === 1) {
        p1Dispatched.resolve();
        return await p1Deferred.promise;
      }
      return makeValidReplyForPacket(pkt);
    },
  });

  // Wait until Packet 1 is in-flight, verify disclosure immediately shows Packet 1
  await p1Dispatched.promise;
  assert.equal(sentPayloadsRun1.length, 1);
  assert.equal(session.getSentDisclosure().length, 1);
  assert.equal(session.getSentDisclosure()[0].part, 1);

  // Revoke b.ts while Packet 1 is still in-flight, confirm & complete Run 2 BEFORE Run 1 settles
  session.toggleChangedFile('b.ts', false);
  const plan2Id = session.getState().plan.planId;
  session.confirmCurrentPlan();
  const run2Payloads = [];
  const run2Result = await session.runApiReview({
    transport: async (_p, _m, pkt) => {
      run2Payloads.push(JSON.stringify(pkt));
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(run2Result.runStatus, 'completed');
  assert.equal(run2Result.planId, plan2Id);
  assert.equal(run2Payloads.length, 1);
  assert.equal(run2Payloads[0].includes('b.ts'), false);

  // Resolve Run 1 Packet 1 late: Packet 2 must NOT be sent, issues must be [], and Run 2 lastResult must NOT be overwritten
  p1Deferred.resolve(makeValidReplyForPacket(sentPayloadsRun1[0]));
  const run1Result = await run1Promise;
  assert.equal(sentPayloadsRun1.length, 1);
  assert.equal(run1Result.runStatus, 'cancelled');
  assert.equal(run1Result.revokedMidRun, true);
  assert.equal(run1Result.issues.length, 0);
  assert.equal(run1Result.partOutcomes[0].stalePlan, true);
  assert.equal(run1Result.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
  assert.equal(run1Result.staleRunIgnored, true);
  assert.equal(run1Result.sentDisclosure.length, 1);
  assert.equal(run1Result.sentDisclosure[0].part, 1);
  assert.equal(session.getState().lastResult.planId, plan2Id);

  // Also test leakAndExclusion with 7 CANARIES: retry after narrowing excludes revoked file/context & 0/7 CANARIES
  const leak = leakAndExclusion();
  const leakReport = {
    ...leak.report,
    notes: leak.privateNotes,
    metadata: { ...leak.report.metadata, skipped: [CANARIES.excludedPath] },
  };
  const leakSession = createAiSessionState({
    report: leakReport,
    task: leak.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  for (const ex of leak.excludedPaths) {
    leakSession.toggleExcludedPath(ex, true);
  }
  const selectableCtx = leakSession.getContextRows().find((c) => c.selectable);
  assert.ok(selectableCtx);
  leakSession.toggleContextSnippet(selectableCtx.id, true);
  const initialLeakPkt = leakSession.getSanitizedPackets()[0];
  assert.equal(JSON.stringify(initialLeakPkt).includes(selectableCtx.path), true);

  const leakP1 = makeDeferred();
  const leakP1Dispatched = makeDeferred();
  let leakCalls = 0;
  leakSession.confirmCurrentPlan();
  const leakRunPromise = leakSession.runApiReview({
    transport: async (_p, _m, pkt) => {
      leakCalls++;
      if (pkt.part === 1) {
        leakP1Dispatched.resolve();
        return await leakP1.promise;
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  await leakP1Dispatched.promise;
  leakSession.clearApprovedContexts();
  leakP1.resolve(makeValidReplyForPacket(initialLeakPkt));
  const leakCancelled = await leakRunPromise;
  assert.equal(leakCalls, 1);
  assert.equal(leakCancelled.runStatus, 'cancelled');
  assert.equal(leakCancelled.revokedMidRun, true);

  // Reconfirm narrowed plan and run fresh -> 0 deselected markers and 0/7 CANARIES
  leakSession.confirmCurrentPlan();
  const cleanPayloads = [];
  const cleanDone = await leakSession.runApiReview({
    transport: async (_p, _m, pkt) => {
      cleanPayloads.push(JSON.stringify(pkt));
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(cleanDone.runStatus, 'completed');
  const joined = cleanPayloads.join('\n');
  assert.equal(joined.includes('private/caller.ts'), false);
  for (const canary of Object.values(CANARIES)) {
    assert.equal(joined.includes(canary), false);
  }
});

test('DF-506.5 · citation navigation targets exact (path, side, line), rejects missing/bad citations, and distinguishes 4+1 run statuses', () => {
  const rp = roundingPair();
  // Valid old-side citation on pricing.ts
  const navOld = resolveCitationTarget(rp.direct, {
    file: 'pricing.ts',
    side: 'old',
    line: 3,
    quote: 'Math.round',
  });
  assert.equal(navOld.ok, true);
  assert.equal(navOld.side, 'old');
  assert.equal(navOld.line, 3);
  assert.equal(navOld.path, 'pricing.ts');

  // sameLineAccessors: getter vs setter on same line
  const sla = sameLineAccessors();
  const navGetter = resolveCitationTarget(sla.report, {
    file: 'billing.ts',
    node: 'billing.ts::A.price',
    side: 'current',
    line: 2,
    quote: 'get price()',
  });
  assert.equal(navGetter.ok, true);
  assert.equal(navGetter.nodeId, 'billing.ts::A.price');
  assert.equal(navGetter.line, 2);

  // Getter nodeId with setter quote -> fail closed (no jumping to setter!)
  const navWrongQuote = resolveCitationTarget(sla.report, {
    file: 'billing.ts',
    node: 'billing.ts::A.price',
    side: 'current',
    line: 2,
    quote: 'set price(',
  });
  assert.equal(navWrongQuote.ok, false);
  assert.equal(navWrongQuote.reason, 'quote_mismatch');

  // Ambiguous same-line citation without nodeId -> fail closed
  const navAmbiguous = resolveCitationTarget(sla.report, {
    file: 'billing.ts',
    side: 'current',
    line: 2,
    quote: 'price',
  });
  assert.equal(navAmbiguous.ok, false);
  assert.equal(navAmbiguous.reason, 'ambiguous_target');

  // Missing source file
  const navMissing = resolveCitationTarget(rp.direct, {
    file: 'ghost.ts',
    side: 'current',
    line: 1,
    quote: 'anything',
  });
  assert.equal(navMissing.ok, false);
  assert.equal(navMissing.reason, 'missing_source');

  // Missing side on single-side node
  const navMissingSide = resolveCitationTarget(rp.direct, {
    file: 'pricing.ts',
    node: 'pricing.ts::calculateTotal',
    side: 'old',
    line: 99,
    quote: 'return',
  });
  assert.equal(navMissingSide.ok, false);
  assert.equal(navMissingSide.reason, 'line_out_of_bounds');

  // Distinguish 4+1 run statuses via classifyRunOutcome & aiResult HTML
  const basePlan = planReview(rp.direct, rp.task, { changedPaths: ['pricing.ts'] });
  const pkt = basePlan.packets[0];
  const fullAi = combinePlannedReview(
    planReview(rp.direct, rp.task, {
      changedPaths: ['pricing.ts'],
      approvedContexts: rp.direct.nodes
        .filter((n) => n.path !== 'pricing.ts' && n.kind !== 'module')
        .flatMap((n) =>
          ['old', 'current']
            .filter((s) => n[s])
            .map((s) => ({
              id: `${n.id}#${s}:L${n[s].line}-L${n[s].line + n[s].code.split('\n').length - 1}`,
              nodeId: n.id,
              path: n.path,
              side: s,
              span: {
                startLine: n[s].line,
                endLine: n[s].line + n[s].code.split('\n').length - 1,
                startCol: null,
                endCol: null,
                excerptMode: 'node_code',
              },
              sourceVersion: rp.direct.metadata[s === 'old' ? 'baseSha' : 'headSha'],
              contentHash: 'sha256:' + sha256Hex16(n[s].code),
              taskVersion: computeTaskVersion(rp.task),
            })),
        ),
    }),
    [],
    { provider: 'openai', model: 'gpt-5.4-mini', task: rp.task },
  );
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'completed', allPacketsValid: true, complete: true, hasPartialScope: false }).label, 'Hoàn tất đầy đủ');
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'completed', allPacketsValid: true, complete: false, hasPartialScope: true }).label, 'Hoàn tất (phạm vi một phần)');
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'partial' }).label, 'Dở dang');
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'failed' }).label, 'Lỗi');
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'cancelled' }).label, 'Đã hủy');
  assert.equal(classifyRunOutcome({ ...fullAi, runStatus: 'blocked', blockReason: 'max_requests_exceeded' }).label, 'Bị chặn trước mạng');

  const htmlPartial = aiResult({ ...fullAi, runStatus: 'partial', partOutcomes: [{ part: 1 }], completedParts: [1], sentDisclosure: [] }, rp.direct.files.length);
  assert.match(htmlPartial, /Dở dang/);
  const htmlFailed = aiResult({ ...fullAi, runStatus: 'failed', partOutcomes: [{ part: 1 }], completedParts: [], sentDisclosure: [] }, rp.direct.files.length);
  assert.match(htmlFailed, /Lỗi/);
  assert.ok(pkt);
});

test('DF-506.6 · empty selection, B08 budget exceeded, UI summary HTML, and /api/ai v0.4 vs v0.5 fail-closed gate', async () => {
  const rp = roundingPair();
  // Empty selection -> blocked, 0 calls
  const emptySession = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  emptySession.setAllChangedFiles(false);
  assert.equal(emptySession.getState().plan.planStatus, 'blocked');
  assert.equal(emptySession.getState().plan.blockReason, 'empty_selection');
  const emptySummaryHtml = renderPlanSummaryHtml(emptySession);
  assert.match(emptySummaryHtml, /empty_selection/);
  assert.match(emptySummaryHtml, /0\/5/);

  let emptyCalls = 0;
  const emptyRun = await emptySession.runApiReview({
    transport: async () => {
      emptyCalls++;
      return '{}';
    },
  });
  assert.equal(emptyRun.runStatus, 'blocked');
  assert.equal(emptyCalls, 0);

  // B08 over budget -> blocked, 0 calls, UI shows packets, UTF-16/UTF-8/token estimate, uncovered, blockReason
  const { report: twoReport, task: twoTask, limits: twoLimits } = makeTwoPacketReport();
  const b08Session = createAiSessionState({
    report: twoReport,
    task: twoTask,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { ...twoLimits, maxRequests: 1 },
  });
  const b08Plan = b08Session.getState().plan;
  assert.equal(b08Plan.planStatus, 'blocked');
  assert.equal(b08Plan.blockReason, 'max_requests_exceeded');
  const b08Html = renderPlanSummaryHtml(b08Session);
  assert.match(b08Html, /max_requests_exceeded/);
  assert.match(b08Html, /0\/1/);
  assert.match(b08Html, /Cần 2 lượt/);
  assert.match(b08Html, /UTF-16 \/ UTF-8/);
  assert.match(b08Html, /ước lượng/);
  assert.match(b08Html, /unknown/);
  assert.match(b08Html, /Phần chưa bao phủ/);

  let b08Calls = 0;
  const b08Run = await b08Session.runApiReview({
    transport: async () => {
      b08Calls++;
      return '{}';
    },
  });
  assert.equal(b08Run.runStatus, 'blocked');
  assert.equal(b08Calls, 0);

  // /api/ai v0.4 vs v0.5 fail-closed gate (0 upstream provider calls on invalid v0.5 packets)
  let upstreamCalls = 0;
  const validReply = makeValidReplyForPacket(emptySession.setAllChangedFiles(true).packets[0]);
  const s = server({
    env: { OPENAI_API_KEY: 'sk-mock-local-test' },
    fetcher: async () => {
      upstreamCalls++;
      return Response.json({ output: [{ content: [{ type: 'output_text', text: validReply }] }] });
    },
  });

  // Valid v0.5 request -> 1 provider call
  const readySession = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  const v05Packet = readySession.getSanitizedPackets()[0];
  const resValidV05 = await dispatchHttp(s, {
    body: {
      action: 'review',
      packetVersion: 'context-v1',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      limits: { maxPacketChars: 20000, maxPayloadBytes: 44000, maxRequests: 5 },
      packet: v05Packet,
    },
  });
  assert.equal(resValidV05.status, 200);
  assert.equal(resValidV05.json().providerCalled, true);
  assert.equal(upstreamCalls, 1);

  // Invalid v0.5 payloads (callers field forbidden, missing sourceRefs, column span, over budget, bad limits) -> 400 + not_sent + 0 provider calls
  const invalidPayloads = [
    {
      action: 'review',
      packetVersion: 'context-v1',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      packet: { ...v05Packet, callers: [{ side: 'current', route: ['leak'] }] },
    },
    {
      action: 'review',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      packet: {
        ...v05Packet,
        context: [
          {
            id: 'x#current:L1-L1',
            nodeId: 'x',
            kind: 'caller',
            path: 'x.ts',
            side: 'current',
            symbol: 'x',
            span: { startLine: 1, endLine: 1, startCol: null, endCol: null, excerptMode: 'node_code' },
            sourceRefs: [],
            lines: [[1, 'const x = 1;']],
          },
        ],
      },
    },
    {
      action: 'review',
      packetVersion: 'context-v1',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      limits: { maxPacketChars: 10, maxPayloadBytes: 10, maxRequests: 5 },
      packet: v05Packet,
    },
    {
      action: 'review',
      packetVersion: 'context-v1',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      limits: { maxRequests: 0 },
      packet: v05Packet,
    },
  ];

  for (const payload of invalidPayloads) {
    const resErr = await dispatchHttp(s, { body: payload });
    assert.equal(resErr.status, 400);
    const body = resErr.json();
    assert.equal(body.deliveryStatus, 'not_sent');
    assert.equal(body.providerCalled, false);
  }
  assert.equal(upstreamCalls, 1);

  // Verify disclosure distinguishes local 400 not_sent (0 provider calls) from provider-dispatched packet
  readySession.confirmCurrentPlan();
  const rejectedResult = await readySession.runApiReview({
    transport: async (prov, mod, pkt) => {
      const resp = await dispatchHttp(s, {
        body: {
          action: 'review',
          packetVersion: 'context-v1',
          provider: prov,
          model: mod,
          limits: { maxPacketChars: 10, maxPayloadBytes: 10, maxRequests: 5 },
          packet: pkt,
        },
      });
      const data = resp.json();
      if (resp.status !== 200) {
        const err = new Error(data.error);
        err.code = data.code;
        err.deliveryStatus = data.deliveryStatus;
        err.providerCalled = data.providerCalled;
        throw err;
      }
      return data.text;
    },
  });
  assert.equal(upstreamCalls, 1);
  assert.equal(rejectedResult.partOutcomes[0].deliveryStatus, 'not_sent');
  assert.equal(rejectedResult.sentDisclosure[0].providerCalled, false);
  assert.equal(rejectedResult.sentDisclosure[0].localServerRejected, true);
  const disclosureHtml = renderSentDisclosureHtml(rejectedResult.sentDisclosure);
  assert.match(disclosureHtml, /Dữ liệu đã chuyển cho provider:<\/b> 0 gói/);
  assert.match(disclosureHtml, /0 lượt gọi provider/);

  // Legacy v0.4 packet still succeeds and keeps { text } response shape
  const resV04 = await dispatchHttp(s, {
    body: {
      action: 'review',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      packet: {
        part: 1,
        total: 1,
        requirements: ['Check'],
        files: [{ path: 'pricing.ts', old: [[1, 'a']], current: [[1, 'b']] }],
        callers: [{ side: 'current', route: ['renewPlan'] }],
      },
    },
  });
  assert.equal(resV04.status, 200);
  assert.deepEqual(resV04.json(), { text: validReply });
  assert.equal(upstreamCalls, 2);
});

function unescapeHtmlEntities(str) {
  return str
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function parseRevokeButtons(html) {
  const tagNames = [];
  for (const m of html.matchAll(/<\/?([a-zA-Z0-9-]+)(?:\s|>)/g)) {
    tagNames.push(m[1].toLowerCase());
  }
  const buttons = [];
  for (const m of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const attrsRaw = m[1];
    const inner = m[2];
    const dataset = {};
    for (const am of attrsRaw.matchAll(/data-([a-z0-9-]+)="([^"]*)"/g)) {
      dataset[am[1]] = unescapeHtmlEntities(am[2]);
    }
    const textContent = unescapeHtmlEntities(inner.replace(/<[^>]+>/g, ''));
    buttons.push({ dataset, textContent });
  }
  return { tagNames, buttons };
}

test('DF-506.7 · revoke button labels escape HTML entities, spawn zero DOM elements, and revoke exact items on click', () => {
  const maliciousPath = `<img src=x onerror=alert(1)>&"'.ts`;
  const maliciousSymbol = `fn<T>&<b>x</b>`;
  const task = 'Kiểm tra thoát HTML trong nút thu hồi.';
  const rp = roundingPair();
  const baseReport = rp.direct;
  const xssReport = {
    ...baseReport,
    files: [
      ...baseReport.files,
      {
        path: maliciousPath,
        added: 1,
        removed: 0,
        old: '',
        current: 'export function safe() { return 1; }',
      },
    ],
    nodes: [
      ...baseReport.nodes,
      {
        id: `${maliciousPath}::${maliciousSymbol}`,
        name: maliciousSymbol,
        path: maliciousPath,
        kind: 'function',
        state: 'same',
        test: false,
        old: { line: 1, code: 'export function safe() { return 0; }', steps: [] },
        current: { line: 1, code: 'export function safe() { return 1; }', steps: [] },
      },
    ],
  };

  const session = createAiSessionState({
    report: xssReport,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  const changedRows = session.getChangedFileRows().filter((f) => f.selected);
  const ctxRows = [{ id: `${maliciousPath}::${maliciousSymbol}#current:L1-L1`, symbol: maliciousSymbol }];

  const html = renderRevokeControlsHtml(changedRows, ctxRows);
  const parsed = parseRevokeButtons(html);

  // Only safe button + icon tags exist; zero injected <img>, <b>, or <script> tags
  for (const tag of parsed.tagNames) {
    assert.ok(['button', 'svg', 'path'].includes(tag), `Unexpected injected tag: <${tag}>`);
  }

  const fileBtn = parsed.buttons.find((b) => b.dataset.val === maliciousPath);
  const ctxBtn = parsed.buttons.find((b) => b.dataset.val === ctxRows[0].id);
  assert.ok(fileBtn);
  assert.ok(ctxBtn);
  assert.equal(fileBtn.dataset.ai, 'revoke-file');
  assert.equal(fileBtn.textContent, `Thu hồi ${maliciousPath}`);
  assert.equal(ctxBtn.dataset.ai, 'revoke-ctx');
  assert.equal(ctxBtn.textContent, `Thu hồi ${maliciousSymbol}`);

  // Simulate clicking the file revoke button using its dataset.val
  session.toggleChangedFile(fileBtn.dataset.val, false);
  const afterFile = session.getChangedFileRows().find((f) => f.path === maliciousPath);
  assert.equal(afterFile.selected, false);
  assert.equal(afterFile.reason, 'outside_selection');
});

test('DF-506.8 · UI transport & disclosure distinguish pending, 403/413 not_called, disconnect unknown, and 200 called', async () => {
  const rp = roundingPair();
  let upstreamCalls = 0;
  let nextReply = makeValidReplyForPacket(planReview(rp.direct, rp.task, { changedPaths: ['pricing.ts'] }).packets[0]);
  const s = server({
    env: { OPENAI_API_KEY: 'sk-mock-local-test' },
    pair: 'b'.repeat(36),
    allowedOrigin: 'https://allowed.example',
    fetcher: async () => {
      upstreamCalls++;
      return Response.json({ output: [{ content: [{ type: 'output_text', text: nextReply }] }] });
    },
  });

  const makeHttpFetcher = (headersOverride = {}, hook = null) => {
    return async (url, init) => {
      if (hook) await hook(url, init);
      const res = await dispatchHttp(s, {
        method: init.method,
        url: '/api/ai',
        headers: { ...init.headers, ...headersOverride },
        body: init.body,
      });
      return new Response(res.text, { status: res.status, headers: res.headers });
    };
  };

  // 1. Pending (in-flight) -> providerState: 'pending', providerCalled: null, HTML says Đang chờ phản hồi + 0 gói sent
  const pendingDeferred = makeDeferred();
  const pendingDispatched = makeDeferred();
  const pendingSession = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  pendingSession.confirmCurrentPlan();
  const pendingTransport = createLocalApiTransport(pendingSession, {
    sameOrigin: true,
    baseUrl: 'http://127.0.0.1:4173',
    fetcher: makeHttpFetcher({}, async () => {
      pendingDispatched.resolve();
      await pendingDeferred.promise;
    }),
  });
  const pendingRun = pendingSession.runApiReview({ transport: pendingTransport });
  await pendingDispatched.promise;
  const inFlightDisclosures = pendingSession.getSentDisclosure();
  assert.equal(inFlightDisclosures[0].providerState, 'pending');
  assert.equal(inFlightDisclosures[0].providerCalled, null);
  const pendingHtml = renderSentDisclosureHtml(inFlightDisclosures);
  assert.match(pendingHtml, /Dữ liệu đã chuyển cho provider:<\/b> 0 gói/);
  assert.match(pendingHtml, /Đang chờ phản hồi/);
  assert.equal(upstreamCalls, 0);

  pendingDeferred.resolve();
  const okAfterPending = await pendingRun;
  assert.equal(upstreamCalls, 1);
  assert.equal(okAfterPending.runStatus, 'completed');
  assert.equal(okAfterPending.sentDisclosure[0].providerState, 'called');
  assert.equal(okAfterPending.sentDisclosure[0].providerCalled, true);
  assert.equal(okAfterPending.sentDisclosure[0].deliveryStatus, 'completed_valid');
  const calledHtml = renderSentDisclosureHtml(okAfterPending.sentDisclosure);
  assert.match(calledHtml, /Dữ liệu đã chuyển cho provider \(1 gói\)/);

  // 2. 403 invalid pairing -> 0 provider calls, providerState: 'not_called', providerCalled: false
  const forbiddenSession = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  forbiddenSession.confirmCurrentPlan();
  const forbiddenTransport = createLocalApiTransport(forbiddenSession, {
    sameOrigin: false,
    code: 'c'.repeat(36),
    baseUrl: 'http://127.0.0.1:4173',
    fetcher: makeHttpFetcher({ origin: 'https://allowed.example' }),
  });
  const forbiddenRes = await forbiddenSession.runApiReview({ transport: forbiddenTransport });
  assert.equal(upstreamCalls, 1);
  assert.equal(forbiddenRes.partOutcomes[0].deliveryStatus, 'not_sent');
  assert.equal(forbiddenRes.sentDisclosure[0].providerState, 'not_called');
  assert.equal(forbiddenRes.sentDisclosure[0].providerCalled, false);
  const forbiddenHtml = renderSentDisclosureHtml(forbiddenRes.sentDisclosure);
  assert.match(forbiddenHtml, /Dữ liệu đã chuyển cho provider:<\/b> 0 gói/);
  assert.match(forbiddenHtml, /Chắc chắn chưa gọi provider/);
  assert.match(forbiddenHtml, /0 lượt gọi provider/);

  // 3. 413 oversized >200KB -> 0 provider calls, providerState: 'not_called', providerCalled: false
  const hugeCode = `export function big() {\n  return "${'x'.repeat(210000)}";\n}`;
  const hugeReport = analyze(
    new Map([['big.ts', 'export function big() { return ""; }']]),
    new Map([['big.ts', hugeCode]]),
    { ...meta, task: rp.task },
  );
  const hugeSession = createAiSessionState({
    report: hugeReport,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 300000, maxPayloadBytes: 300000, maxRequests: 5 },
  });
  hugeSession.confirmCurrentPlan();
  const hugeTransport = createLocalApiTransport(hugeSession, {
    sameOrigin: true,
    baseUrl: 'http://127.0.0.1:4173',
    fetcher: makeHttpFetcher(),
  });
  const hugeRes = await hugeSession.runApiReview({ transport: hugeTransport });
  assert.equal(upstreamCalls, 1);
  assert.equal(hugeRes.partOutcomes[0].deliveryStatus, 'not_sent');
  assert.equal(hugeRes.sentDisclosure[0].providerState, 'not_called');
  assert.equal(hugeRes.sentDisclosure[0].providerCalled, false);
  const hugeHtml = renderSentDisclosureHtml(hugeRes.sentDisclosure);
  assert.match(hugeHtml, /Dữ liệu đã chuyển cho provider:<\/b> 0 gói/);
  assert.match(hugeHtml, /Chắc chắn chưa gọi provider/);

  // 4. Connection error / disconnect -> providerState: 'unknown', providerCalled: null, HTML says Chưa xác định
  const netSession = createAiSessionState({
    report: rp.direct,
    task: rp.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  netSession.confirmCurrentPlan();
  const netTransport = createLocalApiTransport(netSession, {
    sameOrigin: true,
    baseUrl: 'http://127.0.0.1:4173',
    fetcher: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  const netRes = await netSession.runApiReview({ transport: netTransport });
  assert.equal(upstreamCalls, 1);
  assert.equal(netRes.partOutcomes[0].deliveryStatus, 'transport_unknown');
  assert.equal(netRes.sentDisclosure[0].providerState, 'unknown');
  assert.equal(netRes.sentDisclosure[0].providerCalled, null);
  const netHtml = renderSentDisclosureHtml(netRes.sentDisclosure);
  assert.match(netHtml, /Dữ liệu đã chuyển cho provider:<\/b> 0 gói/);
  assert.match(netHtml, /Chưa xác định đã tới provider hay chưa/);
});

test('DF-506.9 · preserves prior session disclosure across revoke->manual and shows reused packets separately on partial retry', async () => {
  // Scenario 1: Send Packet 1 -> revoke b.ts while in-flight -> Packet 1 returns valid -> complete via manual for a.ts
  const { report, task, limits } = makeTwoPacketReport();
  const session1 = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits,
  });
  assert.equal(session1.getSanitizedPackets().length, 2);
  session1.confirmCurrentPlan();

  const p1Deferred = makeDeferred();
  const p1Dispatched = makeDeferred();
  let calls1 = 0;
  const run1Promise = session1.runApiReview({
    transport: async (_p, _m, pkt) => {
      calls1++;
      if (pkt.part === 1) {
        p1Dispatched.resolve(pkt);
        return await p1Deferred.promise;
      }
      return makeValidReplyForPacket(pkt);
    },
  });

  const sentPkt1 = await p1Dispatched.promise;
  session1.toggleChangedFile('b.ts', false);
  p1Deferred.resolve(makeValidReplyForPacket(sentPkt1));
  const run1Cancelled = await run1Promise;
  assert.equal(calls1, 1);
  assert.equal(run1Cancelled.runStatus, 'cancelled');
  assert.equal(run1Cancelled.revokedMidRun, true);
  assert.equal(run1Cancelled.sentDisclosure.length, 1);
  assert.equal(run1Cancelled.sentDisclosure[0].providerState, 'called');
  assert.equal(run1Cancelled.sentDisclosure[0].files[0].path, 'a.ts');

  // Switch to manual for narrowed plan (a.ts only): verify b.ts / MARKER_B absent
  const narrowedPlanId = session1.getState().plan.planId;
  const narrowedPkt = session1.getSanitizedPackets()[0];
  const narrowedPrompt = session1.getPromptForPart(0);
  assert.equal(narrowedPrompt.includes(narrowedPlanId), true);
  assert.equal(narrowedPrompt.includes('"part":1'), true);
  assert.equal(narrowedPrompt.includes('b.ts'), false);
  assert.equal(narrowedPrompt.includes('MARKER_B'), false);

  session1.importManualPart(0, makeValidReplyForPacket(narrowedPkt, { planId: narrowedPlanId, part: 1 }));
  const manualAfterRevoke = session1.finalizeManualReview();
  assert.equal(calls1, 1);
  assert.deepEqual(manualAfterRevoke.files, ['a.ts']);
  assert.equal(manualAfterRevoke.deliveryStatus, 'imported_manual');
  assert.equal(manualAfterRevoke.sentDisclosure.length, 0);
  assert.equal(manualAfterRevoke.priorSessionDisclosures.length, 1);
  assert.equal(manualAfterRevoke.priorSessionDisclosures[0].part, 1);
  assert.equal(manualAfterRevoke.priorSessionDisclosures[0].providerState, 'called');

  const manualHtml = aiResult(manualAfterRevoke, report.files.length);
  assert.equal(manualHtml.includes('Chưa có gói nào được gửi ra ngoài máy cục bộ'), false);
  assert.equal(manualHtml.includes('Chưa có gói nào được gửi qua API trong phiên này'), false);
  assert.match(manualHtml, /DiffFox không gọi API trong lượt này/);
  assert.match(manualHtml, /Lịch sử phát dữ liệu các lượt trước trong phiên \(1 gói\)/);
  assert.match(manualHtml, /Lượt #1 · Gói 1\/2/);
  assert.match(manualHtml, /a\.ts/);
  assert.equal(manualHtml.includes('MARKER_B'), false);

  // Standalone manual session (0 prior API calls) also avoids claiming nothing left the machine
  const standaloneManualHtml = renderSentDisclosureHtml([], { manual: true });
  assert.match(standaloneManualHtml, /DiffFox không gọi API trong lượt này/);
  assert.equal(standaloneManualHtml.includes('Chưa có gói nào được gửi ra ngoài máy cục bộ'), false);

  // Scenario 2: Partial run (Packet 1 ok, Packet 2 timeout) -> Retry reuses Packet 1 (0 resend) & dispatches only Packet 2
  const session2 = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits,
  });
  session2.confirmCurrentPlan();
  let calls2 = 0;
  const partialRes = await session2.runApiReview({
    transport: async (_p, _m, pkt) => {
      calls2++;
      if (pkt.part === 2) {
        const err = new Error('ETIMEDOUT');
        err.code = 'timeout';
        err.deliveryStatus = 'transport_unknown';
        throw err;
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(calls2, 2);
  assert.equal(partialRes.runStatus, 'partial');
  assert.deepEqual(partialRes.completedParts, [1]);
  assert.deepEqual(partialRes.failedParts, [2]);
  assert.equal(partialRes.sentDisclosure.length, 2);
  assert.equal(partialRes.sentDisclosure[0].providerState, 'called');
  assert.equal(partialRes.sentDisclosure[1].providerState, 'unknown');

  session2.confirmCurrentPlan();
  const retriedRes = await session2.retryApiReview(partialRes, {
    transport: async (_p, _m, pkt) => {
      calls2++;
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(calls2, 3); // Packet 1 was NOT re-sent
  assert.equal(retriedRes.runStatus, 'completed');
  assert.equal(retriedRes.partOutcomes[0].reused, true);
  assert.equal(retriedRes.partOutcomes[1].reused, false);
  assert.equal(retriedRes.sentDisclosure.length, 1);
  assert.equal(retriedRes.sentDisclosure[0].part, 2);
  assert.equal(retriedRes.sentDisclosure[0].providerState, 'called');
  assert.equal(retriedRes.reusedDisclosures.length, 1);
  assert.equal(retriedRes.reusedDisclosures[0].part, 1);
  assert.equal(retriedRes.reusedDisclosures[0].reused, true);
  assert.equal(retriedRes.reusedDisclosures[0].reusedFromRunToken, partialRes.runToken);
  assert.equal(retriedRes.priorSessionDisclosures.length, 2);

  const retryHtml = aiResult(retriedRes, report.files.length);
  assert.match(retryHtml, /Dữ liệu đã chuyển cho provider \(1 gói\)/);
  assert.match(retryHtml, /Gói tái sử dụng từ lượt trước \(1 gói · không gửi lại\)/);
  assert.match(retryHtml, /Lịch sử phát dữ liệu các lượt trước trong phiên \(2 gói\)/);
});

test('DF-511 BB-2 · return anchor resolution, fallback ordering, and scroll clamping', () => {
  const rows = [
    { key: 'task:0:A', kind: 'task' },
    { key: 'impact:routes/r0.ts::fn0', kind: 'impact' },
    { key: 'impact:routes/r1.ts::fn1', kind: 'impact' },
    { key: 'impact:routes/r2.ts::fn2', kind: 'impact' },
  ];

  // Exact match wins even when row index shifts after rebuild
  const anchor = captureReturnAnchor({
    tab: 'checks',
    row: rows[2],
    rowIndex: 2,
    sideScrollTop: 2168,
    windowScrollX: 0,
    windowScrollY: 420,
  });
  const shifted = [{ key: 'task:0:NEW', kind: 'task' }, ...rows];
  assert.deepEqual(resolveReturnTarget(shifted, anchor), {
    type: 'row',
    rowIndex: 3,
    rowKey: 'impact:routes/r1.ts::fn1',
    exact: true,
  });

  // Missing row falls back to nearest row of same kind, then first row, then tab
  const withoutR1 = rows.filter((r) => r.key !== 'impact:routes/r1.ts::fn1');
  assert.deepEqual(resolveReturnTarget(withoutR1, anchor), {
    type: 'row',
    rowIndex: 2,
    rowKey: 'impact:routes/r2.ts::fn2',
    exact: false,
  });
  const tasksOnly = [{ key: 'task:0:A', kind: 'task' }];
  assert.deepEqual(resolveReturnTarget(tasksOnly, anchor), {
    type: 'row',
    rowIndex: 0,
    rowKey: 'task:0:A',
    exact: false,
  });
  assert.deepEqual(resolveReturnTarget([], anchor), {
    type: 'tab',
    tab: 'checks',
    rowIndex: -1,
    rowKey: null,
  });
  assert.deepEqual(resolveReturnTarget(rows, captureReturnAnchor({ tab: 'files' })), {
    type: 'tab',
    tab: 'files',
    rowIndex: -1,
    rowKey: null,
  });

  // Scroll clamping handles desktop side pane, mobile windowY, and shrinking viewport
  assert.equal(clampScrollPosition(2168, 5000, 700), 2168);
  assert.equal(clampScrollPosition(4800, 5000, 700), 4300);
  assert.equal(clampScrollPosition(-20, 5000, 700), 0);
  assert.equal(clampScrollPosition(500, 300, 700), 0);

  // Viewport visibility check
  assert.equal(isRectInsideContainer({ top: 100, bottom: 160 }, { top: 80, bottom: 500 }), true);
  assert.equal(isRectInsideContainer({ top: 60, bottom: 160 }, { top: 80, bottom: 500 }), false);
  assert.equal(isRectInsideContainer({ top: 450, bottom: 520 }, { top: 80, bottom: 500 }), false);
});

test('DF-511 BB-3 · 4-tier flow status reasons, in-place revocation cache invalidation, barrel masking, and per-snippet permissions', () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('NO_NETWORK_ALLOWED_IN_FLOW_STATE');
  };
  try {
    // 1. Local preview (no AI) on wideCallers100 shows not_approved with 0 network calls
    const wide = wideCallers100();
    const wideBefore = JSON.stringify(wide);
    const wideIdx = buildFlowContextIndex(wide, { task: wide.metadata.task });
    assert.equal(wideIdx.source, 'local_preview');
    const row29Status = wideIdx.getNodeStatus('route29.ts::renewPlan29');
    assert.equal(row29Status.overallReason, 'not_approved');
    const row29Html = renderFlowStatusHtml(row29Status);
    assert.match(row29Html, /not_approved/);
    assert.equal(JSON.stringify(wide), wideBefore); // never mutates model

    // 2. All 6 reasons render clearly in status HTML (planned, not_approved, excluded_path, outside_selection, missing_source, budget_exceeded)
    const multiBase = new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n'],
      [
        'billing.ts',
        [
          "import { calculateTotal } from './pricing';",
          'export function renewPlanA(x: number) {',
          '  return calculateTotal(x);',
          '}',
          'export function renewPlanB(x: number) {',
          '  return calculateTotal(x + 1);',
          '}',
        ].join('\n'),
      ],
      ['extra.ts', 'export function untouched() { return 42; }\n'],
      ['secrets/vault.ts', `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(1);\n`],
    ]);
    const multiHead = new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
      ['billing.ts', multiBase.get('billing.ts')],
      ['extra.ts', 'export function untouched() { return 42; }\n'],
      ['secrets/vault.ts', `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(2);\n`],
    ]);
    const multiReport = analyze(multiBase, multiHead, { ...meta, task: 'check calculateTotal' });
    if (!multiReport.nodes.some((n) => n.id === 'extra.ts::untouched')) {
      multiReport.nodes.push({
        id: 'extra.ts::untouched',
        name: 'untouched',
        path: 'extra.ts',
        kind: 'function',
        state: 'same',
        test: false,
        old: { line: 1, code: 'export function untouched() { return 42; }', steps: [] },
        current: { line: 1, code: 'export function untouched() { return 42; }', steps: [] },
      });
    }
    const nodeA = multiReport.nodes.find((n) => n.id === 'billing.ts::renewPlanA');
    const nodeB = multiReport.nodes.find((n) => n.id === 'billing.ts::renewPlanB');
    const idACur = `${nodeA.id}#current:L${nodeA.current.line}-L${nodeA.current.line + 2}`;
    const idAOld = `${nodeA.id}#old:L${nodeA.old.line}-L${nodeA.old.line + 2}`;
    const idBCur = `${nodeB.id}#current:L${nodeB.current.line}-L${nodeB.current.line + 2}`;

    const reviewWithAi = {
      task: multiReport.metadata.task,
      revokedScope: { excludedPaths: ['secrets/'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
      ai: {
        planId: 'plan:sha256:df511test',
        runStatus: 'completed',
        manual: false,
        manifest: {
          files: [
            { path: 'pricing.ts', planStatus: 'planned', packetParts: [1] },
            { path: 'secrets/vault.ts', planStatus: 'omitted', reason: 'excluded_path', packetParts: [] },
          ],
          items: [
            { id: idACur, nodeId: nodeA.id, path: 'billing.ts', side: 'current', span: { startLine: nodeA.current.line, endLine: nodeA.current.line + 2 }, planStatus: 'planned', reason: null, packetParts: [1] },
            { id: idAOld, nodeId: nodeA.id, path: 'billing.ts', side: 'old', span: { startLine: nodeA.old.line, endLine: nodeA.old.line + 2 }, planStatus: 'omitted', reason: 'not_approved', packetParts: [] },
            { id: idBCur, nodeId: nodeB.id, path: 'billing.ts', side: 'current', span: { startLine: nodeB.current.line, endLine: nodeB.current.line + 2 }, planStatus: 'blocked', reason: 'budget_exceeded', packetParts: [] },
            { id: `secrets/vault.ts::${CANARIES.excludedPath}#current:L2-L2`, nodeId: `secrets/vault.ts::${CANARIES.excludedPath}`, path: 'secrets/vault.ts', side: 'current', span: { startLine: 2, endLine: 2 }, planStatus: 'omitted', reason: 'excluded_path', packetParts: [] },
          ],
          excluded: [{ path: 'secrets/vault.ts', reason: 'excluded_path', scope: 'node' }],
          provenanceIssues: [],
        },
      },
    };

    const idxBefore = buildFlowContextIndex(multiReport, reviewWithAi);
    assert.equal(idxBefore.source, 'ai_manifest');
    // Same file (billing.ts): renewPlanA#current is planned while renewPlanA#old is not_approved, and renewPlanB#current is budget_exceeded
    assert.equal(idxBefore.getNodeStatus(nodeA.id).sides.current.planStatus, 'planned');
    assert.equal(idxBefore.getNodeStatus(nodeA.id).sides.old.reason, 'not_approved');
    assert.equal(idxBefore.getNodeStatus(nodeB.id).sides.current.reason, 'budget_exceeded');
    assert.equal(idxBefore.getNodeStatus('extra.ts::untouched').sides.current.reason, 'outside_selection');
    assert.equal(idxBefore.isNodeExcluded(`secrets/vault.ts::${CANARIES.excludedPath}`), true);
    const exclHtml = renderFlowStatusHtml(idxBefore.getNodeStatus(`secrets/vault.ts::${CANARIES.excludedPath}`));
    assert.match(exclHtml, /excluded_path/);
    assert.equal(exclHtml.includes(CANARIES.excludedPath), false);

    // 3. Reviewer note #1: in-place mutation via mergeRevokedScope invalidates cache immediately without re-running AI
    const sameReviewRef = reviewWithAi;
    const sameAiRef = reviewWithAi.ai;
    mergeRevokedScope(reviewWithAi, { revokedSnippetIds: [idACur] });
    assert.equal(reviewWithAi, sameReviewRef);
    assert.equal(reviewWithAi.ai, sameAiRef);

    const idxAfterRevoke = buildFlowContextIndex(multiReport, reviewWithAi);
    assert.notEqual(idxAfterRevoke, idxBefore);
    assert.equal(idxAfterRevoke.hasLiveRevocation, true);
    assert.equal(idxAfterRevoke.getNodeStatus(nodeA.id).sides.current.planStatus, 'omitted');
    assert.equal(idxAfterRevoke.getNodeStatus(nodeA.id).sides.current.reason, 'not_approved');
    assert.equal(idxAfterRevoke.getNodeStatus(nodeA.id).sides.current.revoked, true);
    // Re-opening/querying again must keep revoked status, never reverting to planned
    const reopenedHtml = renderFlowStatusHtml(buildFlowContextIndex(multiReport, reviewWithAi).getNodeStatus(nodeA.id));
    assert.equal(reopenedHtml.includes('Đã thu hồi'), true);
    assert.equal(reopenedHtml.includes('planned'), false);

    // Sibling snippet in same file remains unchanged
    assert.equal(idxAfterRevoke.getNodeStatus(nodeB.id).sides.current.reason, 'budget_exceeded');

    // Revoking the sole planned changed file also invalidates any planned context snippet immediately
    const allFilesRevokeReview = structuredClone(reviewWithAi);
    allFilesRevokeReview.revokedScope.revokedSnippetIds = [];
    mergeRevokedScope(allFilesRevokeReview, { revokedPaths: ['pricing.ts'] });
    const idxAllRevoked = buildFlowContextIndex(multiReport, allFilesRevokeReview);
    assert.equal(idxAllRevoked.getNodeStatus(nodeA.id).sides.current.planStatus, 'omitted');
    assert.equal(idxAllRevoked.getNodeStatus(nodeA.id).sides.current.reason, 'outside_selection');
    assert.equal(idxAllRevoked.getNodeStatus(nodeA.id).sides.current.revoked, true);

    // 4. Legacy v0.4 AI without manifest falls back to local_preview_legacy_ai
    const legacyIdx = buildFlowContextIndex(wide, { task: wide.metadata.task, ai: { issues: [], summaries: [] } });
    assert.equal(legacyIdx.source, 'local_preview_legacy_ai');
    assert.equal(legacyIdx.getNodeStatus('route29.ts::renewPlan29').overallReason, 'not_approved');

    // 5. Missing source fallback on node absent on one side
    const addedNode = analyze(
      new Map([['a.ts', 'export const x = 1;\n']]),
      new Map([['a.ts', 'export const x = 2;\nexport function onlyNew() { return x; }\n']]),
      { ...meta, task: 'check x' },
    );
    const addedIdx = buildFlowContextIndex(addedNode, { task: 'check x' });
    assert.equal(addedIdx.getNodeStatus('a.ts::onlyNew').sides.old.reason, 'missing_source');

    // 6. Reviewer note #2: barrel-only exclusion keeps allowed caller code, masks barrel import specifier, hides barrel path
    const barrelPath = 'vaultdir_511/secretbarrel_511.ts';
    const barrelReport = analyze(
      new Map([
        ['pricing.ts', 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n'],
        [barrelPath, "export { calculateTotal } from '../pricing';\n"],
        ['caller.ts', "import { calculateTotal } from './vaultdir_511/secretbarrel_511';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n"],
      ]),
      new Map([
        ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
        [barrelPath, "export { calculateTotal } from '../pricing';\n"],
        ['caller.ts', "import { calculateTotal } from './vaultdir_511/secretbarrel_511';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n"],
      ]),
      { ...meta, task: 'check calculateTotal' },
    );
    const barrelIdx = buildFlowContextIndex(barrelReport, {
      task: 'check calculateTotal',
      revokedScope: { excludedPaths: ['vaultdir_511/'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
    });
    assert.equal(barrelIdx.isNodeExcluded('caller.ts::callViaBarrel'), false);
    assert.equal(barrelIdx.isPathExcluded(barrelPath), true);
    const callerStatus = barrelIdx.getNodeStatus('caller.ts::callViaBarrel');
    assert.equal(callerStatus.sides.current.reason, 'excluded_path');
    assert.equal(callerStatus.sides.current.barrelExcluded, true);
    const callerHtml = renderFlowStatusHtml(callerStatus);
    assert.equal(callerHtml.includes('vaultdir_511'), false);
    assert.equal(callerHtml.includes('secretbarrel_511'), false);
    assert.match(callerHtml, /excluded_path/);

    // Import masking keeps allowed code and preserves 1-to-1 line count
    const rawFile = barrelReport.files.length ? "import { calculateTotal } from './vaultdir_511/secretbarrel_511';\nexport const ok = calculateTotal(10);\n" : '';
    const maskedFile = maskExcludedCode(rawFile, 'caller.ts', ['vaultdir_511/']);
    assert.equal(maskedFile.split('\n').length, rawFile.split('\n').length);
    assert.equal(maskedFile.includes(MASKED_CODE_SPECIFIER), true);
    assert.equal(maskedFile.includes('vaultdir_511'), false);
    assert.equal(maskedFile.includes('secretbarrel_511'), false);
    assert.equal(maskedFile.includes('calculateTotal(10)'), true);
    assert.equal(
      maskExcludedImportsInLine("import { x } from '../vaultdir_511/secretbarrel_511';", 'sub/a.ts', ['vaultdir_511/']),
      `import { x } from '${MASKED_CODE_SPECIFIER}';`,
    );
    assert.equal(
      maskExcludedImportsInLine("const m = require('./vaultdir_511/secretbarrel_511');", 'caller.ts', ['vaultdir_511/']),
      `const m = require('${MASKED_CODE_SPECIFIER}');`,
    );
    assert.equal(
      maskExcludedImportsInLine("import { diffLines } from 'diff';", 'caller.ts', ['vaultdir_511/']),
      "import { diffLines } from 'diff';",
    );
    // Multiline `from` with whitespace/comments and static backtick dynamic import/require
    const multilineSrc = [
      'import {',
      '  calculateTotal',
      '} from',
      "  './vaultdir_511/secretbarrel_511';",
      'export { calculateTotal }',
      'from /* comment */',
      '  "../vaultdir_511/secretbarrel_511";',
      'import { helper } from // inline comment',
      "  './vaultdir_511/secretbarrel_511';",
      'import',
      "  './vaultdir_511/secretbarrel_511';",
      'const lazy1 = await import(`./vaultdir_511/secretbarrel_511`);',
      'const lazy2 = await import(',
      '  /* lazy */ `./vaultdir_511/secretbarrel_511`',
      ');',
      'const reqBt = require(`./vaultdir_511/secretbarrel_511`);',
      'const okDyn = await import(`./allowed.ts`);',
      'const okTpl = await import(`./vaultdir_511/${name}`);',
      'export const out = calculateTotal(10);',
    ].join('\n');
    const maskedMultiline = maskExcludedCode(multilineSrc, 'caller.ts', ['vaultdir_511/']);
    assert.equal(maskedMultiline.split('\n').length, multilineSrc.split('\n').length);
    assert.equal(maskedMultiline.includes('secretbarrel_511'), false);
    assert.equal(maskedMultiline.includes('`./allowed.ts`'), true);
    assert.equal(maskedMultiline.includes('`./vaultdir_511/${name}`'), true);
    assert.equal(maskedMultiline.includes('calculateTotal(10)'), true);
    assert.equal((maskedMultiline.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 7);
    assert.equal(
      maskExcludedImportsInLine('await import(`./vaultdir_511/secretbarrel_511`);', 'caller.ts', ['vaultdir_511/']),
      `await import(\`${MASKED_CODE_SPECIFIER}\`);`,
    );
    assert.equal(
      maskExcludedCode('export { calculateTotal }\nfrom /* comment */\n  "../vaultdir_511/secretbarrel_511";', 'sub/caller.ts', ['vaultdir_511/']),
      `export { calculateTotal }\nfrom /* comment */\n  "${MASKED_CODE_SPECIFIER}";`,
    );
    // Zero whitespace between `from`/`import` and quote (valid JS/TS) plus allowed controls
    const compactSrc = [
      "import{calculateTotal}from'./vaultdir_511/secretbarrel_511';",
      'export{calculateTotal}from"./vaultdir_511/secretbarrel_511";',
      "export*from'./vaultdir_511/secretbarrel_511';",
      "import'./vaultdir_511/secretbarrel_511';",
      'import"./vaultdir_511/secretbarrel_511";',
      "import{ok}from'./allowed';",
      'export*from"./allowed";',
      "import'./allowed';",
    ].join('\n');
    const maskedCompact = maskExcludedCode(compactSrc, 'caller.ts', ['vaultdir_511/']);
    assert.equal(maskedCompact.split('\n').length, compactSrc.split('\n').length);
    assert.equal(maskedCompact.includes('secretbarrel_511'), false);
    assert.equal(maskedCompact.includes('vaultdir_511'), false);
    assert.equal(maskedCompact.includes("import{ok}from'./allowed';"), true);
    assert.equal(maskedCompact.includes('export*from"./allowed";'), true);
    assert.equal(maskedCompact.includes("import'./allowed';"), true);
    assert.equal((maskedCompact.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 5);
    assert.equal(
      maskExcludedImportsInLine("import{calculateTotal}from'./vaultdir_511/secretbarrel_511';", 'caller.ts', ['vaultdir_511/']),
      `import{calculateTotal}from'${MASKED_CODE_SPECIFIER}';`,
    );
    assert.equal(
      maskExcludedImportsInLine('export{calculateTotal}from"./vaultdir_511/secretbarrel_511";', 'caller.ts', ['vaultdir_511/']),
      `export{calculateTotal}from"${MASKED_CODE_SPECIFIER}";`,
    );
    assert.equal(
      maskExcludedImportsInLine("import'./vaultdir_511/secretbarrel_511';", 'caller.ts', ['vaultdir_511/']),
      `import'${MASKED_CODE_SPECIFIER}';`,
    );

    // Query/hash suffixes on single-file exclusion plus allowed controls
    const suffixSrc = [
      "import { a } from './vault/canary.js?raw';",
      "import { b } from './vault/canary.js#v1';",
      "import './vault/canary.js?raw#v1';",
      "const c = await import('./vault/canary.js?raw');",
      'const d = await import(`./vault/canary.js#v1`);',
      "import { ok1 } from './allowed.js?raw';",
      "import { ok2 } from './allowed.js#v1';",
    ].join('\n');
    const maskedSuffix = maskExcludedCode(suffixSrc, 'caller.ts', ['vault/canary.js']);
    assert.equal(maskedSuffix.split('\n').length, suffixSrc.split('\n').length);
    assert.equal(maskedSuffix.includes('vault'), false);
    assert.equal(maskedSuffix.includes('canary'), false);
    assert.equal((maskedSuffix.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 5);
    assert.equal(maskedSuffix.includes("import { ok1 } from './allowed.js?raw';"), true);
    assert.equal(maskedSuffix.includes("import { ok2 } from './allowed.js#v1';"), true);
    assert.equal(maskedSuffix.includes('vault/canary.js?raw'), false);
    assert.equal(maskedSuffix.includes('vault/canary.js#v1'), false);

    // Mixed inner quotes and escaped quotes matching opening quote delimiter
    const quoteSrc = [
      'import { o1 } from "./vault/owner\'s.js";',
      'import "./vault/owner\'s.js?raw";',
      'import { o2 } from \'./vault/say"hi".js\';',
      "import { o3 } from './vault/owner\\'s.js';",
      'import { ok3 } from "./allowed/owner\'s.js?raw";',
      'import { ok4 } from \'./allowed/say"hi".js#v1\';',
    ].join('\n');
    const maskedQuoteDir = maskExcludedCode(quoteSrc, 'caller.ts', ['vault/']);
    assert.equal(maskedQuoteDir.split('\n').length, quoteSrc.split('\n').length);
    assert.equal(maskedQuoteDir.includes('vault'), false);
    assert.equal((maskedQuoteDir.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 4);
    assert.equal(maskedQuoteDir.includes('import { ok3 } from "./allowed/owner\'s.js?raw";'), true);
    assert.equal(maskedQuoteDir.includes('import { ok4 } from \'./allowed/say"hi".js#v1\';'), true);
    assert.equal(
      maskExcludedImportsInLine('import { o1 } from "./vault/owner\'s.js";', 'caller.ts', ["vault/owner's.js"]),
      `import { o1 } from "${MASKED_CODE_SPECIFIER}";`,
    );

    // Real file containing `#` in filename with single-file exclusion and same-folder controls
    const hashFileSrc = [
      "const r1 = require('./vault/report#1.js');",
      'const r2 = require("./vault/report#1.js");',
      "import { r3 } from './vault/report#1.js?raw';",
      "const r4 = await import('./vault/report#1.js#v1');",
      "const keep1 = require('./vault/keep.js');",
      "const keep2 = require('./vault/report#2.js');",
    ].join('\n');
    const maskedHashFile = maskExcludedCode(hashFileSrc, 'caller.ts', ['vault/report#1.js']);
    assert.equal(maskedHashFile.split('\n').length, hashFileSrc.split('\n').length);
    assert.equal(maskedHashFile.includes('report#1'), false);
    assert.equal((maskedHashFile.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 4);
    assert.equal(maskedHashFile.includes("const keep1 = require('./vault/keep.js');"), true);
    assert.equal(maskedHashFile.includes("const keep2 = require('./vault/report#2.js');"), true);

    // Unified row note masking (excluded impact row, excluded task row, and barrel-only allowed row)
    const noteCanary = 'DF511_ROW_NOTE_CANARY_42';
    const exclImpactRow = { key: `impact:secrets/vault.ts::${CANARIES.excludedPath}`, kind: 'impact', impact: { id: `secrets/vault.ts::${CANARIES.excludedPath}` }, ids: [] };
    const exclTaskRow = { key: 'task:0:secret', kind: 'task', ids: [`secrets/vault.ts::${CANARIES.excludedPath}`] };
    const barrelAllowedRow = { key: 'impact:caller.ts::callViaBarrel', kind: 'impact', impact: { id: 'caller.ts::callViaBarrel' }, ids: ['pricing.ts::calculateTotal', 'caller.ts::callViaBarrel'] };
    const rawNoteStore = { note: noteCanary };
    assert.equal(idxBefore.isRowExcluded(exclImpactRow), true);
    assert.equal(idxBefore.isRowExcluded(exclTaskRow), true);
    assert.equal(barrelIdx.isRowExcluded(barrelAllowedRow), false);
    const exclImpactNote = formatRowNoteState(exclImpactRow, rawNoteStore.note, idxBefore);
    assert.deepEqual(exclImpactNote, { excluded: true, displayText: MASKED_NOTE, inputValue: MASKED_NOTE, readOnly: true });
    assert.equal(JSON.stringify(exclImpactNote).includes(noteCanary), false);
    const exclTaskNote = formatRowNoteState(exclTaskRow, rawNoteStore.note, idxBefore);
    assert.deepEqual(exclTaskNote, { excluded: true, displayText: MASKED_NOTE, inputValue: MASKED_NOTE, readOnly: true });
    assert.equal(JSON.stringify(exclTaskNote).includes(noteCanary), false);
    const allowedBarrelNote = formatRowNoteState(barrelAllowedRow, rawNoteStore.note, barrelIdx);
    assert.deepEqual(allowedBarrelNote, { excluded: false, displayText: noteCanary, inputValue: noteCanary, readOnly: false });
    assert.equal(rawNoteStore.note, noteCanary); // original stored note untouched

    assert.equal(MASKED_NAME, '[Đã che]');
    assert.equal(MASKED_PATH, '[Đã che đường dẫn]');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('DF-513 B08.a/b · UI narrowing banner without excluded leak, partial-scope trimmed banner, and confirmation invalidation', async () => {
  const baseFiles = new Map([
    ['pricing.ts', 'export function calc(x: number) { return x * 1.08; }\n'],
    ['secrets/hidden.ts', `import { calc } from './pricing';\nexport function hidden(x: number) { return calc(x); }\n`],
  ]);
  const headFiles = new Map([
    ['pricing.ts', 'export function calc(x: number) { return x * 1.10; }\n'],
    ['secrets/hidden.ts', `import { calc } from './pricing';\nexport function hidden(x: number) { return calc(x) + 1; }\n`],
  ]);
  for (let i = 1; i <= 4; i++) {
    const pad = 'x'.repeat(220);
    baseFiles.set(`c${i}.ts`, `import { calc } from './pricing';\nexport function fn${i}(x: number) { const p = "${pad}"; return p ? calc(x) : ${i}; }\n`);
    headFiles.set(`c${i}.ts`, `import { calc } from './pricing';\nexport function fn${i}(x: number) { const p = "${pad}"; return p ? calc(x) + ${i} : 0; }\n`);
    // Unchanged caller files eligible as auxiliary context in B08.b.
    const unchanged = `import { calc } from './pricing';\nexport function u${i}(x: number) { const p = "${pad}"; return p ? calc(x) : ${i}; }\n`;
    baseFiles.set(`u${i}.ts`, unchanged);
    headFiles.set(`u${i}.ts`, unchanged);
  }
  const task = 'Kiểm tra UI B08.a/b DF-513';
  const report = analyze(baseFiles, headFiles, { ...meta, task });

  // B08.a: primary files exceed maxRequests -> blocked banner + narrowing hint without excluded path leak.
  const sA = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 950, maxPayloadBytes: 950, maxRequests: 2 },
  });
  sA.toggleExcludedPath('secrets/hidden.ts', true);
  sA.toggleChangedFile('pricing.ts', false);
  assert.equal(sA.getState().plan.planStatus, 'blocked');
  assert.equal(sA.getState().plan.blockReason, 'max_requests_exceeded');
  const htmlA = renderPlanSummaryHtml(sA);
  assert.match(htmlA, /Bị chặn trước mạng \(max_requests_exceeded\)/);
  assert.match(htmlA, /chính 4/);
  assert.match(htmlA, /Thay đổi chính cần 4 lượt/);
  assert.match(htmlA, /c1\.ts/);
  assert.doesNotMatch(htmlA, /secrets\/hidden\.ts/);

  // B08.b: primary fits, approved auxiliary contexts overflow -> ready + partial-scope banner + confirmation invalidation.
  const sB = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 950, maxPayloadBytes: 950, maxRequests: 2 },
  });
  sB.toggleExcludedPath('secrets/hidden.ts', true);
  sB.setAllChangedFiles(false);
  sB.toggleChangedFile('pricing.ts', true);
  for (const row of sB.getContextRows()) {
    if (row.selectable && row.side === 'current' && /^u[1-4]\.ts$/.test(row.path)) {
      sB.toggleContextSnippet(row.id, true);
    }
  }
  const planB = sB.getState().plan;
  assert.equal(planB.planStatus, 'ready');
  assert.equal(planB.limits.primaryRequests, 1);
  assert.ok(planB.limits.requiredRequests > 2);
  assert.equal(planB.packets.length, 2);
  const htmlB = renderPlanSummaryHtml(sB);
  assert.match(htmlB, /Phạm vi một phần \(đã lược \d+ đoạn ngữ cảnh phụ · budget_exceeded\)/);
  assert.match(htmlB, /Không tự gửi; cần xác nhận lại kế hoạch mới/);
  assert.doesNotMatch(htmlB, /secrets\/hidden\.ts/);
  assert.ok(sB.getContextRows().some((r) => r.planStatus === 'blocked' && r.reason === 'budget_exceeded'));

  // Confirm -> change maxRequests -> old confirmation invalidated, 0 network calls.
  assert.equal(sB.confirmCurrentPlan().ok, true);
  assert.equal(sB.isConfirmed(), true);
  sB.setLimits({ maxRequests: 3 });
  assert.equal(sB.isConfirmed(), false);
  let calls = 0;
  const blockedRun = await sB.runApiReview({
    transport: async () => {
      calls++;
      return '{}';
    },
  });
  assert.equal(blockedRun.runStatus, 'blocked');
  assert.equal(calls, 0);
});
