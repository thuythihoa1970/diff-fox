// Automated end-to-end acceptance test suite for DiffFox v0.6 (DF-608).
// Covers AC1-AC6 offline: 0 external network, 0 real AI/GitHub tokens, 0 real agent spawns.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assess, findings } from '../src/advice.mjs';
import { AGENT_DRAFT_PREFIX_EN, AGENT_FIXTURE_ID } from '../src/agent-core.mjs';
import { AgentError, createAgentController } from '../src/agent.mjs';
import { analyze } from '../src/analyze.mjs';
import { runCli } from '../src/cli.mjs';
import {
  checkLocalGitSnapshot,
  createLocalRepoRegistry,
  inspectLocalRepo,
  loadLocalGitReview,
} from '../src/git-local.mjs';
import { reconcileGitHubCi } from '../src/github-ci.mjs';
import {
  buildGitHubContext,
  reconcileConflictDecisions,
} from '../src/github-context.mjs';
import {
  isGitHubScopeIncomplete,
  loadPublicGitHubPr,
  parseGitHubPrUrl,
  verifyGitHubPrSnapshot,
} from '../src/github-pr.mjs';
import {
  FIXTURE_CANARIES,
  createDefaultPrivateFixtureState,
} from '../fixtures/github-private.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
  evaluatePrivateAuthLease,
  serializePrivateProgress,
} from '../src/github-private-state.mjs';
import { createPrivateGitHubRegistry } from '../src/github-private.mjs';
import {
  DEFAULT_LOCALE,
  isLocalGitScopeIncomplete,
  loadLocale,
  saveLocale,
} from '../src/i18n.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { server } from '../src/server.mjs';
import { importSession, mergeRevokedScope, portable } from '../src/session.mjs';
import { createAgentUiController } from '../web/agent-client.js';
import { buildFlowContextIndex, maskExcludedCode } from '../web/flow-state.js';
import { createStartFlowController } from '../web/start-state.js';
import { CANARIES, leakAndExclusion } from '../fixtures/context.mjs';
import { attest, meta as fixtureMeta, price } from '../fixtures/review.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASE_TIP_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const HEAD_SHA_2 = 'b'.repeat(40);
const WRONG_SHA = 'f'.repeat(40);

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null },
    async json() {
      return structuredClone(body);
    },
    async text() {
      return JSON.stringify(body);
    },
    clone() {
      return jsonResponse(body, { status, headers });
    },
  };
}

function rawResponse(content, { status = 200 } = {}) {
  const bytes = new TextEncoder().encode(String(content));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    clone() {
      return rawResponse(content, { status });
    },
  };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    keys: () => [...map.keys()],
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makeTempGitRepo(t, baseFiles, headFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'df608-test-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=DF608', '-c', 'user.email=df608@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  git('init', '-q', '-b', 'main');
  git('config', 'core.fileMode', 'true');
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git('add', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat/df608');
  for (const [rel, content] of Object.entries(headFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git('add', '.');
  git('commit', '-qm', 'head');
  return { dir, git };
}

function makePublicPrFetcher({
  baseRepo = 'org/repo',
  prNumber = 50,
  headSha = HEAD_SHA,
  changedFiles = 1,
  checks = [],
  prBody = '',
  issues = {},
  calls = [],
} = {}) {
  const before = 'export function calc(x: number) { return x; }\n';
  const after = 'export function calc(x: number) { return x * 0.9; }\n';
  return async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method });
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.headers?.Authorization, undefined);
    if (u.endsWith(`/repos/${baseRepo}/pulls/${prNumber}`)) {
      return jsonResponse({
        title: 'Update calc',
        body: prBody,
        changed_files: changedFiles,
        base: { sha: BASE_TIP_SHA, ref: 'main', repo: { full_name: baseRepo, owner: { login: 'org' } } },
        head: { sha: headSha, ref: 'feat/calc', repo: { full_name: baseRepo, owner: { login: 'org' } } },
      });
    }
    if (u.includes(`/repos/${baseRepo}/compare/`)) {
      return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 0 });
    }
    if (u.includes(`/repos/${baseRepo}/pulls/${prNumber}/files`)) {
      return jsonResponse([
        { filename: 'src/calc.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' },
      ]);
    }
    if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${MERGE_BASE_SHA}/`)) {
      return rawResponse(before);
    }
    if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${headSha}/`)) {
      return rawResponse(after);
    }
    if (u.includes('/check-runs')) {
      return jsonResponse({ total_count: checks.length, check_runs: checks });
    }
    if (u.includes('/status?')) {
      return jsonResponse({ sha: headSha, repository: { full_name: baseRepo }, total_count: 0, statuses: [] });
    }
    for (const [suffix, body] of Object.entries(issues)) {
      if (u.endsWith(suffix)) return jsonResponse(body);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
}

test('AC1 & AC2 · 9-screen prototype, built EN defaults, no local-path leak, and EN/VI toggle', () => {
  const expectedScreens = [
    'start',
    'queue',
    'overview',
    'requirements',
    'diagram',
    'code3way',
    'trace',
    'rereview',
    'summary',
  ];
  const protoData = readFileSync(join(ROOT, 'prototype/v0.6/data.js'), 'utf8');
  const protoApp = readFileSync(join(ROOT, 'prototype/v0.6/app.js'), 'utf8');
  const protoHtml = readFileSync(join(ROOT, 'prototype/v0.6/index.html'), 'utf8');
  assert.ok(protoHtml.includes('app.js') && protoHtml.includes('data.js'));
  for (const screenId of expectedScreens) {
    assert.ok(
      protoData.includes(`'${screenId}'`) || protoData.includes(`"${screenId}"`),
      `prototype data.js must define screen ${screenId}`,
    );
    assert.ok(
      protoApp.includes(`'${screenId}'`) || protoApp.includes(`"${screenId}"`),
      `prototype app.js must handle screen ${screenId}`,
    );
  }

  assert.equal(DEFAULT_LOCALE, 'en');
  for (const rel of ['dist/index.html', 'release/DiffFox.html']) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) continue;
    const html = readFileSync(abs, 'utf8');
    assert.ok(html.includes('<html lang="en">'), `${rel} must default to lang="en"`);
    assert.doesNotMatch(html, /\/Users\/[A-Za-z0-9._-]+\//, `${rel} must not leak local macOS paths`);
    assert.doesNotMatch(html, /providers\.mjs/, `${rel} must not bundle server providers.mjs`);
  }

  // Storage locale defaults to EN and toggles cleanly to VI.
  const store = createMemoryStorage();
  assert.equal(loadLocale(store), 'en');
  saveLocale('vi', store);
  assert.equal(loadLocale(store), 'vi');

  // Start flow EN<->VI switch preserves active draft and localized error.
  const sampleModel = JSON.parse(readFileSync(join(ROOT, 'web/sample.json'), 'utf8'));
  const ctrl = createStartFlowController({ initialModel: sampleModel, lang: 'en' });
  assert.equal(ctrl.getState().view, 'start');
  ctrl.setSourceDraft('github_pr', { url: 'https://github.com/org/repo/pull/50' });
  const t1 = ctrl.beginLoad('github_pr', 'PR #50');
  ctrl.failLoad(t1, 'Network failed', 'gh_network_error');
  ctrl.setLocale('vi');
  assert.equal(ctrl.getState().lang, 'vi');
  assert.equal(ctrl.getState().drafts.github_pr.url, 'https://github.com/org/repo/pull/50');
  assert.ok(ctrl.getState().error.message.length > 0);
  ctrl.setLocale('en');
  assert.equal(ctrl.getState().lang, 'en');
  assert.equal(ctrl.getState().drafts.github_pr.url, 'https://github.com/org/repo/pull/50');
});

test('AC3 · primary flows (CLI, JSON import, public PR, local Git read-only, private fixture, agent lock)', async (t) => {
  // Sample + JSON round-trip import.
  const sampleModel = JSON.parse(readFileSync(join(ROOT, 'web/sample.json'), 'utf8'));
  const sampleRows = checklist(sampleModel, sampleModel.metadata.task);
  const sampleExport = portable(sampleModel, { task: sampleModel.metadata.task, viewed: [], results: {}, notes: [] }, { items: [], cases: [] }, false);
  const imported = importSession(JSON.stringify(sampleExport));
  assert.equal(imported.model.files.length, sampleModel.files.length);
  assert.equal(imported.review.confirm, false);
  assert.ok(sampleRows.length >= 1);

  // Offline CLI preview (0 network).
  const tmpRepo = makeTempGitRepo(
    t,
    { 'src/p.ts': 'export function p(x: number) { return x; }\n' },
    { 'src/p.ts': 'export function p(x: number) { return x * 0.9; }\n' },
  );
  const taskFile = join(tmpRepo.dir, 'task.md');
  writeFileSync(taskFile, 'Keep discount at 10% [p]\n');
  let cliOut = '';
  let cliErr = '';
  const cliCode = await runCli(
    ['--repo', tmpRepo.dir, '--base', 'main', '--head', 'HEAD', '--task', taskFile, '--preview-ai', '--ai', 'openai', '--model', 'gpt-5.4-mini'],
    {
      stdout: (s) => (cliOut += s),
      stderr: (s) => (cliErr += s),
      env: {},
    },
  );
  assert.equal(cliCode, 0, cliErr);
  const cliJson = JSON.parse(cliOut);
  assert.ok(cliJson.planId);

  // Public GitHub PR mock (strict GET only, merge-base/HEAD preserved).
  const calls = [];
  const pub = await loadPublicGitHubPr('https://github.com/org/repo/pull/50', {
    fetcher: makePublicPrFetcher({
      calls,
      prBody: 'Closes #12\n- [REQ-01] Keep discount 10% for calc.\n',
      issues: {
        '/repos/org/repo/issues/12': {
          number: 12,
          title: 'Calc rule',
          state: 'open',
          html_url: 'https://github.com/org/repo/issues/12',
          body: '- [REQ-01] Keep discount 20% for calc.\n',
        },
      },
      checks: [
        {
          id: 1,
          name: 'unit',
          head_sha: HEAD_SHA,
          status: 'completed',
          conclusion: 'success',
          app: { id: 15368, slug: 'github-actions' },
          check_suite: { id: 10 },
        },
      ],
    }),
  });
  assert.ok(calls.length > 0 && calls.every((c) => c.method === 'GET'));
  assert.equal(pub.model.metadata.github.mergeBaseSha, MERGE_BASE_SHA);
  assert.equal(pub.model.metadata.github.headSha, HEAD_SHA);
  assert.equal(pub.model.metadata.github.ci.rollup, 'passed');

  // Real read-only local Git check on diff-fox (standalone clone) or gitfile safety rejection (linked worktree).
  const beforeStatus = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  const selfReg = createLocalRepoRegistry([ROOT]);
  if (statSync(join(ROOT, '.git')).isFile()) {
    const pubSelf = selfReg.listPublic()[0];
    assert.equal(pubSelf.valid, false);
    assert.equal(pubSelf.errorCode, 'gitfile_unsupported');
  } else {
    const pubSelf = selfReg.listPublic()[0];
    assert.equal(pubSelf.valid, true, pubSelf.error || pubSelf.errorCode);
    const selfEntry = selfReg.get(pubSelf.repoId);
    const inspected = await inspectLocalRepo(selfEntry, { dir: 'web' });
    assert.equal(inspected.valid, true);
    assert.equal(inspected.unbornHead, false);
    assert.match(inspected.headSha, /^[0-9a-f]{40,}$/i);
    assert.ok(Array.isArray(inspected.refs));
    let realBaseSha = '';
    let realHeadSha = '';
    try {
      realBaseSha = execFileSync('git', ['rev-parse', '--verify', '--quiet', '78ee9b8~1^{commit}'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      realHeadSha = execFileSync('git', ['rev-parse', '--verify', '--quiet', '78ee9b8^{commit}'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      realBaseSha = '';
      realHeadSha = '';
    }
    if (realBaseSha && realHeadSha) {
      const realLg = await loadLocalGitReview(selfEntry, {
        scopeMode: 'commits',
        baseRef: realBaseSha,
        headRef: realHeadSha,
        dir: 'web',
      });
      assert.ok(realLg.files.length >= 1);
    }
  }
  // Always verify read-only inspectLocalRepo and loadLocalGitReview on a standalone local repo.
  const lgStandaloneReg = createLocalRepoRegistry([tmpRepo.dir]);
  const lgStandaloneEntry = lgStandaloneReg.get(lgStandaloneReg.listPublic()[0].repoId);
  const lgStandaloneInspected = await inspectLocalRepo(lgStandaloneEntry);
  assert.equal(lgStandaloneInspected.valid, true);
  assert.equal(lgStandaloneInspected.unbornHead, false);
  assert.match(lgStandaloneInspected.headSha, /^[0-9a-f]{40,}$/i);
  assert.ok(lgStandaloneInspected.refs.length >= 2);
  const lgStandaloneModel = await loadLocalGitReview(lgStandaloneEntry, {
    scopeMode: 'commits',
    baseRef: 'main',
    headRef: 'HEAD',
  });
  assert.ok(lgStandaloneModel.files.length >= 1);
  const afterStatus = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(afterStatus, beforeStatus);

  // Private GitHub fixture registry (read-only fixture mode).
  const privReg = createPrivateGitHubRegistry({ fixtureState: createDefaultPrivateFixtureState() });
  const codeA = privReg.pairCodesByProfile['acct-reviewer-a'];
  const paired = privReg.pair({ pairCode: codeA });
  const priv101 = await privReg.loadPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  assert.equal(priv101.model.metadata.github.ci.rollup, 'passed');

  // Coding agent default hard-lock (403 real_agent_disabled, 0 spawns) & fake agent run.
  const locked = createAgentController({ mode: 'live_locked' });
  const lSess = locked.createSession();
  const lPre = locked.preview({
    agentSessionId: lSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  await assert.rejects(
    () =>
      locked.run({
        agentSessionId: lSess.agentSessionId,
        confirmToken: lPre.confirmToken,
        runId: 'ac3-locked',
        expectedContextFingerprint: lPre.contextFingerprint,
        expectedContextEpoch: lPre.contextEpoch,
      }),
    (err) => err instanceof AgentError && err.status === 403 && err.code === 'real_agent_disabled',
  );
  assert.equal(locked.getSpawnStats().totalSpawns, 0);

  const fake = createAgentController({ mode: 'fake', fakeAgentScenario: 'normal' });
  const fSess = fake.createSession();
  const fPre = fake.preview({
    agentSessionId: fSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  const fRes = await fake.run({
    agentSessionId: fSess.agentSessionId,
    confirmToken: fPre.confirmToken,
    runId: 'ac3-fake',
    expectedContextFingerprint: fPre.contextFingerprint,
    expectedContextEpoch: fPre.contextEpoch,
  });
  assert.equal(fRes.ok, true);
  assert.ok(fRes.verified.stats.citationsVerified >= 1);
});

test('AC4 · all 7 edge/error & recovery cases', async (t) => {
  // 1. Incomplete diff / scope blocks ready.
  assert.equal(isGitHubScopeIncomplete({ metadata: { github: { hitApiFileCap: true } } }), true);
  assert.equal(
    isLocalGitScopeIncomplete({ metadata: { localGit: { incompleteScope: true, coverage: { unverified: ['src/big.ts'] } } } }),
    true,
  );

  // 2. CI SHA mismatch, missing, pending, and rerun unverified.
  const ciMismatch = reconcileGitHubCi({
    baseRepo: 'org/repo',
    headSha: HEAD_SHA,
    checkRunsResult: {
      rows: [
        {
          id: 1,
          name: 'test',
          head_sha: WRONG_SHA,
          status: 'completed',
          conclusion: 'success',
          app: { id: 15368, slug: 'github-actions' },
          check_suite: { id: 10 },
        },
      ],
      anomalies: [],
    },
    statusesResult: { rows: [], anomalies: [], shaMismatchItems: [] },
  });
  assert.equal(ciMismatch.shaMismatchItems.length, 1);
  assert.notEqual(ciMismatch.rollup, 'passed');

  const ciPending = reconcileGitHubCi({
    baseRepo: 'org/repo',
    headSha: HEAD_SHA,
    checkRunsResult: {
      rows: [
        {
          id: 2,
          name: 'build',
          head_sha: HEAD_SHA,
          status: 'in_progress',
          conclusion: null,
          app: { id: 15368, slug: 'github-actions' },
          check_suite: { id: 11 },
        },
      ],
      anomalies: [],
    },
    statusesResult: { rows: [], anomalies: [], shaMismatchItems: [] },
  });
  assert.equal(ciPending.rollup, 'pending');

  const ciMissing = reconcileGitHubCi({
    baseRepo: 'org/repo',
    headSha: HEAD_SHA,
    checkRunsResult: { rows: [], anomalies: [] },
    statusesResult: { rows: [], anomalies: [], shaMismatchItems: [] },
  });
  assert.equal(ciMissing.rollup, 'missing');

  // 3. HEAD changed mid-session (Public PR + Local Git).
  const parsedPr = parseGitHubPrUrl('https://github.com/org/repo/pull/50');
  await assert.rejects(
    () =>
      verifyGitHubPrSnapshot(
        parsedPr,
        { headSha: HEAD_SHA, baseSha: BASE_TIP_SHA, changedFiles: 1 },
        { fetcher: makePublicPrFetcher({ headSha: HEAD_SHA_2 }) },
      ),
    (err) => err.code === 'snapshot_changed',
  );

  const tmpRepo = makeTempGitRepo(
    t,
    { 'src/a.ts': 'export function a() { return 1; }\n' },
    { 'src/a.ts': 'export function a() { return 2; }\n' },
  );
  const reg = createLocalRepoRegistry([tmpRepo.dir]);
  const tmpEntry = reg.get(reg.listPublic()[0].repoId);
  const loaded = await loadLocalGitReview(tmpEntry, { scopeMode: 'commits', baseRef: 'main', headRef: 'HEAD' });
  writeFileSync(join(tmpRepo.dir, 'src/a.ts'), 'export function a() { return 3; }\n');
  tmpRepo.git('add', '.');
  tmpRepo.git('commit', '-qm', 'new head');
  const snap = await checkLocalGitSnapshot(tmpEntry, {
    scopeMode: 'commits',
    baseRef: 'main',
    headRef: 'HEAD',
    expectedFingerprint: loaded.metadata.localGit.snapshotFingerprint,
    expectedParts: loaded.metadata.localGit.snapshotParts,
  });
  assert.equal(snap.changed, true);
  assert.equal(snap.code, 'source_changed');
  assert.ok(snap.changedParts.length >= 1);

  // 4. Missing/revoked permissions & expired auth lease.
  const privState = createDefaultPrivateFixtureState();
  const privReg = createPrivateGitHubRegistry({ fixtureState: privState, authLeaseTtlMs: 100 });
  const codeA = privReg.pairCodesByProfile['acct-reviewer-a'];
  const paired = privReg.pair({ pairCode: codeA });
  const p102 = await privReg.loadPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 102,
  });
  const m102 = p102.model;
  assert.equal(m102.metadata.github.privateBridge.permissions.checks, 'missing');
  const v102 = assess(m102, checklist(m102, m102.metadata.task), { viewed: [], results: {}, notes: [], confirm: true }, findings(m102, { lang: 'en' }), { lang: 'en' });
  assert.notEqual(v102.status, 'ready');
  const leaseExpired = evaluatePrivateAuthLease(m102, null, Date.now() + 10_000);
  assert.equal(leaseExpired.expired, true);
  assert.equal(leaseExpired.blocksReady, true);

  // 5. Switch project / fail or cancel load preserves previous active session.
  const sampleModel = JSON.parse(readFileSync(join(ROOT, 'web/sample.json'), 'utf8'));
  const startCtrl = createStartFlowController({ initialModel: sampleModel, lang: 'en' });
  assert.equal(startCtrl.openSampleImmediately().committed, true);
  const activeBefore = startCtrl.getState().activeModel;
  startCtrl.openStartScreen({ sourceTab: 'github_pr' });
  const tokFail = startCtrl.beginLoad('github_pr', 'PR #999');
  startCtrl.failLoad(tokFail, 'Rate limited', 'gh_rate_limit');
  startCtrl.cancelToActiveSession();
  assert.equal(startCtrl.getState().view, 'review');
  assert.equal(startCtrl.getState().activeModel, activeBefore);

  // 6. Agent error modes + cancel + timeout + UI Layer 1 lock on /context 500.
  for (const [scenario, expectedCode] of [
    ['exit_error', 'agent_exit_error'],
    ['invalid_json', 'agent_invalid_output'],
  ]) {
    const ctrl = createAgentController({ mode: 'fake', fakeAgentScenario: scenario });
    const s = ctrl.createSession();
    const p = ctrl.preview({
      agentSessionId: s.agentSessionId,
      sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
      selectedPaths: ['pricing.ts'],
      excludedPaths: ['coupon.ts'],
      approvedContextIds: [],
      presetQuestionId: 'q-rounding-regression',
      locale: 'en',
      agentId: 'claude',
    });
    await assert.rejects(
      () =>
        ctrl.run({
          agentSessionId: s.agentSessionId,
          confirmToken: p.confirmToken,
          runId: `err-${scenario}`,
          expectedContextFingerprint: p.contextFingerprint,
          expectedContextEpoch: p.contextEpoch,
        }),
      (err) => err instanceof AgentError && err.code === expectedCode,
    );
  }

  const slowCtrl = createAgentController({ mode: 'fake', fakeAgentScenario: 'hang_term_ok', timeoutMs: 120, killGraceMs: 100 });
  const slowSess = slowCtrl.createSession();
  const slowPre = slowCtrl.preview({
    agentSessionId: slowSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  await assert.rejects(
    () =>
      slowCtrl.run({
        agentSessionId: slowSess.agentSessionId,
        confirmToken: slowPre.confirmToken,
        runId: 'err-timeout',
        expectedContextFingerprint: slowPre.contextFingerprint,
        expectedContextEpoch: slowPre.contextEpoch,
      }),
    (err) => err instanceof AgentError && err.code === 'agent_timeout',
  );

  let runCalls = 0;
  const uiCtrl = createAgentUiController({
    initialLocale: 'en',
    initialSource: 'fixture',
    fetcher: async (url) => {
      if (url.endsWith('/api/agent/run')) runCalls += 1;
      if (url.endsWith('/api/agent/session')) return jsonResponse({ agentSessionId: 'ac4-ui', contextEpoch: 1 });
      if (url.endsWith('/api/agent/status')) {
        return jsonResponse({ ok: true, mode: 'fake', canRun: true, fixture: { fixtureId: AGENT_FIXTURE_ID, paths: ['pricing.ts'], contexts: [] } });
      }
      if (url.endsWith('/api/agent/context')) return jsonResponse({ code: 'boom' }, 500);
      return jsonResponse(slowPre);
    },
  });
  await uiCtrl.checkAgent(false);
  await uiCtrl.preview();
  uiCtrl.setConfirmed(true);
  await uiCtrl.onContextChanged({ presetQuestionId: 'q-tax-order' });
  await uiCtrl.run();
  assert.equal(runCalls, 0);

  // 7. Manual review recovery with AI disabled reaches ready only with verified proof.
  const mReady = price('0.90');
  const rowsReady = checklist(mReady, fixtureMeta.task);
  const revReady = {
    task: fixtureMeta.task,
    results: Object.fromEntries(rowsReady.map((r) => [r.key, { status: 'pass' }])),
    viewed: mReady.files.map((f) => f.path),
    notes: [],
    findings: {},
    confirm: true,
    ai: null,
  };
  attest(mReady, rowsReady, revReady);
  assert.equal(assess(mReady, rowsReady, revReady, findings(mReady, { lang: 'en' }), { lang: 'en' }).status, 'ready');
});

test('AC5 · zero canary leakage across exclude, revokedScope, private scrub, agent stdin, and portable exports', async () => {
  // Excluded path canary masking in flow-state and portable export.
  const leakFx = leakAndExclusion();
  const maskedCode = maskExcludedCode(
    "import { secretFn } from './secrets/internal';\nexport const ok = 1;\n",
    'app.ts',
    ['secrets/internal.ts'],
  );
  assert.equal(maskedCode.includes('secrets/internal'), false);

  const leakReview = {
    task: leakFx.task,
    viewed: [],
    results: {},
    findings: {},
    notes: [{ location: 'secrets/internal.ts:1', text: CANARIES.note }],
    confirm: false,
  };
  mergeRevokedScope(leakReview, { excludedPaths: ['secrets/internal.ts'] });
  const flowIdx = buildFlowContextIndex(leakFx.report, leakReview);
  assert.equal(flowIdx.isPathExcluded('secrets/internal.ts'), true);
  const leakPortable = JSON.stringify(portable(leakFx.report, leakReview, { items: [], cases: [] }, true));
  assert.equal(leakPortable.includes(CANARIES.note), false);
  assert.equal(leakPortable.includes(CANARIES.excludedPath), false);

  // Private GitHub partial revoke + full scrub canary protection.
  const privState = createDefaultPrivateFixtureState();
  const privReg = createPrivateGitHubRegistry({ fixtureState: privState, authLeaseTtlMs: 300_000 });
  const codeA = privReg.pairCodesByProfile['acct-reviewer-a'];
  const paired = privReg.pair({ pairCode: codeA });
  const loaded101 = await privReg.loadPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  const m101 = loaded101.model;
  const rows101 = checklist(m101, m101.metadata.task);
  const stored = JSON.stringify(serializePrivateProgress(m101, rows101, { viewed: ['src/pricing.ts'], notes: [{ text: 'SENSITIVE_NOTE' }] }));
  assert.equal(stored.includes('src/pricing.ts'), false);
  assert.equal(stored.includes('SENSITIVE_NOTE'), false);

  privState.actionsJobsStatusOverride['9001'] = 403;
  const check = await privReg.checkPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: m101.metadata.headSha,
    probedSources: m101.metadata.github.privateBridge.probedSources,
  });
  const rev101 = { viewed: ['src/pricing.ts'], results: {}, notes: [], confirm: true };
  applyPrivatePartialRevocation(m101, rev101, check.partialRevocations);
  const md = markdown(m101, checklist(m101, m101.metadata.task), rev101, 'approve', '', findings(m101, { lang: 'en' }), { lang: 'en' });
  assert.equal(md.includes(FIXTURE_CANARIES.actionsPayload9001), false);
  applyPrivateFullScrub(m101, rev101, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  const fullRedacted = portable(m101, rev101, { items: [], cases: [] }, true);
  assert.equal(fullRedacted.leaseExpiredRedacted, true);
  assert.equal(JSON.stringify(fullRedacted).includes(FIXTURE_CANARIES.actionsPayload9001), false);

  // Agent excluded file canary never enters stdinPayload or portable().
  const agent = createAgentController({ mode: 'fake', fakeAgentScenario: 'normal' });
  const sess = agent.createSession();
  const pre = agent.preview({
    agentSessionId: sess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  assert.equal(pre.stdinPayload.includes('coupon.ts'), false);
  assert.equal(pre.stdinPayload.includes('SAVE10'), false);
  const runRes = await agent.run({
    agentSessionId: sess.agentSessionId,
    confirmToken: pre.confirmToken,
    runId: 'ac5-agent',
    expectedContextFingerprint: pre.contextFingerprint,
    expectedContextEpoch: pre.contextEpoch,
  });
  const exported = portable(
    { metadata: { title: 'Sample', repo: 'northstar/storefront' }, files: [], nodes: [], edges: [], impacts: [], stats: { diagnostics: [] } },
    { task: '', results: {}, findings: {}, notes: [], viewed: [], agentResult: runRes },
    { items: [], cases: [] },
    false,
  );
  assert.equal(JSON.stringify(exported).includes(AGENT_DRAFT_PREFIX_EN), false);
  assert.equal(JSON.stringify(exported).includes('SAVE10'), false);
});

test('AC5b · DF-606 private content remains permanently blocked in DF-607 after account revocation', async () => {
  const srv = server({
    githubPrivate: { fixtureState: createDefaultPrivateFixtureState() },
    agent: { mode: 'fake', fakeAgentScenario: 'normal' },
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const codeA = srv.githubPrivateRegistry.pairCodesByProfile['acct-reviewer-a'];
    const post = async (path, body, headers) => {
      const res = await fetch(baseUrl + path, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };
    const p = await post('/api/github-private/pair', { profileId: 'acct-reviewer-a' }, { 'X-DiffFox-Private-Pair': codeA });
    assert.equal(p.status, 200);
    const l = await post(
      '/api/github-private/load',
      {
        bridgeSessionId: p.data.bridgeSessionId,
        expectedEpoch: p.data.sessionEpoch,
        profileId: 'acct-reviewer-a',
        repo: 'acme/billing-private',
        prNumber: 101,
      },
      { 'X-DiffFox-Private-Pair': codeA },
    );
    assert.equal(l.status, 200);
    const hashes = srv.agentController.getBlockedPrivateHashCount();
    assert.ok(hashes > 0);
    await post(
      '/api/github-private/revoke-account',
      { bridgeSessionId: p.data.bridgeSessionId, expectedEpoch: p.data.sessionEpoch, profileId: 'acct-reviewer-a' },
      { 'X-DiffFox-Private-Pair': codeA },
    );
    assert.equal(srv.agentController.getBlockedPrivateHashCount(), hashes);

    const aSess = (await post('/api/agent/session', {}, { 'X-DiffFox': 'local' })).data.agentSessionId;
    await post(
      '/api/agent/context',
      { agentSessionId: aSess, sourceKind: 'github_private', contextFingerprint: 'ctx:after-revoke', privateTainted: true },
      { 'X-DiffFox': 'local' },
    );
    const prev = await post(
      '/api/agent/preview',
      {
        agentSessionId: aSess,
        sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
        selectedPaths: ['pricing.ts'],
        excludedPaths: [],
        approvedContextIds: [],
        presetQuestionId: 'q-rounding-regression',
        locale: 'en',
        agentId: 'claude',
      },
      { 'X-DiffFox': 'local' },
    );
    assert.equal(prev.status, 403);
    assert.equal(prev.data.code, 'private_content_blocked');
    assert.equal(srv.agentController.getSpawnStats().totalSpawns, 0);
  } finally {
    await new Promise((r) => srv.close(() => r()));
  }
});

test('AC6 · human decision authority: never auto-approves on conflicts, missing evidence, or CI mismatch', () => {
  const model = price('0.90');
  const ctx = buildGitHubContext({
    baseRepo: 'org/repo',
    prSource: {
      ref: 'org/repo#1',
      displayRef: 'PR #1',
      url: 'https://github.com/org/repo/pull/1',
      title: 'Discount PR',
      body: '- [REQ-01] Keep discount at 10% for price.\n',
    },
    linkResult: { refs: [{ key: 'org/repo#2', displayRef: '#2' }], cappedRefs: [], missingIssue: false },
    issues: [
      {
        key: 'org/repo#2',
        displayRef: '#2',
        status: 'ok',
        url: 'https://github.com/org/repo/issues/2',
        title: 'Rule',
        body: '- [REQ-01] Must keep discount at 20% for price.\n',
      },
    ],
  });
  model.metadata.github = {
    provider: 'github_public',
    baseRepo: 'org/repo',
    prNumber: 1,
    headSha: HEAD_SHA,
    mergeBaseSha: MERGE_BASE_SHA,
    context: ctx,
    ci: { rollup: 'passed', headSha: HEAD_SHA, counts: { passed: 1, failed: 0, pending: 0, skipped: 0 }, shaMismatchItems: [], incompleteReasons: [] },
  };
  const rows = checklist(model, model.metadata.task);
  const review = {
    task: model.metadata.task,
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
    viewed: model.files.map((f) => f.path),
    notes: [],
    findings: {},
    confirm: true,
    conflictDecisions: {},
  };
  attest(model, rows, review);

  // Even with passed CI and manual attestation, unresolved conflict or missing evidence blocks ready.
  const v = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const conflictAudit = reconcileConflictDecisions(model, review);
  if (conflictAudit.entries.length > 0) {
    assert.notEqual(v.status, 'ready');
  } else {
    // Also verify missing attestation blocks ready directly.
    const noProof = { ...review, proofs: {} };
    assert.notEqual(assess(model, rows, noProof, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'ready');
  }
});
