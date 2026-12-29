// Offline end-to-end demo for DiffFox v0.6 acceptance (DF-608).
// Covers DF-601..DF-607 integration, real read-only local Git on this repo,
// fixture-only private GitHub & coding agent, 0 external network, 0 real keys/tokens.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assess, findings } from '../src/advice.mjs';
import { AGENT_DRAFT_PREFIX_EN, AGENT_FIXTURE_ID } from '../src/agent-core.mjs';
import { createAgentController } from '../src/agent.mjs';
import { analyze } from '../src/analyze.mjs';
import {
  checkLocalGitSnapshot,
  createLocalRepoRegistry,
  inspectLocalRepo,
  loadLocalGitReview,
} from '../src/git-local.mjs';
import { loadPublicGitHubPr } from '../src/github-pr.mjs';
import { reconcileConflictDecisions } from '../src/github-context.mjs';
import {
  FIXTURE_CANARIES,
  createDefaultPrivateFixtureState,
} from '../fixtures/github-private.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
  serializePrivateProgress,
} from '../src/github-private-state.mjs';
import { createPrivateGitHubRegistry } from '../src/github-private.mjs';
import { DEFAULT_LOCALE } from '../src/i18n.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { server } from '../src/server.mjs';
import { portable } from '../src/session.mjs';
import { createAgentUiController } from '../web/agent-client.js';
import { createStartFlowController } from '../web/start-state.js';
import { attest, meta as fixtureMeta, price } from '../fixtures/review.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASE_TIP_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const WRONG_CI_SHA = 'f'.repeat(40);

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return structuredClone(body);
    },
    async text() {
      return JSON.stringify(body);
    },
    clone() {
      return jsonResponse(body, status);
    },
  };
}

function rawResponse(content, status = 200) {
  const bytes = new TextEncoder().encode(String(content));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    clone() {
      return rawResponse(content, status);
    },
  };
}

function makeMockPublicPrFetcher(calls) {
  const baseRepo = 'acme/storefront';
  const prNumber = 482;
  const oldCode = 'export function applyDiscount(price: number): number {\n  return price;\n}\n';
  const newCode = 'export function applyDiscount(price: number): number {\n  return price * 0.8;\n}\n';

  return async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method });
    // Enforce strict read-only unauthenticated GET access.
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.headers?.Authorization, undefined);

    if (u.endsWith(`/repos/${baseRepo}/pulls/${prNumber}`)) {
      return jsonResponse({
        title: 'Adjust discount policy',
        body: 'Closes #410\n- [REQ-01] Keep discount at 10% for applyDiscount.\n',
        changed_files: 1,
        base: { sha: BASE_TIP_SHA, ref: 'main', repo: { full_name: baseRepo, owner: { login: 'acme' } } },
        head: { sha: HEAD_SHA, ref: 'feat/discount', repo: { full_name: baseRepo, owner: { login: 'acme' } } },
      });
    }
    if (u.includes(`/repos/${baseRepo}/compare/`)) {
      return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 0 });
    }
    if (u.includes(`/repos/${baseRepo}/pulls/${prNumber}/files`)) {
      return jsonResponse([
        { filename: 'src/pricing.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' },
      ]);
    }
    if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${MERGE_BASE_SHA}/`)) {
      return rawResponse(oldCode);
    }
    if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${HEAD_SHA}/`)) {
      return rawResponse(newCode);
    }
    if (u.endsWith(`/repos/${baseRepo}/issues/410`)) {
      return jsonResponse({
        number: 410,
        title: 'Discount constraint',
        state: 'open',
        html_url: `https://github.com/${baseRepo}/issues/410`,
        body: '- [REQ-01] Must keep discount at 20% for applyDiscount.\n',
      });
    }
    if (u.includes('/check-runs')) {
      return jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 7001,
            name: 'unit-tests',
            head_sha: WRONG_CI_SHA,
            status: 'completed',
            conclusion: 'success',
            app: { id: 15368, slug: 'github-actions' },
            check_suite: { id: 900 },
          },
        ],
      });
    }
    if (u.includes('/status?')) {
      return jsonResponse({ sha: HEAD_SHA, repository: { full_name: baseRepo }, total_count: 0, statuses: [] });
    }
    throw new Error(`Unexpected mock URL: ${u}`);
  };
}

function makeTempGitRepo(baseFiles, headFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'df608-e2e-git-'));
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
  git('checkout', '-qb', 'feat/e2e');
  for (const [rel, content] of Object.entries(headFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git('add', '.');
  git('commit', '-qm', 'head');
  return { dir, git };
}

async function main() {
  console.log('=== DiffFox v0.6 (DF-608) · End-to-End Offline Demo ===');

  // Stage 1: Start flow, EN default + VI toggle, Public PR mock with Issue/Conflict/CI SHA mismatch.
  assert.equal(DEFAULT_LOCALE, 'en');
  for (const rel of ['dist/index.html', 'release/DiffFox.html']) {
    const abs = join(ROOT, rel);
    if (existsSync(abs)) {
      const html = readFileSync(abs, 'utf8');
      assert.ok(html.includes('<html lang="en">'), `${rel} must default to lang="en"`);
    }
  }
  const sampleModel = JSON.parse(readFileSync(join(ROOT, 'web/sample.json'), 'utf8'));
  const startCtrl = createStartFlowController({ initialModel: sampleModel, lang: 'en' });
  assert.equal(startCtrl.getState().view, 'start');
  assert.equal(startCtrl.getState().lang, 'en');
  startCtrl.setSourceDraft('github_pr', { url: 'https://github.com/acme/storefront/pull/482' });
  const tokErr = startCtrl.beginLoad('github_pr', 'PR #482');
  startCtrl.failLoad(tokErr, 'Simulated network error', 'gh_network_error');
  startCtrl.setLocale('vi');
  assert.equal(startCtrl.getState().drafts.github_pr.url, 'https://github.com/acme/storefront/pull/482');
  assert.ok(startCtrl.getState().error?.message?.length > 0);
  startCtrl.setLocale('en');
  assert.equal(startCtrl.openSampleImmediately().committed, true);
  assert.equal(startCtrl.getState().view, 'review');

  const prCalls = [];
  const loadedPr = await loadPublicGitHubPr('https://github.com/acme/storefront/pull/482', {
    fetcher: makeMockPublicPrFetcher(prCalls),
  });
  const prModel = loadedPr.model;
  assert.ok(prCalls.length > 0 && prCalls.every((c) => c.method === 'GET'));
  assert.equal(prModel.metadata.github.mergeBaseSha, MERGE_BASE_SHA);
  assert.equal(prModel.metadata.github.headSha, HEAD_SHA);
  assert.ok(prModel.metadata.github.ci.shaMismatchItems.length >= 1);
  const prRows = checklist(prModel, prModel.metadata.task);
  const prReview = { task: prModel.metadata.task, viewed: prModel.files.map((f) => f.path), results: {}, notes: [], confirm: true };
  const prVerdict = assess(prModel, prRows, prReview, findings(prModel, { lang: 'en' }), { lang: 'en' });
  assert.notEqual(prVerdict.status, 'ready');
  const conflictAudit = reconcileConflictDecisions(prModel, prReview);
  console.log(
    `[1/5] Start + EN/VI + Public PR mock: ${prCalls.length} GET calls (0 writes) · CI shaMismatch=${prModel.metadata.github.ci.shaMismatchItems.length} · conflicts=${conflictAudit.entries.length} · verdict=${prVerdict.status}`,
  );

  // Stage 2: Read-only Local Git on diff-fox repo (when standalone clone) or gitfile guard (when linked worktree),
  // plus synthetic standalone repo HEAD drift detection.
  const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  const selfReg = createLocalRepoRegistry([ROOT]);
  const selfIsLinkedWorktree = statSync(join(ROOT, '.git')).isFile();
  let realRepoSummary = '';
  if (selfIsLinkedWorktree) {
    // DF-605 intentionally rejects linked worktrees (.git gitfile) for read-boundary safety.
    const pubSelf = selfReg.listPublic()[0];
    assert.equal(pubSelf.valid, false);
    assert.equal(pubSelf.errorCode, 'gitfile_unsupported');
    realRepoSummary = 'linked worktree rejected safely (gitfile_unsupported)';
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
      const realLocal = await loadLocalGitReview(selfEntry, {
        scopeMode: 'commits',
        baseRef: realBaseSha,
        headRef: realHeadSha,
        dir: 'web',
      });
      assert.ok(realLocal.files.length >= 1);
      realRepoSummary = `${realLocal.files.length} file(s), 0 writes`;
    } else {
      // Shallow checkout (e.g. CI fetch-depth: 1): read-only inspect verified; full load runs on standalone temp repo below.
      realRepoSummary = 'shallow checkout inspected read-only (0 writes)';
    }
  }
  const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(statusAfter, statusBefore, 'Local Git read-only bridge must not modify working tree');

  const tmpRepo = makeTempGitRepo(
    { 'src/calc.ts': 'export function calc(x: number) { return x; }\n' },
    { 'src/calc.ts': 'export function calc(x: number) { return x * 0.9; }\n' },
  );
  try {
    const tmpReg = createLocalRepoRegistry([tmpRepo.dir]);
    const tmpEntry = tmpReg.get(tmpReg.listPublic()[0].repoId);
    const tmpInspected = await inspectLocalRepo(tmpEntry);
    assert.equal(tmpInspected.valid, true);
    assert.equal(tmpInspected.unbornHead, false);
    assert.match(tmpInspected.headSha, /^[0-9a-f]{40,}$/i);
    assert.ok(tmpInspected.refs.length >= 2);
    const loadedTmp = await loadLocalGitReview(tmpEntry, {
      scopeMode: 'commits',
      baseRef: 'main',
      headRef: 'HEAD',
    });
    writeFileSync(join(tmpRepo.dir, 'src/calc.ts'), 'export function calc(x: number) { return x * 0.8; }\n');
    tmpRepo.git('add', '.');
    tmpRepo.git('commit', '-qm', 'drift commit');
    const freshness = await checkLocalGitSnapshot(tmpEntry, {
      scopeMode: 'commits',
      baseRef: 'main',
      headRef: 'HEAD',
      expectedFingerprint: loadedTmp.metadata.localGit.snapshotFingerprint,
      expectedParts: loadedTmp.metadata.localGit.snapshotParts,
    });
    assert.equal(freshness.changed, true);
    assert.equal(freshness.code, 'source_changed');
    assert.ok(freshness.changedParts.length >= 1);
    console.log(
      `[2/5] Local Git read-only: ${realRepoSummary} · synthetic standalone HEAD drift=${freshness.code}(${freshness.changedParts.join(',')})`,
    );
  } finally {
    rmSync(tmpRepo.dir, { recursive: true, force: true });
  }

  // Stage 3: Private GitHub fixture (minimal privilege, partial revoke, lease expiry, 0 canary leaks).
  const privState = createDefaultPrivateFixtureState();
  const privReg = createPrivateGitHubRegistry({ fixtureState: privState, authLeaseTtlMs: 300_000 });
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
  const m101 = priv101.model;
  const rows101 = checklist(m101, m101.metadata.task);
  const progressJson = JSON.stringify(
    serializePrivateProgress(m101, rows101, {
      viewed: ['src/pricing.ts'],
      notes: [{ location: 'src/pricing.ts:1', text: 'RAM_ONLY_NOTE' }],
    }),
  );
  assert.equal(progressJson.includes('src/pricing.ts'), false);
  assert.equal(progressJson.includes('RAM_ONLY_NOTE'), false);

  privState.actionsJobsStatusOverride['9001'] = 403;
  const checkRevoke = await privReg.checkPr({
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
  applyPrivatePartialRevocation(m101, rev101, checkRevoke.partialRevocations);
  const mdRevoked = markdown(m101, checklist(m101, m101.metadata.task), rev101, 'approve', '', findings(m101, { lang: 'en' }), { lang: 'en' });
  assert.equal(mdRevoked.includes(FIXTURE_CANARIES.actionsPayload9001), false);
  const vRevoked = assess(m101, checklist(m101, m101.metadata.task), rev101, findings(m101, { lang: 'en' }), { lang: 'en' });
  assert.notEqual(vRevoked.status, 'ready');

  applyPrivateFullScrub(m101, rev101, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  const exportedRedacted = portable(m101, rev101, { items: [], cases: [] }, true);
  assert.equal(exportedRedacted.leaseExpiredRedacted, true);
  console.log(
    `[3/5] Private GitHub fixture: hashes-only storage=true · actions canary leaked=false · verdict after revoke=${vRevoked.status} · leaseExpiredRedacted=${exportedRedacted.leaseExpiredRedacted}`,
  );

  // Stage 4: Coding Agent hard-lock, fake agent canary exclusion, Layer 1 lock, cross-module privateTainted.
  const lockedAgent = createAgentController({ mode: 'live_locked' });
  const lockedSess = lockedAgent.createSession();
  const lockedPre = lockedAgent.preview({
    agentSessionId: lockedSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  let lockedCode = null;
  try {
    await lockedAgent.run({
      agentSessionId: lockedSess.agentSessionId,
      confirmToken: lockedPre.confirmToken,
      runId: 'e2e-locked-1',
      expectedContextFingerprint: lockedPre.contextFingerprint,
      expectedContextEpoch: lockedPre.contextEpoch,
    });
  } catch (err) {
    lockedCode = err.code;
  }
  assert.equal(lockedCode, 'real_agent_disabled');
  assert.equal(lockedAgent.getSpawnStats().totalSpawns, 0);

  const fakeAgent = createAgentController({ mode: 'fake', fakeAgentScenario: 'normal' });
  const fakeSess = fakeAgent.createSession();
  const fakePre = fakeAgent.preview({
    agentSessionId: fakeSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  assert.equal(fakePre.stdinPayload.includes('coupon.ts'), false);
  assert.equal(fakePre.stdinPayload.includes('SAVE10'), false);
  const fakeRes = await fakeAgent.run({
    agentSessionId: fakeSess.agentSessionId,
    confirmToken: fakePre.confirmToken,
    runId: 'e2e-fake-1',
    expectedContextFingerprint: fakePre.contextFingerprint,
    expectedContextEpoch: fakePre.contextEpoch,
  });
  assert.equal(fakeRes.ok, true);
  const agentExport = portable(
    { metadata: { title: 'Sample', repo: 'northstar/storefront' }, files: [], nodes: [], edges: [], impacts: [], stats: { diagnostics: [] } },
    { task: '', results: {}, findings: {}, notes: [], viewed: [], agentResult: fakeRes },
    { items: [], cases: [] },
    false,
  );
  assert.equal(JSON.stringify(agentExport).includes(AGENT_DRAFT_PREFIX_EN), false);
  assert.equal(JSON.stringify(agentExport).includes('SAVE10'), false);

  let runCalls = 0;
  const uiAgent = createAgentUiController({
    initialLocale: 'en',
    initialSource: 'fixture',
    fetcher: async (url) => {
      if (url.endsWith('/api/agent/run')) runCalls += 1;
      if (url.endsWith('/api/agent/session')) return jsonResponse({ agentSessionId: 'e2e-ui-1', contextEpoch: 1 });
      if (url.endsWith('/api/agent/status')) {
        return jsonResponse({
          ok: true,
          mode: 'fake',
          canRun: true,
          fixture: { fixtureId: AGENT_FIXTURE_ID, paths: ['pricing.ts'], contexts: [] },
        });
      }
      if (url.endsWith('/api/agent/context')) return jsonResponse({ code: 'simulated_error' }, 500);
      return jsonResponse(fakePre);
    },
  });
  await uiAgent.checkAgent(false);
  await uiAgent.preview();
  uiAgent.setConfirmed(true);
  await uiAgent.onContextChanged({ presetQuestionId: 'q-tax-order' });
  await uiAgent.run();
  assert.equal(runCalls, 0);

  // Cross-module DF-606 -> DF-607 isolation over ephemeral loopback server.
  const crossSrv = server({
    githubPrivate: { fixtureState: createDefaultPrivateFixtureState() },
    agent: { mode: 'fake', fakeAgentScenario: 'normal' },
  });
  await new Promise((r) => crossSrv.listen(0, '127.0.0.1', r));
  let crossStatus = 'skipped_loopback_blocked';
  try {
    const port = crossSrv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const pairCode = crossSrv.githubPrivateRegistry.pairCodesByProfile['acct-reviewer-a'];
    const postJson = async (path, body, extraHeaders = {}) => {
      const res = await fetch(baseUrl + path, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };
    const pRes = await postJson('/api/github-private/pair', { profileId: 'acct-reviewer-a' }, { 'X-DiffFox-Private-Pair': pairCode });
    assert.equal(pRes.status, 200);
    const lRes = await postJson(
      '/api/github-private/load',
      {
        bridgeSessionId: pRes.data.bridgeSessionId,
        expectedEpoch: pRes.data.sessionEpoch,
        profileId: 'acct-reviewer-a',
        repo: 'acme/billing-private',
        prNumber: 101,
      },
      { 'X-DiffFox-Private-Pair': pairCode },
    );
    assert.equal(lRes.status, 200);
    const hashCount = crossSrv.agentController.getBlockedPrivateHashCount();
    assert.ok(hashCount > 0);
    await postJson(
      '/api/github-private/revoke-account',
      { bridgeSessionId: pRes.data.bridgeSessionId, expectedEpoch: pRes.data.sessionEpoch, profileId: 'acct-reviewer-a' },
      { 'X-DiffFox-Private-Pair': pairCode },
    );
    const aSess = (await postJson('/api/agent/session', {}, { 'X-DiffFox': 'local' })).data.agentSessionId;
    await postJson(
      '/api/agent/context',
      { agentSessionId: aSess, sourceKind: 'github_private', contextFingerprint: 'ctx:e2e-priv', privateTainted: true },
      { 'X-DiffFox': 'local' },
    );
    const blockedPrev = await postJson(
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
    assert.equal(blockedPrev.status, 403);
    assert.equal(blockedPrev.data.code, 'private_content_blocked');
    assert.equal(crossSrv.agentController.getSpawnStats().totalSpawns, 0);
    crossStatus = `hashes=${hashCount}, blocked=${blockedPrev.data.code}, spawns=0`;
  } finally {
    await new Promise((r) => crossSrv.close(() => r()));
  }
  console.log(
    `[4/5] Coding agent: realLock=${lockedCode}(0 spawns) · fakeCitations=${fakeRes.verified.stats.citationsVerified}/${fakeRes.verified.stats.citationsTotal} · layer1RunCalls=${runCalls} · crossPrivateBlock=(${crossStatus})`,
  );

  // Stage 5: Manual review recovery without AI (human decision authority).
  const manualModel = price('0.90');
  const manualRows = checklist(manualModel, fixtureMeta.task);
  const manualReview = {
    task: fixtureMeta.task,
    results: Object.fromEntries(manualRows.map((r) => [r.key, { status: 'pass' }])),
    viewed: manualModel.files.map((f) => f.path),
    notes: [],
    findings: {},
    confirm: true,
    ai: null,
  };
  attest(manualModel, manualRows, manualReview);
  const manualVerdict = assess(manualModel, manualRows, manualReview, findings(manualModel, { lang: 'en' }), { lang: 'en' });
  assert.equal(manualVerdict.status, 'ready');
  console.log(`[5/5] Manual review recovery (AI=null, verified manual proof): verdict=${manualVerdict.status}`);

  console.log('\nDF-608 v0.6 E2E offline demo passed (0 external network, 0 real AI/token, 0 real agent spawns).');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
