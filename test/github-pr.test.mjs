import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { attest } from '../fixtures/review.mjs';
import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import {
  GitHubPrError,
  describeGitHubPrFetchPlan,
  formatGitHubPrError,
  formatGitHubScopeLine,
  isGitHubScopeIncomplete,
  loadPublicGitHubPr,
  parseGitHubPrUrl,
} from '../src/github-pr.mjs';
import { canApprove, checklist, markdown } from '../src/review.mjs';
import { localReview, portable, sessionKeys } from '../src/session.mjs';
import {
  createStartFlowController,
  formatSessionIdentity,
} from '../web/start-state.js';

const BASE_TIP_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const HEAD_SHA_2 = 'b'.repeat(40);
const BASE_TIP_SHA_2 = '3'.repeat(40);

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

function rawResponse(content, { status = 200, headers = {} } = {}) {
  const bytes = content instanceof Uint8Array ? content : new TextEncoder().encode(String(content));
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    clone() {
      return rawResponse(bytes, { status, headers });
    },
  };
}

function makePrPayload({
  owner = 'org-a',
  repo = 'app',
  headOwner = owner,
  headRepo = `${owner}/${repo}`,
  baseSha = BASE_TIP_SHA,
  headSha = HEAD_SHA,
  changedFiles = 1,
  title = 'Fix discount rounding',
  baseRef = 'main',
  headRef = 'fix/rounding',
  forkDeleted = false,
} = {}) {
  return {
    title,
    changed_files: changedFiles,
    base: {
      sha: baseSha,
      ref: baseRef,
      repo: { full_name: `${owner}/${repo}`, owner: { login: owner } },
    },
    head: {
      sha: headSha,
      ref: headRef,
      label: headOwner !== owner ? `${headOwner}:${headRef}` : `${owner}:${headRef}`,
      user: { login: headOwner },
      repo: forkDeleted ? null : { full_name: headRepo, owner: { login: headOwner } },
    },
  };
}

function makeMockFetcher(routes, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    // Enforce strict privacy: no Authorization header, credentials omitted, GET only.
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.headers?.Authorization, undefined);
    assert.equal(init?.headers?.authorization, undefined);
    const handler = routes(String(url), init, calls);
    if (handler instanceof Error) throw handler;
    return handler;
  };
}

test('AC-1 & AC-3: parseGitHubPrUrl validates strictly offline with zero network calls', () => {
  const valid = [
    'https://github.com/org-a/app/pull/42',
    'https://github.com/org-a/app/pull/42/',
    'https://github.com/org-a/app/pull/42/files',
    'https://github.com/org-a/app/pull/42/commits?w=1#diff-abc',
    'https://github.com/org.name/repo_1-2/pull/9/changes',
  ];
  for (const url of valid) {
    const parsed = parseGitHubPrUrl(url);
    assert.equal(typeof parsed.fullRepo, 'string');
    assert.equal(parsed.canonicalUrl, `https://github.com/${parsed.fullRepo}/pull/${parsed.prNumber}`);
    const plan = describeGitHubPrFetchPlan(parsed, 'en');
    assert.match(plan.summaryLine, new RegExp(parsed.fullRepo));
    assert.equal(plan.endpoints.length, 9);
    assert.ok(plan.endpoints.some((e) => e.includes('/issues/{k}')));
    assert.ok(plan.endpoints.some((e) => e.includes('/check-runs?filter=all')));
    assert.ok(plan.endpoints.some((e) => e.includes('/status?per_page=100')));
    assert.ok(plan.endpoints.some((e) => e.includes('/actions/runs/{runId}/jobs?filter=all')));
    assert.ok(plan.endpoints.at(-1).includes('T5 re-verify'));
  }

  const invalid = [
    '',
    '   ',
    null,
    'http://github.com/org/app/pull/1',
    'https://gitlab.com/org/app/pull/1',
    'https://user:pass@github.com/org/app/pull/1',
    'https://github.com:8443/org/app/pull/1',
    'https://github.com/org/app/issues/1',
    'https://github.com/org/app/commit/' + HEAD_SHA,
    'https://github.com/../app/pull/1',
    'https://github.com/org/./pull/1',
    'https://github.com/org/app/pull/0',
    'https://github.com/org/app/pull/1\nfoo',
  ];
  for (const bad of invalid) {
    assert.throws(
      () => parseGitHubPrUrl(bad),
      (err) => err instanceof GitHubPrError && err.code === 'invalid_url',
      `Expected invalid_url for ${JSON.stringify(bad)}`,
    );
  }
});

test('AC-1: resolves merge-base for fork PR, deleted-fork fallback, and advanced base; fails closed if missing', async () => {
  const calls = [];
  const pr = makePrPayload({
    owner: 'upstream',
    repo: 'shop',
    headOwner: 'contributor',
    headRepo: 'contributor/shop',
    baseSha: BASE_TIP_SHA,
    headSha: HEAD_SHA,
    changedFiles: 1,
    forkDeleted: true,
    title: 'Original GitHub PR Title',
  });
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/42')) return jsonResponse(pr);
    if (url.endsWith(`/compare/${BASE_TIP_SHA}...${HEAD_SHA}`)) return jsonResponse({}, { status: 404 });
    if (url.endsWith(`/compare/${BASE_TIP_SHA}...contributor:${HEAD_SHA}`)) {
      return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 4 });
    }
    if (url.includes('/pulls/42/files')) {
      return jsonResponse([{ filename: 'src/price.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' }]);
    }
    if (url === `https://raw.githubusercontent.com/upstream/shop/${MERGE_BASE_SHA}/src/price.ts`) {
      return rawResponse('export function calc(x: number) { return x * 1.1; }\n');
    }
    if (url === `https://raw.githubusercontent.com/upstream/shop/${HEAD_SHA}/src/price.ts`) {
      return rawResponse('export function calc(x: number) { return Math.round(x * 110) / 100; }\n');
    }
    throw new Error('Unexpected URL: ' + url);
  }, calls);

  const res = await loadPublicGitHubPr('https://github.com/upstream/shop/pull/42', { fetcher });
  const gh = res.model.metadata.github;
  assert.equal(res.model.metadata.title, 'Original GitHub PR Title');
  assert.equal(gh.isFork, true);
  assert.equal(gh.usedForkFallback, true);
  assert.equal(gh.mergeBaseSha, MERGE_BASE_SHA);
  assert.equal(gh.baseTipSha, BASE_TIP_SHA);
  assert.equal(gh.headSha, HEAD_SHA);
  assert.equal(gh.baseAdvanced, true);
  assert.equal(gh.behindBy, 4);
  assert.equal(gh.reverified, true);
  assert.equal(gh.incompleteScope, false);

  const idEn = formatSessionIdentity(res.model, null, 'en');
  assert.equal(idEn.sourceTag, '[PUBLIC GITHUB PR]');
  assert.match(idEn.branchPair, /^\[FORK\] contributor:fix\/rounding → main$/);
  assert.match(idEn.shaTitle, new RegExp(MERGE_BASE_SHA));
  assert.match(idEn.shaTitle, new RegExp(HEAD_SHA));
  assert.match(idEn.shaTitle, new RegExp(BASE_TIP_SHA));

  // Verify T5 was the LAST call after analysis.
  assert.ok(calls.at(-1).url.endsWith('/pulls/42'));

  // Fail-closed when compare omits valid merge_base_commit.sha (never substitute base.sha).
  const badCompareFetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/42')) return jsonResponse(makePrPayload({ changedFiles: 1 }));
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: 'invalid' } });
    throw new Error('Unexpected URL: ' + url);
  });
  await assert.rejects(
    () => loadPublicGitHubPr('https://github.com/org-a/app/pull/42', { fetcher: badCompareFetcher }),
    (err) => err instanceof GitHubPrError && err.code === 'merge_base_unavailable',
  );
});

test('AC-1 (T5 after Worker): detects HEAD, base, and changed_files drift during analysis and fails closed on T5 errors', async () => {
  const cases = [
    { name: 'head drift', t5Pr: makePrPayload({ headSha: HEAD_SHA_2 }) },
    { name: 'base drift', t5Pr: makePrPayload({ baseSha: BASE_TIP_SHA_2 }) },
    { name: 'changed_files drift', t5Pr: makePrPayload({ changedFiles: 2 }) },
  ];

  for (const tc of cases) {
    let prHits = 0;
    const order = [];
    const fetcher = makeMockFetcher((url) => {
      if (url.endsWith('/pulls/7')) {
        prHits += 1;
        order.push(prHits === 1 ? 'T0' : 'T5');
        return jsonResponse(prHits === 1 ? makePrPayload() : tc.t5Pr);
      }
      if (url.includes('/compare/')) {
        order.push('T1');
        return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 0 });
      }
      if (url.includes('/files')) {
        order.push('T2');
        return jsonResponse([{ filename: 'a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' }]);
      }
      order.push('T3');
      return rawResponse('export const a = 1;\n');
    });

    await assert.rejects(
      () =>
        loadPublicGitHubPr('https://github.com/org-a/app/pull/7', {
          fetcher,
          runAnalyze: async ({ beforeEntries, afterEntries, metadata }) => {
            order.push('T4');
            return analyze(new Map(beforeEntries), new Map(afterEntries), metadata);
          },
        }),
      (err) => err instanceof GitHubPrError && err.code === 'snapshot_changed',
      tc.name,
    );
    assert.deepEqual(order.slice(0, 3), ['T0', 'T1', 'T2']);
    assert.equal(order.at(-2), 'T4', 'T4 (Worker) must complete before T5');
    assert.equal(order.at(-1), 'T5', 'T5 re-verify must run after T4');
  }

  // T5 network / 429 / 500 failure -> fail-closed (reverify_failed).
  for (const t5Result of [new Error('offline'), jsonResponse({}, { status: 429 }), jsonResponse({}, { status: 500 })]) {
    let prHits = 0;
    const fetcher = makeMockFetcher((url) => {
      if (url.endsWith('/pulls/7')) {
        prHits += 1;
        return prHits === 1 ? jsonResponse(makePrPayload()) : t5Result;
      }
      if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
      if (url.includes('/files')) return jsonResponse([{ filename: 'a.ts', status: 'modified', patch: '@@' }]);
      return rawResponse('export const a = 1;\n');
    });
    await assert.rejects(
      () => loadPublicGitHubPr('https://github.com/org-a/app/pull/7', { fetcher }),
      (err) => err instanceof GitHubPrError && err.code === 'reverify_failed',
    );
  }
});

test('AC-1 & AC-4: abort or switch project while awaiting T5 discards late response', async () => {
  const controller = new AbortController();
  const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));
  const flow = createStartFlowController({ initialModel: sample });
  const tokA = flow.beginLoad('github_pr', 'org-a/app #42');

  let prHits = 0;
  let resolveT5;
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/42')) {
      prHits += 1;
      if (prHits === 1) return jsonResponse(makePrPayload());
      return new Promise((resolve) => {
        resolveT5 = () => resolve(jsonResponse(makePrPayload()));
      });
    }
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) return jsonResponse([{ filename: 'a.ts', status: 'modified', patch: '@@' }]);
    return rawResponse('export const a = 1;\n');
  });

  const loadPromise = loadPublicGitHubPr('https://github.com/org-a/app/pull/42', {
    fetcher,
    signal: controller.signal,
  });

  // Wait until T5 promise is in flight.
  for (let i = 0; i < 40 && !resolveT5; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolveT5, 'T5 request must be in flight');

  // User switches to sample while T5 is still awaiting GitHub.
  const switched = flow.openSampleImmediately();
  assert.equal(switched.committed, true);
  assert.equal(flow.isCurrentLoad(tokA), false);
  controller.abort();
  resolveT5();

  await assert.rejects(
    () => loadPromise,
    (err) => err instanceof GitHubPrError && err.code === 'aborted',
  );
  assert.equal(flow.getState().activeModel, sample);
  assert.equal(flow.getState().error, null);
});

test('AC-2: pagination, duplicate rows, rename counted once, binary, patch-cut, >1MiB, separates missing vs unverified, and blocks ready even when review.outside=true', async () => {
  // 101 reported files: page 1 has 100 items (including rename, binary .png, binary-byte .ts,
  // patch-truncated JS, >1MiB JS, 404 JS); page 2 repeats 1 file from page 1!
  // Result: rawRowCount=101, uniqueFileCount=100, duplicateFileCount=1, missingFileCount=1.
  const page1 = [];
  for (let i = 0; i < 94; i++) {
    page1.push({ filename: `src/f${i}.ts`, status: 'modified', additions: 1, deletions: 1, patch: '@@' });
  }
  page1.push({
    filename: 'src/new-name.ts',
    previous_filename: 'src/old-name.ts',
    status: 'renamed',
    additions: 0,
    deletions: 0,
    patch: '',
  });
  page1.push({ filename: 'src/big-patch-cut.ts', status: 'modified', additions: 50, deletions: 20 });
  page1.push({ filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0 });
  page1.push({ filename: 'src/binary-bytes.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@' });
  page1.push({ filename: 'src/huge.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@' });
  page1.push({ filename: 'src/missing-raw.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@' });
  assert.equal(page1.length, 100);

  const page2 = [{ filename: 'src/f0.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' }];

  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/101')) return jsonResponse(makePrPayload({ changedFiles: 101 }));
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files?per_page=100&page=1')) {
      return jsonResponse(page1, {
        headers: {
          link: '<https://api.github.com/repos/org-a/app/pulls/101/files?per_page=100&page=2>; rel="next"',
        },
      });
    }
    if (url.includes('/files?per_page=100&page=2')) return jsonResponse(page2);
    if (url.endsWith('/src/huge.ts')) {
      return rawResponse(new Uint8Array(1024 * 1024 + 5));
    }
    if (url.endsWith('/src/missing-raw.ts')) {
      return rawResponse('', { status: 404 });
    }
    if (url.endsWith('/src/binary-bytes.ts')) {
      return rawResponse(new Uint8Array([0x61, 0x00, 0x62]));
    }
    if (url.includes(`/${HEAD_SHA}/`)) {
      return rawResponse('export function v() { return 2; }\n');
    }
    return rawResponse('export function v() { return 1; }\n');
  });

  const res = await loadPublicGitHubPr('https://github.com/org-a/app/pull/101', { fetcher });
  const model = res.model;
  const gh = model.metadata.github;

  assert.equal(gh.rawRowCount, 101);
  assert.equal(gh.uniqueFileCount, 100);
  assert.equal(gh.duplicateFileCount, 1);
  assert.deepEqual(gh.duplicatePaths, ['src/f0.ts']);
  assert.equal(gh.missingFileCount, 1);
  assert.equal(gh.extraFileCount, 0);
  assert.equal(gh.fileCountMismatch, true);
  assert.equal(gh.incompleteScope, true);
  assert.equal(gh.analyzedCount, 96); // 94 + rename(1) + patch-cut(1)
  assert.equal(gh.skippedCount, 2); // logo.png + binary-bytes.ts
  assert.equal(gh.unverifiedCount, 2); // huge.ts + missing-raw.ts
  assert.equal(gh.analyzedCount + gh.skippedCount + gh.unverifiedCount, gh.uniqueFileCount);

  // Verify rename counted once and patch-truncated flagged.
  assert.ok(gh.coverage.analyzed.some((e) => e.path === 'src/new-name.ts' && e.previousPath === 'src/old-name.ts'));
  assert.ok(gh.coverage.analyzed.some((e) => e.path === 'src/big-patch-cut.ts' && e.patchTruncated === true));

  // Unverified files excluded from analyzed model files (no fabricated add/remove).
  assert.equal(model.files.some((f) => f.path === 'src/huge.ts'), false);
  assert.equal(model.files.some((f) => f.path === 'src/missing-raw.ts'), false);

  // Scope line separates `unverified` and `missing` in both EN and VI!
  const lineEn = formatGitHubScopeLine(gh, 'en');
  const lineVi = formatGitHubScopeLine(gh, 'vi');
  assert.equal(lineEn, '101 files · 96 analyzed · 2 skipped · 2 unverified · 1 missing');
  assert.equal(lineVi, '101 tệp · 96 đã phân tích · 2 bỏ qua · 2 chưa xác minh · thiếu 1 tệp');

  // Even when reviewer confirms EVERYTHING including review.outside = true, ready is BLOCKED!
  model.metadata.task = '[REQ-01] Verify rounding [v]';
  const rows = checklist(model, model.metadata.task);
  const review = {
    task: model.metadata.task,
    viewed: model.files.map((f) => f.path),
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
    findings: Object.fromEntries(findings(model).map((f) => [f.id, { status: 'pass', note: 'Checked' }])),
    notes: [],
    proofs: {},
    outside: true,
    confirm: true,
  };
  attest(model, rows, review);

  assert.equal(isGitHubScopeIncomplete(model), true);
  assert.notEqual(assess(model, rows, review, findings(model), { lang: 'en' }).status, 'ready');
  assert.notEqual(assess(model, rows, review, findings(model, { lang: 'vi' }), { lang: 'vi' }).status, 'ready');
  assert.equal(canApprove(model, rows, review), false);

  const mdEn = markdown(model, rows, review, 'approve', '', findings(model, { lang: 'en' }), { lang: 'en' });
  const mdVi = markdown(model, rows, review, 'approve', '', findings(model, { lang: 'vi' }), { lang: 'vi' });
  assert.match(mdEn, /2 unverified · 1 missing/);
  assert.match(mdEn, /INCOMPLETE SCOPE/);
  assert.doesNotMatch(mdEn, /^## Approve merge/);
  assert.match(mdVi, /2 chưa xác minh · thiếu 1 tệp/);
  assert.match(mdVi, /THIẾU PHẠM VI/);
  assert.doesNotMatch(mdVi, /^## Đồng ý merge/);
});

test('AC-2: detects extra/inconsistent uniqueFileCount > changed_files and source_file_cap', async () => {
  const rows = [
    { filename: 'src/a.ts', status: 'modified', patch: '@@' },
    { filename: 'src/b.ts', status: 'modified', patch: '@@' },
    { filename: 'src/c.ts', status: 'modified', patch: '@@' },
  ];
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/5')) return jsonResponse(makePrPayload({ changedFiles: 2 }));
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) return jsonResponse(rows);
    return rawResponse('export const x = 1;\n');
  });

  const res = await loadPublicGitHubPr('https://github.com/org-a/app/pull/5', {
    fetcher,
    maxSourceFiles: 2,
  });
  const gh = res.model.metadata.github;
  assert.equal(gh.uniqueFileCount, 3);
  assert.equal(gh.expectedChangedFiles, 2);
  assert.equal(gh.extraFileCount, 1);
  assert.equal(gh.fileCountMismatch, true);
  assert.equal(gh.hitSourceFileCap, true);
  assert.equal(gh.unverifiedCount, 1);
  assert.equal(gh.incompleteScope, true);
  assert.match(formatGitHubScopeLine(gh, 'en'), /\+1 extra\/inconsistent/);
});

test('AC-3 (DF-509): portable/sanitizeModelCore redacts revoked paths inside metadata.github', async () => {
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/9')) return jsonResponse(makePrPayload({ changedFiles: 2 }));
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) {
      return jsonResponse([
        { filename: 'src/secret.ts', status: 'modified', patch: '@@' },
        { filename: 'src/secret.ts', status: 'modified', patch: '@@' },
        { filename: 'src/public.ts', status: 'modified', patch: '@@' },
      ]);
    }
    return rawResponse('export const ok = 1;\n');
  });

  const { model } = await loadPublicGitHubPr('https://github.com/org-a/app/pull/9', { fetcher });
  const rows = checklist(model, '');
  const review = {
    task: '',
    viewed: [],
    results: {},
    findings: {},
    notes: [],
    proofs: {},
    revokedScope: { excludedPaths: ['src/secret.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const exported = portable(model, review, assess(model, rows, review));
  assert.equal(exported.metadata.github.duplicatePaths[0].startsWith('redacted:path:'), true);
  assert.equal(exported.metadata.github.coverage.analyzed.some((e) => e.path === 'src/secret.ts'), false);
  assert.equal(exported.metadata.github.incompleteScope, true);
});

test('AC-4: handles 404/private, rate limit with reset time, network error, timeout, and isolates same PR #42 across repos', async () => {
  const resetSec = Math.floor(Date.UTC(2026, 11, 28, 12, 0, 0) / 1000);
  const errorCases = [
    {
      name: '404 private/missing',
      fetcher: makeMockFetcher(() => jsonResponse({}, { status: 404 })),
      code: 'not_found_or_private',
    },
    {
      name: '403 private',
      fetcher: makeMockFetcher(() => jsonResponse({ message: 'Not Found' }, { status: 403 })),
      code: 'not_found_or_private',
    },
    {
      name: '403 rate limited',
      fetcher: makeMockFetcher(() =>
        jsonResponse(
          { message: 'API rate limit exceeded' },
          { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) } },
        ),
      ),
      code: 'rate_limited',
    },
    {
      name: '429 rate limited',
      fetcher: makeMockFetcher(() => jsonResponse({}, { status: 429, headers: { 'x-ratelimit-reset': String(resetSec) } })),
      code: 'rate_limited',
    },
    {
      name: 'network error',
      fetcher: makeMockFetcher(() => new TypeError('Failed to fetch')),
      code: 'network_error',
    },
    {
      name: 'timeout',
      fetcher: (_url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        }),
      code: 'timeout',
      timeoutMs: 25,
    },
  ];

  for (const tc of errorCases) {
    await assert.rejects(
      () => loadPublicGitHubPr('https://github.com/org-a/app/pull/42', { fetcher: tc.fetcher, timeoutMs: tc.timeoutMs }),
      (err) => {
        if (!(err instanceof GitHubPrError) || err.code !== tc.code) return false;
        const enMsg = formatGitHubPrError(err, 'en');
        const viMsg = formatGitHubPrError(err, 'vi');
        return enMsg.length > 10 && viMsg.length > 10 && enMsg !== viMsg;
      },
      tc.name,
    );
  }

  // Two different repos with identical PR number #42 must have isolated localStorage keys & notes.
  const modelA = analyze(
    new Map([['a.ts', 'export const a = 1;']]),
    new Map([['a.ts', 'export const a = 2;']]),
    { repo: 'org-a/app', pr: '42', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, title: 'A', scope: 'github_public' },
  );
  const modelB = analyze(
    new Map([['a.ts', 'export const a = 1;']]),
    new Map([['a.ts', 'export const a = 2;']]),
    { repo: 'org-b/api', pr: '42', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, title: 'B', scope: 'github_public' },
  );
  const keysA = sessionKeys(modelA);
  const keysB = sessionKeys(modelB);
  assert.notEqual(keysA.active, keysB.active);

  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  store.setItem(keysA.active, JSON.stringify({ task: '', notes: [{ location: 'a.ts:1', text: 'Note from org-a #42' }], results: {}, links: {}, findings: {}, viewed: [] }));
  store.setItem(keysB.active, JSON.stringify({ task: '', notes: [{ location: 'a.ts:1', text: 'Note from org-b #42' }], results: {}, links: {}, findings: {}, viewed: [] }));
  assert.equal(localReview(modelA, { task: '', notes: [] }, store, keysA).notes[0].text, 'Note from org-a #42');
  assert.equal(localReview(modelB, { task: '', notes: [] }, store, keysB).notes[0].text, 'Note from org-b #42');
});

test('AC-4 review fix: T5 headers followed by hung body times out and keeps active session intact', async () => {
  const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));
  const flow = createStartFlowController({ initialModel: sample });
  flow.openSampleImmediately();
  assert.equal(flow.getState().activeModel, sample);

  const tok = flow.beginLoad('github_pr', 'org-a/app #88');
  let prHits = 0;
  let bodyCancelled = false;
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/88')) {
      prHits += 1;
      if (prHits === 1) return jsonResponse(makePrPayload());
      // Return 200 headers immediately, then hang body read indefinitely.
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          cancel() {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        json() {
          return new Promise(() => {});
        },
      };
    }
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) return jsonResponse([{ filename: 'a.ts', status: 'modified', patch: '@@' }]);
    return rawResponse('export const a = 1;\n');
  });

  const startedAt = Date.now();
  await assert.rejects(
    () => loadPublicGitHubPr('https://github.com/org-a/app/pull/88', { fetcher, timeoutMs: 40 }),
    (err) => {
      if (!(err instanceof GitHubPrError)) return false;
      flow.failLoad(tok, formatGitHubPrError(err, 'en'), 'gh_' + err.code, err.details);
      return err.code === 'reverify_failed' && err.details?.causeCode === 'timeout';
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1000, `Expected fast timeout instead of hang, took ${elapsed}ms`);
  assert.equal(bodyCancelled, true, 'Hung response body should be cancelled on timeout');
  assert.equal(flow.getState().activeModel, sample, 'Active session must remain untouched on T5 timeout');
});

test('AC-4 review fix: abort mid-body in T5 and mid-stream in T3 cancels reader cleanly', async () => {
  // 1. Abort while T5 response.json() is hanging after headers arrived.
  const t5Abort = new AbortController();
  let prHits = 0;
  let t5BodyCancelled = false;
  let t5BodyStarted;
  const t5BodyReady = new Promise((resolve) => {
    t5BodyStarted = resolve;
  });
  const t5Fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/91')) {
      prHits += 1;
      if (prHits === 1) return jsonResponse(makePrPayload());
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          cancel() {
            t5BodyCancelled = true;
            return Promise.resolve();
          },
        },
        json() {
          t5BodyStarted();
          return new Promise(() => {});
        },
      };
    }
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) return jsonResponse([{ filename: 'a.ts', status: 'modified', patch: '@@' }]);
    return rawResponse('export const a = 1;\n');
  });

  const t5Promise = loadPublicGitHubPr('https://github.com/org-a/app/pull/91', {
    fetcher: t5Fetcher,
    signal: t5Abort.signal,
    timeoutMs: 5000,
  });
  await t5BodyReady;
  t5Abort.abort();
  await assert.rejects(
    () => t5Promise,
    (err) => err instanceof GitHubPrError && err.code === 'aborted',
  );
  assert.equal(t5BodyCancelled, true);

  // 2. Abort mid-stream while reading T3 raw source body.
  const t3Abort = new AbortController();
  let t3Cancelled = false;
  let t3ReadStarted;
  const t3ReadReady = new Promise((resolve) => {
    t3ReadStarted = resolve;
  });
  const t3Fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/92')) return jsonResponse(makePrPayload());
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) return jsonResponse([{ filename: 'a.ts', status: 'modified', patch: '@@' }]);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader() {
          let first = true;
          return {
            read() {
              if (first) {
                first = false;
                return Promise.resolve({ done: false, value: new TextEncoder().encode('export const a = ') });
              }
              t3ReadStarted();
              return new Promise(() => {});
            },
            cancel() {
              t3Cancelled = true;
              return Promise.resolve();
            },
            releaseLock() {},
          };
        },
      },
    };
  });

  const t3Promise = loadPublicGitHubPr('https://github.com/org-a/app/pull/92', {
    fetcher: t3Fetcher,
    signal: t3Abort.signal,
    timeoutMs: 5000,
  });
  await t3ReadReady;
  t3Abort.abort();
  await assert.rejects(
    () => t3Promise,
    (err) => err instanceof GitHubPrError && err.code === 'aborted',
  );
  assert.equal(t3Cancelled, true, 'Raw stream reader must be cancelled on abort');
});

test('AC-4 review fix: streamed raw file without Content-Length stops immediately past 1 MiB and blocks ready', async () => {
  let chunksRead = 0;
  let streamCancelled = false;
  const chunkSize = 100 * 1024; // 100 KiB per chunk × 20 = ~2 MiB total
  const fetcher = makeMockFetcher((url) => {
    if (url.endsWith('/pulls/93')) return jsonResponse(makePrPayload({ changedFiles: 2 }));
    if (url.includes('/compare/')) return jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (url.includes('/files')) {
      return jsonResponse([
        { filename: 'src/small.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' },
        { filename: 'src/no-len-huge.ts', status: 'added', additions: 500, deletions: 0, patch: '@@' },
      ]);
    }
    if (url.endsWith('/src/no-len-huge.ts')) {
      return {
        ok: true,
        status: 200,
        // Intentionally NO Content-Length header!
        headers: { get: () => null },
        body: {
          getReader() {
            return {
              async read() {
                if (chunksRead >= 20) return { done: true, value: undefined };
                chunksRead += 1;
                return { done: false, value: new Uint8Array(chunkSize).fill(0x61) };
              },
              async cancel() {
                streamCancelled = true;
              },
              releaseLock() {},
            };
          },
        },
      };
    }
    return rawResponse('export function ok() { return 1; }\n');
  });

  const { model } = await loadPublicGitHubPr('https://github.com/org-a/app/pull/93', { fetcher });
  const gh = model.metadata.github;
  assert.equal(streamCancelled, true, 'Stream must cancel immediately once > 1 MiB');
  assert.ok(chunksRead <= 12, `Expected stream to stop near 1 MiB (<=12 chunks), read ${chunksRead}`);
  assert.equal(model.files.some((f) => f.path === 'src/no-len-huge.ts'), false);
  assert.equal(gh.unverifiedCount, 1);
  assert.equal(gh.coverage.unverified[0].path, 'src/no-len-huge.ts');
  assert.equal(gh.coverage.unverified[0].reason, 'file_too_large');
  assert.equal(gh.incompleteScope, true);

  model.metadata.task = '[REQ-01] Keep ok [ok]';
  const rows = checklist(model, model.metadata.task);
  const review = {
    task: model.metadata.task,
    viewed: model.files.map((f) => f.path),
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
    findings: Object.fromEntries(findings(model).map((f) => [f.id, { status: 'pass', note: 'Checked' }])),
    notes: [],
    proofs: {},
    outside: true,
    confirm: true,
  };
  attest(model, rows, review);
  assert.notEqual(assess(model, rows, review, findings(model), { lang: 'en' }).status, 'ready');
  assert.equal(canApprove(model, rows, review), false);
});
