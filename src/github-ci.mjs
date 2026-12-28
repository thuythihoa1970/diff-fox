// Pure ESM module (browser + Node, zero deps) for DF-604 public GitHub CI verification.
// Implements fail-closed rerun proof (PLAN v3 §1), strict pagination integrity (PLAN v3 §2),
// check_run_url cross-check, and API quota reservation for final T5 HEAD re-verification.

export const MAX_CI_PAGES = 10;
export const MAX_RERUN_VERIFY_RUNS = 3;
export const MIN_REVERIFY_RESERVE = 1;
export const MIN_RERUN_VERIFY_RESERVE = 2;
export const DEFAULT_CI_TIMEOUT_MS = 20000;

const SHA40_RE = /^[a-f0-9]{40}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const SKIPPED_CONCLUSIONS = new Set(['skipped', 'neutral']);
const CANCELLED_CONCLUSIONS = new Set(['cancelled', 'stale']);
const PENDING_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

function makeAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  err.code = 'aborted';
  return err;
}

function isAbortLike(err) {
  return err?.name === 'AbortError' || err?.code === 'aborted';
}

function headerGet(response, name) {
  try {
    if (typeof response?.headers?.get === 'function') return response.headers.get(name);
  } catch {
    // Ignore minimal mock header errors.
  }
  return null;
}

function updateRateLimitState(rateLimit, response) {
  if (!rateLimit || typeof rateLimit !== 'object' || !response) return;
  const rem = headerGet(response, 'x-ratelimit-remaining');
  if (rem !== null && rem !== '') {
    const parsed = Number(rem);
    if (Number.isFinite(parsed) && parsed >= 0) rateLimit.remaining = parsed;
  }
  const reset = headerGet(response, 'x-ratelimit-reset');
  if (reset !== null && reset !== '') rateLimit.resetAt = reset;
}

function cancelBodyQuietly(response) {
  try {
    const res = response?.body?.cancel?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {
    // Ignore cancellation issues on minimal mocks.
  }
}

function raceWithSignal(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) {
    try {
      onAbort?.();
    } catch {
      // Ignore cleanup errors.
    }
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      try {
        onAbort?.();
      } catch {
        // Ignore cleanup errors.
      }
      reject(makeAbortError());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function createRequestSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
  };
  return { signal: controller.signal, didTimeout: () => timedOut, cleanup };
}

function expectedEndpointPath({ baseRepo, endpointKind, headSha, runId }) {
  const repoLower = String(baseRepo || '').toLowerCase();
  const shaLower = String(headSha || '').toLowerCase();
  if (endpointKind === 'check-runs') return `/repos/${repoLower}/commits/${shaLower}/check-runs`;
  if (endpointKind === 'status') return `/repos/${repoLower}/commits/${shaLower}/status`;
  if (endpointKind === 'jobs') return `/repos/${repoLower}/actions/runs/${runId}/jobs`;
  return null;
}

// Strictly validate Link: rel="next" against https://api.github.com, exact repo, SHA/runId, endpoint, and cycle check.
export function parseNextCiLink(linkHeader, { baseRepo, endpointKind, headSha, runId }, visitedUrls) {
  if (typeof linkHeader !== 'string' || !linkHeader) {
    return { hasNext: false, url: null, invalid: false, rejectedUrl: null };
  }
  const expected = expectedEndpointPath({ baseRepo, endpointKind, headSha, runId });
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i);
    if (!match) continue;
    const raw = match[1].trim();
    if (!raw || CONTROL_CHAR_RE.test(raw)) {
      return { hasNext: true, url: null, invalid: true, rejectedUrl: raw };
    }
    let nextUrl;
    try {
      nextUrl = new URL(raw);
    } catch {
      return { hasNext: true, url: null, invalid: true, rejectedUrl: raw };
    }
    if (
      nextUrl.protocol !== 'https:' ||
      nextUrl.hostname.toLowerCase() !== 'api.github.com' ||
      nextUrl.username ||
      nextUrl.password ||
      nextUrl.port
    ) {
      return { hasNext: true, url: null, invalid: true, rejectedUrl: raw };
    }
    const normalizedPath = nextUrl.pathname.replace(/\/+$/, '').toLowerCase();
    if (!expected || normalizedPath !== expected) {
      return { hasNext: true, url: null, invalid: true, rejectedUrl: raw };
    }
    const canonical = nextUrl.toString();
    if (visitedUrls && visitedUrls.has(canonical)) {
      return { hasNext: true, url: null, invalid: true, rejectedUrl: canonical };
    }
    return { hasNext: true, url: canonical, invalid: false, rejectedUrl: null };
  }
  return { hasNext: false, url: null, invalid: false, rejectedUrl: null };
}

function parseRepoFromApiUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'api.github.com') return null;
    if (url.username || url.password || url.port) return null;
    const m = /^\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\//i.exec(url.pathname);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

export function extractActionsRunId(cr, baseRepo) {
  const repoLower = String(baseRepo || '').toLowerCase();
  for (const candidate of [cr?.details_url, cr?.html_url]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    let url;
    try {
      url = new URL(candidate.trim());
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
    const host = url.hostname.toLowerCase();
    let match = null;
    if (host === 'github.com') {
      match = /^\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/actions\/runs\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
    } else if (host === 'api.github.com') {
      match = /^\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/actions\/runs\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
    }
    if (match && match[1].toLowerCase() === repoLower) {
      return match[2];
    }
  }
  return null;
}

// Cross-check job.check_run_url against baseRepo, check_run.id, and check_run.url when present.
export function verifyJobCheckRunUrl(job, cr, baseRepo) {
  const raw = typeof job?.check_run_url === 'string' ? job.check_run_url.trim() : '';
  if (!raw) return { ok: true };
  if (CONTROL_CHAR_RE.test(raw)) return { ok: false, reason: 'check_run_url_mismatch' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'check_run_url_mismatch' };
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname.toLowerCase() !== 'api.github.com' ||
    url.username ||
    url.password ||
    url.port
  ) {
    return { ok: false, reason: 'check_run_url_mismatch' };
  }
  const m = /^\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/check-runs\/([1-9]\d*)\/?$/i.exec(url.pathname);
  if (!m) return { ok: false, reason: 'check_run_url_mismatch' };
  if (m[1].toLowerCase() !== String(baseRepo || '').toLowerCase()) {
    return { ok: false, reason: 'check_run_url_mismatch' };
  }
  if (String(m[2]) !== String(cr?.id)) {
    return { ok: false, reason: 'check_run_url_mismatch' };
  }
  if (typeof cr?.url === 'string' && cr.url.trim()) {
    try {
      const crUrl = new URL(cr.url.trim());
      if (
        crUrl.protocol !== 'https:' ||
        crUrl.hostname.toLowerCase() !== 'api.github.com' ||
        crUrl.pathname.replace(/\/+$/, '').toLowerCase() !== url.pathname.replace(/\/+$/, '').toLowerCase()
      ) {
        return { ok: false, reason: 'check_run_url_mismatch' };
      }
    } catch {
      return { ok: false, reason: 'check_run_url_mismatch' };
    }
  }
  return { ok: true };
}

function classifyCheckRun(cr) {
  const status = typeof cr?.status === 'string' ? cr.status.toLowerCase() : '';
  const conclusion = typeof cr?.conclusion === 'string' ? cr.conclusion.toLowerCase() : '';
  if (PENDING_STATUSES.has(status)) return 'pending';
  if (status === 'completed') {
    if (conclusion === 'success') return 'passed';
    if (FAILED_CONCLUSIONS.has(conclusion)) return 'failed';
    if (SKIPPED_CONCLUSIONS.has(conclusion)) return 'skipped';
    if (CANCELLED_CONCLUSIONS.has(conclusion)) return 'cancelled';
    return 'unknown';
  }
  return 'unknown';
}

function classifyCommitStatus(st) {
  const state = typeof st?.state === 'string' ? st.state.toLowerCase() : '';
  if (state === 'success') return 'passed';
  if (state === 'failure' || state === 'error') return 'failed';
  if (state === 'pending') return 'pending';
  return 'unknown';
}

function stateSeverity(state) {
  if (state === 'sha_mismatch') return 6;
  if (state === 'failed') return 5;
  if (state === 'pending') return 4;
  if (state === 'cancelled') return 3;
  if (state === 'unknown') return 2;
  if (state === 'skipped') return 1;
  return 0;
}

function parseIsoMs(val) {
  if (typeof val !== 'string' || !val.trim()) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function appKeyOf(cr) {
  if (cr?.app?.id != null && String(cr.app.id).trim() !== '') return `id:${cr.app.id}`;
  if (typeof cr?.app?.slug === 'string' && cr.app.slug.trim()) return `slug:${cr.app.slug.trim().toLowerCase()}`;
  return '';
}

function isGitHubActionsApp(cr) {
  const slug = typeof cr?.app?.slug === 'string' ? cr.app.slug.trim().toLowerCase() : '';
  return slug === 'github-actions' || cr?.app?.id === 15368;
}

async function fetchCiPage(url, { fetcher, signal, timeoutMs, rateLimit }) {
  if (signal?.aborted) throw makeAbortError();
  const req = createRequestSignal(signal, timeoutMs);
  let response;
  try {
    response = await raceWithSignal(
      fetcher(url, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        signal: req.signal,
        headers: { Accept: 'application/vnd.github+json' },
      }),
      req.signal,
    );
    if (signal?.aborted) {
      cancelBodyQuietly(response);
      throw makeAbortError();
    }
    if (req.didTimeout()) {
      cancelBodyQuietly(response);
      return { ok: false, errorCode: 'timeout', httpStatus: null };
    }
    updateRateLimitState(rateLimit, response);

    if (response.status === 429) {
      cancelBodyQuietly(response);
      return {
        ok: false,
        errorCode: 'rate_limited',
        httpStatus: 429,
        resetAt: headerGet(response, 'x-ratelimit-reset') || rateLimit?.resetAt || null,
      };
    }
    if (response.status === 403) {
      const remaining = headerGet(response, 'x-ratelimit-remaining');
      let isRateLimited = remaining === '0';
      if (!isRateLimited) {
        try {
          const cloned = response.clone();
          const txt = await raceWithSignal(cloned.text(), req.signal, () => cancelBodyQuietly(cloned));
          if (/rate limit/i.test(txt)) isRateLimited = true;
        } catch (err) {
          if (signal?.aborted || isAbortLike(err)) throw makeAbortError();
          if (req.didTimeout()) return { ok: false, errorCode: 'timeout', httpStatus: null };
        }
      }
      cancelBodyQuietly(response);
      return {
        ok: false,
        errorCode: isRateLimited ? 'rate_limited' : 'forbidden',
        httpStatus: 403,
        resetAt: isRateLimited ? headerGet(response, 'x-ratelimit-reset') || rateLimit?.resetAt || null : null,
      };
    }
    if (!response.ok) {
      cancelBodyQuietly(response);
      return { ok: false, errorCode: `http_${response.status}`, httpStatus: response.status };
    }
    let data;
    try {
      data = await raceWithSignal(response.json(), req.signal, () => cancelBodyQuietly(response));
    } catch (err) {
      if (signal?.aborted || isAbortLike(err)) throw makeAbortError();
      if (req.didTimeout()) return { ok: false, errorCode: 'timeout', httpStatus: null };
      return { ok: false, errorCode: 'invalid_json', httpStatus: response.status };
    }
    return { ok: true, data, linkHeader: headerGet(response, 'link') };
  } catch (err) {
    cancelBodyQuietly(response);
    if (signal?.aborted || isAbortLike(err)) {
      if (req.didTimeout() && !signal?.aborted) return { ok: false, errorCode: 'timeout', httpStatus: null };
      throw makeAbortError();
    }
    if (req.didTimeout()) return { ok: false, errorCode: 'timeout', httpStatus: null };
    return { ok: false, errorCode: 'network_error', httpStatus: null };
  } finally {
    req.cleanup();
  }
}

async function fetchPaginatedIdEndpoint({
  baseRepo,
  headSha,
  endpointKind,
  runId = null,
  listField,
  startUrl,
  fetcher,
  signal,
  timeoutMs,
  rateLimit,
  minReserve,
}) {
  const uniqueById = new Map();
  const unidentifiedRows = [];
  const duplicateIds = [];
  const anomalies = [];
  const visitedUrls = new Set();
  let missingIdCount = 0;
  let rawRowCount = 0;
  let expectedTotalCount = null;
  let pages = 0;
  let nextUrl = startUrl;
  let hitPageCap = false;
  let error = null;

  while (nextUrl && pages < MAX_CI_PAGES) {
    if (rateLimit && rateLimit.remaining !== null && rateLimit.remaining <= minReserve) {
      anomalies.push('rate_limit_reserved');
      break;
    }
    visitedUrls.add(nextUrl);
    pages += 1;

    const pageRes = await fetchCiPage(nextUrl, { fetcher, signal, timeoutMs, rateLimit });
    if (!pageRes.ok) {
      error = { code: pageRes.errorCode, httpStatus: pageRes.httpStatus, resetAt: pageRes.resetAt || null };
      anomalies.push(pageRes.errorCode === 'rate_limited' ? 'rate_limited' : `${endpointKind}_fetch_failed`);
      break;
    }

    const data = pageRes.data;
    const rows = data?.[listField];
    if (!Array.isArray(rows)) {
      error = { code: 'invalid_json', httpStatus: 200 };
      anomalies.push('invalid_payload');
      break;
    }

    if (data.total_count === undefined || data.total_count === null) {
      anomalies.push('missing_total_count');
    } else if (typeof data.total_count !== 'number' || !Number.isInteger(data.total_count) || data.total_count < 0) {
      anomalies.push('invalid_total_count');
    } else if (expectedTotalCount === null) {
      expectedTotalCount = data.total_count;
    } else if (data.total_count !== expectedTotalCount) {
      anomalies.push('total_count_changed');
    }

    for (const row of rows) {
      rawRowCount += 1;
      const id = row?.id;
      if (id === undefined || id === null || id === '') {
        missingIdCount += 1;
        unidentifiedRows.push(row);
        continue;
      }
      const key = String(id);
      if (uniqueById.has(key)) {
        duplicateIds.push(key);
        // Never allow a duplicate success row to overwrite a known failure or pending row.
        const existing = uniqueById.get(key);
        const existingSev = stateSeverity(classifyCheckRun(existing));
        const incomingSev = stateSeverity(classifyCheckRun(row));
        if (incomingSev > existingSev) uniqueById.set(key, row);
      } else {
        uniqueById.set(key, row);
      }
    }

    const nextInfo = parseNextCiLink(
      pageRes.linkHeader,
      { baseRepo, endpointKind, headSha, runId },
      visitedUrls,
    );
    if (nextInfo.invalid) {
      anomalies.push('invalid_next_link');
      nextUrl = null;
      break;
    }
    if (nextInfo.hasNext && pages >= MAX_CI_PAGES) {
      hitPageCap = true;
      anomalies.push('hit_page_cap');
      nextUrl = null;
      break;
    }
    nextUrl = nextInfo.url;
  }

  if (!error && expectedTotalCount === null) anomalies.push('missing_total_count');
  if (duplicateIds.length > 0) anomalies.push('duplicate_id');
  if (missingIdCount > 0) anomalies.push('missing_id');
  if (expectedTotalCount !== null && uniqueById.size !== expectedTotalCount) {
    anomalies.push('unique_count_mismatch');
  }

  const uniqueAnomalies = [...new Set(anomalies)];
  return {
    endpointKind,
    runId,
    rows: [...uniqueById.values()],
    unidentifiedRows,
    uniqueById,
    rawRowCount,
    uniqueCount: uniqueById.size,
    expectedTotalCount,
    duplicateIds: [...new Set(duplicateIds)],
    missingIdCount,
    hitPageCap,
    pages,
    error,
    anomalies: uniqueAnomalies,
    complete: !error && uniqueAnomalies.length === 0,
  };
}

export async function fetchCheckRunsPages(
  baseRepo,
  headSha,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_CI_TIMEOUT_MS, rateLimit = null, minReserve = MIN_REVERIFY_RESERVE } = {},
) {
  const startUrl = `https://api.github.com/repos/${baseRepo}/commits/${headSha}/check-runs?filter=all&per_page=100&page=1`;
  return fetchPaginatedIdEndpoint({
    baseRepo,
    headSha,
    endpointKind: 'check-runs',
    listField: 'check_runs',
    startUrl,
    fetcher,
    signal,
    timeoutMs,
    rateLimit,
    minReserve,
  });
}

export async function fetchRunJobsPages(
  baseRepo,
  headSha,
  runId,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_CI_TIMEOUT_MS, rateLimit = null, minReserve = MIN_REVERIFY_RESERVE } = {},
) {
  const startUrl = `https://api.github.com/repos/${baseRepo}/actions/runs/${runId}/jobs?filter=all&per_page=100&page=1`;
  return fetchPaginatedIdEndpoint({
    baseRepo,
    headSha,
    endpointKind: 'jobs',
    runId: String(runId),
    listField: 'jobs',
    startUrl,
    fetcher,
    signal,
    timeoutMs,
    rateLimit,
    minReserve,
  });
}

export async function fetchCommitStatusPages(
  baseRepo,
  headSha,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_CI_TIMEOUT_MS, rateLimit = null, minReserve = MIN_REVERIFY_RESERVE } = {},
) {
  const uniqueByContext = new Map();
  const unidentifiedStatuses = [];
  const duplicateContexts = [];
  const shaMismatchItems = [];
  const anomalies = [];
  const visitedUrls = new Set();
  const repoLower = String(baseRepo || '').toLowerCase();
  const shaLower = String(headSha || '').toLowerCase();

  let rawRowCount = 0;
  let expectedTotalCount = null;
  let pages = 0;
  let nextUrl = `https://api.github.com/repos/${baseRepo}/commits/${headSha}/status?per_page=100&page=1`;
  let hitPageCap = false;
  let error = null;

  while (nextUrl && pages < MAX_CI_PAGES) {
    if (rateLimit && rateLimit.remaining !== null && rateLimit.remaining <= minReserve) {
      anomalies.push('rate_limit_reserved');
      break;
    }
    visitedUrls.add(nextUrl);
    pages += 1;

    const pageRes = await fetchCiPage(nextUrl, { fetcher, signal, timeoutMs, rateLimit });
    if (!pageRes.ok) {
      error = { code: pageRes.errorCode, httpStatus: pageRes.httpStatus, resetAt: pageRes.resetAt || null };
      anomalies.push(pageRes.errorCode === 'rate_limited' ? 'rate_limited' : 'status_fetch_failed');
      break;
    }

    const data = pageRes.data;
    const rows = data?.statuses;
    if (!Array.isArray(rows)) {
      error = { code: 'invalid_json', httpStatus: 200 };
      anomalies.push('invalid_payload');
      break;
    }

    const pageSha = typeof data.sha === 'string' ? data.sha.trim().toLowerCase() : '';
    const pageRepo = typeof data.repository?.full_name === 'string' ? data.repository.full_name.trim().toLowerCase() : '';
    const pageShaMismatch = !SHA40_RE.test(pageSha) || pageSha !== shaLower;
    const pageRepoMismatch = Boolean(pageRepo && pageRepo !== repoLower);

    if (data.total_count === undefined || data.total_count === null) {
      anomalies.push('missing_total_count');
    } else if (typeof data.total_count !== 'number' || !Number.isInteger(data.total_count) || data.total_count < 0) {
      anomalies.push('invalid_total_count');
    } else if (expectedTotalCount === null) {
      expectedTotalCount = data.total_count;
    } else if (data.total_count !== expectedTotalCount) {
      anomalies.push('total_count_changed');
    }

    for (const st of rows) {
      rawRowCount += 1;
      const context = typeof st?.context === 'string' && st.context.trim() ? st.context.trim() : '';
      const normalizedState = classifyCommitStatus(st);
      if (!context) {
        anomalies.push('missing_status_context');
        if (pageShaMismatch || pageRepoMismatch) {
          shaMismatchItems.push({
            kind: 'status',
            name: '(missing context)',
            state: normalizedState,
            expectedSha: shaLower,
            actualSha: pageSha || '(missing)',
            expectedRepo: baseRepo,
            actualRepo: data.repository?.full_name || '(missing)',
          });
        } else {
          unidentifiedStatuses.push({
            context: '(missing context)',
            unidentified: true,
            state: normalizedState,
            rawState: st?.state || '',
            description: typeof st?.description === 'string' ? st.description.slice(0, 240) : '',
            targetUrl: typeof st?.target_url === 'string' ? st.target_url : '',
            updatedAt: st?.updated_at || st?.created_at || null,
            historyMode: 'latest_per_context_only',
            sha: pageSha || null,
            repository: data.repository?.full_name || null,
          });
        }
        continue;
      }
      const entry = {
        context,
        state: normalizedState,
        rawState: st?.state || '',
        description: typeof st?.description === 'string' ? st.description.slice(0, 240) : '',
        targetUrl: typeof st?.target_url === 'string' ? st.target_url : '',
        updatedAt: st?.updated_at || st?.created_at || null,
        historyMode: 'latest_per_context_only',
        sha: pageSha || null,
        repository: data.repository?.full_name || null,
      };
      if (pageShaMismatch || pageRepoMismatch) {
        shaMismatchItems.push({
          kind: 'status',
          name: context,
          state: normalizedState,
          expectedSha: shaLower,
          actualSha: pageSha || '(missing)',
          expectedRepo: baseRepo,
          actualRepo: data.repository?.full_name || '(missing)',
        });
        continue;
      }
      if (uniqueByContext.has(context)) {
        duplicateContexts.push(context);
        const existing = uniqueByContext.get(context);
        // Never allow duplicate success to overwrite a known failure or pending status.
        if (stateSeverity(entry.state) > stateSeverity(existing.state)) {
          uniqueByContext.set(context, entry);
        }
      } else {
        uniqueByContext.set(context, entry);
      }
    }

    if (pageShaMismatch || pageRepoMismatch) {
      if (rows.length === 0) {
        shaMismatchItems.push({
          kind: 'status',
          name: 'commit-status',
          state: 'unknown',
          expectedSha: shaLower,
          actualSha: pageSha || '(missing)',
          expectedRepo: baseRepo,
          actualRepo: data.repository?.full_name || '(missing)',
        });
      }
      anomalies.push(pageRepoMismatch ? 'repo_mismatch' : 'sha_mismatch');
    }

    const nextInfo = parseNextCiLink(
      pageRes.linkHeader,
      { baseRepo, endpointKind: 'status', headSha },
      visitedUrls,
    );
    if (nextInfo.invalid) {
      anomalies.push('invalid_next_link');
      nextUrl = null;
      break;
    }
    if (nextInfo.hasNext && pages >= MAX_CI_PAGES) {
      hitPageCap = true;
      anomalies.push('hit_page_cap');
      nextUrl = null;
      break;
    }
    nextUrl = nextInfo.url;
  }

  if (!error && expectedTotalCount === null) anomalies.push('missing_total_count');
  if (duplicateContexts.length > 0) anomalies.push('duplicate_status_context');
  if (expectedTotalCount !== null && uniqueByContext.size !== expectedTotalCount) {
    anomalies.push('unique_count_mismatch');
  }

  const uniqueAnomalies = [...new Set(anomalies)];
  return {
    endpointKind: 'status',
    statuses: [...uniqueByContext.values(), ...unidentifiedStatuses],
    shaMismatchItems,
    rawRowCount,
    uniqueCount: uniqueByContext.size,
    expectedTotalCount,
    duplicateContexts: [...new Set(duplicateContexts)],
    hitPageCap,
    pages,
    error,
    anomalies: uniqueAnomalies,
    complete: !error && uniqueAnomalies.length === 0,
    historyMode: 'latest_per_context_only',
  };
}

function verifyChainRerunProof(chain, { baseRepo, headSha, checkRunsComplete, jobsRes }) {
  // Condition (v): check-runs pagination must be complete with zero anomalies.
  if (!checkRunsComplete) {
    return { ok: false, reason: 'pagination_incomplete' };
  }
  const first = chain[0];
  if (!isGitHubActionsApp(first.raw)) {
    return { ok: false, reason: 'non_actions_app' };
  }
  if (!jobsRes) {
    return { ok: false, reason: 'jobs_not_fetched' };
  }
  if (jobsRes.skippedReason) {
    return { ok: false, reason: jobsRes.skippedReason };
  }
  if (!jobsRes.complete) {
    return { ok: false, reason: jobsRes.error ? 'jobs_fetch_failed' : 'pagination_incomplete' };
  }

  const headLower = String(headSha || '').toLowerCase();
  const jobsById = jobsRes.uniqueById instanceof Map
    ? jobsRes.uniqueById
    : new Map((jobsRes.rows || []).map((j) => [String(j.id), j]));

  // Count jobs per (run_attempt, name) across ALL jobs returned for this run.
  const attemptNameCounts = new Map();
  for (const job of jobsById.values()) {
    const attempt = job?.run_attempt;
    if (!Number.isInteger(attempt) || attempt < 1 || typeof job?.name !== 'string') continue;
    const key = `${attempt}\0${job.name}`;
    attemptNameCounts.set(key, (attemptNameCounts.get(key) || 0) + 1);
  }

  const annotated = [];
  for (const item of chain) {
    const cr = item.raw;
    const job = jobsById.get(String(cr.id));
    if (!job) return { ok: false, reason: 'missing_job_evidence' };
    const jobSha = typeof job.head_sha === 'string' ? job.head_sha.trim().toLowerCase() : '';
    if (!SHA40_RE.test(jobSha) || jobSha !== headLower) {
      return { ok: false, reason: 'job_sha_mismatch' };
    }
    if (job.run_id != null && String(job.run_id) !== String(item.runId)) {
      return { ok: false, reason: 'job_run_id_mismatch' };
    }
    const urlCheck = verifyJobCheckRunUrl(job, cr, baseRepo);
    if (!urlCheck.ok) {
      return { ok: false, reason: urlCheck.reason };
    }
    const attempt = job.run_attempt;
    if (!Number.isInteger(attempt) || attempt < 1) {
      return { ok: false, reason: 'missing_run_attempt' };
    }
    // Condition (iii): strict 1-to-1 bijection by job name within each attempt.
    if (attemptNameCounts.get(`${attempt}\0${cr.name}`) !== 1) {
      return { ok: false, reason: 'multiple_jobs_same_name_in_attempt' };
    }
    annotated.push({ ...item, runAttempt: attempt });
  }

  // Condition (ii) & (iv): strictly increasing id AND run_attempt, sequential non-overlapping OR newest pending.
  for (let i = 1; i < annotated.length; i++) {
    const prev = annotated[i - 1];
    const curr = annotated[i];
    if (!(curr.idNum > prev.idNum)) {
      return { ok: false, reason: 'overlapping_or_out_of_order' };
    }
    if (!(curr.runAttempt > prev.runAttempt)) {
      return { ok: false, reason: 'same_run_attempt' };
    }
    if (curr.state === 'pending') {
      continue;
    }
    const prevEnd = parseIsoMs(prev.completedAt);
    const currStart = parseIsoMs(curr.startedAt);
    if (prev.rawStatus !== 'completed' || prevEnd === null || currStart === null || prevEnd > currStart) {
      return { ok: false, reason: 'overlapping_or_out_of_order' };
    }
  }

  return { ok: true, annotated };
}

function toCheckItem(cr, baseRepo, state, extra = {}) {
  const idNum = Number(cr?.id);
  return {
    id: cr?.id != null ? String(cr.id) : null,
    idNum: Number.isFinite(idNum) ? idNum : NaN,
    name: typeof cr?.name === 'string' && cr.name.trim() ? cr.name.trim() : '(unnamed check)',
    appSlug: typeof cr?.app?.slug === 'string' ? cr.app.slug : '',
    appName: typeof cr?.app?.name === 'string' ? cr.app.name : cr?.app?.slug || '',
    appKey: appKeyOf(cr),
    checkSuiteId: cr?.check_suite?.id != null ? String(cr.check_suite.id) : null,
    runId: extractActionsRunId(cr, baseRepo),
    rawStatus: typeof cr?.status === 'string' ? cr.status.toLowerCase() : '',
    conclusion: typeof cr?.conclusion === 'string' ? cr.conclusion.toLowerCase() : '',
    state,
    startedAt: cr?.started_at || null,
    completedAt: cr?.completed_at || null,
    detailsUrl: typeof cr?.details_url === 'string' ? cr.details_url : typeof cr?.html_url === 'string' ? cr.html_url : '',
    attemptCount: 1,
    attemptTruncated: false,
    rerunVerified: false,
    rerunUnverified: false,
    rerunUnverifiedReason: null,
    orderUncertain: false,
    history: [],
    raw: cr,
    ...extra,
  };
}

function stripRaw(item) {
  const { raw: _r, idNum: _n, ...rest } = item;
  return rest;
}

function findCandidateRerunRunIds(checkRunRows, baseRepo, headSha) {
  const headLower = String(headSha || '').toLowerCase();
  const groups = new Map();
  for (const cr of checkRunRows || []) {
    const sha = typeof cr?.head_sha === 'string' ? cr.head_sha.trim().toLowerCase() : '';
    if (!SHA40_RE.test(sha) || sha !== headLower) continue;
    const repoFromUrl = parseRepoFromApiUrl(cr?.url);
    if (repoFromUrl && repoFromUrl.toLowerCase() !== String(baseRepo || '').toLowerCase()) continue;
    const appKey = appKeyOf(cr);
    const suiteId = cr?.check_suite?.id != null ? String(cr.check_suite.id) : null;
    const runId = extractActionsRunId(cr, baseRepo);
    if (!appKey || !suiteId || !runId || !isGitHubActionsApp(cr)) continue;
    const name = typeof cr?.name === 'string' ? cr.name.trim() : '';
    const gKey = `${appKey}\0${name}\0${suiteId}\0${runId}`;
    if (!groups.has(gKey)) groups.set(gKey, { runId, count: 0 });
    groups.get(gKey).count += 1;
  }
  const runIds = new Set();
  for (const g of groups.values()) {
    if (g.count >= 2) runIds.add(g.runId);
  }
  return [...runIds].sort();
}

// Pure reconciliation function implementing PLAN v3 §1 & §2 (directly unit-testable).
export function reconcileGitHubCi({
  baseRepo,
  headSha,
  checkRunsResult,
  statusesResult,
  runJobsByRunId = {},
  rerunVerification = null,
}) {
  const repoLower = String(baseRepo || '').toLowerCase();
  const headLower = String(headSha || '').toLowerCase();
  const validSha = SHA40_RE.test(headLower);
  const shaMismatchItems = [];
  const incompleteReasons = new Set();

  if (!validSha) incompleteReasons.add('invalid_head_sha');
  for (const a of checkRunsResult?.anomalies || []) incompleteReasons.add(a);
  for (const a of statusesResult?.anomalies || []) incompleteReasons.add(a);
  for (const m of statusesResult?.shaMismatchItems || []) shaMismatchItems.push(m);

  const validChecks = [];
  for (const cr of checkRunsResult?.rows || []) {
    const crSha = typeof cr?.head_sha === 'string' ? cr.head_sha.trim().toLowerCase() : '';
    const repoFromUrl = parseRepoFromApiUrl(cr?.url);
    const state = classifyCheckRun(cr);
    const shaBad = !SHA40_RE.test(crSha) || crSha !== headLower;
    const repoBad = Boolean(repoFromUrl && repoFromUrl.toLowerCase() !== repoLower);
    if (shaBad || repoBad) {
      shaMismatchItems.push({
        kind: 'check_run',
        id: cr?.id != null ? String(cr.id) : null,
        name: typeof cr?.name === 'string' ? cr.name : '(unnamed check)',
        state,
        expectedSha: headLower,
        actualSha: crSha || '(missing)',
        expectedRepo: baseRepo,
        actualRepo: repoFromUrl || '(missing)',
      });
      continue;
    }
    validChecks.push(toCheckItem(cr, baseRepo, state));
  }

  // Group strictly by (appKey, name, non-null check_suite.id, runId).
  // Items missing appKey or check_suite.id are isolated and checked for name collisions.
  const grouped = new Map();
  const appNameCounts = new Map();
  for (const item of validChecks) {
    if (item.appKey) {
      const nk = `${item.appKey}\0${item.name}`;
      appNameCounts.set(nk, (appNameCounts.get(nk) || 0) + 1);
    }
    if (!item.appKey || !item.checkSuiteId) {
      const isoKey = `iso:${item.id ?? Math.random()}`;
      grouped.set(isoKey, [item]);
      continue;
    }
    const gKey = `${item.appKey}\0${item.name}\0${item.checkSuiteId}\0${item.runId || 'none'}`;
    if (!grouped.has(gKey)) grouped.set(gKey, []);
    grouped.get(gKey).push(item);
  }

  const finalCheckRuns = [];
  const unverifiedReruns = [];

  for (const list of grouped.values()) {
    if (list.length === 1) {
      const only = list[0];
      const dupMissingSuite =
        only.appKey && !only.checkSuiteId && (appNameCounts.get(`${only.appKey}\0${only.name}`) || 0) > 1;
      if (dupMissingSuite) {
        only.rerunUnverified = true;
        only.rerunUnverifiedReason = 'missing_check_suite_id';
        unverifiedReruns.push({
          name: only.name,
          suiteId: null,
          runId: only.runId,
          reason: 'missing_check_suite_id',
        });
      }
      finalCheckRuns.push(stripRaw(only));
      continue;
    }

    // Sort chronologically by GitHub check_run id ascending (fallback started_at).
    const sorted = [...list].sort((a, b) => {
      if (Number.isFinite(a.idNum) && Number.isFinite(b.idNum) && a.idNum !== b.idNum) {
        return a.idNum - b.idNum;
      }
      const sa = parseIsoMs(a.startedAt) ?? 0;
      const sb = parseIsoMs(b.startedAt) ?? 0;
      return sa - sb;
    });

    const first = sorted[0];
    let proof;
    if (!first.runId) {
      proof = { ok: false, reason: 'missing_run_id' };
      // Check explicit timestamp overlap so UI gives clearest warning for ca 1b.
      for (let i = 1; i < sorted.length; i++) {
        const prevEnd = parseIsoMs(sorted[i - 1].completedAt);
        const currStart = parseIsoMs(sorted[i].startedAt);
        if (sorted[i].state !== 'pending' && (prevEnd === null || currStart === null || prevEnd > currStart)) {
          proof = { ok: false, reason: 'overlapping_or_out_of_order' };
          break;
        }
      }
    } else {
      const jobsRes = runJobsByRunId?.[first.runId] || null;
      proof = verifyChainRerunProof(sorted, {
        baseRepo,
        headSha: headLower,
        checkRunsComplete: Boolean(checkRunsResult?.complete),
        jobsRes,
      });
    }

    if (proof.ok) {
      const annotated = proof.annotated;
      const latest = annotated[annotated.length - 1];
      const history = annotated.slice(0, -1).map((h) => ({
        id: h.id,
        state: h.state,
        conclusion: h.conclusion,
        rawStatus: h.rawStatus,
        runAttempt: h.runAttempt,
        startedAt: h.startedAt,
        completedAt: h.completedAt,
      }));
      finalCheckRuns.push(
        stripRaw({
          ...latest,
          runAttempt: latest.runAttempt,
          attemptCount: annotated.length,
          attemptTruncated: Boolean(checkRunsResult?.hitPageCap),
          rerunVerified: true,
          rerunUnverified: false,
          rerunUnverifiedReason: null,
          history,
        }),
      );
    } else {
      // Fail-closed: keep every item separate, preserve all failures/pending, block ready!
      const orderUncertain = proof.reason === 'overlapping_or_out_of_order';
      for (const item of sorted) {
        finalCheckRuns.push(
          stripRaw({
            ...item,
            rerunVerified: false,
            rerunUnverified: true,
            rerunUnverifiedReason: proof.reason,
            orderUncertain,
          }),
        );
      }
      unverifiedReruns.push({
        name: first.name,
        suiteId: first.checkSuiteId,
        runId: first.runId,
        reason: proof.reason,
      });
    }
  }

  // Retain check runs missing id as unidentified items so failures are never dropped.
  for (const cr of checkRunsResult?.unidentifiedRows || []) {
    const crSha = typeof cr?.head_sha === 'string' ? cr.head_sha.trim().toLowerCase() : '';
    const repoFromUrl = parseRepoFromApiUrl(cr?.url);
    const state = classifyCheckRun(cr);
    const shaBad = !SHA40_RE.test(crSha) || crSha !== headLower;
    const repoBad = Boolean(repoFromUrl && repoFromUrl.toLowerCase() !== repoLower);
    if (shaBad || repoBad) {
      shaMismatchItems.push({
        kind: 'check_run',
        id: null,
        name: typeof cr?.name === 'string' && cr.name.trim() ? cr.name.trim() : '(unnamed check)',
        state,
        expectedSha: headLower,
        actualSha: crSha || '(missing)',
        expectedRepo: baseRepo,
        actualRepo: repoFromUrl || '(missing)',
      });
      continue;
    }
    finalCheckRuns.push(
      stripRaw(
        toCheckItem(cr, baseRepo, state, {
          id: null,
          unidentified: true,
          rerunUnverified: true,
          rerunUnverifiedReason: 'missing_id',
        }),
      ),
    );
  }

  const statuses = Array.isArray(statusesResult?.statuses) ? statusesResult.statuses : [];

  const counts = {
    passed: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
    cancelled: 0,
    unknown: 0,
    shaMismatch: shaMismatchItems.length,
  };
  for (const c of finalCheckRuns) {
    if (Object.hasOwn(counts, c.state)) counts[c.state] += 1;
    else counts.unknown += 1;
  }
  for (const s of statuses) {
    if (Object.hasOwn(counts, s.state)) counts[s.state] += 1;
    else counts.unknown += 1;
  }

  const totalObservedItems = finalCheckRuns.length + statuses.length;
  const reasons = [...incompleteReasons];
  if (shaMismatchItems.length > 0 && !reasons.includes('sha_mismatch')) reasons.push('sha_mismatch');

  // Rollup priority strictly following PLAN v3 §2.4:
  // sha_mismatch -> failed (keeping incompleteReasons visible!) -> incomplete -> pending -> missing -> passed_with_skipped -> passed.
  let rollup;
  if (shaMismatchItems.length > 0) {
    rollup = 'sha_mismatch';
  } else if (counts.failed > 0) {
    rollup = 'failed';
  } else if (reasons.length > 0 || unverifiedReruns.length > 0 || counts.cancelled > 0 || counts.unknown > 0) {
    rollup = 'incomplete';
  } else if (counts.pending > 0) {
    rollup = 'pending';
  } else if (totalObservedItems === 0) {
    rollup = 'missing';
  } else if (counts.skipped > 0) {
    rollup = 'passed_with_skipped';
  } else {
    rollup = 'passed';
  }

  return {
    baseRepo,
    headSha: headLower,
    rollup,
    blocksReady: rollup !== 'passed',
    counts,
    checkRuns: finalCheckRuns,
    statuses,
    shaMismatchItems,
    unverifiedReruns,
    incompleteReasons: reasons,
    statusHistoryMode: 'latest_per_context_only',
    pagination: {
      checkRuns: {
        rawRowCount: checkRunsResult?.rawRowCount ?? 0,
        uniqueCount: checkRunsResult?.uniqueCount ?? 0,
        expectedTotalCount: checkRunsResult?.expectedTotalCount ?? null,
        duplicateIds: checkRunsResult?.duplicateIds || [],
        missingIdCount: checkRunsResult?.missingIdCount ?? 0,
        hitPageCap: Boolean(checkRunsResult?.hitPageCap),
        pages: checkRunsResult?.pages ?? 0,
        error: checkRunsResult?.error || null,
        anomalies: checkRunsResult?.anomalies || [],
      },
      statuses: {
        rawRowCount: statusesResult?.rawRowCount ?? 0,
        uniqueCount: statusesResult?.uniqueCount ?? 0,
        expectedTotalCount: statusesResult?.expectedTotalCount ?? null,
        duplicateContexts: statusesResult?.duplicateContexts || [],
        hitPageCap: Boolean(statusesResult?.hitPageCap),
        pages: statusesResult?.pages ?? 0,
        error: statusesResult?.error || null,
        anomalies: statusesResult?.anomalies || [],
      },
    },
    rerunVerification: rerunVerification || {
      attemptedRuns: 0,
      maxRuns: MAX_RERUN_VERIFY_RUNS,
      skippedRuns: [],
      budgetExhausted: false,
      budgetReason: null,
    },
  };
}

// Fetch public GitHub CI (check-runs?filter=all, status, conditional actions/runs/{runId}/jobs?filter=all).
export async function fetchPublicGitHubCi(
  baseRepo,
  headSha,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_CI_TIMEOUT_MS, rateLimit = null } = {},
) {
  const checkRunsResult = await fetchCheckRunsPages(baseRepo, headSha, {
    fetcher,
    signal,
    timeoutMs,
    rateLimit,
    minReserve: MIN_REVERIFY_RESERVE,
  });

  const statusesResult = await fetchCommitStatusPages(baseRepo, headSha, {
    fetcher,
    signal,
    timeoutMs,
    rateLimit,
    minReserve: MIN_REVERIFY_RESERVE,
  });

  // Conditionally verify rerun evidence via /actions/runs/{runId}/jobs ONLY when needed
  // and while preserving quota for final T5 HEAD re-verification.
  const runJobsByRunId = {};
  const skippedRuns = [];
  let attemptedRuns = 0;
  let budgetExhausted = false;
  let budgetReason = null;

  if (checkRunsResult.complete) {
    const candidateRunIds = findCandidateRerunRunIds(checkRunsResult.rows, baseRepo, headSha);
    for (const runId of candidateRunIds) {
      if (attemptedRuns >= MAX_RERUN_VERIFY_RUNS) {
        budgetExhausted = true;
        budgetReason = 'rerun_verify_run_cap';
        skippedRuns.push({ runId, reason: 'rerun_verify_run_cap' });
        runJobsByRunId[runId] = { complete: false, skippedReason: 'rerun_verify_run_cap' };
        continue;
      }
      if (rateLimit && rateLimit.remaining !== null && rateLimit.remaining <= MIN_RERUN_VERIFY_RESERVE) {
        budgetExhausted = true;
        budgetReason = 'rate_limit_reserved_for_reverify';
        skippedRuns.push({ runId, reason: 'rate_limit_reserved_for_reverify' });
        runJobsByRunId[runId] = { complete: false, skippedReason: 'rate_limit_reserved_for_reverify' };
        continue;
      }
      attemptedRuns += 1;
      runJobsByRunId[runId] = await fetchRunJobsPages(baseRepo, headSha, runId, {
        fetcher,
        signal,
        timeoutMs,
        rateLimit,
        minReserve: MIN_RERUN_VERIFY_RESERVE,
      });
    }
  }

  return reconcileGitHubCi({
    baseRepo,
    headSha,
    checkRunsResult,
    statusesResult,
    runJobsByRunId,
    rerunVerification: {
      attemptedRuns,
      maxRuns: MAX_RERUN_VERIFY_RUNS,
      skippedRuns,
      budgetExhausted,
      budgetReason,
    },
  });
}
