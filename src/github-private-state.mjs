// Pure browser-safe state, zero-private storage, auth lease, and revocation scrubbers
// for DF-606 Private GitHub PR review. Zero node:* imports, zero network calls.
import { sha256Hex16 } from '../src/shared.mjs';

export const AUTH_LEASE_TTL_MS = 300_000;
export const PRIVATE_PROGRESS_PREFIX = 'difffox:v2:ghpriv:prog:';
export const PRIVATE_SYNC_CHANNEL = 'difffox:ghpriv:sync';
export const PRIVATE_SYNC_SIGNAL_KEY = 'difffox:v2:ghpriv:signal';
export const PRIVATE_REVOKED_BLOCKER_TITLE =
  'Confirmed blocker in revoked or expired scope (content redacted)';
export const PRIVATE_REVOKED_BLOCKER_DETAIL =
  'Original code, paths, quotes, and notes were scrubbed because access was revoked or expired.';
export const PRIVATE_REVOKED_BLOCKER_ACTION =
  'Restore access and re-verify before approving or closing.';
export const TOKEN_SCOPE_BANNER_FIXTURE = 'FIXTURE READ-ONLY · 0 NETWORK';
export const TOKEN_SCOPE_BANNER_LIVE =
  'DIFFFOX READ-ONLY ENFORCED · GITHUB TOKEN SCOPE UNVERIFIED';

export function isPrivateGitHubModel(model) {
  const m = model?.metadata;
  return Boolean(m?.github?.provider === 'github_private' || m?.scope === 'github_private');
}

export function computeRepoHash(repo) {
  return sha256Hex16('repo:' + String(repo || '').trim().toLowerCase());
}

export function computeAccountHash(accountId) {
  return sha256Hex16('account:' + String(accountId || '').trim().toLowerCase());
}

export function privateProgressKey(model) {
  const m = model?.metadata || {};
  const gh = m.github || {};
  const priv = gh.privateBridge || {};
  const acctHash =
    typeof priv.accountHash === 'string' && priv.accountHash
      ? priv.accountHash
      : computeAccountHash(priv.profileId || 'unknown');
  const repoHash =
    typeof priv.repoHash === 'string' && priv.repoHash
      ? priv.repoHash
      : computeRepoHash(m.repo || '');
  const identity = {
    scope: 'github_private',
    acctHash,
    repoHash,
    pr: String(m.pr || ''),
    baseSha: gh.mergeBaseSha || m.baseSha || '',
    headSha: gh.headSha || m.headSha || '',
    files: (model?.files || []).map((f) => sha256Hex16('file:' + (f?.path || ''))),
    nodes: (model?.nodes || []).map((n) => [sha256Hex16('node:' + (n?.id || '')), n?.state || '']),
  };
  const sessHash = sha256Hex16(JSON.stringify(identity));
  return `${PRIVATE_PROGRESS_PREFIX}${acctHash}:${repoHash}:${sessHash}`;
}

export function hashPrivateFilePath(filePath) {
  return sha256Hex16('file:' + String(filePath || ''));
}

export function hashPrivateRowKey(rowKey) {
  return sha256Hex16('row:' + String(rowKey || ''));
}

// Serialize strictly anonymized progress hashes ONLY.
// Never stores real paths, quotes, PR/Issue titles, tokens, pair codes, or free-text notes.
export function serializePrivateProgress(model, rows = [], review = {}) {
  const validFiles = new Set((model?.files || []).map((f) => f?.path).filter(Boolean));
  const viewedSet = new Set();
  for (const p of Array.isArray(review?.viewed) ? review.viewed : []) {
    if (typeof p === 'string' && validFiles.has(p)) {
      viewedSet.add(hashPrivateFilePath(p));
    }
  }
  const checklistStates = {};
  const rowKeys = new Set((Array.isArray(rows) ? rows : []).map((r) => r?.key).filter(Boolean));
  const results = review?.results && typeof review.results === 'object' ? review.results : {};
  for (const [rk, val] of Object.entries(results)) {
    if (rowKeys.size > 0 && !rowKeys.has(rk)) continue;
    if (val?.status === 'pass' || val?.status === 'fail') {
      checklistStates[hashPrivateRowKey(rk)] = val.status;
    }
  }
  return {
    v: 1,
    viewedHashes: [...viewedSet].sort(),
    checklistStates,
    outside: Boolean(review?.outside),
    testsFailed: Boolean(review?.testsFailed),
  };
}

// Hydrate anonymized progress hashes back into an authorized in-memory review session.
// Always forces confirm=false and leaves all free-text notes empty (RAM-only policy).
export function hydratePrivateProgress(model, rows = [], defaults = {}, rawSaved = null) {
  const out = {
    ...defaults,
    confirm: false,
    viewed: [],
    results: {},
    notes: [],
    summary: '',
    conflictNotes: {},
  };
  if (!rawSaved || typeof rawSaved !== 'object') return out;

  const viewedHashes = new Set(Array.isArray(rawSaved.viewedHashes) ? rawSaved.viewedHashes : []);
  out.viewed = (model?.files || [])
    .map((f) => f?.path)
    .filter((p) => typeof p === 'string' && viewedHashes.has(hashPrivateFilePath(p)));

  const states =
    rawSaved.checklistStates && typeof rawSaved.checklistStates === 'object'
      ? rawSaved.checklistStates
      : {};
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r?.key) continue;
    const st = states[hashPrivateRowKey(r.key)];
    if (st === 'pass' || st === 'fail') {
      out.results[r.key] = { status: st, note: '' };
    }
  }
  out.outside = Boolean(rawSaved.outside);
  out.testsFailed = Boolean(rawSaved.testsFailed);
  return out;
}

// Purge only matching anonymized progress partitions; never touch locale or unrelated repos/accounts.
export function purgePrivateStorage(store, { accountHash, repoHash = null } = {}) {
  if (!store || typeof accountHash !== 'string' || !accountHash) return 0;
  const prefix = `${PRIVATE_PROGRESS_PREFIX}${accountHash}:${repoHash ? `${repoHash}:` : ''}`;
  const toDelete = [];
  if (typeof store.length === 'number' && typeof store.key === 'function') {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (typeof k === 'string' && k.startsWith(prefix)) toDelete.push(k);
    }
  } else if (typeof store.keys === 'function') {
    for (const k of store.keys()) {
      if (typeof k === 'string' && k.startsWith(prefix)) toDelete.push(k);
    }
  }
  for (const k of toDelete) {
    if (typeof store.removeItem === 'function') store.removeItem(k);
  }
  return toDelete.length;
}

export function evaluatePrivateAuthLease(model, review = null, nowMs = Date.now()) {
  if (!isPrivateGitHubModel(model)) {
    return {
      applicable: false,
      status: 'not_applicable',
      remainingMs: null,
      expired: false,
      blocksReady: false,
      blocksFullExport: false,
      reason: '',
    };
  }
  const priv = model?.metadata?.github?.privateBridge || {};
  const auth = review?.privateAuthState || priv.authState || {};
  const ttlRaw = Number(auth.authLeaseTtlMs ?? priv.authLeaseTtlMs);
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : AUTH_LEASE_TTL_MS;

  if (auth.status === 'account_revoked') {
    return {
      applicable: true,
      status: 'account_revoked',
      remainingMs: 0,
      expired: true,
      blocksReady: true,
      blocksFullExport: true,
      reason: auth.reason || 'token_expired',
    };
  }
  if (auth.status === 'repo_revoked') {
    return {
      applicable: true,
      status: 'repo_revoked',
      remainingMs: 0,
      expired: true,
      blocksReady: true,
      blocksFullExport: true,
      reason: auth.reason || 'access_revoked',
    };
  }
  if (auth.status === 'lease_expired') {
    return {
      applicable: true,
      status: 'expired',
      remainingMs: 0,
      expired: true,
      blocksReady: true,
      blocksFullExport: true,
      reason: auth.reason || 'auth_lease_expired',
    };
  }

  const verifiedAtRaw = auth.verifiedAt ?? priv.verifiedAt ?? null;
  const verifiedAtMs = typeof verifiedAtRaw === 'number' ? verifiedAtRaw : Date.parse(String(verifiedAtRaw || ''));
  const hasVerifiedAt = Number.isFinite(verifiedAtMs) && verifiedAtMs > 0;
  const elapsedMs = hasVerifiedAt ? Math.max(0, nowMs - verifiedAtMs) : 0;
  const remainingMs = hasVerifiedAt ? Math.max(0, ttlMs - elapsedMs) : ttlMs;
  const isPastTtl = hasVerifiedAt && elapsedMs >= ttlMs;

  if (auth.status === 'expiring' || isPastTtl) {
    if (isPastTtl) {
      return {
        applicable: true,
        status: 'expired',
        remainingMs: 0,
        expired: true,
        blocksReady: true,
        blocksFullExport: true,
        reason: auth.reason || 'auth_lease_expired',
      };
    }
    return {
      applicable: true,
      status: 'expiring',
      remainingMs,
      expired: false,
      blocksReady: true,
      blocksFullExport: true,
      reason: auth.reason || 'rate_limit_low',
    };
  }

  return {
    applicable: true,
    status: 'valid',
    remainingMs,
    expired: false,
    blocksReady: false,
    blocksFullExport: false,
    reason: 'ok',
  };
}

function recomputeCiCounts(ci) {
  const counts = {
    passed: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
    cancelled: 0,
    unknown: 0,
    shaMismatch: Array.isArray(ci.shaMismatchItems) ? ci.shaMismatchItems.length : 0,
  };
  for (const cr of ci.checkRuns || []) {
    if (Object.hasOwn(counts, cr.state)) counts[cr.state] += 1;
    else counts.unknown += 1;
  }
  for (const st of ci.statuses || []) {
    if (Object.hasOwn(counts, st.state)) counts[st.state] += 1;
    else counts.unknown += 1;
  }
  ci.counts = counts;
  return counts;
}

function pushUnique(arr, value) {
  if (!Array.isArray(arr)) return [value];
  if (!arr.includes(value)) arr.push(value);
  return arr;
}

function countConfirmedBlockers(model, review) {
  let count = 0;
  for (const val of Object.values(review?.results || {})) {
    if (val?.status === 'fail') count += 1;
  }
  for (const val of Object.values(review?.findings || {})) {
    if (val?.status === 'fail') count += 1;
  }
  if (review?.testsFailed) count += 1;
  if (Array.isArray(review?.openIssues)) count += review.openIssues.length;
  return count;
}

function stripActionsFields(entry) {
  const clean = {
    id: entry?.id ?? null,
    name: entry?.name || '(unnamed check)',
    state: entry?.state || 'unknown',
    conclusion: entry?.conclusion ?? null,
    rawStatus: entry?.rawStatus ?? null,
    checkSuiteId: entry?.checkSuiteId ?? null,
    appKey: entry?.appKey ?? '',
    appName: entry?.appName ?? '',
    appSlug: entry?.appSlug ?? '',
    startedAt: entry?.startedAt ?? null,
    completedAt: entry?.completedAt ?? null,
    rerunVerified: false,
    rerunUnverified: true,
    rerunUnverifiedReason: 'actions_access_revoked',
    attemptCount: 1,
    attemptTruncated: false,
  };
  return clean;
}

function rebuildAutoTaskFromContext(ctx) {
  if (!ctx || !Array.isArray(ctx.requirements)) return '';
  return ctx.requirements
    .map((r) => `[${r.id}] ${r.text}`)
    .join('\n');
}

// Scrub only the revoked sources and dependent conclusions/notes while keeping still-permitted data.
export function applyPrivatePartialRevocation(
  model,
  review,
  partialRevocations = {},
  { checkedAt = new Date().toISOString() } = {},
) {
  if (!model?.metadata?.github || !review) return { applied: [], changed: false };
  const gh = model.metadata.github;
  if (!gh.privateBridge) gh.privateBridge = {};
  const priv = gh.privateBridge;
  if (!priv.permissions) priv.permissions = {};
  if (!Array.isArray(gh.incompleteReasons)) gh.incompleteReasons = [];
  if (!Array.isArray(priv.partialRevocations)) priv.partialRevocations = [];

  const applied = [];

  // 1. Contents revoked: wipe source code, diffs, AST nodes, and file/line-bound notes.
  if (partialRevocations.contents) {
    const existingBlockers = countConfirmedBlockers(model, review);
    model.files = [];
    model.nodes = [];
    model.edges = [];
    model.impacts = [];
    model.stats = { diagnostics: [], contracts: [] };
    if (gh.coverage) {
      gh.coverage.analyzed = [];
    }
    model.metadata.skipped = [];
    review.notes = [];
    review.viewed = [];
    review.confirm = false;
    // Strip free-text notes from file/node-bound findings and impact rows.
    const nextFindings = {};
    for (const [fk, fv] of Object.entries(review.findings || {})) {
      if (fv?.status === 'fail') {
        nextFindings[fk] = { status: 'fail', note: '' };
      }
    }
    review.findings = nextFindings;
    const nextResults = {};
    for (const [rk, rv] of Object.entries(review.results || {})) {
      if (rk.startsWith('impact:')) continue;
      if (rv?.status) nextResults[rk] = { status: rv.status, note: '' };
    }
    review.results = nextResults;
    if (existingBlockers > 0) {
      review.privateNeutralBlockers = Math.max(review.privateNeutralBlockers || 0, existingBlockers);
    }
    priv.permissions.contents = 'revoked';
    priv.partialRevocations = pushUnique(priv.partialRevocations, 'contents_revoked');
    gh.incompleteReasons = pushUnique(gh.incompleteReasons, 'contents_revoked');
    gh.incompleteScope = true;
    priv.lastPartialRevokedAt = checkedAt;
    applied.push('contents_revoked');
  }

  // 2. Linked Issues revoked (match by canonical key OR sha256Hex16 hash for cross-tab safety).
  if (Array.isArray(partialRevocations.issues) && partialRevocations.issues.length > 0 && gh.context) {
    const ctx = gh.context;
    const revokedKeys = new Set();
    const revokedHashes = new Set();
    const statusByTarget = new Map();
    for (const item of partialRevocations.issues) {
      if (typeof item === 'string') {
        const lower = item.toLowerCase();
        revokedKeys.add(lower);
        revokedHashes.add(sha256Hex16(lower));
        revokedHashes.add(item);
      } else if (item && typeof item === 'object') {
        if (typeof item.key === 'string' && item.key) {
          const lower = item.key.toLowerCase();
          revokedKeys.add(lower);
          revokedHashes.add(sha256Hex16(lower));
          if (item.httpStatus) statusByTarget.set(lower, item.httpStatus);
        }
        if (typeof item.hash === 'string' && item.hash) {
          revokedHashes.add(item.hash);
          if (item.httpStatus) statusByTarget.set(item.hash, item.httpStatus);
        }
      }
    }

    const matchesIssueKey = (rawKey) => {
      if (typeof rawKey !== 'string' || !rawKey) return false;
      const lower = rawKey.toLowerCase();
      return revokedKeys.has(lower) || revokedHashes.has(sha256Hex16(lower));
    };

    const matchedKeys = new Set();
    const matchedDisplayRefs = new Set();
    const matchedReqIds = new Set();

    ctx.issues = (ctx.issues || []).map((iss) => {
      const k = String(iss?.key || '').toLowerCase();
      if (!matchesIssueKey(k)) return iss;
      matchedKeys.add(k);
      if (iss.displayRef) matchedDisplayRefs.add(iss.displayRef);
      const httpStatus = statusByTarget.get(k) || statusByTarget.get(sha256Hex16(k)) || 403;
      return {
        key: iss.key,
        owner: iss.owner,
        repo: iss.repo,
        fullRepo: iss.fullRepo,
        number: iss.number,
        displayRef: iss.displayRef,
        status: 'issue_revoked',
        httpStatus,
        title: '',
        body: '',
        untrustedWarnings: [],
        sourceBodyHash: null,
      };
    });

    if (matchedKeys.size > 0 || revokedHashes.size > 0) {
      const isRevokedSource = (src) => {
        if (!src || typeof src !== 'object') return false;
        const refStr = String(src.ref || '');
        const cleanRef = refStr.replace(/^issue:/i, '');
        return matchesIssueKey(src.key) || matchesIssueKey(cleanRef);
      };

      const keptReqs = [];
      for (const req of ctx.requirements || []) {
        if (isRevokedSource(req.source)) {
          matchedReqIds.add(req.id);
          continue;
        }
        keptReqs.push(req);
      }
      ctx.requirements = keptReqs;

      const removedConflictKeys = new Set();
      const keptConflicts = [];
      for (const cf of ctx.conflicts || []) {
        if (isRevokedSource(cf.left) || isRevokedSource(cf.right)) {
          removedConflictKeys.add(cf.key);
          continue;
        }
        keptConflicts.push(cf);
      }
      ctx.conflicts = keptConflicts;

      for (const ck of Object.keys(review.conflictNotes || {})) {
        const sc = review.conflictNoteScopes?.[ck];
        const scopeMatches =
          sc &&
          ((Array.isArray(sc.sourceKeys) && sc.sourceKeys.some((sk) => matchesIssueKey(String(sk).replace(/^issue:/i, '')))) ||
            (Array.isArray(sc.sourceRefs) && sc.sourceRefs.some((sr) => matchesIssueKey(String(sr).replace(/^issue:/i, '')))));
        if (removedConflictKeys.has(ck) || scopeMatches) {
          delete review.conflictNotes[ck];
          if (review.conflictNoteScopes) delete review.conflictNoteScopes[ck];
          if (review.conflictDecisions) delete review.conflictDecisions[ck];
        }
      }
      for (const ck of removedConflictKeys) {
        if (review.conflictDecisions) delete review.conflictDecisions[ck];
      }

      // Drop checklist results/notes belonging to revoked issue requirements.
      for (const rk of Object.keys(review.results || {})) {
        const matchesReq = [...matchedReqIds].some((id) => rk.includes(`[${id}]`));
        if (matchesReq) {
          delete review.results[rk];
        }
      }

      // Remove revoked issue keys from probedSources.loadedIssueRefs so we don't keep probing dead issues.
      if (Array.isArray(priv.probedSources?.loadedIssueRefs)) {
        priv.probedSources.loadedIssueRefs = priv.probedSources.loadedIssueRefs.filter(
          (ref) => !matchesIssueKey(ref.key),
        );
      }

      const rebuiltTask = rebuildAutoTaskFromContext(ctx);
      ctx.autoTaskText = rebuiltTask;
      model.metadata.task = rebuiltTask;
      review.task = rebuiltTask;
      review.confirm = false;
      priv.permissions.issues = 'revoked';
      priv.partialRevocations = pushUnique(priv.partialRevocations, 'issue_revoked');
      gh.incompleteReasons = pushUnique(gh.incompleteReasons, 'issue_revoked');
      gh.incompleteScope = true;
      priv.lastPartialRevokedAt = checkedAt;
      applied.push('issue_revoked');
    }
  }

  // 3. CI check-runs revoked.
  if (partialRevocations.ciChecks && gh.ci) {
    const ci = gh.ci;
    ci.checkRuns = [];
    ci.unverifiedReruns = [];
    ci.shaMismatchItems = (ci.shaMismatchItems || []).filter((m) => m.kind !== 'check_run');
    if (priv.probedSources) {
      priv.probedSources.loadedCheckRuns = false;
      priv.probedSources.fetchedRunIds = [];
    }
    delete ci.actionsJobPayloads;
    recomputeCiCounts(ci);
    ci.incompleteReasons = pushUnique(ci.incompleteReasons, 'ci_checks_revoked');
    ci.rollup = 'unverified';
    ci.blocksReady = true;
    review.confirm = false;
    priv.permissions.checks = 'revoked';
    priv.partialRevocations = pushUnique(priv.partialRevocations, 'ci_checks_revoked');
    gh.incompleteReasons = pushUnique(gh.incompleteReasons, 'ci_checks_revoked');
    gh.incompleteScope = true;
    priv.lastPartialRevokedAt = checkedAt;
    applied.push('ci_checks_revoked');
  }

  // 4. CI commit statuses revoked.
  if (partialRevocations.ciStatuses && gh.ci) {
    const ci = gh.ci;
    ci.statuses = [];
    ci.shaMismatchItems = (ci.shaMismatchItems || []).filter((m) => m.kind !== 'status');
    if (priv.probedSources) {
      priv.probedSources.loadedStatuses = false;
    }
    recomputeCiCounts(ci);
    ci.incompleteReasons = pushUnique(ci.incompleteReasons, 'ci_statuses_revoked');
    ci.rollup = 'unverified';
    ci.blocksReady = true;
    review.confirm = false;
    priv.permissions.statuses = 'revoked';
    priv.partialRevocations = pushUnique(priv.partialRevocations, 'ci_statuses_revoked');
    gh.incompleteReasons = pushUnique(gh.incompleteReasons, 'ci_statuses_revoked');
    gh.incompleteScope = true;
    priv.lastPartialRevokedAt = checkedAt;
    applied.push('ci_statuses_revoked');
  }

  // 5. PLAN v4: CI Actions jobs revoked (rerun proof invalidated, PR/diff/check-runs/statuses preserved).
  if (partialRevocations.ciActions && gh.ci) {
    const ci = gh.ci;
    const revokedRunIds = new Set(
      Array.isArray(partialRevocations.ciActionsRunIds)
        ? partialRevocations.ciActionsRunIds.map((r) => String(r))
        : [],
    );
    const allRunIdsRevoked = revokedRunIds.size === 0;

    // Delete all stored Actions jobs payloads and probed run IDs.
    delete ci.actionsJobPayloads;
    delete ci.actionsJobs;
    if (priv.probedSources) {
      priv.probedSources.fetchedRunIds = [];
    }

    const nextCheckRuns = [];
    const nextUnverified = Array.isArray(ci.unverifiedReruns) ? [...ci.unverifiedReruns] : [];
    const seenUnverified = new Set(
      nextUnverified.map((u) => `${u.name}\0${u.suiteId || ''}\0${u.runId || ''}\0${u.reason}`),
    );

    for (const cr of ci.checkRuns || []) {
      const crRunId = cr?.runId != null ? String(cr.runId) : '';
      const dependsOnActions = Boolean(
        cr?.rerunVerified === true ||
          (crRunId && (allRunIdsRevoked || revokedRunIds.has(crRunId))) ||
          Number(cr?.attemptCount || 0) > 1 ||
          (Array.isArray(cr?.history) && cr.history.length > 0),
      );
      if (!dependsOnActions) {
        const cleaned = { ...cr };
        delete cleaned.runAttempt;
        delete cleaned.actionsJobPayload;
        delete cleaned.actionsJobs;
        nextCheckRuns.push(cleaned);
        continue;
      }

      // Restore collapsed check-run history entries using check-runs fields ONLY (zero Actions payload).
      if (Array.isArray(cr.history) && cr.history.length > 0) {
        for (const h of cr.history) {
          nextCheckRuns.push(
            stripActionsFields({
              ...cr,
              id: h.id,
              state: h.state,
              conclusion: h.conclusion,
              rawStatus: h.rawStatus,
              startedAt: h.startedAt,
              completedAt: h.completedAt,
            }),
          );
        }
      }
      nextCheckRuns.push(stripActionsFields(cr));

      const uKey = `${cr.name}\0${cr.checkSuiteId || ''}\0${crRunId}\0actions_access_revoked`;
      if (!seenUnverified.has(uKey)) {
        seenUnverified.add(uKey);
        nextUnverified.push({
          name: cr.name,
          suiteId: cr.checkSuiteId || null,
          runId: crRunId || null,
          reason: 'actions_access_revoked',
        });
      }
    }

    ci.checkRuns = nextCheckRuns;
    ci.unverifiedReruns = nextUnverified;
    const counts = recomputeCiCounts(ci);
    ci.incompleteReasons = pushUnique(ci.incompleteReasons, 'actions_access_revoked');
    ci.incompleteReasons = pushUnique(ci.incompleteReasons, 'rerun_unverified');
    ci.rollup = counts.failed > 0 ? 'failed' : 'unverified';
    ci.blocksReady = true;
    review.confirm = false;
    priv.permissions.actions = 'revoked';
    priv.partialRevocations = pushUnique(priv.partialRevocations, 'ci_actions_revoked');
    gh.incompleteReasons = pushUnique(gh.incompleteReasons, 'actions_access_revoked');
    gh.incompleteScope = true;
    priv.lastPartialRevokedAt = checkedAt;
    applied.push('ci_actions_revoked');
  }

  return { applied, changed: applied.length > 0 };
}

// Full fail-closed scrub for repo_revoked, account_revoked, or lease_expired.
// Leaves only neutral blocker counts and auth status flags (zero code, paths, quotes, Issues, or notes).
export function applyPrivateFullScrub(
  model,
  review,
  { kind = 'repo_revoked', reason = 'access_revoked', checkedAt = new Date().toISOString() } = {},
) {
  const safeKind = ['repo_revoked', 'account_revoked', 'lease_expired'].includes(kind)
    ? kind
    : 'repo_revoked';
  const neutralBlockerCount = countConfirmedBlockers(model, review) + (review?.privateNeutralBlockers || 0);

  if (model && typeof model === 'object') {
    model.files = [];
    model.nodes = [];
    model.edges = [];
    model.impacts = [];
    model.stats = { diagnostics: [], contracts: [] };
    model.sharedNotes = [];
    model.openIssues = [];
    if (model.metadata && typeof model.metadata === 'object') {
      model.metadata.title = safeKind === 'lease_expired' ? '[AUTH LEASE EXPIRED]' : '[ACCESS REVOKED]';
      model.metadata.task = '';
      model.metadata.skipped = [];
      model.metadata.checks = [];
      if (model.metadata.github && typeof model.metadata.github === 'object') {
        const gh = model.metadata.github;
        gh.context = null;
        gh.ci = null;
        gh.coverage = { analyzed: [], skipped: [], unverified: [] };
        gh.analyzedCount = 0;
        gh.skippedCount = 0;
        gh.unverifiedCount = 0;
        gh.incompleteScope = true;
        gh.incompleteReasons = [safeKind === 'lease_expired' ? 'auth_lease_expired' : reason];
        if (gh.privateBridge) {
          gh.privateBridge.probedSources = {
            sampleContentPath: null,
            loadedIssueRefs: [],
            loadedCheckRuns: false,
            loadedStatuses: false,
            fetchedRunIds: [],
          };
          gh.privateBridge.authState = {
            status: safeKind,
            reason,
            checkedAt,
            revocationRedacted: safeKind !== 'lease_expired',
            leaseExpiredRedacted: safeKind === 'lease_expired',
            neutralBlockerCount,
          };
        }
      }
    }
  }

  if (review && typeof review === 'object') {
    review.notes = [];
    review.summary = '';
    review.results = {};
    review.findings = {};
    review.conflictNotes = {};
    review.conflictDecisions = {};
    review.conflictNoteScopes = {};
    review.viewed = [];
    review.confirm = false;
    review.ai = null;
    review.task = '';
    review.openIssues = [];
    review.privateNeutralBlockers = neutralBlockerCount;
    review.privateAuthState = {
      status: safeKind,
      reason,
      checkedAt,
      revocationRedacted: safeKind !== 'lease_expired',
      leaseExpiredRedacted: safeKind === 'lease_expired',
      neutralBlockerCount,
    };
  }

  return {
    status: safeKind,
    reason,
    checkedAt,
    revocationRedacted: safeKind !== 'lease_expired',
    leaseExpiredRedacted: safeKind === 'lease_expired',
    neutralBlockerCount,
  };
}

export function buildRedactedPrivateMetadata(model, authState) {
  const isLease = authState?.status === 'lease_expired';
  const gh = model?.metadata?.github || {};
  const priv = gh.privateBridge || {};
  return {
    title: isLease ? '[AUTH LEASE EXPIRED — QUOTA/OFFLINE]' : '[ACCESS REVOKED]',
    repo: '[REDACTED]',
    pr: '',
    base: '',
    head: '',
    baseSha: '',
    headSha: '',
    task: '',
    scope: 'github_private',
    skipped: [],
    github: {
      provider: 'github_private',
      incompleteScope: true,
      incompleteReasons: [isLease ? 'auth_lease_expired' : authState?.reason || 'access_revoked'],
      privateBridge: {
        mode: priv.mode || 'fixture',
        tokenScopeBanner: priv.tokenScopeBanner || TOKEN_SCOPE_BANNER_FIXTURE,
        accountHash: priv.accountHash || '',
        repoHash: priv.repoHash || '',
        authState: {
          status: authState?.status || 'repo_revoked',
          reason: authState?.reason || (isLease ? 'auth_lease_expired' : 'access_revoked'),
          checkedAt: authState?.checkedAt || '',
          revocationRedacted: !isLease,
          leaseExpiredRedacted: isLease,
          neutralBlockerCount: authState?.neutralBlockerCount || 0,
        },
      },
    },
  };
}
