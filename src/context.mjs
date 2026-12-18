import { createHash } from 'node:crypto';
import { ignored } from './analyze.mjs';
import { requirements } from './evidence.mjs';
import { taskLines } from './shared.mjs';

export const CONTEXT_SCHEMA = 1;
export const PLANNER_VERSION = 'context-v1';
export const DEFAULT_MAX_SITES_PER_EDGE = 8;

// Closed MissingSourceDetail enum shared with docs/context-v1.md and fixtures/context.mjs.
export const MISSING_SOURCE_DETAILS = Object.freeze([
  'not_in_report_nodes',
  'deleted_in_side',
  'inseparable_same_line',
  'skipped_by_analyzer',
  'invalid_side',
  'span_out_of_bounds',
]);

export function contentHash(text) {
  return 'sha256:' + createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

export function makeSnippetId(nodeId, side, span) {
  const base = `${nodeId}#${side}:L${span.startLine}-L${span.endLine}`;
  if (Number.isSafeInteger(span.startCol) && Number.isSafeInteger(span.endCol)) {
    return `${base}:C${span.startCol}-C${span.endCol}`;
  }
  return base;
}

// Strict side-scoped extraction from reportNode[side] without cross-side or file fallback.
export function extractSideSource(reportNode, side) {
  if (side !== 'old' && side !== 'current') {
    return { ok: false, reason: 'missing_source', missingDetail: 'invalid_side' };
  }
  if (!reportNode) {
    return { ok: false, reason: 'missing_source', missingDetail: 'not_in_report_nodes' };
  }
  const sideNode = reportNode[side];
  if (!sideNode) {
    return {
      ok: false,
      reason: 'missing_source',
      missingDetail: reportNode.old || reportNode.current ? 'deleted_in_side' : 'not_in_report_nodes',
    };
  }
  if (
    typeof sideNode.code !== 'string' ||
    !sideNode.code.trim() ||
    !Number.isSafeInteger(sideNode.line) ||
    sideNode.line < 1
  ) {
    return { ok: false, reason: 'missing_source', missingDetail: 'inseparable_same_line' };
  }
  const allLines = sideNode.code.replace(/\r\n/g, '\n').split('\n');
  const endLine = sideNode.line + allLines.length - 1;
  return {
    ok: true,
    nodeId: reportNode.id,
    path: reportNode.path,
    side,
    line: sideNode.line,
    endLine,
    span: {
      startLine: sideNode.line,
      endLine,
      startCol: null,
      endCol: null,
      excerptMode: 'node_code',
    },
    code: sideNode.code,
    lines: allLines.map((text, idx) => [sideNode.line + idx, text]),
    contentHash: contentHash(sideNode.code),
  };
}

// Strict 1-based inclusive span extraction from reportNode[side] with hash bound to the exact span.
export function extractSpanSource(reportNode, side, span = null) {
  const extracted = extractSideSource(reportNode, side);
  if (!extracted.ok) return extracted;
  if (!span) return extracted;
  if (typeof span !== 'object') {
    return { ok: false, reason: 'missing_source', missingDetail: 'span_out_of_bounds' };
  }
  const { startLine, endLine } = span;
  const startCol = span.startCol ?? null;
  const endCol = span.endCol ?? null;
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < extracted.line ||
    endLine > extracted.endLine ||
    startLine > endLine
  ) {
    return { ok: false, reason: 'missing_source', missingDetail: 'span_out_of_bounds' };
  }
  const allLines = extracted.code.replace(/\r\n/g, '\n').split('\n');
  const offsetStart = startLine - extracted.line;
  const count = endLine - startLine + 1;
  const slice = allLines.slice(offsetStart, offsetStart + count);
  if (startCol !== null || endCol !== null) {
    const firstLineLen = slice[0]?.length ?? 0;
    const lastLineLen = slice.at(-1)?.length ?? 0;
    const colsInBounds =
      Number.isSafeInteger(startCol) &&
      Number.isSafeInteger(endCol) &&
      startCol >= 1 &&
      endCol >= 1 &&
      startCol <= firstLineLen &&
      endCol <= lastLineLen &&
      (startLine < endLine || endCol >= startCol);
    if (!colsInBounds) {
      return { ok: false, reason: 'missing_source', missingDetail: 'span_out_of_bounds' };
    }
    // Fail-closed when reportNode[side] lacks reliable source column coordinates.
    if (
      !Number.isSafeInteger(reportNode[side]?.startCol) ||
      !Number.isSafeInteger(reportNode[side]?.endCol)
    ) {
      return { ok: false, reason: 'missing_source', missingDetail: 'inseparable_same_line' };
    }
  }
  const isFullNode =
    startLine === extracted.line && endLine === extracted.endLine && startCol === null && endCol === null;
  const excerptMode =
    typeof span.excerptMode === 'string' && span.excerptMode.trim()
      ? span.excerptMode.trim()
      : isFullNode
        ? 'node_code'
        : 'span_lines';
  if (isFullNode && excerptMode === 'node_code') {
    return extracted;
  }
  const slicedCode = slice.join('\n');
  return {
    ok: true,
    nodeId: extracted.nodeId,
    path: extracted.path,
    side: extracted.side,
    line: startLine,
    endLine,
    span: {
      startLine,
      endLine,
      startCol,
      endCol,
      excerptMode,
    },
    code: slicedCode,
    lines: slice.map((text, idx) => [startLine + idx, text]),
    contentHash: contentHash(slicedCode),
  };
}

function normalizePath(p) {
  if (typeof p !== 'string' || p.length === 0) return '';
  return p.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/');
}

function dedupeStrings(values) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function isPathExcluded(rawPath, excludedSet) {
  const p = normalizePath(rawPath);
  if (!p) return false;
  if (ignored(p)) return true;
  if (excludedSet.has(p)) return true;
  for (const ex of excludedSet) {
    if (!ex) continue;
    const prefix = ex.endsWith('/') ? ex : `${ex}/`;
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

function resolveSourceVersions(report) {
  const fallback =
    'snapshot:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          report?.metadata?.repo || null,
          (report?.files || []).map((f) => f?.path || null),
          (report?.nodes || []).map((n) => n?.id || null),
        ]),
        'utf8',
      )
      .digest('hex')
      .slice(0, 16);
  const baseSha = report?.metadata?.baseSha;
  const headSha = report?.metadata?.headSha;
  return {
    old: typeof baseSha === 'string' && baseSha.trim() ? baseSha.trim() : fallback,
    current: typeof headSha === 'string' && headSha.trim() ? headSha.trim() : fallback,
  };
}

function buildViaMap(report) {
  const viaMap = { old: new Map(), current: new Map() };
  const rawVia = report?.contextMeta?.edgeSiteViaPaths;
  if (!rawVia || typeof rawVia !== 'object') return viaMap;
  for (const side of ['old', 'current']) {
    const list = rawVia[side];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || !entry.from || !entry.to || !entry.kind || !Array.isArray(entry.sites)) continue;
      const key = JSON.stringify([entry.from, entry.to, entry.kind]);
      if (viaMap[side].has(key)) {
        viaMap[side].set(key, {
          duplicateEdgeEntry: true,
          rawCount: -1,
          byIndex: new Map(),
          hasInvalidSite: true,
          hasDuplicateIndex: false,
        });
        continue;
      }
      const byIndex = new Map();
      let hasInvalidSite = false;
      let hasDuplicateIndex = false;
      for (const s of entry.sites) {
        if (!s || !Number.isSafeInteger(s.siteIndex) || s.siteIndex < 0) {
          hasInvalidSite = true;
        } else if (byIndex.has(s.siteIndex)) {
          hasDuplicateIndex = true;
        } else {
          byIndex.set(s.siteIndex, s);
        }
      }
      viaMap[side].set(key, {
        duplicateEdgeEntry: false,
        rawCount: entry.sites.length,
        byIndex,
        hasInvalidSite,
        hasDuplicateIndex,
      });
    }
  }
  return viaMap;
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function addReason(map, nodeId, reason) {
  if (!map.has(nodeId)) map.set(nodeId, new Set());
  map.get(nodeId).add(reason);
}

// Collect local-only context candidates, missing sources, exclusions, and provenance issues from a report.
export function collectContext(report, selection = {}) {
  const nodes = Array.isArray(report?.nodes) ? report.nodes : [];
  const edges = Array.isArray(report?.edges) ? report.edges : [];
  const files = Array.isArray(report?.files) ? report.files : [];
  const impacts = Array.isArray(report?.impacts) ? report.impacts : [];

  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const excludedPathsRaw = Array.isArray(selection?.excludedPaths) ? selection.excludedPaths : [];
  const normalizedExcluded = dedupeStrings(excludedPathsRaw.map(normalizePath).filter(Boolean));
  const excludedSet = new Set(normalizedExcluded);

  const requestedChanged = Array.isArray(selection?.changedPaths)
    ? dedupeStrings(selection.changedPaths.map(normalizePath).filter(Boolean))
    : dedupeStrings(files.map((f) => normalizePath(f?.path)).filter(Boolean));

  // Explicit excludedPaths and ignored directories always override changedPaths.
  const selectedChangedPaths = requestedChanged.filter((p) => !isPathExcluded(p, excludedSet));
  const excludedChangedPaths = requestedChanged.filter((p) => isPathExcluded(p, excludedSet));
  const selectedChangedSet = new Set(selectedChangedPaths);

  const trustedRulesSource =
    typeof selection?.trustedRulesSource === 'string' && selection.trustedRulesSource.trim()
      ? selection.trustedRulesSource.trim()
      : null;
  const maxSitesPerEdge =
    Number.isSafeInteger(selection?.maxSitesPerEdge) && selection.maxSitesPerEdge > 0
      ? selection.maxSitesPerEdge
      : DEFAULT_MAX_SITES_PER_EDGE;

  const sourceVersions = resolveSourceVersions(report);
  const viaMap = buildViaMap(report);
  const hasIgnoredReportPaths =
    files.some((f) => ignored(normalizePath(f?.path))) ||
    nodes.some((n) => ignored(normalizePath(n?.path)));

  const directChangedNodeIds = new Set();
  const changedPathsWithModifiedNodes = new Set();
  for (const n of nodes) {
    const p = normalizePath(n.path);
    if (selectedChangedSet.has(p) && n.state !== 'same') {
      directChangedNodeIds.add(n.id);
      changedPathsWithModifiedNodes.add(p);
    }
  }
  const reportFilePathSet = new Set(files.map((f) => normalizePath(f?.path)).filter(Boolean));
  for (const n of nodes) {
    const p = normalizePath(n.path);
    if (selectedChangedSet.has(p) && reportFilePathSet.has(p) && !changedPathsWithModifiedNodes.has(p)) {
      directChangedNodeIds.add(n.id);
    }
  }

  const excluded = [];
  const excludedNodeKeys = new Set();
  const recordExcluded = (item) => {
    const key = JSON.stringify([
      item.scope,
      item.path,
      item.side ?? null,
      item.from ?? null,
      item.to ?? null,
      item.siteIndex ?? null,
      item.line ?? null,
    ]);
    if (excludedNodeKeys.has(key)) return;
    excludedNodeKeys.add(key);
    excluded.push(item);
  };

  for (const p of excludedChangedPaths) {
    recordExcluded({ path: p, side: null, reason: 'excluded_path', scope: 'selection' });
  }

  const missing = [];
  const missingKeys = new Set();
  const recordMissing = (item) => {
    const key = JSON.stringify([
      item.nodeId,
      item.fromNodeId ?? null,
      item.side,
      item.missingDetail,
      item.line ?? null,
      item.provenanceReason ?? null,
    ]);
    if (missingKeys.has(key)) return;
    missingKeys.add(key);
    missing.push(item);
  };

  const provenanceIssues = [];
  const provenanceBlockedBySide = { old: new Set(), current: new Set() };
  let excludedBarrelSites = 0;

  // Step 1: Filter barrel provenance per siteIndex strictly BEFORE maxSitesPerEdge.
  const activeEdgesBySide = { old: [], current: [] };
  const activeEdgeByKey = { old: new Map(), current: new Map() };
  const outgoingBySide = { old: new Map(), current: new Map() };
  const incomingBySide = { old: new Map(), current: new Map() };

  for (const edge of edges) {
    const fromNode = nodesById.get(edge.from);
    const toNode = nodesById.get(edge.to);
    const fromPath = normalizePath(fromNode?.path);
    const toPath = normalizePath(toNode?.path);
    const isRewired = Boolean(fromNode?.rewired) || (fromNode?.state === 'same' && edge.state !== 'same');
    const isCrossFile = Boolean(fromNode && toNode && fromPath !== toPath);
    const edgeKey = JSON.stringify([edge.from, edge.to, edge.kind]);

    for (const side of ['old', 'current']) {
      const rawSites = edge[side];
      if (!Array.isArray(rawSites) || rawSites.length === 0) continue;

      const metaEntry = viaMap[side].get(edgeKey);
      let survivingSites = [];

      if (!metaEntry) {
        if (isRewired || (isCrossFile && (excludedSet.size > 0 || hasIgnoredReportPaths))) {
          provenanceBlockedBySide[side].add(edge.from);
          provenanceIssues.push({
            code: 'rewired_provenance_unavailable',
            from: edge.from,
            to: edge.to,
            kind: edge.kind,
            side,
            siteIndex: null,
            line: rawSites[0]?.line ?? null,
          });
          if (!isPathExcluded(fromPath, excludedSet)) {
            recordMissing({
              nodeId: edge.from,
              entryId: edge.from,
              path: fromNode?.path ?? null,
              side,
              kind: fromNode?.test ? 'test' : 'caller',
              reason: 'missing_source',
              missingDetail: 'skipped_by_analyzer',
              provenanceReason: 'rewired_provenance_unavailable',
              to: edge.to,
              refKind: edge.kind,
              line: rawSites[0]?.line ?? null,
            });
          }
          continue;
        }
        survivingSites = rawSites.map((site, siteIndex) => ({
          siteIndex,
          ...site,
          viaPaths: [],
          resolved: true,
          viaSelectedBarrel: false,
        }));
      } else {
        const hasContiguousIndices =
          !metaEntry.duplicateEdgeEntry &&
          !metaEntry.hasInvalidSite &&
          !metaEntry.hasDuplicateIndex &&
          metaEntry.rawCount === rawSites.length &&
          metaEntry.byIndex.size === rawSites.length &&
          rawSites.every((_, idx) => metaEntry.byIndex.has(idx));
        if (!hasContiguousIndices) {
          provenanceBlockedBySide[side].add(edge.from);
          provenanceIssues.push({
            code: 'site_via_paths_unresolved',
            from: edge.from,
            to: edge.to,
            kind: edge.kind,
            side,
            siteIndex: null,
            line: rawSites[0]?.line ?? null,
          });
          continue;
        }
        for (let siteIndex = 0; siteIndex < rawSites.length; siteIndex++) {
          const site = rawSites[siteIndex];
          const siteMeta = metaEntry.byIndex.get(siteIndex);
          if (!siteMeta || siteMeta.resolved !== true || !Array.isArray(siteMeta.viaPaths)) {
            provenanceBlockedBySide[side].add(edge.from);
            provenanceIssues.push({
              code: 'site_via_paths_unresolved',
              from: edge.from,
              to: edge.to,
              kind: edge.kind,
              side,
              siteIndex,
              line: site?.line ?? null,
            });
            continue;
          }
          const viaPaths = dedupeStrings(siteMeta.viaPaths.map(normalizePath).filter(Boolean));
          const excludedVia = viaPaths.find((vp) => isPathExcluded(vp, excludedSet));
          if (excludedVia) {
            excludedBarrelSites++;
            recordExcluded({
              path: excludedVia,
              from: edge.from,
              to: edge.to,
              kind: edge.kind,
              side,
              siteIndex,
              line: site?.line ?? null,
              reason: 'excluded_path',
              scope: 'barrel_site',
            });
            continue;
          }
          const viaSelectedBarrel = viaPaths.some((vp) => selectedChangedSet.has(vp));
          survivingSites.push({
            siteIndex,
            ...site,
            viaPaths,
            resolved: true,
            viaSelectedBarrel,
          });
        }
      }

      if (survivingSites.length === 0) continue;

      // Drop sibling non-selected barrel sites before maxSitesPerEdge when both endpoints are outside changedPaths.
      if (
        survivingSites.some((s) => s.viaSelectedBarrel) &&
        !selectedChangedSet.has(fromPath) &&
        !selectedChangedSet.has(toPath)
      ) {
        survivingSites = survivingSites.filter((s) => s.viaSelectedBarrel);
      }

      if (survivingSites.length === 0) continue;

      const truncatedSitesCount = Math.max(0, survivingSites.length - maxSitesPerEdge);
      const keptSites = survivingSites.slice(0, maxSitesPerEdge);
      const activeRecord = {
        edge,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        sites: keptSites,
        truncatedSitesCount,
        viaSelectedBarrel: keptSites.some((s) => s.viaSelectedBarrel),
      };
      activeEdgesBySide[side].push(activeRecord);
      activeEdgeByKey[side].set(edgeKey, activeRecord);

      if (!outgoingBySide[side].has(edge.from)) outgoingBySide[side].set(edge.from, []);
      outgoingBySide[side].get(edge.from).push(activeRecord);
      if (!incomingBySide[side].has(edge.to)) incomingBySide[side].set(edge.to, []);
      incomingBySide[side].get(edge.to).push(activeRecord);
    }
  }

  // Step 2: Per-side reverse and forward graph traversal (never stitch across sides).
  const discoveredBySide = { old: new Map(), current: new Map() };
  const reasonsBySide = { old: new Map(), current: new Map() };
  const relevantNodesBySide = { old: new Set(), current: new Set() };

  for (const side of ['old', 'current']) {
    const barrelCallerSeeds = new Map();
    const barrelCalleeSeeds = new Map();

    for (const rec of activeEdgesBySide[side]) {
      if (!rec.viaSelectedBarrel) continue;
      const fromNode = nodesById.get(rec.from);
      const toNode = nodesById.get(rec.to);
      if (fromNode && isPathExcluded(fromNode.path, excludedSet)) {
        recordExcluded({ path: normalizePath(fromNode.path), side, reason: 'excluded_path', scope: 'node' });
      } else if (fromNode && !directChangedNodeIds.has(rec.from)) {
        barrelCallerSeeds.set(rec.from, 1);
      }
      if (toNode && isPathExcluded(toNode.path, excludedSet)) {
        recordExcluded({ path: normalizePath(toNode.path), side, reason: 'excluded_path', scope: 'node' });
      } else if (toNode && !directChangedNodeIds.has(rec.to)) {
        barrelCalleeSeeds.set(rec.to, 1);
      }
    }

    // Reverse BFS for upstream callers and tests.
    const reverseDist = new Map();
    const revQueue = [];
    for (const id of directChangedNodeIds) {
      const node = nodesById.get(id);
      if (!node || !node[side]) continue;
      reverseDist.set(id, 0);
      revQueue.push(id);
    }
    for (const [id, dist] of barrelCallerSeeds) {
      const node = nodesById.get(id);
      if (!node || !node[side] || reverseDist.has(id)) continue;
      reverseDist.set(id, dist);
      revQueue.push(id);
      addReason(reasonsBySide[side], id, 'barrel_rewired_caller');
    }

    for (let i = 0; i < revQueue.length; i++) {
      const toId = revQueue[i];
      const baseDist = reverseDist.get(toId);
      for (const rec of incomingBySide[side].get(toId) || []) {
        if (rec.from === rec.to) continue;
        const fromNode = nodesById.get(rec.from);
        if (!fromNode) continue;
        if (isPathExcluded(fromNode.path, excludedSet)) {
          recordExcluded({
            path: normalizePath(fromNode.path),
            side,
            reason: 'excluded_path',
            scope: 'node',
          });
          continue;
        }
        if (!fromNode[side]) continue;
        const nextDist = baseDist + 1;
        if (!reverseDist.has(rec.from)) {
          reverseDist.set(rec.from, nextDist);
          revQueue.push(rec.from);
        }
        if (!directChangedNodeIds.has(rec.from)) {
          addReason(reasonsBySide[side], rec.from, fromNode.test ? 'test_caller' : 'caller');
          if (rec.viaSelectedBarrel) addReason(reasonsBySide[side], rec.from, 'barrel_rewired_caller');
        }
      }
    }

    // Direct 1-hop forward targets from changed nodes (and barrelCalleeSeeds at distance 1).
    const forwardDist = new Map();
    for (const id of directChangedNodeIds) {
      const node = nodesById.get(id);
      if (!node || !node[side]) continue;
      forwardDist.set(id, 0);
    }
    for (const [id, dist] of barrelCalleeSeeds) {
      const node = nodesById.get(id);
      if (!node || !node[side] || forwardDist.has(id)) continue;
      forwardDist.set(id, dist);
      addReason(reasonsBySide[side], id, 'barrel_target');
    }

    for (const fromId of directChangedNodeIds) {
      const fromNode = nodesById.get(fromId);
      if (!fromNode || !fromNode[side]) continue;
      for (const rec of outgoingBySide[side].get(fromId) || []) {
        if (rec.from === rec.to) continue;
        const toNode = nodesById.get(rec.to);
        if (!toNode) continue;
        if (isPathExcluded(toNode.path, excludedSet)) {
          recordExcluded({
            path: normalizePath(toNode.path),
            side,
            reason: 'excluded_path',
            scope: 'node',
          });
          continue;
        }
        if (!toNode[side]) continue;
        if (!forwardDist.has(rec.to)) forwardDist.set(rec.to, 1);
        if (!directChangedNodeIds.has(rec.to) && !reverseDist.has(rec.to)) {
          addReason(
            reasonsBySide[side],
            rec.to,
            toNode.kind === 'type' ? 'type_ref' : toNode.test ? 'test_callee' : 'callee',
          );
          if (rec.viaSelectedBarrel) addReason(reasonsBySide[side], rec.to, 'barrel_target');
        }
      }
    }

    // Include 1-hop type references from discovered upstream callers.
    for (const callerId of reverseDist.keys()) {
      for (const rec of outgoingBySide[side].get(callerId) || []) {
        if (rec.kind !== 'ref') continue;
        const toNode = nodesById.get(rec.to);
        if (!toNode || toNode.kind !== 'type') continue;
        if (isPathExcluded(toNode.path, excludedSet)) {
          recordExcluded({
            path: normalizePath(toNode.path),
            side,
            reason: 'excluded_path',
            scope: 'node',
          });
          continue;
        }
        if (!toNode[side]) continue;
        if (!forwardDist.has(rec.to)) forwardDist.set(rec.to, (reverseDist.get(callerId) || 1) + 1);
        if (!directChangedNodeIds.has(rec.to) && !reverseDist.has(rec.to)) {
          addReason(reasonsBySide[side], rec.to, 'type_ref');
        }
      }
    }

    for (const id of reverseDist.keys()) relevantNodesBySide[side].add(id);
    for (const id of forwardDist.keys()) relevantNodesBySide[side].add(id);

    for (const id of relevantNodesBySide[side]) {
      const node = nodesById.get(id);
      if (!node || selectedChangedSet.has(normalizePath(node.path))) continue;
      if (reverseDist.has(id) && !directChangedNodeIds.has(id)) {
        discoveredBySide[side].set(id, {
          kind: node.test ? 'test' : 'caller',
          hop: reverseDist.get(id),
        });
      } else if (forwardDist.has(id) && !directChangedNodeIds.has(id)) {
        discoveredBySide[side].set(id, {
          kind: node.kind === 'type' ? 'type' : node.test ? 'test' : 'callee',
          hop: forwardDist.get(id),
        });
      }
    }
  }

  // Ensure rewired callers discovered on one side remain visible on the opposite side when present.
  for (const [side, otherSide] of [
    ['old', 'current'],
    ['current', 'old'],
  ]) {
    for (const [id, info] of discoveredBySide[side]) {
      const node = nodesById.get(id);
      if (!node?.rewired || discoveredBySide[otherSide].has(id)) continue;
      if (provenanceBlockedBySide[otherSide].has(id)) continue;
      if (node[otherSide]) {
        discoveredBySide[otherSide].set(id, { kind: info.kind, hop: info.hop });
        relevantNodesBySide[otherSide].add(id);
        addReason(reasonsBySide[otherSide], id, 'rewired_peer_side');
      }
    }
  }

  // Record missing opposite sides for discovered context nodes (no cross-side fallback).
  for (const [side, otherSide] of [
    ['old', 'current'],
    ['current', 'old'],
  ]) {
    for (const [id, info] of discoveredBySide[side]) {
      if (discoveredBySide[otherSide].has(id)) continue;
      const node = nodesById.get(id);
      if (!node || selectedChangedSet.has(normalizePath(node.path))) continue;
      if (!node[otherSide]) {
        const missingCheck = extractSideSource(node, otherSide);
        if (!missingCheck.ok) {
          recordMissing({
            nodeId: node.id,
            entryId: node.id,
            path: node.path,
            side: otherSide,
            kind: info.kind,
            reason: missingCheck.reason,
            missingDetail: missingCheck.missingDetail,
          });
        }
      }
    }
  }

  // Collect omitted references (targets absent from report.nodes) from contextMeta.omittedRefs and dangling edges.
  for (const side of ['old', 'current']) {
    const activeFromSet = new Set([...relevantNodesBySide[side]]);
    for (const id of directChangedNodeIds) {
      if (nodesById.get(id)?.[side]) activeFromSet.add(id);
    }

    const metaRefs = Array.isArray(report?.contextMeta?.omittedRefs?.[side])
      ? report.contextMeta.omittedRefs[side]
      : [];
    for (const ref of metaRefs) {
      if (!ref || !activeFromSet.has(ref.from)) continue;
      const fromNode = nodesById.get(ref.from);
      if (fromNode && isPathExcluded(fromNode.path, excludedSet)) continue;
      const targetPath = normalizePath(ref.targetPath);
      if (targetPath && isPathExcluded(targetPath, excludedSet)) {
        recordExcluded({
          path: targetPath,
          side,
          fromNodeId: ref.from,
          line: ref.line ?? null,
          reason: 'excluded_path',
          scope: 'omitted_ref',
        });
        continue;
      }
      recordMissing({
        nodeId: ref.to,
        entryId: ref.to,
        fromNodeId: ref.from,
        path: ref.targetPath ?? null,
        side,
        kind: ref.targetKind === 'type' ? 'type' : 'callee',
        targetKind: ref.targetKind ?? null,
        refKind: ref.kind ?? null,
        line: ref.line ?? null,
        reason: 'missing_source',
        missingDetail: 'not_in_report_nodes',
      });
    }

    // Also detect dangling edges where a synthetic report omitted the target from report.nodes.
    for (const rec of activeEdgesBySide[side]) {
      if (!activeFromSet.has(rec.from) || nodesById.has(rec.to)) continue;
      const fromNode = nodesById.get(rec.from);
      if (fromNode && isPathExcluded(fromNode.path, excludedSet)) continue;
      const inferredPath = String(rec.to).includes('::') ? String(rec.to).split('::')[0] : null;
      if (inferredPath && isPathExcluded(inferredPath, excludedSet)) {
        recordExcluded({
          path: normalizePath(inferredPath),
          side,
          fromNodeId: rec.from,
          line: rec.sites[0]?.line ?? null,
          reason: 'excluded_path',
          scope: 'omitted_ref',
        });
        continue;
      }
      recordMissing({
        nodeId: rec.to,
        entryId: rec.to,
        fromNodeId: rec.from,
        path: inferredPath,
        side,
        kind: rec.kind === 'ref' ? 'type' : 'callee',
        targetKind: rec.kind === 'ref' ? 'type' : null,
        refKind: rec.kind,
        line: rec.sites[0]?.line ?? null,
        reason: 'missing_source',
        missingDetail: 'not_in_report_nodes',
      });
    }
  }

  // Step 3: Link task criteria to non-excluded nodes and propagate along active edges.
  const taskText =
    typeof selection?.task === 'string'
      ? selection.task
      : typeof report?.metadata?.task === 'string'
        ? report.metadata.task
        : '';
  let parsedCriteria = [];
  if (taskText && taskText.trim()) {
    try {
      parsedCriteria = requirements(taskText);
    } catch {
      parsedCriteria = taskLines(taskText).map((raw, i) => ({
        id: 'REQ-' + String(i + 1).padStart(2, '0'),
        raw,
        text: raw,
      }));
    }
  }
  const explicitTaskLinks =
    selection?.taskLinks && typeof selection.taskLinks === 'object' ? selection.taskLinks : {};
  const criteriaMeta = parsedCriteria.map((c) => {
    const cleanText = c.text.replace(/^\[design\]\s+/i, '');
    const hint = cleanText.match(/\[([^\]]+)\]\s*$/)?.[1];
    const words = new Set(cleanText.match(/[\w$.]+/g) || []);
    const matched = new Set();
    const explicitIds = Array.isArray(explicitTaskLinks[c.id]) ? explicitTaskLinks[c.id] : null;
    if (explicitIds) {
      for (const nid of explicitIds) {
        const n = nodesById.get(nid);
        if (n && !isPathExcluded(n.path, excludedSet)) matched.add(n.id);
      }
    } else {
      for (const n of nodes) {
        if (isPathExcluded(n.path, excludedSet)) continue;
        const isMatch = hint
          ? n.name === hint || n.id === hint
          : n.name.length >= 4 && words.has(n.name);
        if (isMatch) matched.add(n.id);
      }
    }
    return {
      requirementId: c.id,
      text: hint && matched.size > 0 ? cleanText.slice(0, cleanText.lastIndexOf('[')).trim() : cleanText,
      directNodes: matched,
    };
  });

  const reqIdsBySideNode = { old: new Map(), current: new Map() };
  const addReqToNode = (side, nodeId, reqId) => {
    if (!reqIdsBySideNode[side].has(nodeId)) reqIdsBySideNode[side].set(nodeId, new Set());
    reqIdsBySideNode[side].get(nodeId).add(reqId);
  };
  for (const side of ['old', 'current']) {
    for (const cm of criteriaMeta) {
      const visitedUp = new Set();
      const upQueue = [];
      for (const nid of cm.directNodes) {
        if (!relevantNodesBySide[side].has(nid)) continue;
        visitedUp.add(nid);
        upQueue.push(nid);
        addReqToNode(side, nid, cm.requirementId);
      }
      for (let i = 0; i < upQueue.length; i++) {
        const curId = upQueue[i];
        for (const rec of incomingBySide[side].get(curId) || []) {
          if (!relevantNodesBySide[side].has(rec.from) || visitedUp.has(rec.from)) continue;
          visitedUp.add(rec.from);
          upQueue.push(rec.from);
          addReqToNode(side, rec.from, cm.requirementId);
        }
      }
      // Propagate 1-hop forward from directly matched changed nodes or callers to supporting targets.
      for (const nid of cm.directNodes) {
        if (!relevantNodesBySide[side].has(nid)) continue;
        for (const rec of outgoingBySide[side].get(nid) || []) {
          if (!relevantNodesBySide[side].has(rec.to)) continue;
          if (directChangedNodeIds.has(nid) || rec.kind === 'ref') {
            addReqToNode(side, rec.to, cm.requirementId);
          }
        }
      }
    }
  }

  // Step 4: Build side-scoped candidates with filtered callSites, guards, and strict spans.
  const candidates = [];
  const sideExtracts = new Map();
  const getExtract = (node, side) => {
    const k = `${node.id}\0${side}`;
    if (!sideExtracts.has(k)) sideExtracts.set(k, extractSideSource(node, side));
    return sideExtracts.get(k);
  };

  const canMergeTwoSides = (node) => {
    if (!node || node.rewired === true) return false;
    const oldSrc = getExtract(node, 'old');
    const curSrc = getExtract(node, 'current');
    return Boolean(
      oldSrc.ok &&
        curSrc.ok &&
        oldSrc.line === curSrc.line &&
        oldSrc.endLine === curSrc.endLine &&
        oldSrc.contentHash === curSrc.contentHash,
    );
  };

  const impactIdsFor = (nodeId, side) => {
    const ids = [];
    for (const imp of impacts) {
      const route = imp?.[side];
      if (!Array.isArray(route) || !route.includes(nodeId)) continue;
      let validRoute = true;
      for (const routeNodeId of route) {
        const rn = nodesById.get(routeNodeId);
        if (rn && isPathExcluded(rn.path, excludedSet)) {
          validRoute = false;
          break;
        }
      }
      if (!validRoute) continue;
      for (let i = 0; i < route.length - 1; i++) {
        const u = route[i];
        const v = route[i + 1];
        const hasLiveEdge = (outgoingBySide[side].get(u) || []).some((rec) => rec.to === v);
        if (!hasLiveEdge) {
          validRoute = false;
          break;
        }
      }
      if (validRoute) ids.push(imp.id);
    }
    return ids.length > 0 ? dedupeStrings(ids) : [nodeId];
  };

  for (const side of ['old', 'current']) {
    for (const [nodeId, info] of discoveredBySide[side]) {
      const node = nodesById.get(nodeId);
      if (!node) continue;
      const extracted = getExtract(node, side);
      if (!extracted.ok) {
        recordMissing({
          nodeId: node.id,
          entryId: node.id,
          path: node.path,
          side,
          kind: info.kind,
          reason: extracted.reason,
          missingDetail: extracted.missingDetail,
        });
        continue;
      }

      const callSites = [];
      let truncatedSitesCount = 0;
      const viaSet = new Set();

      for (const rec of outgoingBySide[side].get(nodeId) || []) {
        if (!relevantNodesBySide[side].has(rec.to)) continue;
        truncatedSitesCount += rec.truncatedSitesCount;
        for (const site of rec.sites) {
          for (const vp of site.viaPaths) viaSet.add(vp);
          callSites.push({
            to: rec.to,
            kind: rec.kind,
            siteIndex: site.siteIndex,
            line: site.line,
            expr: site.expr,
            invocation: site.invocation,
            awaited: Boolean(site.awaited),
            guard: site.guard || '',
            viaPaths: [...site.viaPaths],
          });
        }
      }

      if (info.kind === 'callee') {
        for (const rec of incomingBySide[side].get(nodeId) || []) {
          if (!relevantNodesBySide[side].has(rec.from)) continue;
          for (const site of rec.sites) {
            for (const vp of site.viaPaths) viaSet.add(vp);
          }
        }
      }

      callSites.sort((a, b) => a.line - b.line || a.siteIndex - b.siteIndex || a.to.localeCompare(b.to));
      const guards = dedupeStrings(callSites.map((s) => s.guard).filter(Boolean));
      const viaPaths = [...viaSet].sort();
      const snippetId = makeSnippetId(node.id, side, extracted.span);
      const requirementIds = [...(reqIdsBySideNode[side].get(nodeId) || [])].sort();
      const nodeReasons = new Set(reasonsBySide[side].get(nodeId) || []);
      if (requirementIds.length > 0) nodeReasons.add('task_criterion');

      candidates.push({
        snippetId,
        entryId: node.id,
        nodeId: node.id,
        name: node.name,
        path: node.path,
        nodeKind: node.kind,
        kind: info.kind,
        test: Boolean(node.test),
        side,
        state: node.state,
        rewired: Boolean(node.rewired),
        canMergeSides: canMergeTwoSides(node),
        span: extracted.span,
        sourceVersion: sourceVersions[side],
        contentHash: extracted.contentHash,
        lines: extracted.lines,
        reasons: [...nodeReasons].sort(),
        requirementIds,
        entryIds: impactIdsFor(nodeId, side),
        hop: info.hop,
        callSites,
        guards,
        viaPaths,
        truncatedSitesCount,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      a.hop - b.hop ||
      a.path.localeCompare(b.path) ||
      a.nodeId.localeCompare(b.nodeId) ||
      a.side.localeCompare(b.side),
  );
  missing.sort(
    (a, b) =>
      String(a.nodeId).localeCompare(String(b.nodeId)) ||
      String(a.side).localeCompare(String(b.side)) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  excluded.sort(
    (a, b) =>
      String(a.path).localeCompare(String(b.path)) ||
      String(a.scope).localeCompare(String(b.scope)) ||
      String(a.side || '').localeCompare(String(b.side || '')) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  provenanceIssues.sort(
    (a, b) =>
      String(a.code).localeCompare(String(b.code)) ||
      String(a.from).localeCompare(String(b.from)) ||
      String(a.to).localeCompare(String(b.to)) ||
      String(a.side).localeCompare(String(b.side)) ||
      (a.siteIndex ?? -1) - (b.siteIndex ?? -1),
  );

  // Separate upstream entry points (caller/test) from supporting snippets (callee/type).
  const entryMap = new Map();
  const supportingMap = new Map();
  let entrySnippets = 0;
  let supportingSnippets = 0;

  for (const c of candidates) {
    if (c.kind === 'caller' || c.kind === 'test') {
      entrySnippets++;
      if (!entryMap.has(c.entryId)) {
        entryMap.set(c.entryId, {
          entryId: c.entryId,
          nodeId: c.nodeId,
          name: c.name,
          path: c.path,
          kind: c.test ? 'test' : 'product',
          test: c.test,
          roles: new Set(),
          sides: new Set(),
          snippetIds: [],
        });
      }
      const entry = entryMap.get(c.entryId);
      entry.roles.add(c.kind);
      entry.sides.add(c.side);
      entry.snippetIds.push(c.snippetId);
    } else {
      supportingSnippets++;
      if (!supportingMap.has(c.nodeId)) {
        supportingMap.set(c.nodeId, {
          nodeId: c.nodeId,
          name: c.name,
          path: c.path,
          roles: new Set(),
          sides: new Set(),
          snippetIds: [],
        });
      }
      const sup = supportingMap.get(c.nodeId);
      sup.roles.add(c.kind);
      sup.sides.add(c.side);
      sup.snippetIds.push(c.snippetId);
    }
  }

  const entries = [...entryMap.values()]
    .map((e) => ({
      entryId: e.entryId,
      nodeId: e.nodeId,
      name: e.name,
      path: e.path,
      kind: e.kind,
      test: e.test,
      roles: [...e.roles].sort(),
      sides: [...e.sides].sort(),
      snippetIds: e.snippetIds,
    }))
    .sort((a, b) => a.entryId.localeCompare(b.entryId));

  const supporting = [...supportingMap.values()]
    .map((s) => ({
      nodeId: s.nodeId,
      name: s.name,
      path: s.path,
      roles: [...s.roles].sort(),
      sides: [...s.sides].sort(),
      snippetIds: s.snippetIds,
    }))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  const supportingByKind = { callee: 0, type: 0 };
  for (const s of supporting) {
    if (s.roles.includes('callee')) supportingByKind.callee++;
    if (s.roles.includes('type')) supportingByKind.type++;
  }

  const taskLinks = criteriaMeta.map((cm) => ({
    requirementId: cm.requirementId,
    text: cm.text,
    matchedNodeIds: [...cm.directNodes].sort(),
    candidateSnippetIds: candidates
      .filter((c) => c.requirementIds.includes(cm.requirementId))
      .map((c) => c.snippetId),
  }));

  const excludedPathList = dedupeStrings(excluded.map((e) => e.path)).sort();

  return {
    contextSchema: CONTEXT_SCHEMA,
    plannerVersion: PLANNER_VERSION,
    localOnly: true,
    selection: {
      changedPaths: selectedChangedPaths,
      excludedPaths: normalizedExcluded,
      excludedChangedPaths,
      trustedRulesSource,
      maxSitesPerEdge,
    },
    sourceVersions,
    candidates,
    entries,
    supporting,
    taskLinks,
    missing,
    excluded,
    provenanceIssues,
    summary: {
      entries: {
        unit: 'unique_entry_id',
        product: { discovered: entries.filter((e) => !e.test).length },
        test: { discovered: entries.filter((e) => e.test).length },
      },
      supporting: {
        unit: 'unique_node_id',
        discovered: supporting.length,
        byKind: supportingByKind,
      },
      snippets: {
        unit: 'node_side_span_snippet_id',
        discovered: candidates.length,
        entrySnippets,
        supportingSnippets,
        byKind: countBy(candidates, (c) => c.kind),
        bySide: countBy(candidates, (c) => c.side),
      },
      taskLinks: {
        total: taskLinks.length,
        linked: taskLinks.filter((t) => t.matchedNodeIds.length > 0 || t.candidateSnippetIds.length > 0).length,
      },
      missing: {
        total: missing.length,
        byDetail: countBy(missing, (m) => m.missingDetail),
      },
      excluded: {
        total: excluded.length,
        paths: excludedPathList,
        barrelSites: excludedBarrelSites,
      },
      provenance: {
        issues: provenanceIssues.length,
        byCode: countBy(provenanceIssues, (p) => p.code),
      },
    },
  };
}

export {
  DEFAULT_LIMITS,
  DELIVERY_STATUSES,
  EXCLUSION_REASONS,
  PLAN_STATUSES,
  SNIPPET_STATUSES,
  computeTaskVersion,
  planReview,
} from './plan.mjs';
