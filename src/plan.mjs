import { ignored } from './analyze.mjs';
import { instructions } from './ai.mjs';
import { taskLines } from './shared.mjs';
import {
  CONTEXT_SCHEMA,
  PLANNER_VERSION,
  collectContext,
  contentHash,
  extractSpanSource,
  makeSnippetId,
} from './context.mjs';

export const EXCLUSION_REASONS = Object.freeze([
  'not_approved',
  'excluded_path',
  'missing_source',
  'budget_exceeded',
  'outside_selection',
]);

export const PLAN_STATUSES = Object.freeze(['ready', 'blocked']);

export const SNIPPET_STATUSES = Object.freeze(['planned', 'omitted', 'blocked']);

export const DELIVERY_STATUSES = Object.freeze([
  'not_sent',
  'cancelled_before_send',
  'aborted_in_flight',
  'transport_unknown',
  'sent_no_valid_result',
  'completed_valid',
  'copied_manual',
  'imported_manual',
  'unknown_legacy',
]);

export const DEFAULT_LIMITS = Object.freeze({
  maxPacketChars: 20000,
  maxPayloadBytes: 44000,
  maxRequests: 5,
});

const MAX_REQUIREMENTS_CHARS = 6000;
const SENTINEL_PART = 99999;
const SENTINEL_SPLIT = 9999;
const UNTRUSTED_RULE_SOURCES = new Set(['head', 'pr-head', 'pr_head', 'pr/head', 'untrusted']);
const KIND_PRIORITY = Object.freeze({ caller: 0, callee: 1, type: 2, test: 3 });

function cmpStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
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

function toNumberedLines(text) {
  if (typeof text !== 'string' || !text) return [];
  const arr = text.replace(/\r\n?/g, '\n').split('\n');
  if (arr.at(-1) === '') arr.pop();
  return arr.map((line, idx) => [idx + 1, line]);
}

function sanitizeTrustedRulesSource(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (UNTRUSTED_RULE_SOURCES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function spansEqual(aSpan, bSpan) {
  if (!aSpan || typeof aSpan !== 'object' || !bSpan || typeof bSpan !== 'object') return false;
  const aStartCol = aSpan.startCol ?? null;
  const aEndCol = aSpan.endCol ?? null;
  const bStartCol = bSpan.startCol ?? null;
  const bEndCol = bSpan.endCol ?? null;
  const aMode = aSpan.excerptMode ?? 'node_code';
  const bMode = bSpan.excerptMode ?? 'node_code';
  return (
    aSpan.startLine === bSpan.startLine &&
    aSpan.endLine === bSpan.endLine &&
    aStartCol === bStartCol &&
    aEndCol === bEndCol &&
    aMode === bMode
  );
}

function normalizeRequestedSpans(rawSpans) {
  const byNodeSide = new Map();
  const extraRequests = [];
  if (!Array.isArray(rawSpans)) return { byNodeSide, extraRequests };
  for (const entry of rawSpans) {
    if (!entry || typeof entry !== 'object') continue;
    const nodeId = typeof entry.nodeId === 'string' ? entry.nodeId : '';
    const side = entry.side;
    const spanObj =
      entry.span && typeof entry.span === 'object'
        ? entry.span
        : {
            startLine: entry.startLine,
            endLine: entry.endLine,
            startCol: entry.startCol ?? null,
            endCol: entry.endCol ?? null,
            excerptMode: entry.excerptMode,
          };
    if (!nodeId) continue;
    const key = `${nodeId}\0${side}`;
    if (!byNodeSide.has(key)) byNodeSide.set(key, []);
    byNodeSide.get(key).push(spanObj);
    extraRequests.push({ nodeId, side, span: spanObj });
  }
  return { byNodeSide, extraRequests };
}

function diagnoseApprovalMismatch(approvedList, cand, currentTaskVersion) {
  const bySnippetId = approvedList.filter((a) => a && typeof a === 'object' && a.id === cand.snippetId);
  const byNodeSide = approvedList.filter(
    (a) => a && typeof a === 'object' && a.nodeId === cand.nodeId && a.side === cand.side,
  );
  const byNode = approvedList.filter((a) => a && typeof a === 'object' && a.nodeId === cand.nodeId);
  const pool = bySnippetId.length > 0 ? bySnippetId : byNodeSide.length > 0 ? byNodeSide : byNode;
  if (pool.length === 0) return 'no_matching_approval';

  const candNormPath = normalizePath(cand.path);
  let bestDetail = 'approval_mismatch';
  for (const a of pool) {
    const coreMatch =
      a.id === cand.snippetId &&
      a.nodeId === cand.nodeId &&
      normalizePath(a.path) === candNormPath &&
      a.side === cand.side &&
      spansEqual(a.span, cand.span) &&
      a.sourceVersion === cand.sourceVersion &&
      a.contentHash === cand.contentHash;
    if (coreMatch) {
      if (typeof a.taskVersion !== 'string' || !a.taskVersion.trim()) {
        return 'approval_task_version_missing';
      }
      if (a.taskVersion !== currentTaskVersion) {
        return 'approval_task_version_mismatch';
      }
    }
    if (a.id === cand.snippetId && a.contentHash !== cand.contentHash) {
      bestDetail = 'content_hash_mismatch';
    } else if (a.id === cand.snippetId && a.sourceVersion !== cand.sourceVersion) {
      bestDetail = 'source_version_mismatch';
    } else if (a.nodeId === cand.nodeId && a.side === cand.side && !spansEqual(a.span, cand.span)) {
      bestDetail = 'span_mismatch';
    } else if (a.nodeId === cand.nodeId && a.side !== cand.side) {
      bestDetail = 'side_mismatch';
    } else if (typeof a.taskVersion !== 'string' || !a.taskVersion.trim()) {
      bestDetail = 'approval_task_version_missing';
    } else if (a.taskVersion !== currentTaskVersion) {
      bestDetail = 'approval_task_version_mismatch';
    }
  }
  return bestDetail;
}

function matchesAll8Fields(a, cand, currentTaskVersion) {
  if (!a || typeof a !== 'object') return false;
  if (typeof a.taskVersion !== 'string' || !a.taskVersion.trim()) return false;
  return (
    a.id === cand.snippetId &&
    a.nodeId === cand.nodeId &&
    normalizePath(a.path) === normalizePath(cand.path) &&
    a.side === cand.side &&
    spansEqual(a.span, cand.span) &&
    a.sourceVersion === cand.sourceVersion &&
    a.contentHash === cand.contentHash &&
    a.taskVersion === currentTaskVersion
  );
}

function measurePacket(pkt) {
  const json = JSON.stringify(pkt);
  return {
    chars: json.length,
    bytes: Buffer.byteLength(json, 'utf8'),
  };
}

function fitsBudget(pkt, maxPacketChars, maxPayloadBytes) {
  const { chars, bytes } = measurePacket(pkt);
  return chars <= maxPacketChars && bytes <= maxPayloadBytes;
}

function createDraftPacket(requirements) {
  return {
    part: SENTINEL_PART,
    total: SENTINEL_PART,
    requirements,
    files: [],
    context: [],
  };
}

// Compute the full-text normalized task version (preserves Markdown headings and bullet prefixes).
export function computeTaskVersion(task) {
  const normalized = (typeof task === 'string' ? task : '').replace(/\r\n?/g, '\n');
  return 'task:' + contentHash(normalized);
}

function packItemsIntoPackets(requirements, fileEntries, contextUnits, maxPacketChars, maxPayloadBytes) {
  const emptyShell = createDraftPacket(requirements);
  if (!fitsBudget(emptyShell, maxPacketChars, maxPayloadBytes)) {
    return {
      ok: false,
      packets: [],
      oversizedItems: [{ kind: 'packet_shell', reason: 'packet_budget_exceeded' }],
      splitFiles: [],
      splitSnippets: [],
      unitPacketParts: new Map(),
      filePacketParts: new Map(),
    };
  }

  const packets = [];
  const oversizedItems = [];
  const splitFiles = [];
  const splitSnippets = [];
  const unitPacketParts = new Map();
  const filePacketParts = new Map();

  let current = createDraftPacket(requirements);
  const flushCurrent = () => {
    if (current.files.length > 0 || current.context.length > 0) {
      packets.push(current);
      current = createDraftPacket(requirements);
    }
  };

  const recordPart = (map, key, partNo) => {
    if (!map.has(key)) map.set(key, []);
    const arr = map.get(key);
    if (!arr.includes(partNo)) arr.push(partNo);
  };

  const canFitFileChunk = (pkt, chunk) => {
    pkt.files.push(chunk);
    const ok = fitsBudget(pkt, maxPacketChars, maxPayloadBytes);
    pkt.files.pop();
    return ok;
  };

  const canFitContextChunk = (pkt, chunk) => {
    pkt.context.push(chunk);
    const ok = fitsBudget(pkt, maxPacketChars, maxPayloadBytes);
    pkt.context.pop();
    return ok;
  };

  // Pack selected changed files first using strict allowlist { path, old, current } (+ split when needed).
  for (const file of fileEntries) {
    const whole = { path: file.path, old: file.old, current: file.current };
    if (canFitFileChunk(current, whole)) {
      current.files.push(whole);
      recordPart(filePacketParts, file.normalizedPath, packets.length + 1);
      continue;
    }

    flushCurrent();
    if (canFitFileChunk(current, whole)) {
      current.files.push(whole);
      recordPart(filePacketParts, file.normalizedPath, packets.length + 1);
      continue;
    }

    // File exceeds a single empty packet; split strictly on line boundaries.
    const maxLen = Math.max(file.old.length, file.current.length);
    const chunks = [];
    let start = 0;
    let oversized = false;
    while (start < maxLen) {
      const makeChunk = (end, includeOld = true, includeCurrent = true) => ({
        path: file.path,
        old: includeOld ? file.old.slice(start, end) : [],
        current: includeCurrent ? file.current.slice(start, end) : [],
        split: { chunkIndex: SENTINEL_SPLIT, chunkTotal: SENTINEL_SPLIT, parentPath: file.path },
      });

      // Binary search largest end in [start + 1, maxLen] that fits current packet.
      let lo = start + 1;
      let hi = maxLen;
      let bestEnd = 0;
      if (!canFitFileChunk(current, makeChunk(start + 1))) {
        if (current.files.length > 0 || current.context.length > 0) {
          flushCurrent();
        }
      }
      if (canFitFileChunk(current, makeChunk(start + 1))) {
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (canFitFileChunk(current, makeChunk(mid))) {
            bestEnd = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        const chunk = makeChunk(bestEnd);
        current.files.push(chunk);
        const partNo = packets.length + 1;
        recordPart(filePacketParts, file.normalizedPath, partNo);
        chunks.push({ chunk, partNo });
        start = bestEnd;
      } else {
        // Try separating old line and current line at `start` before declaring single line oversized.
        const oldRow = file.old[start];
        const curRow = file.current[start];
        let handled = false;
        if (oldRow && !curRow) {
          oversizedItems.push({ kind: 'file_line', path: file.path, side: 'old', line: oldRow[0] });
          oversized = true;
          break;
        }
        if (curRow && !oldRow) {
          oversizedItems.push({ kind: 'file_line', path: file.path, side: 'current', line: curRow[0] });
          oversized = true;
          break;
        }
        if (oldRow && curRow) {
          const oldOnly = makeChunk(start + 1, true, false);
          const curOnly = makeChunk(start + 1, false, true);
          if (
            canFitFileChunk(createDraftPacket(requirements), oldOnly) &&
            canFitFileChunk(createDraftPacket(requirements), curOnly)
          ) {
            if (!canFitFileChunk(current, oldOnly)) flushCurrent();
            current.files.push(oldOnly);
            const p1 = packets.length + 1;
            recordPart(filePacketParts, file.normalizedPath, p1);
            chunks.push({ chunk: oldOnly, partNo: p1 });

            flushCurrent();
            current.files.push(curOnly);
            const p2 = packets.length + 1;
            recordPart(filePacketParts, file.normalizedPath, p2);
            chunks.push({ chunk: curOnly, partNo: p2 });

            start++;
            handled = true;
          }
        }
        if (!handled) {
          oversizedItems.push({
            kind: 'file_line',
            path: file.path,
            line: oldRow?.[0] ?? curRow?.[0] ?? start + 1,
          });
          oversized = true;
          break;
        }
      }
    }
    if (oversized) {
      return {
        ok: false,
        packets: [],
        oversizedItems,
        splitFiles,
        splitSnippets,
        unitPacketParts,
        filePacketParts,
      };
    }
    for (let idx = 0; idx < chunks.length; idx++) {
      chunks[idx].chunk.split = {
        chunkIndex: idx + 1,
        chunkTotal: chunks.length,
        parentPath: file.path,
      };
    }
    splitFiles.push({
      path: file.path,
      chunkCount: chunks.length,
      parts: dedupeStrings(chunks.map((c) => c.partNo)),
    });
  }

  // Pack approved context units in deterministic order.
  for (const unit of contextUnits) {
    const whole = {
      id: unit.id,
      nodeId: unit.nodeId,
      kind: unit.kind,
      path: unit.path,
      side: unit.side,
      symbol: unit.symbol,
      span: unit.span,
      sourceRefs: unit.sourceRefs,
      lines: unit.lines,
    };
    if (canFitContextChunk(current, whole)) {
      current.context.push(whole);
      recordPart(unitPacketParts, unit.id, packets.length + 1);
      continue;
    }

    flushCurrent();
    if (canFitContextChunk(current, whole)) {
      current.context.push(whole);
      recordPart(unitPacketParts, unit.id, packets.length + 1);
      continue;
    }

    const allLines = unit.lines;
    const chunks = [];
    let start = 0;
    let oversized = false;
    while (start < allLines.length) {
      const makeChunk = (end) => ({
        id: unit.id,
        nodeId: unit.nodeId,
        kind: unit.kind,
        path: unit.path,
        side: unit.side,
        symbol: unit.symbol,
        span: unit.span,
        sourceRefs: unit.sourceRefs,
        lines: allLines.slice(start, end),
        split: { chunkIndex: SENTINEL_SPLIT, chunkTotal: SENTINEL_SPLIT, parentSnippetId: unit.id },
      });
      if (!canFitContextChunk(current, makeChunk(start + 1))) {
        if (current.files.length > 0 || current.context.length > 0) {
          flushCurrent();
        }
      }
      if (!canFitContextChunk(current, makeChunk(start + 1))) {
        oversizedItems.push({
          kind: 'snippet_line',
          snippetId: unit.id,
          path: unit.path,
          line: allLines[start]?.[0] ?? null,
        });
        oversized = true;
        break;
      }
      let lo = start + 1;
      let hi = allLines.length;
      let bestEnd = start + 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (canFitContextChunk(current, makeChunk(mid))) {
          bestEnd = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      const chunk = makeChunk(bestEnd);
      current.context.push(chunk);
      const partNo = packets.length + 1;
      recordPart(unitPacketParts, unit.id, partNo);
      chunks.push({ chunk, partNo });
      start = bestEnd;
    }
    if (oversized) {
      return {
        ok: false,
        packets: [],
        oversizedItems,
        splitFiles,
        splitSnippets,
        unitPacketParts,
        filePacketParts,
      };
    }
    for (let idx = 0; idx < chunks.length; idx++) {
      chunks[idx].chunk.split = {
        chunkIndex: idx + 1,
        chunkTotal: chunks.length,
        parentSnippetId: unit.id,
      };
    }
    splitSnippets.push({
      snippetId: unit.id,
      nodeId: unit.nodeId,
      path: unit.path,
      chunkCount: chunks.length,
      parts: dedupeStrings(chunks.map((c) => c.partNo)),
    });
  }

  flushCurrent();

  const total = packets.length;
  const finalPackets = packets.map((pkt, idx) => ({
    part: idx + 1,
    total,
    requirements: pkt.requirements,
    files: pkt.files,
    context: pkt.context,
  }));

  for (const pkt of finalPackets) {
    if (!fitsBudget(pkt, maxPacketChars, maxPayloadBytes)) {
      return {
        ok: false,
        packets: [],
        oversizedItems: [{ kind: 'packet_budget', part: pkt.part }],
        splitFiles,
        splitSnippets,
        unitPacketParts,
        filePacketParts,
      };
    }
  }

  return {
    ok: true,
    packets: finalPackets,
    oversizedItems,
    splitFiles,
    splitSnippets,
    unitPacketParts,
    filePacketParts,
  };
}

function aggregateByKey(items, keyField, planStatus, extraBuilder) {
  const groups = new Map();
  for (const item of items) {
    const k = item[keyField];
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  const records = [];
  const counts = { discovered: groups.size, planned: 0, omitted: 0, blocked: 0 };
  for (const [key, group] of [...groups.entries()].sort((a, b) => cmpStr(a[0], b[0]))) {
    const hasPlanned = planStatus === 'ready' && group.some((i) => i.planStatus === 'planned');
    const hasBlocked = group.some((i) => i.planStatus === 'blocked');
    const status = hasPlanned ? 'planned' : hasBlocked ? 'blocked' : 'omitted';
    counts[status]++;
    records.push({
      [keyField]: key,
      ...extraBuilder(group),
      planStatus: status,
      plannedSnippets: group.filter((i) => i.planStatus === 'planned').map((i) => i.id),
      omittedSides: group
        .filter((i) => i.planStatus === 'omitted')
        .map((i) => ({ side: i.side, snippetId: i.id, reason: i.reason })),
      omittedSnippets: group
        .filter((i) => i.planStatus === 'omitted')
        .map((i) => ({ snippetId: i.id, reason: i.reason })),
      blockedSnippets: group
        .filter((i) => i.planStatus === 'blocked')
        .map((i) => ({ snippetId: i.id, reason: i.reason })),
    });
  }
  return { records, counts };
}

// Local-only two-phase permission, deterministic packet packing, and B08 budget gate.
export function planReview(report, task, selection = {}, limits = {}) {
  const sel = selection && typeof selection === 'object' ? selection : {};
  const limInvalidType = limits !== undefined && (limits === null || typeof limits !== 'object');
  const lim = limits && typeof limits === 'object' ? limits : {};

  const currentTaskVersion = computeTaskVersion(task);
  const requirements = typeof task === 'string' ? taskLines(task) : [];
  const taskBlockReason =
    typeof task !== 'string' || requirements.length === 0
      ? 'invalid_task'
      : JSON.stringify(requirements).length > MAX_REQUIREMENTS_CHARS
        ? 'task_too_long'
        : null;

  const maxPacketChars =
    lim.maxPacketChars === undefined ? DEFAULT_LIMITS.maxPacketChars : lim.maxPacketChars;
  const maxPayloadBytes =
    lim.maxPayloadBytes === undefined ? DEFAULT_LIMITS.maxPayloadBytes : lim.maxPayloadBytes;
  const maxRequests = lim.maxRequests === undefined ? DEFAULT_LIMITS.maxRequests : lim.maxRequests;
  const limitsValid =
    !limInvalidType &&
    Number.isSafeInteger(maxPacketChars) &&
    maxPacketChars > 0 &&
    Number.isSafeInteger(maxPayloadBytes) &&
    maxPayloadBytes > 0 &&
    Number.isSafeInteger(maxRequests) &&
    maxRequests > 0;
  const limitsBlockReason = limitsValid ? null : 'invalid_limits';

  // Phase 1: Permission, selection, and source filtering (immutable before budget check).
  const excludedPathsRaw = Array.isArray(sel.excludedPaths) ? sel.excludedPaths : [];
  const normalizedExcluded = dedupeStrings(excludedPathsRaw.map(normalizePath).filter(Boolean)).sort(cmpStr);
  const excludedSet = new Set(normalizedExcluded);

  const hasExplicitChangedPaths = Array.isArray(sel.changedPaths);
  const requestedChanged = hasExplicitChangedPaths
    ? dedupeStrings(sel.changedPaths.map(normalizePath).filter(Boolean))
    : [];
  const selectedChangedPaths = requestedChanged.filter((p) => !isPathExcluded(p, excludedSet)).sort(cmpStr);
  const excludedChangedPaths = requestedChanged.filter((p) => isPathExcluded(p, excludedSet)).sort(cmpStr);
  const selectedChangedSet = new Set(selectedChangedPaths);

  const reportFiles = Array.isArray(report?.files) ? report.files : [];
  const reportFilesByPath = new Map();
  for (const rf of reportFiles) {
    const np = normalizePath(rf?.path);
    if (!np) continue;
    if (!reportFilesByPath.has(np)) reportFilesByPath.set(np, []);
    reportFilesByPath.get(np).push(rf);
  }
  const ambiguousFilePaths = new Set();
  for (const [np, entries] of reportFilesByPath) {
    if (entries.length > 1) ambiguousFilePaths.add(np);
  }

  const deselectedChangedPaths = [...reportFilesByPath.keys()]
    .filter((p) => !isPathExcluded(p, excludedSet) && !selectedChangedSet.has(p))
    .sort(cmpStr);
  const deselectedChangedSet = new Set(deselectedChangedPaths);

  const manifestFilesPhase1 = [];
  const selectedFileEntries = [];
  let ambiguousSelectionBlockReason = null;
  for (const p of dedupeStrings([...reportFilesByPath.keys(), ...requestedChanged]).sort(cmpStr)) {
    if (isPathExcluded(p, excludedSet)) {
      manifestFilesPhase1.push({
        path: p,
        planStatus: 'omitted',
        reason: 'excluded_path',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    if (deselectedChangedSet.has(p)) {
      manifestFilesPhase1.push({
        path: p,
        planStatus: 'omitted',
        reason: 'outside_selection',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    if (ambiguousFilePaths.has(p)) {
      ambiguousSelectionBlockReason = 'ambiguous_path';
      manifestFilesPhase1.push({
        path: p,
        planStatus: 'omitted',
        reason: 'missing_source',
        missingDetail: 'skipped_by_analyzer',
        ambiguousPath: true,
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    const entries = reportFilesByPath.get(p);
    const rf = entries && entries.length === 1 ? entries[0] : null;
    if (!rf) {
      manifestFilesPhase1.push({
        path: p,
        planStatus: 'omitted',
        reason: 'missing_source',
        missingDetail: 'skipped_by_analyzer',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    const oldLines = toNumberedLines(rf.old);
    const currentLines = toNumberedLines(rf.current);
    if (oldLines.length === 0 && currentLines.length === 0) {
      manifestFilesPhase1.push({
        path: p,
        planStatus: 'omitted',
        reason: 'missing_source',
        missingDetail: 'skipped_by_analyzer',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    selectedFileEntries.push({
      path: rf.path,
      normalizedPath: p,
      old: oldLines,
      current: currentLines,
    });
    manifestFilesPhase1.push({
      path: p,
      planStatus: 'pending_phase2',
      packetParts: [],
      deliveryStatus: 'not_sent',
    });
  }

  const selectionBlockReason =
    !hasExplicitChangedPaths || selectedChangedPaths.length === 0 || selectedFileEntries.length === 0
      ? 'empty_selection'
      : null;

  const trustedRulesSource = sanitizeTrustedRulesSource(sel.trustedRulesSource);
  const collectorTask = typeof task === 'string' ? task : '';
  const collected = collectContext(report, {
    changedPaths: selectedChangedPaths,
    excludedPaths: normalizedExcluded,
    trustedRulesSource,
    maxSitesPerEdge: sel.maxSitesPerEdge,
    task: collectorTask,
    taskLinks: sel.taskLinks,
  });

  // Identify any candidate reachable only through deselectedChangedPaths (e.g. callerOfB -> B -> A).
  let cleanKeys = null;
  if (deselectedChangedPaths.length > 0) {
    const cleanCollected = collectContext(report, {
      changedPaths: selectedChangedPaths,
      excludedPaths: [...normalizedExcluded, ...deselectedChangedPaths],
      trustedRulesSource,
      maxSitesPerEdge: sel.maxSitesPerEdge,
      task: collectorTask,
      taskLinks: sel.taskLinks,
    });
    cleanKeys = new Set(cleanCollected.candidates.map((c) => `${c.nodeId}\0${c.side}`));
  }

  const nodes = Array.isArray(report?.nodes) ? report.nodes : [];
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const { byNodeSide: reqSpansByNodeSide, extraRequests } = normalizeRequestedSpans(sel.requestedSpans);

  const expandedCandidates = [];
  const phase1Items = [];
  const seenItemIds = new Set();
  const addPhase1Item = (item) => {
    if (!item || !item.id || seenItemIds.has(item.id)) return;
    seenItemIds.add(item.id);
    phase1Items.push(item);
  };

  const handledNodeSides = new Set();
  for (const cand of collected.candidates) {
    const nsKey = `${cand.nodeId}\0${cand.side}`;
    handledNodeSides.add(nsKey);
    const normPath = normalizePath(cand.path);
    if (ambiguousFilePaths.has(normPath)) {
      addPhase1Item({
        id: cand.snippetId,
        entryId: cand.entryId,
        nodeId: cand.nodeId,
        path: cand.path,
        side: cand.side,
        kind: cand.kind,
        test: Boolean(cand.test),
        span: cand.span,
        sourceVersion: cand.sourceVersion,
        contentHash: cand.contentHash,
        planStatus: 'omitted',
        reason: 'missing_source',
        missingDetail: 'skipped_by_analyzer',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    const isOutsideSelection =
      deselectedChangedSet.has(normPath) || (cleanKeys !== null && !cleanKeys.has(nsKey));

    const scopeCallSites = (span) => {
      const scoped = (cand.callSites || [])
        .filter((s) => Number.isSafeInteger(s.line) && s.line >= span.startLine && s.line <= span.endLine)
        .map((s) => ({ ...s, side: cand.side }));
      return {
        callSites: scoped,
        guards: dedupeStrings(scoped.map((s) => s.guard).filter(Boolean)),
      };
    };

    const spanList = reqSpansByNodeSide.get(nsKey);
    if (spanList && spanList.length > 0 && !isOutsideSelection) {
      const reportNode = nodesById.get(cand.nodeId);
      const seenSpanIds = new Set();
      for (const spanSpec of spanList) {
        const ext = extractSpanSource(reportNode, cand.side, spanSpec);
        if (!ext.ok) {
          const colSuffix =
            spanSpec?.startCol != null || spanSpec?.endCol != null
              ? `:C${spanSpec?.startCol ?? 'x'}-C${spanSpec?.endCol ?? 'x'}`
              : '';
          addPhase1Item({
            id: `${cand.nodeId}#${cand.side}:L${spanSpec?.startLine ?? 'x'}-L${spanSpec?.endLine ?? 'x'}${colSuffix}:missing`,
            entryId: cand.entryId,
            nodeId: cand.nodeId,
            path: cand.path,
            side: cand.side,
            kind: cand.kind,
            test: Boolean(cand.test),
            span: null,
            sourceVersion: cand.sourceVersion,
            contentHash: null,
            planStatus: 'omitted',
            reason: ext.reason,
            missingDetail: ext.missingDetail,
            packetParts: [],
            deliveryStatus: 'not_sent',
          });
          continue;
        }
        const sid = makeSnippetId(cand.nodeId, cand.side, ext.span);
        if (seenSpanIds.has(sid)) continue;
        seenSpanIds.add(sid);
        expandedCandidates.push({
          ...cand,
          snippetId: sid,
          span: ext.span,
          lines: ext.lines,
          contentHash: ext.contentHash,
          ...scopeCallSites(ext.span),
          isOutsideSelection: false,
        });
      }
      continue;
    }

    expandedCandidates.push({
      ...cand,
      ...scopeCallSites(cand.span),
      isOutsideSelection,
    });
  }

  // Handle requestedSpans targeting nodes absent from collected.candidates (no fallback).
  for (const req of extraRequests) {
    const nsKey = `${req.nodeId}\0${req.side}`;
    if (handledNodeSides.has(nsKey)) continue;
    const node = nodesById.get(req.nodeId);
    if (node) {
      const np = normalizePath(node.path);
      if (isPathExcluded(np, excludedSet)) {
        addPhase1Item({
          id: `excluded:${np}#${req.side}`,
          entryId: `excluded:${np}`,
          nodeId: null,
          path: np,
          side: req.side === 'old' || req.side === 'current' ? req.side : null,
          kind: 'excluded',
          test: false,
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: 'excluded_path',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
        continue;
      }
      if (deselectedChangedSet.has(np) || selectedChangedSet.has(np)) {
        addPhase1Item({
          id: `${req.nodeId}#${req.side}:L${req.span?.startLine ?? 'x'}-L${req.span?.endLine ?? 'x'}`,
          entryId: req.nodeId,
          nodeId: req.nodeId,
          path: node.path,
          side: req.side,
          kind: node.test ? 'test' : 'caller',
          test: Boolean(node.test),
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: 'outside_selection',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
        continue;
      }
      const ext = extractSpanSource(node, req.side, req.span);
      if (!ext.ok) {
        addPhase1Item({
          id: `${req.nodeId}#${req.side}:missing:${ext.missingDetail}`,
          entryId: req.nodeId,
          nodeId: req.nodeId,
          path: node.path,
          side: req.side,
          kind: node.test ? 'test' : 'caller',
          test: Boolean(node.test),
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: ext.reason,
          missingDetail: ext.missingDetail,
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
      } else {
        addPhase1Item({
          id: makeSnippetId(req.nodeId, req.side, ext.span),
          entryId: req.nodeId,
          nodeId: req.nodeId,
          path: node.path,
          side: req.side,
          kind: node.test ? 'test' : 'caller',
          test: Boolean(node.test),
          span: ext.span,
          sourceVersion: collected.sourceVersions[req.side] ?? null,
          contentHash: ext.contentHash,
          planStatus: 'omitted',
          reason: 'outside_selection',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
      }
    } else {
      const inferredPath = req.nodeId.includes('::') ? normalizePath(req.nodeId.split('::')[0]) : '';
      if (inferredPath && isPathExcluded(inferredPath, excludedSet)) {
        addPhase1Item({
          id: `excluded:${inferredPath}#${req.side}`,
          entryId: `excluded:${inferredPath}`,
          nodeId: null,
          path: inferredPath,
          side: req.side === 'old' || req.side === 'current' ? req.side : null,
          kind: 'excluded',
          test: false,
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: 'excluded_path',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
      } else if (inferredPath && deselectedChangedSet.has(inferredPath)) {
        addPhase1Item({
          id: `${req.nodeId}#${req.side}:outside_selection`,
          entryId: req.nodeId,
          nodeId: req.nodeId,
          path: inferredPath,
          side: req.side,
          kind: 'caller',
          test: false,
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: 'outside_selection',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
      } else {
        addPhase1Item({
          id: `${req.nodeId}#${req.side}:missing:not_in_report_nodes`,
          entryId: req.nodeId,
          nodeId: req.nodeId,
          path: inferredPath || null,
          side: req.side,
          kind: 'caller',
          test: false,
          span: null,
          sourceVersion: null,
          contentHash: null,
          planStatus: 'omitted',
          reason: 'missing_source',
          missingDetail: 'not_in_report_nodes',
          packetParts: [],
          deliveryStatus: 'not_sent',
        });
      }
    }
  }

  // Record missing sources and node-level exclusions from collectContext (localOnly, never leaked).
  for (const m of collected.missing) {
    const mPath = normalizePath(m.path);
    if (mPath && deselectedChangedSet.has(mPath)) {
      addPhase1Item({
        id: `${m.nodeId}#${m.side}:outside_selection`,
        entryId: m.entryId || m.nodeId,
        nodeId: m.nodeId,
        path: m.path,
        side: m.side,
        kind: m.kind || 'caller',
        test: m.kind === 'test',
        span: null,
        sourceVersion: null,
        contentHash: null,
        planStatus: 'omitted',
        reason: 'outside_selection',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }
    addPhase1Item({
      id: `${m.nodeId}#${m.side}:missing:${m.missingDetail}`,
      entryId: m.entryId || m.nodeId,
      nodeId: m.nodeId,
      path: m.path,
      side: m.side,
      kind: m.kind || 'caller',
      test: m.kind === 'test',
      span: null,
      sourceVersion: null,
      contentHash: null,
      planStatus: 'omitted',
      reason: 'missing_source',
      missingDetail: m.missingDetail,
      packetParts: [],
      deliveryStatus: 'not_sent',
    });
  }

  for (const e of collected.excluded) {
    if (e.scope !== 'node') continue;
    const ep = normalizePath(e.path);
    addPhase1Item({
      id: `excluded:${ep}#${e.side || 'any'}`,
      entryId: `excluded:${ep}`,
      nodeId: null,
      path: ep,
      side: e.side ?? null,
      kind: 'excluded',
      test: false,
      span: null,
      sourceVersion: null,
      contentHash: null,
      planStatus: 'omitted',
      reason: 'excluded_path',
      packetParts: [],
      deliveryStatus: 'not_sent',
    });
  }

  // Enforce 8-field fail-closed approval including mandatory per-item approved.taskVersion.
  const approvedContextsRaw = Array.isArray(sel.approvedContexts) ? sel.approvedContexts : [];
  const selectionTaskVersionMismatch =
    sel.taskVersion !== undefined &&
    sel.taskVersion !== null &&
    (typeof sel.taskVersion !== 'string' || sel.taskVersion !== currentTaskVersion);

  const matchedApprovalIndices = new Set();
  const approvedSnippets = [];

  for (const cand of expandedCandidates) {
    if (cand.isOutsideSelection) {
      addPhase1Item({
        id: cand.snippetId,
        entryId: cand.entryId,
        nodeId: cand.nodeId,
        path: cand.path,
        side: cand.side,
        kind: cand.kind,
        test: Boolean(cand.test),
        span: cand.span,
        sourceVersion: cand.sourceVersion,
        contentHash: cand.contentHash,
        planStatus: 'omitted',
        reason: 'outside_selection',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }

    if (selectionTaskVersionMismatch) {
      addPhase1Item({
        id: cand.snippetId,
        entryId: cand.entryId,
        nodeId: cand.nodeId,
        path: cand.path,
        side: cand.side,
        kind: cand.kind,
        test: Boolean(cand.test),
        span: cand.span,
        sourceVersion: cand.sourceVersion,
        contentHash: cand.contentHash,
        planStatus: 'omitted',
        reason: 'not_approved',
        approvalDetail: 'selection_task_version_mismatch',
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }

    const matchIdx = approvedContextsRaw.findIndex((a) => matchesAll8Fields(a, cand, currentTaskVersion));
    if (matchIdx === -1) {
      addPhase1Item({
        id: cand.snippetId,
        entryId: cand.entryId,
        nodeId: cand.nodeId,
        path: cand.path,
        side: cand.side,
        kind: cand.kind,
        test: Boolean(cand.test),
        span: cand.span,
        sourceVersion: cand.sourceVersion,
        contentHash: cand.contentHash,
        planStatus: 'omitted',
        reason: 'not_approved',
        approvalDetail: diagnoseApprovalMismatch(approvedContextsRaw, cand, currentTaskVersion),
        packetParts: [],
        deliveryStatus: 'not_sent',
      });
      continue;
    }

    matchedApprovalIndices.add(matchIdx);
    const item = {
      id: cand.snippetId,
      entryId: cand.entryId,
      nodeId: cand.nodeId,
      path: cand.path,
      side: cand.side,
      kind: cand.kind,
      test: Boolean(cand.test),
      span: cand.span,
      sourceVersion: cand.sourceVersion,
      contentHash: cand.contentHash,
      planStatus: 'pending_phase2',
      packetParts: [],
      deliveryStatus: 'not_sent',
    };
    addPhase1Item(item);
    approvedSnippets.push({ cand, item });
  }

  // Record unmatched approval items (e.g. stale approvals for excluded or deselected paths).
  const rejectedApprovals = [];
  for (let i = 0; i < approvedContextsRaw.length; i++) {
    if (matchedApprovalIndices.has(i)) continue;
    const a = approvedContextsRaw[i];
    if (!a || typeof a !== 'object') continue;
    const aPath = normalizePath(
      a.path || (typeof a.nodeId === 'string' && a.nodeId.includes('::') ? a.nodeId.split('::')[0] : ''),
    );
    if (aPath && isPathExcluded(aPath, excludedSet)) {
      rejectedApprovals.push({
        id: null,
        nodeId: null,
        path: aPath,
        side: a.side ?? null,
        reason: 'excluded_path',
      });
    } else if (aPath && deselectedChangedSet.has(aPath)) {
      rejectedApprovals.push({
        id: a.id ?? null,
        nodeId: a.nodeId ?? null,
        path: aPath,
        side: a.side ?? null,
        reason: 'outside_selection',
      });
    } else {
      rejectedApprovals.push({
        id: a.id ?? null,
        nodeId: a.nodeId ?? null,
        path: aPath || null,
        side: a.side ?? null,
        reason: 'not_approved',
      });
    }
  }
  rejectedApprovals.sort(
    (a, b) =>
      cmpStr(a.path, b.path) || cmpStr(a.nodeId, b.nodeId) || cmpStr(a.id, b.id) || cmpStr(a.side, b.side),
  );

  // Merge unchanged two-side snippets only when all 4 conditions hold.
  const mergeGroups = new Map();
  for (const entry of approvedSnippets) {
    const s = entry.cand.span;
    const key = `${entry.cand.nodeId}\0${s.startLine}\0${s.endLine}\0${s.startCol ?? ''}\0${s.endCol ?? ''}\0${s.excerptMode}`;
    if (!mergeGroups.has(key)) mergeGroups.set(key, []);
    mergeGroups.get(key).push(entry);
  }

  const contextUnits = [];
  for (const group of mergeGroups.values()) {
    const oldEntry = group.find((e) => e.cand.side === 'old');
    const curEntry = group.find((e) => e.cand.side === 'current');
    const canMerge =
      group.length === 2 &&
      oldEntry &&
      curEntry &&
      oldEntry.cand.contentHash === curEntry.cand.contentHash &&
      oldEntry.cand.rewired !== true &&
      curEntry.cand.rewired !== true;

    if (canMerge) {
      const cur = curEntry.cand;
      const old = oldEntry.cand;
      const colSuffix =
        Number.isSafeInteger(cur.span.startCol) && Number.isSafeInteger(cur.span.endCol)
          ? `:C${cur.span.startCol}-C${cur.span.endCol}`
          : '';
      contextUnits.push({
        id: `${cur.nodeId}#both:L${cur.span.startLine}-L${cur.span.endLine}${colSuffix}`,
        nodeId: cur.nodeId,
        kind: cur.kind,
        path: cur.path,
        side: 'both',
        symbol: cur.name,
        span: { ...cur.span },
        sourceRefs: [
          {
            snippetId: old.snippetId,
            side: 'old',
            sourceVersion: old.sourceVersion,
            contentHash: old.contentHash,
          },
          {
            snippetId: cur.snippetId,
            side: 'current',
            sourceVersion: cur.sourceVersion,
            contentHash: cur.contentHash,
          },
        ],
        lines: cur.lines.map(([ln, txt]) => [ln, txt]),
        hop: Math.min(old.hop, cur.hop),
        hasTaskCriterion:
          old.reasons.includes('task_criterion') ||
          cur.reasons.includes('task_criterion') ||
          old.requirementIds.length > 0 ||
          cur.requirementIds.length > 0,
        callSites: [...old.callSites, ...cur.callSites],
        manifestItems: [oldEntry.item, curEntry.item],
      });
    } else {
      for (const entry of group) {
        const c = entry.cand;
        contextUnits.push({
          id: c.snippetId,
          nodeId: c.nodeId,
          kind: c.kind,
          path: c.path,
          side: c.side,
          symbol: c.name,
          span: { ...c.span },
          sourceRefs: [
            {
              snippetId: c.snippetId,
              side: c.side,
              sourceVersion: c.sourceVersion,
              contentHash: c.contentHash,
            },
          ],
          lines: c.lines.map(([ln, txt]) => [ln, txt]),
          hop: c.hop,
          hasTaskCriterion: c.reasons.includes('task_criterion') || c.requirementIds.length > 0,
          callSites: c.callSites,
          manifestItems: [entry.item],
        });
      }
    }
  }

  // Phase 2: Deterministic input-order-invariant sort, dual-limit packing, and B08 budget gate.
  selectedFileEntries.sort((a, b) => cmpStr(a.normalizedPath, b.normalizedPath));
  contextUnits.sort(
    (a, b) =>
      (a.hasTaskCriterion ? 0 : 1) - (b.hasTaskCriterion ? 0 : 1) ||
      a.hop - b.hop ||
      (KIND_PRIORITY[a.kind] ?? 99) - (KIND_PRIORITY[b.kind] ?? 99) ||
      cmpStr(a.path, b.path) ||
      cmpStr(a.nodeId, b.nodeId) ||
      a.span.startLine - b.span.startLine ||
      a.span.endLine - b.span.endLine ||
      cmpStr(a.side, b.side) ||
      cmpStr(a.id, b.id),
  );

  const canAttemptPack = !limitsBlockReason && !taskBlockReason && !selectionBlockReason;
  const packResult = canAttemptPack
    ? packItemsIntoPackets(requirements, selectedFileEntries, contextUnits, maxPacketChars, maxPayloadBytes)
    : {
        ok: true,
        packets: [],
        oversizedItems: [],
        splitFiles: [],
        splitSnippets: [],
        unitPacketParts: new Map(),
        filePacketParts: new Map(),
      };

  const builtPackets = packResult.ok ? packResult.packets : [];
  const requiredRequests = builtPackets.length;
  const hasOversizedItem = !packResult.ok;

  const blockReason =
    limitsBlockReason ||
    taskBlockReason ||
    ambiguousSelectionBlockReason ||
    selectionBlockReason ||
    (hasOversizedItem
      ? 'packet_budget_exceeded'
      : requiredRequests > maxRequests
        ? 'max_requests_exceeded'
        : null);

  const planStatus = blockReason ? 'blocked' : 'ready';
  const blockedBeforeNetwork = blockReason !== null;
  const finalPackets = blockedBeforeNetwork ? [] : builtPackets;
  const plannedRequests = finalPackets.length;

  // Finalize Phase 1 vs Phase 2 item statuses (B08: never reclassify Phase 1 omitted items as blocked).
  const finalManifestItems = phase1Items.map((item) => {
    if (item.planStatus !== 'pending_phase2') return item;
    if (blockedBeforeNetwork) {
      return {
        ...item,
        planStatus: 'blocked',
        reason: 'budget_exceeded',
        packetParts: [],
      };
    }
    return item;
  });

  if (!blockedBeforeNetwork) {
    for (const unit of contextUnits) {
      const parts = [...(packResult.unitPacketParts.get(unit.id) || [])].sort((a, b) => a - b);
      for (const item of unit.manifestItems) {
        const targetItem = finalManifestItems.find((m) => m.id === item.id);
        if (targetItem) {
          targetItem.planStatus = 'planned';
          targetItem.packetParts = parts;
        }
      }
    }
  }
  finalManifestItems.sort((a, b) => cmpStr(a.id, b.id));

  const finalManifestFiles = manifestFilesPhase1.map((f) => {
    if (f.planStatus !== 'pending_phase2') return f;
    if (blockedBeforeNetwork) {
      return {
        ...f,
        planStatus: 'blocked',
        reason: 'budget_exceeded',
        packetParts: [],
      };
    }
    return {
      ...f,
      planStatus: 'planned',
      packetParts: [...(packResult.filePacketParts.get(f.path) || [])].sort((a, b) => a - b),
    };
  });

  // Compute cross-packet dependencies for split files, split snippets, and call edges across packets.
  const crossPacketDependencies = [];
  if (!blockedBeforeNetwork && builtPackets.length > 1) {
    for (const sf of packResult.splitFiles) {
      if (sf.parts.length > 1) {
        crossPacketDependencies.push({
          type: 'split_file',
          path: sf.path,
          parts: sf.parts,
        });
      }
    }
    for (const ss of packResult.splitSnippets) {
      if (ss.parts.length > 1) {
        crossPacketDependencies.push({
          type: 'split_snippet',
          snippetId: ss.snippetId,
          nodeId: ss.nodeId,
          path: ss.path,
          parts: ss.parts,
        });
      }
    }
    const addToMapSet = (map, key, val) => {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(val);
    };
    const contextLineParts = new Map();
    const contextNodeParts = new Map();
    for (const pkt of builtPackets) {
      for (const ctx of pkt.context || []) {
        const ctxSides = ctx.side === 'both' ? ['old', 'current'] : [ctx.side];
        for (const s of ctxSides) {
          addToMapSet(contextNodeParts, `${ctx.nodeId}\0${s}`, pkt.part);
          for (const [lineNo] of ctx.lines || []) {
            addToMapSet(contextLineParts, `${ctx.nodeId}\0${s}\0${lineNo}`, pkt.part);
          }
        }
      }
    }
    const fileLineParts = new Map();
    const fileSideParts = new Map();
    for (const pkt of builtPackets) {
      for (const f of pkt.files || []) {
        const np = normalizePath(f.path);
        for (const s of ['old', 'current']) {
          if (Array.isArray(f[s]) && f[s].length > 0) {
            addToMapSet(fileSideParts, `${np}\0${s}`, pkt.part);
            for (const [lineNo] of f[s]) {
              addToMapSet(fileLineParts, `${np}\0${s}\0${lineNo}`, pkt.part);
            }
          }
        }
      }
    }
    const targetPartsFor = (toNodeId, side) => {
      const parts = new Set(contextNodeParts.get(`${toNodeId}\0${side}`) || []);
      const toNode = nodesById.get(toNodeId);
      if (toNode) {
        const np = normalizePath(toNode.path);
        const sideNode = toNode[side];
        if (sideNode && Number.isSafeInteger(sideNode.line) && typeof sideNode.code === 'string') {
          const lineCount = sideNode.code.replace(/\r\n/g, '\n').split('\n').length;
          let foundByLine = false;
          for (let ln = sideNode.line; ln < sideNode.line + lineCount; ln++) {
            const lp = fileLineParts.get(`${np}\0${side}\0${ln}`);
            if (lp) {
              for (const p of lp) parts.add(p);
              foundByLine = true;
            }
          }
          if (!foundByLine) {
            for (const p of fileSideParts.get(`${np}\0${side}`) || []) parts.add(p);
          }
        } else {
          for (const p of fileSideParts.get(`${np}\0${side}`) || []) parts.add(p);
        }
      }
      return [...parts].sort((a, b) => a - b);
    };

    const edgeDepBuckets = new Map();
    for (const unit of contextUnits) {
      for (const site of unit.callSites || []) {
        const siteSide = site.side || (unit.side === 'both' ? 'current' : unit.side);
        const siteFromParts = contextLineParts.get(`${unit.nodeId}\0${siteSide}\0${site.line}`);
        if (!siteFromParts || siteFromParts.size === 0) continue;
        const depKey = JSON.stringify([unit.nodeId, siteSide, site.to, site.kind]);
        if (!edgeDepBuckets.has(depKey)) {
          const toNode = nodesById.get(site.to);
          edgeDepBuckets.set(depKey, {
            fromNodeId: unit.nodeId,
            side: siteSide,
            toNodeId: site.to,
            toPath: toNode ? normalizePath(toNode.path) : null,
            kind: site.kind,
            fromParts: new Set(),
          });
        }
        const bucket = edgeDepBuckets.get(depKey);
        for (const p of siteFromParts) bucket.fromParts.add(p);
      }
    }
    for (const bucket of edgeDepBuckets.values()) {
      const fromParts = [...bucket.fromParts].sort((a, b) => a - b);
      const toParts = targetPartsFor(bucket.toNodeId, bucket.side);
      if (toParts.length === 0) continue;
      const allInSinglePacket = toParts.length === 1 && fromParts.every((p) => p === toParts[0]);
      if (!allInSinglePacket) {
        crossPacketDependencies.push({
          type: 'edge_across_packets',
          fromNodeId: bucket.fromNodeId,
          side: bucket.side,
          fromParts,
          toNodeId: bucket.toNodeId,
          toPath: bucket.toPath,
          toParts,
          kind: bucket.kind,
        });
      }
    }
  }
  crossPacketDependencies.sort(
    (a, b) =>
      cmpStr(a.type, b.type) ||
      cmpStr(a.path, b.path) ||
      cmpStr(a.fromNodeId, b.fromNodeId) ||
      cmpStr(a.side, b.side) ||
      cmpStr(a.toNodeId, b.toNodeId) ||
      cmpStr(a.kind, b.kind),
  );

  // Measure budget and tokenEstimate (B07).
  const instructionsChars = instructions.length;
  const instructionsBytes = Buffer.byteLength(instructions, 'utf8');
  const packetBudgets = builtPackets.map((pkt) => {
    const { chars, bytes } = measurePacket(pkt);
    return {
      part: pkt.part,
      chars,
      bytes,
      estimatedInputTokens: Math.ceil((chars + instructionsChars) / 4),
    };
  });
  const totalChars = packetBudgets.reduce((sum, p) => sum + p.chars, 0);
  const totalBytes = packetBudgets.reduce((sum, p) => sum + p.bytes, 0);
  const estimatedInputTokens = packetBudgets.reduce((sum, p) => sum + p.estimatedInputTokens, 0);

  const inputPerMillionUSD = lim.pricing?.inputPerMillionUSD;
  const hasPricing =
    typeof inputPerMillionUSD === 'number' && Number.isFinite(inputPerMillionUSD) && inputPerMillionUSD >= 0;
  const costUSD = hasPricing
    ? Number(((estimatedInputTokens / 1_000_000) * inputPerMillionUSD).toFixed(6))
    : null;
  const costStatus = hasPricing ? 'estimated' : 'unknown';

  const tokenEstimate = {
    method: 'heuristic_chars_div_4',
    estimatedInputTokens,
    isEstimate: true,
    costUSD,
    costStatus,
  };

  // Two-level manifest and summary aggregation (entryId-first for product/test, then nodeId for supporting).
  const productItems = finalManifestItems.filter((i) => i.kind === 'caller');
  const testItems = finalManifestItems.filter((i) => i.kind === 'test');
  const supportingItems = finalManifestItems.filter((i) => i.kind === 'callee' || i.kind === 'type');

  const productAgg = aggregateByKey(productItems, 'entryId', planStatus, () => ({ kind: 'product' }));
  const testAgg = aggregateByKey(testItems, 'entryId', planStatus, () => ({ kind: 'test' }));
  const supportingAgg = aggregateByKey(supportingItems, 'nodeId', planStatus, (group) => ({
    roles: dedupeStrings(group.map((g) => g.kind)).sort(cmpStr),
  }));

  const manifestEntries = [...productAgg.records, ...testAgg.records].sort((a, b) =>
    cmpStr(a.entryId, b.entryId),
  );
  const manifestSupporting = supportingAgg.records;

  const snippetStatusCounts = { planned: 0, omitted: 0, blocked: 0 };
  const omittedByReason = {};
  const blockedByReason = {};
  for (const item of finalManifestItems) {
    snippetStatusCounts[item.planStatus]++;
    if (item.planStatus === 'omitted' && item.reason) {
      omittedByReason[item.reason] = (omittedByReason[item.reason] || 0) + 1;
    } else if (item.planStatus === 'blocked' && item.reason) {
      blockedByReason[item.reason] = (blockedByReason[item.reason] || 0) + 1;
    }
  }

  const byDeliveryStatus = {};
  for (const status of DELIVERY_STATUSES) {
    byDeliveryStatus[status] = status === 'not_sent' ? plannedRequests : 0;
  }

  const truncatedSites = expandedCandidates
    .filter((c) => c.truncatedSitesCount > 0)
    .map((c) => ({
      snippetId: c.snippetId,
      nodeId: c.nodeId,
      side: c.side,
      truncatedSitesCount: c.truncatedSitesCount,
    }))
    .sort((a, b) => cmpStr(a.snippetId, b.snippetId));

  const target = {
    repo: report?.metadata?.repo ?? null,
    baseSha: report?.metadata?.baseSha ?? null,
    headSha: report?.metadata?.headSha ?? null,
    sourceVersions: collected.sourceVersions,
    taskVersion: currentTaskVersion,
  };

  const planId =
    'plan:' +
    contentHash(
      JSON.stringify({
        target,
        changedPaths: selectedChangedPaths,
        excludedPaths: normalizedExcluded,
        limits: { maxPacketChars, maxPayloadBytes, maxRequests },
        planStatus,
        blockReason,
        packets: finalPackets,
        items: finalManifestItems.map((i) => [i.id, i.planStatus, i.reason ?? null]),
      }),
    );

  return {
    contextSchema: CONTEXT_SCHEMA,
    plannerVersion: PLANNER_VERSION,
    localOnly: true,
    planId,
    planStatus,
    blockedBeforeNetwork,
    blockReason,
    deliveryStatus: 'not_sent',
    target,
    selection: {
      changedPaths: selectedChangedPaths,
      deselectedChangedPaths,
      excludedPaths: normalizedExcluded,
      excludedChangedPaths,
      taskVersion: currentTaskVersion,
      requestedTaskVersion: typeof sel.taskVersion === 'string' ? sel.taskVersion : null,
      approvedCount: approvedContextsRaw.length,
      trustedRulesSource,
    },
    limits: {
      maxPacketChars,
      maxPayloadBytes,
      maxRequests,
      requiredRequests,
      plannedRequests,
      tokenEstimate,
    },
    budget: {
      totalChars,
      totalBytes,
      instructionsChars,
      instructionsBytes,
      packets: packetBudgets,
    },
    packets: finalPackets,
    manifest: {
      localOnly: true,
      files: finalManifestFiles,
      entries: manifestEntries,
      supporting: manifestSupporting,
      items: finalManifestItems,
      excluded: collected.excluded,
      rejectedApprovals,
      truncated: {
        sites: truncatedSites,
        splitFiles: packResult.splitFiles,
        splitSnippets: packResult.splitSnippets,
        oversizedItems: packResult.oversizedItems,
      },
      crossPacketDependencies,
      provenanceIssues: collected.provenanceIssues,
    },
    summary: {
      entries: {
        unit: 'unique_entry_id',
        product: productAgg.counts,
        test: testAgg.counts,
      },
      supporting: {
        unit: 'unique_node_id',
        ...supportingAgg.counts,
        byKind: collected.summary.supporting.byKind,
      },
      snippets: {
        unit: 'node_side_span_snippet_id',
        discovered: finalManifestItems.length,
        ...snippetStatusCounts,
        omittedByReason,
        blockedByReason,
      },
      requests: {
        unit: 'provider_request_packet',
        required: requiredRequests,
        planned: plannedRequests,
        maxAllowed: Number.isSafeInteger(maxRequests) && maxRequests > 0 ? maxRequests : 0,
        byDeliveryStatus,
      },
    },
  };
}
