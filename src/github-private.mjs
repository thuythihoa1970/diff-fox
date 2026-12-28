// Node-only hardened loopback bridge for DF-606 Private GitHub PR review.
// NEVER import this module from browser code (web/).
// Enforces GET-only requests to https://api.github.com (redirect: 'error'), repo allowlist,
// per-profile pairing grants, server-side session epochs, live-confirm gate, token Buffer zero-fill,
// and multi-source /check re-probes (PR, Contents, Issues, check-runs, status, Actions jobs).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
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
import {
  buildGitHubIncompleteReasons,
  decodeUtf8OrBinary,
  DEFAULT_MAX_SOURCE_FILES,
  isSafeRepoPath,
  MAX_FILE_BYTES,
  MAX_SIDE_BYTES,
} from './github-pr.mjs';
import {
  AUTH_LEASE_TTL_MS,
  computeAccountHash,
  computeRepoHash,
  TOKEN_SCOPE_BANNER_FIXTURE,
  TOKEN_SCOPE_BANNER_LIVE,
} from './github-private-state.mjs';
import { includeFile } from './input.mjs';
import { sanitizeReportForOutput } from './session.mjs';
import { ignored, normalizeRelativePath, redactSecrets, sha256Hex16 } from './shared.mjs';
import {
  createDefaultPrivateFixtureState,
  createFixturePrivateGitHubFetcher,
} from '../fixtures/github-private.mjs';

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const DEFAULT_PRIVATE_TIMEOUT_MS = 20_000;
export const PERIODIC_LOW_QUOTA_THRESHOLD = 5;
export const MAX_REPROBE_ACTION_RUNS = 3;

const SHA40_RE = /^[a-f0-9]{40}$/i;
const REPO_NAME_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|pdf|zip|gz|tar|tgz|7z|rar|woff2?|ttf|otf|eot|mp[34]|webm|mov|avi|wav|ogg|flac|wasm|bin|exe|dll|so|dylib|class|jar|sqlite3?|db|psd|ai|sketch|fig|parquet)$/i;
const OVERPRIVILEGED_CLASSIC_SCOPE_RE = /^(?:repo|delete_repo|workflow|write:.+|admin:.+|delete:.+)$/i;

export class PrivateGitHubError extends Error {
  constructor(code, message = '', { status = 400, details = null } = {}) {
    super(message || code);
    this.name = 'PrivateGitHubError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

function normalizeRepo(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const match = REPO_NAME_RE.exec(trimmed);
  if (!match) return '';
  const [, owner, name] = match;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return '';
  return `${owner}/${name}`;
}

function headerGet(response, name) {
  try {
    if (typeof response?.headers?.get === 'function') return response.headers.get(name);
  } catch {
    // Ignore minimal mock header errors.
  }
  return null;
}

function parseOAuthScopes(headerVal) {
  if (typeof headerVal !== 'string' || !headerVal.trim()) return [];
  return headerVal
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasOverprivilegedScope(scopes) {
  return scopes.some((s) => OVERPRIVILEGED_CLASSIC_SCOPE_RE.test(s));
}

export function isRateLimitResponse(response, bodyText = '') {
  if (!response) return false;
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (headerGet(response, 'x-ratelimit-remaining') === '0') return true;
  if (headerGet(response, 'retry-after')) return true;
  if (/rate limit|secondary rate limit/i.test(String(bodyText || ''))) return true;
  return false;
}

function readTokenFileStrict(filePath) {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new PrivateGitHubError('invalid_token_file', 'Token file must be a regular file.', {
      status: 400,
    });
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new PrivateGitHubError(
      'insecure_token_file',
      'Token file permissions must be 0600 (owner read/write only).',
      { status: 400 },
    );
  }
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    throw new PrivateGitHubError('missing_token', 'Token file is empty.', { status: 400 });
  }
  return Buffer.from(raw, 'utf8');
}

function extractRepoFromApiPath(pathname) {
  const m = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!m) return null;
  return `${m[1]}/${m[2]}`.toLowerCase();
}

function encodeRepoPath(filePath) {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

function isAbortLike(err) {
  return err?.name === 'AbortError' || err?.code === 'aborted';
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

function updateRateLimit(rateLimit, response) {
  if (!rateLimit || !response) return;
  const rem = headerGet(response, 'x-ratelimit-remaining');
  if (rem !== null && rem !== '') {
    const num = Number(rem);
    if (Number.isFinite(num) && num >= 0) rateLimit.remaining = num;
  }
  const reset = headerGet(response, 'x-ratelimit-reset');
  if (reset !== null && reset !== '') rateLimit.resetAt = reset;
}

// Hardened transport enforcing DiffFox Layer-A read-only invariants:
// GET-only, https://api.github.com only, redirect: 'error', repo allowlist,
// classic X-OAuth-Scopes rejection, and rate-limit vs permission classification.
export function createPrivateGitHubTransport({
  profile,
  fetcher,
  rateLimit = { remaining: null, resetAt: null },
  timeoutMs = DEFAULT_PRIVATE_TIMEOUT_MS,
} = {}) {
  const fetchedActionsRunIds = new Set();
  const observedPermissions = {
    checks: null,
    statuses: null,
    actions: null,
  };
  const actionsJobPayloads = [];

  const transportFetch = async (rawUrl, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new PrivateGitHubError('write_method_blocked', 'Only GET requests are allowed.', {
        status: 403,
      });
    }
    let parsed;
    try {
      parsed = new URL(String(rawUrl));
    } catch {
      throw new PrivateGitHubError('external_host_blocked', 'Invalid API URL.', { status: 403 });
    }
    if (
      parsed.origin !== GITHUB_API_ORIGIN ||
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      throw new PrivateGitHubError(
        'external_host_blocked',
        'Private bridge only allows https://api.github.com.',
        { status: 403 },
      );
    }

    const pathname = parsed.pathname;
    if (pathname !== '/user') {
      const targetRepo = extractRepoFromApiPath(pathname);
      if (!targetRepo) {
        throw new PrivateGitHubError('endpoint_not_allowed', 'Endpoint outside read-only allowlist.', {
          status: 403,
        });
      }
      if (profile.revokedRepos.has(targetRepo)) {
        throw new PrivateGitHubError('repo_revoked', 'Repository access has been revoked.', {
          status: 403,
        });
      }
      if (!profile.activeRepos.has(targetRepo)) {
        throw new PrivateGitHubError(
          'repo_not_allowed',
          'Repository is outside the configured allowlist.',
          { status: 403 },
        );
      }
    }

    if (profile.revoked || !profile.tokenBuffer || profile.tokenBuffer.length === 0) {
      throw new PrivateGitHubError('access_revoked', 'Account credential has been revoked.', {
        status: 401,
      });
    }

    const token = profile.tokenBuffer.toString('utf8');
    const reqHeaders = {
      Accept: 'application/vnd.github+json',
      ...(init.headers && typeof init.headers === 'object' ? init.headers : {}),
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };

    const req = createRequestSignal(init.signal, timeoutMs);
    let response;
    try {
      response = await fetcher(parsed.toString(), {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: req.signal,
        headers: reqHeaders,
      });
    } catch (err) {
      if (init.signal?.aborted || isAbortLike(err)) {
        if (req.didTimeout() && !init.signal?.aborted) {
          throw new PrivateGitHubError('timeout', 'GitHub API request timed out.', { status: 504 });
        }
        throw err;
      }
      throw new PrivateGitHubError('network_error', 'GitHub API network error.', { status: 502 });
    } finally {
      req.cleanup();
    }

    if (response.status >= 300 && response.status < 400) {
      throw new PrivateGitHubError(
        'redirect_blocked',
        'Redirects are blocked to prevent credential leakage.',
        { status: 403 },
      );
    }

    const oauthScopes = parseOAuthScopes(headerGet(response, 'x-oauth-scopes'));
    if (oauthScopes.length > 0 && hasOverprivilegedScope(oauthScopes)) {
      throw new PrivateGitHubError(
        'overprivileged_token',
        'Classic PAT with write/admin/repo scope rejected. Use a read-only Fine-grained PAT.',
        { status: 403 },
      );
    }

    updateRateLimit(rateLimit, response);

    // Track source permissions & Actions runIds actually fetched during load.
    const checkRunsMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/[a-f0-9]{40}\/check-runs$/i.exec(pathname);
    const statusesMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/[a-f0-9]{40}\/status$/i.exec(pathname);
    const jobsMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/([1-9]\d*)\/jobs$/.exec(pathname);

    if (checkRunsMatch) {
      if (response.ok) observedPermissions.checks = 'granted';
      else if (response.status === 403 || response.status === 404) {
        let body = '';
        try {
          body = await response.clone().text();
        } catch {
          // Ignore clone errors on minimal mocks.
        }
        observedPermissions.checks = isRateLimitResponse(response, body) ? 'rate_limited' : 'missing';
      }
    }
    if (statusesMatch) {
      if (response.ok) observedPermissions.statuses = 'granted';
      else if (response.status === 403 || response.status === 404) {
        let body = '';
        try {
          body = await response.clone().text();
        } catch {
          // Ignore clone errors on minimal mocks.
        }
        observedPermissions.statuses = isRateLimitResponse(response, body) ? 'rate_limited' : 'missing';
      }
    }
    if (jobsMatch) {
      if (response.ok) {
        observedPermissions.actions = 'granted';
        fetchedActionsRunIds.add(jobsMatch[1]);
      } else if (response.status === 403 || response.status === 404) {
        let body = '';
        try {
          body = await response.clone().text();
        } catch {
          // Ignore clone errors on minimal mocks.
        }
        observedPermissions.actions = isRateLimitResponse(response, body) ? 'rate_limited' : 'missing';
      }
    }

    return response;
  };

  return {
    fetcher: transportFetch,
    getFetchedActionsRunIds: () => [...fetchedActionsRunIds].sort().slice(0, MAX_REPROBE_ACTION_RUNS),
    getObservedPermissions: () => ({ ...observedPermissions }),
    getActionsJobPayloads: () => actionsJobPayloads,
  };
}

function normalizePrPayload(pr) {
  const headSha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim().toLowerCase() : '';
  const baseSha = typeof pr?.base?.sha === 'string' ? pr.base.sha.trim().toLowerCase() : '';
  const changedFiles = Number(pr?.changed_files);
  if (!SHA40_RE.test(headSha) || !SHA40_RE.test(baseSha) || !Number.isInteger(changedFiles) || changedFiles < 0) {
    throw new PrivateGitHubError('invalid_metadata', 'Invalid PR metadata.', { status: 502 });
  }
  const baseRepoFullName = pr?.base?.repo?.full_name || '';
  const headRepoFullName = pr?.head?.repo?.full_name || '';
  const baseRef = typeof pr?.base?.ref === 'string' && pr.base.ref.trim() ? pr.base.ref.trim() : 'base';
  const headRef = typeof pr?.head?.ref === 'string' && pr.head.ref.trim() ? pr.head.ref.trim() : 'head';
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
    bodyTruncated: titleSan.truncated || bodySan.truncated,
    untrustedWarnings: [...new Set([...titleSan.warnings, ...bodySan.warnings])],
    baseSha,
    headSha,
    baseRef,
    headRef,
    baseRepoFullName,
    headRepoFullName,
    isFork: Boolean(
      !headRepoFullName ||
        (baseRepoFullName && headRepoFullName.toLowerCase() !== baseRepoFullName.toLowerCase()),
    ),
    changedFiles,
  };
}

async function fetchJsonChecked(transportFetch, url, { signal, accept = 'application/vnd.github+json' } = {}) {
  const response = await transportFetch(url, {
    method: 'GET',
    signal,
    headers: { Accept: accept },
  });
  if (response.status === 401) {
    return { ok: false, status: 401, code: 'token_expired', rateLimited: false, resetAt: null };
  }
  if (response.status === 429) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      rateLimited: true,
      resetAt: headerGet(response, 'x-ratelimit-reset'),
    };
  }
  if (response.status === 403) {
    let body = '';
    try {
      body = await response.clone().text();
    } catch {
      // Ignore clone errors on minimal mocks.
    }
    const limited = isRateLimitResponse(response, body);
    return {
      ok: false,
      status: 403,
      code: limited ? 'rate_limited' : 'forbidden',
      rateLimited: limited,
      resetAt: limited ? headerGet(response, 'x-ratelimit-reset') : null,
    };
  }
  if (!response.ok) {
    return { ok: false, status: response.status, code: `http_${response.status}`, rateLimited: false, resetAt: null };
  }
  const data = await response.json();
  return { ok: true, status: response.status, data, linkHeader: headerGet(response, 'link') };
}

function parseNextApiLink(linkHeader, expectedOrigin = GITHUB_API_ORIGIN) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i);
    if (!m) continue;
    try {
      const next = new URL(m[1]);
      if (next.origin === expectedOrigin && next.protocol === 'https:') return next.toString();
    } catch {
      return null;
    }
  }
  return null;
}

// Create the server-side registry managing grants, profiles, sessions, and token RAM buffers.
export function createPrivateGitHubRegistry(options = {}) {
  const liveConfirm = Boolean(options.liveConfirm);
  const env = options.env || process.env;
  const authLeaseTtlMs =
    Number.isFinite(Number(options.authLeaseTtlMs)) && Number(options.authLeaseTtlMs) > 0
      ? Number(options.authLeaseTtlMs)
      : AUTH_LEASE_TTL_MS;
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_PRIVATE_TIMEOUT_MS;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();

  // Default to offline fixture mode unless owner explicitly enables --github-live-confirm.
  const isLive = liveConfirm && !options.fixture;
  const mode = isLive ? 'live' : 'fixture';
  const tokenScopeBanner = isLive ? TOKEN_SCOPE_BANNER_LIVE : TOKEN_SCOPE_BANNER_FIXTURE;

  const fixtureState = isLive ? null : options.fixtureState || createDefaultPrivateFixtureState();
  const baseFetcher = isLive
    ? options.fetcher || globalThis.fetch
    : options.fetcher || createFixturePrivateGitHubFetcher(fixtureState);

  const profilesById = new Map();
  const grantsByCode = new Map();
  const sessionsById = new Map();
  const secretLiterals = new Set();

  function addProfile({ id, login, tokenBuffer, repos, samplePrs = {}, pairCode = null }) {
    const repoList = [...new Set((repos || []).map(normalizeRepo).filter(Boolean))];
    const activeRepos = new Set(repoList.map((r) => r.toLowerCase()));
    const accountHash = computeAccountHash(id);
    const prof = {
      id,
      login: login || id,
      accountHash,
      tokenBuffer,
      initialRepos: repoList,
      activeRepos,
      revokedRepos: new Set(),
      samplePrs,
      revoked: false,
      rateLimit: { remaining: null, resetAt: null },
    };
    profilesById.set(id, prof);
    if (tokenBuffer && tokenBuffer.length >= 4) {
      secretLiterals.add(tokenBuffer.toString('utf8'));
    }
    const code = pairCode || randomBytes(18).toString('hex');
    secretLiterals.add(code);
    grantsByCode.set(code, {
      pairCode: code,
      allowedProfiles: new Set([id]),
      label: `grant:${id}`,
    });
    return { profile: prof, pairCode: code };
  }

  const pairCodesByProfile = {};
  const multiGrantCodes = [];

  if (mode === 'fixture') {
    for (const p of fixtureState.profiles) {
      const providedCode = options.pairCodes?.[p.id] || null;
      const { pairCode } = addProfile({
        id: p.id,
        login: p.login,
        tokenBuffer: Buffer.from(p.token, 'utf8'),
        repos: p.repos,
        samplePrs: p.samplePrs || {},
        pairCode: providedCode,
      });
      pairCodesByProfile[p.id] = pairCode;
    }
  } else {
    // Live mode requires explicit owner confirmation (--github-live-confirm) AND allowlisted repos.
    const repoList = [...new Set((options.repos || []).map(normalizeRepo).filter(Boolean))];
    if (repoList.length === 0) {
      throw new PrivateGitHubError(
        'missing_repo_allowlist',
        'Live private GitHub mode requires at least one --github-repo owner/repo.',
        { status: 400 },
      );
    }
    const configuredProfiles = Array.isArray(options.profiles) && options.profiles.length > 0
      ? options.profiles
      : [
          {
            id: 'default',
            login: 'owner-configured',
            tokenEnv: options.tokenEnv || 'DIFFFOX_GITHUB_TOKEN',
            tokenFile: options.tokenFile || '',
            repos: repoList,
          },
        ];
    for (const cfg of configuredProfiles) {
      let tokenBuf = null;
      if (cfg.tokenFile) {
        tokenBuf = readTokenFileStrict(cfg.tokenFile);
      } else {
        const envName = cfg.tokenEnv || 'DIFFFOX_GITHUB_TOKEN';
        const val = typeof env[envName] === 'string' ? env[envName].trim() : '';
        if (!val) {
          throw new PrivateGitHubError(
            'missing_token',
            `Missing token in environment variable ${envName}.`,
            { status: 400 },
          );
        }
        tokenBuf = Buffer.from(val, 'utf8');
      }
      const { pairCode } = addProfile({
        id: cfg.id,
        login: cfg.login || cfg.id,
        tokenBuffer: tokenBuf,
        repos: cfg.repos && cfg.repos.length ? cfg.repos : repoList,
        pairCode: options.pairCodes?.[cfg.id] || null,
      });
      pairCodesByProfile[cfg.id] = pairCode;
    }
  }

  // Optional explicit multi-profile grants declared by the project owner.
  for (const rawGroup of options.grantProfiles || []) {
    const ids = (Array.isArray(rawGroup) ? rawGroup : String(rawGroup).split(','))
      .map((s) => s.trim())
      .filter((id) => profilesById.has(id));
    if (ids.length < 2) continue;
    const code = randomBytes(18).toString('hex');
    secretLiterals.add(code);
    grantsByCode.set(code, {
      pairCode: code,
      allowedProfiles: new Set(ids),
      label: `grant:${ids.join(',')}`,
    });
    multiGrantCodes.push({ pairCode: code, allowedProfiles: ids });
  }

  function getRedactionSecrets() {
    return [...secretLiterals];
  }

  function redactText(text) {
    return redactSecrets(String(text || ''), {
      secrets: getRedactionSecrets(),
      redactLocalPaths: true,
    });
  }

  function findGrant(pairCode) {
    if (typeof pairCode !== 'string' || !pairCode.trim() || pairCode.trim() === 'local') {
      return null;
    }
    const candidate = pairCode.trim();
    for (const [code, grant] of grantsByCode.entries()) {
      if (safeEqual(code, candidate)) return grant;
    }
    return null;
  }

  function publicProfileInfo(prof) {
    return {
      id: prof.id,
      login: prof.revoked ? '' : prof.login,
      accountHash: prof.accountHash,
      revoked: prof.revoked,
      allowedRepos: prof.initialRepos.filter((r) => prof.activeRepos.has(r.toLowerCase())),
      revokedRepos: [...prof.revokedRepos],
      samplePrs: prof.samplePrs || {},
    };
  }

  function requireSession(pairCode, bridgeSessionId, expectedEpoch, { profileId = null, repo = null } = {}) {
    const grant = findGrant(pairCode);
    if (!grant) {
      throw new PrivateGitHubError('invalid_pairing', 'Invalid or missing private pairing code.', {
        status: 403,
      });
    }
    const session = sessionsById.get(String(bridgeSessionId || ''));
    if (!session || session.grantPairCode !== grant.pairCode) {
      throw new PrivateGitHubError('invalid_session', 'Bridge session expired or invalid.', {
        status: 401,
      });
    }
    if (session.revoked) {
      throw new PrivateGitHubError('access_revoked', 'Access has been revoked.', { status: 401 });
    }
    if (profileId && !session.allowedProfiles.has(profileId)) {
      throw new PrivateGitHubError(
        'profile_not_allowed',
        'Current pairing grant is not authorized for the requested profile.',
        { status: 403 },
      );
    }
    if (profileId && profileId !== session.activeProfileId) {
      throw new PrivateGitHubError(
        'profile_mismatch',
        'Request profile does not match the active bridge session.',
        { status: 409 },
      );
    }
    const prof = profilesById.get(session.activeProfileId);
    if (!prof || prof.revoked) {
      throw new PrivateGitHubError('access_revoked', 'Account credential has been revoked.', {
        status: 401,
      });
    }
    if (Number.isInteger(expectedEpoch) && session.epoch !== expectedEpoch) {
      throw new PrivateGitHubError(
        'session_epoch_stale',
        'Session epoch is stale; request superseded.',
        { status: 409 },
      );
    }
    if (repo !== null) {
      const norm = normalizeRepo(repo);
      const lower = norm.toLowerCase();
      if (!norm) {
        throw new PrivateGitHubError('invalid_repo', 'Invalid owner/repo format.', { status: 400 });
      }
      if (prof.revokedRepos.has(lower)) {
        throw new PrivateGitHubError('repo_revoked', 'Repository access was revoked.', { status: 403 });
      }
      if (!prof.activeRepos.has(lower)) {
        throw new PrivateGitHubError(
          'repo_not_allowed',
          'Repository is outside the configured allowlist.',
          { status: 403 },
        );
      }
    }
    return { grant, session, profile: prof };
  }

  function assertNotSuperseded(session, startEpoch, profile, repoLower = null) {
    const live = sessionsById.get(session.id);
    if (!live || live.revoked || profile.revoked) {
      throw new PrivateGitHubError('access_revoked', 'Access was revoked during request.', {
        status: 401,
      });
    }
    if (live.epoch !== startEpoch || live.activeProfileId !== profile.id) {
      throw new PrivateGitHubError(
        'session_superseded',
        'Session changed while request was in flight.',
        { status: 409 },
      );
    }
    if (repoLower && profile.revokedRepos.has(repoLower)) {
      throw new PrivateGitHubError(
        'repo_revoked',
        'Repository was revoked while request was in flight.',
        { status: 403 },
      );
    }
  }

  function abortSessionInFlight(session, repoLower = null) {
    for (const entry of [...session.activeAborts]) {
      if (!repoLower || entry.repoLower === repoLower) {
        try {
          entry.controller.abort();
        } catch {
          // Ignore abort errors.
        }
        session.activeAborts.delete(entry);
      }
    }
  }

  function forceRevokeAccount(prof, reason = 'token_expired') {
    if (!prof) return;
    prof.revoked = true;
    if (prof.tokenBuffer) {
      prof.tokenBuffer.fill(0);
      prof.tokenBuffer = Buffer.alloc(0);
    }
    for (const [sid, s] of sessionsById.entries()) {
      if (s.activeProfileId === prof.id) {
        s.revoked = true;
        s.revokedReason = reason;
        s.epoch += 1;
        abortSessionInFlight(s);
        sessionsById.delete(sid);
      }
    }
  }

  function pair({ pairCode, profileId = null } = {}) {
    const grant = findGrant(pairCode);
    if (!grant) {
      throw new PrivateGitHubError('invalid_pairing', 'Invalid or missing private pairing code.', {
        status: 403,
      });
    }
    const allowedList = [...grant.allowedProfiles];
    const targetId = profileId ? String(profileId).trim() : allowedList[0];
    if (!grant.allowedProfiles.has(targetId)) {
      throw new PrivateGitHubError(
        'profile_not_allowed',
        'Pairing code is not authorized for the requested profile.',
        { status: 403 },
      );
    }
    const prof = profilesById.get(targetId);
    if (!prof || prof.revoked) {
      throw new PrivateGitHubError('access_revoked', 'Profile credential has been revoked.', {
        status: 401,
      });
    }
    const bridgeSessionId = randomBytes(16).toString('hex');
    secretLiterals.add(bridgeSessionId);
    const session = {
      id: bridgeSessionId,
      grantPairCode: grant.pairCode,
      allowedProfiles: new Set(allowedList),
      activeProfileId: prof.id,
      epoch: 1,
      revoked: false,
      activeAborts: new Set(),
    };
    sessionsById.set(bridgeSessionId, session);
    return {
      ok: true,
      mode,
      liveConfirmActive: isLive,
      tokenScopeBanner,
      authLeaseTtlMs,
      bridgeSessionId,
      sessionEpoch: session.epoch,
      activeProfile: publicProfileInfo(prof),
      allowedProfiles: allowedList.map((id) => publicProfileInfo(profilesById.get(id))),
    };
  }

  function status({ pairCode, bridgeSessionId, expectedEpoch } = {}) {
    const { session, profile } = requireSession(pairCode, bridgeSessionId, expectedEpoch);
    return {
      ok: true,
      mode,
      liveConfirmActive: isLive,
      tokenScopeBanner,
      authLeaseTtlMs,
      sessionEpoch: session.epoch,
      activeProfile: publicProfileInfo(profile),
      allowedProfiles: [...session.allowedProfiles].map((id) =>
        publicProfileInfo(profilesById.get(id)),
      ),
      rateLimit: { ...profile.rateLimit },
    };
  }

  function switchAccount({ pairCode, bridgeSessionId, expectedEpoch, targetProfileId } = {}) {
    const { grant, session } = requireSession(pairCode, bridgeSessionId, expectedEpoch);
    const targetId = String(targetProfileId || '').trim();
    if (!grant.allowedProfiles.has(targetId) || !session.allowedProfiles.has(targetId)) {
      throw new PrivateGitHubError(
        'profile_not_allowed',
        'Current pairing grant is not authorized to switch to that profile.',
        { status: 403 },
      );
    }
    const nextProf = profilesById.get(targetId);
    if (!nextProf || nextProf.revoked) {
      throw new PrivateGitHubError('access_revoked', 'Target profile credential has been revoked.', {
        status: 401,
      });
    }
    abortSessionInFlight(session);
    const nextEpoch = session.epoch + 1;
    session.revoked = true;
    session.epoch = nextEpoch;
    sessionsById.delete(session.id);

    const newSessionId = randomBytes(16).toString('hex');
    secretLiterals.add(newSessionId);
    const newSession = {
      id: newSessionId,
      grantPairCode: grant.pairCode,
      allowedProfiles: new Set(grant.allowedProfiles),
      activeProfileId: nextProf.id,
      epoch: nextEpoch,
      revoked: false,
      activeAborts: new Set(),
    };
    sessionsById.set(newSessionId, newSession);
    return {
      ok: true,
      mode,
      tokenScopeBanner,
      authLeaseTtlMs,
      bridgeSessionId: newSessionId,
      sessionEpoch: newSession.epoch,
      activeProfile: publicProfileInfo(nextProf),
      allowedProfiles: [...newSession.allowedProfiles].map((id) =>
        publicProfileInfo(profilesById.get(id)),
      ),
    };
  }

  function revokeRepo({ pairCode, bridgeSessionId, expectedEpoch, profileId, repo } = {}) {
    const { session, profile } = requireSession(pairCode, bridgeSessionId, expectedEpoch, {
      profileId,
      repo,
    });
    const norm = normalizeRepo(repo);
    const lower = norm.toLowerCase();
    profile.activeRepos.delete(lower);
    profile.revokedRepos.add(lower);
    abortSessionInFlight(session, lower);
    session.epoch += 1;
    return {
      ok: true,
      scope: 'repo',
      repo: norm,
      repoHash: computeRepoHash(norm),
      accountHash: profile.accountHash,
      sessionEpoch: session.epoch,
      remainingRepos: profile.initialRepos.filter((r) => profile.activeRepos.has(r.toLowerCase())),
    };
  }

  function revokeAccount({ pairCode, bridgeSessionId, expectedEpoch, profileId } = {}) {
    const { session, profile } = requireSession(pairCode, bridgeSessionId, expectedEpoch, {
      profileId,
    });
    const accountHash = profile.accountHash;
    const nextEpoch = session.epoch + 1;
    forceRevokeAccount(profile, 'account_revoked');
    return {
      ok: true,
      scope: 'account',
      accountHash,
      sessionEpoch: nextEpoch,
    };
  }

  async function loadPr({
    pairCode,
    bridgeSessionId,
    expectedEpoch,
    profileId,
    repo,
    prNumber,
    signal: callerSignal,
  } = {}) {
    const { session, profile } = requireSession(pairCode, bridgeSessionId, expectedEpoch, {
      profileId,
      repo,
    });
    const normRepo = normalizeRepo(repo);
    const repoLower = normRepo.toLowerCase();
    const prNum = Number(prNumber);
    if (!Number.isSafeInteger(prNum) || prNum < 1) {
      throw new PrivateGitHubError('invalid_pr_number', 'Invalid pull request number.', {
        status: 400,
      });
    }

    const startEpoch = session.epoch;
    const controller = new AbortController();
    const abortEntry = { controller, repoLower };
    session.activeAborts.add(abortEntry);
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const transport = createPrivateGitHubTransport({
        profile,
        fetcher: baseFetcher,
        rateLimit: profile.rateLimit,
        timeoutMs,
      });

      const permissions = {
        identity: 'unknown',
        metadata: 'unknown',
        pullRequests: 'unknown',
        contents: 'unknown',
        issues: 'unknown',
        checks: 'unknown',
        statuses: 'unknown',
        actions: 'not_needed',
      };

      // Optional /user identity lookup — strictly separate from Metadata permission.
      let displayLogin = profile.login;
      let accountHash = profile.accountHash;
      try {
        const userRes = await fetchJsonChecked(transport.fetcher, `${GITHUB_API_ORIGIN}/user`, {
          signal: controller.signal,
        });
        if (userRes.ok && userRes.data?.login) {
          displayLogin = String(userRes.data.login);
          permissions.identity = 'granted';
        } else if (userRes.status === 401) {
          forceRevokeAccount(profile, 'token_expired');
          throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
            status: 401,
          });
        } else {
          permissions.identity = userRes.rateLimited ? 'rate_limited' : 'unavailable';
        }
      } catch (err) {
        if (err instanceof PrivateGitHubError && ['overprivileged_token', 'redirect_blocked', 'token_expired', 'access_revoked'].includes(err.code)) {
          throw err;
        }
        if (controller.signal.aborted || isAbortLike(err)) {
          assertNotSuperseded(session, startEpoch, profile, repoLower);
          throw new PrivateGitHubError('aborted', 'Request aborted.', { status: 499 });
        }
        permissions.identity = 'unavailable';
      }

      assertNotSuperseded(session, startEpoch, profile, repoLower);

      // Metadata: Read check via GET /repos/{o}/{r} (separate from /user).
      const metaRes = await fetchJsonChecked(
        transport.fetcher,
        `${GITHUB_API_ORIGIN}/repos/${normRepo}`,
        { signal: controller.signal },
      );
      if (!metaRes.ok) {
        if (metaRes.status === 401) {
          forceRevokeAccount(profile, 'token_expired');
          throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
            status: 401,
          });
        }
        if (metaRes.rateLimited) {
          throw new PrivateGitHubError('rate_limited', 'GitHub API rate limit exceeded.', {
            status: metaRes.status,
            details: { resetAt: metaRes.resetAt },
          });
        }
        permissions.metadata = 'missing';
        throw new PrivateGitHubError(
          'permission_denied',
          'Missing Metadata (Read-only) permission or repository not accessible.',
          { status: metaRes.status || 403 },
        );
      }
      permissions.metadata = 'granted';

      // T0: Pull request metadata.
      const prUrl = `${GITHUB_API_ORIGIN}/repos/${normRepo}/pulls/${prNum}`;
      const prRes = await fetchJsonChecked(transport.fetcher, prUrl, { signal: controller.signal });
      if (!prRes.ok) {
        if (prRes.status === 401) {
          forceRevokeAccount(profile, 'token_expired');
          throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
            status: 401,
          });
        }
        if (prRes.rateLimited) {
          throw new PrivateGitHubError('rate_limited', 'GitHub API rate limit exceeded.', {
            status: prRes.status,
            details: { resetAt: prRes.resetAt },
          });
        }
        permissions.pullRequests = 'missing';
        throw new PrivateGitHubError(
          'permission_denied',
          'Pull request is not accessible or missing Pull requests (Read-only) permission.',
          { status: prRes.status || 403 },
        );
      }
      permissions.pullRequests = 'granted';
      const snapshot0 = normalizePrPayload(prRes.data);

      // T1: Compare for exact merge-base (requires Contents: Read).
      let mergeBaseSha = snapshot0.baseSha;
      let behindBy = 0;
      let baseAdvanced = false;
      let contentsMissing = false;
      const cmpRes = await fetchJsonChecked(
        transport.fetcher,
        `${GITHUB_API_ORIGIN}/repos/${normRepo}/compare/${snapshot0.baseSha}...${snapshot0.headSha}`,
        { signal: controller.signal },
      );
      if (cmpRes.ok && SHA40_RE.test(cmpRes.data?.merge_base_commit?.sha || '')) {
        mergeBaseSha = cmpRes.data.merge_base_commit.sha.toLowerCase();
        behindBy = Number(cmpRes.data.behind_by || 0);
        baseAdvanced = mergeBaseSha !== snapshot0.baseSha;
        permissions.contents = 'granted';
      } else if (cmpRes.status === 401) {
        forceRevokeAccount(profile, 'token_expired');
        throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
          status: 401,
        });
      } else if (cmpRes.rateLimited) {
        permissions.contents = 'rate_limited';
        contentsMissing = true;
      } else {
        permissions.contents = 'missing';
        contentsMissing = true;
      }

      // T2: Paginated PR changed files.
      const uniqueByPath = new Map();
      const duplicatePaths = new Set();
      let rawRowCount = 0;
      let nextFilesUrl = `${GITHUB_API_ORIGIN}/repos/${normRepo}/pulls/${prNum}/files?per_page=100`;
      let pages = 0;
      while (nextFilesUrl && pages < 30) {
        pages += 1;
        const filesRes = await fetchJsonChecked(transport.fetcher, nextFilesUrl, {
          signal: controller.signal,
        });
        if (!filesRes.ok) {
          if (filesRes.status === 401) {
            forceRevokeAccount(profile, 'token_expired');
            throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
              status: 401,
            });
          }
          break;
        }
        const rows = Array.isArray(filesRes.data) ? filesRes.data : [];
        for (const row of rows) {
          rawRowCount += 1;
          const normPath = normalizeRelativePath(row?.filename || '');
          if (!normPath) continue;
          if (uniqueByPath.has(normPath)) duplicatePaths.add(normPath);
          else uniqueByPath.set(normPath, row);
        }
        nextFilesUrl = parseNextApiLink(filesRes.linkHeader);
      }

      // T3: Fetch JS/TS file contents via GitHub Contents API (pinned 40-char SHA).
      const analyzed = [];
      const skipped = [];
      const unverified = [];
      const skippedPaths = [];
      const beforeEntries = [];
      const afterEntries = [];
      let baseBytes = 0;
      let headBytes = 0;
      let sampleContentPath = null;
      let hitSourceFileCap = false;

      for (const [normPath, row] of uniqueByPath.entries()) {
        const status = typeof row?.status === 'string' ? row.status : 'modified';
        const normPrev = row?.previous_filename ? normalizeRelativePath(row.previous_filename) : '';
        if (!isSafeRepoPath(normPath) || (normPrev && !isSafeRepoPath(normPrev))) {
          unverified.push({ path: normPath || '(invalid)', status, reason: 'invalid_path' });
          continue;
        }
        const headIncluded = includeFile(normPath);
        const prevIncluded = Boolean(normPrev && includeFile(normPrev));
        if (!headIncluded && !prevIncluded) {
          const reason = ignored(normPath)
            ? 'ignored_dir'
            : BINARY_EXT_RE.test(normPath)
              ? 'binary'
              : 'non_source';
          skipped.push({ path: normPath, status, reason });
          skippedPaths.push(normPath);
          continue;
        }
        if (analyzed.length >= DEFAULT_MAX_SOURCE_FILES) {
          hitSourceFileCap = true;
          unverified.push({
            path: normPath,
            status,
            reason: 'source_file_cap',
            cap: DEFAULT_MAX_SOURCE_FILES,
          });
          continue;
        }
        if (contentsMissing) {
          unverified.push({
            path: normPath,
            status,
            reason:
              permissions.contents === 'rate_limited'
                ? 'rate_limited'
                : 'missing_contents_permission',
          });
          continue;
        }

        const needBase = status !== 'added' && (normPrev ? prevIncluded : headIncluded);
        const needHead = status !== 'removed' && headIncluded;
        const basePath = normPrev || normPath;

        const fetchContentAtSha = async (filePath, refSha) => {
          const url = `${GITHUB_API_ORIGIN}/repos/${normRepo}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(refSha)}`;
          const resp = await transport.fetcher(url, {
            method: 'GET',
            signal: controller.signal,
            headers: { Accept: 'application/vnd.github.raw+json' },
          });
          if (resp.status === 401) {
            forceRevokeAccount(profile, 'token_expired');
            throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
              status: 401,
            });
          }
          if (!resp.ok) {
            let body = '';
            try {
              body = await resp.clone().text();
            } catch {
              // Ignore clone errors.
            }
            const limited = isRateLimitResponse(resp, body);
            return { ok: false, status: resp.status, rateLimited: limited };
          }
          const buf = await resp.arrayBuffer();
          if (buf.byteLength > MAX_FILE_BYTES) return { ok: false, tooLarge: true };
          const decoded = decodeUtf8OrBinary(buf);
          return { ok: true, size: buf.byteLength, binary: decoded.binary, text: decoded.text };
        };

        const baseRes = needBase ? await fetchContentAtSha(basePath, mergeBaseSha) : null;
        const headRes = needHead ? await fetchContentAtSha(normPath, snapshot0.headSha) : null;

        if ((needBase && !baseRes?.ok) || (needHead && !headRes?.ok)) {
          const bad = needBase && !baseRes?.ok ? baseRes : headRes;
          if (bad?.tooLarge) {
            unverified.push({ path: normPath, status, reason: 'file_too_large' });
          } else if (bad?.rateLimited) {
            permissions.contents = 'rate_limited';
            unverified.push({ path: normPath, status, reason: 'rate_limited' });
          } else {
            if (bad?.status === 403 || bad?.status === 404) permissions.contents = 'missing';
            unverified.push({
              path: normPath,
              status,
              reason: bad?.status === 403 ? 'missing_contents_permission' : 'fetch_failed',
              httpStatus: bad?.status || 0,
            });
          }
          continue;
        }
        if ((needBase && baseRes.binary) || (needHead && headRes.binary)) {
          skipped.push({ path: normPath, status, reason: 'binary' });
          skippedPaths.push(normPath);
          continue;
        }
        const addBase = needBase ? baseRes.size : 0;
        const addHead = needHead ? headRes.size : 0;
        if (baseBytes + addBase > MAX_SIDE_BYTES || headBytes + addHead > MAX_SIDE_BYTES) {
          unverified.push({ path: normPath, status, reason: 'budget_exceeded' });
          continue;
        }
        baseBytes += addBase;
        headBytes += addHead;
        if (needBase) beforeEntries.push([basePath, baseRes.text]);
        if (needHead) afterEntries.push([normPath, headRes.text]);
        if (!sampleContentPath && needHead) sampleContentPath = normPath;
        analyzed.push({ path: normPath, status });
      }

      // T3b: Linked Issues (allowlisted repos ONLY — outside repos are never fetched).
      const linkResult = extractLinkedIssueRefs(snapshot0.title, snapshot0.body, normRepo);
      const allowedRefs = [];
      const blockedRefs = [];
      for (const ref of linkResult.refs) {
        const refRepoLower = String(ref.fullRepo || '').toLowerCase();
        if (profile.activeRepos.has(refRepoLower) && !profile.revokedRepos.has(refRepoLower)) {
          allowedRefs.push(ref);
        } else {
          blockedRefs.push({
            ...ref,
            status: 'outside_repo_allowlist',
            httpStatus: null,
            sourceBodyHash: null,
          });
        }
      }
      const fetchedIssues = allowedRefs.length
        ? await fetchLinkedIssues(allowedRefs, {
            fetcher: transport.fetcher,
            signal: controller.signal,
            timeoutMs,
            rateLimit: profile.rateLimit,
            minReserve: 1,
          })
        : [];
      const issues = [...fetchedIssues, ...blockedRefs];
      const loadedIssueRefs = fetchedIssues
        .filter((i) => i.status === 'ok')
        .map((i) => ({ key: i.key, fullRepo: i.fullRepo, number: i.number }));
      if (fetchedIssues.some((i) => i.status === 'forbidden')) permissions.issues = 'missing';
      else if (fetchedIssues.some((i) => i.status === 'ok')) permissions.issues = 'granted';
      else if (blockedRefs.length > 0) permissions.issues = 'outside_allowlist';
      else permissions.issues = 'none';

      const prSource = {
        ref: `pr:${repoLower}#${prNum}`,
        displayRef: `PR #${prNum}`,
        kind: 'pr',
        url: `https://github.com/${normRepo}/pull/${prNum}`,
        title: snapshot0.title || `PR #${prNum}`,
        body: snapshot0.body || '',
        bodyTruncated: Boolean(snapshot0.bodyTruncated),
        untrustedWarnings: [...(snapshot0.untrustedWarnings || [])],
        sourceBodyHash: sha256Hex16(`${snapshot0.title || ''}\n${snapshot0.body || ''}`),
        status: 'ok',
      };
      const context = buildGitHubContext({ baseRepo: normRepo, prSource, linkResult, issues });

      // T3c: HEAD CI (reuses DF-604 strict rerun proof & pagination checks via hardened transport).
      const ci = await fetchPublicGitHubCi(normRepo, snapshot0.headSha, {
        fetcher: transport.fetcher,
        signal: controller.signal,
        timeoutMs,
        rateLimit: profile.rateLimit,
      });
      const obsPerms = transport.getObservedPermissions();
      const fetchedRunIds = transport.getFetchedActionsRunIds();
      permissions.checks = obsPerms.checks || 'granted';
      permissions.statuses = obsPerms.statuses || 'granted';
      if (obsPerms.actions === 'missing') {
        permissions.actions = 'missing';
        if (ci?.unverifiedReruns) {
          ci.unverifiedReruns = ci.unverifiedReruns.map((u) =>
            u.reason === 'jobs_fetch_failed'
              ? { ...u, reason: 'missing_actions_permission' }
              : u,
          );
        }
      } else if (obsPerms.actions === 'rate_limited') {
        permissions.actions = 'rate_limited';
      } else if (obsPerms.actions === 'granted') {
        permissions.actions = 'granted';
      } else {
        permissions.actions = 'not_needed';
      }

      const verifiedAt = new Date(clock()).toISOString();
      const missingFileCount = Math.max(0, snapshot0.changedFiles - uniqueByPath.size);
      const extraFileCount = Math.max(0, uniqueByPath.size - snapshot0.changedFiles);
      const repoHash = computeRepoHash(normRepo);

      const githubMeta = {
        provider: 'github_private',
        owner: normRepo.split('/')[0],
        repo: normRepo.split('/')[1],
        url: `https://github.com/${normRepo}/pull/${prNum}`,
        isFork: snapshot0.isFork,
        usedForkFallback: false,
        mergeBaseSha,
        baseTipSha: snapshot0.baseSha,
        headSha: snapshot0.headSha,
        baseAdvanced,
        behindBy,
        expectedChangedFiles: snapshot0.changedFiles,
        rawRowCount,
        uniqueFileCount: uniqueByPath.size,
        duplicateFileCount: duplicatePaths.size,
        duplicatePaths: [...duplicatePaths],
        missingFileCount,
        extraFileCount,
        fileCountMismatch: missingFileCount > 0 || extraFileCount > 0,
        hitApiFileCap: false,
        hitSourceFileCap,
        maxSourceFiles: DEFAULT_MAX_SOURCE_FILES,
        analyzedCount: analyzed.length,
        skippedCount: skipped.length,
        unverifiedCount: unverified.length,
        reverified: false,
        incompleteScope: true,
        incompleteReasons: ['not_reverified'],
        coverage: { analyzed, skipped, unverified },
        context,
        ci,
        privateBridge: {
          mode,
          tokenScopeBanner,
          accountHash,
          repoHash,
          profileId: profile.id,
          displayLogin,
          authLeaseTtlMs,
          verifiedAt,
          permissions,
          partialRevocations: [],
          probedSources: {
            sampleContentPath,
            loadedIssueRefs,
            loadedCheckRuns: Boolean(ci?.checkRuns?.length || permissions.checks === 'granted'),
            loadedStatuses: Boolean(ci?.statuses?.length || permissions.statuses === 'granted'),
            fetchedRunIds,
          },
          authState: {
            status: 'valid',
            reason: 'ok',
            verifiedAt,
            authLeaseTtlMs,
            revocationRedacted: false,
            leaseExpiredRedacted: false,
            neutralBlockerCount: 0,
          },
        },
      };

      const metadata = {
        repo: normRepo,
        pr: String(prNum),
        title: snapshot0.title || `PR #${prNum}`,
        base: snapshot0.baseRef,
        head: snapshot0.headRef,
        baseSha: mergeBaseSha,
        headSha: snapshot0.headSha,
        task: context?.autoTaskText || '',
        skipped: skippedPaths,
        scope: 'github_private',
        github: githubMeta,
      };

      // T4: Static analysis.
      const model = analyze(new Map(beforeEntries), new Map(afterEntries), metadata);
      attachCodeLinksToContext(model);

      // T5: Re-verify PR HEAD/base/fileCount AFTER analysis before returning.
      const reverifyRes = await fetchJsonChecked(transport.fetcher, prUrl, {
        signal: controller.signal,
      });
      if (!reverifyRes.ok) {
        if (reverifyRes.status === 401) {
          forceRevokeAccount(profile, 'token_expired');
          throw new PrivateGitHubError('token_expired', 'GitHub token expired during load.', {
            status: 401,
          });
        }
        if (reverifyRes.rateLimited) {
          throw new PrivateGitHubError('rate_limited', 'Rate limit hit during T5 re-verify.', {
            status: reverifyRes.status,
            details: { resetAt: reverifyRes.resetAt },
          });
        }
        throw new PrivateGitHubError('reverify_failed', 'Could not re-verify PR snapshot.', {
          status: reverifyRes.status || 403,
        });
      }
      const snapshot1 = normalizePrPayload(reverifyRes.data);
      if (
        snapshot1.headSha !== snapshot0.headSha ||
        snapshot1.baseSha !== snapshot0.baseSha ||
        snapshot1.changedFiles !== snapshot0.changedFiles
      ) {
        throw new PrivateGitHubError(
          'snapshot_changed',
          'PR HEAD or base changed during analysis.',
          {
            status: 409,
            details: {
              oldHeadSha: snapshot0.headSha,
              newHeadSha: snapshot1.headSha,
              oldBaseSha: snapshot0.baseSha,
              newBaseSha: snapshot1.baseSha,
            },
          },
        );
      }

      // Server-side late-response guard right before returning.
      assertNotSuperseded(session, startEpoch, profile, repoLower);

      model.metadata.github.reverified = true;
      const reasons = buildGitHubIncompleteReasons(model.metadata.github);
      model.metadata.github.incompleteReasons = reasons;
      model.metadata.github.incompleteScope = reasons.length > 0;

      const cleanModel = sanitizeReportForOutput(model, {
        secrets: getRedactionSecrets(),
        redactLocalPaths: true,
      });

      return {
        ok: true,
        model: cleanModel,
        sessionEpoch: session.epoch,
        accountHash,
        repoHash,
        verifiedAt,
        authLeaseTtlMs,
        tokenScopeBanner,
        rateLimit: { ...profile.rateLimit },
      };
    } catch (err) {
      if (err instanceof PrivateGitHubError) throw err;
      if (controller.signal.aborted || isAbortLike(err)) {
        assertNotSuperseded(session, startEpoch, profile, repoLower);
        throw new PrivateGitHubError('aborted', 'Request cancelled.', { status: 499 });
      }
      throw new PrivateGitHubError('github_error', redactText(err?.message || 'GitHub read error.'), {
        status: 502,
      });
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      session.activeAborts.delete(abortEntry);
    }
  }

  // Re-probe ALL sources already loaded into the session (PLAN v3 + PLAN v4 Actions jobs):
  // PR metadata, Contents, Linked Issues (<=5), CI check-runs, CI status, CI Actions jobs (<=3 runs).
  async function checkPr({
    pairCode,
    bridgeSessionId,
    expectedEpoch,
    profileId,
    repo,
    prNumber,
    expectedHeadSha = '',
    expectedBaseSha = '',
    probedSources = {},
    trigger = 'action',
    signal: callerSignal,
  } = {}) {
    const { session, profile } = requireSession(pairCode, bridgeSessionId, expectedEpoch, {
      profileId,
      repo,
    });
    const normRepo = normalizeRepo(repo);
    const repoLower = normRepo.toLowerCase();
    const prNum = Number(prNumber);
    if (!Number.isSafeInteger(prNum) || prNum < 1) {
      throw new PrivateGitHubError('invalid_pr_number', 'Invalid pull request number.', {
        status: 400,
      });
    }

    // Periodic check quota protection: skip probing when remaining quota <= 5, keep lease ticking.
    if (
      trigger === 'periodic' &&
      profile.rateLimit.remaining !== null &&
      profile.rateLimit.remaining <= PERIODIC_LOW_QUOTA_THRESHOLD
    ) {
      return {
        ok: true,
        skippedReason: 'rate_limit_low',
        leaseStatus: 'expiring',
        verifiedAt: null,
        rateLimit: { ...profile.rateLimit },
        sessionEpoch: session.epoch,
      };
    }

    const startEpoch = session.epoch;
    const controller = new AbortController();
    const abortEntry = { controller, repoLower };
    session.activeAborts.add(abortEntry);
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const transport = createPrivateGitHubTransport({
        profile,
        fetcher: baseFetcher,
        rateLimit: profile.rateLimit,
        timeoutMs,
      });

      const handle401 = () => {
        forceRevokeAccount(profile, 'token_expired');
        throw new PrivateGitHubError('token_expired', 'GitHub token expired or revoked.', {
          status: 401,
          details: { scope: 'account', accountHash: profile.accountHash },
        });
      };

      // Probe 1: PR metadata / HEAD.
      let prRes;
      try {
        prRes = await fetchJsonChecked(
          transport.fetcher,
          `${GITHUB_API_ORIGIN}/repos/${normRepo}/pulls/${prNum}`,
          { signal: controller.signal },
        );
      } catch (err) {
        if (err instanceof PrivateGitHubError && ['token_expired', 'overprivileged_token', 'redirect_blocked', 'access_revoked', 'repo_revoked', 'aborted'].includes(err.code)) {
          throw err;
        }
        if (controller.signal.aborted || isAbortLike(err)) throw err;
        assertNotSuperseded(session, startEpoch, profile, repoLower);
        return {
          ok: true,
          transientError: true,
          transientErrorSources: ['pr'],
          skippedReason: 'upstream_5xx',
          leaseStatus: 'expiring',
          verifiedAt: null,
          rateLimit: { ...profile.rateLimit },
          sessionEpoch: session.epoch,
        };
      }
      if (!prRes.ok) {
        if (prRes.status === 401) handle401();
        if (prRes.rateLimited) {
          assertNotSuperseded(session, startEpoch, profile, repoLower);
          return {
            ok: true,
            rateLimited: true,
            skippedReason: 'rate_limited',
            leaseStatus: 'expiring',
            verifiedAt: null,
            resetAt: prRes.resetAt || profile.rateLimit.resetAt || null,
            rateLimit: { ...profile.rateLimit },
            sessionEpoch: session.epoch,
          };
        }
        if (prRes.status === 403 || prRes.status === 404) {
          profile.activeRepos.delete(repoLower);
          profile.revokedRepos.add(repoLower);
          session.epoch += 1;
          return {
            ok: false,
            code: 'access_revoked',
            scope: 'repo',
            repo: normRepo,
            repoHash: computeRepoHash(normRepo),
            accountHash: profile.accountHash,
            sessionEpoch: session.epoch,
          };
        }
        // Any other error (including 5xx): never revoke repo/account; block confirmation & keep lease ticking.
        assertNotSuperseded(session, startEpoch, profile, repoLower);
        return {
          ok: true,
          transientError: true,
          httpStatus: prRes.status,
          transientErrorSources: ['pr'],
          skippedReason: 'upstream_5xx',
          leaseStatus: 'expiring',
          verifiedAt: null,
          rateLimit: { ...profile.rateLimit },
          sessionEpoch: session.epoch,
        };
      }

      const snap = normalizePrPayload(prRes.data);
      const headChanged = Boolean(
        (expectedHeadSha && snap.headSha !== String(expectedHeadSha).toLowerCase()) ||
          (expectedBaseSha && snap.baseSha !== String(expectedBaseSha).toLowerCase()),
      );

      const partialRevocations = {
        contents: false,
        issues: [],
        ciChecks: false,
        ciStatuses: false,
        ciActions: false,
        ciActionsRunIds: [],
      };
      let anyRateLimited = false;
      let anyTransientError = false;
      const transientErrorSources = [];

      const runSecondaryProbe = async (sourceName, fn) => {
        try {
          await fn();
        } catch (err) {
          if (err instanceof PrivateGitHubError && ['token_expired', 'overprivileged_token', 'redirect_blocked', 'access_revoked', 'session_superseded', 'aborted'].includes(err.code)) {
            throw err;
          }
          if (controller.signal.aborted || isAbortLike(err)) throw err;
          anyTransientError = true;
          transientErrorSources.push(sourceName);
        }
      };

      // Probe 2: Contents (1 representative file pinned at expectedHeadSha).
      if (probedSources?.sampleContentPath && isSafeRepoPath(probedSources.sampleContentPath)) {
        const refSha = expectedHeadSha || snap.headSha;
        await runSecondaryProbe('contents', async () => {
          const cRes = await transport.fetcher(
            `${GITHUB_API_ORIGIN}/repos/${normRepo}/contents/${encodeRepoPath(probedSources.sampleContentPath)}?ref=${encodeURIComponent(refSha)}`,
            { method: 'GET', signal: controller.signal, headers: { Accept: 'application/vnd.github.raw+json' } },
          );
          if (cRes.status === 401) handle401();
          if (!cRes.ok) {
            let body = '';
            try {
              body = await cRes.clone().text();
            } catch {
              // Ignore clone errors.
            }
            if (isRateLimitResponse(cRes, body)) anyRateLimited = true;
            else if (cRes.status === 403 || cRes.status === 404) partialRevocations.contents = true;
            else {
              anyTransientError = true;
              transientErrorSources.push('contents');
            }
          }
        });
      }

      // Probe 3: Linked Issues (<= 5 that were previously loaded with status === 'ok').
      const loadedIssueRefs = Array.isArray(probedSources?.loadedIssueRefs)
        ? probedSources.loadedIssueRefs.slice(0, 5)
        : [];
      for (const ref of loadedIssueRefs) {
        const issueRepo = normalizeRepo(ref?.fullRepo || '');
        const issueNum = Number(ref?.number);
        if (!issueRepo || !Number.isSafeInteger(issueNum) || issueNum < 1) continue;
        const issueRepoLower = issueRepo.toLowerCase();
        const key = String(ref?.key || `${issueRepoLower}#${issueNum}`);
        if (!profile.activeRepos.has(issueRepoLower) || profile.revokedRepos.has(issueRepoLower)) {
          partialRevocations.issues.push({ key, hash: sha256Hex16(key), httpStatus: 403 });
          continue;
        }
        await runSecondaryProbe('issue', async () => {
          const iRes = await fetchJsonChecked(
            transport.fetcher,
            `${GITHUB_API_ORIGIN}/repos/${issueRepo}/issues/${issueNum}`,
            { signal: controller.signal },
          );
          if (!iRes.ok) {
            if (iRes.status === 401) handle401();
            if (iRes.rateLimited) anyRateLimited = true;
            else if ([403, 404, 410].includes(iRes.status)) {
              partialRevocations.issues.push({
                key,
                hash: sha256Hex16(key),
                httpStatus: iRes.status,
              });
            } else {
              anyTransientError = true;
              transientErrorSources.push('issue');
            }
          }
        });
      }

      const probeHeadSha = String(expectedHeadSha || snap.headSha).toLowerCase();

      // Probe 4a: CI check-runs?per_page=1 (only if loaded).
      if (probedSources?.loadedCheckRuns) {
        await runSecondaryProbe('ci_checks', async () => {
          const crRes = await fetchJsonChecked(
            transport.fetcher,
            `${GITHUB_API_ORIGIN}/repos/${normRepo}/commits/${probeHeadSha}/check-runs?per_page=1`,
            { signal: controller.signal },
          );
          if (!crRes.ok) {
            if (crRes.status === 401) handle401();
            if (crRes.rateLimited) anyRateLimited = true;
            else if (crRes.status === 403 || crRes.status === 404) partialRevocations.ciChecks = true;
            else {
              anyTransientError = true;
              transientErrorSources.push('ci_checks');
            }
          }
        });
      }

      // Probe 4b: CI commit status?per_page=1 (only if loaded).
      if (probedSources?.loadedStatuses) {
        await runSecondaryProbe('ci_statuses', async () => {
          const stRes = await fetchJsonChecked(
            transport.fetcher,
            `${GITHUB_API_ORIGIN}/repos/${normRepo}/commits/${probeHeadSha}/status?per_page=1`,
            { signal: controller.signal },
          );
          if (!stRes.ok) {
            if (stRes.status === 401) handle401();
            if (stRes.rateLimited) anyRateLimited = true;
            else if (stRes.status === 403 || stRes.status === 404) partialRevocations.ciStatuses = true;
            else {
              anyTransientError = true;
              transientErrorSources.push('ci_statuses');
            }
          }
        });
      }

      // Probe 5 (PLAN v4): CI Actions jobs?per_page=1 (only when fetchedRunIds present, <= 3 runs).
      const fetchedRunIds = Array.isArray(probedSources?.fetchedRunIds)
        ? [...new Set(probedSources.fetchedRunIds.map((r) => String(r)).filter((r) => /^[1-9]\d*$/.test(r)))].slice(
            0,
            MAX_REPROBE_ACTION_RUNS,
          )
        : [];
      for (const runId of fetchedRunIds) {
        await runSecondaryProbe('ci_actions', async () => {
          const jRes = await fetchJsonChecked(
            transport.fetcher,
            `${GITHUB_API_ORIGIN}/repos/${normRepo}/actions/runs/${runId}/jobs?per_page=1`,
            { signal: controller.signal },
          );
          if (!jRes.ok) {
            if (jRes.status === 401) handle401();
            if (jRes.rateLimited) anyRateLimited = true;
            else if (jRes.status === 403 || jRes.status === 404) {
              partialRevocations.ciActions = true;
              partialRevocations.ciActionsRunIds.push(runId);
            } else {
              anyTransientError = true;
              transientErrorSources.push('ci_actions');
            }
          }
        });
      }

      // Server-side late-response guard right before sending JSON.
      assertNotSuperseded(session, startEpoch, profile, repoLower);

      const hasPartial = Boolean(
        partialRevocations.contents ||
          partialRevocations.issues.length > 0 ||
          partialRevocations.ciChecks ||
          partialRevocations.ciStatuses ||
          partialRevocations.ciActions,
      );
      const uniqueTransientSources = [...new Set(transientErrorSources)];
      const needsReverify = anyRateLimited || anyTransientError;
      const verifiedAt = needsReverify ? null : new Date(clock()).toISOString();
      const skippedReason = anyRateLimited
        ? 'rate_limited'
        : anyTransientError
          ? 'upstream_5xx'
          : null;

      return {
        ok: true,
        headChanged,
        newHeadSha: snap.headSha,
        newBaseSha: snap.baseSha,
        rateLimited: anyRateLimited,
        transientError: anyTransientError,
        transientErrorSources: uniqueTransientSources,
        skippedReason,
        leaseStatus: needsReverify ? 'expiring' : 'valid',
        verifiedAt,
        hasPartialRevocations: hasPartial,
        partialRevocations,
        rateLimit: { ...profile.rateLimit },
        sessionEpoch: session.epoch,
      };
    } catch (err) {
      if (err instanceof PrivateGitHubError) throw err;
      if (controller.signal.aborted || isAbortLike(err)) {
        assertNotSuperseded(session, startEpoch, profile, repoLower);
        throw new PrivateGitHubError('aborted', 'Check aborted.', { status: 499 });
      }
      throw new PrivateGitHubError('network_error', redactText(err?.message || 'Check failed.'), {
        status: 502,
      });
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      session.activeAborts.delete(abortEntry);
    }
  }

  return {
    mode,
    isLive,
    tokenScopeBanner,
    authLeaseTtlMs,
    fixtureState,
    pairCodesByProfile,
    multiGrantCodes,
    getRedactionSecrets,
    redactText,
    findGrant,
    pair,
    status,
    switchAccount,
    revokeRepo,
    revokeAccount,
    loadPr,
    checkPr,
  };
}
