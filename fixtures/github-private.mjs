// Offline simulated GitHub REST API fixture for DF-606 Private GitHub PR review.
// Contains zero real tokens, makes zero network calls, and supports dynamic fault/revocation hooks.

export const FIXTURE_TOKEN_A = 'CANARY_GH_PRIV_TOKEN_ACCT_A_9981';
export const FIXTURE_TOKEN_B = 'CANARY_GH_PRIV_TOKEN_ACCT_B_7742';

const BASE_SHA_101 = '1010101010101010101010101010101010101010';
const MERGE_BASE_101 = '101010101010101010101010101010101010aaaa';
const HEAD_SHA_101 = '101010101010101010101010101010101010bbbb';
const HEAD_SHA_101_NEW = '101010101010101010101010101010101010cccc';

const BASE_SHA_102 = '1020102010201020102010201020102010201020';
const HEAD_SHA_102 = '102010201020102010201020102010201020bbbb';

const BASE_SHA_205 = '2050205020502050205020502050205020502050';
const HEAD_SHA_205 = '205020502050205020502050205020502050bbbb';

const BASE_SHA_309 = '3090309030903090309030903090309030903090';
const HEAD_SHA_309 = '309030903090309030903090309030903090bbbb';

const BASE_SHA_401 = '4010401040104010401040104010401040104010';
const HEAD_SHA_401 = '401040104010401040104010401040104010bbbb';

export const FIXTURE_CANARIES = Object.freeze({
  tokenA: FIXTURE_TOKEN_A,
  tokenB: FIXTURE_TOKEN_B,
  billingCode: 'CANARY_BILLING_CODE_SECRET',
  issue88: 'CANARY_ISSUE_88_PRIVATE_TEXT',
  actionsPayload9001: 'CANARY_ACTIONS_JOB_PAYLOAD_9001',
  authRepoA: 'CANARY_AUTH_REPO_A',
  paymentsRepoA: 'CANARY_PAYMENTS_REPO_A',
  ledgerAcctB: 'CANARY_LEDGER_ACCT_B',
  outsideIssue77: 'CANARY_OUTSIDE_ISSUE_77',
});

export function createDefaultPrivateFixtureState() {
  const repos = {
    'acme/billing-private': {
      fullName: 'acme/billing-private',
      owner: 'acme',
      name: 'billing-private',
      allowedProfiles: ['acct-reviewer-a'],
      prs: {
        101: {
          number: 101,
          title: 'Enforce billing cap before charge',
          body: [
            'Implements cap check for checkout billing. Refs #88.',
            '- Must reject amounts above 5000 USD.',
          ].join('\n'),
          baseRef: 'main',
          headRef: 'feat/cap-private',
          baseSha: BASE_SHA_101,
          mergeBaseSha: MERGE_BASE_101,
          headSha: HEAD_SHA_101,
          changedFiles: 1,
          files: [
            {
              filename: 'src/pricing.ts',
              status: 'modified',
              additions: 4,
              deletions: 2,
              changes: 6,
              patch: '@@ -1,3 +1,5 @@',
              oldContent: [
                '// Billing module',
                'export function computeCharge(amount: number): number {',
                '  if (amount <= 0) return 0;',
                '  return Math.round(amount * 100) / 100;',
                '}',
              ].join('\n'),
              newContent: [
                '// Billing module · CANARY_BILLING_CODE_SECRET',
                'export function computeCharge(amount: number): number {',
                '  if (amount <= 0) return 0;',
                '  if (amount > 1000) throw new Error("Cap exceeded");',
                '  return Math.round(amount * 100) / 100;',
                '}',
              ].join('\n'),
            },
          ],
          checkRuns: [
            {
              id: 5001,
              name: 'unit-tests',
              head_sha: HEAD_SHA_101,
              status: 'completed',
              conclusion: 'failure',
              url: 'https://api.github.com/repos/acme/billing-private/check-runs/5001',
              details_url: 'https://github.com/acme/billing-private/actions/runs/9001/job/5001',
              check_suite: { id: 7001 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:00:00Z',
              completed_at: '2026-12-28T10:01:00Z',
            },
            {
              id: 5002,
              name: 'unit-tests',
              head_sha: HEAD_SHA_101,
              status: 'completed',
              conclusion: 'success',
              url: 'https://api.github.com/repos/acme/billing-private/check-runs/5002',
              details_url: 'https://github.com/acme/billing-private/actions/runs/9001/job/5002',
              check_suite: { id: 7001 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:02:00Z',
              completed_at: '2026-12-28T10:03:00Z',
            },
          ],
          actionsJobsByRunId: {
            9001: [
              {
                id: 5001,
                run_id: 9001,
                run_attempt: 1,
                name: 'unit-tests',
                workflow_name: 'ci [CANARY_ACTIONS_JOB_PAYLOAD_9001]',
                steps: [{ name: 'CANARY_ACTIONS_JOB_PAYLOAD_9001' }],
                head_sha: HEAD_SHA_101,
                status: 'completed',
                conclusion: 'failure',
                check_run_url: 'https://api.github.com/repos/acme/billing-private/check-runs/5001',
                started_at: '2026-12-28T10:00:00Z',
                completed_at: '2026-12-28T10:01:00Z',
              },
              {
                id: 5002,
                run_id: 9001,
                run_attempt: 2,
                name: 'unit-tests',
                workflow_name: 'ci [CANARY_ACTIONS_JOB_PAYLOAD_9001]',
                steps: [{ name: 'CANARY_ACTIONS_JOB_PAYLOAD_9001' }],
                head_sha: HEAD_SHA_101,
                status: 'completed',
                conclusion: 'success',
                check_run_url: 'https://api.github.com/repos/acme/billing-private/check-runs/5002',
                started_at: '2026-12-28T10:02:00Z',
                completed_at: '2026-12-28T10:03:00Z',
              },
            ],
          },
          statuses: [
            {
              id: 8001,
              context: 'ci/lint',
              state: 'success',
              description: 'Lint passed on private runner',
              url: 'https://api.github.com/repos/acme/billing-private/statuses/' + HEAD_SHA_101,
              updated_at: '2026-12-28T10:03:10Z',
            },
          ],
        },
        102: {
          number: 102,
          title: 'Tax rounding update (partial perms)',
          body: 'Updates tax rounding. Related: other-org/ops#77',
          baseRef: 'main',
          headRef: 'fix/tax-partial',
          baseSha: BASE_SHA_102,
          mergeBaseSha: BASE_SHA_102,
          headSha: HEAD_SHA_102,
          changedFiles: 1,
          files: [
            {
              filename: 'src/tax.ts',
              status: 'modified',
              additions: 2,
              deletions: 1,
              changes: 3,
              patch: '@@ -1,2 +1,3 @@',
              oldContent: 'export function computeTax(x: number) { return x * 0.1; }\n',
              newContent: 'export function computeTax(x: number) { return Math.round(x * 10) / 100; }\n',
            },
          ],
          checkRuns: [
            {
              id: 5101,
              name: 'tax-tests',
              head_sha: HEAD_SHA_102,
              status: 'completed',
              conclusion: 'success',
              url: 'https://api.github.com/repos/acme/billing-private/check-runs/5101',
              check_suite: { id: 7101 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:00:00Z',
              completed_at: '2026-12-28T10:01:00Z',
            },
          ],
          actionsJobsByRunId: {},
          statuses: [],
          missingChecksOnPr: true,
        },
      },
      issues: {
        88: {
          number: 88,
          state: 'open',
          title: 'Cap requirement CANARY_ISSUE_88_PRIVATE_TEXT',
          body: '- Must reject amounts above 1000 USD.\nDetail: CANARY_ISSUE_88_PRIVATE_TEXT',
        },
      },
    },
    'acme/auth-private': {
      fullName: 'acme/auth-private',
      owner: 'acme',
      name: 'auth-private',
      allowedProfiles: ['acct-reviewer-a'],
      prs: {
        205: {
          number: 205,
          title: 'Harden session guard timeout',
          body: 'Tightens session expiry. Refs #41.',
          baseRef: 'main',
          headRef: 'fix/session-guard',
          baseSha: BASE_SHA_205,
          mergeBaseSha: BASE_SHA_205,
          headSha: HEAD_SHA_205,
          changedFiles: 1,
          files: [
            {
              filename: 'src/session-guard.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1 +1 @@',
              oldContent: 'export function maxSessionMs() { return 600000; }\n',
              newContent: '// CANARY_AUTH_REPO_A\nexport function maxSessionMs() { return 300000; }\n',
            },
          ],
          checkRuns: [
            {
              id: 5201,
              name: 'auth-tests',
              head_sha: HEAD_SHA_205,
              status: 'completed',
              conclusion: 'success',
              url: 'https://api.github.com/repos/acme/auth-private/check-runs/5201',
              check_suite: { id: 7201 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:00:00Z',
              completed_at: '2026-12-28T10:01:00Z',
            },
          ],
          actionsJobsByRunId: {},
          statuses: [],
        },
      },
      issues: {
        41: {
          number: 41,
          state: 'open',
          title: 'Reduce idle session lifetime',
          body: '- Must expire idle sessions after 5 minutes.',
        },
      },
    },
    'acme/payments-private': {
      fullName: 'acme/payments-private',
      owner: 'acme',
      name: 'payments-private',
      allowedProfiles: ['acct-reviewer-a'],
      prs: {
        309: {
          number: 309,
          title: 'Validate ledger currency code',
          body: 'Validates ISO codes before posting. Refs #55.',
          baseRef: 'main',
          headRef: 'feat/ledger-iso',
          baseSha: BASE_SHA_309,
          mergeBaseSha: BASE_SHA_309,
          headSha: HEAD_SHA_309,
          changedFiles: 1,
          files: [
            {
              filename: 'src/ledger.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1 +1 @@',
              oldContent: 'export function isValidCurrency(code: string) { return code.length > 0; }\n',
              newContent: '// CANARY_PAYMENTS_REPO_A\nexport function isValidCurrency(code: string) { return /^[A-Z]{3}$/.test(code); }\n',
            },
          ],
          checkRuns: [
            {
              id: 5301,
              name: 'payments-tests',
              head_sha: HEAD_SHA_309,
              status: 'completed',
              conclusion: 'success',
              url: 'https://api.github.com/repos/acme/payments-private/check-runs/5301',
              check_suite: { id: 7301 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:00:00Z',
              completed_at: '2026-12-28T10:01:00Z',
            },
          ],
          actionsJobsByRunId: {},
          statuses: [],
        },
      },
      issues: {
        55: {
          number: 55,
          state: 'open',
          title: 'Reject invalid ISO currencies',
          body: '- Must accept only 3-letter uppercase ISO currency codes.',
        },
      },
    },
    'beta/ledger-private': {
      fullName: 'beta/ledger-private',
      owner: 'beta',
      name: 'ledger-private',
      allowedProfiles: ['acct-reviewer-b'],
      prs: {
        401: {
          number: 401,
          title: 'Account B private settlement check',
          body: 'Enforces settlement window for Beta.',
          baseRef: 'main',
          headRef: 'feat/settlement-b',
          baseSha: BASE_SHA_401,
          mergeBaseSha: BASE_SHA_401,
          headSha: HEAD_SHA_401,
          changedFiles: 1,
          files: [
            {
              filename: 'src/settlement.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1 +1 @@',
              oldContent: 'export function settle(v: number) { return v; }\n',
              newContent: '// CANARY_LEDGER_ACCT_B\nexport function settle(v: number) { return Math.max(0, v); }\n',
            },
          ],
          checkRuns: [
            {
              id: 5401,
              name: 'beta-tests',
              head_sha: HEAD_SHA_401,
              status: 'completed',
              conclusion: 'success',
              url: 'https://api.github.com/repos/beta/ledger-private/check-runs/5401',
              check_suite: { id: 7401 },
              app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
              started_at: '2026-12-28T10:00:00Z',
              completed_at: '2026-12-28T10:01:00Z',
            },
          ],
          actionsJobsByRunId: {},
          statuses: [],
        },
      },
      issues: {},
    },
  };

  return {
    profiles: [
      {
        id: 'acct-reviewer-a',
        login: 'reviewer-a',
        token: FIXTURE_TOKEN_A,
        repos: ['acme/billing-private', 'acme/auth-private', 'acme/payments-private'],
        samplePrs: {
          'acme/billing-private': [101, 102],
          'acme/auth-private': [205],
          'acme/payments-private': [309],
        },
      },
      {
        id: 'acct-reviewer-b',
        login: 'reviewer-b',
        token: FIXTURE_TOKEN_B,
        repos: ['beta/ledger-private'],
        samplePrs: {
          'beta/ledger-private': [401],
        },
      },
    ],
    repos,
    // Dynamic hooks mutated by automated tests.
    userStatus: 200,
    oauthScopes: '',
    redirectUrl: '',
    tokenExpired: false,
    repoStatusOverrides: {},
    prStatusOverrides: {},
    contentsStatusOverrides: {},
    issueStatusOverrides: {},
    checkRunsStatusOverride: null,
    statusesStatusOverride: null,
    actionsJobsStatusOverride: {},
    rateLimit: {
      remaining: 1000,
      resetAt: String(Math.floor(Date.now() / 1000) + 3600),
      force403RateLimit: false,
      force429: false,
      retryAfter: null,
      checkRunsRateLimited: false,
    },
    headShaOverride: {},
    ciHeadShaMismatch: false,
    networkError: false,
    delayMs: 0,
    requestLog: [],
    altHeadSha101: HEAD_SHA_101_NEW,
  };
}

function makeHeaders(extra = {}, state = null) {
  const map = new Map();
  const rem = state?.rateLimit?.remaining;
  if (rem !== null && rem !== undefined) map.set('x-ratelimit-remaining', String(rem));
  if (state?.rateLimit?.resetAt) map.set('x-ratelimit-reset', String(state.rateLimit.resetAt));
  if (state?.oauthScopes) map.set('x-oauth-scopes', state.oauthScopes);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== null && v !== undefined) map.set(k.toLowerCase(), String(v));
  }
  return {
    get: (name) => (map.has(String(name).toLowerCase()) ? map.get(String(name).toLowerCase()) : null),
  };
}

function jsonResp(body, status = 200, extraHeaders = {}, state = null) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: makeHeaders(extraHeaders, state),
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : structuredClone(body);
    },
    async text() {
      return text;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(text).buffer;
    },
    clone() {
      return jsonResp(body, status, extraHeaders, state);
    },
  };
}

function rawResp(content, status = 200, extraHeaders = {}, state = null) {
  const buf = new TextEncoder().encode(content);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: makeHeaders({ 'content-type': 'text/plain; charset=utf-8', ...extraHeaders }, state),
    async text() {
      return content;
    },
    async json() {
      return JSON.parse(content);
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    clone() {
      return rawResp(content, status, extraHeaders, state);
    },
  };
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function findPrBySha(repoObj, sha) {
  const lower = String(sha || '').toLowerCase();
  for (const pr of Object.values(repoObj.prs || {})) {
    if (
      pr.headSha.toLowerCase() === lower ||
      pr.mergeBaseSha.toLowerCase() === lower ||
      pr.baseSha.toLowerCase() === lower
    ) {
      return pr;
    }
  }
  return null;
}

export function createFixturePrivateGitHubFetcher(state = createDefaultPrivateFixtureState()) {
  const fetcher = async (url, init = {}) => {
    const parsed = new URL(url);
    state.requestLog.push({
      method: init.method || 'GET',
      url: parsed.toString(),
      hasAuth: Boolean(init.headers?.Authorization || init.headers?.authorization),
      redirect: init.redirect || '',
    });

    if (state.delayMs > 0) {
      await sleep(state.delayMs, init.signal);
    }
    if (init.signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (state.networkError) {
      throw new TypeError('Fixture network error');
    }
    if (state.redirectUrl) {
      return jsonResp(
        { message: 'Moved' },
        302,
        { location: state.redirectUrl },
        state,
      );
    }
    if (state.tokenExpired) {
      return jsonResp({ message: 'Bad credentials' }, 401, {}, state);
    }
    if (state.rateLimit?.force429) {
      return jsonResp(
        { message: 'API rate limit exceeded' },
        429,
        state.rateLimit.retryAfter ? { 'retry-after': state.rateLimit.retryAfter } : {},
        state,
      );
    }
    if (state.rateLimit?.force403RateLimit) {
      return jsonResp(
        { message: 'You have exceeded a secondary rate limit' },
        403,
        {
          'x-ratelimit-remaining': '0',
          ...(state.rateLimit.retryAfter ? { 'retry-after': state.rateLimit.retryAfter } : {}),
        },
        state,
      );
    }

    const pathname = parsed.pathname;

    // Optional identity endpoint (separate from Metadata permission).
    if (pathname === '/user') {
      if (state.userStatus !== 200) {
        return jsonResp({ message: 'Resource not accessible by personal access token' }, state.userStatus, {}, state);
      }
      const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
      const prof = state.profiles.find((p) => auth === `Bearer ${p.token}`);
      if (!prof) return jsonResp({ message: 'Bad credentials' }, 401, {}, state);
      return jsonResp({ id: prof.id === 'acct-reviewer-a' ? 1001 : 2002, login: prof.login }, 200, {}, state);
    }

    // Match /repos/{owner}/{repo}...
    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!repoMatch) {
      return jsonResp({ message: 'Not Found' }, 404, {}, state);
    }
    const fullRepo = `${repoMatch[1]}/${repoMatch[2]}`.toLowerCase();
    const rest = repoMatch[3] || '';
    const repoObj = state.repos[fullRepo];
    if (!repoObj) {
      return jsonResp({ message: 'Not Found' }, 404, {}, state);
    }

    // Metadata endpoint: GET /repos/{o}/{r}
    if (rest === '' || rest === '/') {
      const ov = state.repoStatusOverrides[fullRepo];
      if (ov && ov !== 200) return jsonResp({ message: 'Forbidden' }, ov, {}, state);
      return jsonResp(
        { id: 1, full_name: repoObj.fullName, private: true, owner: { login: repoObj.owner } },
        200,
        {},
        state,
      );
    }

    // PR metadata: GET /repos/{o}/{r}/pulls/{n}
    const prMatch = /^\/pulls\/([1-9]\d*)$/.exec(rest);
    if (prMatch) {
      const prNum = Number(prMatch[1]);
      const ovKey = `${fullRepo}#${prNum}`;
      const ov = state.prStatusOverrides[ovKey] ?? state.prStatusOverrides[fullRepo];
      if (ov && ov !== 200) return jsonResp({ message: 'Forbidden' }, ov, {}, state);
      const pr = repoObj.prs[prNum];
      if (!pr) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      const headSha = state.headShaOverride[ovKey] || pr.headSha;
      return jsonResp(
        {
          number: pr.number,
          title: pr.title,
          body: pr.body,
          changed_files: pr.changedFiles,
          base: {
            ref: pr.baseRef,
            sha: pr.baseSha,
            repo: { full_name: repoObj.fullName, owner: { login: repoObj.owner } },
          },
          head: {
            ref: pr.headRef,
            sha: headSha,
            label: pr.headRef,
            repo: { full_name: repoObj.fullName, owner: { login: repoObj.owner } },
          },
        },
        200,
        {},
        state,
      );
    }

    // PR files: GET /repos/{o}/{r}/pulls/{n}/files
    const filesMatch = /^\/pulls\/([1-9]\d*)\/files$/.exec(rest);
    if (filesMatch) {
      const pr = repoObj.prs[Number(filesMatch[1])];
      if (!pr) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      return jsonResp(
        pr.files.map((f) => ({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          changes: f.changes,
          patch: f.patch,
        })),
        200,
        {},
        state,
      );
    }

    // Compare (merge-base): GET /repos/{o}/{r}/compare/{base}...{head}
    const cmpMatch = /^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/i.exec(rest);
    if (cmpMatch) {
      const cov = state.contentsStatusOverrides[fullRepo];
      if (cov && cov !== 200) return jsonResp({ message: 'Forbidden' }, cov, {}, state);
      const pr = findPrBySha(repoObj, cmpMatch[2]) || findPrBySha(repoObj, cmpMatch[1]);
      if (!pr) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      return jsonResp(
        {
          merge_base_commit: { sha: pr.mergeBaseSha },
          behind_by: pr.baseSha !== pr.mergeBaseSha ? 1 : 0,
          ahead_by: 1,
        },
        200,
        {},
        state,
      );
    }

    // Contents raw: GET /repos/{o}/{r}/contents/{path}?ref={sha}
    const contentMatch = /^\/contents\/(.+)$/.exec(rest);
    if (contentMatch) {
      const cov = state.contentsStatusOverrides[fullRepo];
      if (cov && cov !== 200) return jsonResp({ message: 'Forbidden' }, cov, {}, state);
      const filePath = decodeURIComponent(contentMatch[1]);
      const refSha = (parsed.searchParams.get('ref') || '').toLowerCase();
      const pr = findPrBySha(repoObj, refSha);
      if (!pr) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      const f = pr.files.find((x) => x.filename === filePath);
      if (!f) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      const isHead = refSha === pr.headSha.toLowerCase();
      return rawResp(isHead ? f.newContent : f.oldContent, 200, {}, state);
    }

    // Issues: GET /repos/{o}/{r}/issues/{k}
    const issueMatch = /^\/issues\/([1-9]\d*)$/.exec(rest);
    if (issueMatch) {
      const num = Number(issueMatch[1]);
      const key = `${fullRepo}#${num}`;
      const iov = state.issueStatusOverrides[key];
      if (iov && iov !== 200) return jsonResp({ message: 'Forbidden' }, iov, {}, state);
      const issue = repoObj.issues[num];
      if (!issue) return jsonResp({ message: 'Not Found' }, 404, {}, state);
      return jsonResp(issue, 200, {}, state);
    }

    // Check runs: GET /repos/{o}/{r}/commits/{sha}/check-runs
    const crMatch = /^\/commits\/([a-f0-9]{40})\/check-runs$/i.exec(rest);
    if (crMatch) {
      const pr = findPrBySha(repoObj, crMatch[1]);
      if (state.rateLimit?.checkRunsRateLimited) {
        return jsonResp(
          { message: 'API rate limit exceeded' },
          403,
          { 'x-ratelimit-remaining': '0' },
          state,
        );
      }
      if (state.checkRunsStatusOverride && state.checkRunsStatusOverride !== 200) {
        return jsonResp({ message: 'Forbidden' }, state.checkRunsStatusOverride, {}, state);
      }
      if (pr?.missingChecksOnPr) {
        return jsonResp({ message: 'Resource not accessible' }, 403, {}, state);
      }
      const rows = (pr?.checkRuns || []).map((cr) =>
        state.ciHeadShaMismatch ? { ...cr, head_sha: 'deadbeef'.repeat(5) } : cr,
      );
      const perPage = Number(parsed.searchParams.get('per_page') || '100');
      return jsonResp(
        { total_count: rows.length, check_runs: rows.slice(0, perPage) },
        200,
        {},
        state,
      );
    }

    // Commit statuses: GET /repos/{o}/{r}/commits/{sha}/status
    const stMatch = /^\/commits\/([a-f0-9]{40})\/status$/i.exec(rest);
    if (stMatch) {
      if (state.statusesStatusOverride && state.statusesStatusOverride !== 200) {
        return jsonResp({ message: 'Forbidden' }, state.statusesStatusOverride, {}, state);
      }
      const pr = findPrBySha(repoObj, stMatch[1]);
      const statuses = pr?.statuses || [];
      const perPage = Number(parsed.searchParams.get('per_page') || '100');
      return jsonResp(
        {
          sha: state.ciHeadShaMismatch ? 'deadbeef'.repeat(5) : stMatch[1].toLowerCase(),
          state: statuses.length ? 'success' : 'pending',
          total_count: statuses.length,
          statuses: statuses.slice(0, perPage),
        },
        200,
        {},
        state,
      );
    }

    // Actions run jobs: GET /repos/{o}/{r}/actions/runs/{runId}/jobs
    const jobsMatch = /^\/actions\/runs\/([1-9]\d*)\/jobs$/.exec(rest);
    if (jobsMatch) {
      const runId = jobsMatch[1];
      const aov =
        state.actionsJobsStatusOverride[runId] ??
        state.actionsJobsStatusOverride['*'] ??
        state.actionsJobsStatusOverride[fullRepo];
      if (aov && aov !== 200) {
        return jsonResp({ message: 'Resource not accessible by integration' }, aov, {}, state);
      }
      let jobs = [];
      for (const pr of Object.values(repoObj.prs || {})) {
        if (pr.actionsJobsByRunId?.[runId]) {
          jobs = pr.actionsJobsByRunId[runId];
          break;
        }
      }
      const perPage = Number(parsed.searchParams.get('per_page') || '100');
      return jsonResp({ total_count: jobs.length, jobs: jobs.slice(0, perPage) }, 200, {}, state);
    }

    return jsonResp({ message: 'Not Found' }, 404, {}, state);
  };
  return fetcher;
}
