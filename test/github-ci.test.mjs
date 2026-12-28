import assert from 'node:assert/strict';
import test from 'node:test';

import { attest } from '../fixtures/review.mjs';
import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import {
  MAX_CI_PAGES,
  MAX_RERUN_VERIFY_RUNS,
  fetchCheckRunsPages,
  fetchCommitStatusPages,
  fetchPublicGitHubCi,
  fetchRunJobsPages,
  parseNextCiLink,
  reconcileGitHubCi,
  verifyJobCheckRunUrl,
} from '../src/github-ci.mjs';
import { loadPublicGitHubPr } from '../src/github-pr.mjs';
import { canApprove, checklist, markdown } from '../src/review.mjs';

const BASE_REPO = 'org-a/app';
const BASE_TIP_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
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

function makeCheckRun({
  id,
  name = 'test',
  suiteId = 101,
  runId = 5001,
  appId = 15368,
  appSlug = 'github-actions',
  status = 'completed',
  conclusion = 'success',
  startedAt = '2026-12-28T10:00:00Z',
  completedAt = '2026-12-28T10:02:00Z',
  headSha = HEAD_SHA,
  repo = BASE_REPO,
} = {}) {
  return {
    id,
    name,
    head_sha: headSha,
    status,
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
    app: { id: appId, slug: appSlug, name: appSlug },
    check_suite: suiteId === null ? null : { id: suiteId },
    url: `https://api.github.com/repos/${repo}/check-runs/${id}`,
    details_url: runId ? `https://github.com/${repo}/actions/runs/${runId}/job/${id}` : null,
  };
}

function makeJob({
  id,
  name = 'test',
  runId = 5001,
  runAttempt = 1,
  headSha = HEAD_SHA,
  repo = BASE_REPO,
  checkRunUrl = undefined,
} = {}) {
  return {
    id,
    name,
    run_id: runId,
    run_attempt: runAttempt,
    head_sha: headSha,
    check_run_url: checkRunUrl === undefined ? `https://api.github.com/repos/${repo}/check-runs/${id}` : checkRunUrl,
  };
}

function makeModelWithCi(ci) {
  const model = analyze(
    new Map([['src/a.ts', 'export function calc() { return 1; }\n']]),
    new Map([['src/a.ts', 'export function calc() { return 2; }\n']]),
    {
      repo: BASE_REPO,
      pr: '40',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Test CI',
      task: '[REQ-01] Keep calc [calc]',
      scope: 'github_public',
      github: {
        provider: 'github_public',
        mergeBaseSha: MERGE_BASE_SHA,
        baseTipSha: BASE_TIP_SHA,
        headSha: HEAD_SHA,
        expectedChangedFiles: 1,
        uniqueFileCount: 1,
        duplicateFileCount: 0,
        missingFileCount: 0,
        extraFileCount: 0,
        fileCountMismatch: false,
        analyzedCount: 1,
        skippedCount: 0,
        unverifiedCount: 0,
        reverified: true,
        incompleteScope: false,
        incompleteReasons: [],
        coverage: { analyzed: [{ path: 'src/a.ts' }], skipped: [], unverified: [] },
        ci,
      },
    },
  );
  const rows = checklist(model, model.metadata.task);
  const review = {
    task: model.metadata.task,
    viewed: model.files.map((f) => f.path),
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
    findings: {},
    notes: [],
    conflictDecisions: {},
    proofs: {},
    outside: true,
    confirm: true,
  };
  attest(model, rows, review);
  return { model, rows, review };
}

test('AC-4 (1a): two workflows sharing job name "test" (different suites) stay separate and keep failure', () => {
  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: {
      complete: true,
      anomalies: [],
      rows: [
        makeCheckRun({ id: 10, suiteId: 101, runId: 5001, conclusion: 'failure', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:01:00Z' }),
        makeCheckRun({ id: 20, suiteId: 202, runId: 5002, conclusion: 'success', startedAt: '2026-12-28T10:02:00Z', completedAt: '2026-12-28T10:03:00Z' }),
      ],
    },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(ci.checkRuns.length, 2);
  assert.equal(ci.rollup, 'failed');
  assert.equal(ci.counts.failed, 1);
  assert.equal(ci.counts.passed, 1);
  const { model, rows, review } = makeModelWithCi(ci);
  // Attempting to dismiss a github_ci block finding must NOT unlock ready.
  const f = findings(model, { lang: 'en' }).find((x) => x.rule === 'github_ci');
  review.findings[f.id] = { status: 'pass', note: 'Trying to override CI failure' };
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'changes');
});

test('AC-4 (1b): older success finishing after newer failure detects overlap and preserves failure', () => {
  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: {
      complete: true,
      anomalies: [],
      rows: [
        makeCheckRun({ id: 10, suiteId: 101, runId: 5001, conclusion: 'success', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:08:00Z' }),
        makeCheckRun({ id: 20, suiteId: 101, runId: 5001, conclusion: 'failure', startedAt: '2026-12-28T10:02:00Z', completedAt: '2026-12-28T10:03:00Z' }),
      ],
    },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: {
        complete: true,
        uniqueById: new Map([
          ['10', makeJob({ id: 10, runAttempt: 1 })],
          ['20', makeJob({ id: 20, runAttempt: 2 })],
        ]),
      },
    },
  });
  assert.equal(ci.checkRuns.length, 2);
  assert.ok(ci.checkRuns.every((c) => c.orderUncertain && c.rerunUnverified));
  assert.equal(ci.rollup, 'failed');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'changes');
});

test('AC-4 (1c): newer queued run supersedes older success as pending (2 observed attempts) and blocks ready', () => {
  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: {
      complete: true,
      anomalies: [],
      rows: [
        makeCheckRun({ id: 10, suiteId: 101, runId: 5001, status: 'completed', conclusion: 'success', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:05:00Z' }),
        makeCheckRun({ id: 20, suiteId: 101, runId: 5001, status: 'queued', conclusion: null, startedAt: null, completedAt: null }),
      ],
    },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: {
        complete: true,
        uniqueById: new Map([
          ['10', makeJob({ id: 10, runAttempt: 1 })],
          ['20', makeJob({ id: 20, runAttempt: 2 })],
        ]),
      },
    },
  });
  assert.equal(ci.checkRuns.length, 1);
  assert.equal(ci.checkRuns[0].state, 'pending');
  assert.equal(ci.checkRuns[0].attemptCount, 2);
  assert.equal(ci.checkRuns[0].history.length, 1);
  assert.equal(ci.rollup, 'pending');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'review');
});

test('AC-4 (1d): pagination truncated at MAX_CI_PAGES=10 marks incomplete and blocks ready', async () => {
  let pageHit = 0;
  const fetcher = async (url) => {
    pageHit += 1;
    const startId = (pageHit - 1) * 100 + 1;
    const runs = Array.from({ length: 100 }, (_, i) =>
      makeCheckRun({ id: startId + i, name: `job-${startId + i}`, suiteId: startId + i }),
    );
    const nextPage = pageHit + 1;
    return jsonResponse(
      { total_count: 1200, check_runs: runs },
      { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?filter=all&per_page=100&page=${nextPage}>; rel="next"` } },
    );
  };
  const crRes = await fetchCheckRunsPages(BASE_REPO, HEAD_SHA, { fetcher });
  assert.equal(crRes.pages, MAX_CI_PAGES);
  assert.equal(crRes.hitPageCap, true);
  assert.equal(crRes.uniqueCount, 1000);
  assert.ok(crRes.anomalies.includes('hit_page_cap'));
  assert.ok(crRes.anomalies.includes('unique_count_mismatch'));

  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: crRes,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(ci.rollup, 'incomplete');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'review');
});

test('AC-4 (1e): two independent sequential jobs named "test" in same suite & run (attempt 1) stay separate and keep failure', () => {
  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: {
      complete: true,
      anomalies: [],
      rows: [
        makeCheckRun({ id: 10, suiteId: 101, runId: 5001, conclusion: 'failure', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:02:00Z' }),
        makeCheckRun({ id: 20, suiteId: 101, runId: 5001, conclusion: 'success', startedAt: '2026-12-28T10:03:00Z', completedAt: '2026-12-28T10:05:00Z' }),
      ],
    },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: {
        complete: true,
        uniqueById: new Map([
          ['10', makeJob({ id: 10, runAttempt: 1 })],
          ['20', makeJob({ id: 20, runAttempt: 1 })],
        ]),
      },
    },
  });
  assert.equal(ci.checkRuns.length, 2);
  assert.ok(ci.checkRuns.every((c) => c.rerunUnverified && c.rerunUnverifiedReason === 'multiple_jobs_same_name_in_attempt'));
  assert.equal(ci.rollup, 'failed');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'changes');
});

test('AC-4 (1f): verified rerun (attempt 1 -> 2, 1-1 bijection, complete /jobs, check_run_url match) supersedes failure and unlocks ready', async () => {
  const fetcher = async (url) => {
    if (url.includes('/check-runs')) {
      return jsonResponse({
        total_count: 2,
        check_runs: [
          makeCheckRun({ id: 10, suiteId: 101, runId: 5001, conclusion: 'failure', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:02:00Z' }),
          makeCheckRun({ id: 20, suiteId: 101, runId: 5001, conclusion: 'success', startedAt: '2026-12-28T10:05:00Z', completedAt: '2026-12-28T10:07:00Z' }),
        ],
      });
    }
    if (url.includes('/status?')) {
      return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 0, statuses: [] });
    }
    if (url.includes('/actions/runs/5001/jobs')) {
      return jsonResponse({
        total_count: 2,
        jobs: [
          makeJob({ id: 10, runAttempt: 1 }),
          makeJob({ id: 20, runAttempt: 2 }),
        ],
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const ci = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, { fetcher });
  assert.equal(ci.checkRuns.length, 1);
  assert.equal(ci.checkRuns[0].state, 'passed');
  assert.equal(ci.checkRuns[0].rerunVerified, true);
  assert.equal(ci.checkRuns[0].attemptCount, 2);
  assert.equal(ci.checkRuns[0].history[0].conclusion, 'failure');
  assert.equal(ci.rollup, 'passed');

  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), true);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'ready');
});

test('AC-4 (1f-sub): attempt 1 duplicate job name, /jobs 404, or check_run_url mismatch fails closed', () => {
  const baseRuns = {
    complete: true,
    anomalies: [],
    rows: [
      makeCheckRun({ id: 10, suiteId: 101, runId: 5001, conclusion: 'failure', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:02:00Z' }),
      makeCheckRun({ id: 20, suiteId: 101, runId: 5001, conclusion: 'success', startedAt: '2026-12-28T10:05:00Z', completedAt: '2026-12-28T10:07:00Z' }),
    ],
  };

  // Subcase A: attempt 1 has 2 jobs named "test".
  const ciDup = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: baseRuns,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: {
        complete: true,
        uniqueById: new Map([
          ['10', makeJob({ id: 10, runAttempt: 1 })],
          ['11', makeJob({ id: 11, runAttempt: 1 })],
          ['20', makeJob({ id: 20, runAttempt: 2 })],
        ]),
      },
    },
  });
  assert.equal(ciDup.checkRuns.length, 2);
  assert.equal(ciDup.rollup, 'failed');
  assert.equal(ciDup.unverifiedReruns[0].reason, 'multiple_jobs_same_name_in_attempt');

  // Subcase B: /jobs returned 404.
  const ci404 = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: baseRuns,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: { complete: false, error: { code: 'http_404', httpStatus: 404 } },
    },
  });
  assert.equal(ci404.checkRuns.length, 2);
  assert.equal(ci404.rollup, 'failed');
  assert.equal(ci404.unverifiedReruns[0].reason, 'jobs_fetch_failed');

  // Subcase C: check_run_url points to wrong repo or wrong ID.
  assert.equal(
    verifyJobCheckRunUrl(
      makeJob({ id: 10, checkRunUrl: 'https://api.github.com/repos/other/repo/check-runs/10' }),
      makeCheckRun({ id: 10 }),
      BASE_REPO,
    ).ok,
    false,
  );
  const ciBadUrl = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: baseRuns,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
    runJobsByRunId: {
      5001: {
        complete: true,
        uniqueById: new Map([
          ['10', makeJob({ id: 10, runAttempt: 1, checkRunUrl: `https://api.github.com/repos/${BASE_REPO}/check-runs/999` })],
          ['20', makeJob({ id: 20, runAttempt: 2 })],
        ]),
      },
    },
  });
  assert.equal(ciBadUrl.checkRuns.length, 2);
  assert.equal(ciBadUrl.rollup, 'failed');
  assert.equal(ciBadUrl.unverifiedReruns[0].reason, 'check_run_url_mismatch');
});

test('AC-4 (1g): duplicate ID across check-runs pages (total=101, unique=100) detects anomaly and keeps failure', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) =>
    makeCheckRun({ id: i + 1, name: `job-${i + 1}`, suiteId: i + 1, conclusion: i === 0 ? 'failure' : 'success' }),
  );
  const page2 = [makeCheckRun({ id: 1, name: 'job-1', suiteId: 1, conclusion: 'success' })];

  const fetcher = async (url) => {
    if (url.includes('&page=1')) {
      return jsonResponse(
        { total_count: 101, check_runs: page1 },
        { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?filter=all&per_page=100&page=2>; rel="next"` } },
      );
    }
    return jsonResponse({ total_count: 101, check_runs: page2 });
  };

  const crRes = await fetchCheckRunsPages(BASE_REPO, HEAD_SHA, { fetcher });
  assert.equal(crRes.rawRowCount, 101);
  assert.equal(crRes.uniqueCount, 100);
  assert.deepEqual(crRes.duplicateIds, ['1']);
  assert.ok(crRes.anomalies.includes('duplicate_id'));
  assert.ok(crRes.anomalies.includes('unique_count_mismatch'));
  // Duplicate success on page 2 MUST NOT overwrite failure on page 1!
  assert.equal(crRes.uniqueById.get('1').conclusion, 'failure');

  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: crRes,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(ci.rollup, 'failed');
  assert.ok(ci.incompleteReasons.includes('duplicate_id'));
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
});

test('AC-4 (1h): total_count changing between pages detects total_count_changed and blocks ready', async () => {
  const fetcher = async (url) => {
    if (url.includes('&page=1')) {
      return jsonResponse(
        { total_count: 101, check_runs: Array.from({ length: 100 }, (_, i) => makeCheckRun({ id: i + 1, name: `c-${i}`, suiteId: i + 1 })) },
        { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?filter=all&per_page=100&page=2>; rel="next"` } },
      );
    }
    return jsonResponse({ total_count: 102, check_runs: [makeCheckRun({ id: 101, name: 'c-100', suiteId: 101 })] });
  };

  const crRes = await fetchCheckRunsPages(BASE_REPO, HEAD_SHA, { fetcher });
  assert.ok(crRes.anomalies.includes('total_count_changed'));
  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: crRes,
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(ci.rollup, 'incomplete');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
});

test('AC-4 (1i): duplicate context on /status preserves failure, flags duplicate_status_context, and exposes latest_per_context_only', async () => {
  const fetcher = async (url) => {
    if (url.includes('&page=1')) {
      return jsonResponse(
        {
          sha: HEAD_SHA,
          repository: { full_name: BASE_REPO },
          total_count: 2,
          statuses: [{ context: 'ci/build', state: 'failure', description: 'Build failed' }],
        },
        { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/status?per_page=100&page=2>; rel="next"` } },
      );
    }
    return jsonResponse({
      sha: HEAD_SHA,
      repository: { full_name: BASE_REPO },
      total_count: 2,
      statuses: [{ context: 'ci/build', state: 'success', description: 'Dup success' }],
    });
  };
  const stRes = await fetchCommitStatusPages(BASE_REPO, HEAD_SHA, { fetcher });
  assert.equal(stRes.historyMode, 'latest_per_context_only');
  assert.deepEqual(stRes.duplicateContexts, ['ci/build']);
  assert.ok(stRes.anomalies.includes('duplicate_status_context'));
  assert.equal(stRes.statuses[0].state, 'failed');

  const ci = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: { complete: true, anomalies: [], rows: [] },
    statusesResult: stRes,
  });
  assert.equal(ci.rollup, 'failed');
  assert.equal(ci.statusHistoryMode, 'latest_per_context_only');
  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  const mdEn = markdown(model, rows, review, 'approve', '', findings(model, { lang: 'en' }), { lang: 'en' });
  assert.match(mdEn, /latest per context only/);
});

test('AC-4 (1j): invalid Link rel="next" (wrong repo/SHA/endpoint/cycle) is NEVER fetched and blocks ready', async () => {
  const badLinks = [
    `<https://api.github.com/repos/evil/repo/commits/${HEAD_SHA}/check-runs?page=2>; rel="next"`,
    `<https://api.github.com/repos/${BASE_REPO}/commits/${WRONG_SHA}/check-runs?page=2>; rel="next"`,
    `<https://api.github.com/repos/${BASE_REPO}/pulls/40/files?page=2>; rel="next"`,
    `<https://evil.example.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?page=2>; rel="next"`,
    `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?filter=all&per_page=100&page=1>; rel="next"`,
  ];
  for (const link of badLinks) {
    const calledUrls = [];
    const fetcher = async (url) => {
      calledUrls.push(String(url));
      return jsonResponse({ total_count: 101, check_runs: [makeCheckRun({ id: 1 })] }, { headers: { link } });
    };
    const crRes = await fetchCheckRunsPages(BASE_REPO, HEAD_SHA, { fetcher });
    assert.equal(calledUrls.length, 1, `Must NOT fetch invalid next link: ${link}`);
    assert.ok(crRes.anomalies.includes('invalid_next_link'), `Expected invalid_next_link for ${link}`);
  }

  assert.equal(
    parseNextCiLink(`<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/status?page=2>; rel="next"`, {
      baseRepo: BASE_REPO,
      endpointKind: 'status',
      headSha: HEAD_SHA,
    }, new Set()).invalid,
    false,
  );
});

test('AC-4: skipped, missing, sha_mismatch, rerun budget exhaustion, and quota reservation for T5 all fail closed', async () => {
  // Missing CI (0 checks, 0 statuses).
  const missingCi = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: { complete: true, anomalies: [], rows: [] },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(missingCi.rollup, 'missing');
  assert.equal(missingCi.blocksReady, true);

  // Skipped CI is NOT treated as passed.
  const skippedCi = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: { complete: true, anomalies: [], rows: [makeCheckRun({ id: 1, conclusion: 'skipped' })] },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(skippedCi.rollup, 'passed_with_skipped');
  assert.equal(skippedCi.blocksReady, true);

  // SHA mismatch isolates item and blocks ready.
  const mismatchCi = reconcileGitHubCi({
    baseRepo: BASE_REPO,
    headSha: HEAD_SHA,
    checkRunsResult: { complete: true, anomalies: [], rows: [makeCheckRun({ id: 1, headSha: WRONG_SHA })] },
    statusesResult: { complete: true, anomalies: [], statuses: [], shaMismatchItems: [] },
  });
  assert.equal(mismatchCi.rollup, 'sha_mismatch');
  assert.equal(mismatchCi.shaMismatchItems.length, 1);

  // Rerun verification cap (MAX_RERUN_VERIFY_RUNS = 3) skips 4th run and records budgetExhausted.
  const fourRuns = [5001, 5002, 5003, 5004].flatMap((runId, idx) => [
    makeCheckRun({ id: idx * 10 + 1, name: `dup-${runId}`, suiteId: runId, runId, conclusion: 'failure', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:01:00Z' }),
    makeCheckRun({ id: idx * 10 + 2, name: `dup-${runId}`, suiteId: runId, runId, conclusion: 'success', startedAt: '2026-12-28T10:02:00Z', completedAt: '2026-12-28T10:03:00Z' }),
  ]);
  const jobCalls = [];
  const ciCap = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('/check-runs')) return jsonResponse({ total_count: fourRuns.length, check_runs: fourRuns });
      if (url.includes('/status?')) return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 0, statuses: [] });
      jobCalls.push(url);
      return jsonResponse({ total_count: 0, jobs: [] });
    },
  });
  assert.equal(jobCalls.length, MAX_RERUN_VERIFY_RUNS);
  assert.equal(ciCap.rerunVerification.budgetExhausted, true);
  assert.equal(ciCap.rerunVerification.budgetReason, 'rerun_verify_run_cap');

  // Low remaining quota reserves final request for T5 re-verification.
  const reservedCalls = [];
  const ciQuota = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, {
    rateLimit: { remaining: 2, resetAt: '1800000000' },
    fetcher: async (url) => {
      reservedCalls.push(url);
      if (url.includes('/check-runs')) {
        return jsonResponse({ total_count: 2, check_runs: fourRuns.slice(0, 2) }, { headers: { 'x-ratelimit-remaining': '2' } });
      }
      if (url.includes('/status?')) {
        return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 0, statuses: [] }, { headers: { 'x-ratelimit-remaining': '2' } });
      }
      throw new Error('Should reserve quota for T5 instead of fetching /jobs!');
    },
  });
  assert.equal(ciQuota.rerunVerification.budgetExhausted, true);
  assert.equal(ciQuota.rerunVerification.budgetReason, 'rate_limit_reserved_for_reverify');
  assert.equal(reservedCalls.some((u) => u.includes('/jobs')), false);

  // Full end-to-end loadPublicGitHubPr still completes T5 re-verify when quota was preserved.
  const t5Hits = [];
  const fullRes = await loadPublicGitHubPr('https://github.com/org-a/app/pull/40', {
    fetcher: async (url) => {
      if (url.endsWith('/pulls/40')) {
        t5Hits.push('pr');
        return jsonResponse({
          title: 'PR 40',
          body: 'Closes #1\n- Keep a',
          changed_files: 1,
          base: { sha: BASE_TIP_SHA, ref: 'main', repo: { full_name: BASE_REPO, owner: { login: 'org-a' } } },
          head: { sha: HEAD_SHA, ref: 'feat', repo: { full_name: BASE_REPO, owner: { login: 'org-a' } } },
        });
      }
      if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
      if (url.includes('/files')) return jsonResponse([{ filename: 'src/a.ts', status: 'modified', patch: '@@' }]);
      if (url.endsWith('/issues/1')) return jsonResponse({ title: 'Issue 1', body: '- Must keep a' });
      if (url.includes('/check-runs')) return jsonResponse({ total_count: 1, check_runs: [makeCheckRun({ id: 1 })] });
      if (url.includes('/status?')) return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 0, statuses: [] });
      return new Response('export const a = 1;\n', { status: 200 });
    },
  });
  assert.equal(t5Hits.length, 2, 'T0 and T5 must both execute');
  assert.equal(fullRes.model.metadata.github.reverified, true);
  assert.equal(fullRes.model.metadata.github.ci.rollup, 'passed');
});

test('Review Fix 1: missing total_count on page 1 or subsequent page blocks ready across all 3 endpoints, distinct from valid total_count=0', async () => {
  // 1. /status empty list with missing total_count + green check-runs -> MUST be incomplete, NOT passed!
  const missingStatusTotal = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('/check-runs')) return jsonResponse({ total_count: 1, check_runs: [makeCheckRun({ id: 1 })] });
      if (url.includes('/status?')) return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, statuses: [] });
      throw new Error('Unexpected: ' + url);
    },
  });
  assert.ok(missingStatusTotal.incompleteReasons.includes('missing_total_count'));
  assert.equal(missingStatusTotal.rollup, 'incomplete');
  assert.equal(missingStatusTotal.blocksReady, true);
  const m1 = makeModelWithCi(missingStatusTotal);
  assert.equal(canApprove(m1.model, m1.rows, m1.review), false);

  // 2. Contrast with explicit valid total_count: 0 -> passed, canApprove() === true.
  const validZeroStatus = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('/check-runs')) return jsonResponse({ total_count: 1, check_runs: [makeCheckRun({ id: 1 })] });
      if (url.includes('/status?')) return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 0, statuses: [] });
      throw new Error('Unexpected: ' + url);
    },
  });
  assert.equal(validZeroStatus.incompleteReasons.length, 0);
  assert.equal(validZeroStatus.rollup, 'passed');
  const m2 = makeModelWithCi(validZeroStatus);
  assert.equal(canApprove(m2.model, m2.rows, m2.review), true);

  // 3. Missing total_count on page 2 for check-runs, /jobs, and /status.
  const crPage2Missing = await fetchCheckRunsPages(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('&page=1')) {
        return jsonResponse(
          { total_count: 2, check_runs: [makeCheckRun({ id: 1, name: 'a', suiteId: 1 })] },
          { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/check-runs?filter=all&per_page=100&page=2>; rel="next"` } },
        );
      }
      return jsonResponse({ check_runs: [makeCheckRun({ id: 2, name: 'b', suiteId: 2 })] });
    },
  });
  assert.ok(crPage2Missing.anomalies.includes('missing_total_count'));
  assert.equal(crPage2Missing.complete, false);

  const jobsPage2Missing = await fetchRunJobsPages(BASE_REPO, HEAD_SHA, 5001, {
    fetcher: async (url) => {
      if (url.includes('&page=1')) {
        return jsonResponse(
          { total_count: 2, jobs: [makeJob({ id: 10, runAttempt: 1 })] },
          { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/actions/runs/5001/jobs?filter=all&per_page=100&page=2>; rel="next"` } },
        );
      }
      return jsonResponse({ jobs: [makeJob({ id: 20, runAttempt: 2 })] });
    },
  });
  assert.ok(jobsPage2Missing.anomalies.includes('missing_total_count'));
  assert.equal(jobsPage2Missing.complete, false);

  const stPage2Missing = await fetchCommitStatusPages(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('&page=1')) {
        return jsonResponse(
          { sha: HEAD_SHA, repository: { full_name: BASE_REPO }, total_count: 2, statuses: [{ context: 'ci/a', state: 'success' }] },
          { headers: { link: `<https://api.github.com/repos/${BASE_REPO}/commits/${HEAD_SHA}/status?per_page=100&page=2>; rel="next"` } },
        );
      }
      return jsonResponse({ sha: HEAD_SHA, repository: { full_name: BASE_REPO }, statuses: [{ context: 'ci/b', state: 'success' }] });
    },
  });
  assert.ok(stPage2Missing.anomalies.includes('missing_total_count'));
  assert.equal(stPage2Missing.complete, false);
});

test('Review Fix 1: failing check-run missing id and failing status missing context are preserved as unidentified failures', async () => {
  const ci = await fetchPublicGitHubCi(BASE_REPO, HEAD_SHA, {
    fetcher: async (url) => {
      if (url.includes('/check-runs')) {
        return jsonResponse({
          total_count: 1,
          check_runs: [
            {
              name: 'mystery-check',
              head_sha: HEAD_SHA,
              status: 'completed',
              conclusion: 'failure',
              app: { id: 15368, slug: 'github-actions' },
              check_suite: { id: 77 },
            },
          ],
        });
      }
      if (url.includes('/status?')) {
        return jsonResponse({
          sha: HEAD_SHA,
          repository: { full_name: BASE_REPO },
          total_count: 1,
          statuses: [{ state: 'failure', description: 'Unnamed status failure' }],
        });
      }
      throw new Error('Unexpected: ' + url);
    },
  });

  assert.equal(ci.rollup, 'failed');
  assert.equal(ci.counts.failed, 2);
  assert.ok(ci.incompleteReasons.includes('missing_id'));
  assert.ok(ci.incompleteReasons.includes('missing_status_context'));
  assert.equal(ci.checkRuns.some((c) => c.unidentified && c.state === 'failed' && c.name === 'mystery-check'), true);
  assert.equal(ci.statuses.some((s) => s.unidentified && s.state === 'failed'), true);

  const { model, rows, review } = makeModelWithCi(ci);
  assert.equal(canApprove(model, rows, review), false);
  assert.equal(assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' }).status, 'changes');
  const md = markdown(model, rows, review, 'approve', '', findings(model, { lang: 'en' }), { lang: 'en' });
  assert.match(md, /CI FAILED/);
  assert.match(md, /missing_id/);
  assert.match(md, /missing_status_context/);
});
