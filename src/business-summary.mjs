// Pure browser-safe & Node-safe PR business summary engine for DF-702.
// Zero external dependencies, zero node:* imports, zero mutations, zero assess() verdict changes.
// Fail-closed source filtering: every title, before/after text, flow chain, conflict, sourceLabel,
// counts, canonicalKey, and target is computed strictly from permitted sources[].
import { assess, findings } from './advice.mjs';
import {
  evaluatePrivateAuthLease,
  isPrivateGitHubModel,
} from './github-private-state.mjs';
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
import { isLocationInRevokedScope, isPathInRevokedScope } from './session.mjs';
import { ignored, normalizeRelativePath, sha256Hex16 } from './shared.mjs';

const EPISTEMIC_RANK = Object.freeze({
  stated_req: 0,
  evidenced: 1,
  missing_data: 2,
  inference: 3,
});

function compareStr(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function compareSummaryItems(a, b) {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
  if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
  return compareStr(a.canonicalKey, b.canonicalKey);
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

function formatSourceShortRef(source, lang) {
  if (!source) return '';
  if (source.kind === 'issue') return source.displayRef || source.ref || source.issueKey || 'Issue';
  if (source.kind === 'pr') return source.displayRef || source.ref || 'PR';
  if (source.kind === 'ci_check' || source.kind === 'ci_status' || source.kind === 'ci_job_green') {
    const name = source.checkName || t(lang, 'bsum.source.ci');
    const sha = source.sha ? ` @ ${source.sha}` : '';
    const loc = source.path ? ` · ${source.path}${source.line ? ':' + source.line : ''}` : '';
    return `${name}${sha}${loc}`;
  }
  if (source.kind === 'review_node' && source.displayRef) return source.displayRef;
  if (source.path) {
    return `${source.path}${source.line ? ':' + source.line : ''}`;
  }
  if (source.displayRef) return source.displayRef;
  if (source.label) return source.label;
  return t(lang, `bsum.source.${source.kind}`) || source.kind || '';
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
    const line =
      Number.isSafeInteger(source.line) && source.line > 0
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

// Per-side epistemic rule (PLAN v2 Review Point 1 & AC6 fail-closed one-sided revocation):
// - Only directBehaviorProof === true on the exact matching snapshot earns 'evidenced'.
// - Green CI job ('ci_job_green') confirms job status ONLY and NEVER promotes a side to 'evidenced'.
// - If all sources on a side are revoked, return neutral text/sourceLabel + 'missing_data' (0 canary).
// - If partially revoked, rebuild text strictly from remaining permitted sources (never reuse raw text).
export function evaluateSideEvidence(side, expectedSnapshot, scopeCtx, lang = DEFAULT_LOCALE) {
  const sideKey = expectedSnapshot === 'base' ? 'before' : 'after';
  if (side?.neutralRevoked) {
    return {
      text: typeof side.text === 'string' && side.text ? side.text : t(lang, `bsum.revokedSide.${sideKey}`),
      epistemic: 'missing_data',
      sources: [],
      sourceLabel: t(lang, 'bsum.revokedSide.source'),
      wasRevoked: true,
      fullyRevoked: true,
      partiallyRevoked: false,
    };
  }
  const rawSources = Array.isArray(side?.sources) ? side.sources : [];
  const hadRawSources = rawSources.length > 0;
  const permitted = filterPermittedSources(rawSources, scopeCtx);
  const fullyRevoked = hadRawSources && permitted.length === 0;
  const partiallyRevoked = hadRawSources && permitted.length > 0 && permitted.length < rawSources.length;
  const wasRevoked = fullyRevoked || partiallyRevoked;

  if (fullyRevoked) {
    return {
      text: t(lang, `bsum.revokedSide.${sideKey}`),
      epistemic: 'missing_data',
      sources: [],
      sourceLabel: t(lang, 'bsum.revokedSide.source'),
      wasRevoked: true,
      fullyRevoked: true,
      partiallyRevoked: false,
    };
  }

  let hasDirectProof = false;
  let hasStaticDiff = false;
  const labels = [];
  const rebuiltParts = [];

  for (const s of permitted) {
    const lbl = formatSourceShortRef(s, lang);
    if (lbl) labels.push(lbl);
    if (typeof s.summaryText === 'string' && s.summaryText.trim() && !rebuiltParts.includes(s.summaryText.trim())) {
      rebuiltParts.push(s.summaryText.trim());
    }
    if (s.directBehaviorProof === true && s.snapshot === expectedSnapshot) {
      hasDirectProof = true;
    } else if (s.kind === 'ast_diff' || s.kind === 'diff' || s.kind === 'code') {
      if (s.kind !== 'ci_job_green') hasStaticDiff = true;
    }
  }

  let epistemic = 'missing_data';
  if (hasDirectProof) epistemic = 'evidenced';
  else if (hasStaticDiff) epistemic = 'inference';

  let text = typeof side?.text === 'string' ? side.text : '';
  if (partiallyRevoked) {
    text =
      rebuiltParts.length > 0
        ? rebuiltParts.join(' · ')
        : t(lang, 'bsum.rebuiltSide', { sources: labels.join(', ') });
  }

  return {
    text,
    epistemic,
    sources: permitted,
    sourceLabel: labels.join(' · '),
    wasRevoked,
    fullyRevoked: false,
    partiallyRevoked,
  };
}

function buildRebuiltBehaviorTitle(allPermitted, target, lang) {
  const segments = [];
  for (const s of allPermitted) {
    const seg = typeof s?.titleSegment === 'string' ? s.titleSegment.trim() : '';
    if (seg && !segments.includes(seg)) segments.push(seg);
  }
  if (segments.length > 0) return segments.join(' · ');
  if (target && target.path) {
    return t(lang, 'bsum.rebuiltBehaviorTitle', {
      ref: `${target.path}${target.line ? ':' + target.line : ''}`,
    });
  }
  return t(lang, 'bsum.rebuiltBehaviorTitleGeneric');
}

function materializeBehaviorItem(raw, scopeCtx, ctx) {
  const { lang, headChanged, oldSha, newSha, fileIndexByPath, nodesById } = ctx;
  const stale = Boolean(headChanged && raw.fromOldHead);
  const before = evaluateSideEvidence(raw.before, 'base', scopeCtx, lang);
  const after = evaluateSideEvidence(raw.after, 'head', scopeCtx, lang);

  let statedReq = null;
  let reqWasFiltered = false;
  const sideWasRevoked = before.wasRevoked || after.wasRevoked;
  if (raw.statedReq) {
    const rawReqSources = Array.isArray(raw.statedReq.sources) ? raw.statedReq.sources : [];
    const reqPermitted = filterPermittedSources(rawReqSources, scopeCtx);
    reqWasFiltered = rawReqSources.length > 0 && reqPermitted.length < rawReqSources.length;
    // Fail-closed: if either behavior side was revoked, do NOT keep unverified synthetic req text
    // that could mention revoked file/symbol names; keep only independently verified sources with neutral text.
    const verifiedReqPermitted = sideWasRevoked
      ? reqPermitted.filter((s) => s.kind === 'issue' || s.kind === 'pr')
      : reqPermitted;
    if (verifiedReqPermitted.length > 0) {
      const reqLabels = verifiedReqPermitted.map((s) => formatSourceShortRef(s, lang)).filter(Boolean);
      const reqParts = verifiedReqPermitted
        .map((s) => (typeof s.summaryText === 'string' ? s.summaryText.trim() : ''))
        .filter(Boolean);
      const reqText = reqWasFiltered || sideWasRevoked
        ? reqParts.length > 0
          ? [...new Set(reqParts)].join(' · ')
          : t(lang, 'bsum.rebuiltSide', { sources: reqLabels.join(', ') })
        : String(raw.statedReq.text || '');
      statedReq = {
        epistemic: 'stated_req',
        text: reqText,
        sources: verifiedReqPermitted,
        sourceLabel: reqLabels.join(' · '),
      };
    }
  }

  const hadAnyRawSources =
    (Array.isArray(raw.before?.sources) && raw.before.sources.length > 0) ||
    (Array.isArray(raw.after?.sources) && raw.after.sources.length > 0) ||
    (Array.isArray(raw.statedReq?.sources) && raw.statedReq.sources.length > 0);

  const allPermitted = [
    ...before.sources,
    ...after.sources,
    ...(statedReq ? statedReq.sources : []),
  ];

  // Fail-closed: if all raw sources were revoked, drop the entire item (0 canary).
  if (hadAnyRawSources && allPermitted.length === 0) {
    return { dropped: true, hiddenCountable: Boolean(raw.isHiddenCountable) };
  }

  // Overall epistemic: 'evidenced' ONLY when BOTH Before and After have direct snapshot proof.
  let overall = 'missing_data';
  if (before.epistemic === 'evidenced' && after.epistemic === 'evidenced') {
    overall = 'evidenced';
  } else if (before.epistemic === 'missing_data' || after.epistemic === 'missing_data') {
    overall = 'missing_data';
  } else {
    overall = 'inference';
  }

  let target = null;
  const targetCandidates = [
    ...after.sources,
    ...before.sources,
    ...(Array.isArray(raw.neutralTargetSources) ? raw.neutralTargetSources : []),
  ];
  for (const s of targetCandidates) {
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

  const anySourceRevoked = before.wasRevoked || after.wasRevoked || reqWasFiltered;
  const title = raw.preserveNeutralTitle
    ? String(raw.title || '')
    : anySourceRevoked
      ? buildRebuiltBehaviorTitle(allPermitted, target, lang)
      : String(raw.title || '');

  const hasPermittedCiJob = allPermitted.some((s) => s.kind === 'ci_job_green');
  const ciJobNote =
    raw.ciJobNote && (!anySourceRevoked || hasPermittedCiJob) ? String(raw.ciJobNote) : '';

  const primaryPath = normalizeRelativePath(target?.path || allPermitted[0]?.path || '');
  const primaryLine = Number.isSafeInteger(target?.line) && target.line > 0 ? target.line : 0;

  return {
    dropped: false,
    item: {
      id: raw.id,
      kind: 'behavior',
      title,
      ciJobNote,
      statedReq,
      before,
      after,
      epistemic: overall,
      priorityRank: raw.priorityRank ?? 2,
      epistemicRank: EPISTEMIC_RANK[overall] ?? 2,
      kindRank: raw.kindRank ?? 0,
      canonicalKey: `${primaryPath}\u0000${primaryLine}\u0000${raw.id}`,
      stale,
      oldHeadSha: stale ? oldSha : '',
      newHeadSha: stale ? newSha : '',
      sourcesCount: allPermitted.length,
      sourceWasFiltered: anySourceRevoked,
      scopeMismatch: Boolean(raw.scopeMismatch),
      sideRevoked: {
        before: before.fullyRevoked,
        after: after.fullyRevoked,
      },
      sourceLabel: allPermitted.map((s) => formatSourceShortRef(s, lang)).filter(Boolean).join(' · '),
      target,
    },
  };
}

function isEdgeViaPermitted(model, snapshot, fromId, toId, scopeCtx) {
  const entries = model?.contextMeta?.edgeSiteViaPaths?.[snapshot];
  if (!Array.isArray(entries)) return true;
  const match = entries.find((e) => e && e.from === fromId && e.to === toId && e.kind !== 'ref');
  if (!match || !Array.isArray(match.sites)) return true;
  for (const site of match.sites) {
    if (!Array.isArray(site?.viaPaths)) continue;
    for (const vp of site.viaPaths) {
      const norm = normalizeRelativePath(vp || '');
      if (norm && (ignored(norm) || isPathInRevokedScope(norm, scopeCtx.revokedScope))) return false;
    }
  }
  return true;
}

// Flow chain preservation rule (PLAN v2 Review Point 2 & AC6):
// - If A -> B -> C loses permission on B, NEVER fabricate direct edge A -> C unless (A, C)
//   actually exists in model.edges at the same snapshot and passes revocation checks.
// - Otherwise split into contiguous valid segments[] and mark chainInterrupted: true with neutral gap.
export function evaluateImpactFlow(imp, model, nodesById, fileIndexByPath, scopeCtx, opts = {}) {
  const { lang = DEFAULT_LOCALE, headChanged = false, oldSha = '', newSha = '', kindRank = 0 } = opts;
  const snapshot = Array.isArray(imp?.current) && imp.current.length ? 'current' : 'old';
  const rawNodeIds = snapshot === 'current' ? imp.current : imp.old || [];
  if (!Array.isArray(rawNodeIds) || rawNodeIds.length === 0) return { dropped: true, hiddenCountable: false };

  const stale = Boolean(headChanged && snapshot === 'old');
  const permittedNodes = [];
  const permittedSet = new Set();

  for (const nid of rawNodeIds) {
    const node = nodesById.get(nid);
    if (!node) continue; // Fail-closed: unresolved node IDs are not emitted.
    const np = normalizeRelativePath(node.path || '');
    const sideObj = snapshot === 'current' ? node.current || node.old : node.old || node.current;
    const line = Number.isSafeInteger(sideObj?.line) && sideObj.line > 0 ? sideObj.line : 0;
    const ok = isSourcePermitted(
      {
        kind: 'code',
        nodeId: node.id,
        path: np,
        line,
        side: snapshot,
      },
      scopeCtx,
    );
    if (!ok) continue;
    permittedNodes.push({
      id: node.id,
      name: node.name || np || node.id,
      path: np,
      line,
      side: snapshot,
    });
    permittedSet.add(node.id);
  }

  if (permittedNodes.length === 0) {
    return { dropped: true, hiddenCountable: true };
  }

  // Collect real permitted edges at the matching snapshot from model.edges.
  const realEdgeKeys = new Map();
  for (const edge of model?.edges || []) {
    if (!edge || edge.kind === 'ref') continue;
    if (!permittedSet.has(edge.from) || !permittedSet.has(edge.to)) continue;
    const hasSnapshotSites =
      snapshot === 'current'
        ? Array.isArray(edge.current) && edge.current.length > 0
        : Array.isArray(edge.old) && edge.old.length > 0;
    const stateAllows =
      snapshot === 'current'
        ? edge.state !== 'removed'
        : edge.state !== 'added';
    if (!stateAllows && !hasSnapshotSites) continue;
    if (snapshot === 'current' && edge.state === 'removed') continue;
    if (snapshot === 'old' && edge.state === 'added') continue;
    if (!isEdgeViaPermitted(model, snapshot, edge.from, edge.to, scopeCtx)) continue;
    realEdgeKeys.set(`${edge.from}->${edge.to}`, {
      from: edge.from,
      to: edge.to,
      label: `${edge.from}->${edge.to}`,
    });
  }

  // Build contiguous valid segments using ONLY permitted real edges.
  const segments = [];
  const edgesOut = [];
  let currentSeg = [permittedNodes[0]];
  for (let i = 1; i < permittedNodes.length; i++) {
    const prev = permittedNodes[i - 1];
    const curr = permittedNodes[i];
    const edgeKey = `${prev.id}->${curr.id}`;
    if (realEdgeKeys.has(edgeKey)) {
      currentSeg.push(curr);
      edgesOut.push(realEdgeKeys.get(edgeKey));
    } else {
      segments.push(currentSeg);
      currentSeg = [curr];
    }
  }
  segments.push(currentSeg);

  const wasFiltered = permittedNodes.length < rawNodeIds.length;
  const chainInterrupted = segments.length > 1;
  const epistemic = chainInterrupted ? 'missing_data' : 'inference';
  const entry = permittedNodes[0];
  const target = makeTargetFromSource(
    {
      nodeId: entry.id,
      path: entry.path,
      line: entry.line,
      side: entry.side,
    },
    fileIndexByPath,
    nodesById,
    { stale, oldHeadSha: oldSha, newHeadSha: newSha },
  );

  const sourceLabels = permittedNodes.map((n) => `${n.path}${n.line ? ':' + n.line : ''}`);
  for (const e of edgesOut) sourceLabels.push(e.label);

  const flowTitle = chainInterrupted
    ? t(lang, 'bsum.flow.interruptedTitle', { entry: entry.name })
    : t(lang, 'bsum.flow.title', { entry: entry.name });
  const flowReason = chainInterrupted
    ? t(lang, 'bsum.flow.interruptedReason')
    : t(lang, 'bsum.flow.reason');

  return {
    dropped: false,
    item: {
      id: `flow:${sha256Hex16(`${snapshot}:${imp.id || rawNodeIds.join('|')}`)}`,
      kind: 'flow',
      title: flowTitle,
      reason: flowReason,
      epistemic,
      priorityRank: chainInterrupted ? 1 : 2,
      epistemicRank: EPISTEMIC_RANK[epistemic],
      kindRank,
      canonicalKey: `${entry.path}\u0000${entry.line}\u0000flow:${entry.id}`,
      stale,
      oldHeadSha: stale ? oldSha : '',
      newHeadSha: stale ? newSha : '',
      nodes: permittedNodes.map((n) => ({ id: n.id, label: n.name, path: n.path, line: n.line })),
      segments: segments.map((seg) =>
        seg.map((n) => ({ id: n.id, label: n.name, path: n.path, line: n.line })),
      ),
      edgesOut,
      chainInterrupted,
      sourceWasFiltered: wasFiltered,
      sourcesCount: permittedNodes.length + edgesOut.length,
      sourceLabel: sourceLabels.join(' · '),
      target,
    },
  };
}

function getFileExtensionLabel(filePath) {
  const name = String(filePath || '').split('/').pop() || '';
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx).toLowerCase() : 'file';
}

function formatObservedValue(obs) {
  if (!obs || typeof obs !== 'object') return '';
  if (obs.observedUSD != null) return `${obs.observedUSD} USD`;
  if (obs.observed != null) return String(obs.observed);
  if (obs.status) return String(obs.status);
  return '';
}

// Matches src/decisions.mjs scope/version verification so observations from a different
// repo, baseSha, headSha, or dir snapshot are NEVER marked as evidenced on this PR.
export function isEvidenceScopeMismatch(model, review) {
  const evidence = review?.evidence === undefined ? model?.evidence : review?.evidence;
  if (!evidence) return false;
  const m = model?.metadata || {};
  return Boolean(
    evidence.repository !== m.repo ||
      evidence.baseSha !== m.baseSha ||
      evidence.headSha !== m.headSha ||
      (evidence.dir || '') !== (m.dir || ''),
  );
}

function buildCaseBehaviorRaw(c, rowIdx, model, review, ghCi, lang, { scopeCtx, activeRevocation, nodesById } = {}) {
  const sc = c.scenario;
  const reqId = c.row?.requirementId || 'REQ';
  const wrongScope = !c.demo && isEvidenceScopeMismatch(model, review);
  const scenarioScopeValid = Boolean(sc && !wrongScope);
  const manualProofValid = Boolean(!sc && !wrongScope && c.proof && c.state !== 'unknown');

  // Resolve row node bindings for permission verification (fail-closed on revoked/unresolved nodes).
  const rawNodeIds = Array.isArray(c.row?.ids) ? c.row.ids.filter(Boolean) : [];
  const resolvedNodes = nodesById ? rawNodeIds.map((nid) => nodesById.get(nid)).filter(Boolean) : [];
  const hasUnresolvedNode = nodesById ? resolvedNodes.length < rawNodeIds.length : false;
  const nodeSources = resolvedNodes.map((n) => ({
    kind: 'review_node',
    nodeId: n.id,
    path: normalizeRelativePath(n.path || ''),
    line: n.current?.line || n.old?.line || 0,
    side: n.current ? 'current' : 'old',
    rowIndex: rowIdx,
  }));
  const permittedNodes = scopeCtx ? filterPermittedSources(nodeSources, scopeCtx) : nodeSources;
  const anyLinkedNodeRevoked = resolvedNodes.length > 0 && permittedNodes.length < resolvedNodes.length;
  const allLinkedNodesRevoked = resolvedNodes.length > 0 && permittedNodes.length === 0;
  const proofRef = String(c.proof?.reference || '').trim();
  const proofRefRevoked = Boolean(
    proofRef &&
      scopeCtx &&
      (isLocationInRevokedScope(proofRef, scopeCtx.revokedScope) ||
        isPathInRevokedScope(proofRef, scopeCtx.revokedScope)),
  );

  const scPath = normalizeRelativePath(sc?.path || '');
  const scLine = Number.isSafeInteger(sc?.line) && sc.line > 0 ? sc.line : 0;

  const basePath = normalizeRelativePath(sc?.basePath || scPath);
  const headPath = normalizeRelativePath(sc?.headPath || scPath);
  const baseLine = Number.isSafeInteger(sc?.baseLine) && sc.baseLine > 0 ? sc.baseLine : scLine;
  const headLine = Number.isSafeInteger(sc?.headLine) && sc.headLine > 0 ? sc.headLine : scLine;

  const baseObsText = scenarioScopeValid ? formatObservedValue(sc?.base) || c.before || '' : '';
  const headObsText = scenarioScopeValid ? formatObservedValue(sc?.head) || c.actual || '' : '';

  let beforeSources = [];
  let afterSources = [];
  let beforeText = '';
  let afterText = '';
  let beforeNeutralRevoked = false;
  let afterNeutralRevoked = false;
  let hasGreenCiOnlyOnBefore = false;
  let titleOverride = null;
  let preserveNeutralTitle = false;
  let suppressStatedReq = false;
  let neutralTargetSources = [];
  let priorityOverride = null;

  if (wrongScope) {
    // Fail-closed: observations from a mismatched snapshot must NEVER be credited as proof.
    beforeSources = [];
    afterSources = [];
    beforeText = t(lang, 'bsum.side.wrongScope');
    afterText = t(lang, 'bsum.side.wrongScope');
  } else if (scenarioScopeValid) {
    beforeSources = Array.isArray(sc?.baseSources)
      ? sc.baseSources
      : sc?.base
        ? [
            {
              kind: 'test_case',
              snapshot: 'base',
              directBehaviorProof: true,
              path: basePath,
              line: baseLine,
              side: 'old',
              rowIndex: rowIdx,
              displayRef: sc.base.runId || (basePath ? `${basePath}${baseLine ? ':' + baseLine : ''}` : 'base'),
              titleSegment: basePath ? t(lang, 'bsum.behavior.fromBase', { req: reqId, ref: `${basePath}${baseLine ? ':' + baseLine : ''}` }) : '',
            },
          ]
        : ghCi && ghCi.rollup === 'passed'
          ? [
              {
                kind: 'ci_job_green',
                snapshot: 'head',
                directBehaviorProof: false,
                checkName: 'HEAD CI',
                sha: String(ghCi.headSha || '').slice(0, 8),
              },
            ]
          : [];

    afterSources = Array.isArray(sc?.headSources)
      ? sc.headSources
      : sc?.head
        ? [
            {
              kind: 'test_case',
              snapshot: 'head',
              directBehaviorProof: true,
              path: headPath,
              line: headLine,
              side: 'current',
              rowIndex: rowIdx,
              displayRef: sc.head.runId || (headPath ? `${headPath}${headLine ? ':' + headLine : ''}` : 'head'),
              titleSegment: headPath ? t(lang, 'bsum.behavior.fromHead', { req: reqId, ref: `${headPath}${headLine ? ':' + headLine : ''}` }) : '',
            },
          ]
        : [];

    hasGreenCiOnlyOnBefore =
      !sc?.base && !Array.isArray(sc?.baseSources) && Boolean(ghCi && ghCi.rollup === 'passed');

    beforeText = sc?.base
      ? t(lang, 'bsum.side.observed', { value: baseObsText })
      : hasGreenCiOnlyOnBefore
        ? t(lang, 'bsum.side.noBaseDespiteCi')
        : t(lang, 'bsum.side.noBaseMeasurement');

    afterText = sc?.head
      ? t(lang, 'bsum.side.observed', { value: headObsText })
      : c.actual
        ? t(lang, 'bsum.side.observed', { value: c.actual })
        : t(lang, 'bsum.side.noHeadMeasurement');
  } else if (manualProofValid) {
    // Case A: all linked nodes revoked (and no unresolved nodes) -> drop fail-closed, count neutrally.
    if (allLinkedNodesRevoked && !hasUnresolvedNode) {
      return { dropFailClosed: true, hiddenCountable: true };
    }
    const hasVerifiedPermittedSources =
      rawNodeIds.length > 0 &&
      !hasUnresolvedNode &&
      !anyLinkedNodeRevoked &&
      permittedNodes.length === resolvedNodes.length &&
      !proofRefRevoked;
    const allowUnlinkedNoRevocation = !activeRevocation && rawNodeIds.length === 0 && !proofRefRevoked;

    if (hasVerifiedPermittedSources && activeRevocation) {
      // Under active revocation, unprovenanced free-text fields (row.text, proof.reference,
      // proof.before, proof.actual) could carry text copied from another revoked source even
      // when all linked nodes are permitted and reference looks neutral. Redact free text while
      // preserving evidenced status, manual review outcome, and verified permitted node targets.
      const primaryPermittedRef = `${permittedNodes[0].path}${permittedNodes[0].line ? ':' + permittedNodes[0].line : ''}`;
      const makeSafePermittedSources = (snapshot) =>
        permittedNodes.map((ns) => ({
          ...ns,
          snapshot,
          directBehaviorProof: true,
          displayRef: `${ns.path}${ns.line ? ':' + ns.line : ''}`,
        }));
      titleOverride = t(lang, 'bsum.manual.verifiedNeutralTitle', { ref: primaryPermittedRef });
      preserveNeutralTitle = true;
      suppressStatedReq = true;
      neutralTargetSources = permittedNodes;
      if (c.proof.before) {
        beforeSources = makeSafePermittedSources('base');
        beforeText = t(lang, 'bsum.manual.verifiedNeutralBefore');
      } else {
        beforeText = t(lang, 'bsum.side.noBaseMeasurement');
      }
      if (c.proof.actual) {
        afterSources = makeSafePermittedSources('head');
        afterText = t(lang, 'bsum.manual.verifiedNeutralAfter');
      } else {
        afterText = t(lang, 'bsum.side.noHeadMeasurement');
      }
    } else if (hasVerifiedPermittedSources || allowUnlinkedNoRevocation) {
      const makeManualSources = (snapshot) => {
        if (hasVerifiedPermittedSources) {
          return permittedNodes.map((ns) => ({
            ...ns,
            snapshot,
            directBehaviorProof: true,
            displayRef: proofRef ? `${ns.path}${ns.line ? ':' + ns.line : ''} · ${proofRef}` : `${ns.path}${ns.line ? ':' + ns.line : ''}`,
          }));
        }
        return [
          {
            kind: 'review_manual',
            snapshot,
            directBehaviorProof: true,
            path: '',
            line: 0,
            displayRef: proofRef || 'manual',
          },
        ];
      };
      if (c.proof.before) {
        beforeSources = makeManualSources('base');
        beforeText = t(lang, 'bsum.side.observed', { value: String(c.proof.before) });
      } else {
        beforeText = t(lang, 'bsum.side.noBaseMeasurement');
      }
      if (c.proof.actual) {
        afterSources = makeManualSources('head');
        afterText = t(lang, 'bsum.side.observed', { value: String(c.proof.actual) });
      } else {
        afterText = t(lang, 'bsum.side.noHeadMeasurement');
      }
    } else {
      // Fail-closed: active revocation without verifiable permitted source grounds for this manual proof.
      // Never expose c.proof.before, c.proof.actual, c.proof.reference, c.row.text, or revoked node IDs.
      titleOverride = t(lang, 'bsum.manual.unverifiedTitle');
      preserveNeutralTitle = true;
      suppressStatedReq = true;
      beforeSources = [];
      afterSources = [];
      beforeText = t(lang, 'bsum.revokedSide.before');
      afterText = t(lang, 'bsum.revokedSide.after');
      beforeNeutralRevoked = true;
      afterNeutralRevoked = true;
      neutralTargetSources = permittedNodes;
      priorityOverride = c.state === 'fail' ? 0 : 1;
    }
  } else {
    if (activeRevocation && allLinkedNodesRevoked && !hasUnresolvedNode) {
      return { dropFailClosed: true, hiddenCountable: true };
    }
    if (activeRevocation && (rawNodeIds.length === 0 || hasUnresolvedNode || anyLinkedNodeRevoked)) {
      titleOverride = t(lang, 'bsum.manual.unverifiedTitle');
      preserveNeutralTitle = true;
      suppressStatedReq = true;
      beforeText = t(lang, 'bsum.revokedSide.before');
      afterText = t(lang, 'bsum.revokedSide.after');
      beforeNeutralRevoked = true;
      afterNeutralRevoked = true;
      neutralTargetSources = permittedNodes;
    } else {
      beforeText = t(lang, 'bsum.side.noBaseMeasurement');
      afterText = t(lang, 'bsum.side.noHeadMeasurement');
    }
  }

  const statedReqSources = Array.isArray(c.row?.sources)
    ? c.row.sources
    : [
        {
          kind: 'req',
          displayRef: reqId,
          path: '',
          line: 0,
        },
      ];

  return {
    id: `beh-case:${sha256Hex16(String(c.key || rowIdx))}`,
    priorityRank: priorityOverride != null ? priorityOverride : c.state === 'fail' ? 0 : c.state === 'unknown' ? 2 : 1,
    kindRank: 0,
    fromOldHead: true,
    scopeMismatch: wrongScope,
    preserveNeutralTitle,
    neutralTargetSources,
    title: titleOverride != null ? titleOverride : `${reqId} · ${c.row?.text || c.reason || reqId}`,
    ciJobNote: hasGreenCiOnlyOnBefore
      ? t(lang, 'bsum.ciJobGreenNote', { sha: String(ghCi.headSha || '').slice(0, 8) })
      : '',
    statedReq: suppressStatedReq
      ? null
      : {
          text: c.row?.text || reqId,
          sources: statedReqSources,
        },
    before: {
      text: beforeText,
      sources: beforeSources,
      neutralRevoked: beforeNeutralRevoked,
    },
    after: {
      text: afterText,
      sources: afterSources,
      neutralRevoked: afterNeutralRevoked,
    },
  };
}

export function getSummaryTabItems(summary, tab = 'behavior', expanded = false) {
  if (!summary) return [];
  if (summary.fullRevoked) return summary.neutralCard ? [summary.neutralCard] : [];
  const list =
    tab === 'flows' ? summary.flows : tab === 'questions' ? summary.questions : summary.behaviors;
  if (!Array.isArray(list)) return [];
  return expanded ? list : list.slice(0, 2);
}

export function buildBusinessSummary(model, rows = [], review = {}, advice = null, overview = null, opts = {}) {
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
    const hiddenBlockers =
      Number.isSafeInteger(overview?.neutralRevokedBlockers) && overview.neutralRevokedBlockers > 0
        ? overview.neutralRevokedBlockers
        : Number.isSafeInteger(safeReview?.privateNeutralBlockers)
          ? safeReview.privateNeutralBlockers
          : 0;
    const neutralCard = {
      id: 'bsum:full-revoked',
      kind: 'neutral',
      title: t(lang, 'bsum.fullRevoked.title'),
      verifyText:
        t(lang, 'bsum.fullRevoked.reason') +
        (hiddenBlockers > 0 ? ' ' + t(lang, 'bsum.neutralHidden', { count: hiddenBlockers }) : ''),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: 0,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 0,
      canonicalKey: '\u00000\u0000bsum:full-revoked',
      stale: false,
      sourcesCount: 0,
      sourceLabel: lease?.reason || authState?.status || t(lang, 'bsum.source.privateAuth'),
      target: null,
      isNeutralRevoked: true,
    };
    return {
      lang,
      headChanged: false,
      oldHeadSha: '',
      newHeadSha: '',
      fullRevoked: true,
      neutralCard,
      behaviors: [],
      flows: [],
      questions: [],
      counts: { stated: 0, evidenced: 0, inference: 0, missing: 1, stale: 0, conflicts: 0 },
      zeroSignalsButIncomplete: false,
      neutralHiddenCount: hiddenBlockers,
      totalBlockers: 0,
      topBlocker: null,
    };
  }

  const scopeCtx = createRevocationContext(model, safeReview, opts.revokedScope || null);
  const activeRevocation = hasActiveRevocation(scopeCtx, model);
  const headInfo = detectHeadChange(model, safeReview);
  const nodesById = new Map((model?.nodes || []).map((n) => [n.id, n]));
  const fileIndexByPath = new Map(
    (model?.files || []).map((f, idx) => [normalizeRelativePath(f.path), idx]),
  );
  const matCtx = {
    lang,
    headChanged: headInfo.changed,
    oldSha: headInfo.oldSha,
    newSha: headInfo.newSha,
    fileIndexByPath,
    nodesById,
  };

  const ghCi = model?.metadata?.github?.ci || null;
  const ghCtx = model?.metadata?.github?.context || null;

  const behaviors = [];
  const flows = [];
  const questions = [];
  let neutralHiddenCount = 0;

  // --- 1. Behaviors ---
  const cases = Array.isArray(computedAdvice?.cases) ? computedAdvice.cases : [];
  const coveredReqIds = new Set();
  for (const c of cases) {
    if (!c) continue;
    if (c.row?.requirementId) coveredReqIds.add(c.row.requirementId);
    const rowIdx = safeRows.indexOf(c.row);
    const raw = buildCaseBehaviorRaw(c, rowIdx, model, safeReview, ghCi, lang, {
      scopeCtx,
      activeRevocation,
      nodesById,
    });
    if (raw.dropFailClosed) {
      if (raw.hiddenCountable) neutralHiddenCount += 1;
      continue;
    }
    const res = materializeBehaviorItem(raw, scopeCtx, matCtx);
    if (res.dropped) {
      if (res.hiddenCountable) neutralHiddenCount += 1;
      continue;
    }
    behaviors.push(res.item);
  }

  // Direct HEAD evidence & static AST findings (not already covered by cases).
  const adviceItems = Array.isArray(computedAdvice?.items) ? computedAdvice.items : [];
  for (const f of adviceItems) {
    if (!f || f.rule === 'behavior' || f.rule === 'test' || f.rule === 'github_ci') continue;
    if (!['syntax', 'contract', 'guard', 'branch', 'await', 'removed', 'frequency', 'returns'].includes(f.rule)) {
      continue;
    }
    const loc = parseLocationParts(f.location || '');
    const p = loc.path || (f.node && nodesById.has(f.node) ? normalizeRelativePath(nodesById.get(f.node).path) : '');
    const line = loc.line || (f.node && nodesById.has(f.node) ? nodesById.get(f.node).current?.line || 0 : 0);
    const isDirectHead = f.rule === 'syntax' || f.rule === 'contract';
    const srcObj = {
      kind: isDirectHead ? 'code' : 'ast_diff',
      snapshot: 'head',
      directBehaviorProof: isDirectHead,
      nodeId: f.node || loc.nodeId || '',
      path: p,
      line,
      side: loc.side || 'current',
      displayRef: p ? `${p}${line ? ':' + line : ''}` : f.rule,
      titleSegment: p ? t(lang, 'bsum.behavior.fromFinding', { rule: f.rule, ref: `${p}${line ? ':' + line : ''}` }) : '',
    };
    const raw = {
      id: `beh-find:${sha256Hex16(String(f.id || f.rule + ':' + p + ':' + line))}`,
      priorityRank: isDirectHead ? 0 : f.tier === 'block' ? 0 : f.tier === 'check' ? 1 : 2,
      kindRank: isDirectHead ? 1 : 2,
      fromOldHead: true,
      title: f.title || f.rule,
      statedReq: null,
      before: {
        text: isDirectHead ? t(lang, 'bsum.side.noBaseMeasurement') : t(lang, 'bsum.side.astBefore', { detail: f.detail || '' }),
        sources: isDirectHead ? [] : [{ ...srcObj, snapshot: 'base', directBehaviorProof: false }],
      },
      after: {
        text: f.detail || f.title || '',
        sources: [srcObj],
      },
    };
    const res = materializeBehaviorItem(raw, scopeCtx, matCtx);
    if (res.dropped) continue;
    behaviors.push(res.item);
  }

  // Explicit requirements from github.context not already represented by cases.
  for (const req of ghCtx?.requirements || []) {
    if (!req || req.origin !== 'explicit') continue;
    if (req.id && coveredReqIds.has(req.id)) continue;
    const reqSrc = req.source || {};
    const isIssue = reqSrc.kind === 'issue' || /^issue:/i.test(String(reqSrc.ref || ''));
    const raw = {
      id: `beh-req:${sha256Hex16(String(req.id || req.text || ''))}`,
      priorityRank: 2,
      kindRank: 3,
      fromOldHead: false,
      title: `${req.id || 'REQ'} · ${req.text || ''}`,
      statedReq: {
        text: req.text || '',
        sources: [
          {
            kind: isIssue ? 'issue' : 'pr',
            issueKey: isIssue ? String(reqSrc.ref || '').replace(/^issue:/i, '') : '',
            ref: reqSrc.ref || '',
            displayRef: reqSrc.displayRef || req.id || 'PR',
            issueStatus: reqSrc.status || 'ok',
          },
        ],
      },
      before: {
        text: t(lang, 'bsum.side.noBaseMeasurement'),
        sources: [],
      },
      after: {
        text: t(lang, 'bsum.side.noHeadMeasurement'),
        sources: [],
      },
    };
    const res = materializeBehaviorItem(raw, scopeCtx, matCtx);
    if (res.dropped) continue;
    behaviors.push(res.item);
  }

  // --- 2. Affected flows (strictly from non-test model.impacts & real model.edges) ---
  const impacts = (model?.impacts || []).filter((p) => p && !p.test);
  impacts.forEach((imp, idx) => {
    const res = evaluateImpactFlow(imp, model, nodesById, fileIndexByPath, scopeCtx, {
      lang,
      headChanged: headInfo.changed,
      oldSha: headInfo.oldSha,
      newSha: headInfo.newSha,
      kindRank: idx,
    });
    if (res.dropped) {
      if (res.hiddenCountable) neutralHiddenCount += 1;
      return;
    }
    flows.push(res.item);
  });

  // --- 3. Questions & Conflicts ---
  if (isEvidenceScopeMismatch(model, safeReview)) {
    questions.push({
      id: 'q:evidence-scope-mismatch',
      kind: 'question',
      title: t(lang, 'bsum.q.evidenceWrongScopeTitle'),
      verifyText: t(lang, 'bsum.q.evidenceWrongScopeVerify'),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: 0,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 0,
      canonicalKey: '\u00000\u0000q:evidence-scope-mismatch',
      stale: false,
      sourcesCount: 1,
      sourceLabel: 'evidence',
      target: { type: 'scope' },
    });
  }

  if (headInfo.changed) {
    questions.push({
      id: 'q:head-changed',
      kind: 'question',
      title: t(lang, 'bsum.q.headChangedTitle', { oldSha: headInfo.oldSha, newSha: headInfo.newSha }),
      verifyText: t(lang, 'bsum.q.headChangedVerify'),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: 0,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 0,
      canonicalKey: '\u00000\u0000q:head-changed',
      stale: false,
      sourcesCount: 1,
      sourceLabel: `HEAD ${headInfo.oldSha} → ${headInfo.newSha}`,
      target: { type: 'reload' },
    });
  }

  // Multi-source conflicts (downgrade to inference when 1 source is revoked, drop if 0).
  const conflictEntries = computedAdvice?.conflictAudit?.entries || [];
  for (const entry of conflictEntries) {
    if (!entry?.blocking) continue;
    const cf = entry.conflict || entry.saved || {};
    const makeSide = (sideObj, fallbackName) => {
      const refStr = String(sideObj?.ref || '');
      const isIssue = /^issue:/i.test(refStr) || sideObj?.kind === 'issue';
      const p = normalizeRelativePath(sideObj?.path || '');
      const line = Number.isInteger(sideObj?.line) && sideObj.line > 0 ? sideObj.line : 0;
      const issueKey = isIssue ? sideObj?.key || refStr.replace(/^issue:/i, '') : '';
      return {
        kind: isIssue ? 'issue' : p ? 'code' : 'pr',
        issueKey,
        ref: refStr,
        displayRef: sideObj?.displayRef || (p ? `${p}${line ? ':' + line : ''}` : refStr || fallbackName),
        path: p,
        line,
        side: 'current',
        issueStatus: sideObj?.status || 'ok',
      };
    };
    const rawSources = [makeSide(cf.left, 'left'), makeSide(cf.right, 'right')];
    const permitted = filterPermittedSources(rawSources, scopeCtx);
    if (permitted.length === 0) continue;

    let target = null;
    for (const s of permitted) {
      const tg = makeTargetFromSource(s, fileIndexByPath, nodesById, {
        stale: headInfo.changed,
        oldHeadSha: headInfo.oldSha,
        newHeadSha: headInfo.newSha,
      });
      if (tg) {
        target = tg;
        break;
      }
    }

    const isTwoSources = permitted.length >= 2;
    const epistemic = isTwoSources ? 'evidenced' : 'inference';
    const qId = `q-conflict:${sha256Hex16(String(entry.key || entry.id || ''))}`;
    questions.push({
      id: qId,
      kind: 'question',
      title: isTwoSources
        ? t(lang, 'bsum.q.conflictTitle', {
            left: formatSourceShortRef(permitted[0], lang),
            right: formatSourceShortRef(permitted[1], lang),
          })
        : t(lang, 'bsum.q.conflictDowngradedTitle', {
            ref: formatSourceShortRef(permitted[0], lang),
          }),
      verifyText: isTwoSources
        ? t(lang, 'bsum.q.conflictVerify')
        : t(lang, 'bsum.q.conflictDowngradedVerify'),
      isConflict: isTwoSources,
      epistemic,
      priorityRank: isTwoSources ? 0 : 1,
      epistemicRank: EPISTEMIC_RANK[epistemic],
      kindRank: isTwoSources ? 0 : 2,
      canonicalKey: `${target?.path || ''}\u0000${target?.line || 0}\u0000${qId}`,
      stale: headInfo.changed,
      oldHeadSha: headInfo.changed ? headInfo.oldSha : '',
      newHeadSha: headInfo.changed ? headInfo.newSha : '',
      sourcesCount: permitted.length,
      sourceLabel: permitted.map((s) => formatSourceShortRef(s, lang)).filter(Boolean).join(' · '),
      target,
    });
  }

  // Context gaps (missing/bad/revoked issues, cappedRefs, requirementsCapped).
  if (ghCtx) {
    if (ghCtx.missingIssue) {
      questions.push({
        id: 'q:missing-issue',
        kind: 'question',
        title: t(lang, 'bsum.q.missingIssueTitle'),
        verifyText: t(lang, 'bsum.q.missingIssueVerify'),
        isConflict: false,
        epistemic: 'missing_data',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        kindRank: 3,
        canonicalKey: '\u00000\u0000q:missing-issue',
        stale: false,
        sourcesCount: 1,
        sourceLabel: 'github.context',
        target: { type: 'scope' },
      });
    }
    const badIssues = (ghCtx.issues || []).filter(
      (iss) => iss && iss.status !== 'ok' && iss.status !== 'pull_request_ref',
    );
    if (badIssues.length > 0) {
      const refs = badIssues
        .map((iss) => {
          const isRev = iss.status === 'revoked' || iss.status === 'forbidden' || iss.httpStatus === 403;
          if (isRev) return `revoked (${iss.httpStatus || iss.status})`;
          return iss.httpStatus ? `${iss.displayRef} (${iss.httpStatus})` : `${iss.displayRef} (${iss.status})`;
        })
        .join(', ');
      questions.push({
        id: 'q:bad-issues',
        kind: 'question',
        title: t(lang, 'bsum.q.badIssuesTitle', { refs }),
        verifyText: t(lang, 'bsum.q.badIssuesVerify'),
        isConflict: false,
        epistemic: 'missing_data',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        kindRank: 3,
        canonicalKey: '\u00000\u0000q:bad-issues',
        stale: false,
        sourcesCount: badIssues.length,
        sourceLabel: refs,
        target: { type: 'scope' },
      });
    }
    if (Array.isArray(ghCtx.cappedRefs) && ghCtx.cappedRefs.length > 0) {
      questions.push({
        id: 'q:capped-refs',
        kind: 'question',
        title: t(lang, 'bsum.q.cappedRefsTitle', { count: ghCtx.cappedRefs.length }),
        verifyText: t(lang, 'bsum.q.cappedRefsVerify'),
        isConflict: false,
        epistemic: 'missing_data',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        kindRank: 3,
        canonicalKey: '\u00000\u0000q:capped-refs',
        stale: false,
        sourcesCount: 1,
        sourceLabel: `cappedRefs:${ghCtx.cappedRefs.length}`,
        target: { type: 'scope' },
      });
    }
    if (ghCtx.requirementsCapped) {
      questions.push({
        id: 'q:req-capped',
        kind: 'question',
        title: t(lang, 'bsum.q.reqCappedTitle'),
        verifyText: t(lang, 'bsum.q.reqCappedVerify'),
        isConflict: false,
        epistemic: 'missing_data',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        kindRank: 3,
        canonicalKey: '\u00000\u0000q:req-capped',
        stale: false,
        sourcesCount: 1,
        sourceLabel: 'requirementsCapped',
        target: { type: 'scope' },
      });
    }
    // Unmentioned changes (inferred, strictly filtered by revokedScope).
    for (const unm of ghCtx.unmentionedChanges || []) {
      const np = normalizeRelativePath(unm?.path || '');
      const ok = isSourcePermitted(
        {
          kind: 'code',
          nodeId: unm?.nodeId || '',
          path: np,
          line: unm?.line || 0,
          side: unm?.side || 'current',
        },
        scopeCtx,
      );
      if (!ok) continue;
      const tg = makeTargetFromSource(
        { nodeId: unm.nodeId, path: np, line: unm.line || 1, side: unm.side || 'current' },
        fileIndexByPath,
        nodesById,
        { stale: headInfo.changed, oldHeadSha: headInfo.oldSha, newHeadSha: headInfo.newSha },
      );
      const uId = `q-unm:${sha256Hex16(String(unm.nodeId || np))}`;
      questions.push({
        id: uId,
        kind: 'question',
        title: t(lang, 'bsum.q.unmentionedTitle', { name: unm.name || np }),
        verifyText: t(lang, 'bsum.q.unmentionedVerify'),
        isConflict: false,
        epistemic: 'inference',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.inference,
        kindRank: 4,
        canonicalKey: `${np}\u0000${unm.line || 0}\u0000${uId}`,
        stale: headInfo.changed,
        sourcesCount: 1,
        sourceLabel: `${np}${unm.line ? ':' + unm.line : ''}`,
        target: tg,
      });
    }
    // PR title inferred goal (only when no explicit requirements exist).
    for (const req of ghCtx.requirements || []) {
      if (!req || req.inferredKind !== 'pr_title_goal') continue;
      questions.push({
        id: 'q:pr-title-goal',
        kind: 'question',
        title: t(lang, 'bsum.q.prTitleGoalTitle', { text: req.text || '' }),
        verifyText: t(lang, 'bsum.q.prTitleGoalVerify'),
        isConflict: false,
        epistemic: 'inference',
        priorityRank: 2,
        epistemicRank: EPISTEMIC_RANK.inference,
        kindRank: 4,
        canonicalKey: '\u00000\u0000q:pr-title-goal',
        stale: false,
        sourcesCount: 1,
        sourceLabel: req.source?.displayRef || 'PR',
        target: null,
      });
    }
  }

  // Incomplete CI & incomplete diff scope questions.
  if (ghCi && ghCi.rollup && ghCi.rollup !== 'passed') {
    const ciSha = String(ghCi.headSha || '').slice(0, 8) || 'HEAD';
    const reasons = [
      ...(Array.isArray(ghCi.incompleteReasons) ? ghCi.incompleteReasons : []),
      ...(Array.isArray(ghCi.unverifiedReruns) && ghCi.unverifiedReruns.length ? ['rerun_unverified'] : []),
    ];
    questions.push({
      id: `q:ci-${ghCi.rollup}`,
      kind: 'question',
      title: t(lang, 'bsum.q.ciIncompleteTitle', { rollup: t(lang, `ci.rollup.${ghCi.rollup}`), sha: ciSha }),
      verifyText: t(lang, 'bsum.q.ciIncompleteVerify', { details: reasons.join(', ') || ghCi.rollup }),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: reasons.includes('sha_mismatch') ? 0 : 2,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 3,
      canonicalKey: `\u00000\u0000q:ci-${ghCi.rollup}`,
      stale: false,
      sourcesCount: 1,
      sourceLabel: `CI ${ghCi.rollup} @ ${ciSha}`,
      target: { type: 'scope' },
    });
  }

  if (isGitHubScopeIncomplete(model) || isLocalGitScopeIncomplete(model)) {
    const ghReasons = model?.metadata?.github?.incompleteReasons || [];
    const lgReasons = model?.metadata?.localGit?.incompleteReasons || [];
    const reasons = [...ghReasons, ...lgReasons].join(', ') || 'incomplete_scope';
    questions.push({
      id: 'q:scope-incomplete',
      kind: 'question',
      title: t(lang, 'bsum.q.scopeIncompleteTitle', { reasons }),
      verifyText: t(lang, 'bsum.q.scopeIncompleteVerify'),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: 2,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 3,
      canonicalKey: '\u00000\u0000q:scope-incomplete',
      stale: false,
      sourcesCount: 1,
      sourceLabel: reasons,
      target: { type: 'scope' },
    });
  }

  const skippedRaw = Array.isArray(model?.metadata?.skipped) ? model.metadata.skipped : [];
  const permittedSkipped = skippedRaw.filter((p) => {
    const norm = normalizeRelativePath(p || '');
    return norm && !ignored(norm) && !isPathInRevokedScope(norm, scopeCtx.revokedScope);
  });
  if (permittedSkipped.length > 0) {
    const exts = [...new Set(permittedSkipped.map(getFileExtensionLabel))].slice(0, 4).join(', ');
    questions.push({
      id: 'q:skipped-files',
      kind: 'question',
      title: t(lang, 'bsum.q.skippedTitle', { count: permittedSkipped.length }),
      verifyText: t(lang, 'bsum.q.skippedVerify', { exts }),
      isConflict: false,
      epistemic: 'missing_data',
      priorityRank: 2,
      epistemicRank: EPISTEMIC_RANK.missing_data,
      kindRank: 3,
      canonicalKey: '\u00000\u0000q:skipped-files',
      stale: false,
      sourcesCount: permittedSkipped.length,
      sourceLabel: exts,
      target: { type: 'scope' },
    });
  }

  if (activeRevocation && neutralHiddenCount === 0) {
    // Keep neutral indicator visible whenever revocation removed data silently.
    const hiddenCheck = Number.isSafeInteger(overview?.neutralRevokedBlockers)
      ? overview.neutralRevokedBlockers
      : 0;
    if (hiddenCheck > 0) neutralHiddenCount = hiddenCheck;
  }

  behaviors.sort(compareSummaryItems);
  flows.sort(compareSummaryItems);
  questions.sort(compareSummaryItems);

  const counts = { stated: 0, evidenced: 0, inference: 0, missing: 0, stale: 0, conflicts: 0 };
  for (const it of [...behaviors, ...flows, ...questions]) {
    if (it.kind === 'behavior' && it.statedReq) counts.stated += 1;
    if (it.kind === 'question' && it.isConflict) counts.conflicts += 1;
    if (it.stale) {
      counts.stale += 1;
    } else if (it.epistemic === 'evidenced') {
      counts.evidenced += 1;
    } else if (it.epistemic === 'missing_data') {
      counts.missing += 1;
    } else if (it.epistemic === 'inference') {
      counts.inference += 1;
    }
  }

  const zeroSignalsButIncomplete =
    !headInfo.changed &&
    behaviors.length === 0 &&
    flows.length === 0 &&
    questions.every((q) => q.epistemic === 'missing_data') &&
    (counts.missing > 0 || Boolean(overview?.zeroRisksButIncomplete));

  const topBlocker = Array.isArray(overview?.blockers) && overview.blockers.length > 0
    ? overview.blockers[0]
    : null;
  const totalBlockers = Number.isSafeInteger(overview?.totalBlockers) ? overview.totalBlockers : 0;

  return {
    lang,
    headChanged: headInfo.changed,
    oldHeadSha: headInfo.oldSha,
    newHeadSha: headInfo.newSha,
    fullRevoked: false,
    neutralCard: null,
    behaviors,
    flows,
    questions,
    counts,
    zeroSignalsButIncomplete,
    neutralHiddenCount,
    totalBlockers,
    topBlocker,
  };
}
