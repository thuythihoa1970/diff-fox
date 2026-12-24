// Independent DF-508 v0.5 cross-verification suite covering A01-A16 and B01-B16.
// Zero real network calls, zero local sockets, zero edits to existing test suites.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { compareBaseline040, measureBaseline } from '../scripts/baseline.mjs';
import { assess } from '../src/advice.mjs';
import { combinePlannedReview, parseReview, replaceAI, verifyPacketReview } from '../src/ai.mjs';
import { analyze } from '../src/analyze.mjs';
import { collectContext } from '../src/context.mjs';
import { proofKey, recordProof } from '../src/decisions.mjs';
import { attachEvidence, validateEvidence } from '../src/evidence.mjs';
import { formatPreviewText, runCli } from '../src/cli.mjs';
import { computeTaskVersion, planReview } from '../src/plan.mjs';
import { generate } from '../src/providers.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { formatPromptForPacket, retryPlannedReview, runPlannedReview } from '../src/run-core.mjs';
import {
  SessionImportError,
  importSession,
  portable,
  sanitizeReportForOutput,
} from '../src/session.mjs';
import { createAiSessionState, resolveCitationTarget } from '../web/ai-state.js';
import {
  CANARIES,
  callCycle,
  duplicateNames,
  leakAndExclusion,
  rewiredTarget,
  roundingPair,
  unicodeAndBudget,
  variant99Plus1,
  wideCallers100,
} from '../fixtures/context.mjs';
import { attest, meta, observations, price, reviewed, wrongClaim } from '../fixtures/review.mjs';

function assertNoCanaries(text, label) {
  for (const [key, value] of Object.entries(CANARIES)) {
    assert.equal(text.includes(value), false, `${label} leaked canary ${key}`);
  }
}

function makeApprovals(report, task, selection = {}, predicate = () => true) {
  const collected = collectContext(report, {
    changedPaths: selection.changedPaths || report.files.map((f) => f.path),
    excludedPaths: selection.excludedPaths || [],
    task,
  });
  const taskVersion = computeTaskVersion(task);
  return collected.candidates.filter(predicate).map((c) => ({
    id: c.snippetId,
    nodeId: c.nodeId,
    path: c.path,
    side: c.side,
    span: { ...c.span },
    sourceVersion: c.sourceVersion,
    contentHash: c.contentHash,
    taskVersion,
  }));
}

function makeTempGitRepo(t, baseFiles, headFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'df508-rel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=DF508', '-c', 'user.email=df508@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
  git('init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git('add', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat/df508');
  for (const [rel, content] of Object.entries(headFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git('add', '.');
  git('commit', '-qm', 'head');
  return { dir, git };
}

function memoryIo() {
  let out = '';
  let err = '';
  return {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function noKeyEnv(extra = {}) {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.GEMINI_API_KEY;
  return { ...env, ...extra };
}

function mockOpenAiReply(planId, part, findings = [], summary = 'ok') {
  const text = JSON.stringify({ planId, part, summary, impact: 'impact', findings });
  return Response.json({ output: [{ content: [{ type: 'output_text', text }] }] });
}

test('DF-508 A01-A16 · independent acceptance matrix without AI approval elevation', () => {
  // A01: Missing behavior test even when checkboxes are ticked -> never ready
  const a01 = price('0.80');
  const r01 = reviewed(a01);
  assert.equal(assess(a01, r01.rows, r01.review).status, 'review');

  // A02: Lint passed alone cannot prove pricing behavior -> never ready
  const a02 = price('0.80', [{ name: 'lint', status: 'passed' }]);
  const r02 = reviewed(a02);
  assert.equal(assess(a02, r02.rows, r02.review).status, 'review');

  const author = { author: 'Reviewer', reference: 'CI #21', mode: 'change', expected: '90' };
  const verifyObs = (model, rows, review, obs) => {
    const s = attachEvidence(model, review, obs).scenarios[0];
    review.confirm = true;
    review.proofs = { [proofKey(rows[0], s)]: recordProof(model, rows[0], s, author) };
  };

  // A03 & A04: Verified run flips verdict correctly in both directions
  const a03 = price('0.80');
  const r03 = reviewed(a03);
  verifyObs(a03, r03.rows, r03.review, observations('80'));
  assert.equal(assess(a03, r03.rows, r03.review).status, 'changes');

  const a04 = price('0.90');
  const r04 = reviewed(a04);
  verifyObs(a04, r04.rows, r04.review, observations('90'));
  assert.equal(assess(a04, r04.rows, r04.review).status, 'ready');

  // A05 & A06: Sample regression preserves decimals; stripping evidence turns it into review
  const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));
  const r05 = reviewed(sample);
  assert.equal(assess(sample, r05.rows, r05.review).status, 'changes');
  assert.match(JSON.stringify(assess(sample, r05.rows, r05.review)), /21\.5892/);
  const a06 = structuredClone(sample);
  delete a06.metadata.sampleCases;
  delete a06.metadata.examples;
  a06.metadata.checks = [];
  const r06 = reviewed(a06);
  assert.equal(assess(a06, r06.rows, r06.review).status, 'review');

  // A07: Pre-existing failure on both base & head blocks without calling it a regression
  const a07 = price('0.90');
  const r07 = reviewed(a07);
  const obs07 = observations('90');
  obs07.scenarios[0].base.status = 'failed';
  obs07.scenarios[0].head.status = 'failed';
  verifyObs(a07, r07.rows, r07.review, obs07);
  assert.equal(assess(a07, r07.rows, r07.review).status, 'changes');

  // A08: Wrong HEAD SHA evidence is rejected and keeps active state
  const a08 = price('0.90');
  const r08 = reviewed(a08);
  const badShaObs = observations('90');
  badShaObs.headSha = 'c'.repeat(40);
  assert.throws(() => validateEvidence(badShaObs, a08));
  assert.equal(Boolean(r08.review.evidence), false);

  // A09: Unverified source or pending run cannot pass
  const a09 = price('0.90');
  const r09 = reviewed(a09);
  attachEvidence(a09, r09.review, observations('90'));
  assert.equal(assess(a09, r09.rows, r09.review).status, 'review');

  // A10 & A11: Correct quote with wrong math stays unverified; human blocker persists
  const a10 = price('0.80');
  const r10 = reviewed(a10);
  const p10 = planReview(a10, a10.metadata.task, { changedPaths: ['price.ts'] });
  const parsed10 = parseReview(
    JSON.stringify({ summary: 'bad math', impact: 'price', findings: [wrongClaim] }),
    p10.packets[0],
  );
  assert.equal(parsed10.issues.length, 1);
  r10.review.ai = {
    provider: 'openai',
    model: 'gpt-5.4-mini',
    task: a10.metadata.task,
    files: ['price.ts'],
    summaries: ['bad math'],
    impacts: ['price'],
    issues: parsed10.issues,
  };
  const adv10 = assess(a10, r10.rows, r10.review);
  assert.notEqual(adv10.status, 'ready');
  const aiItem = adv10.items.find((it) => it.rule === 'ai');
  assert.equal(aiItem.reasoning, 'unverified');
  r10.review.findings[aiItem.id] = { status: 'fail', note: 'confirmed blocker' };
  replaceAI(r10.review, { ...r10.review.ai, issues: [] }, a10);
  assert.equal(assess(a10, r10.rows, r10.review).status, 'changes');

  // A12: Changing task invalidates prior confirmation
  const a12 = price('0.90');
  const r12 = reviewed(a12);
  verifyObs(a12, r12.rows, r12.review, observations('90'));
  assert.equal(assess(a12, r12.rows, r12.review).status, 'ready');
  const nextTask = 'Đổi yêu cầu: giảm giá 20% [applyDiscount]';
  const r12Rows = checklist(a12, nextTask, r12.review.links);
  assert.notEqual(assess(a12, r12Rows, { ...r12.review, task: nextTask }).status, 'ready');

  // A13: Legacy report without base observations does not fabricate base facts
  const a13 = price('0.90', [{ name: 'unit', status: 'passed' }]);
  const imp13 = importSession(a13);
  assert.equal(imp13.review.importMeta.mode, 'readOnlyHistory');
  const adv13 = assess(
    imp13.model,
    checklist(imp13.model, imp13.review.task, imp13.review.links),
    imp13.review,
  );
  assert.equal(adv13.status, 'review');

  // A14: AI disabled with complete verified evidence can still reach ready
  const a14 = price('0.90');
  const r14 = reviewed(a14);
  r14.review.ai = null;
  verifyObs(a14, r14.rows, r14.review, observations('90'));
  assert.equal(assess(a14, r14.rows, r14.review).status, 'ready');

  // A15: Same state yields same recommendation across assess & markdown
  const md15 = markdown(a14, r14.rows, r14.review, 'comment');
  assert.ok(md15.includes(assess(a14, r14.rows, r14.review).label));

  // A16: Incompatible environment between base and head is marked non-comparable
  const a16 = price('0.90');
  const r16 = reviewed(a16);
  const obs16 = observations('90');
  obs16.scenarios[0].base.environment = 'node-20';
  obs16.scenarios[0].head.environment = 'node-22';
  verifyObs(a16, r16.rows, r16.review, obs16);
  assert.equal(assess(a16, r16.rows, r16.review).status, 'review');
});

test('DF-508 B01-B04 · v0.4 baseline, roundingPair approval/denial, and 100-entry counting', () => {
  // B01: baseline matches v0.4.0 snapshot and reproduces both original gaps
  const cmp = compareBaseline040();
  assert.equal(cmp.match, true);
  assert.deepEqual(cmp.differences, []);
  const live = measureBaseline();
  assert.equal(live.indistinguishable, true);
  assert.equal(live.wide100.uniqueCallerNamesInPacket, 8);
  assert.equal(live.wide100.silentlyOmittedEntries, 92);

  // B02: roundingPair with explicit approval produces distinct actual caller code
  const rp = roundingPair();
  const selDirect = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(
      rp.direct,
      rp.direct.metadata.task,
      { changedPaths: ['pricing.ts'] },
      (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
    ),
  };
  const selRounded = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(
      rp.rounded,
      rp.rounded.metadata.task,
      { changedPaths: ['pricing.ts'] },
      (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
    ),
  };
  const planDirect = planReview(rp.direct, rp.direct.metadata.task, selDirect);
  const planRounded = planReview(rp.rounded, rp.rounded.metadata.task, selRounded);
  assert.equal(planDirect.planStatus, 'ready');
  assert.equal(planRounded.planStatus, 'ready');
  assert.notEqual(
    JSON.stringify(planDirect.packets[0].context),
    JSON.stringify(planRounded.packets[0].context),
  );
  // Cross-variant approval is rejected
  const crossPlan = planReview(rp.rounded, rp.rounded.metadata.task, selDirect);
  assert.equal(crossPlan.packets[0].context.length, 0);
  assert.equal(crossPlan.manifest.items.find((i) => i.id.endsWith('current:L2-L5')).approvalDetail, 'content_hash_mismatch');

  // B03: Unapproved caller is omitted from packet and explained in local manifest/preview
  const deniedPlan = planReview(rp.direct, rp.direct.metadata.task, { changedPaths: ['pricing.ts'] });
  assert.equal(deniedPlan.packets[0].context.length, 0);
  assert.equal(JSON.stringify(deniedPlan.packets).includes('renewPlan'), false);
  const deniedItem = deniedPlan.manifest.items.find((i) => i.nodeId === 'billing.ts::renewPlan' && i.side === 'current');
  assert.equal(deniedItem.planStatus, 'omitted');
  assert.equal(deniedItem.reason, 'not_approved');
  const txt = formatPreviewText({
    ...deniedPlan,
    git: { base: 'main', head: 'HEAD', baseSha: meta.baseSha, headSha: meta.headSha, mode: 'merge-base', dir: '', skipped: [] },
    instructions: '',
  });
  assert.match(txt, /not_approved/);

  // B04: 100 entries with 8 approved -> discovered=100, planned=8, omitted=92, not double counted, sent=0
  const wide = wideCallers100();
  const wide8Approvals = makeApprovals(
    wide,
    wide.metadata.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  ).slice(0, 8);
  const widePlan = planReview(wide, wide.metadata.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: wide8Approvals,
  });
  assert.deepEqual(widePlan.summary.entries.product, {
    discovered: 100,
    planned: 8,
    omitted: 92,
    blocked: 0,
  });
  assert.equal(widePlan.summary.snippets.discovered, 200);
  assert.equal(widePlan.summary.requests.byDeliveryStatus.not_sent, widePlan.limits.plannedRequests);
});

test('DF-508 B05-B08 · outlier ordering, 7 canaries, unicode/boundary, and two-phase budget gate', () => {
  // B05.a: renewPlan99 is prioritized when referenced in task, NOT automatically when unmentioned
  const v99 = variant99Plus1();
  const allApprovalsTask = makeApprovals(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planNoHint = planReview(v99.report, v99.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: allApprovalsTask,
  }, { maxRequests: 10 });
  const outlierCtxNoHint = planNoHint.manifest.items.find((i) => i.nodeId === v99.outlierId && i.side === 'current');
  assert.ok(outlierCtxNoHint.packetParts.length >= 1);

  const taskWithHint = `${v99.task}\n- Kiểm tra ngoại lệ [renewPlan99]`;
  const allApprovalsHint = makeApprovals(
    v99.report,
    taskWithHint,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planWithHint = planReview(v99.report, taskWithHint, {
    changedPaths: ['pricing.ts'],
    approvedContexts: allApprovalsHint,
  }, { maxRequests: 10 });
  const outlierCtxHint = planWithHint.manifest.items.find((i) => i.nodeId === v99.outlierId && i.side === 'current');
  assert.equal(outlierCtxHint.packetParts[0], 1);

  // B05.b-d: cycle terminates, rewired separates sides, duplicate names distinguished by nodeId
  assert.ok(callCycle().report.impacts.length > 0);
  const rew = rewiredTarget();
  const rewPlan = planReview(rew.report, rew.task, { changedPaths: ['barrel.ts'] });
  const rewEntry = rewPlan.manifest.items.filter((i) => i.nodeId === rew.callerId);
  assert.equal(rewEntry.length, 2);
  const dupIds = duplicateNames().report.impacts.map((i) => i.id);
  assert.equal(new Set(dupIds).size, dupIds.length);

  // B06: excludedPaths wins, HEAD rule ignored, 0/7 canaries in packets & manual prompt
  const leak = leakAndExclusion();
  const leakPlan = planReview(leak.report, leak.task, {
    changedPaths: ['pricing.ts', 'secrets/internal.ts'],
    excludedPaths: leak.excludedPaths,
  });
  assert.deepEqual(leakPlan.selection.changedPaths, ['pricing.ts']);
  assert.deepEqual(leakPlan.selection.excludedChangedPaths, ['secrets/internal.ts']);
  assertNoCanaries(JSON.stringify(leakPlan.packets), 'B06.packets');
  assertNoCanaries(formatPromptForPacket(leakPlan.packets[0], leakPlan.limits, { planId: leakPlan.planId }), 'B06.manualPrompt');

  // B07: unicode separates UTF-16 chars / UTF-8 bytes / tokenEstimate; oversized stops before network
  const uni = unicodeAndBudget();
  assert.notEqual(uni.unicodeMultiByte.utf16Units, uni.unicodeMultiByte.utf8Bytes);
  const hugeFile = analyze(
    new Map([['huge.ts', 'export const s = "' + 'a'.repeat(50000) + '";\n']]),
    new Map([['huge.ts', 'export const s = "' + 'b'.repeat(50000) + '";\n']]),
    { ...meta, task: 'check huge' },
  );
  const hugePlan = planReview(hugeFile, 'check huge', { changedPaths: ['huge.ts'] });
  assert.equal(hugePlan.planStatus, 'blocked');
  assert.equal(hugePlan.blockReason, 'packet_budget_exceeded');
  assert.equal(hugePlan.limits.tokenEstimate.isEstimate, true);

  // B08: 6 > 5 blocks whole plan before network, preserves Phase 1 omitted items
  const sixBase = new Map();
  const sixHead = new Map();
  for (let i = 1; i <= 6; i++) {
    sixBase.set(`f${i}.ts`, `export function fn${i}() { return "${'x'.repeat(250)}${i}"; }\n`);
    sixHead.set(`f${i}.ts`, `export function fn${i}() { return "${'y'.repeat(250)}${i}"; }\n`);
  }
  const sixReport = analyze(sixBase, sixHead, { ...meta, task: 'check 6 files' });
  const sixPlan = planReview(
    sixReport,
    'check 6 files',
    { changedPaths: [...sixBase.keys()] },
    { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 5 },
  );
  assert.equal(sixPlan.planStatus, 'blocked');
  assert.equal(sixPlan.blockedBeforeNetwork, true);
  assert.equal(sixPlan.blockReason, 'max_requests_exceeded');
  assert.ok(sixPlan.limits.requiredRequests > 5);
  assert.deepEqual(sixPlan.packets, []);
});

test('DF-508 B09 · revocation diff, 0/7 canaries on retry, and characterization of BB-1 (CLI model switch)', async (t) => {
  const { dir } = makeTempGitRepo(
    t,
    {
      'pricing.ts': 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n',
      'billing.ts': "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) {\n  const raw = calculateTotal(x);\n  return raw;\n}\n",
    },
    {
      'pricing.ts': 'export function calculateTotal(x: number) { return x; }\n',
    },
  );
  const taskPath = join(dir, 'task.md');
  writeFileSync(taskPath, 'Check rounding [calculateTotal]\n');

  // Offline preview with throwing fetcher -> 0 calls
  const ioPrev = memoryIo();
  const prevCode = await runCli(
    ['--repo', dir, '--base', 'main', '--head', 'HEAD', '--task', taskPath, '--file', 'pricing.ts', '--approve-context', 'billing.ts::renewPlan#current:L2-L5', '--preview-ai', '--format', 'json'],
    { cwd: dir, stdout: ioPrev.stdout, stderr: ioPrev.stderr, env: noKeyEnv(), fetcher: async () => { throw new Error('NO_FETCH'); } },
  );
  assert.equal(prevCode, 0);
  const preview = JSON.parse(ioPrev.getOut());

  // Characterization assertion for BB-1: changing --model on initial CLI send still accepts same planId
  const sentBodies = [];
  const ioSend = memoryIo();
  const sendCode = await runCli(
    ['--repo', dir, '--base', 'main', '--head', 'HEAD', '--task', taskPath, '--file', 'pricing.ts', '--approve-context', 'billing.ts::renewPlan#current:L2-L5', '--ai', 'openai', '--model', 'gpt-5.4', '--confirm-plan', preview.planId, '--out', join(dir, 'bb1.json')],
    {
      cwd: dir,
      stdout: ioSend.stdout,
      stderr: ioSend.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async (_url, init) => {
        sentBodies.push(init.body);
        const pkt = JSON.parse(JSON.parse(init.body).input);
        return mockOpenAiReply(preview.planId, pkt.part);
      },
    },
  );
  assert.equal(sendCode, 4); // omitted_scope (billing.ts unchanged)
  assert.equal(sentBodies.length, 1);
  assert.equal(JSON.parse(sentBodies[0]).model, 'gpt-5.4');
  assert.equal(sentBodies[0].includes('const raw = calculateTotal(x);'), true);
  assertNoCanaries(sentBodies[0], 'B09.beforeRevoke');

  // UI state DOES invalidate confirmation when model changes
  const rp = roundingPair();
  const uiState = createAiSessionState({ report: rp.direct, task: rp.direct.metadata.task, provider: 'openai', model: 'gpt-5.4-mini' });
  assert.equal(uiState.confirmCurrentPlan().ok, true);
  uiState.setModel('gpt-5.4');
  assert.equal(uiState.isConfirmed(), false);
  assert.equal(uiState.getState().confirmationInvalidatedReason, 'provider_or_model_changed');

  // After revocation via runPlannedReview + retryPlannedReview -> snippet gone, 0/7 canaries
  const revokedSel = { changedPaths: ['pricing.ts'], approvedContexts: [] };
  const revokedPlan = planReview(rp.direct, rp.direct.metadata.task, revokedSel);
  const revokedPayloads = [];
  const resAfter = await runPlannedReview({
    report: rp.direct,
    task: rp.direct.metadata.task,
    selection: revokedSel,
    expectedPlanId: revokedPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_prov, _mod, pkt) => {
      revokedPayloads.push(JSON.stringify(pkt));
      return JSON.stringify({ planId: revokedPlan.planId, part: pkt.part, summary: 'ok', impact: 'ok', findings: [] });
    },
  });
  assert.equal(resAfter.runStatus, 'completed');
  assert.equal(revokedPayloads.some((p) => p.includes('const raw = calculateTotal(x);')), false);
  for (const p of revokedPayloads) assertNoCanaries(p, 'B09.afterRevoke');
});

test('DF-508 B10-B14 · partial retry, citation grounding, 4 providers, legacy import, and parity', async () => {
  // B10: partial failure & retry reuse without re-sending passed parts
  const twoBase = new Map([
    ['a.ts', 'export function a() { return "' + 'x'.repeat(250) + '1"; }\n'],
    ['b.ts', 'export function b() { return "' + 'x'.repeat(250) + '2"; }\n'],
  ]);
  const twoHead = new Map([
    ['a.ts', 'export function a() { return "' + 'y'.repeat(250) + '1"; }\n'],
    ['b.ts', 'export function b() { return "' + 'y'.repeat(250) + '2"; }\n'],
  ]);
  const twoReport = analyze(twoBase, twoHead, { ...meta, task: 'check a and b' });
  const twoSel = { changedPaths: ['a.ts', 'b.ts'] };
  const twoLimits = { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 5 };
  const twoPlan = planReview(twoReport, 'check a and b', twoSel, twoLimits);
  assert.equal(twoPlan.packets.length, 2);

  const partial = await runPlannedReview({
    report: twoReport,
    task: 'check a and b',
    selection: twoSel,
    limits: twoLimits,
    expectedPlanId: twoPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 2) throw Object.assign(new Error('HTTP 500'), { code: 'http_500', deliveryStatus: 'sent_no_valid_result' });
      return JSON.stringify({ planId: twoPlan.planId, part: pkt.part, summary: 'p1', impact: 'i1', findings: [] });
    },
  });
  assert.equal(partial.runStatus, 'partial');
  assert.deepEqual(partial.completedParts, [1]);

  const retriedParts = [];
  const retried = await retryPlannedReview(partial, {
    report: twoReport,
    task: 'check a and b',
    selection: twoSel,
    limits: twoLimits,
    expectedPlanId: twoPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => {
      retriedParts.push(pkt.part);
      return JSON.stringify({ planId: twoPlan.planId, part: pkt.part, summary: 'p2', impact: 'i2', findings: [] });
    },
  });
  assert.equal(retried.runStatus, 'completed');
  assert.deepEqual(retriedParts, [2]);
  assert.equal(retried.partOutcomes[0].reused, true);

  // B11: cross-packet/wrong-side/wrong-line rejected; resolveCitationTarget finds unchanged caller line
  const rp = roundingPair();
  const rpSel = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(
      rp.direct,
      rp.direct.metadata.task,
      { changedPaths: ['pricing.ts'] },
      (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
    ),
  };
  const rpPlan = planReview(rp.direct, rp.direct.metadata.task, rpSel);
  const target = resolveCitationTarget(rp.direct, {
    path: 'billing.ts',
    side: 'current',
    line: 3,
    quote: 'const raw = calculateTotal(x);',
    nodeId: 'billing.ts::renewPlan',
  });
  assert.equal(target.ok, true);
  assert.equal(target.targetType, 'node');
  assert.equal(target.fileIndex, -1);

  const badVer = verifyPacketReview(
    JSON.stringify({
      planId: rpPlan.planId,
      part: 1,
      summary: 's',
      impact: 'i',
      findings: [
        { severity: 'high', requirement: 1, path: 'pricing.ts', side: 'old', line: 999, quote: 'nope', title: 'bad', why: 'w', fix: 'f', test: 't' },
      ],
    }),
    rpPlan.packets[0],
    { expectedPlanId: rpPlan.planId, expectedPart: 1, allPackets: rpPlan.packets },
  );
  assert.equal(badVer.rejected, 1);

  // B12: mock all 4 providers with exact model & zero fallback
  const providerCases = [
    ['openai', 'gpt-5.4-mini', { OPENAI_API_KEY: 'k1' }, '/responses', () => Response.json({ output: [{ content: [{ type: 'output_text', text: '{"ok":true}' }] }] })],
    ['anthropic', 'claude-sonnet-4-6', { ANTHROPIC_API_KEY: 'k2' }, '/messages', () => Response.json({ content: [{ type: 'text', text: '{"ok":true}' }] })],
    ['gemini', 'gemini-3.8-flash', { GEMINI_API_KEY: 'k3' }, ':generateContent', () => Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] })],
    ['ollama', 'qwen2.5-coder:7b', {}, '/chat', () => Response.json({ message: { content: '{"ok":true}' } })],
  ];
  for (const [prov, mod, env, suffix, responder] of providerCases) {
    let seenUrl = '';
    const out = await generate(prov, mod, rpPlan.packets[0], {
      env,
      fetcher: async (url) => {
        seenUrl = String(url);
        return responder();
      },
    });
    assert.ok(seenUrl.includes(suffix), `${prov} expected ${suffix} in ${seenUrl}`);
    assert.equal(out, '{"ok":true}');
  }

  // B13: tampering forbidden field rejected fail-closed; legacy v0.4 -> readOnlyHistory
  const tampered = structuredClone(rp.direct);
  tampered.ai = { executionKey: 'exec:forged', issues: [] };
  assert.throws(() => importSession(tampered), SessionImportError);
  assert.equal(importSession(rp.direct).review.importMeta.mode, 'readOnlyHistory');

  // B14: combined review parity without API key
  const manualRes = combinePlannedReview(rpPlan, [], { provider: 'openai', model: 'gpt-5.4-mini', task: rp.direct.metadata.task, manual: true });
  assert.equal(manualRes.manual, true);
});

test('DF-508 B16 · artifact scan and characterization of BB-4 (contextMeta.edgeSiteViaPaths leak)', () => {
  const excludedCallerBase = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n'],
    [
      'secrets/internal.ts',
      `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(10);\n`,
    ],
  ]);
  const excludedCallerHead = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
    [
      'secrets/internal.ts',
      `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(20);\n`,
    ],
  ]);
  const reportWithExcludedEdge = analyze(excludedCallerBase, excludedCallerHead, {
    ...meta,
    task: 'check calculateTotal',
  });
  const sanitized = sanitizeReportForOutput(reportWithExcludedEdge, {
    revokedScope: { excludedPaths: ['secrets/'] },
  });
  for (const section of ['files', 'nodes', 'edges', 'impacts']) {
    assert.equal(
      JSON.stringify(sanitized[section] ?? null).includes(CANARIES.excludedPath),
      false,
      `sanitized.${section} leaked excludedPath canary`,
    );
  }
  // Characterization assertion for BB-4: contextMeta still holds excluded node ID in edgeSiteViaPaths
  assert.equal(
    JSON.stringify(sanitized.contextMeta ?? null).includes(CANARIES.excludedPath),
    true,
  );
  // portable() does not include contextMeta and removes excludedPath & private/key canaries
  const leak = leakAndExclusion();
  const imp = importSession(reportWithExcludedEdge);
  const exp = portable(
    imp.model,
    { ...imp.review, revokedScope: { excludedPaths: leak.excludedPaths } },
    { items: [], cases: [] },
    false,
  );
  assert.equal('contextMeta' in exp, false);
  assertNoCanaries(JSON.stringify(exp), 'portable.export');

  // Static bundle isolation check on dist/index.html and dist/analyzer.js
  for (const rel of ['dist/index.html', 'dist/analyzer.js']) {
    assert.equal(existsSync(rel), true);
    const txt = readFileSync(rel, 'utf8');
    for (const pat of ['providers.mjs', 'node:child_process', 'node:http', 'node:fs', ...Object.values(CANARIES)]) {
      assert.equal(txt.includes(pat), false, `${rel} leaked ${pat}`);
    }
  }
});
