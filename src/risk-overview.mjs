// Pure browser-safe & Node-safe risk-first PR overview engine for DF-701.
// Zero external dependencies, zero node:* imports, zero mutations, zero assess() verdict changes.
// Strict fail-closed source filtering: every title, reason, sourceLabel, counts, canonicalKey,
// and target is dynamically computed strictly from remaining permitted sources[].
import { assess, findings } from './advice.mjs';
import {
  evaluatePrivateAuthLease,
  isPrivateGitHubModel,
} from './github-private-state.mjs';
import {
  DEFAULT_LOCALE,
  getLocalGitFreshness,
  isGitHubScopeIncomplete,
  isLocalGitFreshnessBlocked,
  isLocalGitScopeIncomplete,
  t,
} from './i18n.mjs';
import {
  collectEffectiveRevokedScope,
  isLocationInRevokedScope,
  isPathInRevokedScope,
  isSpanInRevokedScope,
} from './session.mjs';
import { ignored, normalizeRelativePath, sha256Hex16 } from './shared.mjs';

const EPISTEMIC_RANK = Object.freeze({
  evidence: 0,
  missing_data: 1,
  inference: 2,
});

const REDACTED_RE = /^redacted:(?:path|node|scope):[a-f0-9]{16}$/i;
const CODE_SOURCE_KINDS = new Set(['code', 'diff', 'ast', 'file', 'review_node', 'ai', 'behavior']);

function compareStr(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function compareOverviewItems(a, b) {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
  if (a.categoryRank !== b.categoryRank) return a.categoryRank - b.categoryRank;
  return compareStr(a.canonicalKey, b.canonicalKey);
}

function parseLocationParts(rawLoc) {
  if (typeof rawLoc !== 'string' || !rawLoc.trim()) return { path: '', line: 0, side: null, nodeId: '' };
  const raw = rawLoc.trim();
  const isOld = /\((?:trước PR|before PR)\)$/i.test(raw);
  const cleaned = raw.replace(/\s*\((?:trước PR|before PR)\)$/i, '').trim();
  const m = cleaned.match(/^(.+?):(\d+)$/);
  if (m) {
    const base = m[1];
    const line = Number(m[2]);
    if (base.includes('::')) {
      return {
        path: normalizeRelativePath(base.split('::')[0]),
        nodeId: base,
        line: Number.isInteger(line) && line > 0 ? line : 0,
        side: isOld ? 'old' : null,
      };
    }
    return {
      path: normalizeRelativePath(base),
      nodeId: '',
      line: Number.isInteger(line) && line > 0 ? line : 0,
      side: isOld ? 'old' : null,
    };
  }
  if (cleaned.includes('::')) {
    return {
      path: normalizeRelativePath(cleaned.split('::')[0]),
      nodeId: cleaned,
      line: 0,
      side: isOld ? 'old' : null,
    };
  }
  return { path: normalizeRelativePath(cleaned), nodeId: '', line: 0, side: isOld ? 'old' : null };
}

function isRedactedToken(val) {
  return typeof val === 'string' && REDACTED_RE.test(val.trim());
}

function addIssueKeyVariants(set, raw) {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  set.add(trimmed);
  set.add(trimmed.toLowerCase());
  const bare = trimmed.replace(/^issue:/i, '').trim();
  if (bare) {
    set.add(bare);
    set.add(bare.toLowerCase());
    set.add(`issue:${bare}`);
    set.add(`issue:${bare.toLowerCase()}`);
  }
}

export function createRevocationContext(model, review = {}, extraRevokedScope = null) {
  const revokedScope = collectEffectiveRevokedScope(review, extraRevokedScope);
  const priv = model?.metadata?.github?.privateBridge || {};
  const perms = priv.permissions && typeof priv.permissions === 'object' ? priv.permissions : {};
  const partials = new Set(Array.isArray(priv.partialRevocations) ? priv.partialRevocations : []);

  const revokedIssueKeys = new Set();
  const ctxIssues = Array.isArray(model?.metadata?.github?.context?.issues)
    ? model.metadata.github.context.issues
    : [];
  for (const iss of ctxIssues) {
    if (!iss || typeof iss !== 'object') continue;
    if (iss.status === 'revoked' || iss.status === 'forbidden' || iss.httpStatus === 403) {
      addIssueKeyVariants(revokedIssueKeys, iss.key);
      addIssueKeyVariants(revokedIssueKeys, iss.ref);
      addIssueKeyVariants(revokedIssueKeys, iss.displayRef);
    }
  }
  if (Array.isArray(review?.revokedIssues)) {
    for (const key of review.revokedIssues) addIssueKeyVariants(revokedIssueKeys, String(key));
  }

  return {
    revokedScope,
    revokedIssueKeys,
    contentsRevoked: perms.contents === 'revoked' || partials.has('contents_revoked'),
    issuesRevoked: perms.issues === 'revoked' || partials.has('issue_revoked'),
    ciChecksRevoked: perms.checks === 'revoked' || partials.has('ci_checks_revoked'),
    ciStatusesRevoked: perms.statuses === 'revoked' || partials.has('ci_statuses_revoked'),
    ciActionsRevoked: perms.actions === 'revoked' || partials.has('ci_actions_revoked'),
  };
}

function hasActiveRevocation(scopeCtx, model) {
  const rs = scopeCtx?.revokedScope || {};
  if (
    (Array.isArray(rs.excludedPaths) && rs.excludedPaths.length > 0) ||
    (Array.isArray(rs.revokedPaths) && rs.revokedPaths.length > 0) ||
    (Array.isArray(rs.revokedSnippetIds) && rs.revokedSnippetIds.length > 0) ||
    (Array.isArray(rs.revokedSpans) && rs.revokedSpans.length > 0)
  ) {
    return true;
  }
  if (scopeCtx?.revokedIssueKeys && scopeCtx.revokedIssueKeys.size > 0) return true;
  if (
    scopeCtx?.contentsRevoked ||
    scopeCtx?.issuesRevoked ||
    scopeCtx?.ciChecksRevoked ||
    scopeCtx?.ciStatusesRevoked ||
    scopeCtx?.ciActionsRevoked
  ) {
    return true;
  }
  const partials = model?.metadata?.github?.privateBridge?.partialRevocations;
  if (Array.isArray(partials) && partials.length > 0) return true;
  const incomplete = model?.metadata?.github?.incompleteReasons;
  if (Array.isArray(incomplete) && incomplete.some((r) => String(r).endsWith('_revoked'))) return true;
  return false;
}

export function isSourcePermitted(source, scopeCtx) {
  if (!source || typeof source !== 'object') return false;
  if (
    isRedactedToken(source.path) ||
    isRedactedToken(source.nodeId) ||
    isRedactedToken(source.location) ||
    isRedactedToken(source.ref) ||
    isRedactedToken(source.displayRef)
  ) {
    return false;
  }

  const kind = String(source.kind || '');
  if (scopeCtx.contentsRevoked && CODE_SOURCE_KINDS.has(kind)) return false;
  if (kind === 'ci_check' && scopeCtx.ciChecksRevoked) return false;
  if (kind === 'ci_status' && scopeCtx.ciStatusesRevoked) return false;
  if (kind === 'ci_actions' && scopeCtx.ciActionsRevoked) return false;

  if (kind === 'issue') {
    if (source.issueStatus === 'revoked' || source.issueStatus === 'forbidden' || source.httpStatus === 403) {
      return false;
    }
    const keys = [source.issueKey, source.ref, source.displayRef].filter((v) => typeof v === 'string' && v.trim());
    for (const k of keys) {
      if (scopeCtx.revokedIssueKeys.has(k.trim()) || scopeCtx.revokedIssueKeys.has(k.trim().toLowerCase())) {
        return false;
      }
    }
    if (scopeCtx.issuesRevoked && source.issueStatus !== 'ok') return false;
  }

  const p = normalizeRelativePath(source.path || '');
  if (p) {
    if (ignored(p)) return false;
    if (isPathInRevokedScope(p, scopeCtx.revokedScope)) return false;
  }

  if (source.location && isLocationInRevokedScope(source.location, scopeCtx.revokedScope)) {
    return false;
  }

  if (
    p ||
    source.nodeId ||
    source.snippetId ||
    source.span ||
    Number.isSafeInteger(source.line)
  ) {
    if (
      isSpanInRevokedScope(
        {
          path: p || null,
          nodeId: source.nodeId || null,
          snippetId: source.snippetId || null,
          side: source.side === 'old' || source.side === 'current' ? source.side : null,
          line: Number.isSafeInteger(source.line) && source.line > 0 ? source.line : null,
          span: source.span || null,
        },
        scopeCtx.revokedScope,
      )
    ) {
      return false;
    }
  }

  // Also check target object's path/nodeId if present so links cannot leak revoked destinations.
  if (source.target && typeof source.target === 'object' && source.target.path) {
    const tp = normalizeRelativePath(source.target.path);
    if (tp && (ignored(tp) || isPathInRevokedScope(tp, scopeCtx.revokedScope))) return false;
    if (
      isSpanInRevokedScope(
        {
          path: tp || null,
          nodeId: source.target.nodeId || null,
          side: source.target.side || null,
          line: Number.isSafeInteger(source.target.line) && source.target.line > 0 ? source.target.line : null,
        },
        scopeCtx.revokedScope,
      )
    ) {
      return false;
    }
  }

  return true;
}

export function filterPermittedSources(sources, scopeCtx) {
  if (!Array.isArray(sources)) return [];
  return sources.filter((s) => isSourcePermitted(s, scopeCtx));
}

function makeTargetFromSource(source, fileIndexByPath, nodesById, { stale = false, oldHeadSha = '', newHeadSha = '' } = {}) {
  if (!source) return null;
  if (source.target && typeof source.target === 'object') {
    const tg = source.target;
    if (tg.type === 'reload' || tg.type === 'scope') return { ...tg };
    if (tg.type === 'node' && tg.nodeId && nodesById.has(tg.nodeId)) {
      return {
        ...tg,
        oldSnapshot: Boolean(stale),
        oldHeadSha: stale ? oldHeadSha : '',
        newHeadSha: stale ? newHeadSha : '',
      };
    }
    if (tg.type === 'file' && typeof tg.path === 'string' && fileIndexByPath.has(tg.path)) {
      return {
        ...tg,
        fileIndex: fileIndexByPath.get(tg.path),
        oldSnapshot: Boolean(stale),
        oldHeadSha: stale ? oldHeadSha : '',
        newHeadSha: stale ? newHeadSha : '',
      };
    }
  }
  if (source.nodeId && nodesById.has(source.nodeId)) {
    const n = nodesById.get(source.nodeId);
    const line = Number.isSafeInteger(source.line) && source.line > 0
      ? source.line
      : n.current?.line || n.old?.line || 0;
    const side = source.side || (n.current ? 'current' : 'old');
    return {
      type: 'node',
      nodeId: n.id,
      path: normalizeRelativePath(n.path),
      line,
      side,
      rowIndex: Number.isSafeInteger(source.rowIndex) ? source.rowIndex : -1,
      oldSnapshot: Boolean(stale),
      oldHeadSha: stale ? oldHeadSha : '',
      newHeadSha: stale ? newHeadSha : '',
    };
  }
  const p = normalizeRelativePath(source.path || '');
  if (p && fileIndexByPath.has(p)) {
    return {
      type: 'file',
      fileIndex: fileIndexByPath.get(p),
      path: p,
      line: Number.isSafeInteger(source.line) && source.line > 0 ? source.line : 1,
      side: source.side || 'current',
      oldSnapshot: Boolean(stale),
      oldHeadSha: stale ? oldHeadSha : '',
      newHeadSha: stale ? newHeadSha : '',
    };
  }
  return null;
}

function formatSourceShortRef(source, lang) {
  if (!source) return '';
  if (source.kind === 'issue') return source.displayRef || source.ref || source.issueKey || 'Issue';
  if (source.kind === 'pr') return source.displayRef || source.ref || 'PR';
  if (source.kind === 'ci_check' || source.kind === 'ci_status') {
    const name = source.checkName || t(lang, 'overview.source.ci');
    const sha = source.sha ? ` @ ${source.sha}` : '';
    const loc = source.path ? ` · ${source.path}${source.line ? ':' + source.line : ''}` : '';
    return `${name}${sha}${loc}`;
  }
  if (source.path) {
    return `${source.path}${source.line ? ':' + source.line : ''}`;
  }
  if (source.displayRef) return source.displayRef;
  if (source.label) return source.label;
  return t(lang, `overview.source.${source.kind}`) || source.kind || '';
}

function countConfirmedBlockersForOverview(model, rows, review, advice) {
  let count = Number.isSafeInteger(review?.privateNeutralBlockers) ? review.privateNeutralBlockers : 0;
  const rowFailed = (Array.isArray(rows) ? rows : []).filter((r) => review?.results?.[r.key]?.status === 'fail').length;
  const adviceConfirmed = (advice?.items || []).filter(
    (it) => it.tier === 'block' && (it.rule === 'ai' || it.rule === 'guard' || it.rule === 'await' || it.rule === 'removed' || it.rule === 'frequency' || it.rule === 'carried'),
  ).length;
  if (count === 0) {
    count = rowFailed + adviceConfirmed + (review?.testsFailed ? 1 : 0);
  }
  return count;
}

function detectHeadChange(model, review) {
  const lgFresh = getLocalGitFreshness(model, review);
  const gh = model?.metadata?.github || {};
  const changed = Boolean(
    review?.privateHeadChanged ||
      review?.outdated ||
      lgFresh?.status === 'source_changed' ||
      gh.headChanged,
  );
  const oldSha = String(
    review?.previousHeadSha || gh.previousHeadSha || gh.headSha || model?.metadata?.headSha || 'old',
  ).slice(0, 8);
  const newSha = String(
    review?.latestHeadSha || gh.latestHeadSha || lgFresh?.latestHeadSha || 'latest',
  ).slice(0, 8);
  return { changed, oldSha, newSha, lgFresh };
}

function getFileExtensionLabel(filePath) {
  const name = String(filePath || '').split('/').pop() || '';
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx).toLowerCase() : 'file';
}

function materializeCandidate(cand, scopeCtx, { lang, headChanged, oldSha, newSha, fileIndexByPath, nodesById }) {
  const totalSources = Array.isArray(cand.sources) ? cand.sources.length : 0;
  const permitted = filterPermittedSources(cand.sources, scopeCtx);
  if (permitted.length === 0) {
    return {
      dropped: true,
      hiddenConfirmedBlocker: Boolean(cand.isHumanConfirmedBlocker),
    };
  }

  const sourceWasFiltered = permitted.length < totalSources;
  const stale = Boolean(headChanged && cand.fromOldHead);

  let target = null;
  for (const s of permitted) {
    const candidateTarget = makeTargetFromSource(s, fileIndexByPath, nodesById, {
      stale,
      oldHeadSha: oldSha,
      newHeadSha: newSha,
    });
    if (candidateTarget) {
      target = candidateTarget;
      break;
    }
  }

  const primary = permitted[0];
  const view = cand.buildView(permitted, { sourceWasFiltered, stale, oldSha, newSha, lang, target });
  if (!view) {
    return {
      dropped: true,
      hiddenConfirmedBlocker: Boolean(cand.isHumanConfirmedBlocker),
    };
  }

  const primaryPath = normalizeRelativePath(target?.path || primary.path || '');
  const primaryLine = Number.isSafeInteger(target?.line) && target.line > 0
    ? target.line
    : Number.isSafeInteger(primary.line) && primary.line > 0
      ? primary.line
      : 0;
  const sourceLabel = permitted
    .map((s) => formatSourceShortRef(s, lang))
    .filter(Boolean)
    .join(' · ');
  const epistemic = view.epistemic || cand.epistemic || 'inference';
  const priorityRank = view.priorityRank ?? cand.priorityRank ?? 3;
  const categoryRank = view.categoryRank ?? cand.categoryRank ?? 6;
  const reason = stale
    ? `${view.reason ? view.reason + ' ' : ''}${t(lang, 'overview.staleReason', { newSha })}`
    : view.reason;

  return {
    dropped: false,
    item: {
      id: cand.id,
      title: view.title,
      reason,
      epistemic,
      priorityRank,
      epistemicRank: EPISTEMIC_RANK[epistemic] ?? 2,
      categoryRank,
      canonicalKey: `${primaryPath}\u0000${primaryLine}\u0000${cand.id}`,
      path: primaryPath,
      line: primaryLine,
      stale,
      oldHeadSha: stale ? oldSha : '',
      newHeadSha: stale ? newSha : '',
      sourceLabel: sourceLabel || t(lang, 'overview.source.scope'),
      sourcesCount: permitted.length,
      sourceWasFiltered,
      downgraded: Boolean(view.downgraded),
      target,
      isHeadChangedCard: Boolean(cand.isHeadChangedCard),
      isNeutralRevoked: false,
    },
  };
}

function mapFindingRule(item) {
  const isConfirmedBlock = item.tier === 'block';
  switch (item.rule) {
    case 'syntax':
      return { priorityRank: 0, categoryRank: 1, epistemic: 'evidence' };
    case 'contract':
      return { priorityRank: isConfirmedBlock ? 0 : 1, categoryRank: 4, epistemic: 'evidence' };
    case 'removed':
    case 'await':
    case 'guard':
      return {
        priorityRank: isConfirmedBlock ? 0 : 1,
        categoryRank: 4,
        epistemic: isConfirmedBlock ? 'evidence' : 'inference',
      };
    case 'frequency':
      return {
        priorityRank: isConfirmedBlock ? 0 : 2,
        categoryRank: 4,
        epistemic: isConfirmedBlock ? 'evidence' : 'inference',
      };
    case 'ai':
      return {
        priorityRank: isConfirmedBlock ? 0 : 2,
        categoryRank: 4,
        epistemic: isConfirmedBlock ? 'evidence' : 'inference',
      };
    case 'baseline':
    case 'carried':
      return {
        priorityRank: isConfirmedBlock ? 0 : 2,
        categoryRank: 4,
        epistemic: isConfirmedBlock ? 'evidence' : 'inference',
      };
    case 'returns':
      return { priorityRank: 3, categoryRank: 6, epistemic: 'inference' };
    case 'coverage':
      return { priorityRank: 3, categoryRank: 6, epistemic: 'inference' };
    default:
      return {
        priorityRank: isConfirmedBlock ? 0 : item.tier === 'check' ? 2 : 3,
        categoryRank: isConfirmedBlock ? 2 : item.tier === 'check' ? 4 : 6,
        epistemic: isConfirmedBlock ? 'evidence' : 'inference',
      };
  }
}

function buildFindingTitle(rule, permitted, targetLabel, lang) {
  const primary = permitted[0];
  const label = targetLabel || formatSourceShortRef(primary, lang) || t(lang, 'overview.source.diff');
  if (rule === 'syntax') return t(lang, 'overview.item.syntaxTitle', { target: label });
  if (rule === 'contract') return t(lang, 'overview.item.contractTitle', { target: label });
  if (rule === 'ai') return t(lang, 'overview.item.aiTitle', { target: label });
  if (rule === 'carried') return t(lang, 'overview.item.carriedTitle', { target: label });
  if (rule === 'baseline') return t(lang, 'overview.item.baselineTitle', { target: label });
  if (rule === 'coverage') return t(lang, 'overview.item.coverageTitle', { target: label });
  return t(lang, 'overview.item.astTitle', { rule: rule || 'diff', target: label });
}

export function getOverviewTabItems(overview, filter = 'priority') {
  if (!overview) return [];
  switch (filter) {
    case 'blockers':
      return overview.blockers || [];
    case 'risks':
      return overview.risks || [];
    case 'missing':
      return overview.missingItems || [];
    case 'remaining':
      return overview.remainingItems || [];
    case 'all':
      return overview.items || [];
    default:
      return overview.top5 || [];
  }
}

export function buildRiskOverview(model, rows = [], review = {}, advice = null, opts = {}) {
  const lang = opts.lang === 'vi' ? 'vi' : DEFAULT_LOCALE;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const safeRows = Array.isArray(rows) ? rows : [];
  const safeReview = review && typeof review === 'object' ? review : {};
  const computedAdvice =
    advice && typeof advice === 'object'
      ? advice
      : assess(model, safeRows, safeReview, findings(model, { lang }), { lang });

  const isPrivate = isPrivateGitHubModel(model);
  const lease = isPrivate ? evaluatePrivateAuthLease(model, safeReview, nowMs) : null;
  const authState = safeReview?.privateAuthState || model?.metadata?.github?.privateBridge?.authState || null;
  const isFullRevoked = Boolean(
    isPrivate &&
      ((lease && ['repo_revoked', 'account_revoked', 'expired'].includes(lease.status)) ||
        authState?.revocationRedacted ||
        authState?.leaseExpiredRedacted),
  );

  // Full fail-closed path: strictly 1 neutral card, zero paths/quotes/titles/links.
  if (isFullRevoked) {
    const hiddenBlockers = countConfirmedBlockersForOverview(model, safeRows, safeReview, computedAdvice);
    const reasonParts = [t(lang, 'overview.fullRevoked.reason')];
    if (hiddenBlockers > 0) {
      reasonParts.push(t(lang, 'overview.neutralHiddenBlockers', { count: hiddenBlockers }));
    }
    const neutralCard = {
      id: 'access:full-revoked',
      title: t(lang, 'overview.fullRevoked.title'),
      reason: reasonParts.join(' '),
      epistemic: 'missing_data',
      priorityRank: 0,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      categoryRank: 0,
      canonicalKey: '\u00000\u0000access:full-revoked',
      path: '',
      line: 0,
      stale: false,
      oldHeadSha: '',
      newHeadSha: '',
      sourceLabel: lease?.reason || authState?.status || t(lang, 'overview.source.privateAuth'),
      sourcesCount: 0,
      sourceWasFiltered: true,
      downgraded: false,
      target: null,
      isHeadChangedCard: false,
      isNeutralRevoked: true,
    };
    return {
      lang,
      headChanged: false,
      oldHeadSha: '',
      newHeadSha: '',
      fullRevoked: true,
      items: [neutralCard],
      top5: [neutralCard],
      blockers: [],
      risks: [],
      missingItems: [neutralCard],
      remainingItems: [],
      totalBlockers: 0,
      shownBlockersInTop5: 0,
      overflowBlockersCount: 0,
      neutralRevokedBlockers: hiddenBlockers,
      counts: {
        evidence: 0,
        missingData: 1,
        inference: 0,
        stale: 0,
        blockers: 0,
        risks: 0,
        remaining: 0,
        all: 1,
      },
      zeroRisksButIncomplete: false,
      allClearInVerifiedScope: false,
      adviceStatus: computedAdvice.status,
    };
  }

  const scopeCtx = createRevocationContext(model, safeReview, opts.revokedScope);
  const activeRevocation = hasActiveRevocation(scopeCtx, model);
  const { changed: headChanged, oldSha, newSha, lgFresh } = detectHeadChange(model, safeReview);

  const files = Array.isArray(model?.files) ? model.files : [];
  const fileIndexByPath = new Map();
  for (let i = 0; i < files.length; i++) {
    const p = normalizeRelativePath(files[i]?.path || '');
    if (p && !fileIndexByPath.has(p)) fileIndexByPath.set(p, i);
  }
  const nodesById = new Map((Array.isArray(model?.nodes) ? model.nodes : []).map((n) => [n.id, n]));

  const candidates = [];
  const pathsWithHighSignal = new Set();

  // --- Group 1: Access, Freshness & Scope ---
  if (headChanged) {
    candidates.push({
      id: 'freshness:head-changed',
      priorityRank: 0,
      categoryRank: 0,
      epistemic: 'missing_data',
      fromOldHead: false,
      isHeadChangedCard: true,
      sources: [{ kind: 'freshness', displayRef: `${oldSha} → ${newSha}`, target: { type: 'reload' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.headChangedTitle', { oldSha, newSha }),
        reason: t(lang, 'overview.item.headChangedReason'),
      }),
    });
  } else if (isLocalGitFreshnessBlocked(model, safeReview)) {
    const st = lgFresh?.status || 'unverified';
    candidates.push({
      id: 'freshness:local-git-blocked',
      priorityRank: 0,
      categoryRank: 0,
      epistemic: 'missing_data',
      fromOldHead: false,
      sources: [{ kind: 'freshness', displayRef: st, target: { type: 'reload' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.freshnessBlockedTitle', { status: st }),
        reason: t(lang, 'overview.item.freshnessBlockedReason'),
      }),
    });
  }

  if (isPrivate) {
    const priv = model?.metadata?.github?.privateBridge || {};
    const badPerms = Object.entries(priv.permissions || {})
      .filter(([, v]) => ['missing', 'revoked', 'rate_limited'].includes(v))
      .map(([k, v]) => `${k}:${v}`);
    if (badPerms.length > 0) {
      candidates.push({
        id: 'access:private-permissions',
        priorityRank: 0,
        categoryRank: 0,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'privateAuth', displayRef: badPerms.join(', '), target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.privatePermTitle', { perms: badPerms.join(', ') }),
          reason: t(lang, 'overview.item.privatePermReason'),
        }),
      });
    }
    if (lease?.status === 'expiring') {
      candidates.push({
        id: 'access:private-lease-expiring',
        priorityRank: 2,
        categoryRank: 0,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'privateAuth', displayRef: lease.reason || 'expiring', target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.privateLeaseExpiringTitle'),
          reason: t(lang, 'overview.item.privateLeaseExpiringReason', { reason: lease.reason || 'expiring' }),
        }),
      });
    }
  }

  if (isGitHubScopeIncomplete(model)) {
    const gh = model.metadata.github || {};
    const reasons = Array.isArray(gh.incompleteReasons) && gh.incompleteReasons.length
      ? gh.incompleteReasons.join(', ')
      : 'incomplete_scope';
    candidates.push({
      id: 'scope:github-incomplete',
      priorityRank: 2,
      categoryRank: 3,
      epistemic: 'missing_data',
      fromOldHead: false,
      sources: [{ kind: 'scope', displayRef: reasons, target: { type: 'scope' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.scopeIncompleteTitle', { reasons }),
        reason: t(lang, 'overview.item.scopeIncompleteReason'),
      }),
    });
  }

  if (isLocalGitScopeIncomplete(model)) {
    const lg = model.metadata.localGit || {};
    const reasons = Array.isArray(lg.incompleteReasons) && lg.incompleteReasons.length
      ? lg.incompleteReasons.join(', ')
      : 'incomplete_scope';
    candidates.push({
      id: 'scope:local-git-incomplete',
      priorityRank: 2,
      categoryRank: 3,
      epistemic: 'missing_data',
      fromOldHead: false,
      sources: [{ kind: 'scope', displayRef: reasons, target: { type: 'scope' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.scopeIncompleteTitle', { reasons }),
        reason: t(lang, 'overview.item.scopeIncompleteReason'),
      }),
    });
  }

  const rawSkipped = Array.isArray(model?.metadata?.skipped) ? model.metadata.skipped : [];
  const permittedSkipped = rawSkipped
    .map((entry) => (typeof entry === 'string' ? entry : entry?.path || ''))
    .filter((p) => p && isSourcePermitted({ kind: 'scope', path: p }, scopeCtx));
  if (permittedSkipped.length > 0) {
    const exts = [...new Set(permittedSkipped.map(getFileExtensionLabel))].sort().join(', ');
    candidates.push({
      id: 'scope:skipped-files',
      priorityRank: 2,
      categoryRank: 3,
      epistemic: 'missing_data',
      fromOldHead: false,
      sources: [{ kind: 'scope', displayRef: `skipped:${permittedSkipped.length}`, target: { type: 'scope' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.skippedFilesTitle', { count: permittedSkipped.length }),
        reason: t(lang, 'overview.item.skippedFilesReason', { exts }),
      }),
    });
  }

  const rawModeChanges = Array.isArray(model?.metadata?.localGit?.modeChanges)
    ? model.metadata.localGit.modeChanges
    : [];
  const permittedModeChanges = rawModeChanges.filter((mc) => {
    const p = typeof mc === 'string' ? mc : mc?.path || '';
    return p && isSourcePermitted({ kind: 'scope', path: p }, scopeCtx);
  });
  if (permittedModeChanges.length > 0) {
    candidates.push({
      id: 'scope:mode-changes',
      priorityRank: 2,
      categoryRank: 3,
      epistemic: 'missing_data',
      fromOldHead: false,
      sources: [{ kind: 'scope', displayRef: `mode:${permittedModeChanges.length}`, target: { type: 'scope' } }],
      buildView: () => ({
        title: t(lang, 'overview.item.modeChangesTitle', { count: permittedModeChanges.length }),
        reason: t(lang, 'overview.item.modeChangesReason'),
      }),
    });
  }

  // --- Group 2: CI & Tests ---
  const checks = Array.isArray(model?.metadata?.checks) ? model.metadata.checks : [];
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    if (!c || c.status === 'passed') continue;
    const failed = c.status === 'failed';
    const checkSources = Array.isArray(c.sources) && c.sources.length
      ? c.sources.map((s) => ({
          kind: s.kind || 'ci_check',
          path: s.path || '',
          line: s.line || 0,
          side: s.side || 'current',
          nodeId: s.nodeId || '',
          symbol: s.symbol || '',
          // Do not copy parent check name onto individual sources; prevents leaking revoked source names.
          checkName: typeof s.checkName === 'string' ? s.checkName : '',
          sha: s.sha || String(model?.metadata?.headSha || '').slice(0, 8),
          detail: s.detail || '',
          displayRef: s.displayRef || '',
        }))
      : [
          {
            kind: c.path ? 'code' : 'ci_check',
            path: c.path || '',
            line: Number.isInteger(c.line) && c.line > 0 ? c.line : 0,
            side: 'current',
            symbol: c.symbol || '',
            checkName: c.name,
            sha: String(model?.metadata?.headSha || '').slice(0, 8),
          },
        ];
    candidates.push({
      // Opaque index-based ID so original check names never leak into id or canonicalKey.
      id: `test:${i}`,
      priorityRank: failed ? 0 : 2,
      categoryRank: 1,
      epistemic: failed ? 'evidence' : 'missing_data',
      fromOldHead: true,
      sources: checkSources,
      buildView: (permitted, ctx) => {
        const primary = permitted[0];
        const safeName = ctx.sourceWasFiltered
          ? primary.checkName || t(lang, 'overview.item.unnamedCheck')
          : primary.checkName || c.name || t(lang, 'overview.item.unnamedCheck');
        const safeTitle = t(lang, failed ? 'overview.item.testFailedTitle' : 'overview.item.testPendingTitle', {
          name: safeName,
        });
        const safeReason = ctx.sourceWasFiltered
          ? t(lang, 'overview.item.recomputedReason')
          : c.detail || t(lang, failed ? 'overview.item.testFailedReason' : 'overview.item.testPendingReason');
        return { title: safeTitle, reason: safeReason };
      },
    });
  }

  const ghCi = model?.metadata?.github?.ci;
  if (ghCi) {
    const ciSha = String(ghCi.headSha || '').slice(0, 8) || 'HEAD';
    for (const [i, cr] of (ghCi.checkRuns || []).entries()) {
      if (cr?.state !== 'failed') continue;
      const name = cr.checkSuiteId ? `${cr.name} (suite #${cr.checkSuiteId})` : cr.name;
      candidates.push({
        id: `gh-ci-cr:${Number.isSafeInteger(cr.id) ? cr.id : sha256Hex16(String(cr.id ?? i))}`,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'evidence',
        fromOldHead: true,
        sources: [
          {
            kind: 'ci_check',
            checkName: name,
            conclusion: cr.conclusion || cr.state,
            sha: ciSha,
            path: cr.path || '',
            line: Number.isInteger(cr.line) && cr.line > 0 ? cr.line : 0,
          },
        ],
        buildView: (permitted) => ({
          title: t(lang, 'overview.item.ciFailedTitle', { name: permitted[0].checkName }),
          reason: t(lang, 'overview.item.ciFailedReason', {
            conclusion: permitted[0].conclusion || 'failed',
            sha: permitted[0].sha || ciSha,
          }),
        }),
      });
    }
    for (const [i, st] of (ghCi.statuses || []).entries()) {
      if (st?.state !== 'failed') continue;
      candidates.push({
        id: `gh-ci-st:${sha256Hex16(String(st.context || i))}`,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'evidence',
        fromOldHead: true,
        sources: [
          {
            kind: 'ci_status',
            checkName: st.context || String(i),
            conclusion: st.rawState || st.state,
            sha: ciSha,
          },
        ],
        buildView: (permitted) => ({
          title: t(lang, 'overview.item.ciFailedTitle', { name: permitted[0].checkName }),
          reason: t(lang, 'overview.item.ciFailedReason', {
            conclusion: permitted[0].conclusion || 'failed',
            sha: permitted[0].sha || ciSha,
          }),
        }),
      });
    }
    if (ghCi.rollup && ghCi.rollup !== 'passed') {
      const reasons = [
        ...(Array.isArray(ghCi.incompleteReasons) ? ghCi.incompleteReasons : []),
        ...(Array.isArray(ghCi.unverifiedReruns) && ghCi.unverifiedReruns.length ? ['rerun_unverified'] : []),
      ];
      const hasHardDrift = reasons.some((r) => r === 'sha_mismatch' || r === 'actions_access_revoked');
      const detailText = reasons.length ? reasons.join(', ') : ghCi.rollup;
      candidates.push({
        id: `gh-ci-rollup:${ghCi.rollup}`,
        priorityRank: hasHardDrift ? 0 : 2,
        categoryRank: 1,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'scope', displayRef: `CI ${ghCi.rollup} @ ${ciSha}`, target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.ciIncompleteTitle', { rollup: t(lang, `ci.rollup.${ghCi.rollup}`), sha: ciSha }),
          reason: t(lang, 'overview.item.ciIncompleteReason', { details: detailText }),
        }),
      });
    }
  }

  // --- Group 3: Requirements, Behavior & Conflicts ---
  const ghCtx = model?.metadata?.github?.context;
  if (ghCtx) {
    if (ghCtx.missingIssue) {
      candidates.push({
        id: 'context:missing-issue',
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'context', displayRef: 'missingIssue', target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.missingIssueTitle'),
          reason: t(lang, 'overview.item.missingIssueReason'),
        }),
      });
    }
    const badIssues = (ghCtx.issues || []).filter(
      (iss) => iss && iss.status !== 'ok' && iss.status !== 'pull_request_ref',
    );
    if (badIssues.length > 0) {
      // Never expose body/title of inaccessible or revoked Issues — only neutral ref & status.
      const refs = badIssues
        .map((iss) => {
          const isRevoked = iss.status === 'revoked' || iss.status === 'forbidden' || iss.httpStatus === 403;
          if (isRevoked) return `revoked (${iss.httpStatus || iss.status})`;
          return iss.httpStatus ? `${iss.displayRef} (${iss.httpStatus})` : `${iss.displayRef} (${iss.status})`;
        })
        .join(', ');
      candidates.push({
        id: 'context:bad-issues',
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'context', displayRef: refs, target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.issueErrorTitle', { refs }),
          reason: t(lang, 'overview.item.issueErrorReason'),
        }),
      });
    }
    if (Array.isArray(ghCtx.cappedRefs) && ghCtx.cappedRefs.length > 0) {
      candidates.push({
        id: 'context:capped-refs',
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'context', displayRef: `cappedRefs:${ghCtx.cappedRefs.length}`, target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.issueCappedTitle', { count: ghCtx.cappedRefs.length }),
          reason: t(lang, 'overview.item.issueCappedReason'),
        }),
      });
    }
    if (ghCtx.requirementsCapped) {
      candidates.push({
        id: 'context:requirements-capped',
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        fromOldHead: false,
        sources: [{ kind: 'context', displayRef: 'requirementsCapped', target: { type: 'scope' } }],
        buildView: () => ({
          title: t(lang, 'overview.item.reqCappedTitle'),
          reason: t(lang, 'overview.item.reqCappedReason'),
        }),
      });
    }
  }

  const conflictEntries = computedAdvice?.conflictAudit?.entries || [];
  for (const entry of conflictEntries) {
    if (!entry?.blocking) continue;
    const cf = entry.conflict || entry.saved || {};
    const leftRaw = cf.left || {};
    const rightRaw = cf.right || {};
    const buildSideSource = (sideObj, sideName) => {
      const refStr = String(sideObj.ref || '');
      const isIssue = /^issue:/i.test(refStr) || sideObj.kind === 'issue';
      const p = normalizeRelativePath(sideObj.path || '');
      const line = Number.isInteger(sideObj.line) && sideObj.line > 0 ? sideObj.line : 0;
      const issueKey = isIssue ? (sideObj.key || refStr.replace(/^issue:/i, '')) : '';
      return {
        kind: isIssue ? 'issue' : p ? 'code' : 'pr',
        issueKey,
        ref: refStr,
        displayRef: sideObj.displayRef || (p ? `${p}${line ? ':' + line : ''}` : refStr || sideName),
        path: p,
        line,
        side: 'current',
        issueStatus: sideObj.status || 'ok',
        detail: sideObj.excerpt || sideObj.text || '',
      };
    };
    candidates.push({
      id: `conflict:${sha256Hex16(String(entry.key || entry.id || ''))}`,
      priorityRank: 1,
      categoryRank: 2,
      epistemic: 'evidence',
      fromOldHead: true,
      sources: [buildSideSource(leftRaw, 'left'), buildSideSource(rightRaw, 'right')],
      buildView: (permitted) => {
        if (permitted.length >= 2) {
          return {
            epistemic: 'evidence',
            priorityRank: 1,
            categoryRank: 2,
            downgraded: false,
            title: t(lang, 'overview.item.conflictTitle', {
              left: formatSourceShortRef(permitted[0], lang),
              right: formatSourceShortRef(permitted[1], lang),
            }),
            reason: t(lang, 'overview.item.conflictReason'),
          };
        }
        // Single permitted source remaining: downgrade strictly to inference and strip dropped side completely.
        return {
          epistemic: 'inference',
          priorityRank: 2,
          categoryRank: 4,
          downgraded: true,
          title: t(lang, 'overview.item.conflictDowngradedTitle', {
            ref: formatSourceShortRef(permitted[0], lang),
          }),
          reason: t(lang, 'overview.item.conflictDowngradedReason'),
        };
      },
    });
  }

  const cases = Array.isArray(computedAdvice?.cases) ? computedAdvice.cases : [];
  for (const c of cases) {
    if (!c || (c.state !== 'fail' && c.state !== 'unknown')) continue;
    const isFail = c.state === 'fail';
    const scPath = normalizeRelativePath(c.scenario?.path || '');
    const scLine = Number.isSafeInteger(c.scenario?.line) && c.scenario.line > 0 ? c.scenario.line : 0;
    const rowIdx = safeRows.indexOf(c.row);
    const reqId = c.row?.requirementId || 'REQ';
    candidates.push({
      id: `case:${sha256Hex16(String(c.key || ''))}`,
      priorityRank: isFail ? 0 : 2,
      categoryRank: isFail ? 2 : 5,
      epistemic: isFail ? 'evidence' : 'missing_data',
      fromOldHead: true,
      sources: [
        {
          kind: scPath ? 'behavior' : 'context',
          path: scPath,
          line: scLine,
          side: 'current',
          rowIndex: rowIdx,
          rowKey: c.row?.key || '',
          reqId,
          displayRef: scPath ? `${scPath}${scLine ? ':' + scLine : ''}` : reqId,
        },
      ],
      buildView: (permitted, ctx) => {
        const safeReq = permitted[0].reqId || reqId;
        const detail = ctx.sourceWasFiltered
          ? t(lang, 'overview.item.recomputedReason')
          : c.reason || '';
        return {
          title: t(lang, isFail ? 'overview.item.behaviorFailTitle' : 'overview.item.unknownCaseTitle', {
            req: safeReq,
          }),
          reason: isFail
            ? t(lang, 'overview.item.behaviorFailReason', { detail })
            : t(lang, 'overview.item.unknownCaseReason', { detail }),
        };
      },
    });
  }

  const failedRows = safeRows.filter((r) => safeReview.results?.[r.key]?.status === 'fail');
  for (const r of failedRows) {
    const rowIdx = safeRows.indexOf(r);
    const nodeIds = Array.isArray(r.ids) ? r.ids.filter(Boolean) : [];
    const resolvedNodes = nodeIds.map((nid) => nodesById.get(nid)).filter(Boolean);
    const hasUnresolvedNode = resolvedNodes.length < nodeIds.length;
    const neutralCandidate = {
      id: `review-fail:${sha256Hex16(String(r.key || rowIdx))}`,
      priorityRank: 0,
      categoryRank: 2,
      epistemic: 'evidence',
      fromOldHead: true,
      isHumanConfirmedBlocker: true,
      sources: [
        {
          // Unlinked or unresolved node IDs cannot be verified against path revocations: never expose raw ID, title, key, or note.
          kind: 'review_unverified',
          displayRef: t(lang, 'overview.source.reviewUnverified'),
        },
      ],
      buildView: () => ({
        title: t(lang, 'overview.item.reviewerFailUnverifiedTitle'),
        reason: t(lang, 'overview.item.reviewerFailUnverifiedReason'),
      }),
    };

    if (resolvedNodes.length === 0) {
      candidates.push(neutralCandidate);
      continue;
    }

    const resolvedSources = resolvedNodes.map((n) => ({
      kind: 'review_node',
      nodeId: n.id,
      path: normalizeRelativePath(n.path || ''),
      line: n.current?.line || n.old?.line || 0,
      side: n.current ? 'current' : 'old',
      rowIndex: rowIdx,
      rowKey: r.key,
      displayRef: n.name || normalizeRelativePath(n.path || ''),
    }));
    const permittedResolved = filterPermittedSources(resolvedSources, scopeCtx);

    if (permittedResolved.length === 0 && hasUnresolvedNode) {
      // At least one unresolved node remains while resolved nodes were revoked: keep blocker neutrally, 0 leak.
      candidates.push(neutralCandidate);
      continue;
    }

    candidates.push({
      id: `review-fail:${sha256Hex16(String(r.key || rowIdx))}`,
      priorityRank: 0,
      categoryRank: 2,
      epistemic: 'evidence',
      fromOldHead: true,
      isHumanConfirmedBlocker: true,
      sources: resolvedSources,
      buildView: (permitted, ctx) => {
        if (ctx.sourceWasFiltered || hasUnresolvedNode || activeRevocation) {
          const safeLabel = formatSourceShortRef(permitted[0], lang);
          return {
            title: t(lang, 'overview.item.reviewerFailFilteredTitle', { label: safeLabel }),
            reason: t(lang, 'overview.item.reviewerFailFilteredReason'),
          };
        }
        const safeLabel = r.requirementId || r.text || formatSourceShortRef(permitted[0], lang);
        return {
          title: t(lang, 'overview.item.reviewerFailTitle', { label: safeLabel }),
          reason: safeReview.results?.[r.key]?.note || t(lang, 'overview.item.recomputedReason'),
        };
      },
    });
  }

  if (safeReview.testsFailed) {
    candidates.push({
      id: 'review:tests-failed',
      priorityRank: 0,
      categoryRank: 1,
      epistemic: 'evidence',
      fromOldHead: true,
      isHumanConfirmedBlocker: true,
      sources: [{ kind: 'review', displayRef: t(lang, 'overview.source.review') }],
      buildView: () => ({
        title: t(lang, 'overview.item.reviewerTestsTitle'),
        reason: t(lang, 'overview.item.reviewerTestsReason'),
      }),
    });
  }

  // --- Group 4: Diff / AST / AI signals (NO DF-705 clustering!) ---
  const handledRules = new Set(['test', 'github_ci', 'behavior']);
  const failedRowKeys = new Set(failedRows.map((r) => r.key));
  for (const item of computedAdvice?.items || []) {
    if (!item || handledRules.has(item.rule)) continue;
    if (item.id === 'reviewer-tests' || failedRowKeys.has(item.id)) continue;

    const metaRank = mapFindingRule(item);
    const locParts = parseLocationParts(item.location);
    const nodeObj = item.node ? nodesById.get(item.node) : null;
    const unresolvedNodePath =
      !nodeObj && typeof item.node === 'string' && item.node.includes('::')
        ? normalizeRelativePath(item.node.split('::')[0])
        : '';
    const itemSources = Array.isArray(item.sources) && item.sources.length
      ? item.sources.map((s) => ({
          kind: s.kind || (item.rule === 'ai' ? 'ai' : 'ast'),
          path: s.path || '',
          line: s.line || 0,
          side: s.side || 'current',
          nodeId: s.nodeId || '',
          location: s.location || '',
          snippetId: s.snippetId || '',
          span: s.span || null,
          displayRef: s.displayRef || '',
        }))
      : [
          {
            kind: item.rule === 'ai' ? 'ai' : 'ast',
            path: normalizeRelativePath(item.file || nodeObj?.path || unresolvedNodePath || locParts.path || ''),
            line:
              Number.isSafeInteger(item.line) && item.line > 0
                ? item.line
                : locParts.line || nodeObj?.current?.line || nodeObj?.old?.line || 0,
            side: item.side || locParts.side || (nodeObj?.current ? 'current' : 'old'),
            nodeId: item.node || locParts.nodeId || '',
            location: item.location || '',
            snippetId: item.snippetId || '',
            span: item.span || null,
            displayRef: nodeObj?.name || '',
          },
        ];

    candidates.push({
      id: `finding:${sha256Hex16(String(item.id || ''))}`,
      priorityRank: metaRank.priorityRank,
      categoryRank: metaRank.categoryRank,
      epistemic: metaRank.epistemic,
      fromOldHead: true,
      isHumanConfirmedBlocker: item.tier === 'block',
      sources: itemSources,
      buildView: (permitted, ctx) => {
        const safeRef = formatSourceShortRef(permitted[0], lang);
        const title = ctx.sourceWasFiltered
          ? buildFindingTitle(item.rule, permitted, safeRef, lang)
          : item.title || buildFindingTitle(item.rule, permitted, safeRef, lang);
        const reason = ctx.sourceWasFiltered
          ? t(lang, 'overview.item.recomputedReason')
          : item.detail || item.action || t(lang, 'overview.item.astTitle', { rule: item.rule || 'diff', target: safeRef });
        return { title, reason };
      },
    });
  }

  // Optional caller-supplied structured candidates (e.g., multi-source regression checks).
  if (Array.isArray(opts.extraCandidates)) {
    for (const extra of opts.extraCandidates) {
      if (extra && Array.isArray(extra.sources) && typeof extra.buildView === 'function') {
        candidates.push(extra);
      }
    }
  }

  // Materialize all non-low-risk candidates first so we know which files already appear.
  const materialized = [];
  let neutralRevokedBlockers = Number.isSafeInteger(safeReview.privateNeutralBlockers)
    ? safeReview.privateNeutralBlockers
    : 0;

  for (const cand of candidates) {
    const res = materializeCandidate(cand, scopeCtx, {
      lang,
      headChanged,
      oldSha,
      newSha,
      fileIndexByPath,
      nodesById,
    });
    if (res.dropped) {
      if (res.hiddenConfirmedBlocker) neutralRevokedBlockers += 1;
      continue;
    }
    materialized.push(res.item);
    if (res.item.priorityRank <= 2 && res.item.path) {
      pathsWithHighSignal.add(res.item.path);
    }
  }

  // Add remaining changed files without higher-priority signals as individual P3 low-risk items.
  for (let i = 0; i < files.length; i++) {
    const p = normalizeRelativePath(files[i]?.path || '');
    if (!p || pathsWithHighSignal.has(p)) continue;
    const cand = {
      id: `file:${p}`,
      priorityRank: 3,
      categoryRank: 6,
      epistemic: 'inference',
      fromOldHead: true,
      sources: [
        {
          kind: 'diff',
          path: p,
          line: 1,
          side: 'current',
          target: { type: 'file', fileIndex: i, path: p, line: 1, side: 'current' },
        },
      ],
      buildView: (permitted) => ({
        title: t(lang, 'overview.item.lowRiskFileTitle', { path: permitted[0].path }),
        reason: t(lang, 'overview.item.lowRiskFileReason'),
      }),
    };
    const res = materializeCandidate(cand, scopeCtx, {
      lang,
      headChanged,
      oldSha,
      newSha,
      fileIndexByPath,
      nodesById,
    });
    if (!res.dropped) materialized.push(res.item);
  }

  materialized.sort(compareOverviewItems);

  const counts = {
    evidence: 0,
    missingData: 0,
    inference: 0,
    stale: 0,
    blockers: 0,
    risks: 0,
    remaining: 0,
    all: materialized.length,
  };
  const blockers = [];
  const risks = [];
  const missingItems = [];
  const remainingItems = [];

  for (const it of materialized) {
    if (it.stale) {
      counts.stale += 1;
    } else if (it.epistemic === 'evidence') {
      counts.evidence += 1;
    } else if (it.epistemic === 'missing_data') {
      counts.missingData += 1;
    } else {
      counts.inference += 1;
    }

    if (!it.stale && it.priorityRank === 0 && it.epistemic !== 'missing_data') {
      blockers.push(it);
    }
    if (!it.stale && it.priorityRank <= 1 && it.epistemic !== 'missing_data') {
      risks.push(it);
    }
    if (it.epistemic === 'missing_data') {
      missingItems.push(it);
    }
    if (it.priorityRank === 3) {
      remainingItems.push(it);
    }
  }
  counts.blockers = blockers.length;
  counts.risks = risks.length;
  counts.remaining = remainingItems.length;

  const top5 = materialized.slice(0, 5);
  const shownBlockersInTop5 = top5.filter(
    (it) => !it.stale && it.priorityRank === 0 && it.epistemic !== 'missing_data',
  ).length;
  const overflowBlockersCount = Math.max(0, blockers.length - shownBlockersInTop5);

  const zeroRisksButIncomplete =
    !headChanged &&
    blockers.length === 0 &&
    risks.length === 0 &&
    (counts.missingData > 0 || (computedAdvice.pending?.length || 0) > 0 || computedAdvice.status !== 'ready');

  const allClearInVerifiedScope =
    !headChanged &&
    blockers.length === 0 &&
    risks.length === 0 &&
    counts.missingData === 0 &&
    counts.stale === 0 &&
    computedAdvice.status === 'ready';

  return {
    lang,
    headChanged,
    oldHeadSha: headChanged ? oldSha : '',
    newHeadSha: headChanged ? newSha : '',
    fullRevoked: false,
    items: materialized,
    top5,
    blockers,
    risks,
    missingItems,
    remainingItems,
    totalBlockers: blockers.length,
    shownBlockersInTop5,
    overflowBlockersCount,
    neutralRevokedBlockers,
    counts,
    zeroRisksButIncomplete,
    allClearInVerifiedScope,
    adviceStatus: computedAdvice.status,
  };
}
