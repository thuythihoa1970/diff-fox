// Public read-only GitHub PR reader (browser + Node ESM, zero deps, injectable fetcher).
// Never sends Authorization, cookies, or credentials. Fails closed on missing merge-base
// or failed post-analysis snapshot re-verification (T5).
import { analyze } from './analyze.mjs';
import { fetchPublicGitHubCi } from './github-ci.mjs';
import {
  attachCodeLinksToContext,
  buildGitHubContext,
  extractLinkedIssueRefs,
  fetchLinkedIssues,
  MAX_BODY_BYTES,
  MAX_TITLE_CHARS,
  sanitizeUntrustedText,
} from './github-context.mjs';
import { formatGitHubScopeLine, isGitHubScopeIncomplete, t, normalizeLocale } from './i18n.mjs';
export { formatGitHubScopeLine, isGitHubScopeIncomplete };
import { includeFile, MAX_FILE, MAX_BYTES } from './input.mjs';
import { ignored, normalizeRelativePath, sha256Hex16 } from './shared.mjs';

export const MAX_PR_FILES_PAGES = 30;
export const DEFAULT_MAX_SOURCE_FILES = 150;
export const MAX_FILE_BYTES = MAX_FILE;
export const MAX_SIDE_BYTES = MAX_BYTES;
export const DEFAULT_TIMEOUT_MS = 20000;
export const RAW_CONCURRENCY = 6;

const SHA40_RE = /^[a-f0-9]{40}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PR_PATH_RE = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|changes)?)?\/?$/;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|pdf|zip|gz|tar|tgz|7z|rar|woff2?|ttf|otf|eot|mp[34]|webm|mov|avi|wav|ogg|flac|wasm|bin|exe|dll|so|dylib|class|jar|sqlite3?|db|psd|ai|sketch|fig|parquet)$/i;

export class GitHubPrError extends Error {
  constructor(code, details = {}, message = '') {
    super(message || formatGitHubPrError({ code, details }, 'en'));
    this.name = 'GitHubPrError';
    this.code = code;
    this.details = details;
  }
}

function formatResetTime(resetAt, lang) {
  if (!resetAt) return t(lang, 'ghErr.rate_reset_unknown');
  const ms = Number(resetAt) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return t(lang, 'ghErr.rate_reset_unknown');
  const locale = normalizeLocale(lang) === 'vi' ? 'vi-VN' : 'en-US';
  try {
    return t(lang, 'ghErr.rate_reset_at', { time: new Date(ms).toLocaleTimeString(locale) });
  } catch {
    return t(lang, 'ghErr.rate_reset_at', { time: new Date(ms).toISOString() });
  }
}

function formatSnapshotChanges(details = {}) {
  const parts = [];
  if (details.oldHeadSha && details.newHeadSha && details.oldHeadSha !== details.newHeadSha) {
    parts.push(`HEAD ${details.oldHeadSha.slice(0, 8)} → ${details.newHeadSha.slice(0, 8)}`);
  }
  if (details.oldBaseSha && details.newBaseSha && details.oldBaseSha !== details.newBaseSha) {
    parts.push(`base ${details.oldBaseSha.slice(0, 8)} → ${details.newBaseSha.slice(0, 8)}`);
  }
  if (
    Number.isInteger(details.oldChangedFiles) &&
    Number.isInteger(details.newChangedFiles) &&
    details.oldChangedFiles !== details.newChangedFiles
  ) {
    parts.push(`changed_files ${details.oldChangedFiles} → ${details.newChangedFiles}`);
  }
  return parts.join(', ') || 'HEAD/base mismatch';
}

export function formatGitHubPrError(err, lang = 'en') {
  const code = err?.code || 'unknown';
  const details = err?.details || {};
  switch (code) {
    case 'invalid_url':
      return t(lang, 'ghErr.invalid_url');
    case 'not_found_or_private':
      return t(lang, 'ghErr.not_found_or_private', { status: details.status ?? 404 });
    case 'rate_limited':
      return t(lang, 'ghErr.rate_limited', {
        status: details.status ?? 403,
        resetHint: formatResetTime(details.resetAt, lang),
      });
    case 'network_error':
      return t(lang, 'ghErr.network_error');
    case 'timeout':
      return t(lang, 'ghErr.timeout');
    case 'aborted':
      return t(lang, 'ghErr.aborted');
    case 'merge_base_unavailable':
      return t(lang, 'ghErr.merge_base_unavailable');
    case 'empty_pr':
      return t(lang, 'ghErr.empty_pr');
    case 'http_error':
      return t(lang, 'ghErr.http_error', { status: details.status ?? 'error' });
    case 'invalid_metadata':
      return t(lang, 'ghErr.invalid_metadata');
    case 'snapshot_changed':
      return t(lang, 'ghErr.snapshot_changed', { changes: formatSnapshotChanges(details) });
    case 'reverify_failed': {
      const reason = details.causeCode
        ? formatGitHubPrError({ code: details.causeCode, details: details.causeDetails || {} }, lang)
        : details.reason || t(lang, 'ghErr.network_error');
      return t(lang, 'ghErr.reverify_failed', { reason });
    }
    case 'worker_error':
      return t(lang, 'ghErr.worker_error', { reason: details.reason || 'error' });
    default:
      return t(lang, 'ghErr.unknown');
  }
}

// Strictly offline URL parser: zero network calls.
export function parseGitHubPrUrl(raw) {
  if (typeof raw !== 'string') throw new GitHubPrError('invalid_url');
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) throw new GitHubPrError('invalid_url');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new GitHubPrError('invalid_url');
  }
  if (url.protocol !== 'https:') throw new GitHubPrError('invalid_url');
  if (url.hostname.toLowerCase() !== 'github.com') throw new GitHubPrError('invalid_url');
  if (url.username || url.password || url.port) throw new GitHubPrError('invalid_url');
  const match = PR_PATH_RE.exec(url.pathname);
  if (!match) throw new GitHubPrError('invalid_url');
  const [, owner, repo, numberStr] = match;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new GitHubPrError('invalid_url');
  }
  const number = Number(numberStr);
  if (!Number.isSafeInteger(number) || number < 1) throw new GitHubPrError('invalid_url');
  const fullRepo = `${owner}/${repo}`;
  return {
    owner,
    repo,
    fullRepo,
    number,
    prNumber: String(number),
    canonicalUrl: `https://github.com/${fullRepo}/pull/${number}`,
  };
}

export function describeGitHubPrFetchPlan(parsed, lang = 'en') {
  const target = `${parsed.fullRepo} #${parsed.prNumber}`;
  return {
    target,
    summaryLine: t(lang, 'gh.targetLine', { target }),
    endpoints: [
      `GET https://api.github.com/repos/${parsed.fullRepo}/pulls/${parsed.prNumber}`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/compare/{baseSha}...{headSha}`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/pulls/${parsed.prNumber}/files?per_page=100`,
      `GET https://raw.githubusercontent.com/{repo}/{sha}/{path} (JS/TS only, pinned SHA)`,
      `GET https://api.github.com/repos/{owner}/{repo}/issues/{k} (allowlist from PR title/body, max 5)`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/commits/{headSha}/check-runs?filter=all&per_page=100 (max 10 pages)`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/commits/{headSha}/status?per_page=100 (max 10 pages)`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/actions/runs/{runId}/jobs?filter=all&per_page=100 (only for duplicate job rerun proof, max 3 runs / 10 pages)`,
      `GET https://api.github.com/repos/${parsed.fullRepo}/pulls/${parsed.prNumber} (T5 re-verify after analysis)`,
    ],
    notes: [
      t(lang, 'gh.techItem1'),
      t(lang, 'gh.techItem2'),
      t(lang, 'gh.techItem3'),
      t(lang, 'gh.techItem4'),
    ],
  };
}

export function isSafeRepoPath(path) {
  if (typeof path !== 'string' || !path) return false;
  if (CONTROL_CHAR_RE.test(path)) return false;
  if (path.startsWith('/') || path.includes('\\')) return false;
  const parts = path.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  return true;
}

export function decodeUtf8OrBinary(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return { binary: true, text: '' };
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return { binary: false, text: decoder.decode(bytes) };
  } catch {
    return { binary: true, text: '' };
  }
}

function encodeRepoPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function isAbortError(err) {
  return err?.name === 'AbortError' || err?.code === 'aborted';
}

function createRequestSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onAbort, { once: true });
    }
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

function headerGet(response, name) {
  try {
    if (typeof response?.headers?.get === 'function') return response.headers.get(name);
  } catch {
    // Ignore header access issues on minimal mocks.
  }
  return null;
}

function cancelBodyQuietly(response) {
  try {
    const res = response?.body?.cancel?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {
    // Ignore cancellation errors on already-closed or minimal mock streams.
  }
}

function makeAbortErr() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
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
    return Promise.reject(makeAbortErr());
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
      reject(makeAbortErr());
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

async function detectRateLimit(response, req) {
  if (response.status !== 403 && response.status !== 429) return null;
  const remaining = headerGet(response, 'x-ratelimit-remaining');
  const resetAt = headerGet(response, 'x-ratelimit-reset');
  if (response.status === 429 || remaining === '0') {
    cancelBodyQuietly(response);
    return { status: response.status, resetAt: resetAt || null };
  }
  try {
    const cloned = response.clone();
    const text = await raceWithSignal(cloned.text(), req?.signal, () => cancelBodyQuietly(cloned));
    if (/rate limit/i.test(text)) {
      cancelBodyQuietly(response);
      return { status: response.status, resetAt: resetAt || null };
    }
  } catch (err) {
    if (req?.signal?.aborted || isAbortError(err)) throw err;
    // Ignore clone/body read errors on minimal mocks.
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
  if (reset !== null && reset !== '') {
    rateLimit.resetAt = reset;
  }
}

// Keep timeout timer and caller AbortSignal listener alive through headers AND full body read.
async function withRequest(fetcher, url, { isApi = false, signal, timeoutMs = DEFAULT_TIMEOUT_MS, rateLimit = null } = {}, handler) {
  if (signal?.aborted) throw new GitHubPrError('aborted');
  const req = createRequestSignal(signal, timeoutMs);
  const init = {
    method: 'GET',
    cache: 'no-store',
    credentials: 'omit',
    signal: req.signal,
    ...(isApi ? { headers: { Accept: 'application/vnd.github+json' } } : {}),
  };
  let response;
  try {
    response = await raceWithSignal(fetcher(url, init), req.signal);
    if (signal?.aborted) {
      cancelBodyQuietly(response);
      throw new GitHubPrError('aborted');
    }
    if (req.didTimeout()) {
      cancelBodyQuietly(response);
      throw new GitHubPrError('timeout');
    }
    if (isApi) updateRateLimitState(rateLimit, response);
    return await handler(response, req);
  } catch (err) {
    cancelBodyQuietly(response);
    if (signal?.aborted) throw new GitHubPrError('aborted');
    if (req.didTimeout()) throw new GitHubPrError('timeout');
    if (err instanceof GitHubPrError) throw err;
    if (isAbortError(err)) throw new GitHubPrError('aborted');
    throw new GitHubPrError('network_error', { reason: err?.message || '' });
  } finally {
    req.cleanup();
  }
}

async function readJsonWithSignal(response, req) {
  return raceWithSignal(response.json(), req.signal, () => cancelBodyQuietly(response));
}

function parseNextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i);
    if (!match) continue;
    try {
      const nextUrl = new URL(match[1]);
      if (nextUrl.protocol === 'https:' && nextUrl.hostname.toLowerCase() === 'api.github.com') {
        return nextUrl.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function normalizePrMetadata(pr) {
  const headSha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim().toLowerCase() : '';
  const baseSha = typeof pr?.base?.sha === 'string' ? pr.base.sha.trim().toLowerCase() : '';
  const changedFiles = Number(pr?.changed_files);
  if (!SHA40_RE.test(headSha) || !SHA40_RE.test(baseSha) || !Number.isInteger(changedFiles) || changedFiles < 0) {
    throw new GitHubPrError('invalid_metadata');
  }
  const baseOwner = pr?.base?.repo?.owner?.login || '';
  const baseRepoFullName = pr?.base?.repo?.full_name || '';
  const headOwner = pr?.head?.repo?.owner?.login || pr?.head?.user?.login || '';
  const headRepoFullName = pr?.head?.repo?.full_name || '';
  const baseRef = typeof pr?.base?.ref === 'string' && pr.base.ref.trim() ? pr.base.ref.trim() : 'base';
  const headRef = typeof pr?.head?.ref === 'string' && pr.head.ref.trim() ? pr.head.ref.trim() : 'head';
  const isFork = Boolean(
    !headRepoFullName ||
      (baseRepoFullName && headRepoFullName.toLowerCase() !== baseRepoFullName.toLowerCase()),
  );
  const headLabel =
    typeof pr?.head?.label === 'string' && pr.head.label.trim()
      ? pr.head.label.trim()
      : isFork && headOwner
        ? `${headOwner}:${headRef}`
        : headRef;
  const titleSan = sanitizeUntrustedText(typeof pr?.title === 'string' ? pr.title : '', {
    maxChars: MAX_TITLE_CHARS,
    singleLine: true,
  });
  const bodySan = sanitizeUntrustedText(typeof pr?.body === 'string' ? pr.body : '', {
    maxBytes: MAX_BODY_BYTES,
  });
  return {
    title: titleSan.text,
    body: bodySan.text,
    bodyTruncated: bodySan.truncated || titleSan.truncated,
    untrustedWarnings: [...new Set([...titleSan.warnings, ...bodySan.warnings])],
    baseSha,
    headSha,
    baseRef,
    headRef,
    headLabel,
    baseOwner,
    baseRepoFullName,
    headOwner,
    headRepoFullName,
    forkDeleted: !headRepoFullName,
    isFork,
    changedFiles,
  };
}

async function fetchPrJson(parsed, { fetcher, signal, timeoutMs, rateLimit = null, isReverify = false }) {
  const url = `https://api.github.com/repos/${parsed.fullRepo}/pulls/${parsed.prNumber}`;
  try {
    return await withRequest(fetcher, url, { isApi: true, signal, timeoutMs, rateLimit }, async (response, req) => {
      const limited = await detectRateLimit(response, req);
      if (limited) throw new GitHubPrError('rate_limited', limited);
      if (response.status === 404 || response.status === 403) {
        cancelBodyQuietly(response);
        throw new GitHubPrError('not_found_or_private', { status: response.status });
      }
      if (!response.ok) {
        cancelBodyQuietly(response);
        throw new GitHubPrError('http_error', { status: response.status });
      }
      let data;
      try {
        data = await readJsonWithSignal(response, req);
      } catch (err) {
        if (signal?.aborted || req.didTimeout() || isAbortError(err)) throw err;
        throw new GitHubPrError('invalid_metadata');
      }
      return normalizePrMetadata(data);
    });
  } catch (err) {
    if (err.code === 'aborted') throw err;
    if (isReverify) {
      throw new GitHubPrError('reverify_failed', { causeCode: err.code, causeDetails: err.details });
    }
    throw err;
  }
}

async function resolveMergeBase(parsed, snapshot0, { fetcher, signal, timeoutMs, rateLimit = null }) {
  const candidates = [`${snapshot0.baseSha}...${snapshot0.headSha}`];
  if (snapshot0.isFork && snapshot0.headOwner) {
    candidates.push(`${snapshot0.baseSha}...${snapshot0.headOwner}:${snapshot0.headSha}`);
  }
  for (let i = 0; i < candidates.length; i++) {
    const url = `https://api.github.com/repos/${parsed.fullRepo}/compare/${candidates[i]}`;
    const result = await withRequest(fetcher, url, { isApi: true, signal, timeoutMs, rateLimit }, async (response, req) => {
      const limited = await detectRateLimit(response, req);
      if (limited) throw new GitHubPrError('rate_limited', limited);
      if (response.status === 404 && i + 1 < candidates.length) {
        cancelBodyQuietly(response);
        return null;
      }
      if (!response.ok) {
        cancelBodyQuietly(response);
        throw new GitHubPrError('merge_base_unavailable', { status: response.status });
      }
      let data;
      try {
        data = await readJsonWithSignal(response, req);
      } catch (err) {
        if (signal?.aborted || req.didTimeout() || isAbortError(err)) throw err;
        throw new GitHubPrError('merge_base_unavailable');
      }
      const mergeBaseSha =
        typeof data?.merge_base_commit?.sha === 'string' ? data.merge_base_commit.sha.trim().toLowerCase() : '';
      if (!SHA40_RE.test(mergeBaseSha)) {
        throw new GitHubPrError('merge_base_unavailable');
      }
      const behindBy = Number.isInteger(data?.behind_by) && data.behind_by >= 0 ? data.behind_by : 0;
      return {
        mergeBaseSha,
        baseTipSha: snapshot0.baseSha,
        baseAdvanced: mergeBaseSha !== snapshot0.baseSha,
        behindBy,
      };
    });
    if (result) return result;
  }
  throw new GitHubPrError('merge_base_unavailable');
}

async function fetchPaginatedFiles(parsed, expectedChangedFiles, { fetcher, signal, timeoutMs, rateLimit = null, onProgress }) {
  const uniqueByPath = new Map();
  const duplicatePaths = [];
  let rawRowCount = 0;
  let pages = 0;
  let nextUrl = `https://api.github.com/repos/${parsed.fullRepo}/pulls/${parsed.prNumber}/files?per_page=100&page=1`;
  let hitApiFileCap = false;

  while (nextUrl && pages < MAX_PR_FILES_PAGES) {
    pages += 1;
    const pageInfo = await withRequest(fetcher, nextUrl, { isApi: true, signal, timeoutMs, rateLimit }, async (response, req) => {
      const limited = await detectRateLimit(response, req);
      if (limited) throw new GitHubPrError('rate_limited', limited);
      if (!response.ok) {
        cancelBodyQuietly(response);
        throw new GitHubPrError('http_error', { status: response.status });
      }
      let rows;
      try {
        rows = await readJsonWithSignal(response, req);
      } catch (err) {
        if (signal?.aborted || req.didTimeout() || isAbortError(err)) throw err;
        throw new GitHubPrError('invalid_metadata');
      }
      if (!Array.isArray(rows)) throw new GitHubPrError('invalid_metadata');
      return { rows, linkHeader: headerGet(response, 'link') };
    });
    for (const row of pageInfo.rows) {
      rawRowCount += 1;
      const rawName = typeof row?.filename === 'string' ? row.filename : '';
      const normName = normalizeRelativePath(rawName);
      if (uniqueByPath.has(normName)) {
        duplicatePaths.push(normName);
      } else {
        uniqueByPath.set(normName, row);
      }
    }
    onProgress?.({ stage: 'files', loaded: uniqueByPath.size, expected: expectedChangedFiles, pages });
    const candidateNext = parseNextLink(pageInfo.linkHeader);
    if (candidateNext && pages >= MAX_PR_FILES_PAGES) {
      hitApiFileCap = true;
    }
    nextUrl = candidateNext;
  }

  if (expectedChangedFiles > 3000 && uniqueByPath.size < expectedChangedFiles) {
    hitApiFileCap = true;
  }

  const uniqueFileCount = uniqueByPath.size;
  const duplicateFileCount = duplicatePaths.length;
  const missingFileCount = Math.max(0, expectedChangedFiles - uniqueFileCount);
  const extraFileCount = Math.max(0, uniqueFileCount - expectedChangedFiles);
  const fileCountMismatch = uniqueFileCount !== expectedChangedFiles;

  return {
    uniqueByPath,
    rawRowCount,
    uniqueFileCount,
    duplicatePaths: [...new Set(duplicatePaths)],
    duplicateFileCount,
    expectedChangedFiles,
    missingFileCount,
    extraFileCount,
    fileCountMismatch,
    hitApiFileCap,
    pages,
  };
}

async function fetchRawFile(repoFullName, sha, path, { fetcher, signal, timeoutMs }) {
  const url = `https://raw.githubusercontent.com/${repoFullName}/${sha}/${encodeRepoPath(path)}`;
  return withRequest(fetcher, url, { isApi: false, signal, timeoutMs }, async (response, req) => {
    if (!response.ok) {
      cancelBodyQuietly(response);
      return { ok: false, status: response.status };
    }
    const declaredLen = Number(headerGet(response, 'content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > MAX_FILE_BYTES) {
      cancelBodyQuietly(response);
      return { ok: false, tooLarge: true, size: declaredLen };
    }
    let buf;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      const cancelReader = () => {
        try {
          const p = reader.cancel();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // Ignore stream cancel errors.
        }
      };
      try {
        while (true) {
          let step;
          try {
            step = await raceWithSignal(reader.read(), req.signal, cancelReader);
          } catch (err) {
            if (signal?.aborted || req.didTimeout() || isAbortError(err)) throw err;
            return { ok: false, status: 0 };
          }
          if (step.done) break;
          const value = step.value;
          if (!value || !value.byteLength) continue;
          const chunk =
            value instanceof Uint8Array
              ? value
              : new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength);
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_FILE_BYTES) {
            try {
              await reader.cancel();
            } catch {
              // Ignore stream cancel errors.
            }
            return { ok: false, tooLarge: true, size: totalBytes };
          }
          chunks.push(chunk);
        }
      } finally {
        try {
          reader.releaseLock?.();
        } catch {
          // Ignore lock release errors.
        }
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      buf = combined.buffer;
    } else {
      try {
        buf = await raceWithSignal(response.arrayBuffer(), req.signal, () => cancelBodyQuietly(response));
      } catch (err) {
        if (signal?.aborted || req.didTimeout() || isAbortError(err)) throw err;
        return { ok: false, status: 0 };
      }
      if (buf.byteLength > MAX_FILE_BYTES) {
        return { ok: false, tooLarge: true, size: buf.byteLength };
      }
    }
    const decoded = decodeUtf8OrBinary(buf);
    return { ok: true, size: buf.byteLength, binary: decoded.binary, text: decoded.text };
  });
}

export function buildGitHubIncompleteReasons(github) {
  if (!github) return [];
  const reasons = [];
  if (github.duplicateFileCount > 0) reasons.push('duplicate_page_entries');
  if (github.missingFileCount > 0 || github.extraFileCount > 0 || github.fileCountMismatch) {
    reasons.push('file_count_mismatch');
  }
  if ((github.unverifiedCount ?? github.coverage?.unverified?.length ?? 0) > 0) {
    reasons.push('unverified_files');
  }
  if (github.hitApiFileCap) reasons.push('hit_api_cap');
  if (github.hitSourceFileCap) reasons.push('source_file_cap');
  if (github.reverified !== true) reasons.push('not_reverified');
  return reasons;
}

export async function verifyGitHubPrSnapshot(
  parsed,
  snapshot0,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  if (signal?.aborted) throw new GitHubPrError('aborted');
  const snapshot1 = await fetchPrJson(parsed, { fetcher, signal, timeoutMs, isReverify: true });
  if (signal?.aborted) throw new GitHubPrError('aborted');
  if (
    snapshot1.headSha !== snapshot0.headSha ||
    snapshot1.baseSha !== snapshot0.baseSha ||
    snapshot1.changedFiles !== snapshot0.changedFiles
  ) {
    throw new GitHubPrError('snapshot_changed', {
      oldHeadSha: snapshot0.headSha,
      newHeadSha: snapshot1.headSha,
      oldBaseSha: snapshot0.baseSha,
      newBaseSha: snapshot1.baseSha,
      oldChangedFiles: snapshot0.changedFiles,
      newChangedFiles: snapshot1.changedFiles,
    });
  }
  return snapshot1;
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

export async function loadPublicGitHubPr(
  rawUrl,
  {
    fetcher = globalThis.fetch,
    signal,
    onProgress,
    runAnalyze,
    maxSourceFiles = DEFAULT_MAX_SOURCE_FILES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const parsed = parseGitHubPrUrl(rawUrl);
  if (typeof fetcher !== 'function') {
    throw new GitHubPrError('network_error', { reason: 'missing fetch' });
  }

  // T0: Read PR metadata.
  const rateLimit = { remaining: null, resetAt: null };
  onProgress?.({ stage: 'metadata', target: `${parsed.fullRepo} #${parsed.prNumber}` });
  const snapshot0 = await fetchPrJson(parsed, { fetcher, signal, timeoutMs, rateLimit });
  const baseRepo = snapshot0.baseRepoFullName || parsed.fullRepo;
  const headRepo = snapshot0.headRepoFullName || '';

  // T1: Resolve exact merge-base commit matching GitHub 3-dot PR diff.
  onProgress?.({ stage: 'merge_base', target: `${parsed.fullRepo} #${parsed.prNumber}` });
  const mergeInfo = await resolveMergeBase(parsed, snapshot0, { fetcher, signal, timeoutMs, rateLimit });

  // T2: Paginate changed files and reconcile unique paths against changed_files.
  onProgress?.({ stage: 'files', loaded: 0, expected: snapshot0.changedFiles });
  const fileAudit = await fetchPaginatedFiles(parsed, snapshot0.changedFiles, {
    fetcher,
    signal,
    timeoutMs,
    rateLimit,
    onProgress,
  });
  if (snapshot0.changedFiles === 0 && fileAudit.uniqueFileCount === 0) {
    throw new GitHubPrError('empty_pr');
  }

  // T3: Partition unique PR entries into analyzed / skipped / unverified.
  const analyzed = [];
  const skipped = [];
  const unverified = [];
  const skippedPaths = [];
  const toFetch = [];
  let hitSourceFileCap = false;

  for (const [normPath, row] of fileAudit.uniqueByPath.entries()) {
    const status = typeof row?.status === 'string' ? row.status : 'modified';
    const rawPrev = typeof row?.previous_filename === 'string' ? row.previous_filename : '';
    const normPrev = rawPrev ? normalizeRelativePath(rawPrev) : '';

    if (!isSafeRepoPath(normPath) || (normPrev && !isSafeRepoPath(normPrev))) {
      unverified.push({ path: normPath || '(invalid)', ...(normPrev ? { previousPath: normPrev } : {}), status, reason: 'invalid_path' });
      continue;
    }

    const headIncluded = includeFile(normPath);
    const prevIncluded = Boolean(normPrev && includeFile(normPrev));
    if (!headIncluded && !prevIncluded) {
      const reason = ignored(normPath) ? 'ignored_dir' : BINARY_EXT_RE.test(normPath) ? 'binary' : 'non_source';
      skipped.push({ path: normPath, ...(normPrev ? { previousPath: normPrev } : {}), status, reason });
      skippedPaths.push(normPath);
      continue;
    }

    if (toFetch.length >= maxSourceFiles) {
      hitSourceFileCap = true;
      unverified.push({
        path: normPath,
        ...(normPrev ? { previousPath: normPrev } : {}),
        status,
        reason: 'source_file_cap',
        cap: maxSourceFiles,
      });
      continue;
    }

    const patchTruncated =
      !row?.patch && (Number(row?.changes) > 0 || Number(row?.additions) > 0 || Number(row?.deletions) > 0);
    toFetch.push({
      path: normPath,
      previousPath: normPrev || '',
      status,
      headIncluded,
      prevIncluded,
      patchTruncated,
    });
  }

  let doneCount = 0;
  let baseBytes = 0;
  let headBytes = 0;
  let usedForkFallback = false;
  const beforeEntries = [];
  const afterEntries = [];
  const results = new Array(toFetch.length);

  onProgress?.({ stage: 'sources', done: 0, total: toFetch.length });
  await runWithConcurrency(toFetch, RAW_CONCURRENCY, async (item, idx) => {
    if (signal?.aborted) throw new GitHubPrError('aborted');
    const needBase = item.status !== 'added' && (item.previousPath ? item.prevIncluded : item.headIncluded);
    const needHead = item.status !== 'removed' && item.headIncluded;
    const basePath = item.previousPath || item.path;

    let baseRes = null;
    if (needBase) {
      baseRes = await fetchRawFile(baseRepo, mergeInfo.mergeBaseSha, basePath, {
        fetcher,
        signal,
        timeoutMs,
      });
    }

    let headRes = null;
    if (needHead) {
      if (headRepo && !snapshot0.forkDeleted) {
        headRes = await fetchRawFile(headRepo, snapshot0.headSha, item.path, {
          fetcher,
          signal,
          timeoutMs,
        });
        if (!headRes.ok && headRes.status === 404 && snapshot0.isFork) {
          usedForkFallback = true;
          headRes = await fetchRawFile(baseRepo, snapshot0.headSha, item.path, {
            fetcher,
            signal,
            timeoutMs,
          });
        }
      } else {
        usedForkFallback = true;
        headRes = await fetchRawFile(baseRepo, snapshot0.headSha, item.path, {
          fetcher,
          signal,
          timeoutMs,
        });
      }
    }

    results[idx] = { item, basePath, needBase, needHead, baseRes, headRes };
    doneCount += 1;
    onProgress?.({ stage: 'sources', done: doneCount, total: toFetch.length });
  });

  // Finalize budget and partition deterministically in file order.
  for (const r of results) {
    const { item, basePath, needBase, needHead, baseRes, headRes } = r;
    const baseMeta = item.previousPath ? { previousPath: item.previousPath } : {};
    if ((needBase && !baseRes?.ok) || (needHead && !headRes?.ok)) {
      const failed = needBase && !baseRes?.ok ? baseRes : headRes;
      if (failed?.tooLarge) {
        unverified.push({ path: item.path, ...baseMeta, status: item.status, reason: 'file_too_large' });
      } else {
        unverified.push({
          path: item.path,
          ...baseMeta,
          status: item.status,
          reason: 'fetch_failed',
          httpStatus: failed?.status || 0,
        });
      }
      continue;
    }
    if ((needBase && baseRes.binary) || (needHead && headRes.binary)) {
      skipped.push({ path: item.path, ...baseMeta, status: item.status, reason: 'binary' });
      skippedPaths.push(item.path);
      continue;
    }
    const addBase = needBase ? baseRes.size : 0;
    const addHead = needHead ? headRes.size : 0;
    if (baseBytes + addBase > MAX_SIDE_BYTES || headBytes + addHead > MAX_SIDE_BYTES) {
      unverified.push({ path: item.path, ...baseMeta, status: item.status, reason: 'budget_exceeded' });
      continue;
    }
    baseBytes += addBase;
    headBytes += addHead;
    if (needBase) beforeEntries.push([basePath, baseRes.text]);
    if (needHead) afterEntries.push([item.path, headRes.text]);
    analyzed.push({
      path: item.path,
      ...baseMeta,
      status: item.status,
      ...(item.patchTruncated ? { patchTruncated: true } : {}),
    });
  }

  // T3b: Auto-fetch allowlisted linked Issues (max 5) and public HEAD CI (preserving quota for T5).
  let context = null;
  let ci = null;
  try {
    onProgress?.({ stage: 'context', target: `${parsed.fullRepo} #${parsed.prNumber}` });
    const linkResult = extractLinkedIssueRefs(snapshot0.title, snapshot0.body, baseRepo);
    const issues = await fetchLinkedIssues(linkResult.refs, {
      fetcher,
      signal,
      timeoutMs,
      rateLimit,
      minReserve: 1,
    });
    const prSource = {
      ref: `pr:${baseRepo.toLowerCase()}#${parsed.prNumber}`,
      displayRef: `PR #${parsed.prNumber}`,
      kind: 'pr',
      url: parsed.canonicalUrl,
      title: snapshot0.title || `PR #${parsed.prNumber}`,
      body: snapshot0.body || '',
      bodyTruncated: Boolean(snapshot0.bodyTruncated),
      untrustedWarnings: [...(snapshot0.untrustedWarnings || [])],
      sourceBodyHash: sha256Hex16(`${snapshot0.title || ''}\n${snapshot0.body || ''}`),
      status: 'ok',
    };
    context = buildGitHubContext({ baseRepo, prSource, linkResult, issues });

    onProgress?.({ stage: 'ci', target: `${parsed.fullRepo} #${parsed.prNumber}` });
    ci = await fetchPublicGitHubCi(baseRepo, snapshot0.headSha, {
      fetcher,
      signal,
      timeoutMs,
      rateLimit,
    });
  } catch (err) {
    if (signal?.aborted || err?.code === 'aborted' || err?.name === 'AbortError') {
      throw new GitHubPrError('aborted');
    }
    throw err;
  }

  const githubMeta = {
    provider: 'github_public',
    owner: parsed.owner,
    repo: parsed.repo,
    url: parsed.canonicalUrl,
    isFork: snapshot0.isFork,
    usedForkFallback,
    mergeBaseSha: mergeInfo.mergeBaseSha,
    baseTipSha: mergeInfo.baseTipSha,
    headSha: snapshot0.headSha,
    baseAdvanced: mergeInfo.baseAdvanced,
    behindBy: mergeInfo.behindBy,
    expectedChangedFiles: fileAudit.expectedChangedFiles,
    rawRowCount: fileAudit.rawRowCount,
    uniqueFileCount: fileAudit.uniqueFileCount,
    duplicateFileCount: fileAudit.duplicateFileCount,
    duplicatePaths: fileAudit.duplicatePaths,
    missingFileCount: fileAudit.missingFileCount,
    extraFileCount: fileAudit.extraFileCount,
    fileCountMismatch: fileAudit.fileCountMismatch,
    hitApiFileCap: fileAudit.hitApiFileCap,
    hitSourceFileCap,
    maxSourceFiles,
    analyzedCount: analyzed.length,
    skippedCount: skipped.length,
    unverifiedCount: unverified.length,
    reverified: false,
    incompleteScope: true,
    incompleteReasons: ['not_reverified'],
    coverage: { analyzed, skipped, unverified },
    context,
    ci,
  };
  githubMeta.incompleteReasons = buildGitHubIncompleteReasons(githubMeta);

  const metadata = {
    repo: parsed.fullRepo,
    pr: parsed.prNumber,
    title: snapshot0.title || `PR #${parsed.prNumber}`,
    base: snapshot0.baseRef,
    head: snapshot0.isFork ? snapshot0.headLabel : snapshot0.headRef,
    baseSha: mergeInfo.mergeBaseSha,
    headSha: snapshot0.headSha,
    task: context?.autoTaskText || '',
    skipped: skippedPaths,
    scope: 'github_public',
    github: githubMeta,
  };

  // T4: Run static analysis (Worker in browser, analyze() in Node/tests).
  if (signal?.aborted) throw new GitHubPrError('aborted');
  onProgress?.({ stage: 'analyze', target: `${parsed.fullRepo} #${parsed.prNumber}` });
  let model;
  try {
    model = runAnalyze
      ? await runAnalyze({ beforeEntries, afterEntries, metadata })
      : analyze(new Map(beforeEntries), new Map(afterEntries), metadata);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw new GitHubPrError('aborted');
    if (err instanceof GitHubPrError) throw err;
    throw new GitHubPrError('worker_error', { reason: err?.message || 'analyze failed' });
  }
  if (signal?.aborted) throw new GitHubPrError('aborted');

  // Attach inferred code links & unmentioned production node alerts after T4 AST analysis.
  attachCodeLinksToContext(model);

  // T5: Re-verify PR snapshot AFTER analysis finishes, immediately before returning to commit.
  onProgress?.({ stage: 'reverify', target: `${parsed.fullRepo} #${parsed.prNumber}` });
  await verifyGitHubPrSnapshot(parsed, snapshot0, { fetcher, signal, timeoutMs });
  if (signal?.aborted) throw new GitHubPrError('aborted');

  // Mark T5 complete and recompute final incompleteScope state.
  if (model?.metadata?.github) {
    model.metadata.github.reverified = true;
    const reasons = buildGitHubIncompleteReasons(model.metadata.github);
    model.metadata.github.incompleteReasons = reasons;
    model.metadata.github.incompleteScope = reasons.length > 0;
  }

  return { model, parsed, snapshot: snapshot0 };
}
