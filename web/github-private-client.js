// Browser-safe loopback-only client and cross-tab sync bus for DF-606 Private GitHub PR review.
// Zero external network calls, zero GitHub credentials in browser, credentials: 'omit'.
import {
  AUTH_LEASE_TTL_MS,
  PRIVATE_SYNC_CHANNEL,
  PRIVATE_SYNC_SIGNAL_KEY,
  computeRepoHash,
  evaluatePrivateAuthLease,
} from '../src/github-private-state.mjs';

export const PRIVATE_PAIR_COMMAND = 'npm start -- --github-fixture';
export const PERIODIC_CHECK_INTERVAL_MS = 60_000;
export const FOCUS_CHECK_DEBOUNCE_MS = 30_000;

const ALLOWED_PRIVATE_ENDPOINTS = new Set([
  '/api/github-private/pair',
  '/api/github-private/status',
  '/api/github-private/load',
  '/api/github-private/check',
  '/api/github-private/switch-account',
  '/api/github-private/revoke-repo',
  '/api/github-private/revoke-account',
]);

export class PrivateGitHubClientError extends Error {
  constructor(code, message = '', { status = 0, details = null } = {}) {
    super(message || code);
    this.name = 'PrivateGitHubClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isPrivateLoopbackOrigin(loc = typeof location !== 'undefined' ? location : null) {
  return Boolean(
    loc &&
      loc.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(loc.hostname),
  );
}

export function isAllowedPrivateBase(baseUrl, loc = typeof location !== 'undefined' ? location : null) {
  if (baseUrl === '' || baseUrl === undefined || baseUrl === null) {
    return isPrivateLoopbackOrigin(loc);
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
  return isPrivateLoopbackOrigin(loc) ? '' : 'http://127.0.0.1:4173';
}

export async function requestPrivateGitHubApi(endpoint, payload = {}, opts = {}) {
  if (!ALLOWED_PRIVATE_ENDPOINTS.has(endpoint)) {
    throw new PrivateGitHubClientError('external_host_blocked', 'Endpoint not allowed.');
  }
  const loc = opts.location ?? (typeof location !== 'undefined' ? location : null);
  const baseUrl = resolveBaseUrl(opts.baseUrl, loc);
  if (!isAllowedPrivateBase(baseUrl, loc)) {
    throw new PrivateGitHubClientError(
      'external_host_blocked',
      'Private GitHub bridge only connects to loopback 127.0.0.1.',
    );
  }
  const pairCode = typeof opts.pairCode === 'string' ? opts.pairCode.trim() : '';
  if (!pairCode) {
    throw new PrivateGitHubClientError(
      'pairing_required',
      'Private pairing code is required.',
      { status: 403 },
    );
  }
  if (pairCode === 'local') {
    throw new PrivateGitHubClientError(
      'invalid_pairing',
      'Static local header is rejected for private mode.',
      { status: 403 },
    );
  }
  const fetcher = opts.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') {
    throw new PrivateGitHubClientError('bridge_offline', 'Fetch API unavailable.');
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
        'X-DiffFox-Private-Pair': pairCode,
      },
      body: JSON.stringify(payload || {}),
    });
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') {
      throw new PrivateGitHubClientError('aborted', 'Request cancelled.');
    }
    throw new PrivateGitHubClientError(
      'bridge_offline',
      'Could not connect to private GitHub bridge on 127.0.0.1.',
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new PrivateGitHubClientError('bridge_offline', 'Invalid response from bridge.', {
      status: response.status,
    });
  }

  if (!response.ok) {
    const code = data?.code || (response.status === 401 ? 'access_revoked' : 'github_private_error');
    const details = {};
    if (data?.resetAt) details.resetAt = data.resetAt;
    if (data?.repoHash) details.repoHash = data.repoHash;
    if (data?.accountHash) details.accountHash = data.accountHash;
    if (data?.scope) details.scope = data.scope;
    throw new PrivateGitHubClientError(code, data?.error || code, {
      status: response.status,
      details: Object.keys(details).length ? details : null,
    });
  }
  return data;
}

// Hash-only cross-tab sync bus using BroadcastChannel + storage event fallback.
// Signal payloads contain ONLY opaque hashes, event type, resource tag, and epoch (zero private content).
export function createPrivateSyncBus({
  onSignal = () => {},
  channelFactory = typeof BroadcastChannel !== 'undefined' ? (name) => new BroadcastChannel(name) : null,
  storage = null,
  windowObj = typeof window !== 'undefined' ? window : null,
} = {}) {
  const seenEventIds = new Set();
  const tabId = Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
  let channel = null;

  const sanitizeSignal = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.type || '');
    if (!['revoke_repo', 'revoke_account', 'switch_account', 'partial_revoke', 'lease_expired'].includes(type)) {
      return null;
    }
    const eventId = typeof raw.eventId === 'string' && raw.eventId ? raw.eventId : '';
    if (!eventId || seenEventIds.has(eventId)) return null;
    seenEventIds.add(eventId);
    if (seenEventIds.size > 200) {
      const oldest = seenEventIds.values().next().value;
      seenEventIds.delete(oldest);
    }
    return {
      eventId,
      originTab: typeof raw.originTab === 'string' ? raw.originTab : '',
      type,
      accountHash: typeof raw.accountHash === 'string' ? raw.accountHash : '',
      repoHash: typeof raw.repoHash === 'string' ? raw.repoHash : '',
      epoch: Number.isInteger(raw.epoch) ? raw.epoch : 0,
      resource: typeof raw.resource === 'string' ? raw.resource : '',
      issueHash: typeof raw.issueHash === 'string' ? raw.issueHash : '',
      issueHashes: Array.isArray(raw.issueHashes)
        ? raw.issueHashes.filter((h) => typeof h === 'string')
        : [],
      ts: Number(raw.ts) || Date.now(),
    };
  };

  const handleIncoming = (raw) => {
    const sig = sanitizeSignal(raw);
    if (!sig || sig.originTab === tabId) return;
    onSignal(sig);
  };

  if (typeof channelFactory === 'function') {
    try {
      channel = channelFactory(PRIVATE_SYNC_CHANNEL);
      channel.onmessage = (ev) => handleIncoming(ev?.data);
    } catch {
      channel = null;
    }
  }

  const onStorage = (ev) => {
    if (ev?.key !== PRIVATE_SYNC_SIGNAL_KEY || !ev.newValue) return;
    try {
      handleIncoming(JSON.parse(ev.newValue));
    } catch {
      // Ignore malformed storage event.
    }
  };
  if (windowObj && typeof windowObj.addEventListener === 'function') {
    windowObj.addEventListener('storage', onStorage);
  }

  function broadcast({ type, accountHash = '', repoHash = '', epoch = 0, resource = '', issueHash = '', issueHashes = [] }) {
    const sig = {
      eventId: tabId + ':' + Math.random().toString(36).slice(2, 10) + ':' + Date.now(),
      originTab: tabId,
      type,
      accountHash,
      repoHash,
      epoch,
      resource,
      issueHash,
      issueHashes,
      ts: Date.now(),
    };
    seenEventIds.add(sig.eventId);
    if (channel && typeof channel.postMessage === 'function') {
      try {
        channel.postMessage(sig);
      } catch {
        // Ignore closed channel errors.
      }
    }
    const store = storage;
    if (store && typeof store.setItem === 'function') {
      try {
        store.setItem(PRIVATE_SYNC_SIGNAL_KEY, JSON.stringify(sig));
      } catch {
        // Ignore quota/security storage errors.
      }
    }
    return sig;
  }

  function close() {
    if (channel && typeof channel.close === 'function') {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (windowObj && typeof windowObj.removeEventListener === 'function') {
      windowObj.removeEventListener('storage', onStorage);
    }
  }

  return { tabId, broadcast, close };
}

// Stateful browser-side session controller enforcing clientEpoch / loadToken late-response blocking.
export function createPrivateGitHubClient({
  baseUrl,
  fetcher,
  location,
  clock = () => Date.now(),
} = {}) {
  const state = {
    pairCode: '',
    bridgeSessionId: '',
    sessionEpoch: 0,
    clientEpoch: 0,
    activeLoadToken: 0,
    mode: 'fixture',
    tokenScopeBanner: '',
    authLeaseTtlMs: AUTH_LEASE_TTL_MS,
    activeProfile: null,
    allowedProfiles: [],
    lastFocusCheckAt: 0,
  };

  function apiOpts(signal, overridePairCode = null) {
    return {
      baseUrl,
      fetcher,
      location,
      signal,
      pairCode: overridePairCode ?? state.pairCode,
    };
  }

  function getSnapshot() {
    return {
      paired: Boolean(state.bridgeSessionId),
      mode: state.mode,
      tokenScopeBanner: state.tokenScopeBanner,
      authLeaseTtlMs: state.authLeaseTtlMs,
      sessionEpoch: state.sessionEpoch,
      clientEpoch: state.clientEpoch,
      activeProfile: state.activeProfile ? { ...state.activeProfile } : null,
      allowedProfiles: state.allowedProfiles.map((p) => ({ ...p })),
      accountHash: state.activeProfile?.accountHash || '',
    };
  }

  function bumpClientEpoch() {
    state.clientEpoch += 1;
    state.activeLoadToken += 1;
    return { clientEpoch: state.clientEpoch, loadToken: state.activeLoadToken };
  }

  function isCurrentResponse(clientEpoch, loadToken, accountHash, repo) {
    if (clientEpoch !== state.clientEpoch) return false;
    if (loadToken !== null && loadToken !== state.activeLoadToken) return false;
    if (accountHash && state.activeProfile?.accountHash !== accountHash) return false;
    if (repo) {
      const lower = String(repo).toLowerCase();
      const allowed = (state.activeProfile?.allowedRepos || []).map((r) => r.toLowerCase());
      if (!allowed.includes(lower)) return false;
    }
    return true;
  }

  async function pair({ pairCode, profileId = null, signal } = {}) {
    const cleanCode = String(pairCode || '').trim();
    const res = await requestPrivateGitHubApi(
      '/api/github-private/pair',
      profileId ? { profileId } : {},
      apiOpts(signal, cleanCode),
    );
    state.pairCode = cleanCode;
    state.bridgeSessionId = res.bridgeSessionId;
    state.sessionEpoch = res.sessionEpoch;
    state.mode = res.mode;
    state.tokenScopeBanner = res.tokenScopeBanner;
    state.authLeaseTtlMs = res.authLeaseTtlMs || AUTH_LEASE_TTL_MS;
    state.activeProfile = res.activeProfile;
    state.allowedProfiles = res.allowedProfiles || [];
    bumpClientEpoch();
    return { ...res, snapshot: getSnapshot() };
  }

  async function switchAccount(targetProfileId, { signal } = {}) {
    const prevEpoch = state.clientEpoch;
    const res = await requestPrivateGitHubApi(
      '/api/github-private/switch-account',
      {
        bridgeSessionId: state.bridgeSessionId,
        expectedEpoch: state.sessionEpoch,
        targetProfileId,
      },
      apiOpts(signal),
    );
    if (prevEpoch !== state.clientEpoch) {
      return { superseded: true, snapshot: getSnapshot() };
    }
    state.bridgeSessionId = res.bridgeSessionId;
    state.sessionEpoch = res.sessionEpoch;
    state.activeProfile = res.activeProfile;
    state.allowedProfiles = res.allowedProfiles || [];
    bumpClientEpoch();
    return { ...res, superseded: false, snapshot: getSnapshot() };
  }

  async function loadPr({ repo, prNumber, signal } = {}) {
    const { clientEpoch, loadToken } = bumpClientEpoch();
    const expectedAccountHash = state.activeProfile?.accountHash || '';
    const res = await requestPrivateGitHubApi(
      '/api/github-private/load',
      {
        bridgeSessionId: state.bridgeSessionId,
        expectedEpoch: state.sessionEpoch,
        profileId: state.activeProfile?.id,
        repo,
        prNumber,
      },
      apiOpts(signal),
    );
    if (!isCurrentResponse(clientEpoch, loadToken, expectedAccountHash, repo)) {
      return { superseded: true, model: null };
    }
    state.sessionEpoch = res.sessionEpoch;
    return { ...res, superseded: false, repoHash: computeRepoHash(repo) };
  }

  async function checkPr({ model, trigger = 'action', signal } = {}) {
    const gh = model?.metadata?.github;
    const priv = gh?.privateBridge;
    const repo = model?.metadata?.repo;
    const prNumber = model?.metadata?.pr;
    if (!gh || !priv || !repo || !prNumber) {
      return { ok: true, skippedReason: 'not_applicable' };
    }
    const clientEpoch = state.clientEpoch;
    const expectedAccountHash = priv.accountHash || '';
    try {
      const res = await requestPrivateGitHubApi(
        '/api/github-private/check',
        {
          bridgeSessionId: state.bridgeSessionId,
          expectedEpoch: state.sessionEpoch,
          profileId: state.activeProfile?.id || priv.profileId,
          repo,
          prNumber: Number(prNumber),
          expectedHeadSha: gh.headSha || model.metadata.headSha || '',
          expectedBaseSha: gh.baseTipSha || model.metadata.baseSha || '',
          probedSources: priv.probedSources || {},
          trigger,
        },
        apiOpts(signal),
      );
      if (clientEpoch !== state.clientEpoch || expectedAccountHash !== state.activeProfile?.accountHash) {
        return { superseded: true };
      }
      if (Number.isInteger(res?.sessionEpoch)) state.sessionEpoch = res.sessionEpoch;
      return { ...res, superseded: false };
    } catch (err) {
      if (clientEpoch !== state.clientEpoch) {
        return { superseded: true };
      }
      if (err?.code === 'bridge_offline' || err?.code === 'network_error') {
        const lease = evaluatePrivateAuthLease(
          model,
          { privateAuthState: { status: 'expiring', reason: 'bridge_offline', verifiedAt: priv.verifiedAt, authLeaseTtlMs: priv.authLeaseTtlMs } },
          clock(),
        );
        return {
          ok: true,
          offline: true,
          skippedReason: 'bridge_offline',
          leaseStatus: lease.expired ? 'expired' : 'expiring',
          verifiedAt: null,
          superseded: false,
        };
      }
      throw err;
    }
  }

  async function revokeRepo(repo, { signal } = {}) {
    const res = await requestPrivateGitHubApi(
      '/api/github-private/revoke-repo',
      {
        bridgeSessionId: state.bridgeSessionId,
        expectedEpoch: state.sessionEpoch,
        profileId: state.activeProfile?.id,
        repo,
      },
      apiOpts(signal),
    );
    state.sessionEpoch = res.sessionEpoch;
    if (state.activeProfile) {
      state.activeProfile = {
        ...state.activeProfile,
        allowedRepos: res.remainingRepos || [],
      };
    }
    bumpClientEpoch();
    return res;
  }

  async function revokeAccount({ signal } = {}) {
    const accountHash = state.activeProfile?.accountHash || '';
    let res = { ok: true, scope: 'account', accountHash, sessionEpoch: state.sessionEpoch + 1 };
    if (state.bridgeSessionId) {
      res = await requestPrivateGitHubApi(
        '/api/github-private/revoke-account',
        {
          bridgeSessionId: state.bridgeSessionId,
          expectedEpoch: state.sessionEpoch,
          profileId: state.activeProfile?.id,
        },
        apiOpts(signal),
      );
    }
    clearSessionLocal();
    return res;
  }

  function clearSessionLocal() {
    state.bridgeSessionId = '';
    state.sessionEpoch = 0;
    state.activeProfile = null;
    state.allowedProfiles = [];
    bumpClientEpoch();
  }

  function shouldRunFocusCheck(nowMs = clock()) {
    if (nowMs - state.lastFocusCheckAt < FOCUS_CHECK_DEBOUNCE_MS) return false;
    state.lastFocusCheckAt = nowMs;
    return true;
  }

  return {
    getSnapshot,
    bumpClientEpoch,
    isCurrentResponse,
    pair,
    switchAccount,
    loadPr,
    checkPr,
    revokeRepo,
    revokeAccount,
    clearSessionLocal,
    shouldRunFocusCheck,
  };
}
