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
import { providers } from '../src/models.mjs';
import { generate } from '../src/providers.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { formatPromptForPacket, makeExecutionKey, retryPlannedReview, runPlannedReview } from '../src/run-core.mjs';
import {
  SessionImportError,
  importSession,
  mergeRevokedScope,
  portable,
  sanitizeReportForOutput,
} from '../src/session.mjs';
import { createAiSessionState, resolveCitationTarget } from '../web/ai-state.js';
import {
  MASKED_CODE_SPECIFIER,
  MASKED_NOTE,
  buildFlowContextIndex,
  captureReturnAnchor,
  formatRowNoteState,
  maskExcludedCode,
  renderFlowStatusHtml,
  resolveReturnTarget,
} from '../web/flow-state.js';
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
  // B05.a: measure exact ordering with all 100 approvals and sufficient budget (maxRequests=20)
  const v99 = variant99Plus1();
  const allApprovalsTask = makeApprovals(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planNoHint = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: allApprovalsTask },
    { maxRequests: 20 },
  );
  const orderedNoHint = planNoHint.packets.flatMap((p) =>
    p.context.map((c) => ({ part: p.part, nodeId: c.nodeId })),
  );
  assert.equal(orderedNoHint.length, 100);
  // B05.a: without explicit task mention, outlier is prioritized FIRST (1/100, packet 1/3).
  assert.deepEqual(orderedNoHint[0], { part: 1, nodeId: v99.outlierId });
  assert.deepEqual(orderedNoHint[1], { part: 1, nodeId: 'routes/route00.ts::renewPlan00' });

  const taskWithHint = `${v99.task}\n- Kiểm tra ngoại lệ [renewPlan99]`;
  const allApprovalsHint = makeApprovals(
    v99.report,
    taskWithHint,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planWithHint = planReview(
    v99.report,
    taskWithHint,
    { changedPaths: ['pricing.ts'], approvedContexts: allApprovalsHint },
    { maxRequests: 20 },
  );
  const orderedHint = planWithHint.packets.flatMap((p) =>
    p.context.map((c) => ({ part: p.part, nodeId: c.nodeId })),
  );
  // With explicit task reference, outlier remains at FIRST position (1/100, packet 1/3).
  assert.deepEqual(orderedHint[0], { part: 1, nodeId: v99.outlierId });

  // With explicit standard flow reference [renewPlan42], that flow ranks first and outlier leads the remaining peers.
  const taskWithStandardHint = `${v99.task}\n- Kiểm tra luồng chuẩn [renewPlan42]`;
  const allApprovalsStdHint = makeApprovals(
    v99.report,
    taskWithStandardHint,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planWithStdHint = planReview(
    v99.report,
    taskWithStandardHint,
    { changedPaths: ['pricing.ts'], approvedContexts: allApprovalsStdHint },
    { maxRequests: 20 },
  );
  const orderedStdHint = planWithStdHint.packets.flatMap((p) =>
    p.context.map((c) => ({ part: p.part, nodeId: c.nodeId })),
  );
  assert.deepEqual(orderedStdHint[0], { part: 1, nodeId: 'routes/route42.ts::renewPlan42' });
  assert.deepEqual(orderedStdHint[1], { part: 1, nodeId: v99.outlierId });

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

  // B08.a: primary changes need 6 > 5 -> blocks whole plan before network with narrowing guidance & no excluded leak.
  const sixBase = new Map([['secrets/sec.ts', `export const k = '${CANARIES.excludedBody}';\n`]]);
  const sixHead = new Map([['secrets/sec.ts', `export const k = '${CANARIES.excludedBody}_v2';\n`]]);
  for (let i = 1; i <= 6; i++) {
    sixBase.set(`src/f${i}.ts`, `export function fn${i}() { return "${'x'.repeat(250)}${i}"; }\n`);
    sixHead.set(`src/f${i}.ts`, `export function fn${i}() { return "${'y'.repeat(250)}${i}"; }\n`);
  }
  const sixReport = analyze(sixBase, sixHead, { ...meta, task: 'check 6 files' });
  const sixPlan = planReview(
    sixReport,
    'check 6 files',
    {
      changedPaths: ['src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts', 'src/f5.ts', 'src/f6.ts'],
      excludedPaths: ['secrets/sec.ts'],
    },
    { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 5 },
  );
  assert.equal(sixPlan.planStatus, 'blocked');
  assert.equal(sixPlan.blockedBeforeNetwork, true);
  assert.equal(sixPlan.blockReason, 'max_requests_exceeded');
  assert.equal(sixPlan.limits.primaryRequests, 6);
  assert.ok(sixPlan.limits.requiredRequests > 5);
  assert.deepEqual(sixPlan.packets, []);
  const b08aTxt = formatPreviewText({
    ...sixPlan,
    git: { base: 'main', head: 'HEAD', baseSha: meta.baseSha, headSha: meta.headSha, mode: 'merge-base', dir: '', skipped: [] },
    instructions: '',
  });
  assert.match(b08aTxt, /Blocked \(B08\.a\): primary changes need 6 request\(s\)/);
  assert.match(b08aTxt, /--file src\/f1\.ts/);
  assert.match(b08aTxt, /--dir src/);
  assert.doesNotMatch(b08aTxt.slice(b08aTxt.indexOf('Blocked (B08.a):')), /secrets\/sec\.ts/);
  assertNoCanaries(b08aTxt, 'B08.a.previewText');

  // B08.b: primary fits (1 <= 2), auxiliary overflows -> keeps 100% primary once/side + outlier prefix,
  // re-measures budget, lists trimmed budget_exceeded items, preserves Phase 1 omissions, 0/7 canaries.
  const b08bPlan = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: allApprovalsTask },
    { maxRequests: 2 },
  );
  assert.equal(b08bPlan.planStatus, 'ready');
  assert.equal(b08bPlan.limits.primaryRequests, 1);
  assert.ok(b08bPlan.limits.requiredRequests > 2);
  assert.equal(b08bPlan.packets.length, 2);
  assert.equal(b08bPlan.packets[0].context[0].nodeId, v99.outlierId);
  assert.equal(
    b08bPlan.packets.flatMap((p) => p.files.filter((f) => f.path === 'pricing.ts')).reduce((s, f) => s + f.old.length, 0),
    v99.report.files.find((f) => f.path === 'pricing.ts').old.split('\n').length,
  );
  assert.ok(b08bPlan.summary.snippets.blocked > 0);
  assert.deepEqual(Object.keys(b08bPlan.summary.snippets.blockedByReason), ['budget_exceeded']);
  const b08bChars = b08bPlan.packets.reduce((s, p) => s + JSON.stringify(p).length, 0);
  assert.equal(b08bPlan.budget.totalChars, b08bChars);
  const b08bTxt = formatPreviewText({
    ...b08bPlan,
    git: { base: 'main', head: 'HEAD', baseSha: meta.baseSha, headSha: meta.headSha, mode: 'merge-base', dir: '', skipped: [] },
    instructions: '',
  });
  assert.match(b08bTxt, /Partial scope \(B08\.b\):/);
  assert.match(b08bTxt, /Trimmed auxiliary context/);
  assertNoCanaries(JSON.stringify(b08bPlan.packets), 'B08.b.packets');
  assertNoCanaries(b08bTxt, 'B08.b.previewText');
});

test('DF-508 B09 · same-repo revocation/retry parity (B09.b/f), UI packet parity, and BB-1 model switch (B09.e)', async (t) => {
  const { dir } = makeTempGitRepo(
    t,
    {
      'pricing.ts':
        'export function calculateTotal(x: number): number {\n  // Base price calculation before rounding step for invoice totals.\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
      'billing.ts':
        "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number): number {\n  const raw = calculateTotal(x);\n  return raw;\n}\n",
      'unapproved.ts':
        `import { calculateTotal } from './pricing';\nexport function ${CANARIES.unapprovedCallerName}(x: number) {\n  const s = '${CANARIES.unapprovedCallerBody}';\n  return s ? calculateTotal(x) : 0;\n}\n`,
      'tax.ts':
        'export function formatPrice(n: number): string {\n  // Format currency amount consistently to two decimal digits.\n  const value = Math.round(n * 100) / 100;\n  return value.toFixed(2);\n}\n',
      'shipping.ts':
        'export function shippingFee(weightKg: number): number {\n  // Standard flat rate plus weight surcharge in kilograms.\n  const base = 5;\n  return base + weightKg * 2;\n}\n',
    },
    {
      'pricing.ts':
        'export function calculateTotal(x: number): number {\n  // Base price calculation before rounding step for invoice totals.\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
      'tax.ts':
        'export function formatPrice(n: number): string {\n  // Format currency amount consistently to two decimal digits.\n  const value = n;\n  return value.toFixed(2);\n}\n',
      'shipping.ts':
        'export function shippingFee(weightKg: number): number {\n  // Standard flat rate plus weight surcharge in kilograms.\n  const base = 6;\n  return base + weightKg * 2;\n}\n',
    },
  );
  const taskPath = join(dir, 'task.md');
  writeFileSync(taskPath, 'Giữ làm tròn hai chữ số thập phân khi gia hạn [calculateTotal].\n');
  const commonArgs = [
    '--repo',
    dir,
    '--base',
    'main',
    '--head',
    'HEAD',
    '--task',
    taskPath,
    '--file',
    'pricing.ts',
    '--file',
    'tax.ts',
    '--file',
    'shipping.ts',
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1300',
    '--max-requests',
    '5',
  ];

  // Offline preview with explicit model A (gpt-5.4-mini) and throwing fetcher -> 0 calls
  const ioPrevBefore = memoryIo();
  const prevBeforeCode = await runCli(
    [
      ...commonArgs,
      '--approve-context',
      'billing.ts::renewPlan#current:L2-L5',
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--preview-ai',
      '--format',
      'json',
    ],
    {
      cwd: dir,
      stdout: ioPrevBefore.stdout,
      stderr: ioPrevBefore.stderr,
      env: noKeyEnv(),
      fetcher: async () => {
        throw new Error('NO_FETCH');
      },
    },
  );
  assert.equal(prevBeforeCode, 0);
  const planBefore = JSON.parse(ioPrevBefore.getOut());
  assert.equal(planBefore.planStatus, 'ready');
  assert.equal(planBefore.provider, 'openai');
  assert.equal(planBefore.model, 'gpt-5.4-mini');
  assert.equal(planBefore.packets.length, 4);
  assertNoCanaries(JSON.stringify(planBefore.packets), 'B09.planBefore.packets');

  // B09.e regression (BB-1, DF-510): confirmation is bound to the effective provider/model target.
  assert.equal(
    planBefore.executionKey,
    makeExecutionKey(planBefore.planId, 'openai', 'gpt-5.4-mini'),
    'preview exposes the executionKey of the previewed target',
  );
  const bb1Args = (provider, model, confirmArgs, outPath) => [
    ...commonArgs,
    '--approve-context',
    'billing.ts::renewPlan#current:L2-L5',
    '--ai',
    provider,
    '--model',
    model,
    ...confirmArgs,
    '--out',
    outPath,
  ];
  const planOnly = ['--confirm-plan', planBefore.planId];
  const staleKeyArgs = [...planOnly, '--confirm-execution', planBefore.executionKey];
  let bb1Calls = 0;
  const bb1Fetcher = async () => {
    bb1Calls++;
    throw new Error('NO_FETCH');
  };
  const runBlocked = async (label, provider, model, confirmArgs, envExtra, expectedReason) => {
    const outPath = join(dir, `bb1-${label}.json`);
    const io = memoryIo();
    const code = await runCli(bb1Args(provider, model, confirmArgs, outPath), {
      cwd: dir,
      stdout: io.stdout,
      stderr: io.stderr,
      env: noKeyEnv(envExtra),
      fetcher: bb1Fetcher,
    });
    assert.equal(code, 3, `${label}: blocked with exit 3`);
    assert.equal(bb1Calls, 0, `${label}: 0 network calls`);
    assert.equal(existsSync(outPath), false, `${label}: no report written`);
    assert.match(io.getErr(), new RegExp(expectedReason), `${label}: reason`);
    assert.match(io.getErr(), /--preview-ai --ai /, `${label}: re-preview guidance`);
    assert.doesNotMatch(io.getErr(), /exec:sha256:/, `${label}: no new executionKey echoed`);
    assertNoCanaries(io.getErr(), `B09.e.${label}.stderr`);
  };
  // 1) Same planId, old confirmation, model switched gpt-5.4-mini -> gpt-5.4 (the BB-1 repro).
  await runBlocked(
    'model-switch',
    'openai',
    'gpt-5.4',
    staleKeyArgs,
    { OPENAI_API_KEY: CANARIES.mockKey },
    'provider_or_model_changed',
  );
  // 2) Provider switched with the old confirmation.
  await runBlocked(
    'provider-switch',
    'anthropic',
    'claude-sonnet-5-5',
    staleKeyArgs,
    { ANTHROPIC_API_KEY: CANARIES.mockKey },
    'provider_or_model_changed',
  );
  await runBlocked(
    'provider-switch-ollama',
    'ollama',
    'qwen2.5-coder:7b',
    staleKeyArgs,
    {},
    'provider_or_model_changed',
  );
  // 3) Default model changed (presets[0] -> presets[1]) after previewing with the default.
  await runBlocked(
    'default-model-change',
    'openai',
    providers.openai.presets[1],
    [
      ...planOnly,
      '--confirm-execution',
      makeExecutionKey(planBefore.planId, 'openai', providers.openai.presets[0]),
    ],
    { OPENAI_API_KEY: CANARIES.mockKey },
    'provider_or_model_changed',
  );
  // 4) Missing confirmation: no flags at all, and plan-only (legacy script without --confirm-execution).
  await runBlocked('no-confirm', 'openai', 'gpt-5.4-mini', [], { OPENAI_API_KEY: CANARIES.mockKey }, 'plan_confirmation_required');
  await runBlocked(
    'plan-only',
    'openai',
    'gpt-5.4-mini',
    planOnly,
    { OPENAI_API_KEY: CANARIES.mockKey },
    'plan_confirmation_required',
  );
  // 5) Wrong/mismatched planId paired with the old executionKey -> stopped at the planId check.
  await runBlocked(
    'wrong-plan-id',
    'openai',
    'gpt-5.4-mini',
    ['--confirm-plan', 'plan:sha256:0000000000000000', '--confirm-execution', planBefore.executionKey],
    { OPENAI_API_KEY: CANARIES.mockKey },
    'plan_changed_reconfirmation_required',
  );
  // 6) Real scope change (A -> B): same provider/model and budget, only allowed scope changes.
  // Passing planId B with executionKey A must pass planId validation and fail at executionKey check.
  const ioPrevScopeB = memoryIo();
  const prevScopeBCode = await runCli(
    [...commonArgs, '--ai', 'openai', '--model', 'gpt-5.4-mini', '--preview-ai', '--format', 'json'],
    {
      cwd: dir,
      stdout: ioPrevScopeB.stdout,
      stderr: ioPrevScopeB.stderr,
      env: noKeyEnv(),
      fetcher: bb1Fetcher,
    },
  );
  assert.equal(prevScopeBCode, 0);
  assert.equal(bb1Calls, 0);
  const planScopeB = JSON.parse(ioPrevScopeB.getOut());
  assert.equal(planScopeB.planStatus, 'ready');
  assert.equal(planScopeB.provider, planBefore.provider);
  assert.equal(planScopeB.model, planBefore.model);
  assert.equal(planScopeB.limits.maxPacketChars, planBefore.limits.maxPacketChars);
  assert.equal(planScopeB.limits.maxPayloadBytes, planBefore.limits.maxPayloadBytes);
  assert.equal(planScopeB.limits.maxRequests, planBefore.limits.maxRequests);
  assert.notEqual(planScopeB.planId, planBefore.planId);
  assert.notEqual(planScopeB.executionKey, planBefore.executionKey);
  assert.equal(planScopeB.executionKey, makeExecutionKey(planScopeB.planId, 'openai', 'gpt-5.4-mini'));
  assert.equal(planScopeB.packets.length, 3);

  const scopeBBlockedOut = join(dir, 'bb1-scope-b-old-key.json');
  const existingReport = '{"sentinel":"preserve-me"}\n';
  writeFileSync(scopeBBlockedOut, existingReport);
  const ioScopeBBlocked = memoryIo();
  const scopeBBlockedCode = await runCli(
    [
      ...commonArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      planScopeB.planId,
      '--confirm-execution',
      planBefore.executionKey,
      '--force',
      '--out',
      scopeBBlockedOut,
    ],
    {
      cwd: dir,
      stdout: ioScopeBBlocked.stdout,
      stderr: ioScopeBBlocked.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: bb1Fetcher,
    },
  );
  assert.equal(scopeBBlockedCode, 3);
  assert.equal(bb1Calls, 0);
  assert.equal(readFileSync(scopeBBlockedOut, 'utf8'), existingReport);
  assert.match(ioScopeBBlocked.getErr(), /provider_or_model_changed/);
  assert.doesNotMatch(ioScopeBBlocked.getErr(), /plan_changed_reconfirmation_required/);
  assert.match(ioScopeBBlocked.getErr(), /--preview-ai --ai /);
  assert.doesNotMatch(ioScopeBBlocked.getErr(), /exec:sha256:/);
  assertNoCanaries(ioScopeBBlocked.getErr(), 'B09.e.scope-b-old-key.stderr');

  const scopeBControlOut = join(dir, 'bb1-scope-b-control.json');
  const scopeBBodies = [];
  const ioScopeBControl = memoryIo();
  const scopeBControlCode = await runCli(
    [
      ...commonArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      planScopeB.planId,
      '--confirm-execution',
      planScopeB.executionKey,
      '--out',
      scopeBControlOut,
    ],
    {
      cwd: dir,
      stdout: ioScopeBControl.stdout,
      stderr: ioScopeBControl.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async (_url, init) => {
        scopeBBodies.push(init.body);
        const parsed = JSON.parse(init.body);
        assert.equal(parsed.model, 'gpt-5.4-mini');
        const pkt = JSON.parse(parsed.input);
        assert.deepEqual(pkt, planScopeB.packets[pkt.part - 1]);
        return mockOpenAiReply(planScopeB.planId, pkt.part);
      },
    },
  );
  assert.equal(scopeBControlCode, 4); // omitted_scope (all 3 packets sent and succeeded)
  assert.equal(scopeBBodies.length, planScopeB.packets.length);
  assert.equal(existsSync(scopeBControlOut), true);
  assert.equal(JSON.parse(readFileSync(scopeBControlOut, 'utf8')).ai.planId, planScopeB.planId);
  for (const b of scopeBBodies) assertNoCanaries(b, 'B09.e.scope-b-control.wire');

  // Control: identical target + input -> stable planId/executionKey; alias claude == anthropic; model is trimmed.
  const previewTarget = async (provider, model, format = 'json') => {
    const io = memoryIo();
    const code = await runCli(
      [...commonArgs, '--approve-context', 'billing.ts::renewPlan#current:L2-L5', '--ai', provider, '--model', model, '--preview-ai', '--format', format],
      { cwd: dir, stdout: io.stdout, stderr: io.stderr, env: noKeyEnv(), fetcher: bb1Fetcher },
    );
    assert.equal(code, 0);
    return format === 'json' ? JSON.parse(io.getOut()) : io.getOut();
  };
  const previewBeforeAgain = await previewTarget('openai', 'gpt-5.4-mini');
  assert.equal(previewBeforeAgain.planId, planBefore.planId);
  assert.equal(previewBeforeAgain.executionKey, planBefore.executionKey);
  const previewAlias = await previewTarget('claude', ' claude-sonnet-5-5 ');
  const previewCanonical = await previewTarget('anthropic', 'claude-sonnet-5-5');
  assert.equal(previewAlias.executionKey, previewCanonical.executionKey);
  assert.notEqual(previewCanonical.executionKey, planBefore.executionKey);
  const previewSwitched = await previewTarget('openai', 'gpt-5.4');
  assert.equal(previewSwitched.planId, planBefore.planId); // planId stays scope/budget-only
  assert.notEqual(previewSwitched.executionKey, planBefore.executionKey);
  const previewText = await previewTarget('openai', 'gpt-5.4', 'text');
  assert.match(previewText, /Target: openai · gpt-5\.4\n/);
  assert.ok(previewText.includes(`Execution key: ${previewSwitched.executionKey}`));
  assert.ok(
    previewText.includes(
      `--ai openai --model gpt-5.4 --confirm-plan ${planBefore.planId} --confirm-execution ${previewSwitched.executionKey}`,
    ),
  );
  assert.equal(bb1Calls, 0, 'every preview is offline');

  // Changing the target is only possible after a new preview + new confirmation pair.
  const partialBeforeOut = join(dir, 'partial-before.json');
  const bodiesBefore = [];
  const ioSendBefore = memoryIo();
  const sendBeforeCode = await runCli(
    bb1Args(
      'openai',
      'gpt-5.4',
      ['--confirm-plan', planBefore.planId, '--confirm-execution', previewSwitched.executionKey],
      partialBeforeOut,
    ),
    {
      cwd: dir,
      stdout: ioSendBefore.stdout,
      stderr: ioSendBefore.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async (_url, init) => {
        bodiesBefore.push(init.body);
        const parsed = JSON.parse(init.body);
        const pkt = JSON.parse(parsed.input);
        assert.deepEqual(pkt, planBefore.packets[pkt.part - 1]); // B09.f exact wire match
        if (pkt.part === 2) {
          return new Response(JSON.stringify({ error: { message: 'fail part 2' } }), { status: 500 });
        }
        return mockOpenAiReply(planBefore.planId, pkt.part);
      },
    },
  );
  assert.equal(sendBeforeCode, 5); // partial failure on part 2/4
  assert.equal(bodiesBefore.length, 4);
  assert.equal(bodiesBefore.every((b) => JSON.parse(b).model === 'gpt-5.4'), true);
  assert.equal(bodiesBefore.some((b) => b.includes('const raw = calculateTotal(x);')), true);
  for (const b of bodiesBefore) assertNoCanaries(b, 'B09.beforeRevoke.wire');

  // Revoke billing.ts::renewPlan on SAME repo & HEAD -> old retry blocked before network (exit 3)
  let blockedCalls = 0;
  const ioBlocked = memoryIo();
  const blockedCode = await runCli(
    [
      ...commonArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4',
      '--confirm-plan',
      planBefore.planId,
      '--confirm-execution',
      previewSwitched.executionKey,
      '--retry-from',
      partialBeforeOut,
      '--out',
      join(dir, 'blocked.json'),
    ],
    {
      cwd: dir,
      stdout: ioBlocked.stdout,
      stderr: ioBlocked.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async () => {
        blockedCalls++;
        throw new Error('NO_FETCH');
      },
    },
  );
  assert.equal(blockedCode, 3);
  assert.equal(blockedCalls, 0);

  // New preview AFTER revocation (same repo & HEAD) -> 3 packets, renewPlan gone
  const ioPrevAfter = memoryIo();
  const prevAfterCode = await runCli([...commonArgs, '--preview-ai', '--format', 'json'], {
    cwd: dir,
    stdout: ioPrevAfter.stdout,
    stderr: ioPrevAfter.stderr,
    env: noKeyEnv(),
    fetcher: async () => {
      throw new Error('NO_FETCH');
    },
  });
  assert.equal(prevAfterCode, 0);
  const planAfter = JSON.parse(ioPrevAfter.getOut());
  assert.equal(planAfter.packets.length, 3);
  assert.notEqual(planAfter.planId, planBefore.planId);

  // Partial failure on NEW plan -> valid retry sends exactly part 2, matches preview (B09.f), 0 renewPlan, 0/7 canary
  const partialAfterOut = join(dir, 'partial-after.json');
  const bodiesAfterPartial = [];
  const ioAfterPartial = memoryIo();
  const afterPartialCode = await runCli(
    [
      ...commonArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      planAfter.planId,
      '--confirm-execution',
      makeExecutionKey(planAfter.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      partialAfterOut,
    ],
    {
      cwd: dir,
      stdout: ioAfterPartial.stdout,
      stderr: ioAfterPartial.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async (_url, init) => {
        bodiesAfterPartial.push(init.body);
        const pkt = JSON.parse(JSON.parse(init.body).input);
        assert.deepEqual(pkt, planAfter.packets[pkt.part - 1]); // B09.f exact wire match
        if (pkt.part === 2) {
          return new Response(JSON.stringify({ error: { message: 'fail part 2' } }), { status: 500 });
        }
        return mockOpenAiReply(planAfter.planId, pkt.part);
      },
    },
  );
  assert.equal(afterPartialCode, 5);
  assert.equal(bodiesAfterPartial.length, 3);
  for (const b of bodiesAfterPartial) {
    assert.equal(b.includes('const raw = calculateTotal(x);'), false);
    assert.equal(b.includes('renewPlan'), false);
    assertNoCanaries(b, 'B09.afterPartial.wire');
  }

  const bodiesRetry = [];
  const ioRetry = memoryIo();
  const retryCode = await runCli(
    [
      ...commonArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      planAfter.planId,
      '--confirm-execution',
      makeExecutionKey(planAfter.planId, 'openai', 'gpt-5.4-mini'),
      '--retry-from',
      partialAfterOut,
      '--out',
      join(dir, 'retried-after.json'),
    ],
    {
      cwd: dir,
      stdout: ioRetry.stdout,
      stderr: ioRetry.stderr,
      env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
      fetcher: async (_url, init) => {
        bodiesRetry.push(init.body);
        const pkt = JSON.parse(JSON.parse(init.body).input);
        assert.deepEqual(pkt, planAfter.packets[1]); // B09.f exact wire match for retried part 2
        return mockOpenAiReply(planAfter.planId, pkt.part);
      },
    },
  );
  assert.equal(retryCode, 4); // omitted_scope
  assert.equal(bodiesRetry.length, 1);
  assert.equal(bodiesRetry[0].includes('const raw = calculateTotal(x);'), false);
  assert.equal(bodiesRetry[0].includes('renewPlan'), false);
  assertNoCanaries(bodiesRetry[0], 'B09.afterRetry.wire');

  // UI state (createAiSessionState): invalidates confirmation on model change and matches previewed packets
  const rp = roundingPair();
  const uiState = createAiSessionState({
    report: rp.direct,
    task: rp.direct.metadata.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  const ctxRow = uiState.getContextRows().find((c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current');
  uiState.toggleContextSnippet(ctxRow.id, true);
  assert.equal(uiState.confirmCurrentPlan().ok, true);
  uiState.setModel('gpt-5.4');
  assert.equal(uiState.isConfirmed(), false);
  assert.equal(uiState.getState().confirmationInvalidatedReason, 'provider_or_model_changed');
  uiState.toggleContextSnippet(ctxRow.id, false);
  const uiPreview = uiState.getSanitizedPackets();
  assert.equal(JSON.stringify(uiPreview).includes('const raw = calculateTotal(x);'), false);
  assert.equal(uiState.confirmCurrentPlan().ok, true);
  const uiSent = [];
  const uiRes = await uiState.runApiReview({
    transport: async (_p, _m, pkt) => {
      uiSent.push(pkt);
      return JSON.stringify({ planId: uiState.getState().plan.planId, part: pkt.part, summary: 'ok', impact: 'ok', findings: [] });
    },
  });
  assert.equal(uiRes.runStatus, 'completed');
  assert.deepEqual(uiSent, uiPreview);
  assertNoCanaries(JSON.stringify(uiSent), 'B09.ui.wire');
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

test('DF-509 / B16 · artifact scan and BB-4 regression (zero excluded leaks in contextMeta, JSON, portable)', () => {
  const exclDir = 'vaultdir_b16_509';
  const exclFile = 'hiddenfile_b16_509.ts';
  const exclBarrel = 'secretbarrel_b16_509.ts';
  const exclSymbol = 'hiddenSymbolB16_509';
  const exclSkipped = 'skipped_b16_509.sql';
  const excludedCanaries = [exclDir, exclFile, exclBarrel, exclSymbol, exclSkipped, CANARIES.excludedPath];

  const excludedCallerBase = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n'],
    ['billing.ts', "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) { return calculateTotal(x); }\n"],
    [`${exclDir}/${exclBarrel}`, "export { calculateTotal } from '../pricing';\n"],
    ['caller.ts', `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`],
    [
      `${exclDir}/${exclFile}`,
      `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => calculateTotal(10);\nexport const ${CANARIES.excludedPath} = () => ${exclSymbol}();\n`,
    ],
  ]);
  const excludedCallerHead = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
    ['billing.ts', "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) { return calculateTotal(x); }\n"],
    [`${exclDir}/${exclBarrel}`, "export { calculateTotal } from '../pricing';\n"],
    ['caller.ts', `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`],
    [
      `${exclDir}/${exclFile}`,
      `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => calculateTotal(20);\nexport const ${CANARIES.excludedPath} = () => ${exclSymbol}();\n`,
    ],
  ]);
  const reportWithExcludedEdge = analyze(excludedCallerBase, excludedCallerHead, {
    ...meta,
    task: 'check calculateTotal',
    skipped: [`${exclDir}/${exclSkipped}`],
  });
  reportWithExcludedEdge.contextMeta.omittedRefs.current.push({
    from: 'pricing.ts::calculateTotal',
    to: `${exclDir}/${exclFile}::${exclSymbol}`,
    kind: 'call',
    targetPath: `${exclDir}/${exclFile}`,
    targetKind: 'function',
    line: 1,
  });

  const sanitized = sanitizeReportForOutput(reportWithExcludedEdge, {
    revokedScope: { excludedPaths: [`${exclDir}/`] },
  });
  const sanitizedJson = JSON.stringify(sanitized);
  for (const token of excludedCanaries) {
    assert.equal(sanitizedJson.includes(token), false, `sanitized report leaked ${token}`);
  }
  const barrelEntry = (sanitized.contextMeta?.edgeSiteViaPaths?.current || []).find(
    (e) => e.from === 'caller.ts::callViaBarrel' && e.to === 'pricing.ts::calculateTotal',
  );
  assert.ok(barrelEntry);
  assert.equal(barrelEntry.sites[0].resolved, false);
  assert.deepEqual(barrelEntry.sites[0].viaPaths, []);
  assert.equal(sanitized.contextMeta.omittedRefs.current.length, 0);

  // Control file/symbol remains present and navigable via resolveCitationTarget, checklist, and assess
  const nav = resolveCitationTarget(sanitized, {
    path: 'pricing.ts',
    side: 'current',
    line: 1,
    quote: 'export function calculateTotal(x: number) { return x; }',
  });
  assert.equal(nav.ok, true);
  assert.equal(nav.nodeId, 'pricing.ts::calculateTotal');
  const rows = checklist(sanitized, sanitized.metadata.task);
  assert.ok(rows.length >= 1);
  assert.equal(assess(sanitized, rows, reviewed(sanitized).review).status, 'review');

  // portable() does not include contextMeta and removes excludedPath & private/key canaries
  const leak = leakAndExclusion();
  const imp = importSession(reportWithExcludedEdge);
  const exp = portable(
    imp.model,
    { ...imp.review, revokedScope: { excludedPaths: [`${exclDir}/`, ...leak.excludedPaths] } },
    { items: [], cases: [] },
    false,
  );
  assert.equal('contextMeta' in exp, false);
  const expJson = JSON.stringify(exp);
  for (const token of excludedCanaries) {
    assert.equal(expJson.includes(token), false, `portable.export leaked ${token}`);
  }
  assertNoCanaries(expJson, 'portable.export');

  // Static bundle isolation check on dist/index.html and dist/analyzer.js
  for (const rel of ['dist/index.html', 'dist/analyzer.js']) {
    assert.equal(existsSync(rel), true);
    const txt = readFileSync(rel, 'utf8');
    for (const pat of ['providers.mjs', 'node:child_process', 'node:http', 'node:fs', ...Object.values(CANARIES)]) {
      assert.equal(txt.includes(pat), false, `${rel} leaked ${pat}`);
    }
  }
});

test('DF-511 / B15.b & B15.c · focus/scroll return anchor, flow exclusion reasons, and live privacy masking', () => {
  const wide = wideCallers100();
  const rows = checklist(wide, wide.metadata.task);
  const idx29 = rows.findIndex((r) => r.text === 'renewPlan29');
  const idx94 = rows.findIndex((r) => r.text === 'renewPlan94');
  assert.ok(idx29 >= 0 && idx94 > idx29);

  // B15.c: closing restores exact anchor on row 30 (renewPlan29) and near end of list
  const anchor29 = captureReturnAnchor({ tab: 'checks', row: rows[idx29], rowIndex: idx29, sideScrollTop: 2168, windowScrollY: 320 });
  assert.equal(resolveReturnTarget(rows, anchor29).rowIndex, idx29);
  assert.equal(resolveReturnTarget(rows, anchor29).rowKey, rows[idx29].key);

  const anchor94 = captureReturnAnchor({ tab: 'checks', row: rows[idx94], rowIndex: idx94, sideScrollTop: 6400, windowScrollY: 850 });
  assert.equal(resolveReturnTarget(rows, anchor94).rowIndex, idx94);

  // B15.b: 1-step status surface exposes not_approved for wideCallers100 without AI run
  const wideIdx = buildFlowContextIndex(wide, { task: wide.metadata.task });
  const st29 = wideIdx.getRowStatus(rows[idx29]);
  assert.equal(st29.overallReason, 'not_approved');
  assert.match(renderFlowStatusHtml(st29), /not_approved/);

  // Privacy: live excludedPaths and barrel-only exclusion leak zero CANARIES and update immediately on in-place revocation
  const leak = leakAndExclusion();
  const exclDir = 'vault_df511';
  const exclBarrel = `${exclDir}/barrel_df511.ts`;
  const combinedReport = analyze(
    new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n'],
      [exclBarrel, `export { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = 1;\n`],
      ['caller.ts', `import { calculateTotal } from './${exclDir}/barrel_df511';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`],
    ]),
    new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
      [exclBarrel, `export { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = 2;\n`],
      ['caller.ts', `import { calculateTotal } from './${exclDir}/barrel_df511';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`],
    ]),
    { ...meta, task: 'check calculateTotal' },
  );
  const liveReview = {
    task: 'check calculateTotal',
    revokedScope: { excludedPaths: [`${exclDir}/`, ...leak.excludedPaths], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
    ai: {
      planId: 'plan:sha256:df511b15',
      runStatus: 'completed',
      manifest: {
        files: [{ path: 'pricing.ts', planStatus: 'planned', packetParts: [1] }],
        items: [
          {
            id: 'caller.ts::callViaBarrel#current:L2-L2',
            nodeId: 'caller.ts::callViaBarrel',
            path: 'caller.ts',
            side: 'current',
            span: { startLine: 2, endLine: 2 },
            planStatus: 'planned',
            reason: null,
            packetParts: [1],
          },
        ],
        excluded: [],
        provenanceIssues: [],
      },
    },
  };
  const liveIdx = buildFlowContextIndex(combinedReport, liveReview);
  assert.equal(liveIdx.isPathExcluded(exclBarrel), true);
  assert.equal(liveIdx.isNodeExcluded('caller.ts::callViaBarrel'), false);
  const barrelCallerHtml = renderFlowStatusHtml(liveIdx.getNodeStatus('caller.ts::callViaBarrel'));
  assert.match(barrelCallerHtml, /excluded_path/);
  assert.equal(barrelCallerHtml.includes(exclDir), false);
  assert.equal(barrelCallerHtml.includes('barrel_df511'), false);
  assertNoCanaries(barrelCallerHtml, 'DF-511.barrelCallerHtml');
  assert.equal(
    maskExcludedCode("import { calculateTotal } from './vault_df511/barrel_df511';\nreturn calculateTotal(x);\n", 'caller.ts', [`${exclDir}/`]).includes(exclDir),
    false,
  );
  const mlBarrel = [
    'import {',
    '  calculateTotal',
    '} from',
    `  './${exclDir}/barrel_df511';`,
    `const dyn = await import(\`./${exclDir}/barrel_df511\`);`,
    'export function ok(x: number) { return calculateTotal(x); }',
  ].join('\n');
  const mlMasked = maskExcludedCode(mlBarrel, 'caller.ts', [`${exclDir}/`]);
  assert.equal(mlMasked.split('\n').length, mlBarrel.split('\n').length);
  assert.equal(mlMasked.includes(exclDir), false);
  assert.equal(mlMasked.includes('barrel_df511'), false);
  assert.equal(mlMasked.includes(MASKED_CODE_SPECIFIER), true);
  assert.equal(mlMasked.includes('return calculateTotal(x);'), true);
  // Compact zero-whitespace import/export/side-effect forms with allowed controls
  const compactBarrel = [
    `import{calculateTotal}from'./${exclDir}/barrel_df511';`,
    `export{calculateTotal}from"./${exclDir}/barrel_df511";`,
    `import'./${exclDir}/barrel_df511';`,
    "import{keep}from'./allowed';",
    "import'./allowed';",
  ].join('\n');
  const compactMasked = maskExcludedCode(compactBarrel, 'caller.ts', [`${exclDir}/`]);
  assert.equal(compactMasked.split('\n').length, compactBarrel.split('\n').length);
  assert.equal(compactMasked.includes(exclDir), false);
  assert.equal(compactMasked.includes('barrel_df511'), false);
  assert.equal((compactMasked.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 3);
  assert.equal(compactMasked.includes("import{keep}from'./allowed';"), true);
  assert.equal(compactMasked.includes("import'./allowed';"), true);
  // Query/hash suffix on single-file exclusion and mixed inner quotes on folder exclusion
  const suffixAndQuote = [
    "import { c1 } from './vault/canary.js?raw';",
    "import { c2 } from './vault/canary.js#v1';",
    'import { o1 } from "./vault/owner\'s.js";',
    "import { ok1 } from './allowed.js?raw';",
    'import { ok2 } from "./allowed/owner\'s.js#v1";',
  ].join('\n');
  const maskedSingleFile = maskExcludedCode(suffixAndQuote, 'caller.ts', ['vault/canary.js']);
  assert.equal(maskedSingleFile.split('\n').length, suffixAndQuote.split('\n').length);
  assert.equal(maskedSingleFile.includes('canary.js'), false);
  assert.equal(maskedSingleFile.includes("import { ok1 } from './allowed.js?raw';"), true);
  const maskedDirQuotes = maskExcludedCode(suffixAndQuote, 'caller.ts', ['vault/']);
  assert.equal(maskedDirQuotes.split('\n').length, suffixAndQuote.split('\n').length);
  assert.equal(maskedDirQuotes.includes('vault'), false);
  assert.equal((maskedDirQuotes.match(new RegExp(MASKED_CODE_SPECIFIER.replace(/[[\]]/g, '\\$&'), 'g')) || []).length, 3);
  assert.equal(maskedDirQuotes.includes("import { ok1 } from './allowed.js?raw';"), true);
  assert.equal(maskedDirQuotes.includes('import { ok2 } from "./allowed/owner\'s.js#v1";'), true);
  // Real file containing `#` in filename (e.g. vault/report#1.js) with same-folder controls
  const hashNameSrc = [
    "const r1 = require('./vault/report#1.js');",
    "const keep1 = require('./vault/keep.js');",
    "const keep2 = require('./vault/report#2.js');",
  ].join('\n');
  const maskedHashName = maskExcludedCode(hashNameSrc, 'caller.ts', ['vault/report#1.js']);
  assert.equal(maskedHashName.split('\n').length, hashNameSrc.split('\n').length);
  assert.equal(maskedHashName.includes('report#1'), false);
  assert.equal(maskedHashName.includes(MASKED_CODE_SPECIFIER), true);
  assert.equal(maskedHashName.includes("const keep1 = require('./vault/keep.js');"), true);
  assert.equal(maskedHashName.includes("const keep2 = require('./vault/report#2.js');"), true);

  // Unified note masking for excluded flow rows leaves original note string untouched
  const rawExclNote = { note: `CANARY_${CANARIES.excludedPath}` };
  const exclRow = { key: `impact:${exclBarrel}::secret`, kind: 'impact', impact: { id: `${exclBarrel}::secret` }, ids: [] };
  const noteState = formatRowNoteState(exclRow, rawExclNote.note, liveIdx);
  assert.equal(noteState.excluded, true);
  assert.equal(noteState.readOnly, true);
  assert.equal(noteState.displayText, MASKED_NOTE);
  assert.equal(noteState.inputValue, MASKED_NOTE);
  assert.equal(noteState.inputValue.includes(CANARIES.excludedPath), false);
  assert.equal(rawExclNote.note, `CANARY_${CANARIES.excludedPath}`);

  // In-place revocation of a direct file updates index immediately
  mergeRevokedScope(liveReview, { revokedPaths: ['pricing.ts'] });
  const afterRevoke = buildFlowContextIndex(combinedReport, liveReview);
  assert.equal(afterRevoke.getNodeStatus('pricing.ts::calculateTotal').sides.current.reason, 'outside_selection');
  assert.equal(afterRevoke.getNodeStatus('pricing.ts::calculateTotal').sides.current.revoked, true);
});

test('DF-514 · v0.5 doc/help wording and CLI --out HTML/JSON privacy regression', async (t) => {
  // esbuild escapes non-ASCII chars as \uXXXX / \xXX inside the bundled JS string.
  const decodeJsEscapes = (raw) =>
    raw
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

  // 1. Verify legacy v0.4 wording is replaced in docs, source UI help(), and built dist/index.html.
  const readmeVi = readFileSync('README.vi.md', 'utf8');
  const readmeEn = readFileSync('README.md', 'utf8');
  const webMain = readFileSync('web/main.js', 'utf8');
  const i18nSrc = readFileSync('src/i18n.mjs', 'utf8');
  const distHtml = readFileSync('dist/index.html', 'utf8');
  const distHtmlDecoded = decodeJsEscapes(distHtml);

  assert.equal(
    readmeVi.includes('tên một số hàm gọi liên quan, kể cả tên hàm ngoài các tệp đã chọn'),
    false,
    'README.vi.md still has legacy v0.4 wording',
  );
  assert.equal(
    readmeVi.includes('duyệt tường minh (mặc định không tự gửi mã hay tên hàm ngoài các tệp đã chọn)'),
    true,
    'README.vi.md missing updated v0.5 wording',
  );

  assert.equal(
    readmeEn.includes('sample of related caller names, including ones outside the selected files'),
    false,
    'README.md still has legacy v0.4 wording',
  );
  assert.equal(
    readmeEn.includes('explicitly approve (no caller names or code outside the selected files are sent by default)'),
    true,
    'README.md missing updated v0.5 wording',
  );

  assert.equal(webMain.includes('cùng tên các hàm liên quan'), false, 'web/main.js still has legacy v0.4 help text');
  assert.equal(i18nSrc.includes('cùng tên các hàm liên quan'), false, 'src/i18n.mjs still has legacy v0.4 help text');
  assert.equal(
    i18nSrc.includes('chỉ những đoạn ngữ cảnh bạn duyệt tường minh'),
    true,
    'src/i18n.mjs missing updated v0.5 help text',
  );

  assert.equal(distHtmlDecoded.includes('cùng tên các hàm liên quan'), false, 'dist/index.html still has legacy v0.4 help text');
  assert.equal(
    distHtmlDecoded.includes('chỉ những đoạn ngữ cảnh bạn duyệt tường minh'),
    true,
    'dist/index.html missing updated v0.5 help text',
  );

  // 2. Verify CLI --out *.json AND --out *.html both redact excluded paths/canaries and embed clean model/help.
  const exclBodyToken = 'EXCLUDED_SECRET_BODY_DF514';
  const assertNoNonUnapprovedNameCanaries = (text, label) => {
    for (const key of ['excludedPath', 'unapprovedCallerBody', 'privateNote', 'mockKey', 'headRule', 'pairingToken']) {
      assert.equal(text.includes(CANARIES[key]), false, `${label} leaked canary ${key}`);
    }
    assert.equal(text.includes(exclBodyToken), false, `${label} leaked excluded body token`);
  };
  const { dir } = makeTempGitRepo(
    t,
    {
      'pricing.ts':
        'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
      'secrets/internal.ts':
        `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => {\n  const secret = '${exclBodyToken}';\n  return secret ? calculateTotal(10) : 0;\n};\n`,
      'unapproved.ts':
        `import { calculateTotal } from './pricing';\nexport function ${CANARIES.unapprovedCallerName}(x: number) {\n  const s = '${CANARIES.unapprovedCallerBody}';\n  return s ? calculateTotal(x) : 0;\n}\n`,
    },
    {
      'pricing.ts':
        'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
      'secrets/internal.ts':
        `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => {\n  const secret = '${exclBodyToken}_v2';\n  return secret ? calculateTotal(20) : 0;\n};\n`,
      '.difffox-rules.json': JSON.stringify({ allowContext: [CANARIES.headRule], include: ['secrets/internal.ts'] }, null, 2),
    },
  );
  const taskPath = join(dir, 'task.md');
  writeFileSync(taskPath, 'Giữ làm tròn hai chữ số thập phân [calculateTotal].\n');
  const baseArgs = [
    '--repo',
    dir,
    '--base',
    'main',
    '--head',
    'HEAD',
    '--task',
    taskPath,
    '--file',
    'pricing.ts',
    '--exclude',
    'secrets/',
    '--ai',
    'openai',
    '--model',
    'gpt-5.4-mini',
  ];

  let fetchCalls = 0;
  const ioPrev = memoryIo();
  const prevCode = await runCli([...baseArgs, '--preview-ai', '--format', 'json'], {
    cwd: dir,
    stdout: ioPrev.stdout,
    stderr: ioPrev.stderr,
    env: noKeyEnv(),
    fetcher: async () => {
      fetchCalls++;
      throw new Error('NO_FETCH');
    },
  });
  assert.equal(prevCode, 0);
  assert.equal(fetchCalls, 0);
  const prevRaw = ioPrev.getOut();
  assertNoNonUnapprovedNameCanaries(prevRaw, 'DF-514.preview');
  const plan = JSON.parse(prevRaw);
  assert.deepEqual(plan.selection.excludedPaths, ['secrets/']);
  assert.equal(
    plan.manifest.excluded.some((e) => e.path === 'secrets/internal.ts' && e.reason === 'excluded_path'),
    true,
  );
  assert.equal(JSON.stringify(plan.packets).includes('secrets/'), false);
  assert.equal(JSON.stringify(plan.packets).includes('internal.ts'), false);
  assertNoCanaries(JSON.stringify(plan.packets), 'DF-514.preview.packets');

  const mockFetcher = async (_url, init) => {
    fetchCalls++;
    assertNoCanaries(init.body, 'DF-514.wire');
    assert.equal(init.body.includes(exclBodyToken), false, 'DF-514.wire leaked excluded body');
    const pkt = JSON.parse(JSON.parse(init.body).input);
    assert.deepEqual(pkt, plan.packets[pkt.part - 1]);
    return mockOpenAiReply(plan.planId, pkt.part);
  };

  for (const ext of ['json', 'html']) {
    const outPath = join(dir, `review.${ext}`);
    const ioRun = memoryIo();
    const code = await runCli(
      [
        ...baseArgs,
        '--confirm-plan',
        plan.planId,
        '--confirm-execution',
        plan.executionKey,
        '--out',
        outPath,
      ],
      {
        cwd: dir,
        stdout: ioRun.stdout,
        stderr: ioRun.stderr,
        env: noKeyEnv({ OPENAI_API_KEY: CANARIES.mockKey }),
        fetcher: mockFetcher,
      },
    );
    assert.equal(code, 4, `${ext}: expected exit 4 (omitted_scope)`);
    assert.equal(existsSync(outPath), true, `${ext}: report written`);
    assertNoCanaries(ioRun.getErr(), `DF-514.${ext}.stderr`);
    const content = readFileSync(outPath, 'utf8');
    // Unexcluded local repo files (like unapproved.ts) remain inspectable in report.nodes,
    // while excluded paths, secrets, HEAD rules, and ALL 7 canaries in report.ai / wire stay strictly absent.
    for (const key of ['excludedPath', 'privateNote', 'mockKey', 'headRule', 'pairingToken']) {
      assert.equal(content.includes(CANARIES[key]), false, `DF-514.out.${ext} leaked canary ${key}`);
    }
    assert.equal(content.includes(exclBodyToken), false, `DF-514.out.${ext} leaked excluded body token`);
    assert.equal(content.includes('secrets/'), false, `${ext}: leaked secrets/`);
    assert.equal(content.includes('internal.ts'), false, `${ext}: leaked internal.ts`);

    let modelObj;
    if (ext === 'html') {
      const decodedHtml = decodeJsEscapes(content);
      assert.equal(decodedHtml.includes('chỉ những đoạn ngữ cảnh bạn duyệt tường minh'), true, 'html missing updated help() text');
      assert.equal(decodedHtml.includes('cùng tên các hàm liên quan'), false, 'html still has legacy help() text');
      const m = content.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
      assert.ok(m, 'html missing embedded model script');
      modelObj = JSON.parse(m[1].replace(/\\u003c/g, '<'));
    } else {
      modelObj = JSON.parse(content);
    }
    assertNoNonUnapprovedNameCanaries(JSON.stringify(modelObj.ai ?? null), `DF-514.out.${ext}.ai`);
    assert.equal(
      JSON.stringify(modelObj.contextMeta ?? null).includes('secrets/'),
      false,
      `${ext}: contextMeta leaked secrets/`,
    );
    assert.equal(importSession(modelObj).review.importMeta.mode, 'readOnlyHistory');
  }
  assert.equal(fetchCalls, plan.packets.length * 2);
});
