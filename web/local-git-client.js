// Browser-safe loopback-only client for the DiffFox Local Git read-only bridge.
// Zero external network calls, zero tokens, credentials omitted, no Authorization header.

export const LOCAL_GIT_SETUP_COMMAND = 'npm start -- --repo ../project-a';
export const LOCAL_GIT_PAIR_COMMAND = 'npm start -- --pair file --repo ../project-a';

const ALLOWED_ENDPOINTS = new Set([
  '/api/local-git/status',
  '/api/local-git/inspect',
  '/api/local-git/load',
  '/api/local-git/check',
]);

export class LocalGitClientError extends Error {
  constructor(code, message = '', { status = 0, details = null } = {}) {
    super(message || code);
    this.name = 'LocalGitClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isSameOriginLoopback(loc = typeof location !== 'undefined' ? location : null) {
  return Boolean(
    loc &&
      loc.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(loc.hostname),
  );
}

export function isAllowedLoopbackBase(baseUrl, loc = typeof location !== 'undefined' ? location : null) {
  if (baseUrl === '' || baseUrl === undefined || baseUrl === null) {
    return isSameOriginLoopback(loc);
  }
  if (typeof baseUrl !== 'string') return false;
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      (parsed.pathname === '/' || parsed.pathname === '') &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function resolveBaseUrl(baseUrl, loc) {
  if (baseUrl !== undefined && baseUrl !== null) return baseUrl;
  return isSameOriginLoopback(loc) ? '' : 'http://127.0.0.1:4173';
}

export async function requestLocalGitApi(endpoint, payload = {}, opts = {}) {
  if (!ALLOWED_ENDPOINTS.has(endpoint)) {
    throw new LocalGitClientError('external_network_blocked', 'Endpoint not allowed.');
  }
  const loc = opts.location ?? (typeof location !== 'undefined' ? location : null);
  const baseUrl = resolveBaseUrl(opts.baseUrl, loc);
  if (!isAllowedLoopbackBase(baseUrl, loc)) {
    throw new LocalGitClientError(
      'external_network_blocked',
      'Local Git bridge only connects to loopback 127.0.0.1.',
    );
  }
  const sameOrigin = baseUrl === '' ? isSameOriginLoopback(loc) : Boolean(opts.sameOrigin ?? isSameOriginLoopback(loc));
  const pairingCode = typeof opts.pairingCode === 'string' ? opts.pairingCode.trim() : '';
  if (!sameOrigin && !pairingCode) {
    throw new LocalGitClientError(
      'pairing_required',
      'Pairing code required when opening outside http://127.0.0.1.',
    );
  }
  const fetcher = opts.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') {
    throw new LocalGitClientError('bridge_offline', 'Fetch API unavailable.');
  }

  let response;
  try {
    response = await fetcher((baseUrl ? baseUrl.replace(/\/$/, '') : '') + endpoint, {
      method: 'POST',
      signal: opts.signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/json',
        'X-DiffFox': sameOrigin ? 'local' : pairingCode,
      },
      body: JSON.stringify(payload || {}),
    });
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') {
      throw new LocalGitClientError('aborted', 'Local Git request cancelled.');
    }
    throw new LocalGitClientError(
      'bridge_offline',
      'Could not connect to local bridge on 127.0.0.1.',
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new LocalGitClientError('bridge_offline', 'Invalid response from local bridge.', {
      status: response.status,
    });
  }

  if (!response.ok) {
    const code =
      data?.code ||
      (response.status === 403 ? 'invalid_pairing' : response.status === 409 ? 'source_changed' : 'git_error');
    const details = {};
    if (Array.isArray(data?.changedParts)) details.changedParts = data.changedParts;
    if (data?.buckets) details.buckets = data.buckets;
    if (data?.scopeMode) details.scopeMode = data.scopeMode;
    throw new LocalGitClientError(code, data?.error || code, {
      status: response.status,
      details: Object.keys(details).length ? details : null,
    });
  }
  return data;
}

export function fetchLocalGitStatus(opts = {}) {
  return requestLocalGitApi('/api/local-git/status', {}, opts);
}

export function inspectLocalGitRepo(repoId, opts = {}) {
  return requestLocalGitApi('/api/local-git/inspect', { repoId, dir: opts.dir || '' }, opts);
}

export function loadLocalGitSession(params, opts = {}) {
  return requestLocalGitApi(
    '/api/local-git/load',
    {
      repoId: params.repoId,
      scopeMode: params.scopeMode || 'commits',
      baseRef: params.baseRef || 'main',
      headRef: params.headRef || 'HEAD',
      direct: Boolean(params.direct),
      dir: params.dir || '',
      includeUntracked: Boolean(params.includeUntracked),
      task: typeof params.task === 'string' ? params.task : '',
    },
    opts,
  );
}

export function checkLocalGitFreshness(params, opts = {}) {
  return requestLocalGitApi(
    '/api/local-git/check',
    {
      repoId: params.repoId,
      scopeMode: params.scopeMode || 'commits',
      baseRef: params.baseRef || 'main',
      headRef: params.headRef || 'HEAD',
      direct: Boolean(params.direct),
      dir: params.dir || '',
      includeUntracked: Boolean(params.includeUntracked),
      expectedFingerprint: params.expectedFingerprint || '',
      expectedParts: params.expectedParts || {},
    },
    opts,
  );
}

// Automatically verifies the open localGit session against the 127.0.0.1 bridge.
// On drift, offline, or cancel: preserves ALL reviewer notes/results/revokedScope, sets confirm=false,
// and marks review.localGitFreshness so UI, assess(), canApprove(), Markdown, and JSON fail closed.
export async function verifyLocalGitSessionFreshness(model, review, opts = {}) {
  const lg = model?.metadata?.localGit;
  if (!lg || !review) {
    return { applicable: false, verified: true, status: 'not_applicable', changedParts: [] };
  }
  const now = () => new Date().toISOString();
  const persist = () => {
    if (typeof opts.onPersist === 'function') opts.onPersist();
  };
  const shouldCommit = () =>
    typeof opts.shouldCommit !== 'function' || Boolean(opts.shouldCommit());
  try {
    const res = await checkLocalGitFreshness(
      {
        repoId: lg.repoId,
        scopeMode: lg.scopeMode,
        baseRef: lg.baseRef,
        headRef: lg.headRef,
        direct: lg.direct,
        dir: lg.dir,
        includeUntracked: lg.includeUntracked,
        expectedFingerprint: lg.snapshotFingerprint,
        expectedParts: lg.snapshotParts || {},
      },
      opts,
    );
    if (!shouldCommit()) {
      return { applicable: true, verified: false, status: 'superseded', changedParts: [] };
    }
    if (opts.signal?.aborted) {
      review.confirm = false;
      review.localGitFreshness = {
        status: 'unverified_cancelled',
        reason: 'aborted',
        changedParts: [],
        checkedAt: now(),
      };
      persist();
      return { applicable: true, verified: false, status: 'unverified_cancelled', changedParts: [] };
    }
    if (res?.changed) {
      const changedParts = Array.isArray(res.changedParts) ? res.changedParts : [];
      review.confirm = false;
      review.localGitFreshness = {
        status: 'source_changed',
        reason: 'source_changed',
        changedParts,
        checkedAt: res.checkedAt || now(),
      };
      persist();
      return { applicable: true, verified: false, status: 'source_changed', changedParts };
    }
    review.localGitFreshness = {
      status: 'verified',
      reason: 'ok',
      changedParts: [],
      checkedAt: res?.checkedAt || now(),
    };
    persist();
    return { applicable: true, verified: true, status: 'verified', changedParts: [] };
  } catch (err) {
    if (!shouldCommit()) {
      return { applicable: true, verified: false, status: 'superseded', changedParts: [] };
    }
    review.confirm = false;
    const cancelled =
      Boolean(opts.signal?.aborted) || err?.code === 'aborted' || err?.name === 'AbortError';
    const status = cancelled ? 'unverified_cancelled' : 'unverified_offline';
    const reason = cancelled ? 'aborted' : err?.code || 'bridge_offline';
    review.localGitFreshness = {
      status,
      reason,
      changedParts: [],
      checkedAt: now(),
    };
    persist();
    return { applicable: true, verified: false, status, changedParts: [], error: err };
  }
}
