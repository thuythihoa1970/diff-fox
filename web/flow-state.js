import { planReview } from '../src/plan.mjs';
import { extractSideSource } from '../src/context.mjs';
import {
  collectEffectiveRevokedScope,
  isPathInRevokedScope,
  isSpanInRevokedScope,
  normalizeRevokedScope,
} from '../src/session.mjs';
import { ignored, normalizeRelativePath } from '../src/shared.mjs';
import { describeReason } from './ai-state.js';

export const REDACTED_PATH_RE = /^redacted:path:[a-f0-9]{16}$/;
export const REDACTED_NODE_RE = /^redacted:node:[a-f0-9]{16}$/;
export const REDACTED_SCOPE_RE = /^redacted:scope:[a-f0-9]{16}$/;
export const REVOKED_LINE_SENTINEL = '\u0000DIFFFOX_REVOKED_LINE\u0000';

// Filter lines of one diff side against revoked scope BEFORE diffing or rendering into DOM.
export function sanitizeSideCodeForRevokedScope(
  code,
  {
    path = '',
    side = 'current',
    startLine = 1,
    nodeId = null,
    revokedScope = null,
    hardExcludedPaths = [],
    contentsRevoked = false,
    statementSpans = null,
    isModule = false,
  } = {},
) {
  const normPath = normalizeRelativePath(path || '');
  const hasRaw = typeof code === 'string' && code.length > 0;
  const lineStart = Number.isSafeInteger(startLine) && startLine > 0 ? startLine : 1;
  const scope = normalizeRevokedScope(revokedScope);
  const pathBlocked = Boolean(
    contentsRevoked ||
      (normPath && (ignored(normPath) || isPathHardExcluded(normPath, hardExcludedPaths) || isPathInRevokedScope(normPath, scope))),
  );

  if (!hasRaw) {
    return {
      code: '',
      hasSide: false,
      allRevoked: pathBlocked,
      anyRevoked: pathBlocked,
      revokedLines: new Set(),
      lineNumbers: [],
    };
  }

  const normalizedText = String(code).replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalizedText.endsWith('\n');
  const rawLines = normalizedText.split('\n');
  if (hadTrailingNewline) rawLines.pop();

  let expanded = [];
  if (Array.isArray(statementSpans) && statementSpans.length > 0) {
    for (const sp of statementSpans) {
      if (!sp || !Number.isSafeInteger(sp.line) || sp.line < 1) continue;
      const end = Number.isSafeInteger(sp.endLine) && sp.endLine >= sp.line ? sp.endLine : sp.line;
      for (let ln = sp.line; ln <= end; ln++) expanded.push(ln);
    }
  }
  const hasAlignedSpans = expanded.length > 0 && expanded.length === rawLines.length;
  if (isModule && !hasAlignedSpans) {
    const hasMatchingSpanRev = scope.revokedSpans.some(
      (rs) =>
        (!rs.path || !normPath || rs.path === normPath) &&
        (!rs.side || rs.side === side) &&
        (!rs.nodeId || !nodeId || rs.nodeId === nodeId),
    );
    if (hasMatchingSpanRev) {
      return {
        code: '',
        hasSide: false,
        allRevoked: true,
        anyRevoked: true,
        revokedLines: new Set(),
        lineNumbers: [],
      };
    }
  }
  const lineNumbers = hasAlignedSpans
    ? expanded
    : Array.from({ length: rawLines.length }, (_, i) => lineStart + i);

  const revokedLines = new Set();
  const maskedLines = [];
  let keptCount = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = lineNumbers[i];
    const lineRevoked =
      pathBlocked ||
      isSpanInRevokedScope(
        {
          path: normPath || null,
          nodeId: nodeId || null,
          side: side === 'old' || side === 'current' ? side : null,
          line: lineNo,
        },
        scope,
      );
    if (lineRevoked) {
      revokedLines.add(lineNo);
      maskedLines.push(`${REVOKED_LINE_SENTINEL}${side}:${lineNo}`);
    } else {
      keptCount++;
      maskedLines.push(rawLines[i]);
    }
  }

  if (keptCount === 0) {
    return {
      code: '',
      hasSide: false,
      allRevoked: true,
      anyRevoked: true,
      revokedLines,
      lineNumbers,
    };
  }

  return {
    code: maskedLines.join('\n') + (hadTrailingNewline ? '\n' : ''),
    hasSide: true,
    allRevoked: false,
    anyRevoked: revokedLines.size > 0,
    revokedLines,
    lineNumbers,
  };
}

export const MASKED_NAME = '[Đã che]';
export const MASKED_PATH = '[Đã che đường dẫn]';
export const MASKED_CODE_SPECIFIER = '[đường dẫn bị loại]';
export const MASKED_NOTE = '[Đã che ghi chú thuộc phạm vi bị loại]';

const RESOLVE_EXTS = Object.freeze([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
]);

const EXT_STRIP_RE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

const STATUS_BADGE_LABELS = Object.freeze({
  planned: 'Trong kế hoạch AI',
  excluded_path: 'Bị loại vĩnh viễn',
  not_approved: 'Chưa duyệt gửi AI',
  outside_selection: 'Ngoài phạm vi chọn',
  missing_source: 'Thiếu nguồn mã',
  budget_exceeded: 'Vượt ngân sách',
  omitted: 'Chưa đưa vào AI',
  blocked: 'Bị chặn',
});

const SOURCE_LABELS = Object.freeze({
  ai_manifest: 'Theo phạm vi lượt AI',
  local_preview: 'Xem trước cục bộ (chưa chạy AI)',
  local_preview_legacy_ai: 'Xem trước cục bộ (AI định dạng cũ)',
});

const SIDE_LABELS = Object.freeze({
  old: 'Trước PR',
  current: 'Sau PR',
});

// Allow whitespace and comments across lines, and match each string literal by its opening quote without nested quantifiers.
const GAP = '(?:[ \\t\\r\\n]|/\\*[\\s\\S]*?\\*/|//[^\\r\\n]*\\r?\\n)';
const SQ_LIT = "'((?:[^'\\\\\\r\\n]|\\\\[^\\r\\n])+)'";
const DQ_LIT = '"((?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])+)"';
const BT_LIT = '`((?:[^`\\\\$\\r\\n]|\\\\[^\\r\\n]|\\$(?!\\{))+)`';
const QUOTED_SPEC = `(?:${SQ_LIT}|${DQ_LIT})`;
const CALL_SPEC = `(?:${SQ_LIT}|${DQ_LIT}|${BT_LIT})`;
const FROM_SPEC_RE = new RegExp(`(\\bfrom${GAP}*)${QUOTED_SPEC}`, 'g');
const SIDE_EFFECT_IMPORT_RE = new RegExp(`(\\bimport${GAP}*)${QUOTED_SPEC}`, 'g');
const CALL_SPEC_RE = new RegExp(`(\\b(?:require|import)${GAP}*\\(${GAP}*)${CALL_SPEC}`, 'g');

const indexCache = new WeakMap();

// Capture focus and dual scroll anchor before opening the inspector from the sidebar list.
export function captureReturnAnchor({
  tab = 'checks',
  row = null,
  rowIndex = -1,
  sideScrollTop = 0,
  windowScrollX = 0,
  windowScrollY = 0,
} = {}) {
  return {
    tab: tab || 'checks',
    rowKey: row?.key || null,
    rowIndex: Number.isSafeInteger(rowIndex) ? rowIndex : -1,
    rowKind: row?.kind || null,
    sideScrollTop: Math.max(0, Number(sideScrollTop) || 0),
    windowScrollX: Math.max(0, Number(windowScrollX) || 0),
    windowScrollY: Math.max(0, Number(windowScrollY) || 0),
  };
}

// Resolve the best element to restore focus to after list re-renders.
export function resolveReturnTarget(rows, anchor) {
  const list = Array.isArray(rows) ? rows : [];
  if (!anchor) return { type: 'tab', tab: 'checks', rowIndex: -1, rowKey: null };
  if (anchor.tab !== 'checks') {
    return { type: 'tab', tab: anchor.tab, rowIndex: -1, rowKey: null };
  }
  if (anchor.rowKey) {
    const exactIdx = list.findIndex((r) => r?.key === anchor.rowKey);
    if (exactIdx >= 0) {
      return { type: 'row', rowIndex: exactIdx, rowKey: list[exactIdx].key, exact: true };
    }
    const baseIdx = anchor.rowIndex >= 0 ? anchor.rowIndex : 0;
    if (anchor.rowKind) {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < list.length; i++) {
        if (list[i]?.kind !== anchor.rowKind) continue;
        const dist = Math.abs(i - baseIdx);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      if (best >= 0) {
        return { type: 'row', rowIndex: best, rowKey: list[best].key, exact: false };
      }
    }
    if (list.length > 0) {
      const clamped = Math.min(Math.max(0, baseIdx), list.length - 1);
      return { type: 'row', rowIndex: clamped, rowKey: list[clamped].key, exact: false };
    }
    return { type: 'tab', tab: anchor.tab || 'checks', rowIndex: -1, rowKey: null };
  }
  return { type: 'tab', tab: anchor.tab || 'checks', rowIndex: -1, rowKey: null };
}

export function clampScrollPosition(saved, scrollSize, clientSize) {
  const maxScroll = Math.max(0, (Number(scrollSize) || 0) - (Number(clientSize) || 0));
  return Math.min(Math.max(0, Number(saved) || 0), maxScroll);
}

export function isRectInsideContainer(elemRect, containerRect) {
  if (!elemRect || !containerRect) return false;
  if (
    typeof elemRect.top !== 'number' ||
    typeof elemRect.bottom !== 'number' ||
    typeof containerRect.top !== 'number' ||
    typeof containerRect.bottom !== 'number'
  ) {
    return false;
  }
  return elemRect.top >= containerRect.top && elemRect.bottom <= containerRect.bottom;
}

function dedupeSorted(list) {
  return [...new Set(list.filter((s) => typeof s === 'string' && s.length > 0))].sort();
}

// Collect hard excluded path rules (excluding opaque redacted:scope:* tokens).
export function collectHardExcludedPaths(model, review) {
  const raw = [];
  const pushAll = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item !== 'string' || !item.trim()) continue;
      if (REDACTED_SCOPE_RE.test(item.trim())) continue;
      const norm = normalizeRelativePath(item.trim());
      if (norm && !REDACTED_SCOPE_RE.test(norm)) raw.push(norm);
    }
  };
  pushAll(review?.revokedScope?.excludedPaths);
  pushAll(review?.ai?.selection?.excludedPaths);
  pushAll(review?.ai?.revokedScope?.excludedPaths);
  if (Array.isArray(review?.ai?.manifest?.excluded)) {
    for (const ex of review.ai.manifest.excluded) {
      if (ex?.reason === 'excluded_path' && typeof ex.path === 'string' && ex.path.trim()) {
        if (!REDACTED_SCOPE_RE.test(ex.path.trim()) && !REDACTED_PATH_RE.test(ex.path.trim())) {
          const norm = normalizeRelativePath(ex.path.trim());
          if (norm) raw.push(norm);
        }
      }
    }
  }
  return dedupeSorted(raw);
}

export function isPathHardExcluded(rawPath, hardExcludedPaths = []) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const trimmed = rawPath.trim();
  if (REDACTED_PATH_RE.test(trimmed)) return true;
  const norm = normalizeRelativePath(trimmed);
  if (!norm) return false;
  if (REDACTED_PATH_RE.test(norm)) return true;
  if (ignored(norm)) return true;
  for (const rawEx of hardExcludedPaths) {
    const ex = normalizeRelativePath(rawEx);
    if (!ex) continue;
    if (norm === ex) return true;
    const prefix = ex.endsWith('/') ? ex : `${ex}/`;
    if (norm.startsWith(prefix)) return true;
  }
  return false;
}

export function isNodeHardExcluded(node, hardExcludedPaths = []) {
  if (!node || typeof node !== 'object') return false;
  if (typeof node.id === 'string' && REDACTED_NODE_RE.test(node.id)) return true;
  if (typeof node.path === 'string' && REDACTED_PATH_RE.test(node.path)) return true;
  if (node.name === '[REDACTED]') return true;
  return isPathHardExcluded(node.path, hardExcludedPaths);
}

export function isLocationHardExcluded(location, hardExcludedPaths = []) {
  if (typeof location !== 'string' || !location.trim()) return false;
  const cleaned = location
    .trim()
    .replace(/\s*\(trước PR\)$/, '')
    .replace(/:\d+$/, '')
    .trim();
  const base = cleaned.includes('::') ? cleaned.split('::')[0] : cleaned;
  return isPathHardExcluded(base, hardExcludedPaths);
}

function resolvePosixPath(fromFilePath, specifier) {
  const fromNorm = normalizeRelativePath(fromFilePath || '').replace(/^\/+/, '');
  const dirParts = fromNorm.includes('/') ? fromNorm.split('/').slice(0, -1) : [];
  const rawParts = specifier.split('/');
  const out = [...dirParts];
  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function matchesExcludedWithExtensions(candidatePath, hardExcludedPaths) {
  const candidates = [candidatePath, ...RESOLVE_EXTS.map((ext) => candidatePath + ext)];
  for (const c of candidates) {
    if (isPathHardExcluded(c, hardExcludedPaths)) return true;
  }
  for (const rawEx of hardExcludedPaths) {
    const ex = normalizeRelativePath(rawEx);
    if (!ex || ex.endsWith('/')) continue;
    const stripped = ex.replace(EXT_STRIP_RE, '');
    if (stripped && stripped !== ex && candidatePath === stripped) return true;
  }
  return false;
}

function isResolvedSpecifierExcluded(spec, fromFilePath, hardExcludedPaths) {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const resolved = resolvePosixPath(fromFilePath, spec);
    if (!resolved) return false;
    return matchesExcludedWithExtensions(resolved, hardExcludedPaths);
  }
  const clean = normalizeRelativePath(spec.replace(/^\/+/, ''));
  if (!clean) return false;
  if (ignored(clean)) return true;
  if (!Array.isArray(hardExcludedPaths) || hardExcludedPaths.length === 0) return false;
  return matchesExcludedWithExtensions(clean, hardExcludedPaths);
}

export function isModuleSpecifierExcluded(specifier, fromFilePath, hardExcludedPaths = []) {
  if (typeof specifier !== 'string' || !specifier.trim()) return false;
  // Check both raw specifier and query/hash-stripped forms so real files containing `#` (e.g. report#1.js) stay matched.
  const raw = specifier.trim();
  const noQuery = raw.replace(/\?[\s\S]*$/, '').trim();
  const noSuffix = raw.replace(/[?#][\s\S]*$/, '').trim();
  const lastHash = noQuery.lastIndexOf('#');
  const noTrailingHash = lastHash > 0 ? noQuery.slice(0, lastHash).trim() : '';
  const candidates = new Set([raw, noQuery, noSuffix, noTrailingHash].filter(Boolean));
  for (const candidate of candidates) {
    if (isResolvedSpecifierExcluded(candidate, fromFilePath, hardExcludedPaths)) return true;
  }
  return false;
}

export function maskExcludedImportsInLine(lineText, filePath = '', hardExcludedPaths = []) {
  return maskExcludedCode(lineText, filePath, hardExcludedPaths);
}

// Preserve 1-to-1 line numbering while redacting excluded module specifiers across lines and static backticks.
export function maskExcludedCode(code, filePath = '', hardExcludedPaths = []) {
  if (typeof code !== 'string' || !code) return '';
  if (!Array.isArray(hardExcludedPaths) || hardExcludedPaths.length === 0) {
    if (!/(?:\.git|node_modules|dist|out|build|coverage|\.next|\.nuxt|vendor|\.cache)/.test(code)) {
      return code;
    }
  }
  const maskMatch = (match, prefix, quote, rawSpec) => {
    const spec = rawSpec.replace(/\\(['"`\\])/g, '$1');
    return isModuleSpecifierExcluded(spec, filePath, hardExcludedPaths)
      ? `${prefix}${quote}${MASKED_CODE_SPECIFIER}${quote}`
      : match;
  };
  const replaceQuoted = (match, prefix, sq, dq) =>
    sq !== undefined ? maskMatch(match, prefix, "'", sq) : maskMatch(match, prefix, '"', dq);
  const replaceCall = (match, prefix, sq, dq, bt) =>
    sq !== undefined
      ? maskMatch(match, prefix, "'", sq)
      : dq !== undefined
        ? maskMatch(match, prefix, '"', dq)
        : maskMatch(match, prefix, '`', bt);
  return code
    .replace(FROM_SPEC_RE, replaceQuoted)
    .replace(SIDE_EFFECT_IMPORT_RE, replaceQuoted)
    .replace(CALL_SPEC_RE, replaceCall);
}

function formatLineRange(span) {
  if (
    span &&
    Number.isSafeInteger(span.startLine) &&
    Number.isSafeInteger(span.endLine) &&
    span.endLine >= span.startLine
  ) {
    return `L${span.startLine}-L${span.endLine}`;
  }
  return null;
}

function shortReasonText(planStatus, reason, { barrelExcluded = false, revoked = false } = {}) {
  if (planStatus === 'planned') return `${STATUS_BADGE_LABELS.planned} (planned)`;
  if (reason === 'excluded_path') {
    return barrelExcluded
      ? 'Qua tệp trung gian bị loại (excluded_path)'
      : `${STATUS_BADGE_LABELS.excluded_path} (excluded_path)`;
  }
  if (reason === 'not_approved') {
    return revoked
      ? 'Đã thu hồi quyền gửi AI (not_approved)'
      : `${STATUS_BADGE_LABELS.not_approved} (not_approved)`;
  }
  if (reason === 'outside_selection') {
    return revoked
      ? 'Đã thu hồi khỏi phạm vi gửi (outside_selection)'
      : `${STATUS_BADGE_LABELS.outside_selection} (outside_selection)`;
  }
  if (reason === 'missing_source') return `${STATUS_BADGE_LABELS.missing_source} (missing_source)`;
  if (reason === 'budget_exceeded') return `${STATUS_BADGE_LABELS.budget_exceeded} (budget_exceeded)`;
  return `${STATUS_BADGE_LABELS[planStatus] || STATUS_BADGE_LABELS.omitted} (${reason || planStatus})`;
}

function buildDetailedReasonLabel(planStatus, reason, detail, flags = {}) {
  if (planStatus === 'planned') return 'Đã đưa vào kế hoạch gửi AI';
  if (reason === 'excluded_path') {
    return flags.barrelExcluded
      ? 'Đường gọi đi qua tệp trung gian thuộc phạm vi bị loại (đường dẫn trung gian đã được che; mã được phép của hàm gọi vẫn giữ nguyên).'
      : 'Thuộc đường dẫn bị loại vĩnh viễn; nội dung và đường dẫn đã được che.';
  }
  if (flags.revoked && reason === 'outside_selection') {
    return 'Đã thu hồi tệp khỏi phạm vi gửi AI (outside_selection)';
  }
  if (flags.revoked && reason === 'not_approved') {
    return 'Đã thu hồi quyền ngữ cảnh sau lượt AI trước (not_approved)';
  }
  return describeReason(reason, detail);
}

function summarizeSideEntries(side, snippets, fallback) {
  const sideLabel = SIDE_LABELS[side] || side;
  if (!snippets.length) {
    return {
      side,
      sideLabel,
      ...fallback,
      snippets: [],
    };
  }
  // Pick a concise side-level summary while keeping every snippet record intact.
  const excluded = snippets.find((s) => s.reason === 'excluded_path');
  const revoked = snippets.find((s) => s.revoked);
  const blocked = snippets.find((s) => s.planStatus === 'blocked');
  const planned = snippets.find((s) => s.planStatus === 'planned');
  const primary = excluded || revoked || blocked || planned || snippets[0];
  const allSame = snippets.every(
    (s) => s.planStatus === primary.planStatus && s.reason === primary.reason && s.barrelExcluded === primary.barrelExcluded,
  );
  let reasonLabel = primary.reasonLabel;
  if (!allSame) {
    const distinct = [...new Set(snippets.map((s) => (s.planStatus === 'planned' ? 'planned' : s.reason || s.planStatus)))];
    reasonLabel = `Nhiều đoạn khác quyền (${distinct.join(' / ')})`;
  }
  return {
    side,
    sideLabel,
    planStatus: primary.planStatus,
    reason: primary.reason,
    detail: primary.detail,
    reasonLabel,
    masked: snippets.some((s) => s.masked),
    barrelExcluded: snippets.some((s) => s.barrelExcluded),
    revoked: snippets.some((s) => s.revoked),
    snippets,
  };
}

function hasUsableManifest(ai) {
  return Boolean(
    ai &&
      typeof ai === 'object' &&
      ai.manifest &&
      typeof ai.manifest === 'object' &&
      Array.isArray(ai.manifest.items) &&
      Array.isArray(ai.manifest.files),
  );
}

function computeCacheSignature(model, review, hardExcludedPaths, effectiveRevoked) {
  const ai = review?.ai;
  const manifest = ai?.manifest;
  return JSON.stringify([
    review?.task ?? model?.metadata?.task ?? '',
    Boolean(ai),
    ai?.planId ?? '',
    ai?.runStatus ?? '',
    Boolean(ai?.manual),
    manifest?.items?.length ?? -1,
    manifest?.files?.length ?? -1,
    manifest?.excluded?.length ?? -1,
    manifest?.provenanceIssues?.length ?? -1,
    effectiveRevoked,
    hardExcludedPaths,
    review?.importMeta?.mode ?? '',
    review?.importMeta?.redactions?.length ?? 0,
  ]);
}

function isRevokedRuleForPath(rawPath, effectiveRevoked) {
  if (!rawPath) return false;
  return isPathInRevokedScope(rawPath, {
    excludedPaths: [],
    revokedPaths: effectiveRevoked.revokedPaths,
    revokedSnippetIds: [],
    revokedSpans: [],
  });
}

// Build a read-only, cache-safe 4-tier context/exclusion index for the current model & review state.
export function buildFlowContextIndex(model, review = {}) {
  const safeModel = model && typeof model === 'object' ? model : { files: [], nodes: [], edges: [], impacts: [] };
  const safeReview = review && typeof review === 'object' ? review : {};
  const task = safeReview.task ?? safeModel.metadata?.task ?? '';
  const hardExcludedPaths = collectHardExcludedPaths(safeModel, safeReview);
  const effectiveRevoked = collectEffectiveRevokedScope(safeReview);
  const privBridge = safeModel?.metadata?.github?.privateBridge || {};
  const privPerms = privBridge?.permissions && typeof privBridge.permissions === 'object' ? privBridge.permissions : {};
  const privPartials = Array.isArray(privBridge?.partialRevocations) ? privBridge.partialRevocations : [];
  const contentsRevoked = privPerms.contents === 'revoked' || privPartials.includes('contents_revoked');
  const sig = computeCacheSignature(safeModel, safeReview, hardExcludedPaths, effectiveRevoked);

  if (model && typeof model === 'object') {
    const cached = indexCache.get(model);
    if (cached && cached.sig === sig) return cached.index;
  }

  const nodes = Array.isArray(safeModel.nodes) ? safeModel.nodes : [];
  const files = Array.isArray(safeModel.files) ? safeModel.files : [];
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const changedFilePaths = new Set(files.map((f) => normalizeRelativePath(f?.path)).filter(Boolean));
  const excludedSet = new Set(hardExcludedPaths);
  const hasRevokedOverlay =
    effectiveRevoked.revokedPaths.length > 0 ||
    effectiveRevoked.revokedSnippetIds.length > 0 ||
    effectiveRevoked.revokedSpans.length > 0;

  // Tier 1: hard exclusions & excluded-barrel provenance (never exposing barrel paths).
  const excludedBarrelByNodeSide = new Map();
  const markExcludedBarrel = (nodeId, side) => {
    if (!nodeId) return;
    if (side === 'old' || side === 'current') {
      excludedBarrelByNodeSide.set(`${nodeId}\0${side}`, true);
    } else {
      excludedBarrelByNodeSide.set(`${nodeId}\0old`, true);
      excludedBarrelByNodeSide.set(`${nodeId}\0current`, true);
    }
  };

  const rawVia = safeModel.contextMeta?.edgeSiteViaPaths;
  if (rawVia && typeof rawVia === 'object' && hardExcludedPaths.length > 0) {
    for (const side of ['old', 'current']) {
      const list = rawVia[side];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || !entry.from || !Array.isArray(entry.sites)) continue;
        for (const site of entry.sites) {
          const viaPaths = Array.isArray(site?.viaPaths) ? site.viaPaths : [];
          if (viaPaths.some((vp) => isPathHardExcluded(vp, hardExcludedPaths))) {
            markExcludedBarrel(entry.from, side);
          }
        }
      }
    }
  }

  // Tier 2 vs Tier 3: prefer v0.5 AI manifest; otherwise run local preview once with approvedContexts: [].
  let source = 'local_preview';
  let manifest = null;
  if (hasUsableManifest(safeReview.ai)) {
    source = 'ai_manifest';
    manifest = safeReview.ai.manifest;
  } else {
    source = safeReview.ai ? 'local_preview_legacy_ai' : 'local_preview';
    const previewChangedPaths = files
      .map((f) => normalizeRelativePath(f?.path))
      .filter(
        (p) =>
          p &&
          !isPathHardExcluded(p, hardExcludedPaths) &&
          !isRevokedRuleForPath(p, effectiveRevoked),
      );
    const plan = planReview(safeModel, task, {
      changedPaths: previewChangedPaths,
      excludedPaths: hardExcludedPaths,
      approvedContexts: [],
    });
    manifest = plan.manifest;
  }

  if (Array.isArray(manifest?.excluded)) {
    for (const ex of manifest.excluded) {
      if (ex?.scope === 'barrel_site' && ex?.reason === 'excluded_path' && ex?.from) {
        markExcludedBarrel(ex.from, ex.side ?? null);
      }
    }
  }

  const provenanceByNodeSide = new Map();
  if (Array.isArray(manifest?.provenanceIssues)) {
    for (const issue of manifest.provenanceIssues) {
      if (!issue?.from) continue;
      if (issue.side === 'old' || issue.side === 'current') {
        provenanceByNodeSide.set(`${issue.from}\0${issue.side}`, issue.code || 'skipped_by_analyzer');
      } else {
        provenanceByNodeSide.set(`${issue.from}\0old`, issue.code || 'skipped_by_analyzer');
        provenanceByNodeSide.set(`${issue.from}\0current`, issue.code || 'skipped_by_analyzer');
      }
    }
  }

  // Index manifest files and manifest items with exact per-snippet/per-side revocation overlay.
  const manifestFileByPath = new Map();
  let plannedManifestFilesCount = 0;
  let remainingPlannedFilesCount = 0;
  for (const mf of manifest?.files || []) {
    if (!mf?.path) continue;
    const normMfPath = normalizeRelativePath(mf.path);
    manifestFileByPath.set(normMfPath, mf);
    if (mf.planStatus === 'planned') {
      plannedManifestFilesCount++;
      const mfRevoked =
        isPathHardExcluded(normMfPath, hardExcludedPaths) ||
        (hasRevokedOverlay && isRevokedRuleForPath(normMfPath, effectiveRevoked));
      if (!mfRevoked) remainingPlannedFilesCount++;
    }
  }
  const allPlannedFilesRevoked =
    source === 'ai_manifest' &&
    plannedManifestFilesCount > 0 &&
    remainingPlannedFilesCount === 0;

  const itemsByNodeSide = new Map();
  const addItem = (nodeId, side, rec) => {
    const key = `${nodeId}\0${side}`;
    if (!itemsByNodeSide.has(key)) itemsByNodeSide.set(key, []);
    itemsByNodeSide.get(key).push(rec);
  };

  let sawRevokedOverride = false;
  for (const item of manifest?.items || []) {
    if (!item || typeof item !== 'object') continue;
    const nodeId = item.nodeId || (typeof item.id === 'string' && item.id.includes('#') ? item.id.split('#')[0] : null);
    const side = item.side === 'old' || item.side === 'current' ? item.side : null;
    if (!nodeId || !side) continue;

    const node = nodesById.get(nodeId);
    const normPath = normalizeRelativePath(item.path || node?.path || '');
    const barrelExcluded = Boolean(excludedBarrelByNodeSide.has(`${nodeId}\0${side}`));
    const hardMasked =
      item.reason === 'excluded_path' ||
      isPathHardExcluded(normPath, hardExcludedPaths) ||
      isNodeHardExcluded(node, hardExcludedPaths);
    const spanRevoked =
      !hardMasked &&
      hasRevokedOverlay &&
      isSpanInRevokedScope(
        {
          path: normPath,
          nodeId,
          snippetId: item.id ?? null,
          side,
          span: item.span ?? null,
        },
        normalizeRevokedScope({
          revokedPaths: effectiveRevoked.revokedPaths,
          revokedSnippetIds: effectiveRevoked.revokedSnippetIds,
          revokedSpans: effectiveRevoked.revokedSpans,
        }),
      );
    const invalidatedByFiles = !hardMasked && !barrelExcluded && allPlannedFilesRevoked && item.planStatus === 'planned';

    let planStatus = item.planStatus || 'omitted';
    let reason = item.reason ?? null;
    let detail = item.missingDetail || item.approvalDetail || null;
    let masked = false;
    let revoked = false;
    let packetParts = Array.isArray(item.packetParts) ? [...item.packetParts] : [];

    if (hardMasked) {
      planStatus = 'omitted';
      reason = 'excluded_path';
      detail = null;
      masked = true;
      packetParts = [];
      if (item.planStatus === 'planned') {
        revoked = true;
        sawRevokedOverride = true;
      }
    } else if (barrelExcluded) {
      planStatus = 'omitted';
      reason = 'excluded_path';
      detail = null;
      masked = false;
      packetParts = [];
      if (item.planStatus === 'planned') {
        revoked = true;
        sawRevokedOverride = true;
      }
    } else if (invalidatedByFiles) {
      planStatus = 'omitted';
      reason = 'outside_selection';
      detail = null;
      revoked = true;
      packetParts = [];
      sawRevokedOverride = true;
    } else if (spanRevoked) {
      planStatus = 'omitted';
      reason = changedFilePaths.has(normPath) && isRevokedRuleForPath(normPath, effectiveRevoked)
        ? 'outside_selection'
        : 'not_approved';
      detail = null;
      revoked = true;
      packetParts = [];
      if (item.planStatus === 'planned' || item.reason !== reason) sawRevokedOverride = true;
    }

    addItem(nodeId, side, {
      id: item.id || null,
      span: item.span || null,
      lineRange: masked ? null : formatLineRange(item.span),
      planStatus,
      reason,
      detail,
      reasonLabel: buildDetailedReasonLabel(planStatus, reason, detail, { barrelExcluded, revoked }),
      packetParts,
      masked,
      barrelExcluded,
      revoked,
    });
  }

  const nodeStatusCache = new Map();

  function isPathExcluded(rawPath) {
    return isPathHardExcluded(rawPath, hardExcludedPaths);
  }

  function isNodeExcluded(nodeOrId) {
    const node = typeof nodeOrId === 'string' ? nodesById.get(nodeOrId) : nodeOrId;
    if (!node) return typeof nodeOrId === 'string' && REDACTED_NODE_RE.test(nodeOrId);
    return isNodeHardExcluded(node, hardExcludedPaths);
  }

  function isLocationExcluded(loc) {
    return isLocationHardExcluded(loc, hardExcludedPaths);
  }

  function isRowExcluded(row) {
    if (!row || typeof row !== 'object') return false;
    if (row.impact?.id && isNodeExcluded(row.impact.id)) return true;
    if (typeof row.key === 'string' && row.key.startsWith('impact:')) {
      const impactId = row.key.slice('impact:'.length);
      if (isNodeExcluded(impactId) || isLocationExcluded(impactId)) return true;
    }
    if (Array.isArray(row.ids) && row.ids.some((id) => isNodeExcluded(id))) return true;
    return false;
  }

  function maskLine(line, filePath = '') {
    return maskExcludedImportsInLine(line, filePath, hardExcludedPaths);
  }

  function isLineRevoked(filePath, side, lineNo, nodeId = null) {
    if (contentsRevoked) return true;
    const normPath = normalizeRelativePath(filePath || '');
    if (normPath && (ignored(normPath) || isPathHardExcluded(normPath, hardExcludedPaths))) return true;
    if (normPath && isPathInRevokedScope(normPath, effectiveRevoked)) return true;
    if (!Number.isSafeInteger(lineNo) || lineNo < 1) return false;
    return isSpanInRevokedScope(
      {
        path: normPath || null,
        nodeId: nodeId || null,
        side: side === 'old' || side === 'current' ? side : null,
        line: lineNo,
      },
      effectiveRevoked,
    );
  }

  function isSideFullyRevoked(
    filePath,
    side,
    { startLine = 1, endLine = null, nodeId = null, statementSpans = null } = {},
  ) {
    if (contentsRevoked) return true;
    const normPath = normalizeRelativePath(filePath || '');
    if (normPath && (ignored(normPath) || isPathHardExcluded(normPath, hardExcludedPaths))) return true;
    if (normPath && isPathInRevokedScope(normPath, effectiveRevoked)) return true;
    if (Array.isArray(statementSpans) && statementSpans.length > 0) {
      let checked = 0;
      for (const sp of statementSpans) {
        if (!sp || !Number.isSafeInteger(sp.line) || sp.line < 1) continue;
        const e = Number.isSafeInteger(sp.endLine) && sp.endLine >= sp.line ? sp.endLine : sp.line;
        for (let ln = sp.line; ln <= e; ln++) {
          checked++;
          if (!isLineRevoked(normPath, side, ln, nodeId)) return false;
        }
      }
      if (checked > 0) return true;
    }
    const s = Number.isSafeInteger(startLine) && startLine > 0 ? startLine : 1;
    const e = Number.isSafeInteger(endLine) && endLine >= s ? endLine : null;
    if (e === null) return false;
    for (let ln = s; ln <= e; ln++) {
      if (!isLineRevoked(normPath, side, ln, nodeId)) return false;
    }
    return true;
  }

  function sanitizeSideCode(code, filePath, side, startLine = 1, nodeId = null, opts = null) {
    return sanitizeSideCodeForRevokedScope(code, {
      path: filePath,
      side,
      startLine,
      nodeId,
      revokedScope: effectiveRevoked,
      hardExcludedPaths,
      contentsRevoked,
      statementSpans: opts?.statementSpans || null,
      isModule: Boolean(opts?.isModule),
    });
  }

  function maskCode(code, filePath = '') {
    return maskExcludedCode(code, filePath, hardExcludedPaths);
  }

  function resolveFallbackSide(node, side) {
    const sideLabel = SIDE_LABELS[side];
    if (!node) {
      return {
        planStatus: 'omitted',
        reason: 'missing_source',
        detail: 'not_in_report_nodes',
        reasonLabel: describeReason('missing_source', 'not_in_report_nodes'),
        masked: false,
        barrelExcluded: false,
        revoked: false,
        packetParts: [],
      };
    }

    const normPath = normalizeRelativePath(node.path);
    if (isNodeHardExcluded(node, hardExcludedPaths)) {
      return {
        planStatus: 'omitted',
        reason: 'excluded_path',
        detail: null,
        reasonLabel: buildDetailedReasonLabel('omitted', 'excluded_path', null, { barrelExcluded: false }),
        masked: true,
        barrelExcluded: false,
        revoked: false,
        packetParts: [],
      };
    }

    const barrelExcluded = Boolean(excludedBarrelByNodeSide.has(`${node.id}\0${side}`));
    if (barrelExcluded) {
      return {
        planStatus: 'omitted',
        reason: 'excluded_path',
        detail: null,
        reasonLabel: buildDetailedReasonLabel('omitted', 'excluded_path', null, { barrelExcluded: true }),
        masked: false,
        barrelExcluded: true,
        revoked: false,
        packetParts: [],
      };
    }

    // Check if the node belongs to a changed file in manifest.files.
    const mf = manifestFileByPath.get(normPath);
    if (mf) {
      const sideRevoked =
        hasRevokedOverlay &&
        isSpanInRevokedScope(
          {
            path: normPath,
            nodeId: node.id,
            side,
            span: node[side]?.line ? { startLine: node[side].line, endLine: node[side].line } : null,
          },
          normalizeRevokedScope({
            revokedPaths: effectiveRevoked.revokedPaths,
            revokedSnippetIds: effectiveRevoked.revokedSnippetIds,
            revokedSpans: effectiveRevoked.revokedSpans,
          }),
        );
      if (sideRevoked) {
        sawRevokedOverride = true;
        return {
          planStatus: 'omitted',
          reason: 'outside_selection',
          detail: null,
          reasonLabel: buildDetailedReasonLabel('omitted', 'outside_selection', null, { revoked: true }),
          masked: false,
          barrelExcluded: false,
          revoked: true,
          packetParts: [],
        };
      }
      if (mf.planStatus === 'planned') {
        const ext = extractSideSource(node, side);
        if (!ext.ok) {
          return {
            planStatus: 'omitted',
            reason: 'missing_source',
            detail: ext.missingDetail,
            reasonLabel: describeReason('missing_source', ext.missingDetail),
            masked: false,
            barrelExcluded: false,
            revoked: false,
            packetParts: [],
          };
        }
        return {
          planStatus: 'planned',
          reason: null,
          detail: null,
          reasonLabel: `Nằm trong tệp thay đổi gửi AI (${sideLabel})`,
          masked: false,
          barrelExcluded: false,
          revoked: false,
          packetParts: Array.isArray(mf.packetParts) ? [...mf.packetParts] : [],
        };
      }
      const fStatus = mf.planStatus || 'omitted';
      const fReason = mf.reason || 'outside_selection';
      return {
        planStatus: fStatus,
        reason: fReason,
        detail: mf.missingDetail || null,
        reasonLabel: buildDetailedReasonLabel(fStatus, fReason, mf.missingDetail || null),
        masked: fReason === 'excluded_path',
        barrelExcluded: false,
        revoked: false,
        packetParts: [],
      };
    }

    // Tier 4: provenance issues or strict side extraction fallback.
    if (provenanceByNodeSide.has(`${node.id}\0${side}`)) {
      return {
        planStatus: 'omitted',
        reason: 'missing_source',
        detail: 'skipped_by_analyzer',
        reasonLabel:
          'Không truy được nguồn gọi qua tệp trung gian (có thể thuộc phạm vi bị loại hoặc chưa đủ dữ liệu phân tích).',
        masked: false,
        barrelExcluded: false,
        revoked: false,
        packetParts: [],
      };
    }

    const ext = extractSideSource(node, side);
    if (!ext.ok) {
      return {
        planStatus: 'omitted',
        reason: 'missing_source',
        detail: ext.missingDetail,
        reasonLabel: describeReason('missing_source', ext.missingDetail),
        masked: false,
        barrelExcluded: false,
        revoked: false,
        packetParts: [],
      };
    }

    return {
      planStatus: 'omitted',
      reason: 'outside_selection',
      detail: null,
      reasonLabel: describeReason('outside_selection', null),
      masked: false,
      barrelExcluded: false,
      revoked: false,
      packetParts: [],
    };
  }

  function getNodeStatus(nodeId) {
    if (nodeStatusCache.has(nodeId)) return nodeStatusCache.get(nodeId);
    const node = nodesById.get(nodeId);
    const masked = isNodeExcluded(node || nodeId);

    const sides = {};
    for (const side of ['old', 'current']) {
      const snippets = masked ? [] : itemsByNodeSide.get(`${nodeId}\0${side}`) || [];
      const fallback = resolveFallbackSide(node, side);
      sides[side] = summarizeSideEntries(side, snippets, fallback);
    }

    const hasRevokedOverride = Boolean(sides.old.revoked || sides.current.revoked);
    let overallStatus = 'omitted';
    let overallReason = sides.current.reason || sides.old.reason || null;
    let badgeText = '';
    let summaryText = '';

    if (masked) {
      overallStatus = 'omitted';
      overallReason = 'excluded_path';
      badgeText = `${STATUS_BADGE_LABELS.excluded_path} · excluded_path`;
      summaryText = 'Đã loại (excluded_path)';
    } else if (sides.old.planStatus === 'planned' && sides.current.planStatus === 'planned') {
      overallStatus = 'planned';
      overallReason = null;
      badgeText = `${STATUS_BADGE_LABELS.planned} · planned`;
      summaryText = 'Trong kế hoạch AI (planned)';
    } else if (sides.old.planStatus === sides.current.planStatus && sides.old.reason === sides.current.reason) {
      overallStatus = sides.current.planStatus;
      overallReason = sides.current.reason;
      const code = overallReason || overallStatus;
      const label = sides.current.barrelExcluded
        ? 'Qua tệp trung gian bị loại'
        : STATUS_BADGE_LABELS[code] || STATUS_BADGE_LABELS.omitted;
      badgeText = `${label} · ${code}`;
      summaryText = shortReasonText(overallStatus, overallReason, {
        barrelExcluded: sides.current.barrelExcluded,
        revoked: hasRevokedOverride,
      });
    } else {
      const oldCode = sides.old.planStatus === 'planned' ? 'planned' : sides.old.reason || sides.old.planStatus;
      const curCode =
        sides.current.planStatus === 'planned' ? 'planned' : sides.current.reason || sides.current.planStatus;
      overallStatus =
        sides.old.planStatus === 'blocked' || sides.current.planStatus === 'blocked'
          ? 'blocked'
          : sides.old.planStatus === 'planned' || sides.current.planStatus === 'planned'
            ? 'partial'
            : 'omitted';
      overallReason = curCode !== 'planned' ? curCode : oldCode !== 'planned' ? oldCode : null;
      badgeText = `Theo phía · ${oldCode} / ${curCode}`;
      summaryText = shortReasonText(
        overallStatus === 'partial' ? sides.current.planStatus : overallStatus,
        overallReason,
        {
          barrelExcluded: sides.old.barrelExcluded || sides.current.barrelExcluded,
          revoked: hasRevokedOverride,
        },
      );
    }

    const result = {
      nodeId,
      masked,
      overallStatus,
      overallReason,
      badgeText,
      summaryText,
      sourceLabel: SOURCE_LABELS[source] || SOURCE_LABELS.local_preview,
      hasRevokedOverride,
      sides,
    };
    nodeStatusCache.set(nodeId, result);
    return result;
  }

  function getRowStatus(row, selectedNodeId = null) {
    const targetId = selectedNodeId || row?.impact?.id || row?.ids?.[0] || null;
    if (!targetId) return null;
    return getNodeStatus(targetId);
  }

  const index = {
    source,
    hasLiveRevocation: hasRevokedOverlay || sawRevokedOverride || contentsRevoked,
    contentsRevoked,
    hardExcludedPaths,
    isNodeExcluded,
    isPathExcluded,
    isLocationExcluded,
    isRowExcluded,
    isLineRevoked,
    isSideFullyRevoked,
    sanitizeSideCode,
    maskLine,
    maskCode,
    getNodeStatus,
    getRowStatus,
  };

  if (model && typeof model === 'object') {
    indexCache.set(model, { sig, index });
  }
  return index;
}

// Keep note masking consistent between the Notes tab and the inspector textarea without mutating stored notes.
export function formatRowNoteState(row, rawNote, index) {
  const note = typeof rawNote === 'string' ? rawNote : '';
  const excluded = Boolean(row && index?.isRowExcluded?.(row));
  if (!excluded) {
    return { excluded: false, displayText: note, inputValue: note, readOnly: false };
  }
  return {
    excluded: true,
    displayText: note ? MASKED_NOTE : '',
    inputValue: note ? MASKED_NOTE : '',
    readOnly: true,
  };
}

function defaultEsc(v) {
  return String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

// Render explicit text-first status and exclusion reasons for the inspector panel.
export function renderFlowStatusHtml(status, escFn = defaultEsc) {
  if (!status || typeof status !== 'object') return '';
  const h = typeof escFn === 'function' ? escFn : defaultEsc;
  const toneClass =
    status.overallStatus === 'planned'
      ? 'is-planned'
      : status.overallReason === 'excluded_path' || status.masked
        ? 'is-excluded'
        : status.overallStatus === 'blocked'
          ? 'is-blocked'
          : 'is-omitted';

  const rowsHtml = ['old', 'current']
    .map((sideKey) => {
      const s = status.sides?.[sideKey];
      if (!s) return '';
      if (!status.masked && Array.isArray(s.snippets) && s.snippets.length > 0) {
        return s.snippets
          .map((sn) => {
            const code = sn.planStatus === 'planned' ? 'planned' : sn.reason || sn.planStatus;
            const range = sn.lineRange ? ` · ${h(sn.lineRange)}` : '';
            const parts =
              sn.planStatus === 'planned' && sn.packetParts?.length
                ? ` · gói ${h(sn.packetParts.join(', '))}`
                : '';
            const revokedTag = sn.revoked ? ' · <b>Đã thu hồi</b>' : '';
            return `<li class="flow-status-row">
              <div class="flow-status-meta"><b>${h(s.sideLabel)}${range}</b><code>${h(code)}</code>${parts}${revokedTag}</div>
              <small>${h(sn.reasonLabel)}</small>
            </li>`;
          })
          .join('');
      }
      const code = s.planStatus === 'planned' ? 'planned' : s.reason || s.planStatus;
      const parts =
        s.planStatus === 'planned' && s.packetParts?.length
          ? ` · gói ${h(s.packetParts.join(', '))}`
          : '';
      const revokedTag = s.revoked ? ' · <b>Đã thu hồi</b>' : '';
      return `<li class="flow-status-row">
        <div class="flow-status-meta"><b>${h(s.sideLabel)}</b><code>${h(code)}</code>${parts}${revokedTag}</div>
        <small>${h(s.reasonLabel)}</small>
      </li>`;
    })
    .join('');

  return `<section class="flow-status ${toneClass}" aria-label="Trạng thái phạm vi AI của luồng">
    <div class="flow-status-head">
      <span class="flow-status-badge">${h(status.badgeText)}</span>
      <small>${h(status.sourceLabel)}${status.hasRevokedOverride ? ' · Đã cập nhật thu hồi' : ''}</small>
    </div>
    <ul class="flow-status-list">${rowsHtml}</ul>
  </section>`;
}
