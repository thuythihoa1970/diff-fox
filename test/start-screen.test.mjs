import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { assess } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { attachEvidence } from '../src/evidence.mjs';
import { checklist } from '../src/review.mjs';
import { localReview, sessionKeys } from '../src/session.mjs';
import { evidenceCode } from '../web/evidence.js';
import {
  CLI_COMMAND_SNIPPET,
  DATA_GUARANTEES,
  SOURCE_CATALOG,
  START_GUIDE_STEPS,
  createStartFlowController,
  formatDocumentTitle,
  formatSessionIdentity,
  getAvailableSources,
  getDataGuarantees,
  resolveInitialView,
  validateIncomingJsonPayload,
} from '../web/start-state.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    size: () => map.size,
  };
}

function makeProjectReport({
  repo,
  pr,
  dir = '',
  base = 'main',
  head = 'feat/change',
  baseSha,
  headSha,
  title,
  task = '[REQ-01] Keep rounding accurate [calculateTotal]',
  oldBody = 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n',
  newBody = 'export function calculateTotal(x: number) { return x; }\n',
}) {
  return analyze(
    new Map([['pricing.ts', oldBody]]),
    new Map([['pricing.ts', newBody]]),
    {
      repo,
      pr,
      ...(dir ? { dir } : {}),
      base,
      head,
      baseSha,
      headSha,
      title,
      task,
    },
  );
}

function makeCiPayload(report, { scenarioId = 'round-1', requirementId = 'REQ-01', testId = 'pricing.test.ts' } = {}) {
  const m = report.metadata;
  return {
    schema: 2,
    repository: m.repo,
    baseSha: m.baseSha,
    headSha: m.headSha,
    ...(m.dir ? { dir: m.dir } : {}),
    scenarios: [
      {
        id: scenarioId,
        requirementId,
        testId,
        testRevision: 'ci-v1',
        environment: 'node-22',
        input: 'calculateTotal(19.99)',
        base: { runId: 'run-base-1', status: 'passed', observedUSD: '21.59' },
        head: { runId: 'run-head-1', status: 'failed', observedUSD: '21.5892' },
        path: 'pricing.ts',
        line: 1,
      },
    ],
  };
}

const SHA_BASE_1 = '1'.repeat(40);
const SHA_BASE_2 = '2'.repeat(40);
const SHA_HEAD_A = 'a'.repeat(40);
const SHA_HEAD_B = 'b'.repeat(40);
const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));

test('AC-1: demo opens on start screen, 1 action to sample, alert to pricing.ts:6 in <=2 actions', () => {
  assert.equal(resolveInitialView(sample), 'start');
  assert.equal(START_GUIDE_STEPS.length, 3);

  const flow = createStartFlowController({ initialModel: sample });
  assert.equal(flow.getState().view, 'start');
  assert.equal(flow.getState().hasActiveSession, false);
  assert.equal(formatDocumentTitle('start', null), 'Start · DiffFox');
  assert.equal(formatDocumentTitle('start', null, null, 'vi'), 'Bắt đầu · DiffFox');

  // Step 1 after opening start screen: open sample directly (1 action <= 3).
  const openRes = flow.openSampleImmediately();
  assert.equal(openRes.committed, true);
  assert.equal(openRes.state.view, 'review');
  assert.equal(openRes.state.activeModel.metadata.repo, 'northstar/storefront');
  assert.equal(openRes.state.activeModel.metadata.pr, '248');

  const rows = checklist(sample, sample.metadata.task);
  const verdict = assess(sample, rows, {
    fixture: true,
    task: sample.metadata.task,
    results: {},
    links: {},
    findings: {},
    proofs: {},
    viewed: [],
    notes: [],
  });
  const regressionCase = verdict.cases.find(
    (c) => String(c.before) === '21.59' && String(c.actual) === '21.5892',
  );
  assert.ok(regressionCase, 'Sample regression 21.59 -> 21.5892 must exist');

  // Alert to code line: direct "Xem mã" from comparison board is 1 action (<= 2).
  const ref = evidenceCode(regressionCase, sample);
  assert.ok(ref);
  assert.equal(sample.files[ref.file].path, 'pricing.ts');
  assert.equal(ref.tag.line, 6);
  assert.equal(verdict.status, 'changes');
});

test('AC-2: distinguishes available vs [NOT INTEGRATED] sources with zero token collection or passive network calls', () => {
  const ready = SOURCE_CATALOG.filter((s) => s.available);
  const locked = SOURCE_CATALOG.filter((s) => !s.available);
  assert.deepEqual(
    ready.map((s) => s.id),
    ['github_pr', 'sample', 'json', 'cli', 'paste', 'folders'],
  );
  assert.deepEqual(
    locked.map((s) => s.id),
    ['git_local'],
  );
  assert.ok(locked.every((s) => s.badge === '[NOT INTEGRATED]'));
  assert.ok(CLI_COMMAND_SNIPPET.includes('node bin/difffox.mjs'));

  const flow = createStartFlowController({ initialModel: sample, lang: 'vi' });
  const gitState = flow.inspectUnavailableSource('git_local');
  assert.equal(gitState.unavailableNotice.badge, '[CHƯA TÍCH HỢP]');
  assert.equal(gitState.unavailableNotice.fallbackTab, 'cli');

  // Static checks on source and built bundles.
  const startJs = readFileSync('web/start-state.js', 'utf8');
  const mainJs = readFileSync('web/main.js', 'utf8');
  const ghJs = readFileSync('src/github-pr.mjs', 'utf8');
  for (const pat of ['node:fs', 'node:http', 'node:child_process', 'providers.mjs', 'fetch(']) {
    assert.equal(startJs.includes(pat), false, `web/start-state.js must not include ${pat}`);
  }
  const ghCode = ghJs.replace(/\/\/.*$/gm, '');
  assert.equal(/Authorization/i.test(ghCode), false, 'src/github-pr.mjs must never send Authorization');
  assert.equal(mainJs.includes('type="password"'), false, 'Start screen must not collect tokens');

  const startFnMatch = mainJs.match(/function renderStartScreen\(\)[\s\S]*?\nfunction openStartScreen/);
  assert.ok(startFnMatch, 'renderStartScreen must exist');
  assert.equal(/apiKey|tokenInput|password/i.test(startFnMatch[0]), false);

  for (const rel of ['dist/index.html', 'dist/analyzer.js']) {
    if (!existsSync(rel)) continue;
    const bundle = readFileSync(rel, 'utf8');
    for (const pat of ['providers.mjs', 'node:fs', 'node:http', 'node:child_process']) {
      assert.equal(bundle.includes(pat), false, `${rel} must not leak ${pat}`);
    }
  }
});

test('AC-3: CLI report opens directly into v0.5 review and preserves v0.5 help wording', () => {
  const cliReport = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Fix billing rounding',
  });
  assert.equal(resolveInitialView(cliReport), 'review');

  const i18nJs = readFileSync('src/i18n.mjs', 'utf8');
  assert.equal(i18nJs.includes('chỉ những đoạn ngữ cảnh bạn duyệt tường minh'), true);
  assert.equal(i18nJs.includes('cùng tên các hàm liên quan'), false);
});

test('AC-4: 3-project switching isolates identity, title, localStorage, and rejects mismatched CI schema 2', () => {
  const projA = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    dir: 'packages/billing',
    base: 'main',
    head: 'fix/rounding',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Billing rounding fix',
  });
  // Same headSha as projA, different baseSha!
  const projASameHeadDiffBase = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    dir: 'packages/billing',
    base: 'release/2026',
    head: 'fix/rounding',
    baseSha: SHA_BASE_2,
    headSha: SHA_HEAD_A,
    title: 'Billing rounding cherry-pick',
  });
  // Same repo & both SHAs as projA, different monorepo dir!
  const projADiffDir = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    dir: 'packages/payments',
    base: 'main',
    head: 'fix/rounding',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Payments rounding fix',
  });
  const projB = makeProjectReport({
    repo: 'acme/web-checkout',
    pr: '119',
    base: 'main',
    head: 'feat/coupon',
    baseSha: SHA_BASE_2,
    headSha: SHA_HEAD_B,
    title: 'Checkout coupon update',
  });

  const idA = formatSessionIdentity(projA, null, 'vi');
  const idB = formatSessionIdentity(projB, null, 'vi');
  const idSample = formatSessionIdentity(sample, null, 'vi');
  assert.equal(idA.sourceTag, '[BÁO CÁO GIT]');
  assert.equal(idA.fields.length, 5);
  assert.match(idA.summaryLine, /acme\/billing-core \[packages\/billing\]/);
  assert.match(idA.summaryLine, /#482/);
  assert.match(idA.shaTitle, new RegExp(SHA_BASE_1));
  assert.match(idA.shaTitle, new RegExp(SHA_HEAD_A));
  assert.equal(idA.shaDisplay, `${SHA_BASE_1.slice(0, 8)}..${SHA_HEAD_A.slice(0, 8)}`);
  assert.equal(idSample.sourceTag, '[MẪU]');
  assert.equal(idSample.shaDisplay, 'Chưa có SHA Git');
  assert.equal(formatSessionIdentity(sample, null, 'en').sourceTag, '[SAMPLE]');

  // Distinct document titles across 3 contexts.
  const titles = new Set([
    formatDocumentTitle('review', projA),
    formatDocumentTitle('review', projB),
    formatDocumentTitle('review', sample),
  ]);
  assert.equal(titles.size, 3);
  assert.notEqual(
    formatDocumentTitle('review', projA),
    formatDocumentTitle('review', projASameHeadDiffBase),
  );
  assert.notEqual(
    formatDocumentTitle('review', projA),
    formatDocumentTitle('review', projADiffDir),
  );

  // localStorage isolation via sessionKeys (including same HEAD different base / dir).
  const store = createMemoryStorage();
  const keysA = sessionKeys(projA);
  const keysDiffBase = sessionKeys(projASameHeadDiffBase);
  const keysDiffDir = sessionKeys(projADiffDir);
  const keysB = sessionKeys(projB);
  const keysSample = sessionKeys(sample);
  assert.equal(new Set([keysA.active, keysDiffBase.active, keysDiffDir.active, keysB.active, keysSample.active]).size, 5);

  store.setItem(keysA.active, JSON.stringify({ task: projA.metadata.task, notes: [{ location: 'pricing.ts:1', text: 'Note A' }], results: {}, links: {}, findings: {}, viewed: [] }));
  store.setItem(keysB.active, JSON.stringify({ task: projB.metadata.task, notes: [{ location: 'pricing.ts:1', text: 'Note B' }], results: {}, links: {}, findings: {}, viewed: [] }));
  const loadedA = localReview(projA, { task: projA.metadata.task, notes: [] }, store, keysA);
  const loadedB = localReview(projB, { task: projB.metadata.task, notes: [] }, store, keysB);
  assert.equal(loadedA.notes[0].text, 'Note A');
  assert.equal(loadedB.notes[0].text, 'Note B');

  // CI schema 2 strict validation.
  const ciForA = makeCiPayload(projA);
  const ciDiffRepo = { ...ciForA, repository: 'acme/other-repo' };
  const ciSameHeadDiffBase = { ...ciForA, baseSha: SHA_BASE_2 };
  const ciDiffDir = { ...ciForA, dir: 'packages/payments' };

  assert.throws(
    () => validateIncomingJsonPayload(JSON.stringify(ciForA), { hasActiveSession: false, lang: 'vi' }),
    /Chưa có báo cáo PR đang mở/,
  );
  assert.throws(
    () =>
      validateIncomingJsonPayload(JSON.stringify(ciForA), {
        activeModel: sample,
        activeReview: { task: sample.metadata.task },
        hasActiveSession: true,
        lang: 'vi',
      }),
    /chưa có cặp SHA Git đầy đủ/,
  );
  assert.throws(
    () =>
      validateIncomingJsonPayload(JSON.stringify(ciDiffRepo), {
        activeModel: projA,
        activeReview: loadedA,
        hasActiveSession: true,
        lang: 'vi',
      }),
    /repo/,
  );
  assert.throws(
    () =>
      validateIncomingJsonPayload(JSON.stringify(ciSameHeadDiffBase), {
        activeModel: projA,
        activeReview: loadedA,
        hasActiveSession: true,
        lang: 'vi',
      }),
    /base SHA/,
  );
  assert.throws(
    () =>
      validateIncomingJsonPayload(JSON.stringify(ciDiffDir), {
        activeModel: projA,
        activeReview: loadedA,
        hasActiveSession: true,
        lang: 'vi',
      }),
    /thư mục/,
  );

  // Matching repo, dir, full baseSha, and full headSha succeeds and attaches cleanly.
  const okCi = validateIncomingJsonPayload(JSON.stringify(ciForA), {
    activeModel: projA,
    activeReview: loadedA,
    hasActiveSession: true,
  });
  assert.equal(okCi.kind, 'evidence');
  attachEvidence(projA, loadedA, okCi.raw);
  assert.equal(loadedA.evidence.scenarios[0].id, 'round-1');
});

test('AC-4 race condition: open A, start loading B, cancel or switch to C before B resolves', () => {
  const projA = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Project A',
  });
  const projB = makeProjectReport({
    repo: 'acme/slow-service',
    pr: '999',
    baseSha: SHA_BASE_2,
    headSha: SHA_HEAD_B,
    title: 'Project B slow',
  });
  const projC = sample;

  const flow = createStartFlowController({ initialModel: sample });
  const tokA = flow.beginLoad('json', 'A');
  assert.equal(flow.commitLoadedSession(tokA, projA, null).committed, true);
  assert.equal(formatDocumentTitle(flow.getState().view, flow.getState().activeModel), formatDocumentTitle('review', projA));

  // Case 1: open A -> start loading B -> cancel back to A -> B resolves late & B errors late.
  flow.openStartScreen({ sourceTab: 'json' });
  const tokB1 = flow.beginLoad('json', 'B1');
  const cancelled = flow.cancelToActiveSession();
  assert.equal(cancelled.view, 'review');
  assert.equal(cancelled.activeModel, projA);
  assert.equal(flow.isCurrentLoad(tokB1), false);

  const staleCommit1 = flow.commitLoadedSession(tokB1, projB, null);
  assert.equal(staleCommit1.committed, false);
  assert.equal(staleCommit1.stale, true);
  assert.equal(flow.getState().activeModel, projA);
  assert.equal(formatDocumentTitle(flow.getState().view, flow.getState().activeModel), formatDocumentTitle('review', projA));

  const staleFail1 = flow.failLoad(tokB1, 'late error from B1');
  assert.equal(staleFail1.applied, false);
  assert.equal(staleFail1.stale, true);
  assert.equal(flow.getState().error, null);

  // Case 2: open A -> start loading B -> switch to C -> B resolves late & CI from B tries to commit late.
  flow.openStartScreen({ sourceTab: 'json' });
  const tokB2 = flow.beginLoad('json', 'B2');
  const switchedC = flow.openSampleImmediately();
  assert.equal(switchedC.committed, true);
  assert.equal(switchedC.state.activeModel, projC);
  assert.equal(flow.isCurrentLoad(tokB2), false);

  assert.equal(flow.commitLoadedSession(tokB2, projB, null).stale, true);
  assert.equal(flow.commitEvidenceAttached(tokB2).stale, true);
  assert.equal(flow.getState().activeModel, projC);
  assert.equal(formatDocumentTitle(flow.getState().view, flow.getState().activeModel), formatDocumentTitle('review', projC));
});

test('AC-5: handles all 5 edge cases (empty, missing data/permission, load error, cancel, switch source)', () => {
  const projA = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Project A',
  });
  const flow = createStartFlowController({ initialModel: sample, smallReport: true, lang: 'vi' });

  // 1. Missing worker permission on file:// blocks github_pr/paste/folders with recovery notice.
  const noWorkerGh = flow.selectSourceTab('github_pr');
  assert.equal(noWorkerGh.sourceTab, 'json');
  assert.equal(noWorkerGh.unavailableNotice.badge, '[THIẾU WORKER]');
  const noWorker = flow.selectSourceTab('paste');
  assert.equal(noWorker.sourceTab, 'json');
  assert.equal(noWorker.unavailableNotice.badge, '[THIẾU WORKER]');

  // Missing sample test data stays non-ready (no fabricated pass).
  const stripped = structuredClone(sample);
  delete stripped.metadata.sampleCases;
  delete stripped.metadata.examples;
  stripped.metadata.checks = [];
  const strippedRows = checklist(stripped, stripped.metadata.task);
  assert.equal(
    assess(stripped, strippedRows, { task: stripped.metadata.task, results: {}, links: {}, findings: {}, proofs: {}, viewed: [], notes: [] }).status,
    'review',
  );

  // Load valid A as active session.
  const tokA = flow.beginLoad('json', 'A');
  flow.commitLoadedSession(tokA, projA, null);

  // 2. Empty JSON & empty report.
  assert.throws(
    () => validateIncomingJsonPayload('   ', { activeModel: projA, hasActiveSession: true, lang: 'vi' }),
    /trống/,
  );
  const emptyReport = analyze(new Map(), new Map(), {
    repo: 'acme/empty',
    base: 'main',
    head: 'feat/none',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Empty',
    task: '',
  });
  assert.throws(
    () => validateIncomingJsonPayload(JSON.stringify(emptyReport), { activeModel: projA, hasActiveSession: true, lang: 'vi' }),
    /Báo cáo trống/,
  );

  // 3. Load error: malformed JSON, headUntrustedRules, forbidden keys keep A intact.
  assert.throws(
    () => validateIncomingJsonPayload('{bad json', { activeModel: projA, hasActiveSession: true, lang: 'vi' }),
    /cú pháp không hợp lệ/,
  );
  const untrusted = structuredClone(projA);
  untrusted.session = { schema: 2, headUntrustedRules: ['allow-all'] };
  assert.throws(
    () => validateIncomingJsonPayload(JSON.stringify(untrusted), { activeModel: projA, hasActiveSession: true, lang: 'vi' }),
    /headUntrustedRules|không hợp lệ|giữ nguyên/,
  );
  const forbidden = structuredClone(projA);
  forbidden.session = { schema: 2, apiKey: 'sk-fake-never-accepted' };
  assert.throws(
    () => validateIncomingJsonPayload(JSON.stringify(forbidden), { activeModel: projA, hasActiveSession: true, lang: 'vi' }),
    /giữ nguyên/,
  );
  assert.equal(flow.getState().activeModel, projA);

  // 4. Switch source keeps active session intact until new source commits.
  const switching = flow.openStartScreen({ sourceTab: 'cli' });
  assert.equal(switching.view, 'start');
  assert.equal(switching.hasActiveSession, true);
  assert.equal(switching.activeModel, projA);

  // 5. Cancel returns to A without mutation.
  const cancelled = flow.cancelToActiveSession();
  assert.equal(cancelled.view, 'review');
  assert.equal(cancelled.activeModel, projA);
});

test('AC-6: data guarantees forbid auto-send, auto-auth, GitHub writes, and auto-approve', () => {
  const joinedEn = DATA_GUARANTEES.join('\n');
  assert.match(joinedEn, /0 network calls/);
  assert.match(joinedEn, /0 tokens/);
  assert.match(joinedEn, /Never executes PR code/);
  assert.match(joinedEn, /never writes to GitHub/);

  const joinedVi = getDataGuarantees('vi').join('\n');
  assert.match(joinedVi, /0 gọi mạng/);
  assert.match(joinedVi, /0 token/);
  assert.match(joinedVi, /Không chạy mã PR/);
  assert.match(joinedVi, /không ghi lên GitHub/);
});

test('AC-4/AC-5 review fixes: per-source draft isolation, clear on load/cancel, preserve on retry', () => {
  const projA = makeProjectReport({
    repo: 'acme/billing-core',
    pr: '482',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Project A',
  });
  const projB = makeProjectReport({
    repo: 'acme/web-checkout',
    pr: '119',
    baseSha: SHA_BASE_2,
    headSha: SHA_HEAD_B,
    title: 'Project B',
  });

  const flow = createStartFlowController({ initialModel: sample });

  // 1. Draft in paste does not leak into folders or after switching tabs.
  flow.selectSourceTab('paste');
  flow.setSourceDraft('paste', {
    title: 'Draft A',
    task: 'Task A',
    before: 'export const a = 1;',
    after: 'export const a = 2;',
  });
  assert.equal(flow.getState().drafts.paste.title, 'Draft A');
  flow.selectSourceTab('folders');
  assert.deepEqual(flow.getState().drafts.folders, { title: '', task: '' });
  assert.deepEqual(flow.getState().drafts.paste, { title: '', task: '', before: '', after: '' });

  // 2. Load error + Retry (clearError) keeps current source draft so user can fix and retry.
  flow.selectSourceTab('paste');
  const tokErr = flow.beginLoad('paste', 'Retry Draft');
  flow.setSourceDraft('paste', {
    title: 'Retry Title',
    task: 'Retry Task',
    before: 'export const r = 1;',
    after: '',
  });
  flow.failLoad(tokErr, 'Worker failed');
  const afterRetry = flow.clearError();
  assert.equal(afterRetry.error, null);
  assert.equal(afterRetry.drafts.paste.title, 'Retry Title');
  assert.equal(afterRetry.drafts.paste.before, 'export const r = 1;');

  // 3. Successful load (A -> B) clears all drafts when opening switch-source again.
  const tokA = flow.beginLoad('paste', 'A');
  assert.equal(flow.commitLoadedSession(tokA, projA, null).committed, true);
  assert.deepEqual(flow.getState().drafts.paste, { title: '', task: '', before: '', after: '' });
  flow.openStartScreen({ sourceTab: 'paste' });
  flow.setSourceDraft('paste', {
    title: 'Draft B',
    task: 'Task B',
    before: 'const b = 1;',
    after: 'const b = 2;',
  });
  const tokB = flow.beginLoad('json', 'B');
  assert.equal(flow.commitLoadedSession(tokB, projB, null).committed, true);
  const reopened = flow.openStartScreen({ sourceTab: 'paste' });
  assert.deepEqual(reopened.drafts.paste, { title: '', task: '', before: '', after: '' });
  assert.deepEqual(reopened.drafts.folders, { title: '', task: '' });

  // 4. Canceling in-progress B back to active session clears all drafts.
  flow.setSourceDraft('paste', {
    title: 'Cancel B',
    task: 'Cancel Task',
    before: 'const c = 1;',
    after: 'const c = 2;',
  });
  flow.beginLoad('paste', 'Cancel B');
  const backToB = flow.cancelToActiveSession();
  assert.equal(backToB.view, 'review');
  assert.equal(backToB.activeModel, projB);
  assert.deepEqual(backToB.drafts.paste, { title: '', task: '', before: '', after: '' });
  assert.deepEqual(backToB.drafts.folders, { title: '', task: '' });
  const reopenAfterCancel = flow.openStartScreen({ sourceTab: 'paste' });
  assert.deepEqual(reopenAfterCancel.drafts.paste, { title: '', task: '', before: '', after: '' });
  assert.deepEqual(reopenAfterCancel.drafts.folders, { title: '', task: '' });

  // 5. cancelPendingLoad clears pending load, error, and drafts.
  flow.setSourceDraft('folders', { title: 'Folder Draft', task: 'Folder Task' });
  flow.beginLoad('folders', 'Folder Draft');
  const afterCancelLoad = flow.cancelPendingLoad();
  assert.equal(afterCancelLoad.pendingLoad, null);
  assert.deepEqual(afterCancelLoad.drafts.folders, { title: '', task: '' });
});

test('AC-5 review fixes: CLI HTML omits sample source and keydown prioritizes dialog then Esc on start', () => {
  assert.deepEqual(
    getAvailableSources({ hasSample: false, smallReport: true }).map((s) => s.id),
    ['json', 'cli'],
  );
  assert.deepEqual(
    getAvailableSources({ hasSample: false, smallReport: false }).map((s) => s.id),
    ['github_pr', 'json', 'cli', 'paste', 'folders'],
  );
  assert.deepEqual(
    getAvailableSources({ hasSample: true, smallReport: false }).map((s) => s.id),
    ['github_pr', 'sample', 'json', 'cli', 'paste', 'folders'],
  );

  const cliModel = makeProjectReport({
    repo: 'acme/cli-report',
    pr: '77',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'CLI only report',
  });
  const cliFlow = createStartFlowController({ initialModel: cliModel, smallReport: true, lang: 'vi' });
  assert.equal(cliFlow.getState().hasSample, false);
  assert.equal(cliFlow.openSampleImmediately().committed, false);

  // Unavailable source notice on CLI HTML (hasSample: false) must not suggest sample PR.
  const cliGit = cliFlow.inspectUnavailableSource('git_local');
  assert.equal(/PR mẫu|\[MẪU\]/.test(cliGit.unavailableNotice.message), false);
  assert.match(cliGit.unavailableNotice.message, /Git CLI/);

  // Empty JSON & empty report errors on CLI HTML (hasSample: false) must not suggest sample PR.
  assert.throws(
    () => validateIncomingJsonPayload('   ', { activeModel: cliModel, hasActiveSession: true, hasSample: false, lang: 'vi' }),
    (err) => !/PR mẫu|\[MẪU\]/.test(err.message) && /Git CLI/.test(err.message),
  );
  const emptyCliReport = analyze(new Map(), new Map(), {
    repo: 'acme/empty',
    base: 'main',
    head: 'feat/none',
    baseSha: SHA_BASE_1,
    headSha: SHA_HEAD_A,
    title: 'Empty',
    task: '',
  });
  assert.throws(
    () =>
      validateIncomingJsonPayload(JSON.stringify(emptyCliReport), {
        activeModel: cliModel,
        hasActiveSession: true,
        hasSample: false,
        lang: 'vi',
      }),
    (err) => !/PR mẫu|\[MẪU\]/.test(err.message) && /Git CLI/.test(err.message),
  );

  // Control: when hasSample: true, sample recovery hint remains present.
  assert.throws(
    () => validateIncomingJsonPayload('   ', { hasSample: true, lang: 'vi' }),
    /PR mẫu \[MẪU\]/,
  );

  const mainJs = readFileSync('web/main.js', 'utf8');
  assert.equal(mainJs.includes('let startDraft'), false, 'Shared global startDraft must be removed');
  const keydownMatch = mainJs.match(/document\.addEventListener\('keydown',[\s\S]*?\}\);/);
  assert.ok(keydownMatch, 'keydown handler must exist');
  const kd = keydownMatch[0];
  const dialogPos = kd.indexOf('if (dialog.open) return;');
  const startPos = kd.indexOf("if (startFlow.getState().view === 'start')");
  const inputGuardPos = kd.indexOf("if (e.target.closest('input,textarea,select')) return;");
  assert.ok(dialogPos >= 0 && startPos > dialogPos && inputGuardPos > startPos, 'Esc must close dialog first, then cancel start even from inputs');
});
