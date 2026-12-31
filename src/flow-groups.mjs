// Pure browser-safe & Node-safe flow-based change grouping engine for DF-703 (DiffFox v0.7 Stage B).
// Zero external dependencies, zero node:* imports, zero network calls, zero mutations of model/review/assess().
// Strict fail-closed permission filtering BEFORE constructing IDs, titles, shared tags, counts, missingSides, or targets.
import { assess, findings } from './advice.mjs';
import { isEvidenceScopeMismatch } from './business-summary.mjs';
import { extractSideSource } from './context.mjs';
import { evaluatePrivateAuthLease, isPrivateGitHubModel } from './github-private-state.mjs';
import {
  DEFAULT_LOCALE,
  getLocalGitFreshness,
  isGitHubScopeIncomplete,
  isLocalGitScopeIncomplete,
  t,
} from './i18n.mjs';
import {
  createRevocationContext,
  filterPermittedSources,
  isSourcePermitted,
} from './risk-overview.mjs';
import {
  isLocationInRevokedScope,
  isPathInRevokedScope,
  isSpanInRevokedScope,
} from './session.mjs';
import { fileDiff, ignored, normalizeRelativePath, sha256Hex16 } from './shared.mjs';

const EPISTEMIC_RANK = Object.freeze({
  stated_req: 0,
  evidenced: 1,
  evidence: 1,
  missing_data: 2,
  inference: 3,
  none: 4,
});

const CONFIG_EXT_RE = /\.(?:json|ya?ml|toml|ini|conf|env|cfg|xml|properties)$/i;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tar|wasm|bin|exe|dll|so|dylib|woff2?|ttf|eot|otf|mp[34]|mov|avi|sqlite3?|db)$/i;
const REDACTED_PATH_TOKEN_RE = /^redacted:path:[a-f0-9]{16}$/i;
const REDACTED_NODE_TOKEN_RE = /^redacted:node:[a-f0-9]{16}$/i;

function isRedactedToken(val) {
  if (typeof val !== 'string' || !val) return false;
  return val === '[REDACTED]' || REDACTED_PATH_TOKEN_RE.test(val) || REDACTED_NODE_TOKEN_RE.test(val);
}

function compareStr(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function compareFlowGroups(a, b) {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  if (a.blockerCount !== b.blockerCount) return b.blockerCount - a.blockerCount;
  if (a.riskCount !== b.riskCount) return b.riskCount - a.riskCount;
  if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
  return compareStr(a.canonicalKey, b.canonicalKey);
}

export function compareFlowMembers(a, b) {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  if (a.hopOrder !== b.hopOrder) return a.hopOrder - b.hopOrder;
  if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
  return compareStr(a.canonicalKey, b.canonicalKey);
}

export function compareFlowFlatItems(a, b) {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
  if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
  return compareStr(a.canonicalKey, b.canonicalKey);
}

// Subtract covered 1-based inclusive [start, end] AST spans from a hunk span.
// Returns sorted, non-overlapping remaining spans.
export function subtractCoveredSpans(span, coveredSpans) {
  if (!Array.isArray(span) || span.length < 2) return [];
  const start = Number(span[0]);
  const end = Number(span[1]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || start > end) {
    return [];
  }
  const cov = [];
  for (const s of coveredSpans || []) {
    if (!Array.isArray(s) || s.length < 2) continue;
    const cs = Number(s[0]);
    const ce = Number(s[1]);
    if (!Number.isSafeInteger(cs) || !Number.isSafeInteger(ce) || cs > ce) continue;
    if (ce < start || cs > end) continue;
    cov.push([Math.max(start, cs), Math.min(end, ce)]);
  }
  if (cov.length === 0) return [[start, end]];
  cov.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const merged = [cov[0].slice()];
  for (let i = 1; i < cov.length; i++) {
    const last = merged[merged.length - 1];
    if (cov[i][0] <= last[1] + 1) {
      if (cov[i][1] > last[1]) last[1] = cov[i][1];
    } else {
      merged.push(cov[i].slice());
    }
  }
  const out = [];
  let cursor = start;
  for (const [ms, me] of merged) {
    if (cursor < ms) out.push([cursor, ms - 1]);
    cursor = me + 1;
  }
  if (cursor <= end) out.push([cursor, end]);
  return out;
}

function subtractRevokedLinesFromSpan(path, side, span, scopeCtx) {
  if (!span) return [];
  const norm = normalizeRelativePath(path || '');
  if (!norm || ignored(norm) || scopeCtx?.contentsRevoked) return [];
  if (isPathInRevokedScope(norm, scopeCtx?.revokedScope)) return [];
  const rawRevokedSpans = Array.isArray(scopeCtx?.revokedScope?.revokedSpans)
    ? scopeCtx.revokedScope.revokedSpans
    : [];
  const matchingSpans = [];
  for (const rs of rawRevokedSpans) {
    if (!rs || typeof rs !== 'object') continue;
    if (rs.path && normalizeRelativePath(rs.path) !== norm) continue;
    if (rs.side && rs.side !== side) continue;
    if (Number.isSafeInteger(rs.startLine) && Number.isSafeInteger(rs.endLine) && rs.startLine <= rs.endLine) {
      matchingSpans.push([rs.startLine, rs.endLine]);
    }
  }
  const surviving = matchingSpans.length
    ? subtractCoveredSpans(span, matchingSpans)
    : [span];
  return surviving.filter(([s, e]) =>
    isSourcePermitted(
      {
        kind: 'diff',
        path: norm,
        side,
        line: s,
        span: { startLine: s, endLine: e },
      },
      scopeCtx,
    ),
  );
}

function countChunkLines(value) {
  if (!value) return 0;
  return value.split('\n').length - Number(value.endsWith('\n'));
}

function countTextLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.replace(/\r\n/g, '\n').split('\n').length - Number(text.endsWith('\n'));
}

function formatSpanText(sp) {
  if (!sp) return '';
  return sp[0] === sp[1] ? `L${sp[0]}` : `L${sp[0]}–L${sp[1]}`;
}

function normalizeSpan(raw) {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const s = Number(raw[0]);
  const e = Number(raw[1]);
  if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < 1 || s > e) return null;
  return [s, e];
}

// Extract diff hunks from a file entry using fileDiff(), grouping adjacent removed/added chunks into 1 hunk.
// Also accepts explicit file.hunks metadata when provided by fixtures or upstream callers.
export function extractDiffHunks(file) {
  if (!file || typeof file !== 'object') return [];
  const normPath = normalizeRelativePath(file.path || '');
  const isConfig = CONFIG_EXT_RE.test(normPath);

  if (Array.isArray(file.hunks)) {
    return file.hunks
      .filter((hk) => hk && typeof hk === 'object')
      .map((hk) => {
        const oldSpan = normalizeSpan(hk.oldSpan);
        const currentSpan = normalizeSpan(hk.currentSpan);
        const reasonKind =
          hk.reasonKind ||
          (isConfig ? 'config' : oldSpan && !currentSpan ? 'deleted_outside_ast' : 'hunk');
        return {
          oldSpan,
          currentSpan,
          reasonKind,
          fromOldHead: Boolean(hk.fromOldHead),
          missingOldReason: typeof hk.missingOldReason === 'string' ? hk.missingOldReason : '',
          missingCurrentReason: typeof hk.missingCurrentReason === 'string' ? hk.missingCurrentReason : '',
        };
      })
      .filter((hk) => hk.oldSpan || hk.currentSpan);
  }

  const hasOldText = typeof file.old === 'string';
  const hasCurText = typeof file.current === 'string';
  if (!hasOldText && !hasCurText) return [];

  const { chunks } = fileDiff(hasOldText ? file.old : '', hasCurText ? file.current : '');
  const hunks = [];
  let oldLine = 1;
  let curLine = 1;
  let pending = null;

  const flush = () => {
    if (!pending) return;
    const oldSpan = pending.oldCount > 0 ? [pending.oldStart, pending.oldStart + pending.oldCount - 1] : null;
    const currentSpan =
      pending.curCount > 0 ? [pending.curStart, pending.curStart + pending.curCount - 1] : null;
    if (oldSpan || currentSpan) {
      const reasonKind = isConfig
        ? 'config'
        : oldSpan && !currentSpan
          ? 'deleted_outside_ast'
          : 'hunk';
      hunks.push({
        oldSpan,
        currentSpan,
        reasonKind,
        fromOldHead: Boolean(file.fromOldHead),
        missingOldReason: '',
        missingCurrentReason: '',
      });
    }
    pending = null;
  };

  for (const c of chunks) {
    const lineCount = countChunkLines(c.value);
    if (c.added) {
      if (!pending) pending = { oldStart: oldLine, oldCount: 0, curStart: curLine, curCount: 0 };
      if (pending.curCount === 0) pending.curStart = curLine;
      pending.curCount += lineCount;
      curLine += lineCount;
    } else if (c.removed) {
      if (!pending) pending = { oldStart: oldLine, oldCount: 0, curStart: curLine, curCount: 0 };
      if (pending.oldCount === 0) pending.oldStart = oldLine;
      pending.oldCount += lineCount;
      oldLine += lineCount;
    } else {
      flush();
      oldLine += lineCount;
      curLine += lineCount;
    }
  }
  flush();
  return hunks;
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
  return { changed, oldSha, newSha };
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

// Jointly verify that ONE call site (at its ORIGINAL `siteIndex`) passes BOTH:
// (1) full call-site line span permission in `snapshot`, and
// (2) all `viaPaths` on that exact same call site (when edgeSiteViaPaths is present).
function isEdgeCallSitePermitted(model, snapshot, edge, site, siteIndex, fromMeta, scopeCtx) {
  if (!site || typeof site !== 'object') return false;
  if (site.viaRevoked === true || site.invocation === '[REDACTED]') return false;
  const fromPath = fromMeta?.path || '';
  const entries = model?.contextMeta?.edgeSiteViaPaths?.[snapshot];
  const match = Array.isArray(entries)
    ? entries.find(
        (e) =>
          e &&
          e.from === edge.from &&
          e.to === edge.to &&
          (edge.kind ? e.kind === edge.kind : e.kind !== 'ref'),
      )
    : null;
  const viaSites = Array.isArray(match?.sites) ? match.sites : null;

  const siteStart = Number.isSafeInteger(site.line) && site.line > 0 ? site.line : 0;
  const siteEnd =
    Number.isSafeInteger(site.endLine) && site.endLine >= siteStart ? site.endLine : siteStart;
  if (siteStart > 0) {
    const lineOk = isSourcePermitted(
      {
        kind: 'ast',
        nodeId: edge.from,
        path: fromPath,
        side: snapshot,
        line: siteStart,
        span: { startLine: siteStart, endLine: siteEnd },
      },
      scopeCtx,
    );
    if (!lineOk) return false;
  } else if (
    scopeCtx.contentsRevoked ||
    isPathInRevokedScope(fromPath, scopeCtx.revokedScope) ||
    (Array.isArray(scopeCtx.revokedScope?.revokedSpans) &&
      scopeCtx.revokedScope.revokedSpans.some(
        (rs) =>
          (!rs.path || normalizeRelativePath(rs.path) === fromPath) &&
          (!rs.side || rs.side === snapshot),
      ))
  ) {
    // Missing site line under active revocation on caller side: fail closed.
    return false;
  }

  if (viaSites && viaSites.length > 0) {
    const vs =
      viaSites.find((v) => v && v.siteIndex === siteIndex) ||
      (siteStart > 0 ? viaSites.find((v) => v && v.line === siteStart) : null) ||
      viaSites[siteIndex] ||
      null;
    if (vs?.viaRevoked === true) return false;
    if (vs && Array.isArray(vs.viaPaths)) {
      for (const vp of vs.viaPaths) {
        const norm = normalizeRelativePath(vp || '');
        if (norm && (ignored(norm) || isPathInRevokedScope(norm, scopeCtx.revokedScope))) {
          return false;
        }
      }
    }
  }
  return true;
}

function hasPermittedEdgeCallSite(model, snapshot, edge, fromMeta, scopeCtx) {
  const sites = Array.isArray(edge?.[snapshot]) ? edge[snapshot] : [];
  for (let idx = 0; idx < sites.length; idx++) {
    if (isEdgeCallSitePermitted(model, snapshot, edge, sites[idx], idx, fromMeta, scopeCtx)) {
      return true;
    }
  }
  return false;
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

function getPermittedModuleStatementSpans(node, side, scopeCtx) {
  const path = normalizeRelativePath(node?.path || '');
  const rawSpans = node?.[side]?.statementSpans;
  if (!path || !Array.isArray(rawSpans) || rawSpans.length === 0) return [];
  const out = [];
  for (const st of rawSpans) {
    if (!st || !Number.isSafeInteger(st.line) || st.line < 1) continue;
    const endLine = Number.isSafeInteger(st.endLine) && st.endLine >= st.line ? st.endLine : st.line;
    const surviving = subtractRevokedLinesFromSpan(path, side, [st.line, endLine], scopeCtx);
    for (const [s, e] of surviving) {
      out.push({ line: s, endLine: e });
    }
  }
  return out;
}

function intersectSpanPair(a, b) {
  const s = Math.max(a[0], b[0]);
  const e = Math.min(a[1], b[1]);
  return s <= e ? [s, e] : null;
}

function isAstNodeSpanPermitted(node, side, scopeCtx) {
  const path = normalizeRelativePath(node?.path || '');
  if (!path || ignored(path) || scopeCtx.contentsRevoked) return { ok: false, ext: null, statementSpans: null };
  if (isPathInRevokedScope(path, scopeCtx.revokedScope)) return { ok: false, ext: null, statementSpans: null };

  const ext = extractSideSource(node, side);
  if (node?.kind === 'module' && Array.isArray(node?.[side]?.statementSpans)) {
    const statementSpans = getPermittedModuleStatementSpans(node, side, scopeCtx);
    if (statementSpans.length === 0) return { ok: false, ext: null, statementSpans: [] };
    return { ok: true, ext: ext.ok ? ext : null, statementSpans };
  }
  if (ext.ok) {
    const ok = isSourcePermitted(
      {
        kind: 'ast',
        nodeId: node.id,
        path,
        side,
        line: ext.line,
        span: ext.span,
      },
      scopeCtx,
    );
    return ok ? { ok: true, ext, statementSpans: null } : { ok: false, ext: null, statementSpans: null };
  }
  // Fallback when AST side exists in model.nodes without full code snippet.
  const sideObj = node?.[side];
  if (!sideObj) return { ok: false, ext: null, statementSpans: null };
  const line = Number.isSafeInteger(sideObj.line) && sideObj.line > 0 ? sideObj.line : null;
  const ok = isSourcePermitted(
    {
      kind: 'ast',
      nodeId: node.id,
      path,
      side,
      line,
    },
    scopeCtx,
  );
  return ok ? { ok: true, ext: null, statementSpans: null } : { ok: false, ext: null, statementSpans: null };
}

function classifyFileKind(path, reason = '') {
  const r = String(reason || '').toLowerCase();
  if (r.includes('too_large') || r.includes('truncat') || r.includes('budget_exceeded')) return 'truncated';
  if (r === 'binary' || BINARY_EXT_RE.test(path)) return 'binary';
  return 'unverified';
}

function hasUsableExcerpt(file, side, span) {
  if (!span) return false;
  if (side === 'current') {
    if (file.currentMissing || typeof file.current !== 'string' || file.current.length === 0) return false;
    return span[1] <= countTextLines(file.current);
  }
  if (file.oldMissing || typeof file.old !== 'string' || file.old.length === 0) return false;
  return span[1] <= countTextLines(file.old);
}

function getFileUnitReason(fileKind, lang) {
  if (fileKind === 'truncated') return t(lang, 'fg.reason.truncated');
  if (fileKind === 'binary') return t(lang, 'fg.reason.binary');
  return t(lang, 'fg.reason.unverifiedFile');
}

function getHunkReason(reasonKind, sideSummary, lang) {
  if (reasonKind === 'config') return t(lang, 'fg.reason.configHunk', { span: sideSummary });
  if (reasonKind === 'deleted_outside_ast') return t(lang, 'fg.reason.deletedHunk', { span: sideSummary });
  return t(lang, 'fg.reason.uncoveredHunk', { span: sideSummary });
}

function isCheckPrLevel(c) {
  if (!c || typeof c !== 'object') return false;
  if (c.signalScope === 'pr_level') return true;
  if (c.flowId || c.entryNodeId) return false;
  return !c.path && !c.symbol && !c.nodeId;
}

export function getFlowGroupsTabItems(flowGroups, tab = 'priority', expanded = false) {
  if (!flowGroups) return [];
  if (flowGroups.fullRevoked) return flowGroups.neutralCard ? [flowGroups.neutralCard] : [];
  if (tab === 'shared') return Array.isArray(flowGroups.sharedChanges) ? flowGroups.sharedChanges : [];
  if (tab === 'unassigned') return Array.isArray(flowGroups.unassigned) ? flowGroups.unassigned : [];
  const list = tab === 'risk' ? flowGroups.riskFlows : flowGroups.flows;
  if (!Array.isArray(list)) return [];
  return expanded ? list : list.slice(0, 3);
}

export function buildFlowGroups(model, rows = [], review = {}, advice = null, overview = null, opts = {}) {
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
  const authState =
    safeReview?.privateAuthState || model?.metadata?.github?.privateBridge?.authState || null;
  const isFullRevoked = Boolean(
    isPrivate &&
      ((lease && ['repo_revoked', 'account_revoked', 'expired'].includes(lease.status)) ||
        authState?.revocationRedacted ||
        authState?.leaseExpiredRedacted),
  );

  // Full fail-closed path: strictly 1 neutral card, zero paths/symbols/IDs/links.
  if (isFullRevoked) {
    const hiddenCount =
      Number.isSafeInteger(overview?.neutralRevokedBlockers) && overview.neutralRevokedBlockers > 0
        ? overview.neutralRevokedBlockers
        : Number.isSafeInteger(safeReview?.privateNeutralBlockers)
          ? safeReview.privateNeutralBlockers
          : 0;
    const neutralCard = {
      id: 'fg:full-revoked',
      canonicalKey: '\u00000\u0000fg:full-revoked',
      name: t(lang, 'fg.fullRevoked.title'),
      reason:
        t(lang, 'fg.fullRevoked.reason') +
        (hiddenCount > 0 ? ' ' + t(lang, 'fg.neutralHidden', { count: hiddenCount }) : ''),
      epistemic: 'missing_data',
      priorityRank: 0,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      blockerCount: 0,
      riskCount: 0,
      stale: false,
      target: null,
      members: [],
      chain: [],
      isNeutralRevoked: true,
    };
    return {
      lang,
      headChanged: false,
      oldHeadSha: '',
      newHeadSha: '',
      fullRevoked: true,
      neutralCard,
      flows: [],
      validFlows: [],
      riskFlows: [],
      sharedChanges: [],
      unassigned: [],
      prLevelSignals: [],
      zeroFlowsIncomplete: false,
      neutralHiddenCount: hiddenCount,
      counts: {
        astUnits: 0,
        uncoveredHunks: 0,
        fileLevelUnits: 0,
        unique: 0,
        assignedUnique: 0,
        shared: 0,
        unassigned: 0,
        flows: 0,
        stale: 0,
      },
    };
  }

  const scopeCtx = createRevocationContext(model, safeReview, opts.revokedScope || null);
  const activeRevocation = hasActiveRevocation(scopeCtx, model);
  const headInfo = detectHeadChange(model, safeReview);
  const wrongEvidenceScope = isEvidenceScopeMismatch(model, safeReview);
  const fileList = Array.isArray(model?.files) ? model.files : [];
  const fileIndexByPath = new Map(fileList.map((f, idx) => [normalizeRelativePath(f?.path || ''), idx]));
  const fileHunksCache = new Map();
  const getCachedFileHunks = (fileIndex) => {
    if (fileIndex < 0 || !fileList[fileIndex]) return [];
    if (!fileHunksCache.has(fileIndex)) {
      fileHunksCache.set(fileIndex, extractDiffHunks(fileList[fileIndex]));
    }
    return fileHunksCache.get(fileIndex);
  };

  // --- 1. Permitted nodes & changed AST units (fail-closed per side) ---
  const permittedNodesById = new Map();
  const allModelNodeByName = new Map();
  const astUnitsById = new Map();
  const astUnits = [];
  const coveredByPathCurrent = new Map();
  const coveredByPathOld = new Map();
  let hasRedactedOrExcludedNodes = Boolean(
    (Array.isArray(scopeCtx.revokedScope?.excludedPaths) && scopeCtx.revokedScope.excludedPaths.length > 0) ||
      (Array.isArray(scopeCtx.revokedScope?.revokedPaths) && scopeCtx.revokedScope.revokedPaths.length > 0) ||
      (Array.isArray(model?.session?.redactions) &&
        model.session.redactions.some((r) => r && (r.kind === 'node' || r.kind === 'file' || r.kind === 'scope'))),
  );

  for (const node of model?.nodes || []) {
    if (!node || typeof node !== 'object' || !node.id) continue;
    if (node.name && node.name !== '[REDACTED]') {
      if (!allModelNodeByName.has(node.name)) allModelNodeByName.set(node.name, []);
      allModelNodeByName.get(node.name).push(node);
    }
    const path = normalizeRelativePath(node.path || '');
    if (isRedactedToken(node.id) || isRedactedToken(node.path) || isRedactedToken(path) || node.name === '[REDACTED]') {
      hasRedactedOrExcludedNodes = true;
      continue;
    }
    if (!path || ignored(path) || scopeCtx.contentsRevoked) continue;
    if (isPathInRevokedScope(path, scopeCtx.revokedScope)) {
      hasRedactedOrExcludedNodes = true;
      continue;
    }

    const curCheck = node.current
      ? isAstNodeSpanPermitted(node, 'current', scopeCtx)
      : { ok: false, ext: null, statementSpans: null };
    const oldCheck = node.old
      ? isAstNodeSpanPermitted(node, 'old', scopeCtx)
      : { ok: false, ext: null, statementSpans: null };
    if (!curCheck.ok && !oldCheck.ok) {
      hasRedactedOrExcludedNodes = true;
      continue;
    }

    permittedNodesById.set(node.id, {
      node,
      path,
      curOk: curCheck.ok,
      oldOk: oldCheck.ok,
      curExt: curCheck.ext,
      oldExt: oldCheck.ext,
      curSpans: curCheck.statementSpans,
      oldSpans: oldCheck.statementSpans,
    });

    if (node.state === 'same' && !node.rewired) continue;

    const isModuleWithSpans =
      node.kind === 'module' &&
      ((Array.isArray(curCheck.statementSpans) && curCheck.statementSpans.length > 0) ||
        (Array.isArray(oldCheck.statementSpans) && oldCheck.statementSpans.length > 0));

    if (isModuleWithSpans) {
      if (Array.isArray(curCheck.statementSpans) && curCheck.statementSpans.length > 0) {
        if (!coveredByPathCurrent.has(path)) coveredByPathCurrent.set(path, []);
        for (const sp of curCheck.statementSpans) {
          coveredByPathCurrent.get(path).push([sp.line, sp.endLine]);
        }
      }
      if (Array.isArray(oldCheck.statementSpans) && oldCheck.statementSpans.length > 0) {
        if (!coveredByPathOld.has(path)) coveredByPathOld.set(path, []);
        for (const sp of oldCheck.statementSpans) {
          coveredByPathOld.get(path).push([sp.line, sp.endLine]);
        }
      }
    } else if (node.kind !== 'module') {
      if (curCheck.ext) {
        if (!coveredByPathCurrent.has(path)) coveredByPathCurrent.set(path, []);
        coveredByPathCurrent.get(path).push([curCheck.ext.line, curCheck.ext.endLine]);
      }
      if (oldCheck.ext) {
        if (!coveredByPathOld.has(path)) coveredByPathOld.set(path, []);
        coveredByPathOld.get(path).push([oldCheck.ext.line, oldCheck.ext.endLine]);
      }
    }

    let chosenSide = curCheck.ok ? 'current' : 'old';
    let chosenExt = chosenSide === 'current' ? curCheck.ext : oldCheck.ext;
    let sideObj = chosenSide === 'current' ? node.current : node.old;
    let startLine = chosenExt?.line || (Number.isSafeInteger(sideObj?.line) && sideObj.line > 0 ? sideObj.line : 1);
    let endLine = chosenExt?.endLine || startLine;
    const stale = Boolean(headInfo.changed && !node.isLatestHead);
    const fileIndex = fileIndexByPath.has(path) ? fileIndexByPath.get(path) : -1;
    const fileObj = fileIndex >= 0 ? fileList[fileIndex] : null;
    let moduleTarget = null;

    if (isModuleWithSpans) {
      const hunks = fileIndex >= 0 ? getCachedFileHunks(fileIndex) : [];
      const curSpans = Array.isArray(curCheck.statementSpans) ? curCheck.statementSpans : [];
      const oldSpans = Array.isArray(oldCheck.statementSpans) ? oldCheck.statementSpans : [];
      let matched = null;

      // 1. Prefer first permitted current hunk overlapping a real current statement span.
      if (curSpans.length > 0 && hunks.length > 0) {
        for (const hk of hunks) {
          const permCur = subtractRevokedLinesFromSpan(path, 'current', hk.currentSpan, scopeCtx);
          for (const hp of permCur) {
            for (const sp of curSpans) {
              const hit = intersectSpanPair(hp, [sp.line, sp.endLine]);
              if (hit) {
                matched = { side: 'current', line: hit[0], endLine: hit[1] };
                break;
              }
            }
            if (matched) break;
          }
          if (matched) break;
        }
      }
      // 2. Otherwise check deleted/modified old statement span intersecting a permitted old hunk.
      if (!matched && oldSpans.length > 0 && hunks.length > 0) {
        for (const hk of hunks) {
          const permOld = subtractRevokedLinesFromSpan(path, 'old', hk.oldSpan, scopeCtx);
          for (const hp of permOld) {
            for (const sp of oldSpans) {
              const hit = intersectSpanPair(hp, [sp.line, sp.endLine]);
              if (hit) {
                matched = { side: 'old', line: hit[0], endLine: hit[1] };
                break;
              }
            }
            if (matched) break;
          }
          if (matched) break;
        }
      }
      // 3. If no hunk matched and module is rewired, compare changed edges (state !== 'same')
      // SITE-BY-SITE across old vs current using two-pass multiset cancellation while keeping each
      // call site's ORIGINAL siteIndex for joint (line span, viaPaths) permission checks.
      if (!matched && node.rewired) {
        const exactLineSig = (s) =>
          JSON.stringify([
            s?.line || 0,
            s?.endLine || s?.line || 0,
            s?.expr || '',
            s?.guard || '',
            s?.invocation || '',
            Boolean(s?.awaited),
          ]);
        const textSig = (s) =>
          JSON.stringify([
            s?.expr || '',
            s?.guard || '',
            s?.invocation || '',
            Boolean(s?.awaited),
          ]);
        const changedSiteIndices = (sites, otherSites) => {
          const indices = sites.map((_, i) => i);
          if (!Array.isArray(otherSites) || otherSites.length === 0) return indices;
          const afterExact = [];
          const usedExactOther = new Set();
          for (const i of indices) {
            const k = exactLineSig(sites[i]);
            const oIdx = otherSites.findIndex((o, idx) => !usedExactOther.has(idx) && exactLineSig(o) === k);
            if (oIdx >= 0) {
              usedExactOther.add(oIdx);
            } else {
              afterExact.push(i);
            }
          }
          const usedTextOther = new Set(usedExactOther);
          const surviving = [];
          for (const i of afterExact) {
            const tk = textSig(sites[i]);
            const oIdx = otherSites.findIndex((o, idx) => !usedTextOther.has(idx) && textSig(o) === tk);
            if (oIdx >= 0) {
              usedTextOther.add(oIdx);
            } else {
              surviving.push(i);
            }
          }
          return surviving;
        };

        const modEdges = (model?.edges || []).filter(
          (e) => e && e.kind !== 'ref' && e.from === node.id && e.state !== 'same',
        );
        for (const snap of ['current', 'old']) {
          const otherSnap = snap === 'current' ? 'old' : 'current';
          const spans = snap === 'current' ? curSpans : oldSpans;
          if (spans.length === 0) continue;
          for (const e of modEdges) {
            const sites = Array.isArray(e[snap]) ? e[snap] : [];
            const otherSites = Array.isArray(e[otherSnap]) ? e[otherSnap] : [];
            const candIndices = changedSiteIndices(sites, otherSites);
            for (const siteIdx of candIndices) {
              const stSite = sites[siteIdx];
              const sLine = Number.isSafeInteger(stSite?.line) && stSite.line > 0 ? stSite.line : 0;
              const sEnd = Number.isSafeInteger(stSite?.endLine) && stSite.endLine >= sLine ? stSite.endLine : sLine;
              if (!sLine) continue;
              const hitSpan = spans.find((sp) => intersectSpanPair([sLine, sEnd], [sp.line, sp.endLine]));
              if (
                hitSpan &&
                isEdgeCallSitePermitted(
                  model,
                  snap,
                  e,
                  stSite,
                  siteIdx,
                  permittedNodesById.get(node.id),
                  scopeCtx,
                )
              ) {
                matched = { side: snap, line: hitSpan.line, endLine: hitSpan.endLine };
                break;
              }
            }
            if (matched) break;
          }
          if (matched) break;
        }
      }
      // 4. Only fall back to first permitted statement span when file diff text is completely absent AND no revocation is active.
      const hasFileDiffText =
        typeof fileObj?.old === 'string' || typeof fileObj?.current === 'string' || Array.isArray(fileObj?.hunks);
      if (!matched && !hasFileDiffText && !activeRevocation) {
        if (curSpans.length > 0) matched = { side: 'current', line: curSpans[0].line, endLine: curSpans[0].endLine };
        else if (oldSpans.length > 0) matched = { side: 'old', line: oldSpans[0].line, endLine: oldSpans[0].endLine };
      }
      // Do NOT synthesize a changed unit or jump target on an unchanged statement (e.g. L1) when all changed lines (e.g. L7) are revoked.
      if (!matched) continue;

      chosenSide = matched.side;
      startLine = matched.line;
      endLine = matched.endLine;
      if (fileObj && hasUsableExcerpt(fileObj, chosenSide, [startLine, endLine])) {
        moduleTarget = {
          type: 'file',
          fileIndex,
          path,
          line: startLine,
          endLine,
          side: chosenSide,
          nodeId: node.id,
          oldSnapshot: stale,
          oldHeadSha: stale ? headInfo.oldSha : '',
          newHeadSha: stale ? headInfo.newSha : '',
        };
      }
    }

    const unit = {
      id: node.id,
      kind: 'ast',
      symbol: node.name || path,
      path,
      line: startLine,
      endLine,
      side: chosenSide,
      state: node.state === 'same' && node.rewired ? 'rewired' : node.state,
      rewired: Boolean(node.rewired),
      test: Boolean(node.test),
      stale,
      canonicalKey: `${path}\u0000${String(startLine)}\u0000${node.id}`,
      target: moduleTarget || {
        type: 'node',
        nodeId: node.id,
        path,
        line: startLine,
        endLine,
        side: chosenSide,
        oldSnapshot: stale,
        oldHeadSha: stale ? headInfo.oldSha : '',
        newHeadSha: stale ? headInfo.newSha : '',
      },
      unitSignals: [],
    };
    astUnitsById.set(node.id, unit);
    astUnits.push(unit);
  }

  // --- 2. Uncovered hunks & binary/truncated file-level units (fail-closed per side BEFORE AST subtraction/hashing) ---
  const uncoveredHunks = [];
  const fileLevelUnits = [];
  const seenFileUnitPaths = new Set();
  const seenTextFilePaths = new Set();

  for (let fileIndex = 0; fileIndex < fileList.length; fileIndex++) {
    const file = fileList[fileIndex];
    if (!file || typeof file !== 'object') continue;
    const path = normalizeRelativePath(file.path || '');
    if (!path || isRedactedToken(file.path) || isRedactedToken(path) || ignored(path) || scopeCtx.contentsRevoked) continue;
    if (isPathInRevokedScope(path, scopeCtx.revokedScope)) continue;

    const isBinOrTrunc = Boolean(
      file.binary ||
        file.truncated ||
        file.isBinaryOrTruncated ||
        (file.old == null && file.current == null && (file.added > 0 || file.removed > 0) && !Array.isArray(file.hunks)),
    );

    if (isBinOrTrunc) {
      if (seenFileUnitPaths.has(path)) continue;
      seenFileUnitPaths.add(path);
      const fileKind = file.fileKind || (file.truncated ? 'truncated' : 'binary');
      const fId = `file:${sha256Hex16(`${path}:${fileKind}`)}`;
      const fileStale = Boolean(headInfo.changed && !file.isLatestHead);
      fileLevelUnits.push({
        id: fId,
        kind: 'file',
        isBinaryOrTruncated: true,
        fileKind,
        path,
        title: path,
        reason: getFileUnitReason(fileKind, lang),
        epistemic: 'missing_data',
        epistemicRank: EPISTEMIC_RANK.missing_data,
        priorityRank: 2,
        kindRank: 2,
        stale: fileStale,
        oldHeadSha: fileStale ? headInfo.oldSha : '',
        newHeadSha: fileStale ? headInfo.newSha : '',
        canonicalKey: `${path}\u00000\u0000${fId}`,
        target: { type: 'scope', signalScope: 'file_level' },
        missingSides: [],
      });
      continue;
    }

    seenTextFilePaths.add(path);
    const hunks = getCachedFileHunks(fileIndex);
    for (const hk of hunks) {
      // Fail-closed per-line permission split BEFORE subtracting AST spans, hashing IDs, or building labels/missingSides.
      // Revoking a single line (e.g. L12 in L10-L14) keeps surviving segments (L10-L11, L13-L14).
      const permittedCurSpans = subtractRevokedLinesFromSpan(path, 'current', hk.currentSpan, scopeCtx);
      const permittedOldSpans = subtractRevokedLinesFromSpan(path, 'old', hk.oldSpan, scopeCtx);

      if (permittedCurSpans.length === 0 && permittedOldSpans.length === 0) continue;

      const remCur = permittedCurSpans.flatMap((sp) =>
        subtractCoveredSpans(sp, coveredByPathCurrent.get(path) || []),
      );
      const remOld = permittedOldSpans.flatMap((sp) =>
        subtractCoveredSpans(sp, coveredByPathOld.get(path) || []),
      );

      if (remCur.length === 0 && remOld.length === 0) continue;

      const isStaleHunk = Boolean(headInfo.changed && !file.isLatestHead && !hk.isLatestHead);
      const pairCount = Math.max(remCur.length, remOld.length);

      for (let s = 0; s < pairCount; s++) {
        const curSp = s < remCur.length ? remCur[s] : null;
        const oldSp = s < remOld.length ? remOld[s] : null;
        const curSpanText = formatSpanText(curSp);
        const oldSpanText = formatSpanText(oldSp);
        const chosenSide = curSp ? 'current' : 'old';
        const primarySp = curSp || oldSp;
        const spanText = chosenSide === 'current' ? curSpanText : oldSpanText;
        const sideCurrentLabel = t(lang, 'fg.side.current');
        const sideOldLabel = t(lang, 'fg.side.old');
        const sideSummary =
          curSp && oldSp
            ? `${sideCurrentLabel} ${curSpanText} · ${sideOldLabel} ${oldSpanText}`
            : chosenSide === 'old'
              ? `${sideOldLabel} ${oldSpanText}`
              : `${sideCurrentLabel} ${curSpanText}`;

        // Hash strictly from permitted spans only (1 unit even when both sides remain).
        const hId = `hunk:${sha256Hex16(
          `${path}|${curSp ? `${curSp[0]}-${curSp[1]}` : 'none'}|${oldSp ? `${oldSp[0]}-${oldSp[1]}` : 'none'}`,
        )}`;

        const curTarget =
          curSp && hasUsableExcerpt(file, 'current', curSp)
            ? {
                type: 'file',
                fileIndex,
                path,
                line: curSp[0],
                endLine: curSp[1],
                side: 'current',
                oldSnapshot: isStaleHunk,
                oldHeadSha: isStaleHunk ? headInfo.oldSha : '',
                newHeadSha: isStaleHunk ? headInfo.newSha : '',
              }
            : null;
        const oldTarget =
          oldSp && hasUsableExcerpt(file, 'old', oldSp)
            ? {
                type: 'file',
                fileIndex,
                path,
                line: oldSp[0],
                endLine: oldSp[1],
                side: 'old',
                oldSnapshot: isStaleHunk,
                oldHeadSha: isStaleHunk ? headInfo.oldSha : '',
                newHeadSha: isStaleHunk ? headInfo.newSha : '',
              }
            : null;

        // Only permitted remaining sides may appear in missingSides (revoked sides were nulled above).
        const missingSides = [];
        if (curSp && !curTarget) {
          missingSides.push({
            side: 'current',
            span: curSpanText,
            reason: hk.missingCurrentReason || t(lang, 'fg.missingSide.default'),
          });
        }
        if (oldSp && !oldTarget) {
          missingSides.push({
            side: 'old',
            span: oldSpanText,
            reason: hk.missingOldReason || t(lang, 'fg.missingSide.default'),
          });
        }

        const primaryTarget = curTarget || oldTarget || null;
        const altTarget = curTarget && oldTarget ? oldTarget : null;
        const titleRange =
          curSp && oldSp
            ? `${curSpanText} / ${sideOldLabel} ${oldSpanText}`
            : chosenSide === 'old'
              ? `${sideOldLabel} ${oldSpanText}`
              : curSpanText;

        uncoveredHunks.push({
          id: hId,
          kind: 'hunk',
          isBinaryOrTruncated: false,
          path,
          side: chosenSide,
          line: primarySp[0],
          endLine: primarySp[1],
          oldLine: oldSp ? oldSp[0] : null,
          oldEndLine: oldSp ? oldSp[1] : null,
          spanText,
          curSpanText,
          oldSpanText,
          sideSummary,
          title: `${path} (${titleRange})`,
          reason: getHunkReason(hk.reasonKind, sideSummary, lang),
          epistemic: 'missing_data',
          epistemicRank: EPISTEMIC_RANK.missing_data,
          priorityRank: 2,
          kindRank: 1,
          stale: isStaleHunk,
          oldHeadSha: isStaleHunk ? headInfo.oldSha : '',
          newHeadSha: isStaleHunk ? headInfo.newSha : '',
          canonicalKey: `${path}\u0000${String(primarySp[0])}\u0000${hId}`,
          target: primaryTarget,
          altTarget,
          curTarget,
          oldTarget,
          missingSides,
        });
      }
    }
  }

  // Collect binary/truncated/unverified files from GitHub/localGit coverage and metadata.skipped.
  const coverageCandidates = [];
  const ghCov = model?.metadata?.github?.coverage;
  const lgCov = model?.metadata?.localGit?.coverage;
  for (const cov of [ghCov, lgCov]) {
    if (!cov || typeof cov !== 'object') continue;
    for (const s of cov.skipped || []) {
      if (s?.path) coverageCandidates.push({ path: s.path, reason: s.reason || 'non_source' });
    }
    for (const u of cov.unverified || []) {
      if (u?.path) coverageCandidates.push({ path: u.path, reason: u.reason || 'file_too_large' });
    }
  }
  for (const sp of model?.metadata?.skipped || []) {
    if (typeof sp === 'string' && sp) coverageCandidates.push({ path: sp, reason: '' });
    else if (sp?.path) coverageCandidates.push({ path: sp.path, reason: sp.reason || '' });
  }
  for (const cand of coverageCandidates) {
    const path = normalizeRelativePath(cand.path || '');
    if (!path || isRedactedToken(cand.path) || isRedactedToken(path) || ignored(path) || scopeCtx.contentsRevoked) continue;
    if (isPathInRevokedScope(path, scopeCtx.revokedScope)) continue;
    if (seenTextFilePaths.has(path) || seenFileUnitPaths.has(path)) continue;
    seenFileUnitPaths.add(path);
    const fileKind = classifyFileKind(path, cand.reason);
    const fId = `file:${sha256Hex16(`${path}:${fileKind}`)}`;
    fileLevelUnits.push({
      id: fId,
      kind: 'file',
      isBinaryOrTruncated: true,
      fileKind,
      path,
      title: path,
      reason: getFileUnitReason(fileKind, lang),
      epistemic: 'missing_data',
      epistemicRank: EPISTEMIC_RANK.missing_data,
      priorityRank: 2,
      kindRank: 2,
      stale: Boolean(headInfo.changed),
      oldHeadSha: headInfo.changed ? headInfo.oldSha : '',
      newHeadSha: headInfo.changed ? headInfo.newSha : '',
      canonicalKey: `${path}\u00000\u0000${fId}`,
      target: { type: 'scope', signalScope: 'file_level' },
      missingSides: [],
    });
  }

  // --- 3. Build snapshot-isolated permitted adjacency graphs (NEVER stitch old and current) ---
  const adj = { current: new Map(), old: new Map() };
  const inDegreeProd = { current: new Map(), old: new Map() };
  const edgeSet = { current: new Set(), old: new Set() };

  for (const edge of model?.edges || []) {
    if (!edge || edge.kind === 'ref') continue;
    if (!permittedNodesById.has(edge.from) || !permittedNodesById.has(edge.to)) continue;
    const fromMeta = permittedNodesById.get(edge.from);
    const toMeta = permittedNodesById.get(edge.to);

    for (const snap of ['current', 'old']) {
      if (snap === 'current' && edge.state === 'removed') continue;
      if (snap === 'old' && edge.state === 'added') continue;
      const sites = edge[snap];
      if (!Array.isArray(sites) || sites.length === 0) continue;
      if (snap === 'current' && (!fromMeta.curOk || !toMeta.curOk)) continue;
      if (snap === 'old' && (!fromMeta.oldOk || !toMeta.oldOk)) continue;
      if (!hasPermittedEdgeCallSite(model, snap, edge, fromMeta, scopeCtx)) continue;

      const eKey = `${edge.from}->${edge.to}`;
      edgeSet[snap].add(eKey);
      if (!adj[snap].has(edge.from)) adj[snap].set(edge.from, []);
      const list = adj[snap].get(edge.from);
      if (!list.includes(edge.to)) list.push(edge.to);
      if (!fromMeta.node.test && edge.from !== edge.to) {
        inDegreeProd[snap].set(edge.to, (inDegreeProd[snap].get(edge.to) || 0) + 1);
      }
    }
  }

  // --- 4. Partition signals into 3 explicit scopes: pr_level / flow / unit ---
  const prLevelSignals = [];
  const flowSignalsByEntryId = new Map();
  const flowSignalsByFlowId = new Map();
  const directEntryProofBySnap = { current: new Set(), old: new Set() };
  const isNodePermittedOnSnap = (nid, snap) => {
    const meta = permittedNodesById.get(nid);
    if (!meta) return false;
    return snap === 'current' ? meta.curOk : meta.oldOk;
  };

  const addFlowSignal = (map, key, sig) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(sig);
  };

  // Helper to resolve an AST unit strictly by exact ID or matching span inside the SAME snapshot side.
  // Never falls back to candidates[0] and never assigns when the requested side is missing or revoked.
  const isUnitPermittedOnSnap = (u, snap) => {
    const meta = permittedNodesById.get(u?.id);
    if (!meta) return false;
    return snap === 'current' ? meta.curOk : meta.oldOk;
  };
  const unitMatchesLineOnSnap = (u, snap, line) => {
    const meta = permittedNodesById.get(u?.id);
    if (!meta || !(snap === 'current' ? meta.curOk : meta.oldOk)) return false;
    if (meta.node?.kind === 'module') {
      const spans = snap === 'current' ? meta.curSpans : meta.oldSpans;
      if (Array.isArray(spans) && spans.length > 0) {
        return spans.some((sp) => line >= sp.line && line <= sp.endLine);
      }
      return false;
    }
    const ext = snap === 'current' ? meta.curExt : meta.oldExt;
    if (ext) return line >= ext.line && line <= ext.endLine;
    const sideObj = meta.node?.[snap];
    return Boolean(Number.isSafeInteger(sideObj?.line) && sideObj.line > 0 && sideObj.line === line);
  };
  const findAstUnitForLocation = (path, line, symbolOrNodeId, side = 'current') => {
    const snap = side === 'old' ? 'old' : 'current';
    const norm = normalizeRelativePath(path || '');
    if (symbolOrNodeId && astUnitsById.has(symbolOrNodeId)) {
      const exactUnit = astUnitsById.get(symbolOrNodeId);
      if (norm && exactUnit.path !== norm) return null;
      if (!isUnitPermittedOnSnap(exactUnit, snap)) return null;
      if (line > 0 && !unitMatchesLineOnSnap(exactUnit, snap, line)) return null;
      return exactUnit;
    }
    if (!norm) return null;
    const candidates = astUnits.filter((u) => u.path === norm);
    if (candidates.length === 0) return null;
    if (line > 0) {
      const exactMatches = candidates.filter((u) => unitMatchesLineOnSnap(u, snap, line));
      if (exactMatches.length === 1) return exactMatches[0];
      if (exactMatches.length > 1 && symbolOrNodeId) {
        const narrowed = exactMatches.filter((u) => u.id === symbolOrNodeId || u.symbol === symbolOrNodeId);
        return narrowed.length === 1 ? narrowed[0] : null;
      }
      return null;
    }
    if (symbolOrNodeId) {
      const byName = candidates.filter(
        (u) => u.symbol === symbolOrNodeId && isUnitPermittedOnSnap(u, snap),
      );
      return byName.length === 1 ? byName[0] : null;
    }
    return null;
  };

  // Build candidate name -> entry node ID map for matching flow-scoped cases.
  const permittedNodeByName = new Map();
  for (const [id, meta] of permittedNodesById.entries()) {
    if (!meta.node.name) continue;
    if (!permittedNodeByName.has(meta.node.name)) permittedNodeByName.set(meta.node.name, []);
    permittedNodeByName.get(meta.node.name).push(id);
  }

  // 4a. GitHub HEAD CI checks & statuses (PR-level unless explicitly mapped).
  const ghCi = model?.metadata?.github?.ci;
  if (ghCi) {
    const ciSha = String(ghCi.headSha || '').slice(0, 8) || 'HEAD';
    for (const [i, cr] of (ghCi.checkRuns || []).entries()) {
      if (cr?.state !== 'failed') continue;
      if (!isSourcePermitted({ kind: 'ci_check', checkName: cr.name, sha: ciSha }, scopeCtx)) continue;
      const label = cr.checkSuiteId ? `${cr.name} (suite #${cr.checkSuiteId})` : cr.name;
      prLevelSignals.push({
        id: `pr-ci-cr:${Number.isSafeInteger(cr.id) ? cr.id : sha256Hex16(String(cr.id ?? i))}`,
        label: t(lang, 'fg.prLevel.ciFailed', { name: label, sha: ciSha }),
        epistemic: 'evidenced',
        signalScope: 'pr_level',
        stale: Boolean(headInfo.changed),
        target: { type: 'scope', signalScope: 'pr_level' },
      });
    }
    for (const [i, st] of (ghCi.statuses || []).entries()) {
      if (st?.state !== 'failed') continue;
      if (!isSourcePermitted({ kind: 'ci_status', checkName: st.context, sha: ciSha }, scopeCtx)) continue;
      prLevelSignals.push({
        id: `pr-ci-st:${sha256Hex16(String(st.context || i))}`,
        label: t(lang, 'fg.prLevel.ciFailed', { name: st.context || String(i), sha: ciSha }),
        epistemic: 'evidenced',
        signalScope: 'pr_level',
        stale: Boolean(headInfo.changed),
        target: { type: 'scope', signalScope: 'pr_level' },
      });
    }
    if (ghCi.rollup && ghCi.rollup !== 'passed') {
      const ciAllRevoked = scopeCtx.ciChecksRevoked && scopeCtx.ciStatusesRevoked && scopeCtx.ciActionsRevoked;
      if (!ciAllRevoked) {
        const reasons = [
          ...(Array.isArray(ghCi.incompleteReasons) ? ghCi.incompleteReasons : []),
          ...(Array.isArray(ghCi.unverifiedReruns) && ghCi.unverifiedReruns.length ? ['rerun_unverified'] : []),
        ];
        prLevelSignals.push({
          id: `pr-ci-rollup:${ghCi.rollup}`,
          label: t(lang, 'fg.prLevel.ciIncomplete', {
            rollup: t(lang, `ci.rollup.${ghCi.rollup}`),
            sha: ciSha,
            details: reasons.join(', ') || ghCi.rollup,
          }),
          epistemic: 'missing_data',
          signalScope: 'pr_level',
          stale: false,
          target: { type: 'scope', signalScope: 'pr_level' },
        });
      }
    }
  }

  // 4b. Attached checks: PR-level vs flow-scoped vs unit-scoped.
  const checks = Array.isArray(model?.metadata?.checks) ? model.metadata.checks : [];
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    if (!c || c.status === 'passed') continue;
    const failed = c.status === 'failed';
    const cPath = c.path || (typeof c.nodeId === 'string' && c.nodeId.includes('::') ? c.nodeId.split('::')[0] : '');
    const cSide = c.side === 'old' || c.snapshot === 'old' ? 'old' : 'current';
    const checkSource = {
      kind: cPath ? 'code' : 'ci_check',
      path: cPath,
      line: Number.isSafeInteger(c.line) && c.line > 0 ? c.line : 0,
      side: cSide,
      nodeId: c.entryNodeId || c.nodeId || c.symbol || '',
      checkName: c.name || '',
      sha: String(model?.metadata?.headSha || '').slice(0, 8),
    };
    if (!isSourcePermitted(checkSource, scopeCtx)) continue;

    if (isCheckPrLevel(c)) {
      prLevelSignals.push({
        id: `pr-check:${i}`,
        label: t(lang, failed ? 'fg.prLevel.checkFailed' : 'fg.prLevel.checkPending', {
          name: c.name || t(lang, 'fg.prLevel.unnamed'),
        }),
        epistemic: failed ? 'evidenced' : 'missing_data',
        signalScope: 'pr_level',
        stale: Boolean(headInfo.changed),
        target: { type: 'scope', signalScope: 'pr_level' },
      });
      continue;
    }

    if (c.flowId || c.entryNodeId || c.signalScope === 'flow') {
      const sig = {
        sigKey: `check:${i}`,
        side: cSide,
        epistemic: failed ? 'evidenced' : 'missing_data',
        label: c.name || t(lang, failed ? 'fg.signal.flowFailed' : 'fg.signal.flowPending'),
        blockerCount: failed ? 1 : 0,
        riskCount: failed ? 0 : 1,
      };
      // Strict single-destination precedence: flowId > entryNodeId > exact/unambiguous symbol.
      // Verify the target entry exists and is permitted on `cSide` before attaching flow evidence.
      if (c.flowId) {
        if (!c.entryNodeId || isNodePermittedOnSnap(c.entryNodeId, cSide)) {
          addFlowSignal(flowSignalsByFlowId, c.flowId, sig);
          if (failed && c.entryNodeId && isNodePermittedOnSnap(c.entryNodeId, cSide)) {
            directEntryProofBySnap[cSide].add(c.entryNodeId);
          }
        }
      } else if (c.entryNodeId) {
        if (isNodePermittedOnSnap(c.entryNodeId, cSide)) {
          addFlowSignal(flowSignalsByEntryId, c.entryNodeId, sig);
          if (failed) directEntryProofBySnap[cSide].add(c.entryNodeId);
        }
      } else if (c.symbol) {
        if (permittedNodesById.has(c.symbol)) {
          if (isNodePermittedOnSnap(c.symbol, cSide)) {
            addFlowSignal(flowSignalsByEntryId, c.symbol, sig);
            if (failed) directEntryProofBySnap[cSide].add(c.symbol);
          }
        } else {
          const allByName = allModelNodeByName.get(c.symbol) || [];
          const candidates = (permittedNodeByName.get(c.symbol) || []).filter((nid) =>
            isNodePermittedOnSnap(nid, cSide),
          );
          const normPath = normalizeRelativePath(c.path || '');
          if (normPath) {
            // Verify path against ALL model nodes too so excluding A never narrows ambiguity onto B.
            const allInPath = allByName.filter((n) => normalizeRelativePath(n.path || '') === normPath);
            const narrowed = candidates.filter((nid) => permittedNodesById.get(nid)?.path === normPath);
            if (allInPath.length === 1 && narrowed.length === 1) {
              addFlowSignal(flowSignalsByEntryId, narrowed[0], sig);
              if (failed) directEntryProofBySnap[cSide].add(narrowed[0]);
            }
          } else if (allByName.length <= 1 && !hasRedactedOrExcludedNodes && candidates.length === 1) {
            // Never let revocation or redaction collapse a pathless bare-name check onto a sole survivor.
            addFlowSignal(flowSignalsByEntryId, candidates[0], sig);
            if (failed) directEntryProofBySnap[cSide].add(candidates[0]);
          }
        }
      }
      continue;
    }

    // Otherwise unit-scoped (e.g., check bound to a specific changed function or exact nodeId).
    const unit = findAstUnitForLocation(cPath, c.line, c.nodeId || c.symbol, cSide);
    if (unit) {
      unit.unitSignals.push({
        id: `unit-check:${i}`,
        epistemic: failed ? 'evidenced' : 'missing_data',
        label: c.name || t(lang, failed ? 'fg.signal.unitFailed' : 'fg.signal.unitPending'),
        riskCount: failed ? 1 : 0,
        blockerCount: 0,
      });
    }
  }

  // 4c. Manual testsFailed flag (PR-level).
  if (safeReview.testsFailed) {
    prLevelSignals.push({
      id: 'pr-review:tests-failed',
      label: t(lang, 'fg.prLevel.reviewerTestsFailed'),
      epistemic: 'evidenced',
      signalScope: 'pr_level',
      stale: Boolean(headInfo.changed),
      target: { type: 'scope', signalScope: 'pr_level' },
    });
  }

  // 4d. Behavior cases from assess() (flow-scoped strictly to matching entry node or flowId).
  const cases = Array.isArray(computedAdvice?.cases) ? computedAdvice.cases : [];
  for (const c of cases) {
    if (!c) continue;
    const sc = c.scenario;
    if (!sc) continue;
    if (!c.demo && wrongEvidenceScope) continue;
    const scPath = normalizeRelativePath(sc.path || '');
    const scLine = Number.isSafeInteger(sc.line) && sc.line > 0 ? sc.line : 0;
    const scSide = sc.side === 'old' || sc.snapshot === 'old' ? 'old' : 'current';
    if (
      scPath &&
      !isSourcePermitted({ kind: 'behavior', path: scPath, line: scLine, side: scSide }, scopeCtx)
    ) {
      continue;
    }
    const rowIds = Array.isArray(c.row?.ids) ? c.row.ids : [];
    const sigKey = `case:${c.key || sc.id || sc.testId || ''}:${c.row?.requirementId || ''}`;
    const caseSig = {
      sigKey,
      side: scSide,
      epistemic: 'evidenced',
      label: t(lang, c.state === 'fail' ? 'fg.signal.caseFailed' : 'fg.signal.casePassed', {
        req: c.row?.requirementId || sc.id || 'case',
      }),
      blockerCount: c.state === 'fail' ? 1 : 0,
      riskCount: 0,
    };

    // Strict single-destination precedence: flowId > entryNodeId > exact nodeId > unambiguous bare name.
    // Ambiguous bare names matching >1 permitted nodes in different files are NOT assigned (fail-closed).
    if (sc.flowId) {
      if (c.state === 'fail' || c.state === 'pass') {
        addFlowSignal(flowSignalsByFlowId, sc.flowId, caseSig);
      }
      if ((c.state === 'fail' || c.state === 'pass') && sc.entryNodeId && isNodePermittedOnSnap(sc.entryNodeId, scSide)) {
        directEntryProofBySnap[scSide].add(sc.entryNodeId);
      }
      continue;
    }

    // Helper: verify whether a node in a specific snapshot matches (targetPath, targetLine).
    // Strictly isolated to `snap` — never cross-checks oldExt when traversing current edges or vice versa.
    const nodeMatchesTargetInSnap = (meta, snap, targetPath, targetLine) => {
      if (!meta || meta.path !== targetPath) return false;
      const sideOk = snap === 'current' ? meta.curOk : meta.oldOk;
      if (!sideOk) return false;
      if (!targetLine || targetLine < 1) return true;
      if (meta.node?.kind === 'module') {
        const spans = snap === 'current' ? meta.curSpans : meta.oldSpans;
        if (Array.isArray(spans) && spans.length > 0) {
          return spans.some((sp) => targetLine >= sp.line && targetLine <= sp.endLine);
        }
      }
      const ext = snap === 'current' ? meta.curExt : meta.oldExt;
      if (ext) return targetLine >= ext.line && targetLine <= ext.endLine;
      const sideObj = meta.node?.[snap];
      if (Number.isSafeInteger(sideObj?.line) && sideObj.line > 0) return sideObj.line === targetLine;
      return false;
    };
    const canReachLocationInSnap = (startId, snap, targetPath, targetLine) => {
      const startMeta = permittedNodesById.get(startId);
      if (!startMeta || !(snap === 'current' ? startMeta.curOk : startMeta.oldOk)) return false;
      const visited = new Set([startId]);
      const queue = [startId];
      for (let q = 0; q < queue.length; q++) {
        const id = queue[q];
        if (nodeMatchesTargetInSnap(permittedNodesById.get(id), snap, targetPath, targetLine)) return true;
        for (const nextId of adj[snap].get(id) || []) {
          if (!visited.has(nextId)) {
            visited.add(nextId);
            queue.push(nextId);
          }
        }
      }
      return false;
    };

    let resolvedEntryId = null;
    if (sc.entryNodeId) {
      if (permittedNodesById.has(sc.entryNodeId)) resolvedEntryId = sc.entryNodeId;
    } else if (sc.testId && permittedNodesById.has(sc.testId)) {
      resolvedEntryId = sc.testId;
    } else if (sc.id && permittedNodesById.has(sc.id)) {
      resolvedEntryId = sc.id;
    } else {
      for (const candidateName of [sc.testId, sc.id]) {
        if (!candidateName) continue;
        const candidates = permittedNodeByName.get(candidateName) || [];
        if (candidates.length === 0) continue;
        const allByName = allModelNodeByName.get(candidateName) || [];
        const rawRowIds = Array.isArray(c.row?.ids) ? c.row.ids.filter(Boolean) : [];
        const rowHasExcludedOrRedacted = rawRowIds.some((id) => isRedactedToken(id) || !permittedNodesById.has(id));
        const canUseRowDisambig =
          rawRowIds.length > 0 &&
          !rowHasExcludedOrRedacted &&
          (Boolean(c.row?.manual) || !hasRedactedOrExcludedNodes);
        if (scPath) {
          // Verify both path and line span inside the SAME snapshot `scSide`.
          const byEntryDirect = candidates.filter((nid) =>
            nodeMatchesTargetInSnap(permittedNodesById.get(nid), scSide, scPath, scLine),
          );
          const allDirectInPath = allByName.filter((n) => normalizeRelativePath(n.path || '') === scPath);
          if (byEntryDirect.length === 1 && allDirectInPath.length === 1) {
            resolvedEntryId = byEntryDirect[0];
            break;
          }
          if (byEntryDirect.length > 1) {
            const byRow = canUseRowDisambig ? byEntryDirect.filter((nid) => rowIds.includes(nid)) : [];
            resolvedEntryId = byRow.length === 1 ? byRow[0] : null;
            break;
          }
          // Otherwise only allow if the entry reaches (scPath, scLine) over permitted edges in the SAME snapshot
          // and NO exclusion/redaction could have collapsed multiple callers onto one survivor.
          const byReach = candidates.filter((nid) => canReachLocationInSnap(nid, scSide, scPath, scLine));
          if (!hasRedactedOrExcludedNodes && byReach.length === 1) {
            resolvedEntryId = byReach[0];
            break;
          }
          if (canUseRowDisambig) {
            const byRowReach = byReach.filter((nid) => rowIds.includes(nid));
            resolvedEntryId = byRowReach.length === 1 ? byRowReach[0] : null;
            break;
          }
          resolvedEntryId = null;
          break;
        }
        if (allByName.length <= 1 && !hasRedactedOrExcludedNodes && candidates.length === 1) {
          resolvedEntryId = candidates[0];
          break;
        }
        const byRow = canUseRowDisambig
          ? candidates.filter((nid) => rowIds.includes(nid))
          : [];
        if (byRow.length === 1) {
          resolvedEntryId = byRow[0];
          break;
        }
        // Ambiguous (>1 match or prior redaction/exclusion with no unique disambiguator): do NOT guess across flows.
        resolvedEntryId = null;
        break;
      }
    }

    if (!resolvedEntryId || !isNodePermittedOnSnap(resolvedEntryId, scSide)) continue;
    if (c.state === 'fail') {
      directEntryProofBySnap[scSide].add(resolvedEntryId);
      addFlowSignal(flowSignalsByEntryId, resolvedEntryId, caseSig);
    } else if (c.state === 'pass') {
      // Direct passing proof marks entry node as evidenced membership (still 0 blocker).
      directEntryProofBySnap[scSide].add(resolvedEntryId);
    }
  }

  // 4e. Reviewer-marked FAIL checklist rows bound to permitted entry nodes.
  for (const r of safeRows) {
    if (safeReview.results?.[r.key]?.status !== 'fail') continue;
    const isImpactRow =
      r.kind === 'impact' || Boolean(r.impact) || String(r.key || '').startsWith('impact:');
    if (isImpactRow) {
      const impObj = r.impact;
      const impSnap =
        Array.isArray(impObj?.current) && impObj.current.length > 0
          ? 'current'
          : Array.isArray(impObj?.old) && impObj.old.length > 0
            ? 'old'
            : null;
      const impactEntryId =
        impObj?.id ||
        (impSnap === 'current' ? impObj?.current?.[0] : impSnap === 'old' ? impObj?.old?.[0] : null) ||
        (typeof r.key === 'string' && r.key.startsWith('impact:') ? r.key.slice('impact:'.length) : null);
      if (!impactEntryId || !permittedNodesById.has(impactEntryId)) continue;
      const rowSnap = impSnap || (permittedNodesById.get(impactEntryId)?.curOk ? 'current' : 'old');
      if (!isNodePermittedOnSnap(impactEntryId, rowSnap)) continue;
      directEntryProofBySnap[rowSnap].add(impactEntryId);
      const rowSig = {
        sigKey: `row-fail:${sha256Hex16(String(r.key))}:${impactEntryId}`,
        side: rowSnap,
        epistemic: 'evidenced',
        label: t(lang, 'fg.signal.reviewerRowFail'),
        blockerCount: 1,
        riskCount: 0,
      };
      if (impObj?.flowId) {
        addFlowSignal(flowSignalsByFlowId, impObj.flowId, rowSig);
      } else {
        addFlowSignal(flowSignalsByEntryId, impactEntryId, rowSig);
      }
      continue;
    }
    const ids = Array.isArray(r.ids) ? r.ids.filter(Boolean) : [];
    const permittedIds = ids.filter((nid) => permittedNodesById.has(nid));
    if (permittedIds.length === 0) continue;
    for (const nid of permittedIds) {
      if (astUnitsById.has(nid)) {
        astUnitsById.get(nid).unitSignals.push({
          id: `unit-row-fail:${sha256Hex16(String(r.key))}`,
          epistemic: 'evidenced',
          label: t(lang, 'fg.signal.reviewerRowFail'),
          riskCount: 1,
          blockerCount: 0,
        });
      } else {
        const meta = permittedNodesById.get(nid);
        const rowSnap = meta?.curOk ? 'current' : 'old';
        directEntryProofBySnap[rowSnap].add(nid);
        addFlowSignal(flowSignalsByEntryId, nid, {
          sigKey: `row-fail:${sha256Hex16(String(r.key))}:${nid}`,
          side: rowSnap,
          epistemic: 'evidenced',
          label: t(lang, 'fg.signal.reviewerRowFail'),
          blockerCount: 1,
          riskCount: 0,
        });
      }
    }
  }

  // 4f. AST / syntax / contract / AI advice items -> unit-scoped signals only.
  const unitRules = new Set(['syntax', 'contract', 'guard', 'await', 'removed', 'frequency', 'branch', 'return', 'returns', 'ai']);
  for (const item of computedAdvice?.items || []) {
    if (!item || !unitRules.has(item.rule)) continue;
    const loc = parseLocationParts(item.location);
    const targetNodeId = item.node || loc.nodeId || '';
    const targetPath = loc.path || (targetNodeId.includes('::') ? normalizeRelativePath(targetNodeId.split('::')[0]) : '');
    const targetSide = loc.side || 'current';
    if (
      targetPath &&
      !isSourcePermitted(
        { kind: item.rule === 'ai' ? 'ai' : 'ast', path: targetPath, nodeId: targetNodeId, line: loc.line || null, side: targetSide },
        scopeCtx,
      )
    ) {
      continue;
    }
    const unit = findAstUnitForLocation(targetPath, loc.line, targetNodeId, targetSide);
    if (!unit) continue;
    const reviewerConfirmedFail = safeReview.findings?.[item.id]?.status === 'fail';
    // Keep AI findings and unconfirmed static checks as inference; only syntax errors or reviewer-confirmed fails are evidenced.
    const unitEp =
      item.rule === 'ai'
        ? 'inference'
        : item.rule === 'syntax' || reviewerConfirmedFail
          ? 'evidenced'
          : 'inference';
    unit.unitSignals.push({
      id: `unit-adv:${sha256Hex16(String(item.id || `${item.rule}:${unit.id}`))}`,
      epistemic: unitEp,
      label: activeRevocation
        ? t(lang, 'fg.signal.unitFiltered', { rule: item.rule })
        : item.title || t(lang, 'fg.signal.unitFiltered', { rule: item.rule }),
      riskCount: 1,
      blockerCount: 0,
    });
  }

  // --- 5. Construct flows from model.impacts (Source A) & unrooted changed prod entries (Source B) ---
  const rawFlowSpecs = [];
  const usedImpactRoots = new Set();
  const seenFlowSpecKeys = new Set();

  for (const imp of model?.impacts || []) {
    if (!imp || imp.test) continue;
    const snapshot = Array.isArray(imp.current) && imp.current.length ? 'current' : 'old';
    const rawIds = snapshot === 'current' ? imp.current : imp.old || [];
    if (!Array.isArray(rawIds) || rawIds.length === 0) continue;

    const permittedChainIds = rawIds.filter((nid) => permittedNodesById.has(nid));
    if (permittedChainIds.length === 0) continue;

    // Partition permittedChainIds into contiguous segments connected by REAL permitted edges in the same snapshot.
    const segments = [];
    let curSeg = [permittedChainIds[0]];
    for (let i = 1; i < permittedChainIds.length; i++) {
      const prev = permittedChainIds[i - 1];
      const curr = permittedChainIds[i];
      if (edgeSet[snapshot].has(`${prev}->${curr}`)) {
        curSeg.push(curr);
      } else {
        segments.push(curSeg);
        curSeg = [curr];
      }
    }
    segments.push(curSeg);

    const canReachChangedAst = (snap, seeds) => {
      const visited = new Set(seeds);
      const queue = [...seeds];
      for (let q = 0; q < queue.length; q++) {
        for (const nextId of adj[snap].get(queue[q]) || []) {
          if (visited.has(nextId)) continue;
          if (astUnitsById.has(nextId)) return true;
          visited.add(nextId);
          queue.push(nextId);
        }
      }
      return false;
    };

    const removedAny = permittedChainIds.length < rawIds.length;
    const entryRemoved = rawIds[0] !== permittedChainIds[0];
    const effectiveFlowId = entryRemoved ? null : imp.flowId || null;
    const chainInterrupted = segments.length > 1;
    const directEdgeControl = Boolean(removedAny && !chainInterrupted && permittedChainIds.length >= 2);
    const entryId = permittedChainIds[0];

    let effectiveChainIds = permittedChainIds;
    let effectiveSegments = segments;
    let effectiveChainInterrupted = chainInterrupted;

    // If revocation dropped an edge's only call site (leaving no removed node in rawIds):
    // drop the disconnected tail segment, and skip the impact only when the entry segment
    // has neither a changed AST unit nor any surviving permitted branch to changed AST units.
    if (chainInterrupted && !removedAny) {
      if (!segments[0].some((id) => astUnitsById.has(id)) && !canReachChangedAst(snapshot, segments[0])) {
        continue;
      }
      effectiveChainIds = segments[0];
      effectiveSegments = [segments[0]];
      effectiveChainInterrupted = false;
    }

    // If revocation dropped callers and left only 1 node, do NOT promote it into a spurious standalone flow
    // unless it is an independent root (no remaining production caller) with downstream changed callees or direct proof.
    if (removedAny && effectiveChainIds.length === 1) {
      const onlyId = effectiveChainIds[0];
      const hasRemainingProdCaller = (inDegreeProd[snapshot].get(onlyId) || 0) > 0;
      const hasChangedDownstream = canReachChangedAst(snapshot, [onlyId]);
      const hasDirectProof =
        directEntryProofBySnap[snapshot].has(onlyId) ||
        (flowSignalsByEntryId.get(onlyId) || []).some((s) => !s.side || s.side === snapshot) ||
        Boolean(
          effectiveFlowId &&
            (flowSignalsByFlowId.get(effectiveFlowId) || []).some((s) => !s.side || s.side === snapshot),
        );
      if (hasRemainingProdCaller || (!hasChangedDownstream && !hasDirectProof)) {
        continue;
      }
    }

    const specKey =
      effectiveFlowId ||
      `flow:${sha256Hex16(`${snapshot}:${effectiveChainIds.join('|')}`)}`;
    if (seenFlowSpecKeys.has(specKey)) continue;
    seenFlowSpecKeys.add(specKey);

    usedImpactRoots.add(entryId);

    // Collect reachable changed AST members strictly from contiguous permitted edges.
    const memberHopMap = new Map();
    const visitReachable = (snap, seeds, baseHop = 0) => {
      const visited = new Set(seeds);
      const queue = seeds.map((id) => ({ id, hop: baseHop }));
      for (let q = 0; q < queue.length; q++) {
        const { id, hop } = queue[q];
        if (astUnitsById.has(id)) {
          const prevHop = memberHopMap.get(id);
          if (prevHop == null || hop < prevHop) memberHopMap.set(id, hop);
        }
        for (const nextId of adj[snap].get(id) || []) {
          if (!visited.has(nextId)) {
            visited.add(nextId);
            queue.push({ id: nextId, hop: hop + 1 });
          }
        }
      }
    };

    if (effectiveChainInterrupted) {
      // Keep members per contiguous segment, marking disconnected members as interrupted.
      for (const seg of effectiveSegments) {
        visitReachable(snapshot, seg, seg === effectiveSegments[0] ? 0 : 1);
      }
    } else {
      // Preserve hop order from the impact chain first, then expand BFS from ALL chain nodes
      // so fan-out branches from the entry (A->C, A->D) are never dropped when only one representative path is stored.
      for (let i = 0; i < effectiveChainIds.length; i++) {
        const nid = effectiveChainIds[i];
        if (astUnitsById.has(nid)) memberHopMap.set(nid, i);
      }
      const visited = new Set(effectiveChainIds);
      const queue = effectiveChainIds.map((id, i) => ({ id, hop: i }));
      for (let q = 0; q < queue.length; q++) {
        const { id, hop } = queue[q];
        for (const nextId of adj[snapshot].get(id) || []) {
          if (visited.has(nextId)) continue;
          visited.add(nextId);
          if (astUnitsById.has(nextId) && !memberHopMap.has(nextId)) {
            memberHopMap.set(nextId, hop + 1);
          }
          queue.push({ id: nextId, hop: hop + 1 });
        }
      }
      // Include removed old-side AST callees strictly reachable from entryId over permitted old edges
      // (never jump into mid-chain imp.old nodes when an upstream old edge such as A->C was revoked).
      if (snapshot === 'current' && permittedNodesById.get(entryId)?.oldOk) {
        const oldVisited = new Set([entryId]);
        const oldQueue = [{ id: entryId, hop: 0 }];
        for (let q = 0; q < oldQueue.length; q++) {
          const { id, hop } = oldQueue[q];
          for (const nextId of adj.old.get(id) || []) {
            if (oldVisited.has(nextId)) continue;
            oldVisited.add(nextId);
            const unit = astUnitsById.get(nextId);
            if (unit && unit.state === 'removed' && !memberHopMap.has(nextId)) {
              memberHopMap.set(nextId, hop + 1);
            }
            oldQueue.push({ id: nextId, hop: hop + 1 });
          }
        }
      }
    }

    if (memberHopMap.size === 0) continue;

    rawFlowSpecs.push({
      explicitFlowId: effectiveFlowId,
      snapshot,
      entryId,
      permittedChainIds: effectiveChainIds,
      segments: effectiveSegments,
      chainInterrupted: effectiveChainInterrupted,
      directEdgeControl,
      removedAny,
      fromOldHead: !imp.isLatestHead,
      memberHopMap,
      isImpactDerived: true,
    });
  }

  // Source B: production AST changed entries not covered by model.impacts roots with in-degree 0
  // reaching changed AST nodes (including transitively via unchanged intermediates like A->B->C).
  for (const unit of astUnits) {
    if (unit.test || usedImpactRoots.has(unit.id)) continue;
    const snap = unit.side === 'old' ? 'old' : 'current';
    if ((inDegreeProd[snap].get(unit.id) || 0) > 0) continue;

    const memberHopMap = new Map([[unit.id, 0]]);
    const parent = new Map([[unit.id, null]]);
    const visited = new Set([unit.id]);
    const queue = [{ id: unit.id, hop: 0 }];
    let firstChangedCallee = null;
    for (let q = 0; q < queue.length; q++) {
      const { id, hop } = queue[q];
      for (const nextId of adj[snap].get(id) || []) {
        if (visited.has(nextId)) continue;
        visited.add(nextId);
        parent.set(nextId, id);
        if (astUnitsById.has(nextId)) {
          memberHopMap.set(nextId, hop + 1);
          if (!firstChangedCallee) firstChangedCallee = nextId;
        }
        queue.push({ id: nextId, hop: hop + 1 });
      }
    }
    let hasRemovedOldCallee = false;
    if (snap === 'current' && permittedNodesById.get(unit.id)?.oldOk) {
      const oldVisited = new Set([unit.id]);
      const oldQueue = [{ id: unit.id, hop: 0 }];
      for (let q = 0; q < oldQueue.length; q++) {
        const { id, hop } = oldQueue[q];
        for (const nextId of adj.old.get(id) || []) {
          if (oldVisited.has(nextId)) continue;
          oldVisited.add(nextId);
          const calUnit = astUnitsById.get(nextId);
          if (calUnit && calUnit.state === 'removed' && !memberHopMap.has(nextId)) {
            memberHopMap.set(nextId, hop + 1);
            hasRemovedOldCallee = true;
          }
          oldQueue.push({ id: nextId, hop: hop + 1 });
        }
      }
    }
    const hasDirectProof =
      directEntryProofBySnap[snap].has(unit.id) ||
      (flowSignalsByEntryId.get(unit.id) || []).some((s) => !s.side || s.side === snap);
    if (!firstChangedCallee && !hasRemovedOldCallee && !hasDirectProof) continue;

    let chainIds = [unit.id];
    if (firstChangedCallee) {
      const revPath = [];
      let cur = firstChangedCallee;
      while (cur) {
        revPath.push(cur);
        cur = parent.get(cur) || null;
      }
      chainIds = revPath.reverse();
    }
    rawFlowSpecs.push({
      explicitFlowId: null,
      snapshot: snap,
      entryId: unit.id,
      permittedChainIds: chainIds,
      segments: [chainIds],
      chainInterrupted: false,
      directEdgeControl: false,
      removedAny: false,
      fromOldHead: Boolean(unit.stale),
      memberHopMap,
      isImpactDerived: false,
    });
  }

  // Materialize permitted flows with strict 2-axis epistemic separation.
  const permittedFlows = [];
  const nodeToFlows = new Map();

  for (const spec of rawFlowSpecs) {
    const flowId =
      spec.explicitFlowId ||
      `flow:${sha256Hex16(`${spec.snapshot}:${spec.permittedChainIds.join('|')}`)}`;
    const flowStale = Boolean(headInfo.changed && spec.fromOldHead);
    const entryMeta = permittedNodesById.get(spec.entryId);
    const entryLabel = entryMeta?.node?.name || entryMeta?.path || spec.entryId;

    // Deduplicate combined signals by sigKey and keep ONLY signals matching spec.snapshot (when entry is permitted on that side).
    const entryPermittedOnSnap = isNodePermittedOnSnap(spec.entryId, spec.snapshot);
    const rawFlowSigList = entryPermittedOnSnap
      ? [
          ...(flowSignalsByEntryId.get(spec.entryId) || []),
          ...(spec.explicitFlowId ? flowSignalsByFlowId.get(spec.explicitFlowId) || [] : []),
        ].filter((sig) => !sig?.side || sig.side === spec.snapshot)
      : [];
    const flowSigList = [];
    const seenSigKeys = new Set();
    for (const sig of rawFlowSigList) {
      const k = sig?.sigKey || `${sig?.epistemic}|${sig?.label}|${sig?.blockerCount}|${sig?.riskCount}`;
      if (seenSigKeys.has(k)) continue;
      seenSigKeys.add(k);
      flowSigList.push(sig);
    }
    const hasDirectEntryProof =
      !flowStale &&
      !spec.chainInterrupted &&
      entryPermittedOnSnap &&
      (directEntryProofBySnap[spec.snapshot].has(spec.entryId) ||
        flowSigList.some((s) => s.epistemic === 'evidenced'));

    const primarySegmentSet = new Set(spec.segments[0] || []);
    const members = [];
    let unitRiskCount = 0;

    for (const [unitId, hopOrder] of spec.memberHopMap.entries()) {
      const unit = astUnitsById.get(unitId);
      if (!unit) continue;

      // Axis 1 (membershipEpistemic):
      // - Interrupted segment disconnect -> missing_data.
      // - Entry node (hop 0) with direct snapshot proof -> evidenced.
      // - Everything linked via static call graph -> ALWAYS inference (even when flow test fails!).
      const isEntryDirect =
        !spec.chainInterrupted && unitId === spec.entryId && hasDirectEntryProof;
      const inInterruptedDisconnect = spec.chainInterrupted && !primarySegmentSet.has(unitId);
      const memberEp =
        spec.chainInterrupted && inInterruptedDisconnect
          ? 'missing_data'
          : spec.chainInterrupted
            ? 'missing_data'
            : isEntryDirect
              ? 'evidenced'
              : 'inference';

      const membershipNote = spec.chainInterrupted
        ? t(lang, 'fg.member.interruptedNote')
        : isEntryDirect
          ? t(lang, 'fg.member.directProofNote')
          : t(lang, 'fg.member.staticGraphNote');

      const bestUnitSig =
        unit.unitSignals.length > 0
          ? unit.unitSignals.find((s) => s.epistemic === 'evidenced') || unit.unitSignals[0]
          : null;
      if (!flowStale) unitRiskCount += unit.unitSignals.reduce((acc, s) => acc + (s.riskCount || 0), 0);

      const memberPriority = bestUnitSig ? 1 : isEntryDirect && flowSigList.some((s) => s.blockerCount > 0) ? 0 : 2;
      members.push({
        unitId: unit.id,
        id: `${flowId}::${unit.id}`,
        symbol: unit.symbol,
        path: unit.path,
        line: unit.line,
        endLine: unit.endLine,
        side: unit.side,
        hopOrder,
        priorityRank: memberPriority,
        membershipEpistemic: memberEp,
        epistemicRank: EPISTEMIC_RANK[memberEp] ?? 3,
        membershipNote,
        unitSignal: bestUnitSig
          ? {
              epistemic: bestUnitSig.epistemic,
              label: bestUnitSig.label,
              riskCount: unit.unitSignals.reduce((acc, s) => acc + (s.riskCount || 0), 0),
              blockerCount: 0,
            }
          : null,
        stale: Boolean(flowStale || unit.stale),
        canonicalKey: unit.canonicalKey,
        target: {
          ...unit.target,
          oldSnapshot: Boolean(flowStale || unit.stale),
          oldHeadSha: flowStale || unit.stale ? headInfo.oldSha : '',
          newHeadSha: flowStale || unit.stale ? headInfo.newSha : '',
        },
        sharedCount: 1,
        sharedTag: '',
        sharedNote: '',
      });
    }

    if (members.length === 0) continue;
    members.sort(compareFlowMembers);

    const flowBlockerCount = flowStale
      ? 0
      : flowSigList.reduce((acc, s) => acc + (s.blockerCount || 0), 0);
    const flowSignalRisk = flowStale
      ? 0
      : flowSigList.reduce((acc, s) => acc + (s.riskCount || 0), 0);
    const totalRiskCount = flowStale ? 0 : flowSignalRisk + unitRiskCount;

    // Axis 2 (signalEpistemic): independent from membershipEpistemic.
    // Never promote inference-only member signals (e.g. AI or unconfirmed static checks) to evidenced.
    const flowUnitSigs = members
      .map((m) => m.unitSignal)
      .filter(Boolean);
    let signalEp = 'none';
    let signalLabel = t(lang, 'fg.signal.none');
    if (flowStale) {
      signalEp = 'missing_data';
      signalLabel = t(lang, 'fg.badge.stale');
    } else if (flowSigList.length > 0) {
      const topSig = flowSigList.find((s) => s.blockerCount > 0) || flowSigList[0];
      signalEp = topSig.epistemic;
      signalLabel = topSig.label;
    } else if (unitRiskCount > 0 && flowUnitSigs.length > 0) {
      if (flowUnitSigs.some((s) => s.epistemic === 'evidenced')) {
        signalEp = 'evidenced';
      } else if (flowUnitSigs.some((s) => s.epistemic === 'missing_data')) {
        signalEp = 'missing_data';
      } else {
        signalEp = 'inference';
      }
      signalLabel = t(lang, 'fg.signal.unitOnly');
    }

    // Header membership badge: Mixed if combining evidenced entry + static inference edges.
    const allDirect = members.every((m) => m.membershipEpistemic === 'evidenced');
    const hasDirect = members.some((m) => m.membershipEpistemic === 'evidenced');
    const hasInfer = members.some((m) => m.membershipEpistemic === 'inference');
    const membershipMixed = !spec.chainInterrupted && hasDirect && hasInfer;
    const flowMembershipEp = spec.chainInterrupted
      ? 'missing_data'
      : allDirect
        ? 'evidenced'
        : 'inference';

    const priorityRank = flowStale
      ? 2
      : flowBlockerCount > 0
        ? 0
        : totalRiskCount > 0 || spec.chainInterrupted
          ? 1
          : 3;

    const chainLabels = spec.permittedChainIds.map((nid) => {
      const pm = permittedNodesById.get(nid);
      return { id: nid, label: pm?.node?.name || pm?.path || nid };
    });

    // Neutral flow title strictly from remaining permitted endpoints (0 canary when B is revoked).
    const endpointLabels = spec.segments.map((seg) => {
      const first = permittedNodesById.get(seg[0]);
      return first?.node?.name || first?.path || seg[0];
    });
    const lastId = spec.permittedChainIds[spec.permittedChainIds.length - 1];
    const lastMeta = permittedNodesById.get(lastId);
    const lastLabel = lastMeta?.node?.name || lastMeta?.path || lastId;
    if (spec.chainInterrupted && endpointLabels.length >= 2 && endpointLabels[endpointLabels.length - 1] !== lastLabel) {
      endpointLabels[endpointLabels.length - 1] = lastLabel;
    }
    const flowName = spec.chainInterrupted
      ? t(lang, 'fg.flow.interruptedTitle', { endpoints: endpointLabels.join(', ') })
      : t(lang, 'fg.flow.title', { entry: entryLabel });

    const flowObj = {
      id: flowId,
      entryNodeId: spec.entryId,
      entryPath: entryMeta?.path || '',
      canonicalKey: `${entryMeta?.path || ''}\u0000${entryMeta?.node?.current?.line || entryMeta?.node?.old?.line || 0}\u0000${flowId}`,
      name: flowName,
      priorityRank,
      blockerCount: flowBlockerCount,
      riskCount: totalRiskCount,
      membershipEpistemic: flowMembershipEp,
      membershipMixed,
      signalEpistemic: signalEp,
      signalLabel,
      epistemicRank: EPISTEMIC_RANK[spec.chainInterrupted ? 'missing_data' : flowMembershipEp] ?? 3,
      stale: flowStale,
      oldHeadSha: flowStale ? headInfo.oldSha : '',
      newHeadSha: flowStale ? headInfo.newSha : '',
      chain: chainLabels,
      chainInterrupted: spec.chainInterrupted,
      directEdgeControl: spec.directEdgeControl,
      members,
    };
    permittedFlows.push(flowObj);

    for (const m of members) {
      if (!nodeToFlows.has(m.unitId)) nodeToFlows.set(m.unitId, []);
      nodeToFlows.get(m.unitId).push({
        id: flowObj.id,
        name: flowObj.name,
        hasBlocker: flowBlockerCount > 0,
      });
    }
  }

  // --- 6. Annotate shared changes strictly from permitted flows only (0 leak of revoked flows) ---
  const assignedUnitIds = new Set();
  const sharedMap = new Map();

  for (const fl of permittedFlows) {
    for (const mem of fl.members) {
      assignedUnitIds.add(mem.unitId);
      const peers = nodeToFlows.get(mem.unitId) || [];
      mem.sharedCount = peers.length;
      if (peers.length > 1) {
        const otherFlows = peers.filter((p) => p.id !== fl.id).map((p) => p.name);
        const otherFailed = peers.filter((p) => p.id !== fl.id && p.hasBlocker).map((p) => p.name);
        mem.sharedTag = t(lang, 'fg.shared.tag', { count: peers.length });
        mem.sharedNote =
          otherFailed.length > 0
            ? t(lang, 'fg.shared.noteWithBlocker', {
                flows: otherFlows.join(', '),
                failedFlows: otherFailed.join(', '),
              })
            : t(lang, 'fg.shared.listOnly', {
                count: peers.length,
                flows: peers.map((p) => p.name).join(', '),
              });

        if (!sharedMap.has(mem.unitId)) {
          sharedMap.set(mem.unitId, {
            id: `shared::${mem.unitId}`,
            unitId: mem.unitId,
            symbol: mem.symbol,
            path: mem.path,
            line: mem.line,
            endLine: mem.endLine,
            side: mem.side,
            title: `${mem.symbol} · ${mem.path}:${mem.line}`,
            reason: t(lang, 'fg.shared.listOnly', {
              count: peers.length,
              flows: peers.map((p) => p.name).join(', '),
            }),
            membershipEpistemic: 'inference',
            epistemicRank: EPISTEMIC_RANK.inference,
            priorityRank: otherFailed.length > 0 || fl.blockerCount > 0 ? 0 : 1,
            kindRank: 0,
            sharedCount: peers.length,
            stale: mem.stale,
            oldHeadSha: mem.stale ? headInfo.oldSha : '',
            newHeadSha: mem.stale ? headInfo.newSha : '',
            canonicalKey: mem.canonicalKey,
            target: mem.target,
          });
        }
      }
    }
  }

  // --- 7. Unassigned: permitted changed AST units not in any flow + uncovered hunks + binary/truncated files ---
  const unassigned = [];
  for (const unit of astUnits) {
    if (assignedUnitIds.has(unit.id)) continue;
    unassigned.push({
      id: `unassigned::${unit.id}`,
      kind: 'ast',
      isBinaryOrTruncated: false,
      path: unit.path,
      line: unit.line,
      endLine: unit.endLine,
      side: unit.side,
      title: `${unit.symbol} · ${unit.path}:${unit.line}`,
      reason: t(lang, 'fg.reason.unassignedAst'),
      epistemic: 'missing_data',
      epistemicRank: EPISTEMIC_RANK.missing_data,
      priorityRank: unit.unitSignals.length > 0 ? 1 : 2,
      kindRank: 0,
      stale: unit.stale,
      oldHeadSha: unit.stale ? headInfo.oldSha : '',
      newHeadSha: unit.stale ? headInfo.newSha : '',
      canonicalKey: unit.canonicalKey,
      target: unit.target,
      altTarget: null,
      curTarget: unit.side === 'current' ? unit.target : null,
      oldTarget: unit.side === 'old' ? unit.target : null,
      missingSides: [],
    });
  }
  for (const hk of uncoveredHunks) unassigned.push(hk);
  for (const fu of fileLevelUnits) unassigned.push(fu);

  permittedFlows.sort(compareFlowGroups);
  const sharedChanges = [...sharedMap.values()].sort(compareFlowFlatItems);
  unassigned.sort(compareFlowFlatItems);

  const validFlows = permittedFlows.filter((f) => !f.stale);
  const staleFlows = permittedFlows.filter((f) => f.stale);
  const riskFlows = validFlows.filter(
    (f) => f.blockerCount > 0 || f.riskCount > 0 || f.chainInterrupted,
  );

  const counts = {
    astUnits: astUnits.length,
    uncoveredHunks: uncoveredHunks.length,
    fileLevelUnits: fileLevelUnits.length,
    unique: astUnits.length + uncoveredHunks.length + fileLevelUnits.length,
    assignedUnique: assignedUnitIds.size,
    shared: sharedChanges.length,
    unassigned: unassigned.length,
    flows: validFlows.length,
    stale: staleFlows.length,
  };

  const zeroFlowsIncomplete = Boolean(
    !headInfo.changed &&
      permittedFlows.length === 0 &&
      (computedAdvice.status !== 'ready' ||
        isGitHubScopeIncomplete(model) ||
        isLocalGitScopeIncomplete(model) ||
        prLevelSignals.some((s) => s.epistemic === 'missing_data')),
  );

  // Neutral guard for any hidden blocker info under revocation.
  const neutralHiddenCount = activeRevocation
    ? Number.isSafeInteger(overview?.neutralRevokedBlockers)
      ? overview.neutralRevokedBlockers
      : 0
    : 0;

  return {
    lang,
    headChanged: headInfo.changed,
    oldHeadSha: headInfo.oldSha,
    newHeadSha: headInfo.newSha,
    fullRevoked: false,
    neutralCard: null,
    flows: permittedFlows,
    validFlows,
    riskFlows,
    sharedChanges,
    unassigned,
    prLevelSignals,
    zeroFlowsIncomplete,
    neutralHiddenCount,
    counts,
  };
}
