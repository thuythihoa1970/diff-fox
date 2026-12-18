import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { collectContext } from '../src/context.mjs';
import { computeTaskVersion, planReview } from '../src/plan.mjs';
import {
  DELIVERY_STATUSES,
  aiFindings,
  combinePlannedReview,
  replaceAI,
  verifyPacketReview,
} from '../src/ai.mjs';
import { generate } from '../src/providers.mjs';
import {
  ALLOWED_PACKET_KEYS,
  makeExecutionKey,
  packetHash,
  retryPlannedReview,
  runPlannedReview,
  sanitizeOutgoingPacket,
} from '../src/run.mjs';
import { assess } from '../src/advice.mjs';
import { CANARIES, leakAndExclusion, roundingPair, sameLineAccessors } from '../fixtures/context.mjs';
import { attest, meta } from '../fixtures/review.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const MOCK_ENV = {
  OPENAI_API_KEY: 'sk-mock-openai-token',
  ANTHROPIC_API_KEY: 'sk-ant-mock-token',
  GEMINI_API_KEY: 'AIzaMockGeminiToken',
};

function installNoRealFetchGuard(t) {
  const originalFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls++;
    throw new Error('Unexpected real network fetch during DF-504 test');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return () => globalFetchCalls;
}

function makeApprovals(report, task, selection, filterFn = () => true) {
  const tv = computeTaskVersion(task);
  const collected = collectContext(report, { ...selection, task });
  return collected.candidates.filter(filterFn).map((c) => ({
    id: c.snippetId,
    nodeId: c.nodeId,
    path: c.path,
    side: c.side,
    span: { ...c.span },
    sourceVersion: c.sourceVersion,
    contentHash: c.contentHash,
    taskVersion: tv,
  }));
}

function makeMultiPacketFixture(partCount = 3) {
  const task = 'Kiểm tra xử lý gói tuần tự và giữ bằng chứng từng phần.';
  const filesMap = new Map();
  const changedPaths = [];
  for (let i = 1; i <= partCount; i++) {
    const p = `mod${i}.ts`;
    changedPaths.push(p);
    filesMap.set(p, `export function fn${i}(x: number) {\n  // MARKER_PART_${i}\n  return x + ${i};\n}`);
  }
  const report = analyze(
    new Map(changedPaths.map((p, idx) => [p, `export function fn${idx + 1}(x: number) { return x; }`])),
    filesMap,
    { ...meta, task },
  );
  // Compute tight limits so each file lands in its own packet.
  const singleSample = planReview(report, task, { changedPaths: ['mod1.ts'] });
  const onePktChars = JSON.stringify(singleSample.packets[0]).length;
  const limits = {
    maxPacketChars: onePktChars + 25,
    maxPayloadBytes: onePktChars + 200,
    maxRequests: Math.max(partCount + 2, 5),
  };
  const plan = planReview(report, task, { changedPaths }, limits);
  return { task, report, selection: { changedPaths }, limits, plan };
}

function makeValidReplyForPacket(pkt, extra = {}) {
  const firstFile = pkt.files?.[0];
  const firstCtx = pkt.context?.[0];
  let finding;
  if (firstFile && firstFile.current?.length) {
    const targetRow = firstFile.current.find(([, txt]) => txt.trim().length > 0) || firstFile.current[0];
    finding = {
      severity: 'medium',
      requirement: 1,
      path: firstFile.path,
      side: 'current',
      line: targetRow[0],
      quote: targetRow[1].trim(),
      title: `Kiểm tra ${firstFile.path} ở gói ${pkt.part}`,
      why: 'Cần đối chiếu hành vi thay đổi với tiêu chí.',
      fix: 'Xác nhận giá trị trả về.',
      test: 'Thêm ca kiểm thử đơn vị cho nhánh này.',
    };
  } else if (firstCtx && firstCtx.lines?.length) {
    const targetRow = firstCtx.lines[0];
    const side = firstCtx.side === 'both' ? 'current' : firstCtx.side;
    finding = {
      severity: 'medium',
      requirement: 1,
      path: firstCtx.path,
      side,
      line: targetRow[0],
      quote: targetRow[1].trim(),
      snippetId: firstCtx.sourceRefs?.find((r) => r.side === side)?.snippetId || firstCtx.id,
      nodeId: firstCtx.nodeId,
      title: `Kiểm tra ngữ cảnh ở gói ${pkt.part}`,
      why: 'Hàm gọi cần được kiểm tra với thay đổi mới.',
      fix: 'Cập nhật kiểm thử cho hàm gọi.',
      test: 'Chạy ca kiểm thử hồi quy.',
    };
  }
  return JSON.stringify({
    summary: `Tóm tắt gói ${pkt.part}/${pkt.total}`,
    impact: `Ảnh hưởng gói ${pkt.part}/${pkt.total}`,
    findings: finding ? [finding] : [],
    ...extra,
  });
}

function extractPacketFromWireBody(provider, rawBody) {
  const parsed = JSON.parse(rawBody);
  const packetJson =
    provider === 'openai'
      ? parsed.input
      : provider === 'anthropic'
        ? parsed.messages[0].content
        : provider === 'gemini'
          ? parsed.contents[0].parts[0].text
          : parsed.messages[1].content;
  return JSON.parse(packetJson);
}

function makeAdapterResponsePayload(provider, replyText) {
  if (provider === 'openai') return { output: [{ content: [{ type: 'output_text', text: replyText }] }] };
  if (provider === 'anthropic') return { content: [{ type: 'text', text: replyText }] };
  if (provider === 'gemini') return { candidates: [{ content: { parts: [{ text: replyText }] } }] };
  return { message: { content: replyText } };
}

test('T1.1 · blocks B08, empty_selection, invalid_limits, and missing expectedPlanId with 0 provider calls', async (t) => {
  const getRealFetch = installNoRealFetchGuard(t);
  const rp = roundingPair();
  let transportCalls = 0;
  const transport = async () => {
    transportCalls++;
    return makeValidReplyForPacket(rp.direct);
  };

  // 1. Missing expectedPlanId -> plan_confirmation_required
  const unconfirmed = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: { changedPaths: ['pricing.ts'] },
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport,
  });
  assert.equal(unconfirmed.runStatus, 'blocked');
  assert.equal(unconfirmed.blockedBeforeNetwork, true);
  assert.equal(unconfirmed.blockReason, 'plan_confirmation_required');
  assert.equal(unconfirmed.deliveryStatus, 'not_sent');
  assert.ok(unconfirmed.nextPlan?.planId?.startsWith('plan:'));
  assert.equal(transportCalls, 0);

  // 2. empty_selection
  const emptySel = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: { changedPaths: [] },
    expectedPlanId: 'plan:anything',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport,
  });
  assert.equal(emptySel.runStatus, 'blocked');
  assert.equal(emptySel.blockReason, 'empty_selection');
  assert.equal(emptySel.deliveryStatus, 'not_sent');
  assert.equal(transportCalls, 0);

  // 3. invalid_limits
  const badLim = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: { changedPaths: ['pricing.ts'] },
    limits: { maxRequests: 0 },
    expectedPlanId: 'plan:anything',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport,
  });
  assert.equal(badLim.runStatus, 'blocked');
  assert.equal(badLim.blockReason, 'invalid_limits');
  assert.equal(badLim.deliveryStatus, 'not_sent');
  assert.equal(transportCalls, 0);

  // 4. B08 (6 > 5 maxRequests)
  const fx6 = makeMultiPacketFixture(6);
  const b08Plan = planReview(fx6.report, fx6.task, fx6.selection, { ...fx6.limits, maxRequests: 5 });
  assert.equal(b08Plan.blockReason, 'max_requests_exceeded');
  const b08Run = await runPlannedReview({
    report: fx6.report,
    task: fx6.task,
    selection: fx6.selection,
    limits: { ...fx6.limits, maxRequests: 5 },
    expectedPlanId: b08Plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport,
  });
  assert.equal(b08Run.runStatus, 'blocked');
  assert.equal(b08Run.blockedBeforeNetwork, true);
  assert.equal(b08Run.blockReason, 'max_requests_exceeded');
  assert.equal(b08Run.deliveryStatus, 'not_sent');
  assert.equal(transportCalls, 0);
  assert.equal(getRealFetch(), 0);
});

test('T1.2a · narrowing scope (A+B -> A) blocks both run and retry with 0 calls until reconfirmed', async (t) => {
  installNoRealFetchGuard(t);
  const rp = roundingPair();
  const selAB = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(rp.direct, rp.task, { changedPaths: ['pricing.ts'] }),
  };
  const planAB = planReview(rp.direct, rp.task, selAB);
  assert.ok(JSON.stringify(planAB.packets).includes('renewPlan'));

  const sentPayloads = [];
  const prevResult = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    expectedPlanId: planAB.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      sentPayloads.push(JSON.stringify(pkt));
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(prevResult.runStatus, 'completed');
  assert.equal(sentPayloads.length, 1);

  // Revoke billing.ts::renewPlan (narrowing A+B -> A)
  const selA = { changedPaths: ['pricing.ts'], approvedContexts: [] };
  let callsAfterRevoke = 0;
  const blockedRun = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selA,
    expectedPlanId: planAB.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => {
      callsAfterRevoke++;
      return '{}';
    },
  });
  assert.equal(blockedRun.runStatus, 'blocked');
  assert.equal(blockedRun.blockReason, 'plan_changed_reconfirmation_required');
  assert.equal(blockedRun.deliveryStatus, 'not_sent');
  assert.ok(blockedRun.nextPlan?.planId);
  assert.equal(callsAfterRevoke, 0);

  const blockedRetry = await retryPlannedReview(prevResult, {
    report: rp.direct,
    task: rp.task,
    selection: selA,
    expectedPlanId: planAB.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => {
      callsAfterRevoke++;
      return '{}';
    },
  });
  assert.equal(blockedRetry.runStatus, 'blocked');
  assert.equal(blockedRetry.blockReason, 'plan_changed_reconfirmation_required');
  assert.equal(blockedRetry.invalidatedPreviousPlan?.planId, planAB.planId);
  assert.ok(blockedRetry.nextPlan?.planId);
  assert.equal(callsAfterRevoke, 0);

  // Reconfirm nextPlan.planId -> sends ONLY A, 0 renewPlan body
  const reconfirmedPayloads = [];
  const afterConfirm = await retryPlannedReview(prevResult, {
    report: rp.direct,
    task: rp.task,
    selection: selA,
    expectedPlanId: blockedRetry.nextPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      reconfirmedPayloads.push(JSON.stringify(pkt));
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(afterConfirm.runStatus, 'completed');
  assert.equal(reconfirmedPayloads.length, 1);
  assert.equal(reconfirmedPayloads[0].includes('renewPlan'), false);
  assert.equal(afterConfirm.partOutcomes[0].reused, false);
});

test('T1.2b · widening scope (A -> A+B) blocks retry with 0 calls so unapproved B never leaks before confirmation', async (t) => {
  installNoRealFetchGuard(t);
  const rp = roundingPair();
  const selA = { changedPaths: ['pricing.ts'], approvedContexts: [] };
  const planA = planReview(rp.direct, rp.task, selA);

  const prevResult = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selA,
    expectedPlanId: planA.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => makeValidReplyForPacket(pkt),
  });
  assert.equal(prevResult.runStatus, 'completed');

  // Expand selection to A+B (approve billing.ts::renewPlan)
  const selAB = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(rp.direct, rp.task, { changedPaths: ['pricing.ts'] }),
  };
  let calls = 0;
  const blockedRetry = await retryPlannedReview(prevResult, {
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    expectedPlanId: planA.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => {
      calls++;
      return '{}';
    },
  });
  assert.equal(blockedRetry.runStatus, 'blocked');
  assert.equal(blockedRetry.blockReason, 'plan_changed_reconfirmation_required');
  assert.equal(calls, 0);
  assert.ok(blockedRetry.nextPlan?.planId);
  assert.notEqual(blockedRetry.nextPlan.planId, planA.planId);

  // Confirm widened plan -> sends A+B
  const sentPayloads = [];
  const confirmed = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    expectedPlanId: blockedRetry.nextPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      sentPayloads.push(JSON.stringify(pkt));
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(confirmed.runStatus, 'completed');
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].includes('renewPlan'), true);
});

test('T1.2c · blocked or revoked results never authorize retry without explicit expectedPlanId confirmation', async (t) => {
  installNoRealFetchGuard(t);
  const rp = roundingPair();
  const selA = { changedPaths: ['pricing.ts'], approvedContexts: [] };
  const selAB = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(rp.direct, rp.task, { changedPaths: ['pricing.ts'] }),
  };

  let calls = 0;
  const spyTransport = async (_p, _m, pkt) => {
    calls++;
    return makeValidReplyForPacket(pkt);
  };

  // 1. Unconfirmed blocked result -> retry without expectedPlanId must remain blocked (0 calls)
  const unconfirmed = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selA,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(unconfirmed.runStatus, 'blocked');
  assert.equal(unconfirmed.blockReason, 'plan_confirmation_required');

  const retryBlockedUnconfirmed = await retryPlannedReview(unconfirmed, {
    report: rp.direct,
    task: rp.task,
    selection: selA,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(retryBlockedUnconfirmed.runStatus, 'blocked');
  assert.equal(retryBlockedUnconfirmed.blockReason, 'plan_confirmation_required');
  assert.equal(calls, 0);

  // 2. Widening A -> A+B produces blockedAB (whose .planId already equals planAB); retrying blockedAB without expectedPlanId must still stay blocked (0 calls)
  const planA = planReview(rp.direct, rp.task, selA);
  const blockedAB = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    expectedPlanId: planA.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(blockedAB.runStatus, 'blocked');
  assert.equal(blockedAB.blockReason, 'plan_changed_reconfirmation_required');
  assert.equal(calls, 0);

  const retryBlockedAB = await retryPlannedReview(blockedAB, {
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(retryBlockedAB.runStatus, 'blocked');
  assert.equal(retryBlockedAB.blockReason, 'plan_confirmation_required');
  assert.equal(calls, 0);

  // Explicit confirmation on blockedAB.nextPlan.planId sends A+B
  const confirmedAB = await retryPlannedReview(blockedAB, {
    report: rp.direct,
    task: rp.task,
    selection: selAB,
    expectedPlanId: retryBlockedAB.nextPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(confirmedAB.runStatus, 'completed');
  assert.equal(calls, 1);

  // 3. Narrowing A+B -> A produces blockedA; retrying blockedA without expectedPlanId must stay blocked (0 calls)
  calls = 0;
  const blockedA = await runPlannedReview({
    report: rp.direct,
    task: rp.task,
    selection: selA,
    expectedPlanId: retryBlockedAB.nextPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(blockedA.runStatus, 'blocked');
  assert.equal(blockedA.blockReason, 'plan_changed_reconfirmation_required');

  const retryBlockedA = await retryPlannedReview(blockedA, {
    report: rp.direct,
    task: rp.task,
    selection: selA,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: spyTransport,
  });
  assert.equal(retryBlockedA.runStatus, 'blocked');
  assert.equal(retryBlockedA.blockReason, 'plan_confirmation_required');
  assert.equal(calls, 0);

  // 4. Mid-run revoked result cannot authorize retry without explicit expectedPlanId
  const fx = makeMultiPacketFixture(2);
  let revokeFlag = false;
  const revokedRes = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    getCurrentState: () => ({ selection: revokeFlag ? { changedPaths: ['mod1.ts'] } : fx.selection }),
    transport: async (_p, _m, pkt) => {
      revokeFlag = true;
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(revokedRes.revokedMidRun, true);

  let revokedRetryCalls = 0;
  const retryRevoked = await retryPlannedReview(revokedRes, {
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => {
      revokedRetryCalls++;
      return '{}';
    },
  });
  assert.equal(retryRevoked.runStatus, 'blocked');
  assert.equal(retryRevoked.blockReason, 'plan_confirmation_required');
  assert.equal(revokedRetryCalls, 0);
});

test('T1.3 & T1.4 · allowlist sanitization, UTF-16/UTF-8 dual limits, and DF-503 line-only span restriction', async (t) => {
  installNoRealFetchGuard(t);
  const rp = roundingPair();
  const sel = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(rp.direct, rp.task, { changedPaths: ['pricing.ts'] }),
  };
  const plan = planReview(rp.direct, rp.task, sel);
  const cleanPkt = sanitizeOutgoingPacket(plan.packets[0], plan.limits);
  assert.deepEqual(Object.keys(cleanPkt).sort(), [...ALLOWED_PACKET_KEYS].sort());

  // Forbidden top-level field
  assert.throws(
    () => sanitizeOutgoingPacket({ ...cleanPkt, manifest: { secret: true } }),
    (err) => err.code === 'forbidden_packet_field' && err.deliveryStatus === 'not_sent',
  );
  // Forbidden nested field
  assert.throws(
    () =>
      sanitizeOutgoingPacket({
        ...cleanPkt,
        files: [{ ...cleanPkt.files[0], privateNotes: ['leak'] }],
      }),
    (err) => err.code === 'forbidden_packet_field',
  );
  // Forbidden column span
  assert.throws(
    () =>
      sanitizeOutgoingPacket({
        ...cleanPkt,
        context: [{ ...cleanPkt.context[0], span: { ...cleanPkt.context[0].span, startCol: 1, endCol: 10 } }],
      }),
    (err) => err.code === 'forbidden_column_span',
  );

  // UTF-16 fits <= 300 chars, UTF-8 bytes > 300 bytes
  const emojiText = '🦊'.repeat(100); // 200 UTF-16 code units, 400 UTF-8 bytes
  const utf8Pkt = {
    part: 1,
    total: 1,
    requirements: ['Check UTF-8'],
    files: [{ path: 'u.ts', old: [], current: [[1, emojiText]] }],
    context: [],
  };
  const rawLen = JSON.stringify(utf8Pkt).length;
  const rawBytes = Buffer.byteLength(JSON.stringify(utf8Pkt), 'utf8');
  assert.ok(rawLen < 320 && rawBytes > 450);

  assert.throws(
    () => sanitizeOutgoingPacket(utf8Pkt, { maxPacketChars: rawLen + 50, maxPayloadBytes: rawBytes - 1 }),
    (err) => err.code === 'packet_budget_exceeded' && err.deliveryStatus === 'not_sent',
  );
  let fetcherCalls = 0;
  await assert.rejects(
    () =>
      generate('openai', 'gpt-5.4-mini', utf8Pkt, {
        env: MOCK_ENV,
        maxPacketChars: rawLen + 50,
        maxPayloadBytes: rawBytes - 1,
        fetcher: async () => {
          fetcherCalls++;
          return Response.json({});
        },
      }),
    (err) => err.code === 'payload_too_large' && err.deliveryStatus === 'not_sent',
  );
  assert.equal(fetcherCalls, 0);

  // T1.4: startCol/endCol requestedSpans still rejected by DF-503 line-only constraint
  const colSel = {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: 'billing.ts::renewPlan', side: 'current', startLine: 2, endLine: 2, startCol: 1, endCol: 10 },
    ],
  };
  const colPlan = planReview(rp.direct, rp.task, colSel);
  assert.equal(
    colPlan.manifest.items.some((i) => i.reason === 'missing_source'),
    true,
  );
  assert.equal(JSON.stringify(colPlan.packets).includes('renewPlan'), false);
});

test('T1.5 · mid-run revocation during Part 1 stops Part 2..N with 0 calls and strips old-plan findings', async (t) => {
  installNoRealFetchGuard(t);
  const fx = makeMultiPacketFixture(3);

  // Variant A: getCurrentState revokes mod2.ts & mod3.ts while Part 1 is running
  let callsA = 0;
  let revoked = false;
  const resA = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    getCurrentState: () => ({
      selection: revoked ? { changedPaths: ['mod1.ts'] } : fx.selection,
    }),
    transport: async (_p, _m, pkt) => {
      callsA++;
      if (pkt.part === 1) {
        revoked = true; // Revocation occurs while Part 1 is in flight
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(callsA, 1);
  assert.equal(resA.revokedMidRun, true);
  assert.equal(resA.runStatus, 'cancelled');
  assert.equal(resA.complete, false);
  assert.equal(resA.issues.length, 0);
  assert.deepEqual(resA.unprocessedParts, [2, 3]);
  assert.equal(resA.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
  assert.equal(resA.partOutcomes[2].deliveryStatus, 'cancelled_before_send');
  assert.ok(resA.nextPlan?.planId);
  assert.notEqual(resA.nextPlan.planId, fx.plan.planId);

  // Variant B: AbortSignal aborts Part 1 in flight + selection revoked
  let callsB = 0;
  const ctrl = new AbortController();
  const resB = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    signal: ctrl.signal,
    getCurrentState: () => ({
      selection: ctrl.signal.aborted ? { changedPaths: ['mod1.ts'] } : fx.selection,
    }),
    transport: async (_p, _m, pkt, { signal }) => {
      callsB++;
      ctrl.abort();
      if (signal.aborted) {
        const err = new Error('Đã dừng review.');
        err.code = 'aborted_in_flight';
        err.deliveryStatus = 'aborted_in_flight';
        throw err;
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(callsB, 1);
  assert.equal(resB.revokedMidRun, true);
  assert.equal(resB.runStatus, 'cancelled');
  assert.equal(resB.complete, false);
  assert.equal(resB.issues.length, 0);
  assert.equal(resB.partOutcomes[0].deliveryStatus, 'aborted_in_flight');
  assert.equal(resB.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
  assert.equal(resB.partOutcomes[2].deliveryStatus, 'cancelled_before_send');
  assert.ok(resB.nextPlan?.planId);
});

test('T1.5b · getCurrentState returning null/undefined or throwing fails closed without continuing or leaking findings', async (t) => {
  installNoRealFetchGuard(t);
  const fx = makeMultiPacketFixture(3);
  const rows = [{ kind: 'task', key: 't0', ids: [], text: fx.task }];

  // Variant 1: preCheck before Part 2 returns null (and undefined)
  for (const badState of [null, undefined]) {
    let calls = 0;
    let step = 0;
    const res = await runPlannedReview({
      report: fx.report,
      task: fx.task,
      selection: fx.selection,
      limits: fx.limits,
      expectedPlanId: fx.plan.planId,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      getCurrentState: () => {
        step++;
        if (step >= 3) return badState; // preCheck(1)->1, postCheck(1)->2, preCheck(2)->3
        return { selection: fx.selection };
      },
      transport: async (_p, _m, pkt) => {
        calls++;
        return makeValidReplyForPacket(pkt);
      },
    });
    assert.equal(calls, 1);
    assert.equal(res.liveStateUnavailable, true);
    assert.equal(res.runStatus, 'cancelled');
    assert.equal(res.complete, false);
    assert.equal(res.issues.length, 0);
    assert.ok(res.incompleteReasons.includes('live_state_unavailable'));
    assert.equal(res.partOutcomes[0].deliveryStatus, 'completed_valid');
    assert.equal(res.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
    assert.equal(res.partOutcomes[2].deliveryStatus, 'cancelled_before_send');

    const review = {
      findings: {},
      results: { t0: { status: 'pass' } },
      confirm: true,
      notes: [],
      viewed: fx.report.files.map((f) => f.path),
      ai: res,
    };
    attest(fx.report, rows, review);
    assert.equal(assess(fx.report, rows, review, []).status, 'review');
  }

  // Variant 2: preCheck before Part 2 rejects/throws with a secret in error message
  let callsThrow = 0;
  let stepThrow = 0;
  const resThrow = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    env: MOCK_ENV,
    getCurrentState: async () => {
      stepThrow++;
      if (stepThrow >= 3) {
        throw new Error(`Session store closed with ${MOCK_ENV.OPENAI_API_KEY}`);
      }
      return { selection: fx.selection };
    },
    transport: async (_p, _m, pkt) => {
      callsThrow++;
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(callsThrow, 1);
  assert.equal(resThrow.liveStateUnavailable, true);
  assert.equal(resThrow.runStatus, 'cancelled');
  assert.equal(resThrow.complete, false);
  assert.equal(resThrow.issues.length, 0);
  assert.equal(resThrow.partOutcomes[0].deliveryStatus, 'completed_valid');
  assert.equal(resThrow.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
  assert.equal(resThrow.partOutcomes[2].deliveryStatus, 'cancelled_before_send');
  assert.equal(JSON.stringify(resThrow).includes(MOCK_ENV.OPENAI_API_KEY), false);

  // Variant 3: postCheck immediately after Part 1 returns null
  let callsPostNull = 0;
  let stepPost = 0;
  const resPostNull = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    getCurrentState: () => {
      stepPost++;
      if (stepPost >= 2) return null; // postCheck right after Part 1
      return { selection: fx.selection };
    },
    transport: async (_p, _m, pkt) => {
      callsPostNull++;
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(callsPostNull, 1);
  assert.equal(resPostNull.liveStateUnavailable, true);
  assert.equal(resPostNull.runStatus, 'cancelled');
  assert.equal(resPostNull.complete, false);
  assert.equal(resPostNull.issues.length, 0);
  assert.equal(resPostNull.partOutcomes[0].deliveryStatus, 'sent_no_valid_result');
  assert.equal(resPostNull.partOutcomes[1].deliveryStatus, 'cancelled_before_send');
  assert.equal(resPostNull.partOutcomes[2].deliveryStatus, 'cancelled_before_send');
});

test('T2.1–T2.6 · verifies per-packet citations from files/context and rejects fabricated, same-line, cross-packet, and stale-plan claims', async (t) => {
  installNoRealFetchGuard(t);

  // T2.1: single-side & merged both-side context with sourceRefs
  const rp = roundingPair();
  const approvalsBoth = makeApprovals(
    rp.direct,
    rp.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === 'billing.ts::renewPlan',
  );
  const planBoth = planReview(rp.direct, rp.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: approvalsBoth,
  });
  const pktBoth = planBoth.packets[0];
  assert.equal(pktBoth.context[0].side, 'both');

  const validReply = JSON.stringify({
    planId: planBoth.planId,
    part: 1,
    summary: 'Kiểm tra hai phía và tệp thay đổi.',
    impact: 'Có thể mất làm tròn ở renewPlan.',
    findings: [
      {
        severity: 'high',
        requirement: 1,
        path: 'pricing.ts',
        side: 'current',
        line: 3,
        quote: 'return taxed;',
        title: 'Bỏ làm tròn',
        why: 'calculateTotal không còn làm tròn.',
        fix: 'Khôi phục Math.round.',
        test: 'Kiểm tra 19.99.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'billing.ts',
        side: 'old',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#old:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'Hàm gọi cũ không tự làm tròn',
        why: 'Phụ thuộc calculateTotal.',
        fix: 'Xác minh kỳ vọng.',
        test: 'Chạy ca renewPlan.',
      },
      {
        severity: 'low',
        requirement: 1,
        path: 'billing.ts',
        side: 'current',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#current:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'Hàm gọi mới không tự làm tròn',
        why: 'Phụ thuộc calculateTotal.',
        fix: 'Xác minh kỳ vọng.',
        test: 'Chạy ca renewPlan.',
      },
      {
        severity: 'low',
        requirement: 1,
        path: 'billing.ts',
        side: 'current',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#both:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'Nhận xét gắn ID chung khối both cho current',
        why: 'Dùng snippetId chung khi đúng side.',
        fix: 'Xác minh.',
        test: 'Test.',
      },
      {
        severity: 'low',
        requirement: 1,
        path: 'billing.ts',
        side: 'old',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#both:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'Nhận xét gắn ID chung khối both cho old',
        why: 'Dùng snippetId chung khi đúng side.',
        fix: 'Xác minh.',
        test: 'Test.',
      },
    ],
  });
  const verifiedBoth = verifyPacketReview(validReply, pktBoth, {
    expectedPlanId: planBoth.planId,
    expectedPart: 1,
    allPackets: planBoth.packets,
  });
  assert.equal(verifiedBoth.deliveryStatus, 'completed_valid');
  assert.equal(verifiedBoth.issues.length, 5);
  assert.equal(verifiedBoth.issues[0].evidenceSource, 'file');
  assert.equal(verifiedBoth.issues[1].evidenceSource, 'context');
  assert.equal(verifiedBoth.issues[1].snippetId, 'billing.ts::renewPlan#old:L2-L5');
  assert.equal(verifiedBoth.issues[2].snippetId, 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(verifiedBoth.issues[3].snippetId, 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(verifiedBoth.issues[4].snippetId, 'billing.ts::renewPlan#old:L2-L5');

  // Negative both-side binding: mismatched snippetId vs side in BOTH directions must be rejected as side_mismatch
  const crossSideRefReply = JSON.stringify({
    planId: planBoth.planId,
    part: 1,
    summary: 'Kiểm tra chéo phía snippetId trong khối both.',
    impact: 'Không được tự chuyển ref sang phía kia.',
    findings: [
      {
        severity: 'high',
        requirement: 1,
        path: 'billing.ts',
        side: 'current',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#old:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'side=current nhưng snippetId=#old',
        why: 'Sai phía nguồn.',
        fix: 'Loại bỏ.',
        test: 'Test.',
      },
      {
        severity: 'high',
        requirement: 1,
        path: 'billing.ts',
        side: 'old',
        line: 4,
        quote: 'return raw;',
        snippetId: 'billing.ts::renewPlan#current:L2-L5',
        nodeId: 'billing.ts::renewPlan',
        title: 'side=old nhưng snippetId=#current',
        why: 'Sai phía nguồn.',
        fix: 'Loại bỏ.',
        test: 'Test.',
      },
    ],
  });
  const crossSideRefVerified = verifyPacketReview(crossSideRefReply, pktBoth, {
    expectedPlanId: planBoth.planId,
    expectedPart: 1,
    allPackets: planBoth.packets,
  });
  assert.equal(crossSideRefVerified.valid, 0);
  assert.equal(crossSideRefVerified.allRejected, true);
  assert.equal(crossSideRefVerified.deliveryStatus, 'sent_no_valid_result');
  assert.deepEqual(
    crossSideRefVerified.rejectedDetails.map((d) => d.reason),
    ['side_mismatch', 'side_mismatch'],
  );

  const combinedBoth = combinePlannedReview(
    planBoth,
    [{ ...verifiedBoth, part: 1, total: 1, provider: 'openai', model: 'gpt-5.4-mini' }],
    { provider: 'openai', model: 'gpt-5.4-mini', task: rp.task },
  );
  const findingsOut = aiFindings(rp.direct, combinedBoth).filter((x) => Boolean(x.quote));
  assert.equal(findingsOut.length, 5);
  assert.equal(findingsOut[0].citation, 'matched');
  assert.equal(findingsOut[0].reasoning, 'unverified');
  assert.equal(findingsOut[1].planId, planBoth.planId);
  assert.equal(findingsOut[1].packetPart, 1);

  // T2.2: same-line getter/setter + fabricated quotes (empty, >500 chars, newline, wrong quote)
  const sla = sameLineAccessors();
  const getterApproval = makeApprovals(
    sla.report,
    sla.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === sla.getterId && c.side === 'current',
  );
  const slaPlan = planReview(sla.report, sla.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: getterApproval,
  });
  const slaPkt = slaPlan.packets[0];
  const badQuotesReply = JSON.stringify({
    summary: 'Kiểm tra getter',
    impact: 'Có thể ảnh hưởng.',
    findings: [
      {
        severity: 'high',
        requirement: 1,
        path: 'billing.ts',
        side: 'current',
        line: 2,
        quote: 'set price(x: number) { calc(x); }', // Unapproved setter on same line!
        title: 'Trích setter chưa duyệt',
        why: 'Cùng dòng với getter.',
        fix: 'Loại bỏ.',
        test: 'Test.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'pricing.ts',
        side: 'current',
        line: 1,
        quote: 'a\nb', // Newline in quote
        title: 'Xuống dòng',
        why: 'Sai.',
        fix: 'Sửa.',
        test: 'Test.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'pricing.ts',
        side: 'current',
        line: 1,
        quote: 'x'.repeat(501), // >500 chars
        title: 'Quá dài',
        why: 'Sai.',
        fix: 'Sửa.',
        test: 'Test.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'pricing.ts',
        side: 'current',
        line: 1,
        quote: '', // empty
        title: 'Rỗng',
        why: 'Sai.',
        fix: 'Sửa.',
        test: 'Test.',
      },
    ],
  });
  const slaVerified = verifyPacketReview(badQuotesReply, slaPkt, {
    expectedPlanId: slaPlan.planId,
    expectedPart: 1,
  });
  assert.equal(slaVerified.valid, 0);
  assert.equal(slaVerified.allRejected, true);
  assert.equal(slaVerified.deliveryStatus, 'sent_no_valid_result');
  assert.deepEqual(
    slaVerified.rejectedDetails.map((d) => d.reason),
    ['fabricated_quote', 'fabricated_quote', 'fabricated_quote', 'fabricated_quote'],
  );

  // T2.3: line_not_in_packet, side_mismatch, path_not_in_packet
  const t23Reply = JSON.stringify({
    summary: 'Kiểm tra sai vị trí',
    impact: 'Kiểm tra.',
    findings: [
      {
        severity: 'medium',
        requirement: 1,
        path: 'billing.ts',
        side: 'old', // Only current was approved!
        line: 2,
        quote: 'get price() { return calc(12); }',
        title: 'Sai phía',
        why: 'Old chưa duyệt.',
        fix: 'Kiểm tra.',
        test: 'Test.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'unknown.ts',
        side: 'current',
        line: 1,
        quote: 'foo',
        title: 'Sai file',
        why: 'Không có trong gói.',
        fix: 'Kiểm tra.',
        test: 'Test.',
      },
      {
        severity: 'medium',
        requirement: 1,
        path: 'pricing.ts',
        side: 'current',
        line: 99,
        quote: 'return x',
        title: 'Sai dòng',
        why: 'Không có dòng 99.',
        fix: 'Kiểm tra.',
        test: 'Test.',
      },
    ],
  });
  const t23Verified = verifyPacketReview(t23Reply, slaPkt, {
    expectedPlanId: slaPlan.planId,
    expectedPart: 1,
  });
  assert.deepEqual(
    t23Verified.rejectedDetails.map((d) => d.reason),
    ['side_mismatch', 'path_not_in_packet', 'line_not_in_packet'],
  );

  // T2.4: cross_packet_citation on split file and split context snippet
  const longFileLines = Array.from({ length: 40 }, (_, idx) => `export const v${idx + 1} = ${idx + 1};`).join(
    '\n',
  );
  const splitCtxLines = [
    "import { v1 } from './big';",
    'export function callBig() {',
    ...Array.from({ length: 25 }, (_, idx) => `  const a${idx + 1} = v1 + ${idx};`),
    '  return a1;',
    '}',
  ].join('\n');
  const splitReport = analyze(
    new Map([
      ['big.ts', 'export const v1 = 0;'],
      ['caller.ts', splitCtxLines],
    ]),
    new Map([
      ['big.ts', longFileLines],
      ['caller.ts', splitCtxLines],
    ]),
    { ...meta, task: 'Kiểm tra trích dẫn chéo gói trên tệp và đoạn tách.' },
  );
  const splitApprovals = makeApprovals(
    splitReport,
    splitReport.metadata.task,
    { changedPaths: ['big.ts'] },
    (c) => c.nodeId === 'caller.ts::callBig' && c.side === 'current',
  );
  const splitPlan = planReview(
    splitReport,
    splitReport.metadata.task,
    { changedPaths: ['big.ts'], approvedContexts: splitApprovals },
    { maxPacketChars: 1300, maxPayloadBytes: 2000, maxRequests: 10 },
  );
  assert.ok(splitPlan.packets.length >= 2);
  const part1 = splitPlan.packets[0];
  const part2 = splitPlan.packets.find((p) => p.part > 1 && p.files.some((f) => f.path === 'big.ts'));
  const lineInPart2 = part2.files[0].current[0];
  const ctxSplitPkts = splitPlan.packets.filter((p) => p.context.some((c) => c.path === 'caller.ts'));
  assert.ok(ctxSplitPkts.length >= 2);
  const ctxPart1 = ctxSplitPkts[0];
  const ctxPart2Line = ctxSplitPkts[1].context[0].lines[0];

  const crossFileRes = verifyPacketReview(
    JSON.stringify({
      summary: 'Chéo gói file',
      impact: 'Không hợp lệ',
      findings: [
        {
          severity: 'high',
          requirement: 1,
          path: 'big.ts',
          side: 'current',
          line: lineInPart2[0],
          quote: lineInPart2[1],
          title: 'Trích dòng của Part 2 từ Part 1',
          why: 'Chéo gói.',
          fix: 'Sửa.',
          test: 'Test.',
        },
      ],
    }),
    part1,
    { expectedPlanId: splitPlan.planId, expectedPart: part1.part, allPackets: splitPlan.packets },
  );
  assert.equal(crossFileRes.rejectedDetails[0].reason, 'cross_packet_citation');
  assert.equal(crossFileRes.deliveryStatus, 'sent_no_valid_result');

  const crossCtxRes = verifyPacketReview(
    JSON.stringify({
      summary: 'Chéo gói context',
      impact: 'Không hợp lệ',
      findings: [
        {
          severity: 'high',
          requirement: 1,
          path: 'caller.ts',
          side: 'current',
          line: ctxPart2Line[0],
          quote: ctxPart2Line[1].trim(),
          title: 'Trích dòng context ở gói khác',
          why: 'Chéo gói.',
          fix: 'Sửa.',
          test: 'Test.',
        },
      ],
    }),
    ctxPart1,
    { expectedPlanId: splitPlan.planId, expectedPart: ctxPart1.part, allPackets: splitPlan.packets },
  );
  assert.equal(crossCtxRes.rejectedDetails[0].reason, 'cross_packet_citation');

  // T2.5 & T2.6: stale_plan + 100% rejected -> sent_no_valid_result + ai:invalid check
  const staleRes = verifyPacketReview(
    makeValidReplyForPacket(slaPkt, { planId: 'plan:old_revoked_id' }),
    slaPkt,
    { expectedPlanId: slaPlan.planId, expectedPart: 1 },
  );
  assert.equal(staleRes.stalePlan, true);
  assert.equal(staleRes.issues.length, 0);
  assert.equal(staleRes.rejectedDetails[0].reason, 'stale_plan');
  assert.equal(staleRes.deliveryStatus, 'sent_no_valid_result');

  const combinedInvalid = combinePlannedReview(
    slaPlan,
    [{ ...staleRes, part: 1, total: 1, provider: 'openai', model: 'gpt-5.4-mini' }],
    { provider: 'openai', model: 'gpt-5.4-mini', task: sla.task },
  );
  const invalidChecks = aiFindings(sla.report, combinedInvalid);
  assert.ok(invalidChecks.some((f) => f.id === 'ai:invalid' && f.kind === 'check'));
  assert.ok(invalidChecks.some((f) => f.id === 'ai:incomplete' && f.kind === 'check'));
});

test('T3.1–T3.5 · partial failures, malformed JSON, cancellation, total failure, and A10/A11/assess safety', async (t) => {
  installNoRealFetchGuard(t);
  const fx = makeMultiPacketFixture(3);

  // T3.1: Part 1 ok, Part 2 timeout (transport_unknown), Part 3 ok
  const partialTimeout = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 2) {
        const err = new Error('Quá thời gian chờ model.');
        err.code = 'timeout';
        err.deliveryStatus = 'transport_unknown';
        throw err;
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(partialTimeout.runStatus, 'partial');
  assert.equal(partialTimeout.complete, false);
  assert.deepEqual(partialTimeout.completedParts, [1, 3]);
  assert.deepEqual(partialTimeout.failedParts, [2]);
  assert.equal(partialTimeout.partOutcomes[1].deliveryStatus, 'transport_unknown');
  assert.equal(partialTimeout.issues.length, 2);

  // T3.2: Part 1 ok, Part 2 invalid JSON (sent_no_valid_result), Part 3 ok
  const partialBadJson = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => (pkt.part === 2 ? 'not valid json {' : makeValidReplyForPacket(pkt)),
  });
  assert.equal(partialBadJson.runStatus, 'partial');
  assert.deepEqual(partialBadJson.completedParts, [1, 3]);
  assert.deepEqual(partialBadJson.failedParts, [2]);
  assert.equal(partialBadJson.partOutcomes[1].deliveryStatus, 'sent_no_valid_result');
  assert.equal(partialBadJson.issues.length, 2);

  // T3.3: Pre-aborted (0 calls) + mid-run abort at Part 2
  const preCtrl = new AbortController();
  preCtrl.abort();
  let preCalls = 0;
  const preCancelled = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    signal: preCtrl.signal,
    transport: async () => {
      preCalls++;
      return '{}';
    },
  });
  assert.equal(preCalls, 0);
  assert.equal(preCancelled.runStatus, 'cancelled');
  assert.equal(preCancelled.deliveryStatus, 'cancelled_before_send');
  assert.deepEqual(preCancelled.unprocessedParts, [1, 2, 3]);

  const midCtrl = new AbortController();
  let midCalls = 0;
  const midAborted = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    signal: midCtrl.signal,
    transport: async (_p, _m, pkt) => {
      midCalls++;
      if (pkt.part === 2) {
        midCtrl.abort();
        throw new Error('Aborted in flight');
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.equal(midCalls, 2);
  assert.equal(midAborted.runStatus, 'partial');
  assert.equal(midAborted.partOutcomes[0].deliveryStatus, 'completed_valid');
  assert.equal(midAborted.partOutcomes[1].deliveryStatus, 'aborted_in_flight');
  assert.equal(midAborted.partOutcomes[2].deliveryStatus, 'cancelled_before_send');

  // T3.4: Total failure + secret scrubbing
  const totalFailed = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    env: MOCK_ENV,
    transport: async () => {
      throw new Error(`Provider failed with ${MOCK_ENV.OPENAI_API_KEY} and Bearer secret-xyz`);
    },
  });
  assert.equal(totalFailed.runStatus, 'failed');
  assert.equal(totalFailed.issues.length, 0);
  assert.deepEqual(totalFailed.failedParts, [1, 2, 3]);
  assert.equal(JSON.stringify(totalFailed).includes(MOCK_ENV.OPENAI_API_KEY), false);
  assert.equal(JSON.stringify(totalFailed).includes('secret-xyz'), false);

  // T3.5: assess() stays 'review' on partial/failed; A10 unverified; A11 retained blocker preserved
  const rows = [{ kind: 'task', key: 't0', ids: [], text: fx.task }];
  const review = {
    findings: {},
    results: { t0: { status: 'pass' } },
    confirm: true,
    notes: [],
    viewed: fx.report.files.map((f) => f.path),
    ai: partialTimeout,
  };
  attest(fx.report, rows, review);
  const state1 = assess(fx.report, rows, review, []);
  assert.equal(state1.status, 'review'); // Never 'ready' when partial!
  const findingId = state1.items.find((x) => x.quote)?.id;
  assert.ok(findingId);
  assert.equal(state1.items.find((x) => x.id === findingId).reasoning, 'unverified'); // A10

  // Confirm blocker on finding, then replaceAI with totalFailed -> A11 retains blocker ('changes')
  review.findings[findingId] = { status: 'fail', note: 'Confirmed regression' };
  replaceAI(review, totalFailed, fx.report);
  const state2 = assess(fx.report, rows, review, []);
  assert.equal(state2.status, 'changes');
  assert.ok(state2.items.some((x) => x.id === findingId && x.prior === true));
});

test('T3.6 · classifies abort/timeout during HTTP 200 body read distinctly from malformed JSON', async (t) => {
  const getRealFetch = installNoRealFetchGuard(t);
  const fx = makeMultiPacketFixture(2);

  // 1. HTTP 200 followed by AbortSignal abort while reading body -> aborted_in_flight + stops Part 2
  const abortCtrl = new AbortController();
  let abortCalls = 0;
  const bodyAbortRes = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    signal: abortCtrl.signal,
    env: MOCK_ENV,
    fetcher: async () => {
      abortCalls++;
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise(() => {
            setTimeout(() => abortCtrl.abort(), 10);
          }),
      };
    },
  });
  assert.equal(abortCalls, 1);
  assert.equal(bodyAbortRes.runStatus, 'failed');
  assert.equal(bodyAbortRes.deliveryStatus, 'aborted_in_flight');
  assert.equal(bodyAbortRes.complete, false);
  assert.equal(bodyAbortRes.partOutcomes[0].deliveryStatus, 'aborted_in_flight');
  assert.equal(bodyAbortRes.partOutcomes[0].errorCode, 'aborted_in_flight');
  assert.equal(bodyAbortRes.partOutcomes[1].deliveryStatus, 'cancelled_before_send');

  // 2. HTTP 200 followed by timeout while reading body -> timeout / transport_unknown on Part 1, Part 2 succeeds
  let timeoutCalls = 0;
  const keepAlive = setInterval(() => {}, 50);
  let bodyTimeoutRes;
  try {
    bodyTimeoutRes = await runPlannedReview({
      report: fx.report,
      task: fx.task,
      selection: fx.selection,
      limits: fx.limits,
      expectedPlanId: fx.plan.planId,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      timeoutMs: 30,
      env: MOCK_ENV,
      fetcher: async (_url, init) => {
        timeoutCalls++;
        const pkt = extractPacketFromWireBody('openai', init.body);
        if (pkt.part === 1) {
          return {
            ok: true,
            status: 200,
            json: () => new Promise(() => {}),
          };
        }
        return Response.json(makeAdapterResponsePayload('openai', makeValidReplyForPacket(pkt)));
      },
    });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(timeoutCalls, 2);
  assert.equal(bodyTimeoutRes.runStatus, 'partial');
  assert.deepEqual(bodyTimeoutRes.failedParts, [1]);
  assert.deepEqual(bodyTimeoutRes.completedParts, [2]);
  assert.equal(bodyTimeoutRes.partOutcomes[0].deliveryStatus, 'transport_unknown');
  assert.equal(bodyTimeoutRes.partOutcomes[0].errorCode, 'timeout');
  assert.equal(bodyTimeoutRes.partOutcomes[1].deliveryStatus, 'completed_valid');

  // 3. HTTP 200 with genuinely non-JSON body -> invalid_api_json / sent_no_valid_result on Part 1, Part 2 succeeds
  let badJsonCalls = 0;
  const bodyInvalidJsonRes = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    env: MOCK_ENV,
    fetcher: async (_url, init) => {
      badJsonCalls++;
      const pkt = extractPacketFromWireBody('openai', init.body);
      if (pkt.part === 1) {
        return new Response('<html>not json</html>', { status: 200 });
      }
      return Response.json(makeAdapterResponsePayload('openai', makeValidReplyForPacket(pkt)));
    },
  });
  assert.equal(badJsonCalls, 2);
  assert.equal(bodyInvalidJsonRes.runStatus, 'partial');
  assert.deepEqual(bodyInvalidJsonRes.failedParts, [1]);
  assert.deepEqual(bodyInvalidJsonRes.completedParts, [2]);
  assert.equal(bodyInvalidJsonRes.partOutcomes[0].deliveryStatus, 'sent_no_valid_result');
  assert.equal(bodyInvalidJsonRes.partOutcomes[0].errorCode, 'invalid_api_json');
  assert.equal(bodyInvalidJsonRes.partOutcomes[1].deliveryStatus, 'completed_valid');
  assert.equal(getRealFetch(), 0);
});

test('T4.1 · 4 adapters execute through runPlannedReview via mock fetcher and inspect wire bodies with 0 real network calls', async (t) => {
  const getRealFetch = installNoRealFetchGuard(t);
  const rp = roundingPair();
  const plan = planReview(rp.direct, rp.task, { changedPaths: ['pricing.ts'] });
  const pktReply = makeValidReplyForPacket(plan.packets[0]);

  const adapterCases = [
    ['openai', '/v1/responses'],
    ['anthropic', '/v1/messages'],
    ['gemini', '/v1beta/models/gemini-3.8-flash:generateContent'],
    ['ollama', '/api/chat'],
  ];

  for (const [provider, endpoint] of adapterCases) {
    const model = provider === 'gemini' ? 'gemini-3.8-flash' : 'mine-model';
    const captured = [];
    const res = await runPlannedReview({
      report: rp.direct,
      task: rp.task,
      selection: { changedPaths: ['pricing.ts'] },
      expectedPlanId: plan.planId,
      provider,
      model,
      timeoutMs: 1500,
      env: MOCK_ENV,
      fetcher: async (url, init) => {
        captured.push({ url, body: init.body });
        return Response.json(makeAdapterResponsePayload(provider, pktReply));
      },
    });
    assert.equal(res.runStatus, 'completed');
    assert.equal(res.provider, provider);
    assert.equal(res.model, model);
    assert.equal(res.issues.length, 1);
    assert.equal(captured.length, 1);
    assert.ok(captured[0].url.endsWith(endpoint));
    assert.equal(captured[0].body.includes(MOCK_ENV.OPENAI_API_KEY), false);
    assert.equal(captured[0].body.includes(MOCK_ENV.ANTHROPIC_API_KEY), false);
    assert.equal(captured[0].body.includes(MOCK_ENV.GEMINI_API_KEY), false);
    assert.equal(captured[0].body.includes('manifest'), false);
    const wirePacket = extractPacketFromWireBody(provider, captured[0].body);
    assert.equal(Object.hasOwn(wirePacket, 'callers'), false);
    assert.equal(Object.hasOwn(wirePacket, 'manifest'), false);
    assert.deepEqual(Object.keys(wirePacket).sort(), [...ALLOWED_PACKET_KEYS].sort());
    assert.deepEqual(wirePacket, plan.packets[0]);
  }
  assert.equal(getRealFetch(), 0);
});

test('T4.2 · real generate()+fetcher wire body diff before vs after revocation across 4 adapters proves 0 revoked markers and 0/7 CANARIES even on retry', async (t) => {
  const getRealFetch = installNoRealFetchGuard(t);
  const leak = leakAndExclusion();
  const canaryEnv = {
    OPENAI_API_KEY: CANARIES.mockKey,
    ANTHROPIC_API_KEY: CANARIES.mockKey,
    GEMINI_API_KEY: CANARIES.mockKey,
  };
  const pad = 'x'.repeat(250);
  const revokeCtxCode = [
    "import { calculateTotal } from './pricing';",
    'export function approvedCaller(x: number) {',
    '  const marker = "REVOKE_CTX_MARKER_504";',
    '  return marker ? calculateTotal(x) : 0;',
    '}',
  ].join('\n');
  const revokeFileCode = [
    `// ${pad}`,
    'export function secondaryFlow(x: number) {',
    '  const marker = "REVOKE_FILE_MARKER_504";',
    '  return x + 1;',
    '}',
  ].join('\n');
  const pricingOld = `// ${pad}\nexport function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }`;
  const pricingCurrent = `// ${pad}\nexport function calculateTotal(x: number) { return x * 1.08; }`;
  const privateCaller = [
    "import { calculateTotal } from '../pricing';",
    `export function ${CANARIES.unapprovedCallerName}(x: number) {`,
    `  const marker = '${CANARIES.unapprovedCallerBody}';`,
    '  return marker ? calculateTotal(x) : 0;',
    '}',
  ].join('\n');
  const secretInternal = [
    "import { calculateTotal } from '../pricing';",
    `export function secretCalc(x: number) { const k = '${CANARIES.excludedPath}'; return k ? calculateTotal(x) : 0; }`,
  ].join('\n');
  const vendorThirdParty =
    "import { calculateTotal } from '../pricing';\nexport function thirdParty(x: number) { return calculateTotal(x); }";
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['approved.ts', revokeCtxCode],
      ['secondary.ts', 'export function secondaryFlow(x: number) { return x; }'],
      ['private/caller.ts', privateCaller],
      ['secrets/internal.ts', secretInternal],
      ['vendor/thirdparty.ts', vendorThirdParty],
      ['.difffox-rules.json', '{}'],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['approved.ts', revokeCtxCode],
      ['secondary.ts', revokeFileCode],
      ['private/caller.ts', privateCaller],
      ['secrets/internal.ts', secretInternal],
      ['vendor/thirdparty.ts', vendorThirdParty],
      ['.difffox-rules.json', leak.headUntrustedRules],
    ]),
    { ...meta, task: leak.task },
  );

  const tv = computeTaskVersion(leak.task);
  const approvalsBefore = makeApprovals(
    report,
    leak.task,
    { changedPaths: ['pricing.ts', 'secondary.ts'], excludedPaths: leak.excludedPaths },
    (c) => c.nodeId === 'approved.ts::approvedCaller',
  );
  assert.ok(approvalsBefore.length >= 1);

  const selBefore = {
    changedPaths: ['pricing.ts', 'secondary.ts'],
    excludedPaths: leak.excludedPaths,
    approvedContexts: approvalsBefore,
    taskVersion: tv,
  };
  const singlePktSize = JSON.stringify(
    planReview(report, leak.task, { changedPaths: ['pricing.ts'], excludedPaths: leak.excludedPaths })
      .packets[0],
  ).length;
  const limits = {
    maxPacketChars: singlePktSize + 150,
    maxPayloadBytes: 44000,
    maxRequests: 10,
  };
  const planBefore = planReview(report, leak.task, selBefore, limits);
  assert.ok(planBefore.packets.length >= 2);

  const selAfter = {
    changedPaths: ['pricing.ts'],
    excludedPaths: [...leak.excludedPaths, 'secondary.ts'],
    approvedContexts: [],
    taskVersion: tv,
  };

  for (const [provider, model] of [
    ['openai', 'gpt-5.4-mini'],
    ['anthropic', 'claude-sonnet-5-5'],
    ['gemini', 'gemini-3.8-flash'],
    ['ollama', 'qwen2.5-coder:7b'],
  ]) {
    const beforeBodies = [];
    const prevPartial = await runPlannedReview({
      report,
      task: leak.task,
      selection: selBefore,
      limits,
      expectedPlanId: planBefore.planId,
      provider,
      model,
      env: canaryEnv,
      fetcher: async (_url, init) => {
        beforeBodies.push(init.body);
        const pkt = extractPacketFromWireBody(provider, init.body);
        if (pkt.part === 2) throw new Error('ETIMEDOUT');
        return Response.json(makeAdapterResponsePayload(provider, makeValidReplyForPacket(pkt)));
      },
    });
    assert.equal(prevPartial.runStatus, 'partial');
    const beforeJoined = beforeBodies.join('\n');
    assert.equal(beforeJoined.includes('REVOKE_CTX_MARKER_504'), true);
    assert.equal(beforeJoined.includes('REVOKE_FILE_MARKER_504'), true);
    for (const canary of Object.values(CANARIES)) {
      assert.equal(beforeJoined.includes(canary), false);
    }

    // Blocked retry without confirmation -> 0 fetcher calls
    let blockedFetcherCalls = 0;
    const blockedRetry = await retryPlannedReview(prevPartial, {
      report,
      task: leak.task,
      selection: selAfter,
      limits,
      expectedPlanId: planBefore.planId,
      provider,
      model,
      env: canaryEnv,
      fetcher: async () => {
        blockedFetcherCalls++;
        return Response.json({});
      },
    });
    assert.equal(blockedRetry.runStatus, 'blocked');
    assert.equal(blockedRetry.blockReason, 'plan_changed_reconfirmation_required');
    assert.equal(blockedFetcherCalls, 0);
    assert.notEqual(blockedRetry.nextPlan.planId, planBefore.planId);

    // Retrying the blocked result without expectedPlanId must ALSO make 0 fetcher calls
    const retryBlockedAgain = await retryPlannedReview(blockedRetry, {
      report,
      task: leak.task,
      selection: selAfter,
      limits,
      provider,
      model,
      env: canaryEnv,
      fetcher: async () => {
        blockedFetcherCalls++;
        return Response.json({});
      },
    });
    assert.equal(retryBlockedAgain.runStatus, 'blocked');
    assert.equal(retryBlockedAgain.blockReason, 'plan_confirmation_required');
    assert.equal(blockedFetcherCalls, 0);

    // Reconfirmed retry through real generate() + mock fetcher -> 0 revoked markers & 0/7 CANARIES in EVERY wire body
    const afterBodies = [];
    const afterConfirmed = await retryPlannedReview(prevPartial, {
      report,
      task: leak.task,
      selection: selAfter,
      limits,
      expectedPlanId: blockedRetry.nextPlan.planId,
      provider,
      model,
      env: canaryEnv,
      fetcher: async (_url, init) => {
        afterBodies.push(init.body);
        const pkt = extractPacketFromWireBody(provider, init.body);
        return Response.json(makeAdapterResponsePayload(provider, makeValidReplyForPacket(pkt)));
      },
    });
    assert.equal(afterConfirmed.runStatus, 'completed');
    assert.ok(afterBodies.length >= 1);
    for (const rawBody of afterBodies) {
      assert.equal(rawBody.includes('REVOKE_CTX_MARKER_504'), false);
      assert.equal(rawBody.includes('REVOKE_FILE_MARKER_504'), false);
      for (const canary of Object.values(CANARIES)) {
        assert.equal(rawBody.includes(canary), false);
      }
      const wirePacket = extractPacketFromWireBody(provider, rawBody);
      assert.deepEqual(Object.keys(wirePacket).sort(), [...ALLOWED_PACKET_KEYS].sort());
    }
  }
  assert.equal(getRealFetch(), 0);
});

test('T4.3a & T4.3b · retry reuses Part 1 only for identical (planId, provider, model, packetHash) and blocks model/provider switch', async (t) => {
  installNoRealFetchGuard(t);
  const fx = makeMultiPacketFixture(2);

  // Run 1: Part 1 succeeds, Part 2 times out
  const run1Calls = [];
  const run1 = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: fx.plan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      run1Calls.push(pkt.part);
      if (pkt.part === 2) {
        const err = new Error('timeout');
        err.code = 'timeout';
        err.deliveryStatus = 'transport_unknown';
        throw err;
      }
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.deepEqual(run1Calls, [1, 2]);
  assert.equal(run1.runStatus, 'partial');
  assert.deepEqual(run1.completedParts, [1]);
  assert.deepEqual(run1.failedParts, [2]);

  // T4.3a (1): retry WITHOUT expectedPlanId must stay blocked (plan_confirmation_required, 0 calls)
  let unconfirmedRetryCalls = 0;
  const retryMissingId = await retryPlannedReview(run1, {
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => {
      unconfirmedRetryCalls++;
      return '{}';
    },
  });
  assert.equal(retryMissingId.runStatus, 'blocked');
  assert.equal(retryMissingId.blockReason, 'plan_confirmation_required');
  assert.equal(retryMissingId.deliveryStatus, 'not_sent');
  assert.equal(retryMissingId.nextPlan?.planId, run1.planId);
  assert.equal(unconfirmedRetryCalls, 0);

  // T4.3a (2): retry WITH confirmed expectedPlanId and SAME (planId, provider, model) sends ONLY Part 2
  const retrySameCalls = [];
  const retrySame = await retryPlannedReview(run1, {
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: run1.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      retrySameCalls.push(pkt.part);
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.deepEqual(retrySameCalls, [2]);
  assert.equal(retrySame.runStatus, 'completed');
  assert.equal(retrySame.partOutcomes[0].reused, true);
  assert.equal(retrySame.partOutcomes[1].reused, false);
  assert.equal(retrySame.issues.length, 2);

  // T4.3b: retry WITH confirmed expectedPlanId after changing model OR provider -> blocked fail-closed (0 calls, no mixing)
  let switchCalls = 0;
  const blockedModelSwitch = await retryPlannedReview(run1, {
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: run1.planId,
    provider: 'openai',
    model: 'gpt-5.4',
    transport: async () => {
      switchCalls++;
      return '{}';
    },
  });
  assert.equal(blockedModelSwitch.runStatus, 'blocked');
  assert.equal(blockedModelSwitch.blockReason, 'provider_or_model_changed');
  assert.equal(switchCalls, 0);

  const blockedProviderSwitch = await retryPlannedReview(run1, {
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: run1.planId,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    transport: async () => {
      switchCalls++;
      return '{}';
    },
  });
  assert.equal(blockedProviderSwitch.runStatus, 'blocked');
  assert.equal(blockedProviderSwitch.blockReason, 'provider_or_model_changed');
  assert.equal(switchCalls, 0);

  // Fresh run on the new model with confirmed expectedPlanId sends ALL packets (2 calls, homogeneous source)
  const freshCalls = [];
  const freshNewModel = await runPlannedReview({
    report: fx.report,
    task: fx.task,
    selection: fx.selection,
    limits: fx.limits,
    expectedPlanId: blockedModelSwitch.nextPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4',
    transport: async (_p, _m, pkt) => {
      freshCalls.push(pkt.part);
      return makeValidReplyForPacket(pkt);
    },
  });
  assert.deepEqual(freshCalls, [1, 2]);
  assert.equal(freshNewModel.runStatus, 'completed');
  assert.equal(freshNewModel.model, 'gpt-5.4');
  assert.equal(freshNewModel.executionKey, makeExecutionKey(fx.plan.planId, 'openai', 'gpt-5.4'));

  // Negative test: combinePlannedReview rejects mixed provider / model / planId outcomes
  const p1Outcome = run1.partOutcomes[0];
  const p2OtherModel = {
    ...retrySame.partOutcomes[1],
    model: 'gpt-5.4',
  };
  assert.throws(
    () =>
      combinePlannedReview(fx.plan, [p1Outcome, p2OtherModel], {
        provider: 'openai',
        model: 'gpt-5.4-mini',
        task: fx.task,
      }),
    (err) => err.code === 'model_mismatch',
  );
  assert.throws(
    () =>
      combinePlannedReview(fx.plan, [p1Outcome, { ...retrySame.partOutcomes[1], provider: 'gemini' }], {
        provider: 'openai',
        model: 'gpt-5.4-mini',
        task: fx.task,
      }),
    (err) => err.code === 'provider_mismatch',
  );
  assert.throws(
    () =>
      combinePlannedReview(fx.plan, [p1Outcome, { ...retrySame.partOutcomes[1], planId: 'plan:other' }], {
        provider: 'openai',
        model: 'gpt-5.4-mini',
        task: fx.task,
      }),
    (err) => err.code === 'plan_id_mismatch',
  );
});

test('B09 & helpers · src/plan.mjs and src/context.mjs remain isolated and packetHash/DELIVERY_STATUSES stay deterministic', () => {
  for (const relPath of ['src/plan.mjs', 'src/context.mjs']) {
    const src = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.equal(/run\.mjs|providers\.mjs|server\.mjs|node:http|node:https|node:net/.test(src), false);
    assert.equal(/\bfetch\s*\(/.test(src), false);
  }
  const rp = roundingPair();
  const plan = planReview(rp.direct, rp.task, { changedPaths: ['pricing.ts'] });
  assert.equal(packetHash(plan.packets[0]), packetHash(structuredClone(plan.packets[0])));
  assert.equal(DELIVERY_STATUSES.length, 9);
});
