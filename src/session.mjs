import { fingerprint, requirements, validateEvidence } from './evidence.mjs';
import {
  DELIVERY_STATUSES,
  RUN_STATUSES,
  aiFindings,
  combinePlannedReview,
  computePlannedRunMetrics,
  importReview,
  verifyPacketReview,
} from './ai.mjs';
import { extractSideSource } from './context.mjs';
import {
  buildRedactedPrivateMetadata,
  isPrivateGitHubModel,
  PRIVATE_REVOKED_BLOCKER_TITLE,
  privateProgressKey,
} from './github-private-state.mjs';
import { modelName, providerName } from './models.mjs';
import { computeTaskVersion, planReview } from './plan.mjs';
import { packetHash, sanitizeOutgoingPacket } from './run-core.mjs';
import {
  normalizeRelativePath,
  redactDeep,
  redactSecrets,
  sha256Hex16,
} from './shared.mjs';

export const SESSION_SCHEMA = 2;

export const FORBIDDEN_AI_EXPORT_KEYS = Object.freeze([
  'executionKey',
  'confirmedPlanId',
  'confirmedExecutionKey',
  'packets',
  'nextPlan',
  'prompt',
  'prompts',
  'raw',
  'rawResponse',
  'headers',
  'env',
  'apiKey',
  'pairing',
  'pairingCode',
  'token',
  'githubToken',
  'accessToken',
  'installationToken',
  'authHeader',
  'credentials',
  'privateGrant',
  'privatePairCode',
  'bridgeSessionId',
  'agentSessionId',
  'confirmToken',
  'agentResult',
  'agentState',
]);

export const FORBIDDEN_SESSION_KEYS = Object.freeze([
  'confirm',
  'proofs',
  'approvedContexts',
  'confirmedPlanId',
  'confirmedExecutionKey',
  'executionKey',
  'pairing',
  'pairingCode',
  'apiKey',
  'env',
  'headers',
  'headUntrustedRules',
  'githubToken',
  'accessToken',
  'installationToken',
  'authHeader',
  'credentials',
  'privateGrant',
  'privatePairCode',
  'bridgeSessionId',
  'agentSessionId',
  'confirmToken',
  'agentResult',
  'agentState',
]);

const UNTRUSTED_RULES_SOURCES = new Set(['head', 'pr-head', 'pr_head', 'pr/head', 'untrusted']);
const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const CHECK_STATUSES = new Set(['passed', 'failed', 'pending']);
const NODE_STATES = new Set(['added', 'removed', 'modified', 'same']);
const REVOKED_BLOCKER_TITLE = 'Vấn đề đã xác nhận thuộc phạm vi đã thu hồi (đã lược nội dung)';
const REVOKED_BLOCKER_DETAIL =
  'Nội dung trích dẫn và chi tiết gốc đã bị lược do phạm vi đã được thu hồi. Cần reviewer đối chiếu lại trước khi đóng.';
const REVOKED_BLOCKER_ACTION = 'Xác minh lại vấn đề ngoài tệp xuất trước khi đóng.';
const REDACTED_PATH_PREFIX = 'redacted:path:';
const REDACTED_SCOPE_PREFIX = 'redacted:scope:';
const REDACTED_NODE_PREFIX = 'redacted:node:';
const REDACTED_PATH_TOKEN_RE = /^redacted:path:[a-f0-9]{16}$/;
const REDACTED_SCOPE_TOKEN_RE = /^redacted:scope:[a-f0-9]{16}$/;
const REDACTED_NODE_TOKEN_RE = /^redacted:node:[a-f0-9]{16}$/;
const KNOWN_INTERNAL_ERROR_CODES = new Set([
  ...DELIVERY_STATUSES,
  'provider_error',
  'missing_api_key',
  'timeout',
  'network_error',
  'invalid_api_json',
  'incomplete_response',
  'payload_too_large',
  'packet_budget_exceeded',
  'max_requests_exceeded',
  'transport_required',
  'invalid_json',
  'invalid_schema',
  'invalid_response',
  'invalid_plan',
  'invalid_part_outcome',
  'invalid_packet_field',
  'invalid_delivery_status',
  'forbidden_packet_field',
  'forbidden_column_span',
  'plan_id_mismatch',
  'provider_mismatch',
  'model_mismatch',
  'stale_plan',
  'cross_packet_citation',
  'all_citations_rejected',
  'live_state_unavailable',
  'revoked_mid_run',
  'plan_not_confirmed',
  'plan_id_changed',
  'provider_or_model_changed',
  'empty_selection',
  'budget_exceeded',
]);
const SAFE_HTTP_OR_PROVIDER_CODE_RE = /^(?:http|provider)_[1-5]\d{2}$/;

function isAllowedSafeErrorCode(code) {
  return (
    typeof code === 'string' &&
    (KNOWN_INTERNAL_ERROR_CODES.has(code) || SAFE_HTTP_OR_PROVIDER_CODE_RE.test(code))
  );
}

function isExactRedactedPathToken(val) {
  return typeof val === 'string' && REDACTED_PATH_TOKEN_RE.test(val);
}

function isExactRedactedScopeToken(val) {
  return typeof val === 'string' && REDACTED_SCOPE_TOKEN_RE.test(val);
}

function isExactRedactedNodeToken(val) {
  return typeof val === 'string' && REDACTED_NODE_TOKEN_RE.test(val);
}

function redactPathToken(rawPath, { preserveExactToken = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return REDACTED_PATH_PREFIX + sha256Hex16('');
  const trimmed = rawPath.trim();
  if (preserveExactToken && isExactRedactedPathToken(trimmed)) return trimmed;
  const norm = normalizeRelativePath(trimmed) || trimmed;
  return REDACTED_PATH_PREFIX + sha256Hex16(norm);
}

function redactScopeRuleToken(rawRule, { preserveExactToken = false } = {}) {
  if (typeof rawRule !== 'string' || !rawRule.trim()) return REDACTED_SCOPE_PREFIX + sha256Hex16('');
  const trimmed = rawRule.trim();
  if (preserveExactToken && isExactRedactedScopeToken(trimmed)) return trimmed;
  const norm = normalizeRelativePath(trimmed) || trimmed;
  return REDACTED_SCOPE_PREFIX + sha256Hex16(norm);
}

function redactNodeIdToken(rawNodeId, { preserveExactToken = false } = {}) {
  if (typeof rawNodeId !== 'string' || !rawNodeId.trim()) return REDACTED_NODE_PREFIX + sha256Hex16('');
  const trimmed = rawNodeId.trim();
  if (preserveExactToken && isExactRedactedNodeToken(trimmed)) return trimmed;
  return REDACTED_NODE_PREFIX + sha256Hex16(trimmed);
}

function inferPathFromNodeId(id) {
  if (typeof id !== 'string' || !id) return null;
  if (isExactRedactedNodeToken(id) || isExactRedactedPathToken(id)) return null;
  const cleaned = id.startsWith('excluded:') ? id.slice('excluded:'.length) : id;
  if (cleaned.includes('::')) return cleaned.split('::')[0];
  if (cleaned.includes('#')) return cleaned.split('#')[0];
  return null;
}

export function sanitizeSafeErrorCode(errorCode, fallbackCode = 'provider_error') {
  const safeFallback = isAllowedSafeErrorCode(fallbackCode) ? fallbackCode : 'provider_error';
  if (typeof errorCode !== 'string') return safeFallback;
  const trimmed = errorCode.trim();
  return isAllowedSafeErrorCode(trimmed) ? trimmed : safeFallback;
}

export function formatSafeErrorByCode(errorCode, fallbackCode = 'provider_error') {
  const safeCode = sanitizeSafeErrorCode(errorCode, fallbackCode);
  return `Lỗi xử lý gói (${safeCode}; chi tiết lỗi đã lược để bảo vệ phạm vi loại trừ).`;
}

function collectPriorRedactedTokens(priorRedactions, priorScope, priorAi) {
  const hasPriorScopeRedaction =
    Array.isArray(priorRedactions) &&
    priorRedactions.some((r) => r?.kind === 'scope' && r?.reason === 'revoked_scope');
  const scopeTokens = new Set();
  const pathTokens = new Set();
  const nodeTokens = new Set();

  if (hasPriorScopeRedaction || priorAi?.verificationMode === 'readOnlyHistory') {
    for (const r of priorScope?.excludedPaths || []) {
      if (isExactRedactedScopeToken(r)) scopeTokens.add(r);
    }
    for (const r of priorScope?.revokedPaths || []) {
      if (isExactRedactedScopeToken(r)) scopeTokens.add(r);
    }
    for (const r of priorAi?.selection?.excludedPaths || []) {
      if (isExactRedactedScopeToken(r)) scopeTokens.add(r);
    }
    for (const p of priorAi?.selection?.excludedChangedPaths || []) {
      if (isExactRedactedPathToken(p)) pathTokens.add(p);
    }
  }
  for (const r of Array.isArray(priorRedactions) ? priorRedactions : []) {
    if (isExactRedactedPathToken(r?.path)) pathTokens.add(r.path);
    if (isExactRedactedNodeToken(r?.nodeId)) nodeTokens.add(r.nodeId);
  }
  return { scopeTokens, pathTokens, nodeTokens };
}

function hasAnyRevokedScope(scope) {
  return (
    scope.excludedPaths.length > 0 ||
    scope.revokedPaths.length > 0 ||
    scope.revokedSnippetIds.length > 0 ||
    scope.revokedSpans.length > 0
  );
}

function isSnippetIdInRevokedPath(sid, scope) {
  if (typeof sid !== 'string' || !sid) return false;
  const sp = parseSnippetIdSpan(sid);
  if (sp?.path) return isPathInRevokedScope(sp.path, scope);
  const inferred = inferPathFromNodeId(sid) || sid;
  return isPathInRevokedScope(inferred, scope);
}

function sanitizeRedactionEntry(entry, effectiveScope, redactedNodeIds) {
  if (!isPlainObject(entry)) return entry;
  const out = { ...entry };
  if (typeof out.path === 'string' && isPathInRevokedScope(out.path, effectiveScope)) {
    out.path = redactPathToken(out.path);
  }
  if (typeof out.nodeId === 'string') {
    if (redactedNodeIds.has(out.nodeId)) {
      out.nodeId = redactedNodeIds.get(out.nodeId);
    } else {
      const inferred = inferPathFromNodeId(out.nodeId);
      if (inferred && isPathInRevokedScope(inferred, effectiveScope)) {
        out.nodeId = redactNodeIdToken(out.nodeId);
      }
    }
  }
  if (typeof out.location === 'string') {
    if (out.location.startsWith('impact:')) {
      const rawId = out.location.slice('impact:'.length);
      if (redactedNodeIds.has(rawId)) {
        out.location = 'impact:' + redactedNodeIds.get(rawId);
      } else {
        const inferred = inferPathFromNodeId(rawId);
        if (inferred && isPathInRevokedScope(inferred, effectiveScope)) {
          out.location = 'impact:' + redactNodeIdToken(rawId);
        }
      }
    } else if (isLocationInRevokedScope(out.location, effectiveScope)) {
      out.location = '[REDACTED]';
    }
  }
  return out;
}

function buildSanitizedExportedScope(dir, effectiveScope, redactedNodeIds, redactions, priorTokens = null) {
  if (
    Array.isArray(redactions) &&
    (effectiveScope.excludedPaths.length > 0 || effectiveScope.revokedPaths.length > 0)
  ) {
    redactions.push({ kind: 'scope', reason: 'revoked_scope' });
  }
  return {
    dir: dir || '',
    excludedPaths: effectiveScope.excludedPaths.map((r) =>
      redactScopeRuleToken(r, { preserveExactToken: Boolean(priorTokens?.scopeTokens?.has(r)) }),
    ),
    revokedPaths: effectiveScope.revokedPaths.map((r) =>
      redactScopeRuleToken(r, { preserveExactToken: Boolean(priorTokens?.scopeTokens?.has(r)) }),
    ),
    revokedSnippetIds: effectiveScope.revokedSnippetIds.filter((sid) => !isSnippetIdInRevokedPath(sid, effectiveScope)),
    revokedSpans: effectiveScope.revokedSpans
      .filter((rs) => {
        const p = rs.path || inferPathFromNodeId(rs.nodeId);
        return !(p && isPathInRevokedScope(p, effectiveScope));
      })
      .map((rs) => ({
        ...rs,
        nodeId: rs.nodeId && redactedNodeIds.has(rs.nodeId) ? redactedNodeIds.get(rs.nodeId) : rs.nodeId,
      })),
  };
}

function sanitizeContextMeta(contextMeta, effectiveScope, redactedNodeIds, revokedNodeNewIds, redactions) {
  if (!isPlainObject(contextMeta)) return contextMeta;
  if (!hasAnyRevokedScope(effectiveScope) && redactedNodeIds.size === 0 && revokedNodeNewIds.size === 0) {
    return contextMeta;
  }
  const isRevokedNode = (id) => {
    if (typeof id !== 'string' || !id) return false;
    if (redactedNodeIds.has(id) || revokedNodeNewIds.has(id)) return true;
    const inferred = inferPathFromNodeId(id);
    return Boolean(inferred && isPathInRevokedScope(inferred, effectiveScope));
  };
  let changed = false;
  const out = structuredClone(contextMeta);

  if (isPlainObject(out.edgeSiteViaPaths)) {
    for (const side of ['old', 'current']) {
      const list = out.edgeSiteViaPaths[side];
      if (!Array.isArray(list)) continue;
      const next = [];
      for (const entry of list) {
        if (!isPlainObject(entry)) continue;
        if (isRevokedNode(entry.from) || isRevokedNode(entry.to)) {
          changed = true;
          continue;
        }
        const sites = Array.isArray(entry.sites)
          ? entry.sites.map((site) => {
              if (!isPlainObject(site)) return site;
              const rawVia = Array.isArray(site.viaPaths) ? site.viaPaths : [];
              const filteredVia = rawVia.filter((vp) => !isPathInRevokedScope(vp, effectiveScope));
              const removedVia = filteredVia.length !== rawVia.length;
              const viaRevoked = Boolean(site.viaRevoked || removedVia);
              if (removedVia) changed = true;
              return {
                ...site,
                viaPaths: filteredVia,
                resolved: viaRevoked ? false : Boolean(site.resolved),
                ...(viaRevoked ? { viaRevoked: true } : {}),
              };
            })
          : [];
        next.push({ ...entry, sites });
      }
      out.edgeSiteViaPaths[side] = next;
    }
  }

  if (isPlainObject(out.omittedRefs)) {
    for (const side of ['old', 'current']) {
      const list = out.omittedRefs[side];
      if (!Array.isArray(list)) continue;
      const next = list.filter((ref) => {
        if (!isPlainObject(ref)) return false;
        const drop =
          isRevokedNode(ref.from) ||
          isRevokedNode(ref.to) ||
          (typeof ref.targetPath === 'string' && isPathInRevokedScope(ref.targetPath, effectiveScope));
        if (drop) changed = true;
        return !drop;
      });
      out.omittedRefs[side] = next;
    }
  }

  if (changed && Array.isArray(redactions)) {
    redactions.push({ kind: 'context_meta', reason: 'revoked_scope' });
  }
  return out;
}

function sanitizeRejectedDetails(list, scope, redactOpts) {
  if (!Array.isArray(list)) return [];
  return list.map((d) => {
    if (isPlainObject(d) && typeof d.path === 'string' && isPathInRevokedScope(d.path, scope)) {
      return redactDeep({ ...d, path: redactPathToken(d.path) }, redactOpts);
    }
    return redactDeep(d, redactOpts);
  });
}

export class SessionImportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionImportError';
    this.code = code;
  }
}

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function dedupeSortedStrings(list) {
  const out = new Set();
  for (const item of list || []) {
    if (typeof item === 'string' && item.trim()) out.add(item.trim());
  }
  return [...out].sort();
}

function dedupeSortedPaths(list) {
  const out = new Set();
  for (const item of list || []) {
    const norm = normalizeRelativePath(item);
    if (norm) out.add(norm);
  }
  return [...out].sort();
}

function normalizeSpanRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const startLine = Number.isSafeInteger(raw.startLine) ? raw.startLine : null;
  const endLine = Number.isSafeInteger(raw.endLine) ? raw.endLine : null;
  if (startLine === null || endLine === null || startLine < 1 || endLine < startLine) return null;
  const path = normalizeRelativePath(raw.path);
  const nodeId = typeof raw.nodeId === 'string' && raw.nodeId.trim() ? raw.nodeId.trim() : null;
  const side = raw.side === 'old' || raw.side === 'current' ? raw.side : null;
  if (!path && !nodeId) return null;
  return {
    path: path || (nodeId && nodeId.includes('::') ? normalizeRelativePath(nodeId.split('::')[0]) : null),
    nodeId,
    side,
    startLine,
    endLine,
  };
}

function parseSnippetIdSpan(snippetId) {
  if (typeof snippetId !== 'string') return null;
  const m = snippetId.match(/^(.+?)#(old|current):L(\d+)-L(\d+)(?::C\d+-C\d+)?$/);
  if (!m) return null;
  const nodeId = m[1];
  const side = m[2];
  const startLine = Number(m[3]);
  const endLine = Number(m[4]);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) return null;
  const path = nodeId.includes('::') ? normalizeRelativePath(nodeId.split('::')[0]) : null;
  return { path, nodeId, side, startLine, endLine };
}

export function normalizeRevokedScope(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const excludedPaths = dedupeSortedPaths(src.excludedPaths);
  const revokedPaths = dedupeSortedPaths(src.revokedPaths);
  const revokedSnippetIds = dedupeSortedStrings(src.revokedSnippetIds);

  const spanMap = new Map();
  for (const sp of src.revokedSpans || []) {
    const norm = normalizeSpanRecord(sp);
    if (!norm) continue;
    spanMap.set(JSON.stringify([norm.path, norm.nodeId, norm.side, norm.startLine, norm.endLine]), norm);
  }
  for (const sid of revokedSnippetIds) {
    const parsed = parseSnippetIdSpan(sid);
    if (!parsed) continue;
    spanMap.set(
      JSON.stringify([parsed.path, parsed.nodeId, parsed.side, parsed.startLine, parsed.endLine]),
      parsed,
    );
  }
  const revokedSpans = [...spanMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, v]) => v);

  return { excludedPaths, revokedPaths, revokedSnippetIds, revokedSpans };
}

export function mergeRevokedScope(review, incoming) {
  if (!review || typeof review !== 'object') return normalizeRevokedScope(incoming);
  const a = normalizeRevokedScope(review.revokedScope);
  const b = normalizeRevokedScope(incoming);
  review.revokedScope = normalizeRevokedScope({
    excludedPaths: [...a.excludedPaths, ...b.excludedPaths],
    revokedPaths: [...a.revokedPaths, ...b.revokedPaths],
    revokedSnippetIds: [...a.revokedSnippetIds, ...b.revokedSnippetIds],
    revokedSpans: [...a.revokedSpans, ...b.revokedSpans],
  });
  return review.revokedScope;
}

export function collectEffectiveRevokedScope(review, extraScope = null) {
  const base = normalizeRevokedScope(review?.revokedScope);
  const extra = normalizeRevokedScope(extraScope);
  const aiExcl = Array.isArray(review?.ai?.selection?.excludedPaths)
    ? review.ai.selection.excludedPaths
    : [];
  const manifestExcl = Array.isArray(review?.ai?.manifest?.excluded)
    ? review.ai.manifest.excluded.map((e) => e?.path).filter(Boolean)
    : [];
  const aiRevoked = normalizeRevokedScope(review?.ai?.revokedScope);
  return normalizeRevokedScope({
    excludedPaths: [...base.excludedPaths, ...extra.excludedPaths, ...aiExcl, ...manifestExcl, ...aiRevoked.excludedPaths],
    revokedPaths: [...base.revokedPaths, ...extra.revokedPaths, ...aiRevoked.revokedPaths],
    revokedSnippetIds: [...base.revokedSnippetIds, ...extra.revokedSnippetIds, ...aiRevoked.revokedSnippetIds],
    revokedSpans: [...base.revokedSpans, ...extra.revokedSpans, ...aiRevoked.revokedSpans],
  });
}

function matchesPrefixPath(p, list) {
  for (const raw of list) {
    const ex = normalizeRelativePath(raw);
    if (!ex) continue;
    if (p === ex) return true;
    const prefix = ex.endsWith('/') ? ex : `${ex}/`;
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

export function isPathInRevokedScope(rawPath, scope) {
  const p = normalizeRelativePath(rawPath);
  if (!p) return false;
  const s = normalizeRevokedScope(scope);
  return matchesPrefixPath(p, s.excludedPaths) || matchesPrefixPath(p, s.revokedPaths);
}

export function isSpanInRevokedScope(target, scope) {
  if (!target || typeof target !== 'object') return false;
  const s = normalizeRevokedScope(scope);
  const path = normalizeRelativePath(target.path);
  if (path && isPathInRevokedScope(path, s)) return true;
  const snippetId = typeof target.snippetId === 'string' ? target.snippetId : null;
  if (snippetId && s.revokedSnippetIds.includes(snippetId)) return true;

  const nodeId = typeof target.nodeId === 'string' ? target.nodeId : null;
  const side = target.side === 'old' || target.side === 'current' ? target.side : null;
  const line = Number.isSafeInteger(target.line) ? target.line : null;
  const span =
    isPlainObject(target.span) &&
    Number.isSafeInteger(target.span.startLine) &&
    Number.isSafeInteger(target.span.endLine)
      ? target.span
      : null;

  for (const rs of s.revokedSpans) {
    if (rs.path && path && rs.path !== path) continue;
    if (rs.nodeId && nodeId && rs.nodeId !== nodeId) continue;
    if (rs.side && side && rs.side !== side) continue;
    if (span) {
      if (span.startLine <= rs.endLine && span.endLine >= rs.startLine) return true;
      continue;
    }
    if (line !== null) {
      if (line >= rs.startLine && line <= rs.endLine) return true;
      continue;
    }
    if (rs.nodeId && nodeId && rs.nodeId === nodeId && (!rs.side || !side || rs.side === side)) {
      return true;
    }
  }
  return false;
}

export function isLocationInRevokedScope(location, scope) {
  if (typeof location !== 'string' || !location.trim()) return false;
  const raw = location.trim();
  const isOld = /\(trước PR\)$/.test(raw);
  const cleaned = raw.replace(/\s*\(trước PR\)$/, '').trim();
  const lineMatch = cleaned.match(/^(.+?):(\d+)$/);
  if (lineMatch) {
    const locBase = lineMatch[1];
    const line = Number(lineMatch[2]);
    const path = locBase.includes('::') ? locBase.split('::')[0] : locBase;
    const nodeId = locBase.includes('::') ? locBase : null;
    return isSpanInRevokedScope(
      { path, nodeId, side: isOld ? 'old' : null, line },
      scope,
    );
  }
  if (cleaned.includes('::')) {
    return isSpanInRevokedScope({ path: cleaned.split('::')[0], nodeId: cleaned }, scope);
  }
  return isPathInRevokedScope(cleaned, scope);
}

function parseFindingIdContext(fid) {
  if (typeof fid !== 'string' || !fid.startsWith('ai:[')) return null;
  try {
    const arr = JSON.parse(fid.slice(3));
    if (!Array.isArray(arr)) return null;
    return {
      path: typeof arr[0] === 'string' ? arr[0] : null,
      line: Number.isSafeInteger(arr[1]) ? arr[1] : null,
      side: arr[2] === 'old' || arr[2] === 'current' ? arr[2] : null,
      snippetId: typeof arr[4] === 'string' ? arr[4] : null,
    };
  } catch {
    return null;
  }
}

function isFindingInRevokedScope(fid, item, scope) {
  const parsed = parseFindingIdContext(fid);
  const file = item?.file || item?.path || parsed?.path || null;
  const location = item?.location || null;
  const nodeId = item?.nodeId || item?.node || null;
  const snippetId = item?.snippetId || parsed?.snippetId || null;
  const side = item?.side || parsed?.side || null;
  const line = Number.isSafeInteger(item?.line) ? item.line : parsed?.line ?? null;
  if (
    isSpanInRevokedScope(
      { path: file, nodeId, snippetId, side, line, span: item?.span ?? null },
      scope,
    )
  ) {
    return true;
  }
  if (location && isLocationInRevokedScope(location, scope)) return true;
  return false;
}

function hasConcreteConflictScope(record) {
  if (!isPlainObject(record)) return false;
  if (typeof record.location === 'string' && record.location.trim()) return true;
  if (
    Array.isArray(record.locations) &&
    record.locations.some((loc) => typeof loc === 'string' && loc.trim())
  ) {
    return true;
  }
  if (
    Array.isArray(record.matchedNodeIds) &&
    record.matchedNodeIds.some((id) => typeof id === 'string' && id.trim())
  ) {
    return true;
  }
  return false;
}

function hasTrackedConflictScopeRecord(record) {
  return Boolean(
    hasConcreteConflictScope(record) ||
      (isPlainObject(record) && Array.isArray(record.locations)),
  );
}

function sanitizeExportedConflictScope(rawScope) {
  const locations = [];
  const seenLocs = new Set();
  const pushLoc = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seenLocs.has(trimmed)) return;
    seenLocs.add(trimmed);
    locations.push(trimmed);
  };
  pushLoc(rawScope?.location);
  if (Array.isArray(rawScope?.locations)) {
    for (const loc of rawScope.locations) pushLoc(loc);
  }
  const matchedNodeIds = Array.isArray(rawScope?.matchedNodeIds)
    ? [...new Set(rawScope.matchedNodeIds.filter((id) => typeof id === 'string' && id.trim()))]
    : [];
  return {
    location: locations[0] || '',
    locations,
    matchedNodeIds,
    ...(rawScope?.unverifiedPriorScope === true ? { unverifiedPriorScope: true } : {}),
  };
}

function isConflictScopeRecordRevoked(record, scope, lookup) {
  if (!isPlainObject(record)) return false;
  if (record.unverifiedPriorScope === true) return true;
  const candidateLocations = [];
  if (typeof record.location === 'string' && record.location.trim()) {
    candidateLocations.push(record.location.trim());
  }
  if (Array.isArray(record.locations)) {
    for (const rawLoc of record.locations) {
      if (typeof rawLoc === 'string' && rawLoc.trim()) {
        candidateLocations.push(rawLoc.trim());
      }
    }
  }
  for (const loc of candidateLocations) {
    if (loc === '[REDACTED]') return true;
    if (isLocationInRevokedScope(loc, scope)) return true;
  }
  if (Array.isArray(record.matchedNodeIds)) {
    const { redactedNodeIds, revokedNodeNewIds, origNodesById, nodesById } = lookup;
    for (const nid of record.matchedNodeIds) {
      if (typeof nid !== 'string' || !nid.trim()) continue;
      if (redactedNodeIds.has(nid) || revokedNodeNewIds.has(nid) || isExactRedactedNodeToken(nid)) {
        return true;
      }
      const node = origNodesById?.get(nid) || nodesById?.get(nid);
      if (
        node &&
        isSpanInRevokedScope(
          {
            path: node.path,
            nodeId: node.id,
            side: node.current ? 'current' : 'old',
            line: (node.current || node.old)?.line,
          },
          scope,
        )
      ) {
        return true;
      }
      const inferred = inferPathFromNodeId(nid);
      if (inferred && isPathInRevokedScope(inferred, scope)) return true;
    }
  }
  return false;
}

// Single pure revoked-scope check shared across portable() JSON and markdown() previews/exports.
export function isConflictInRevokedScope(ck, model, review, effectiveScope = null, opts = {}) {
  const scope = effectiveScope ? normalizeRevokedScope(effectiveScope) : collectEffectiveRevokedScope(review);
  const redactedNodeIds = opts.redactedNodeIds instanceof Set ? opts.redactedNodeIds : new Set();
  const revokedNodeNewIds = opts.revokedNodeNewIds instanceof Set ? opts.revokedNodeNewIds : new Set();
  if (!hasAnyRevokedScope(scope) && redactedNodeIds.size === 0 && revokedNodeNewIds.size === 0) {
    return false;
  }
  const activeConflict =
    (model?.metadata?.github?.context?.conflicts || []).find((c) => c?.key === ck) || null;
  const savedDecision = isPlainObject(review?.conflictDecisions?.[ck]) ? review.conflictDecisions[ck] : null;
  const savedDraftScope = isPlainObject(review?.conflictNoteScopes?.[ck]) ? review.conflictNoteScopes[ck] : null;

  const nodesById =
    opts.nodesById instanceof Map
      ? opts.nodesById
      : new Map((model?.nodes || []).map((n) => [n.id, n]));
  const lookup = {
    redactedNodeIds,
    revokedNodeNewIds,
    origNodesById: opts.origNodesById instanceof Map ? opts.origNodesById : null,
    nodesById,
  };

  if (
    isConflictScopeRecordRevoked(activeConflict, scope, lookup) ||
    isConflictScopeRecordRevoked(savedDecision, scope, lookup) ||
    isConflictScopeRecordRevoked(savedDraftScope, scope, lookup)
  ) {
    return true;
  }

  const hasSavedNote = Boolean(
    (typeof savedDecision?.note === 'string' && savedDecision.note.trim()) ||
      (typeof review?.conflictNotes?.[ck] === 'string' && review.conflictNotes[ck].trim()),
  );
  // Fail-closed: if an existing note has no tracked scope (e.g. legacy 2a note whose quote shifted to a new file)
  // while any revocation is active, keep the note local only.
  if (
    hasSavedNote &&
    !hasTrackedConflictScopeRecord(savedDecision) &&
    !hasTrackedConflictScopeRecord(savedDraftScope)
  ) {
    return true;
  }

  // Fail-closed: if the conflict vanished (e.g. 2b link change / 2c Issue 404) and no saved concrete scope exists,
  // treat the note as potentially revoked when any revocation is active.
  if (
    !activeConflict &&
    !hasConcreteConflictScope(savedDecision) &&
    !hasConcreteConflictScope(savedDraftScope)
  ) {
    return true;
  }
  return false;
}

// Session state never derives approval, scope confirmation or CI trust from a file.
export function preserveIssues(review, titles) {
  review.carried ??= [];
  review.findings ??= {};
  for (const title of new Set(titles)) {
    const id = 'carry:' + fingerprint(title);
    if (!review.carried.some((x) => x.id === id)) review.carried.push({ id, title });
    review.findings[id] = { status: 'fail' };
  }
}

export function restoreIssues(input) {
  if (!input) return {};
  const review = {};
  if (!Array.isArray(input) || input.some((t) => typeof t !== 'string' || !t.trim()))
    throw new Error('Danh sách vấn đề cần kiểm tra không hợp lệ.');
  preserveIssues(review, input);
  return review;
}

export function restoreNotes(input) {
  if (!input) return [];
  if (
    !Array.isArray(input) ||
    input.some((n) => typeof n?.location !== 'string' || typeof n?.text !== 'string')
  )
    throw new Error('Ghi chú nhập không hợp lệ.');
  return input.map(({ location, text }) => ({ location, text }));
}

function buildNeutralRevokedBlocker(fid, item) {
  const id = 'carry:revoked:' + sha256Hex16(JSON.stringify([fid, item?.file || item?.location || fid]));
  return {
    id,
    title: REVOKED_BLOCKER_TITLE,
    detail: REVOKED_BLOCKER_DETAIL,
    action: REVOKED_BLOCKER_ACTION,
    kind: 'check',
    rule: 'carried',
    prior: true,
    redacted: true,
  };
}

function sanitizeSpanObject(span) {
  if (!isPlainObject(span)) return null;
  if (!Number.isSafeInteger(span.startLine) || !Number.isSafeInteger(span.endLine)) return null;
  return {
    startLine: span.startLine,
    endLine: span.endLine,
    startCol: span.startCol ?? null,
    endCol: span.endCol ?? null,
    excerptMode: typeof span.excerptMode === 'string' && span.excerptMode ? span.excerptMode : 'node_code',
  };
}

// Extract read-only historical verification scope from manifest.items without granting send approval.
export function buildVerificationScope(ai, revokedScope = null) {
  const scope = normalizeRevokedScope(revokedScope);
  const taskVersion = typeof ai?.target?.taskVersion === 'string' ? ai.target.taskVersion : null;
  const items = Array.isArray(ai?.manifest?.items) ? ai.manifest.items : [];

  const historicalSnippets = [];
  const groupedByNodeSide = new Map();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const span = sanitizeSpanObject(item.span);
    if (
      item.nodeId &&
      (item.side === 'old' || item.side === 'current') &&
      span &&
      !isSpanInRevokedScope({ path: item.path, nodeId: item.nodeId, snippetId: item.id, side: item.side, span }, scope)
    ) {
      const gKey = `${item.nodeId}\0${item.side}`;
      if (!groupedByNodeSide.has(gKey)) groupedByNodeSide.set(gKey, []);
      groupedByNodeSide.get(gKey).push({ nodeId: item.nodeId, side: item.side, span });
    }

    const isApprovedInRun =
      item.planStatus === 'planned' ||
      (item.planStatus === 'blocked' && item.reason === 'budget_exceeded');
    if (!isApprovedInRun) continue;
    if (
      isSpanInRevokedScope(
        { path: item.path, nodeId: item.nodeId, snippetId: item.id, side: item.side, span },
        scope,
      )
    ) {
      continue;
    }
    if (
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.nodeId !== 'string' ||
      !item.nodeId ||
      typeof item.path !== 'string' ||
      !item.path ||
      (item.side !== 'old' && item.side !== 'current') ||
      !span ||
      typeof item.sourceVersion !== 'string' ||
      typeof item.contentHash !== 'string' ||
      !taskVersion
    ) {
      continue;
    }
    historicalSnippets.push({
      id: item.id,
      nodeId: item.nodeId,
      path: item.path,
      side: item.side,
      span,
      sourceVersion: item.sourceVersion,
      contentHash: item.contentHash,
      taskVersion,
    });
  }

  const historicalRequestedSpans = [];
  for (const entries of groupedByNodeSide.values()) {
    const needsRequestedSpans =
      entries.length > 1 || entries.some((e) => e.span.excerptMode && e.span.excerptMode !== 'node_code');
    if (!needsRequestedSpans) continue;
    for (const e of entries) {
      historicalRequestedSpans.push({ nodeId: e.nodeId, side: e.side, span: { ...e.span } });
    }
  }

  return {
    readOnly: true,
    taskVersion,
    historicalSnippets,
    historicalRequestedSpans,
  };
}

function sanitizeVerificationScope(raw, taskVersionFallback, revokedScope) {
  const scope = normalizeRevokedScope(revokedScope);
  const taskVersion =
    typeof raw?.taskVersion === 'string' && raw.taskVersion ? raw.taskVersion : taskVersionFallback;
  const historicalSnippets = [];
  for (const s of Array.isArray(raw?.historicalSnippets) ? raw.historicalSnippets : []) {
    if (!isPlainObject(s)) continue;
    const span = sanitizeSpanObject(s.span);
    if (
      !s.id ||
      !s.nodeId ||
      !s.path ||
      (s.side !== 'old' && s.side !== 'current') ||
      !span ||
      !s.sourceVersion ||
      !s.contentHash
    ) {
      continue;
    }
    if (isSpanInRevokedScope({ path: s.path, nodeId: s.nodeId, snippetId: s.id, side: s.side, span }, scope)) {
      continue;
    }
    historicalSnippets.push({
      id: s.id,
      nodeId: s.nodeId,
      path: s.path,
      side: s.side,
      span,
      sourceVersion: s.sourceVersion,
      contentHash: s.contentHash,
      taskVersion: typeof s.taskVersion === 'string' && s.taskVersion ? s.taskVersion : taskVersion,
    });
  }
  const historicalRequestedSpans = [];
  for (const req of Array.isArray(raw?.historicalRequestedSpans) ? raw.historicalRequestedSpans : []) {
    if (!isPlainObject(req)) continue;
    const span = sanitizeSpanObject(req.span);
    if (!req.nodeId || (req.side !== 'old' && req.side !== 'current') || !span) continue;
    const inferredPath = req.nodeId.includes('::') ? req.nodeId.split('::')[0] : null;
    if (isSpanInRevokedScope({ path: inferredPath, nodeId: req.nodeId, side: req.side, span }, scope)) continue;
    historicalRequestedSpans.push({ nodeId: req.nodeId, side: req.side, span });
  }
  return {
    readOnly: true,
    taskVersion,
    historicalSnippets,
    historicalRequestedSpans,
  };
}

function sanitizeDisclosureList(list, redactOpts, scope, redactions, useSafeErrorPolicy = false) {
  if (!Array.isArray(list)) return [];
  const restrictError = Boolean(useSafeErrorPolicy || hasAnyRevokedScope(scope));
  const out = [];
  for (const d of list) {
    if (!isPlainObject(d)) continue;
    const files = Array.isArray(d.files)
      ? d.files
          .filter((f) => isPlainObject(f) && typeof f.path === 'string')
          .map((f) => {
            const revoked = isPathInRevokedScope(f.path, scope);
            const anonPath = revoked ? redactPathToken(f.path) : f.path;
            if (revoked && Array.isArray(redactions)) {
              redactions.push({ kind: 'disclosure', path: anonPath, reason: 'revoked_scope' });
            }
            return {
              path: anonPath,
              oldCount: Number.isSafeInteger(f.oldCount) ? f.oldCount : 0,
              currentCount: Number.isSafeInteger(f.currentCount) ? f.currentCount : 0,
            };
          })
      : [];
    const context = Array.isArray(d.context)
      ? d.context
          .filter((c) => isPlainObject(c) && typeof c.path === 'string')
          .filter((c) => !isSpanInRevokedScope({ path: c.path, snippetId: c.id, side: c.side, span: c.span }, scope))
          .map((c) => ({
            id: c.id,
            path: c.path,
            side: c.side,
            span: c.span ? { startLine: c.span.startLine, endLine: c.span.endLine } : { startLine: 1, endLine: 1 },
          }))
      : [];
    const entry = {
      planId: d.planId ?? null,
      provider: d.provider ?? null,
      model: d.model ?? null,
      part: d.part,
      total: d.total,
      packetHash: d.packetHash ?? null,
      files,
      context,
      providerState: d.providerState ?? 'unknown',
      providerCalled: d.providerCalled ?? null,
      providerDelivery: d.providerDelivery ?? d.deliveryStatus ?? 'unknown',
      deliveryStatus: d.deliveryStatus ?? 'unknown',
      localServerRejected: Boolean(d.localServerRejected),
      errorCode: d.errorCode
        ? restrictError
          ? sanitizeSafeErrorCode(d.errorCode, 'provider_error')
          : d.errorCode
        : null,
    };
    if (d.id !== undefined) entry.id = d.id;
    if (Number.isSafeInteger(d.runToken)) entry.runToken = d.runToken;
    if (Number.isSafeInteger(d.chars)) entry.chars = d.chars;
    if (Number.isSafeInteger(d.bytes)) entry.bytes = d.bytes;
    if (d.serverDispatched !== undefined) entry.serverDispatched = Boolean(d.serverDispatched);
    if (d.reused !== undefined) entry.reused = Boolean(d.reused);
    if (Number.isSafeInteger(d.reusedFromRunToken)) entry.reusedFromRunToken = d.reusedFromRunToken;
    if (Number.isSafeInteger(d.reusedInRunToken)) entry.reusedInRunToken = d.reusedInRunToken;
    out.push(redactDeep(entry, redactOpts));
  }
  return out;
}

function deriveExpectedSummariesAndIssues(
  partOutcomes,
  { revokedMidRun = false, liveStateUnavailable = false } = {},
) {
  const summaries = [];
  const issues = [];
  const seen = new Set();
  if (!revokedMidRun && !liveStateUnavailable) {
    for (const outcome of partOutcomes || []) {
      if (outcome.deliveryStatus !== 'completed_valid' && outcome.deliveryStatus !== 'imported_manual') {
        continue;
      }
      if (outcome.summary || outcome.impact) {
        summaries.push({
          ...(outcome.part !== undefined ? { part: outcome.part } : {}),
          summary: outcome.summary || '',
          impact: outcome.impact || '',
        });
      }
      for (const f of outcome.issues || []) {
        const key = JSON.stringify([f.path, f.side, f.line, f.title, f.snippetId ?? null]);
        if (!seen.has(key)) {
          seen.add(key);
          issues.push(f);
        }
      }
    }
  }
  return { summaries, issues };
}

function sanitizeIssueItem(issue, redactOpts) {
  return redactDeep(
    {
      path: issue.path,
      side: issue.side,
      line: issue.line,
      quote: issue.quote,
      severity: issue.severity,
      requirement: issue.requirement,
      title: issue.title,
      why: issue.why,
      fix: issue.fix,
      test: issue.test,
      ...(issue.planId !== undefined ? { planId: issue.planId } : {}),
      ...(issue.packetPart !== undefined ? { packetPart: issue.packetPart } : {}),
      ...(issue.evidenceSource !== undefined ? { evidenceSource: issue.evidenceSource } : {}),
      ...(issue.snippetId !== undefined ? { snippetId: issue.snippetId } : {}),
      ...(issue.nodeId !== undefined ? { nodeId: issue.nodeId } : {}),
      ...(issue.sourceVersion !== undefined ? { sourceVersion: issue.sourceVersion } : {}),
      ...(issue.contentHash !== undefined ? { contentHash: issue.contentHash } : {}),
      ...(issue.span !== undefined ? { span: issue.span ? { ...issue.span } : null } : {}),
    },
    redactOpts,
  );
}

// Strictly allowlist and redact AI state before exporting to JSON or CLI output.
export function sanitizeAiForExport(ai, revokedScope = null, opts = {}) {
  if (!ai || typeof ai !== 'object') return undefined;
  const scope = collectEffectiveRevokedScope({ ai }, revokedScope);
  const priorTokens =
    opts.priorTokens || collectPriorRedactedTokens(opts.priorRedactions, null, ai);
  const useSafeErrorPolicy =
    hasAnyRevokedScope(scope) || Boolean(ai.revokedMidRun) || Boolean(ai.liveStateUnavailable);
  const redactOpts = {
    env: opts.env || null,
    secretEnvOnly: true,
    secrets: opts.secrets || [],
    redactLocalPaths: true,
  };
  const redactions = Array.isArray(opts.redactions) ? opts.redactions : null;

  if (ai.runStatus === undefined) {
    const legacyFiles = Array.isArray(ai.files)
      ? ai.files.filter((p) => !isPathInRevokedScope(p, scope))
      : [];
    const legacyIssues = Array.isArray(ai.issues)
      ? ai.issues
          .filter((f) => !isSpanInRevokedScope({ path: f.path, nodeId: f.nodeId, snippetId: f.snippetId, side: f.side, line: f.line, span: f.span }, scope))
          .map((f) => sanitizeIssueItem(f, redactOpts))
      : [];
    const legacySummaries =
      legacyFiles.length !== (ai.files || []).length
        ? []
        : redactDeep(
            (Array.isArray(ai.summaries) ? ai.summaries : []).map((s) => ({
              summary: s.summary,
              impact: s.impact,
            })),
            redactOpts,
          );
    if (legacyFiles.length !== (ai.files || []).length && redactions) {
      redactions.push({ kind: 'ai_payload', reason: 'revoked_scope' });
    }
    return {
      provider: ai.provider,
      model: ai.model,
      manual: Boolean(ai.manual),
      task: redactSecrets(ai.task ?? '', redactOpts),
      files: legacyFiles,
      summaries: legacySummaries,
      issues: legacyIssues,
      rejected: Number.isSafeInteger(ai.rejected) ? ai.rejected : 0,
    };
  }

  const stripAllContent = Boolean(ai.revokedMidRun || ai.liveStateUnavailable);
  const rawOutcomes = Array.isArray(ai.partOutcomes) ? ai.partOutcomes : [];
  const partDisclosures = Array.isArray(ai.sentDisclosure) ? ai.sentDisclosure : [];

  const partTouchedRevoked = new Set();
  for (const d of partDisclosures) {
    if (!isPlainObject(d)) continue;
    const fileRevoked = (d.files || []).some((f) => isPathInRevokedScope(f?.path, scope));
    const ctxRevoked = (d.context || []).some((c) =>
      isSpanInRevokedScope({ path: c?.path, snippetId: c?.id, side: c?.side, span: c?.span }, scope),
    );
    if (fileRevoked || ctxRevoked) partTouchedRevoked.add(d.part);
  }
  for (const o of rawOutcomes) {
    if (!isPlainObject(o)) continue;
    if (
      (o.issues || []).some((f) =>
        isSpanInRevokedScope(
          { path: f.path, nodeId: f.nodeId, snippetId: f.snippetId, side: f.side, line: f.line, span: f.span },
          scope,
        ),
      )
    ) {
      partTouchedRevoked.add(o.part);
    }
  }
  for (const f of ai.manifest?.files || []) {
    if (f?.planStatus === 'planned' && isPathInRevokedScope(f.path, scope)) {
      for (const p of f.packetParts || []) partTouchedRevoked.add(p);
    }
  }
  for (const item of ai.manifest?.items || []) {
    if (
      item?.planStatus === 'planned' &&
      isSpanInRevokedScope({ path: item.path, nodeId: item.nodeId, snippetId: item.id, side: item.side, span: item.span }, scope)
    ) {
      for (const p of item.packetParts || []) partTouchedRevoked.add(p);
    }
  }

  if ((stripAllContent || partTouchedRevoked.size > 0) && redactions) {
    redactions.push({ kind: 'ai_payload', reason: stripAllContent ? 'revoked_mid_run' : 'revoked_scope' });
  }

  const partOutcomes = rawOutcomes.map((o) => {
    const stripPart = stripAllContent || partTouchedRevoked.has(o.part);
    const filteredIssues = stripPart
      ? []
      : (Array.isArray(o.issues) ? o.issues : [])
          .filter(
            (f) =>
              !isSpanInRevokedScope(
                { path: f.path, nodeId: f.nodeId, snippetId: f.snippetId, side: f.side, line: f.line, span: f.span },
                scope,
              ),
          )
          .map((f) => sanitizeIssueItem(f, redactOpts));
    const safeErrorCode = o.errorCode
      ? useSafeErrorPolicy
        ? sanitizeSafeErrorCode(o.errorCode, 'provider_error')
        : o.errorCode
      : null;
    return {
      part: o.part,
      total: o.total,
      planId: o.planId,
      provider: o.provider,
      model: o.model,
      packetHash: o.packetHash ?? null,
      deliveryStatus: o.deliveryStatus,
      providerState: o.providerState ?? (o.deliveryStatus === 'not_sent' || o.deliveryStatus === 'cancelled_before_send' || o.deliveryStatus === 'imported_manual' || o.deliveryStatus === 'copied_manual' ? 'not_called' : o.deliveryStatus === 'transport_unknown' || o.deliveryStatus === 'aborted_in_flight' ? 'unknown' : 'called'),
      attempted: o.attempted ?? 0,
      valid: o.valid ?? 0,
      rejected: o.rejected ?? 0,
      rejectedDetails: sanitizeRejectedDetails(o.rejectedDetails, scope, redactOpts),
      summary: stripPart ? '' : redactSecrets(o.summary || '', redactOpts),
      impact: stripPart ? '' : redactSecrets(o.impact || '', redactOpts),
      issues: filteredIssues,
      error: o.error
        ? useSafeErrorPolicy
          ? formatSafeErrorByCode(o.errorCode || o.deliveryStatus || 'provider_error', 'provider_error')
          : redactSecrets(o.error, redactOpts)
        : null,
      errorCode: safeErrorCode,
      reused: Boolean(o.reused),
      stalePlan: Boolean(o.stalePlan),
      partMismatch: Boolean(o.partMismatch),
    };
  });

  const { summaries, issues } = deriveExpectedSummariesAndIssues(partOutcomes, {
    revokedMidRun: stripAllContent,
    liveStateUnavailable: Boolean(ai.liveStateUnavailable),
  });

  const rawSelection = isPlainObject(ai.selection) ? ai.selection : null;
  const trustedRulesSource =
    typeof rawSelection?.trustedRulesSource === 'string' &&
    !UNTRUSTED_RULES_SOURCES.has(rawSelection.trustedRulesSource.trim().toLowerCase())
      ? rawSelection.trustedRulesSource.trim()
      : null;

  const selection = rawSelection
    ? {
        changedPaths: Array.isArray(rawSelection.changedPaths)
          ? rawSelection.changedPaths.filter((p) => !isPathInRevokedScope(p, scope))
          : [],
        deselectedChangedPaths: Array.isArray(rawSelection.deselectedChangedPaths)
          ? rawSelection.deselectedChangedPaths.filter((p) => !isPathInRevokedScope(p, scope))
          : [],
        excludedPaths: Array.isArray(rawSelection.excludedPaths)
          ? rawSelection.excludedPaths.map((r) =>
              redactScopeRuleToken(r, { preserveExactToken: Boolean(priorTokens.scopeTokens.has(r)) }),
            )
          : [],
        excludedChangedPaths: Array.isArray(rawSelection.excludedChangedPaths)
          ? rawSelection.excludedChangedPaths.map((p) =>
              redactPathToken(p, { preserveExactToken: Boolean(priorTokens.pathTokens.has(p)) }),
            )
          : [],
        taskVersion: rawSelection.taskVersion ?? null,
        requestedTaskVersion: rawSelection.requestedTaskVersion ?? null,
        approvedCount: Number.isSafeInteger(rawSelection.approvedCount) ? rawSelection.approvedCount : 0,
        trustedRulesSource,
      }
    : null;

  const verificationScope = ai.verificationScope?.readOnly
    ? sanitizeVerificationScope(ai.verificationScope, ai.target?.taskVersion ?? null, scope)
    : buildVerificationScope(ai, scope);

  const out = {
    provider: ai.provider,
    model: ai.model,
    manual: Boolean(ai.manual),
    task: redactSecrets(ai.task ?? '', redactOpts),
    files: Array.isArray(ai.files) ? ai.files.filter((p) => !isPathInRevokedScope(p, scope)) : [],
    summaries,
    issues,
    rejected: Number.isSafeInteger(ai.rejected) ? ai.rejected : 0,
    contextSchema: ai.contextSchema,
    plannerVersion: ai.plannerVersion,
    planId: ai.planId,
    target: ai.target ? structuredClone(ai.target) : null,
    selection,
    limits: ai.limits ? structuredClone(ai.limits) : null,
    planStatus: ai.planStatus,
    blockedBeforeNetwork: Boolean(ai.blockedBeforeNetwork),
    blockReason: ai.blockReason ?? null,
    runStatus: ai.runStatus,
    deliveryStatus: ai.deliveryStatus,
    revokedMidRun: Boolean(ai.revokedMidRun),
    liveStateUnavailable: Boolean(ai.liveStateUnavailable),
    liveStateError: ai.liveStateError
      ? useSafeErrorPolicy
        ? formatSafeErrorByCode('live_state_unavailable', 'live_state_unavailable')
        : redactSecrets(ai.liveStateError, redactOpts)
      : null,
    rejectedDetails: sanitizeRejectedDetails(ai.rejectedDetails, scope, redactOpts),
    partOutcomes,
    completedParts: Array.isArray(ai.completedParts) ? [...ai.completedParts] : [],
    failedParts: Array.isArray(ai.failedParts) ? [...ai.failedParts] : [],
    unprocessedParts: Array.isArray(ai.unprocessedParts) ? [...ai.unprocessedParts] : [],
    allPacketsValid: Boolean(ai.allPacketsValid),
    complete: Boolean(ai.complete),
    incompleteReasons: Array.isArray(ai.incompleteReasons) ? [...ai.incompleteReasons] : [],
    hasPartialScope: Boolean(ai.hasPartialScope),
    manifest: sanitizeManifestForExport(ai.manifest, scope),
    summary: ai.summary ? structuredClone(ai.summary) : null,
    verificationScope,
  };

  if (Array.isArray(ai.sentDisclosure)) {
    out.sentDisclosure = sanitizeDisclosureList(
      ai.sentDisclosure,
      redactOpts,
      scope,
      redactions,
      useSafeErrorPolicy,
    );
  }
  if (Array.isArray(ai.reusedDisclosures)) {
    out.reusedDisclosures = sanitizeDisclosureList(
      ai.reusedDisclosures,
      redactOpts,
      scope,
      redactions,
      useSafeErrorPolicy,
    );
  }
  if (Array.isArray(ai.priorSessionDisclosures)) {
    out.priorSessionDisclosures = sanitizeDisclosureList(
      ai.priorSessionDisclosures,
      redactOpts,
      scope,
      redactions,
      useSafeErrorPolicy,
    );
  }
  if (Array.isArray(ai.allSentDisclosures)) {
    out.allSentDisclosures = sanitizeDisclosureList(
      ai.allSentDisclosures,
      redactOpts,
      scope,
      redactions,
      useSafeErrorPolicy,
    );
  }

  if (Number.isSafeInteger(ai.runToken)) out.runToken = ai.runToken;
  if (ai.verificationMode) out.verificationMode = ai.verificationMode;
  if (Array.isArray(ai.verificationLimits)) out.verificationLimits = [...ai.verificationLimits];
  if (typeof ai.retryReusable === 'boolean') out.retryReusable = ai.retryReusable;
  return out;
}

function sanitizeManifestForExport(manifest, scope) {
  if (!isPlainObject(manifest)) return null;
  const out = structuredClone(manifest);
  if (!hasAnyRevokedScope(scope)) return out;

  const idPath = (id) => inferPathFromNodeId(id);
  const pathInScope = (p) => typeof p === 'string' && isPathInRevokedScope(p, scope);
  const itemInScope = (item) => {
    if (!item || typeof item !== 'object') return false;
    const candidates = [
      item.path,
      item.toPath,
      idPath(item.nodeId),
      idPath(item.entryId),
      idPath(item.id),
      idPath(item.fromNodeId),
      idPath(item.toNodeId),
      idPath(item.from),
      idPath(item.to),
    ];
    for (const p of candidates) {
      if (p && pathInScope(p)) return true;
    }
    const primaryPath = item.path || idPath(item.nodeId) || idPath(item.entryId) || idPath(item.id);
    return isSpanInRevokedScope(
      {
        path: primaryPath,
        nodeId: item.nodeId ?? null,
        snippetId: item.id ?? item.snippetId ?? null,
        side: item.side ?? null,
        span: item.span ?? null,
      },
      scope,
    );
  };

  // Preserve manifest.files entry count so computePlannedRunMetrics keeps identical omittedFilesCount.
  if (Array.isArray(out.files)) {
    out.files = out.files.map((f) => {
      if (isPlainObject(f) && pathInScope(f.path)) {
        return { ...f, path: redactPathToken(f.path) };
      }
      return f;
    });
  }
  if (Array.isArray(out.excluded)) {
    out.excluded = out.excluded.filter((ex) => {
      if (!ex || typeof ex !== 'object') return false;
      const candidates = [ex.path, idPath(ex.from), idPath(ex.to), idPath(ex.fromNodeId)];
      return !candidates.some((p) => p && pathInScope(p));
    });
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.filter((item) => item?.kind !== 'excluded' && !itemInScope(item));
  }
  for (const key of ['entries', 'supporting']) {
    if (!Array.isArray(out[key])) continue;
    out[key] = out[key].filter((rec) => {
      const candidates = [rec?.path, idPath(rec?.entryId), idPath(rec?.nodeId)];
      return !candidates.some((p) => p && pathInScope(p));
    });
  }
  if (Array.isArray(out.rejectedApprovals)) {
    out.rejectedApprovals = out.rejectedApprovals.filter((rej) => !itemInScope(rej));
  }
  if (Array.isArray(out.crossPacketDependencies)) {
    out.crossPacketDependencies = out.crossPacketDependencies.filter((dep) => {
      const fromP = dep?.path || idPath(dep?.fromNodeId) || idPath(dep?.from);
      const toP = dep?.toPath || idPath(dep?.toNodeId) || idPath(dep?.to);
      const viaHit = Array.isArray(dep?.viaPaths) && dep.viaPaths.some((vp) => pathInScope(vp));
      return !pathInScope(fromP) && !pathInScope(toP) && !viaHit;
    });
  }
  if (Array.isArray(out.provenanceIssues)) {
    out.provenanceIssues = out.provenanceIssues.filter((issue) => {
      const candidates = [issue?.path, idPath(issue?.from), idPath(issue?.to)];
      return !candidates.some((p) => p && pathInScope(p));
    });
  }
  if (isPlainObject(out.truncated)) {
    for (const tk of ['sites', 'splitFiles', 'splitSnippets', 'oversizedItems']) {
      if (Array.isArray(out.truncated[tk])) {
        out.truncated[tk] = out.truncated[tk].filter((t) => !itemInScope(t));
      }
    }
  }
  return out;
}
function redactLinesInCode(code, startLine, spanStart, spanEnd) {
  if (typeof code !== 'string') return '';
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = startLine + i;
    if (ln >= spanStart && ln <= spanEnd) lines[i] = '';
  }
  return lines.join('\n');
}

function spanOverlaps(startLine, endLine, rs) {
  return startLine <= rs.endLine && endLine >= rs.startLine;
}

function anySpanOverlaps(startLine, endLine, spans) {
  return spans.some((rs) => spanOverlaps(startLine, endLine, rs));
}

function redactModuleCodeBySpans(code, statementSpans, spans) {
  if (typeof code !== 'string') return { code: '', statementSpans: [], touched: spans.length > 0 };
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  const survivingLines = [];
  const survivingSpans = [];
  let cursor = 0;
  let touched = false;
  for (const st of statementSpans) {
    const s = Number.isSafeInteger(st?.line) && st.line > 0 ? st.line : 0;
    const e = Number.isSafeInteger(st?.endLine) && st.endLine >= s ? st.endLine : s;
    const spanLen = s > 0 ? e - s + 1 : 0;
    if (spanLen <= 0 || cursor + spanLen > lines.length) {
      // Unaligned statement metadata cannot be safely verified line-by-line; fail closed.
      return { code: '', statementSpans: [], touched: true };
    }
    let curRunStart = null;
    for (let offset = 0; offset < spanLen; offset++) {
      const realLn = s + offset;
      if (anySpanOverlaps(realLn, realLn, spans)) {
        // Drop both the code line and its coordinate so survivingLines and survivingSpans stay 1-to-1 aligned.
        touched = true;
        if (curRunStart !== null) {
          survivingSpans.push({ line: curRunStart, endLine: realLn - 1 });
          curRunStart = null;
        }
      } else {
        survivingLines.push(lines[cursor + offset]);
        if (curRunStart === null) curRunStart = realLn;
      }
    }
    if (curRunStart !== null) {
      survivingSpans.push({ line: curRunStart, endLine: e });
    }
    cursor += spanLen;
  }
  // Trailing unmapped lines (if any) cannot be verified against coordinates; drop when redaction is active.
  if (cursor < lines.length && spans.length > 0) {
    touched = true;
  }
  return { code: survivingLines.join('\n'), statementSpans: survivingSpans, touched };
}

function getSafeSingleLineText(rawCode, startLine, targetLine, statementSpans = null) {
  if (typeof rawCode !== 'string' || !Number.isSafeInteger(targetLine) || targetLine < 1) return null;
  const lines = rawCode.replace(/\r\n/g, '\n').split('\n');
  if (Array.isArray(statementSpans) && statementSpans.length > 0) {
    let cursor = 0;
    for (const st of statementSpans) {
      const s = Number.isSafeInteger(st?.line) && st.line > 0 ? st.line : 0;
      const e = Number.isSafeInteger(st?.endLine) && st.endLine >= s ? st.endLine : s;
      const len = s > 0 ? e - s + 1 : 0;
      if (len <= 0 || cursor + len > lines.length) return null;
      if (targetLine >= s && targetLine <= e) return lines[cursor + (targetLine - s)] ?? null;
      cursor += len;
    }
    return null;
  }
  const idx = targetLine - startLine;
  return idx >= 0 && idx < lines.length ? lines[idx] : null;
}

export function describeExportPayload(model, review, advice, withNotes = false, opts = {}) {
  const effectiveScope = collectEffectiveRevokedScope(review, opts.revokedScope);
  const hasRevoked =
    effectiveScope.excludedPaths.length > 0 ||
    effectiveScope.revokedPaths.length > 0 ||
    effectiveScope.revokedSnippetIds.length > 0 ||
    effectiveScope.revokedSpans.length > 0;
  const origTask = review?.task ?? model?.metadata?.task ?? '';
  const hasTaskSecretRedaction =
    typeof origTask === 'string' && redactSecrets(origTask, { redactLocalPaths: true }) !== origTask;
  const hasRedactions =
    hasRevoked ||
    hasTaskSecretRedaction ||
    Boolean(review?.ai?.revokedMidRun) ||
    Boolean(review?.ai?.liveStateUnavailable) ||
    Boolean(review?.importMeta?.redactions?.length);

  const included = [
    'Đồ thị phụ thuộc, danh sách tệp, yêu cầu task và cấu trúc phiên (sessionSchema: 2)',
    'Quyết định reviewer (results, findings, links, viewed, testsFailed, outside, openIssues)',
    'Dữ liệu CI / bằng chứng (nếu có) và quan sát không mang tính tự xác nhận (observations)',
  ];
  if (review?.ai) {
    included.push('Kết quả AI đã lọc theo allowlist, trạng thái 5 nhóm của từng gói và verificationScope chỉ đọc');
  }
  if (withNotes) {
    included.push('Ghi chú riêng và các bước tái hiện (ngoài phạm vi đã thu hồi)');
  }

  const excluded = [
    'Xác nhận gửi/duyệt (confirm = false, proofs = {}, approvedContexts = [], confirmedPlanId = null)',
    'Khóa API, Authorization/Bearer, mã ghép nối 36 ký tự, env, headers và đường dẫn cục bộ',
    'Khóa thực thi nội bộ (executionKey, packets, nextPlan, prompt thô)',
  ];
  if (!withNotes) {
    excluded.push('Ghi chú riêng của reviewer và các bước tái hiện thủ công (tắt mặc định)');
  }
  if (hasRedactions) {
    excluded.push(
      'Mã nguồn, trích dẫn, ghi chú và chi tiết phát hiện thuộc phạm vi đã thu hồi/loại trừ (giữ nhãn chặn trung tính)',
    );
  }

  return {
    withNotes: Boolean(withNotes),
    hasRedactions,
    excludedPathsCount: effectiveScope.excludedPaths.length,
    revokedPathsCount: effectiveScope.revokedPaths.length,
    revokedSpansCount: effectiveScope.revokedSpans.length + effectiveScope.revokedSnippetIds.length,
    included,
    excluded,
    redactedSummary: hasRedactions
      ? 'Có phạm vi thu hồi/loại trừ: tệp xuất sẽ lược mã nguồn và nội dung liên quan, chỉ mở ở chế độ lịch sử chỉ đọc.'
      : 'Không có phạm vi thu hồi; vẫn tự động khử bí mật, khóa API và mã ghép nối.',
  };
}

function sanitizeModelCore(
  target,
  effectiveScope,
  redactOpts,
  redactions,
  { includeSpans = false, priorTokens = null, contextMeta = null } = {},
) {
  // Capture original per-side line spans and name indexes before nodes[] are mutated.
  const origNodeSideSpans = new Map();
  const origNodesByPathName = new Map();
  const origNodesByName = new Map();
  if (Array.isArray(target.nodes)) {
    for (const node of target.nodes) {
      if (!node || typeof node.id !== 'string' || !node.id) continue;
      const entry = { old: [], current: [] };
      for (const side of ['old', 'current']) {
        const v = node[side];
        if (!v) continue;
        if (node.kind === 'module' && Array.isArray(v.statementSpans) && v.statementSpans.length > 0) {
          for (const sp of v.statementSpans) {
            if (sp && Number.isSafeInteger(sp.line) && sp.line > 0) {
              const endLine = Number.isSafeInteger(sp.endLine) && sp.endLine >= sp.line ? sp.endLine : sp.line;
              entry[side].push({ startLine: sp.line, endLine });
            }
          }
        } else if (Number.isSafeInteger(v.line) && v.line > 0) {
          const lineCount =
            typeof v.code === 'string' && v.code.length > 0
              ? v.code.replace(/\r\n/g, '\n').split('\n').length
              : 1;
          entry[side].push({ startLine: v.line, endLine: v.line + Math.max(lineCount - 1, 0) });
        }
      }
      origNodeSideSpans.set(node.id, entry);
      const normNodePath = normalizeRelativePath(node.path || '');
      if (typeof node.name === 'string' && node.name && node.name !== '[REDACTED]') {
        if (normNodePath) {
          const pnKey = `${normNodePath}\0${node.name}`;
          if (!origNodesByPathName.has(pnKey)) origNodesByPathName.set(pnKey, []);
          origNodesByPathName.get(pnKey).push({ id: node.id, path: normNodePath, spans: entry });
        }
        if (!origNodesByName.has(node.name)) origNodesByName.set(node.name, []);
        origNodesByName.get(node.name).push({ id: node.id, path: normNodePath, spans: entry });
      }
    }
  }
  // 1. Redact revoked files and spans in files[]. Check excluded scope BEFORE recognizing prior tokens.
  for (const file of target.files || []) {
    if (!file || typeof file.path !== 'string') continue;
    if (isPathInRevokedScope(file.path, effectiveScope)) {
      const anonPath = redactPathToken(file.path);
      const hadContent = Boolean(file.old || file.current);
      file.path = anonPath;
      file.old = '';
      file.current = '';
      if (includeSpans || hadContent) {
        redactions.push({ kind: 'file', path: anonPath, reason: 'revoked_scope' });
      }
      continue;
    }
    if (
      isExactRedactedPathToken(file.path) &&
      !file.old &&
      !file.current &&
      priorTokens?.pathTokens?.has(file.path)
    ) {
      continue;
    }
    if (includeSpans) {
      const pathSpans = effectiveScope.revokedSpans.filter(
        (rs) => rs.path && rs.path === normalizeRelativePath(file.path),
      );
      for (const rs of pathSpans) {
        if (!rs.side || rs.side === 'old') file.old = redactLinesInCode(file.old, 1, rs.startLine, rs.endLine);
        if (!rs.side || rs.side === 'current') {
          file.current = redactLinesInCode(file.current, 1, rs.startLine, rs.endLine);
        }
        redactions.push({
          kind: 'span',
          path: file.path,
          nodeId: rs.nodeId,
          side: rs.side,
          startLine: rs.startLine,
          endLine: rs.endLine,
          reason: 'revoked_scope',
        });
      }
    }
    if (
      redactSecrets(file.path, redactOpts) !== file.path ||
      (typeof file.old === 'string' && redactSecrets(file.old, redactOpts) !== file.old) ||
      (typeof file.current === 'string' && redactSecrets(file.current, redactOpts) !== file.current)
    ) {
      redactions.push({ kind: 'secret_redaction', path: file.path, reason: 'secret_redacted' });
    }
  }

  // 2. Redact revoked nodes, steps, and call examples in nodes[], remapping node IDs safely.
  // Check excluded scope BEFORE recognizing prior redacted tokens so real prefix-colliding files are redacted.
  const redactedNodeIds = new Map();
  const revokedNodeNewIds = new Set();
  for (const node of target.nodes || []) {
    if (!node || typeof node.path !== 'string') continue;
    const wholeRevoked = isPathInRevokedScope(node.path, effectiveScope);
    if (
      !wholeRevoked &&
      isExactRedactedNodeToken(node.id) &&
      isExactRedactedPathToken(node.path) &&
      node.name === '[REDACTED]' &&
      priorTokens?.nodeTokens?.has(node.id)
    ) {
      revokedNodeNewIds.add(node.id);
      continue;
    }
    let effectiveNodeId = node.id;
    let anonPath = node.path;
    if (wholeRevoked) {
      effectiveNodeId = redactNodeIdToken(node.id);
      anonPath = redactPathToken(node.path);
      redactedNodeIds.set(node.id, effectiveNodeId);
      revokedNodeNewIds.add(effectiveNodeId);
      node.id = effectiveNodeId;
      node.path = anonPath;
      node.name = '[REDACTED]';
    }
    for (const side of ['old', 'current']) {
      const v = node[side];
      if (!v) continue;
      if (wholeRevoked) {
        if (v.id !== undefined) v.id = effectiveNodeId;
        if (v.name !== undefined) v.name = '[REDACTED]';
        if (v.path !== undefined) v.path = anonPath;
        v.code = '';
        v.steps = [];
        if (Array.isArray(v.examples)) v.examples = [];
        if (Array.isArray(v.statementSpans)) v.statementSpans = [];
        if (v.unresolved !== undefined) v.unresolved = 0;
        redactions.push({ kind: 'node', path: anonPath, nodeId: effectiveNodeId, side, reason: 'revoked_scope' });
      } else {
        if (includeSpans) {
          const startLine = Number.isSafeInteger(v.line) ? v.line : 1;
          const codeLines = typeof v.code === 'string' ? v.code.replace(/\r\n/g, '\n').split('\n') : [];
          const endLine = startLine + Math.max(codeLines.length - 1, 0);
          // Match by path/nodeId/side WITHOUT pre-filtering on startLine + codeLines.length - 1
          // (module nodes concatenate non-contiguous statements so their real lines can exceed that range).
          const matchingSpans = effectiveScope.revokedSpans.filter((rs) => {
            if (rs.path && rs.path !== normalizeRelativePath(node.path)) return false;
            if (rs.nodeId && rs.nodeId !== effectiveNodeId && !redactedNodeIds.has(rs.nodeId)) return false;
            if (rs.side && rs.side !== side) return false;
            return true;
          });
          if (matchingSpans.length > 0) {
            let anyRedactedOnSide = false;
            const isModule = node.kind === 'module';
            const origStatementSpans = Array.isArray(v.statementSpans) ? v.statementSpans : null;
            if (isModule) {
              if (origStatementSpans && origStatementSpans.length > 0) {
                const modRed = redactModuleCodeBySpans(v.code, origStatementSpans, matchingSpans);
                v.code = modRed.code;
                v.statementSpans = modRed.statementSpans;
                if (modRed.statementSpans.length > 0) {
                  v.line = modRed.statementSpans[0].line;
                }
                anyRedactedOnSide = modRed.touched;
              } else {
                // Legacy module node without statementSpans cannot prove which lines belong to matchingSpans: fail closed.
                v.code = '';
                v.steps = [];
                if (Array.isArray(v.examples)) v.examples = [];
                if (v.unresolved !== undefined) v.unresolved = 0;
                anyRedactedOnSide = true;
              }
            } else {
              for (const rs of matchingSpans) {
                if (spanOverlaps(startLine, endLine, rs)) {
                  v.code = redactLinesInCode(v.code, startLine, rs.startLine, rs.endLine);
                  anyRedactedOnSide = true;
                }
              }
            }
            const activeSpans = isModule ? v.statementSpans : null;

            if (Array.isArray(v.steps)) {
              v.steps = v.steps
                .filter((st) => {
                  if (!st || !Number.isSafeInteger(st.line)) return false;
                  const hasEnd = Number.isSafeInteger(st.endLine) && st.endLine >= st.line;
                  if (hasEnd) return !anySpanOverlaps(st.line, st.endLine, matchingSpans);
                  if (anySpanOverlaps(st.line, st.line, matchingSpans)) return false;
                  if (!anyRedactedOnSide) return true;
                  // Legacy step without endLine: allow only if full normalized text verifies on the surviving single line.
                  const normText = String(st.text || '').replace(/\s+/g, ' ').trim();
                  if (!normText) return false;
                  const single = getSafeSingleLineText(v.code, startLine, st.line, activeSpans);
                  return typeof single === 'string' && single.replace(/\s+/g, ' ').includes(normText);
                })
                .map((st) => {
                  if (!st.guard) return st;
                  const hasGuardSpans = Array.isArray(st.guardSpans) && st.guardSpans.length > 0;
                  if (hasGuardSpans) {
                    const guardHit = st.guardSpans.some(
                      (sp) => Array.isArray(sp) && sp.length >= 2 && anySpanOverlaps(sp[0], sp[1], matchingSpans),
                    );
                    if (guardHit) return { ...st, guard: '', guardSpans: [] };
                    return st;
                  }
                  if (anyRedactedOnSide) return { ...st, guard: '' };
                  return st;
                });
            }

            if (Array.isArray(v.examples)) {
              const prevCount = v.examples.length;
              v.examples = v.examples.filter((ex) => {
                if (!ex || !Number.isSafeInteger(ex.line)) return false;
                const hasEnd = Number.isSafeInteger(ex.endLine) && ex.endLine >= ex.line;
                if (hasEnd) return !anySpanOverlaps(ex.line, ex.endLine, matchingSpans);
                if (anySpanOverlaps(ex.line, ex.line, matchingSpans)) return false;
                if (!anyRedactedOnSide) return true;
                // Legacy example without endLine: allow only if full name verifies on the surviving single line.
                const normName = String(ex.name || '').replace(/\s+/g, ' ').trim();
                if (!normName) return false;
                const single = getSafeSingleLineText(v.code, startLine, ex.line, activeSpans);
                return typeof single === 'string' && single.replace(/\s+/g, ' ').includes(normName);
              });
              if (v.unresolved !== undefined && (anyRedactedOnSide || v.examples.length < prevCount)) {
                v.unresolved = v.examples.length;
              }
            } else if (v.unresolved !== undefined && anyRedactedOnSide) {
              v.unresolved = 0;
            }
          }
        }
        if (typeof v.code === 'string' && redactSecrets(v.code, redactOpts) !== v.code) {
          redactions.push({ kind: 'secret_redaction', path: node.path, reason: 'secret_redacted' });
        }
      }
    }
  }

  // Remap redacted node IDs across edges, impacts, contracts, and prior redactions so graph invariants hold.
  if (redactedNodeIds.size > 0) {
    for (const edge of target.edges || []) {
      edge.from = redactedNodeIds.get(edge.from) || edge.from;
      edge.to = redactedNodeIds.get(edge.to) || edge.to;
    }
    for (const imp of target.impacts || []) {
      imp.id = redactedNodeIds.get(imp.id) || imp.id;
      if (Array.isArray(imp.old)) imp.old = imp.old.map((id) => redactedNodeIds.get(id) || id);
      if (Array.isArray(imp.current)) imp.current = imp.current.map((id) => redactedNodeIds.get(id) || id);
    }
    for (const c of target.stats?.contracts || []) {
      if (c?.owner && redactedNodeIds.has(c.owner)) c.owner = redactedNodeIds.get(c.owner);
    }
    for (const r of redactions) {
      if (r?.nodeId && redactedNodeIds.has(r.nodeId)) r.nodeId = redactedNodeIds.get(r.nodeId);
    }
  }

  // 3. Redact edge invocations/guards touching revoked nodes or spans.
  const nodesById = new Map((target.nodes || []).map((n) => [n.id, n]));
  for (const edge of target.edges || []) {
    const fromNode = nodesById.get(edge.from);
    const toNode = nodesById.get(edge.to);
    const edgeRevoked =
      revokedNodeNewIds.has(edge.from) ||
      revokedNodeNewIds.has(edge.to) ||
      (fromNode && isPathInRevokedScope(fromNode.path, effectiveScope)) ||
      (toNode && isPathInRevokedScope(toNode.path, effectiveScope));
    for (const side of ['old', 'current']) {
      if (!Array.isArray(edge[side])) continue;
      const fromSideSpans =
        includeSpans && fromNode
          ? effectiveScope.revokedSpans.filter((rs) => {
              if (rs.path && rs.path !== normalizeRelativePath(fromNode.path)) return false;
              if (rs.nodeId && rs.nodeId !== fromNode.id && !redactedNodeIds.has(rs.nodeId)) return false;
              if (rs.side && rs.side !== side) return false;
              return true;
            })
          : [];
      const viaSource = contextMeta || target.contextMeta;
      const viaList = viaSource?.edgeSiteViaPaths?.[side];
      const viaMatch = Array.isArray(viaList)
        ? viaList.find(
            (ve) =>
              ve &&
              ve.from === edge.from &&
              ve.to === edge.to &&
              (edge.kind ? ve.kind === edge.kind : ve.kind !== 'ref'),
          )
        : null;
      const viaSites = Array.isArray(viaMatch?.sites) ? viaMatch.sites : null;
      for (let siteIdx = 0; siteIdx < edge[side].length; siteIdx++) {
        const site = edge[side][siteIdx];
        if (!site || typeof site !== 'object') continue;
        const siteStart = Number.isSafeInteger(site.line) && site.line > 0 ? site.line : 0;
        const hasSiteEnd = Number.isSafeInteger(site.endLine) && site.endLine >= siteStart && siteStart > 0;
        const siteEnd = hasSiteEnd ? site.endLine : siteStart;
        const vs = viaSites
          ? viaSites.find((v) => v && v.siteIndex === siteIdx) ||
            (siteStart > 0 ? viaSites.find((v) => v && v.line === siteStart) : null) ||
            viaSites[siteIdx] ||
            null
          : null;
        // Persist boolean blocked marker when any intermediate viaPath is excluded so both
        // sanitizeReportForOutput() and portable() -> importSession() stay fail-closed without storing excluded paths.
        const siteViaRevoked = Boolean(
          site.viaRevoked ||
            vs?.viaRevoked ||
            (Array.isArray(vs?.viaPaths) && vs.viaPaths.some((vp) => isPathInRevokedScope(vp, effectiveScope))),
        );
        let siteRevoked =
          edgeRevoked ||
          siteViaRevoked ||
          (includeSpans &&
            fromNode &&
            isSpanInRevokedScope(
              {
                path: fromNode.path,
                nodeId: fromNode.id,
                side,
                line: siteStart || null,
                ...(siteStart > 0 ? { span: { startLine: siteStart, endLine: siteEnd } } : {}),
              },
              effectiveScope,
            ));
        // Legacy call sites without endLine: when revocation touches the caller side, fail closed
        // unless the full invocation (and expr) can be verified on the single surviving line.
        if (!siteRevoked && includeSpans && fromNode && fromSideSpans.length > 0 && !hasSiteEnd) {
          const fromSide = fromNode[side];
          const normInvocation = String(site.invocation || '').replace(/\s+/g, ' ').trim();
          const normExpr = String(site.expr || '').replace(/\s+/g, ' ').trim();
          if (!fromSide || !siteStart || !normInvocation) {
            siteRevoked = true;
          } else {
            const fromStart = Number.isSafeInteger(fromSide.line) && fromSide.line > 0 ? fromSide.line : 1;
            const singleLine = getSafeSingleLineText(
              fromSide.code,
              fromStart,
              siteStart,
              fromNode.kind === 'module' ? fromSide.statementSpans : null,
            );
            const normSingle = typeof singleLine === 'string' ? singleLine.replace(/\s+/g, ' ') : '';
            if (
              !normSingle ||
              !normSingle.includes(normInvocation) ||
              (normExpr && !normSingle.includes(normExpr))
            ) {
              siteRevoked = true;
            }
          }
        }
        if (siteRevoked) {
          if (siteViaRevoked) site.viaRevoked = true;
          site.invocation = '[REDACTED]';
          site.guard = '';
          if (Array.isArray(site.guardSpans)) site.guardSpans = [];
          site.expr = '';
        } else if (site.guard && includeSpans && fromSideSpans.length > 0) {
          const hasGuardSpans = Array.isArray(site.guardSpans) && site.guardSpans.length > 0;
          if (hasGuardSpans) {
            const guardHit = site.guardSpans.some(
              (sp) => Array.isArray(sp) && sp.length >= 2 && anySpanOverlaps(sp[0], sp[1], fromSideSpans),
            );
            if (guardHit) {
              site.guard = '';
              site.guardSpans = [];
            }
          } else {
            site.guard = '';
          }
        }
      }
    }
  }

  // 4. Redact diagnostics and contracts in stats.
  if (Array.isArray(target.stats?.diagnostics)) {
    for (const d of target.stats.diagnostics) {
      if (d && isPathInRevokedScope(d.path, effectiveScope)) {
        const anonPath = redactPathToken(d.path);
        d.path = anonPath;
        d.text = 'Đã lược nội dung do thu hồi phạm vi.';
        redactions.push({ kind: 'diagnostic', path: anonPath, reason: 'revoked_scope' });
      }
    }
  }
  if (Array.isArray(target.stats?.contracts)) {
    for (const c of target.stats.contracts) {
      if (
        c &&
        ((c.path && isPathInRevokedScope(c.path, effectiveScope)) ||
          (c.owner && revokedNodeNewIds.has(c.owner)))
      ) {
        const anonPath = c.path ? redactPathToken(c.path) : undefined;
        if (anonPath) c.path = anonPath;
        c.text = 'Đã lược nội dung do thu hồi phạm vi.';
        redactions.push({ kind: 'contract', ...(anonPath ? { path: anonPath } : {}), reason: 'revoked_scope' });
      }
    }
  }

  // 5. Redact metadata secrets, skipped entries, checks, and examples.
  if (isPlainObject(target.metadata)) {
    target.metadata.title = redactSecrets(target.metadata.title ?? '', redactOpts);
    target.metadata.task = redactSecrets(target.metadata.task ?? '', redactOpts);
    if (Array.isArray(target.metadata.skipped)) {
      const nextSkipped = target.metadata.skipped.filter((p) => !isPathInRevokedScope(p, effectiveScope));
      if (nextSkipped.length !== target.metadata.skipped.length) {
        target.metadata.skipped = nextSkipped;
        redactions.push({ kind: 'skipped', reason: 'revoked_scope' });
      }
    }
    if (Array.isArray(target.metadata.checks)) {
      const isNodeIdRevoked = (nid) => {
        if (typeof nid !== 'string' || !nid) return false;
        if (
          redactedNodeIds.has(nid) ||
          revokedNodeNewIds.has(nid) ||
          isPathInRevokedScope(inferPathFromNodeId(nid), effectiveScope)
        ) {
          return true;
        }
        // Short symbol with no path/ID: if every matching node belongs to an excluded/revoked file, redact identifiers too.
        if (!nid.includes('::') && !nid.includes('#')) {
          const byName = origNodesByName.get(nid) || [];
          if (
            byName.length > 0 &&
            byName.every(
              (m) =>
                isPathInRevokedScope(m.path, effectiveScope) ||
                redactedNodeIds.has(m.id) ||
                revokedNodeNewIds.has(m.id),
            )
          ) {
            return true;
          }
        }
        return false;
      };
      for (const ch of target.metadata.checks) {
        if (!ch || typeof ch !== 'object') continue;
        const pathRevoked = Boolean(ch.path && isPathInRevokedScope(ch.path, effectiveScope));
        const symbolRevoked = isNodeIdRevoked(ch.symbol);
        const entryNodeRevoked = isNodeIdRevoked(ch.entryNodeId);
        const nodeIdRevoked = isNodeIdRevoked(ch.nodeId);
        if (pathRevoked || symbolRevoked || entryNodeRevoked || nodeIdRevoked) {
          const anonPath = ch.path ? redactPathToken(ch.path) : undefined;
          if (anonPath) ch.path = anonPath;
          if (ch.symbol !== undefined) ch.symbol = '[REDACTED]';
          if (ch.entryNodeId !== undefined) ch.entryNodeId = '[REDACTED]';
          if (ch.nodeId !== undefined) ch.nodeId = '[REDACTED]';
          ch.name = '[REDACTED]';
          ch.detail = 'Đã lược nội dung do thu hồi phạm vi.';
          ch.suggestion = '';
          redactions.push({ kind: 'check', ...(anonPath ? { path: anonPath } : {}), reason: 'revoked_scope' });
        } else {
          const effectivePath = normalizeRelativePath(
            ch.path ||
              inferPathFromNodeId(ch.entryNodeId) ||
              inferPathFromNodeId(ch.nodeId) ||
              inferPathFromNodeId(ch.symbol) ||
              '',
          );
          const chSide =
            ch.side === 'old' || ch.snapshot === 'old'
              ? 'old'
              : ch.side === 'current' || ch.snapshot === 'current'
                ? 'current'
                : null;
          const sidesToCheck = chSide ? [chSide] : ['old', 'current'];
          const checkNodeIds = [ch.entryNodeId, ch.nodeId, ch.symbol].filter(
            (id) => typeof id === 'string' && id.length > 0,
          );
          const resolvedCandidates = [];
          for (const nid of checkNodeIds) {
            if (origNodeSideSpans.has(nid)) {
              resolvedCandidates.push({
                id: nid,
                path: inferPathFromNodeId(nid) || effectivePath,
                spans: origNodeSideSpans.get(nid),
              });
            } else if (effectivePath && origNodesByPathName.has(`${effectivePath}\0${nid}`)) {
              for (const m of origNodesByPathName.get(`${effectivePath}\0${nid}`)) {
                resolvedCandidates.push(m);
              }
            } else if (!effectivePath && origNodesByName.has(nid)) {
              for (const m of origNodesByName.get(nid)) {
                resolvedCandidates.push(m);
              }
            } else {
              resolvedCandidates.push({
                id: effectivePath && !nid.includes('::') ? `${effectivePath}::${nid}` : nid,
                path: effectivePath || inferPathFromNodeId(nid),
                spans: null,
              });
            }
          }
          let spanRevoked = false;
          if (Number.isSafeInteger(ch.line) && ch.line > 0) {
            if (effectivePath && isSpanInRevokedScope({ path: effectivePath, side: chSide, line: ch.line }, effectiveScope)) {
              spanRevoked = true;
            } else {
              for (const cand of resolvedCandidates) {
                if (
                  isSpanInRevokedScope(
                    { path: cand.path || effectivePath, nodeId: cand.id, side: chSide, line: ch.line },
                    effectiveScope,
                  )
                ) {
                  spanRevoked = true;
                  break;
                }
              }
            }
          } else {
            for (const cand of resolvedCandidates) {
              const candPath = cand.path || effectivePath;
              if (isSpanInRevokedScope({ path: candPath, nodeId: cand.id, side: chSide }, effectiveScope)) {
                spanRevoked = true;
                break;
              }
              if (cand.spans) {
                for (const sd of sidesToCheck) {
                  if (
                    cand.spans[sd].some((sp) =>
                      isSpanInRevokedScope({ path: candPath, nodeId: cand.id, side: sd, span: sp }, effectiveScope),
                    )
                  ) {
                    spanRevoked = true;
                    break;
                  }
                }
              }
              if (spanRevoked) break;
            }
            // Fail closed when the check lacks line/resolvable spans on a file+side that has revoked spans.
            if (!spanRevoked && effectivePath) {
              const hasFileSideRevSpan = effectiveScope.revokedSpans.some(
                (rs) =>
                  (!rs.path || rs.path === effectivePath) &&
                  (!rs.side || !chSide || rs.side === chSide),
              );
              if (hasFileSideRevSpan) {
                const provenSafe =
                  resolvedCandidates.length > 0 &&
                  resolvedCandidates.every(
                    (c) => c.spans && sidesToCheck.some((sd) => c.spans[sd].length > 0),
                  );
                if (!provenSafe) spanRevoked = true;
              }
            }
          }
          if (spanRevoked) {
            ch.detail = 'Đã lược nội dung do thu hồi phạm vi.';
            ch.suggestion = '';
            redactions.push({ kind: 'check', ...(effectivePath ? { path: effectivePath } : {}), reason: 'revoked_scope' });
          } else {
            if (typeof ch.detail === 'string') ch.detail = redactSecrets(ch.detail, redactOpts);
            if (typeof ch.suggestion === 'string') ch.suggestion = redactSecrets(ch.suggestion, redactOpts);
          }
        }
      }
    }
    if (isPlainObject(target.metadata.examples)) {
      for (const [k, ex] of Object.entries(target.metadata.examples)) {
        if (
          isPathInRevokedScope(k, effectiveScope) ||
          (ex && isSpanInRevokedScope({ path: ex.path, line: ex.line }, effectiveScope))
        ) {
          delete target.metadata.examples[k];
          redactions.push({ kind: 'example', reason: 'revoked_scope' });
        }
      }
    }
    if (isPlainObject(target.metadata.github)) {
      const gh = target.metadata.github;
      if (Array.isArray(gh.duplicatePaths)) {
        gh.duplicatePaths = gh.duplicatePaths.map((p) => {
          if (typeof p === 'string' && isPathInRevokedScope(p, effectiveScope)) {
            redactions.push({ kind: 'github_coverage', reason: 'revoked_scope' });
            return redactPathToken(p);
          }
          return typeof p === 'string' ? redactSecrets(p, redactOpts) : p;
        });
      }
      if (isPlainObject(gh.coverage)) {
        for (const groupKey of ['analyzed', 'skipped', 'unverified']) {
          if (!Array.isArray(gh.coverage[groupKey])) continue;
          for (const entry of gh.coverage[groupKey]) {
            if (!isPlainObject(entry)) continue;
            if (typeof entry.path === 'string' && isPathInRevokedScope(entry.path, effectiveScope)) {
              entry.path = redactPathToken(entry.path);
              redactions.push({ kind: 'github_coverage', reason: 'revoked_scope' });
            }
            if (
              typeof entry.previousPath === 'string' &&
              isPathInRevokedScope(entry.previousPath, effectiveScope)
            ) {
              entry.previousPath = redactPathToken(entry.previousPath);
              redactions.push({ kind: 'github_coverage', reason: 'revoked_scope' });
            }
            if (typeof entry.detail === 'string') {
              entry.detail = redactSecrets(entry.detail, redactOpts);
            }
          }
        }
      }
      // DF-509: redact revoked paths and secrets inside metadata.github.context & metadata.github.ci.
      if (isPlainObject(gh.context)) {
        const ctx = gh.context;
        const sanitizeMatchedIds = (ids) => {
          if (!Array.isArray(ids)) return [];
          return ids.map((id) => {
            if (redactedNodeIds.has(id)) return redactedNodeIds.get(id);
            const inferred = inferPathFromNodeId(id);
            if (inferred && isPathInRevokedScope(inferred, effectiveScope)) {
              redactions.push({ kind: 'github_context', reason: 'revoked_scope' });
              return redactNodeIdToken(id);
            }
            return id;
          });
        };
        if (Array.isArray(ctx.requirements)) {
          for (const req of ctx.requirements) {
            if (!isPlainObject(req)) continue;
            req.matchedNodeIds = sanitizeMatchedIds(req.matchedNodeIds);
            if (typeof req.location === 'string' && isLocationInRevokedScope(req.location, effectiveScope)) {
              req.location = '[REDACTED]';
              redactions.push({ kind: 'github_context', reason: 'revoked_scope' });
            }
          }
        }
        if (Array.isArray(ctx.conflicts)) {
          for (const conflict of ctx.conflicts) {
            if (!isPlainObject(conflict)) continue;
            conflict.matchedNodeIds = sanitizeMatchedIds(conflict.matchedNodeIds);
            if (typeof conflict.location === 'string' && isLocationInRevokedScope(conflict.location, effectiveScope)) {
              conflict.location = '[REDACTED]';
              redactions.push({ kind: 'github_context', reason: 'revoked_scope' });
            }
          }
        }
        if (Array.isArray(ctx.unmentionedChanges)) {
          for (const item of ctx.unmentionedChanges) {
            if (!isPlainObject(item)) continue;
            if (
              (typeof item.path === 'string' && isPathInRevokedScope(item.path, effectiveScope)) ||
              (item.nodeId && (redactedNodeIds.has(item.nodeId) || revokedNodeNewIds.has(item.nodeId)))
            ) {
              item.path = typeof item.path === 'string' ? redactPathToken(item.path) : item.path;
              item.name = '[REDACTED]';
              item.location = '[REDACTED]';
              if (item.nodeId) {
                item.nodeId = redactedNodeIds.get(item.nodeId) || redactNodeIdToken(item.nodeId);
              }
              redactions.push({ kind: 'github_context', reason: 'revoked_scope' });
            }
          }
        }
        delete ctx._searchableCorpus;
      }
      if (isPlainObject(gh.ci)) {
        gh.ci = redactDeep(gh.ci, redactOpts);
      }
    }
    if (isPlainObject(target.metadata.localGit)) {
      const lg = target.metadata.localGit;
      if (isPlainObject(lg.coverage)) {
        for (const groupKey of ['analyzed', 'skipped', 'unverified']) {
          if (!Array.isArray(lg.coverage[groupKey])) continue;
          for (const entry of lg.coverage[groupKey]) {
            if (!isPlainObject(entry)) continue;
            if (typeof entry.path === 'string' && isPathInRevokedScope(entry.path, effectiveScope)) {
              entry.path = redactPathToken(entry.path);
              redactions.push({ kind: 'local_git_coverage', reason: 'revoked_scope' });
            }
            if (
              typeof entry.previousPath === 'string' &&
              isPathInRevokedScope(entry.previousPath, effectiveScope)
            ) {
              entry.previousPath = redactPathToken(entry.previousPath);
              redactions.push({ kind: 'local_git_coverage', reason: 'revoked_scope' });
            }
          }
        }
      }
      if (Array.isArray(lg.modeChanges)) {
        for (const mc of lg.modeChanges) {
          if (!isPlainObject(mc)) continue;
          if (typeof mc.path === 'string' && isPathInRevokedScope(mc.path, effectiveScope)) {
            mc.path = redactPathToken(mc.path);
            redactions.push({ kind: 'local_git_coverage', reason: 'revoked_scope' });
          }
        }
      }
      if (isPlainObject(lg.rawByteComparison) && Array.isArray(lg.rawByteComparison.affectedPaths)) {
        lg.rawByteComparison.affectedPaths = lg.rawByteComparison.affectedPaths.map((p) => {
          if (typeof p === 'string' && isPathInRevokedScope(p, effectiveScope)) {
            redactions.push({ kind: 'local_git_coverage', reason: 'revoked_scope' });
            return redactPathToken(p);
          }
          return p;
        });
      }
    }
  }

  // 6. Strip path/line on evidence scenarios pointing inside revoked scope.
  if (isPlainObject(target.evidence) && Array.isArray(target.evidence.scenarios)) {
    for (const s of target.evidence.scenarios) {
      if (s && typeof s.path === 'string' && isPathInRevokedScope(s.path, effectiveScope)) {
        delete s.path;
        delete s.line;
        redactions.push({ kind: 'evidence', reason: 'revoked_scope' });
      }
    }
  }

  return { redactedNodeIds, revokedNodeNewIds, nodesById };
}

export function portable(model, review = {}, advice = { items: [], cases: [] }, withNotes = false, opts = {}) {
  const redactOpts = {
    env: opts.env || null,
    secretEnvOnly: true,
    secrets: opts.secrets || [],
    redactLocalPaths: true,
  };
  // DF-606: Full revocation or expired auth lease exports a neutral redacted skeleton only.
  if (isPrivateGitHubModel(model)) {
    const authState = review?.privateAuthState || model?.metadata?.github?.privateBridge?.authState;
    if (
      authState?.status === 'repo_revoked' ||
      authState?.status === 'account_revoked' ||
      authState?.status === 'lease_expired'
    ) {
      const isLease = authState.status === 'lease_expired';
      const blockerCount = Number(authState.neutralBlockerCount || review?.privateNeutralBlockers || 0);
      return redactDeep(
        {
          schema: model?.schema || 1,
          files: [],
          nodes: [],
          edges: [],
          stats: { diagnostics: [], contracts: [] },
          impacts: [],
          metadata: buildRedactedPrivateMetadata(model, authState),
          openIssues:
            blockerCount > 0
              ? [{ title: PRIVATE_REVOKED_BLOCKER_TITLE, count: blockerCount, redacted: true }]
              : [],
          observations: [],
          revocationRedacted: !isLease,
          leaseExpiredRedacted: isLease,
          session: {
            sessionSchema: SESSION_SCHEMA,
            exportedWithNotes: false,
            scope: { dir: '', excludedPaths: [], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
            redactions: [
              {
                kind: 'private_auth',
                reason: isLease ? 'auth_lease_expired' : authState.reason || 'access_revoked',
              },
            ],
            decisions: {
              results: {},
              findings: {},
              links: {},
              viewed: [],
              testsFailed: false,
              outside: false,
              summary: '',
              retainedAI: [],
              carried: [],
            },
          },
        },
        redactOpts,
      );
    }
  }
  const effectiveScope = collectEffectiveRevokedScope(review, opts.revokedScope);
  const redactions = [];
  const priorRedactions = Array.isArray(review?.importMeta?.redactions) ? review.importMeta.redactions : [];
  for (const r of priorRedactions) {
    if (isPlainObject(r) && typeof r.kind === 'string') redactions.push({ ...r });
  }

  const cloned = structuredClone({
    schema: model.schema,
    files: model.files || [],
    nodes: model.nodes || [],
    edges: model.edges || [],
    stats: model.stats || { diagnostics: [] },
    impacts: model.impacts || [],
    metadata: { ...(model.metadata || {}), task: review.task ?? model.metadata?.task ?? '' },
    ...(review.evidence ? { evidence: review.evidence } : {}),
  });

  // Track secret redactions on task or unrevoked source so importSession allows readOnlyHistory.
  const origTask = typeof cloned.metadata.task === 'string' ? cloned.metadata.task : '';
  if (redactSecrets(origTask, redactOpts) !== origTask) {
    redactions.push({ kind: 'secret_redaction', field: 'metadata.task', reason: 'secret_redacted' });
  }

  const origNodesById = new Map((model.nodes || []).map((n) => [n.id, n]));
  const priorTokens = collectPriorRedactedTokens(priorRedactions, review?.revokedScope, review?.ai);
  const { redactedNodeIds, revokedNodeNewIds, nodesById } = sanitizeModelCore(
    cloned,
    effectiveScope,
    redactOpts,
    redactions,
    { includeSpans: true, priorTokens, contextMeta: model.contextMeta || null },
  );

  // DF-605: persist non-verified localGit freshness status in both metadata and session decisions.
  const exportedLocalGitFreshness = (() => {
    const f = review?.localGitFreshness;
    if (!f || typeof f !== 'object' || !['verified', 'source_changed', 'unverified_offline', 'unverified_cancelled'].includes(f.status)) {
      return null;
    }
    return {
      status: f.status,
      ...(typeof f.reason === 'string' ? { reason: redactSecrets(f.reason, redactOpts) } : {}),
      ...(Array.isArray(f.changedParts) ? { changedParts: f.changedParts.filter((x) => typeof x === 'string') } : {}),
      ...(typeof f.checkedAt === 'string' ? { checkedAt: f.checkedAt } : {}),
    };
  })();
  if (isPlainObject(cloned.metadata?.localGit) && exportedLocalGitFreshness && exportedLocalGitFreshness.status !== 'verified') {
    cloned.metadata.localGit.exportedFreshness = exportedLocalGitFreshness;
  }

  // 6. Sanitize AI block with allowlist & secret redaction.
  const sanitizedAi = sanitizeAiForExport(review.ai, effectiveScope, {
    ...redactOpts,
    redactions,
    priorTokens,
  });

  // 7. Preserve blockers neutrally and strip notes/details in revoked scope (even when withNotes=true).
  const candidateItems = new Map();
  for (const item of [
    ...(review.carried || []),
    ...(review.retainedAI || []),
    ...(review.ai ? aiFindings(model, review.ai) : []),
    ...(advice?.items || []),
  ]) {
    if (item && typeof item.id === 'string' && !candidateItems.has(item.id)) {
      candidateItems.set(item.id, item);
    }
  }

  const exportedFindings = {};
  const exportedCarried = [];
  const carriedIds = new Set();
  const retainedMap = new Map(
    (review.retainedAI || []).filter((r) => r && typeof r.id === 'string').map((r) => [r.id, r]),
  );
  const carriedMap = new Map(
    (review.carried || []).filter((c) => c && typeof c.id === 'string').map((c) => [c.id, c]),
  );
  const exportedRetainedAI = [];
  const revokedTitles = new Set();

  for (const [fid, choice] of Object.entries(review.findings || {})) {
    if (!choice || typeof choice !== 'object') continue;
    const metaItem = candidateItems.get(fid) || null;
    const inRevoked = fid.startsWith('carry:revoked:') || isFindingInRevokedScope(fid, metaItem, effectiveScope);
    if (inRevoked) {
      if (choice.status === 'fail') {
        const neutral = fid.startsWith('carry:revoked:')
          ? {
              id: fid,
              title: REVOKED_BLOCKER_TITLE,
              detail: REVOKED_BLOCKER_DETAIL,
              action: REVOKED_BLOCKER_ACTION,
              kind: 'check',
              rule: 'carried',
              prior: true,
              redacted: true,
            }
          : buildNeutralRevokedBlocker(fid, metaItem);
        if (!carriedIds.has(neutral.id)) {
          carriedIds.add(neutral.id);
          exportedCarried.push(neutral);
        }
        exportedFindings[neutral.id] = { status: 'fail' };
        redactions.push({ kind: 'finding', id: neutral.id, reason: 'revoked_scope' });
        if (metaItem?.title) revokedTitles.add(metaItem.title);
      }
      continue;
    }

    if (choice.status === 'fail') {
      exportedFindings[fid] =
        withNotes && typeof choice.note === 'string' && choice.note.trim()
          ? { status: 'fail', note: redactSecrets(choice.note, redactOpts) }
          : { status: 'fail' };
      const ret = retainedMap.get(fid);
      if (ret) {
        exportedRetainedAI.push(redactDeep(ret, redactOpts));
      }
      const car = carriedMap.get(fid);
      if (car && !carriedIds.has(car.id)) {
        carriedIds.add(car.id);
        exportedCarried.push(redactDeep(car, redactOpts));
      }
    } else if (choice.status === 'pass') {
      // Never emit note when withNotes=false so advice() will not elevate pass to accepted.
      exportedFindings[fid] =
        withNotes && typeof choice.note === 'string' && choice.note.trim()
          ? { status: 'pass', note: redactSecrets(choice.note, redactOpts) }
          : { status: 'pass' };
    }
  }

  for (const car of review.carried || []) {
    if (!car || typeof car.id !== 'string' || carriedIds.has(car.id)) continue;
    if (car.id.startsWith('carry:revoked:') || isFindingInRevokedScope(car.id, car, effectiveScope)) {
      const neutral = car.id.startsWith('carry:revoked:')
        ? {
            id: car.id,
            title: REVOKED_BLOCKER_TITLE,
            detail: REVOKED_BLOCKER_DETAIL,
            action: REVOKED_BLOCKER_ACTION,
            kind: 'check',
            rule: 'carried',
            prior: true,
            redacted: true,
          }
        : buildNeutralRevokedBlocker(car.id, car);
      if (!carriedIds.has(neutral.id)) {
        carriedIds.add(neutral.id);
        exportedCarried.push(neutral);
      }
      if (review.findings?.[car.id]?.status === 'fail') {
        exportedFindings[neutral.id] = { status: 'fail' };
      }
      redactions.push({ kind: 'finding', id: neutral.id, reason: 'revoked_scope' });
    } else if (review.findings?.[car.id]?.status === 'fail') {
      carriedIds.add(car.id);
      exportedCarried.push(redactDeep(car, redactOpts));
    }
  }

  const openIssues = [
    ...new Set(
      (advice?.items || [])
        .filter((f) => f.tier === 'block' && f.rule !== 'test' && f.rule !== 'syntax')
        .map((f) => {
          if (revokedTitles.has(f.title) || isFindingInRevokedScope(f.id, f, effectiveScope)) {
            return REVOKED_BLOCKER_TITLE;
          }
          return redactSecrets(f.title, redactOpts);
        }),
    ),
  ];

  // Sanitize checklist results (strip notes when !withNotes OR when linked to a revoked node).
  const adviceRowsByKey = new Map();
  for (const c of advice?.cases || []) {
    if (c?.row?.key) adviceRowsByKey.set(c.row.key, c.row);
  }
  const exportedResults = {};
  for (const [rKey, rVal] of Object.entries(review.results || {})) {
    if (!rVal || typeof rVal !== 'object') continue;
    const linkedRow = adviceRowsByKey.get(rKey);
    const impactOldId = rKey.startsWith('impact:') ? rKey.slice('impact:'.length) : null;
    const outKey =
      impactOldId && redactedNodeIds.has(impactOldId)
        ? 'impact:' + redactedNodeIds.get(impactOldId)
        : impactOldId && isPathInRevokedScope(inferPathFromNodeId(impactOldId), effectiveScope)
          ? 'impact:' + redactNodeIdToken(impactOldId)
          : rKey;
    const rowTouchesRevoked =
      (impactOldId &&
        (redactedNodeIds.has(impactOldId) ||
          revokedNodeNewIds.has(impactOldId) ||
          isPathInRevokedScope(inferPathFromNodeId(impactOldId), effectiveScope))) ||
      (Array.isArray(linkedRow?.ids) &&
        linkedRow.ids.some((nid) => {
          const node = origNodesById.get(nid) || nodesById.get(nid);
          return (
            revokedNodeNewIds.has(nid) ||
            (node && isPathInRevokedScope(node.path, effectiveScope)) ||
            isPathInRevokedScope(inferPathFromNodeId(nid), effectiveScope)
          );
        }));
    const entry = {};
    if (rVal.status === 'pass' || rVal.status === 'fail') entry.status = rVal.status;
    if (withNotes && !rowTouchesRevoked && typeof rVal.note === 'string' && rVal.note.trim()) {
      entry.note = redactSecrets(rVal.note, redactOpts);
    } else if (rowTouchesRevoked && typeof rVal.note === 'string' && rVal.note.trim()) {
      redactions.push({ kind: 'note', location: outKey, reason: 'revoked_scope' });
    }
    if (Object.keys(entry).length > 0) exportedResults[outKey] = entry;
  }

  const exportedLinks = {};
  for (const [lk, ids] of Object.entries(review.links || {})) {
    if (Array.isArray(ids)) {
      exportedLinks[lk] = ids.map((id) => {
        if (redactedNodeIds.has(id)) return redactedNodeIds.get(id);
        const inferred = inferPathFromNodeId(id);
        if (inferred && isPathInRevokedScope(inferred, effectiveScope)) return redactNodeIdToken(id);
        return id;
      });
    }
  }

  const exportedScope = buildSanitizedExportedScope(
    cloned.metadata.dir || '',
    effectiveScope,
    redactedNodeIds,
    redactions,
    priorTokens,
  );

  let sharedNotes;
  if (withNotes) {
    sharedNotes = [];
    for (const n of review.notes || []) {
      if (!n || typeof n.location !== 'string' || typeof n.text !== 'string') continue;
      if (isLocationInRevokedScope(n.location, effectiveScope)) {
        redactions.push({ kind: 'note', location: '[REDACTED]', reason: 'revoked_scope' });
        continue;
      }
      sharedNotes.push({ location: n.location, text: redactSecrets(n.text, redactOpts) });
    }
    for (const [rKey, rVal] of Object.entries(exportedResults)) {
      if (rVal.note) sharedNotes.push({ location: rKey, text: rVal.note });
    }
    for (const [fKey, fVal] of Object.entries(exportedFindings)) {
      if (fVal.note) sharedNotes.push({ location: fKey, text: fVal.note });
    }
  }

  // Shared revoked-scope check for both conflictDecisions and conflictNotes (files, dirs, spans, matched nodes, and fail-closed stale records).
  const conflictScopeLookup = { origNodesById, nodesById, redactedNodeIds, revokedNodeNewIds };

  const exportedConflictDecisions = {};
  if (isPlainObject(review.conflictDecisions)) {
    for (const [ck, cv] of Object.entries(review.conflictDecisions)) {
      if (!isPlainObject(cv)) continue;
      const inRevokedScope = isConflictInRevokedScope(ck, model, review, effectiveScope, conflictScopeLookup);
      const entry = {
        key: typeof cv.key === 'string' ? cv.key : ck,
        id: typeof cv.id === 'string' ? cv.id : undefined,
        subject: typeof cv.subject === 'string' ? cv.subject : '',
        displaySubject: typeof cv.displaySubject === 'string' ? cv.displaySubject : undefined,
        conflictKind: typeof cv.conflictKind === 'string' ? cv.conflictKind : undefined,
        decision: typeof cv.decision === 'string' ? cv.decision : '',
        ...(typeof cv.chosenRef === 'string' && cv.chosenRef ? { chosenRef: cv.chosenRef } : {}),
        ...(typeof cv.chosenDisplayRef === 'string' && cv.chosenDisplayRef
          ? { chosenDisplayRef: cv.chosenDisplayRef }
          : {}),
        ...(!inRevokedScope && typeof cv.location === 'string' && cv.location.trim()
          ? { location: cv.location }
          : {}),
        ...(!inRevokedScope && Array.isArray(cv.locations)
          ? { locations: sanitizeExportedConflictScope(cv).locations }
          : {}),
        ...(!inRevokedScope && Array.isArray(cv.matchedNodeIds) && cv.matchedNodeIds.length > 0
          ? { matchedNodeIds: cv.matchedNodeIds.filter((id) => typeof id === 'string' && id.trim()) }
          : {}),
        ...(!inRevokedScope && cv.unverifiedPriorScope === true
          ? { unverifiedPriorScope: true }
          : {}),
        left: isPlainObject(cv.left) ? redactDeep(cv.left, redactOpts) : undefined,
        right: isPlainObject(cv.right) ? redactDeep(cv.right, redactOpts) : undefined,
        binding: typeof cv.binding === 'string' ? cv.binding : '',
        date: typeof cv.date === 'string' ? cv.date : undefined,
      };
      if (withNotes && typeof cv.note === 'string' && cv.note.trim()) {
        if (inRevokedScope) {
          redactions.push({ kind: 'note', location: ck, reason: 'revoked_scope' });
        } else {
          entry.note = redactSecrets(cv.note, redactOpts);
        }
      }
      exportedConflictDecisions[ck] = entry;
    }
  }

  const exportedConflictNotes = {};
  const exportedConflictNoteScopes = {};
  if (withNotes && isPlainObject(review.conflictNotes)) {
    for (const [ck, noteText] of Object.entries(review.conflictNotes)) {
      if (typeof noteText !== 'string' || !noteText.trim()) continue;
      if (isConflictInRevokedScope(ck, model, review, effectiveScope, conflictScopeLookup)) {
        redactions.push({ kind: 'note', location: ck, reason: 'revoked_scope' });
        continue;
      }
      exportedConflictNotes[ck] = redactSecrets(noteText, redactOpts);
      const rawScope = review.conflictNoteScopes?.[ck];
      if (
        isPlainObject(rawScope) &&
        (hasConcreteConflictScope(rawScope) ||
          Array.isArray(rawScope.locations) ||
          rawScope.unverifiedPriorScope === true)
      ) {
        exportedConflictNoteScopes[ck] = sanitizeExportedConflictScope(rawScope);
      }
    }
  }

  // Sanitize and dedupe redactions deterministically.
  const uniqueRedactions = [];
  const seenRedactions = new Set();
  for (const r of redactions) {
    const cleanEntry = redactDeep(sanitizeRedactionEntry(r, effectiveScope, redactedNodeIds), redactOpts);
    const rk = JSON.stringify(cleanEntry);
    if (!seenRedactions.has(rk)) {
      seenRedactions.add(rk);
      uniqueRedactions.push(cleanEntry);
    }
  }

  const result = {
    schema: cloned.schema,
    files: redactDeep(cloned.files, redactOpts),
    nodes: redactDeep(cloned.nodes, redactOpts),
    edges: redactDeep(cloned.edges, redactOpts),
    stats: redactDeep(cloned.stats, redactOpts),
    impacts: redactDeep(cloned.impacts, redactOpts),
    metadata: redactDeep(cloned.metadata, redactOpts),
    ai: sanitizedAi,
    evidence: cloned.evidence ? redactDeep(cloned.evidence, redactOpts) : undefined,
    openIssues,
    // A list of non-authoritative observations. Never export arbitrary review state or credentials.
    observations: (advice?.cases || [])
      .filter((c) => c.proof && !c.demo)
      .map((c) => {
        const obsInRevoked =
          c.scenario?.path &&
          isSpanInRevokedScope({ path: c.scenario.path, line: c.scenario.line }, effectiveScope);
        return redactDeep(
          {
            key: c.key,
            criterion: c.row.text,
            requirementId: c.row.requirementId,
            actual: c.actual,
            before: c.before,
            expected: c.expected,
            mode: c.proof.mode,
            source: c.source,
            reference: c.proof.reference,
            date: c.proof.date,
            author: c.proof.author,
            ...(withNotes && !obsInRevoked ? { steps: c.proof.steps } : {}),
          },
          redactOpts,
        );
      }),
    session: {
      sessionSchema: SESSION_SCHEMA,
      exportedWithNotes: Boolean(withNotes),
      scope: exportedScope,
      redactions: uniqueRedactions,
      decisions: {
        results: exportedResults,
        findings: exportedFindings,
        links: exportedLinks,
        viewed: [...new Set((review.viewed || []).filter((p) => typeof p === 'string' && !isPathInRevokedScope(p, effectiveScope)))],
        testsFailed: Boolean(review.testsFailed),
        outside: Boolean(review.outside),
        summary: withNotes ? redactSecrets(review.summary || '', redactOpts) : '',
        retainedAI: exportedRetainedAI,
        carried: exportedCarried,
        ...(Object.keys(exportedConflictDecisions).length > 0
          ? { conflictDecisions: exportedConflictDecisions }
          : {}),
        ...(withNotes && Object.keys(exportedConflictNotes).length > 0
          ? { conflictNotes: exportedConflictNotes }
          : {}),
        ...(withNotes && Object.keys(exportedConflictNoteScopes).length > 0
          ? { conflictNoteScopes: exportedConflictNoteScopes }
          : {}),
        ...(exportedLocalGitFreshness ? { localGitFreshness: exportedLocalGitFreshness } : {}),
      },
    },
  };

  if (withNotes) {
    result.sharedNotes = sharedNotes;
  }

  return redactDeep(result, redactOpts);
}

// Sanitize a full CLI report (JSON or HTML-embedded model) against secrets, local paths, and excluded scope.
export function sanitizeReportForOutput(model, opts = {}) {
  const redactOpts = {
    env: opts.env || null,
    secretEnvOnly: true,
    secrets: opts.secrets || [],
    redactLocalPaths: true,
  };
  const clean = structuredClone(model);
  const redactions = Array.isArray(clean.session?.redactions) ? [...clean.session.redactions] : [];
  const effectiveScope = collectEffectiveRevokedScope(
    { ai: clean.ai, revokedScope: clean.session?.scope },
    opts.revokedScope,
  );

  const origTask = typeof clean.metadata?.task === 'string' ? clean.metadata.task : '';
  if (redactSecrets(origTask, redactOpts) !== origTask) {
    redactions.push({ kind: 'secret_redaction', field: 'metadata.task', reason: 'secret_redacted' });
  }

  const priorTokens = collectPriorRedactedTokens(redactions, clean.session?.scope, clean.ai);
  const { redactedNodeIds, revokedNodeNewIds } = sanitizeModelCore(
    clean,
    effectiveScope,
    redactOpts,
    redactions,
    { includeSpans: true, priorTokens },
  );

  if (isPlainObject(clean.contextMeta)) {
    clean.contextMeta = sanitizeContextMeta(
      clean.contextMeta,
      effectiveScope,
      redactedNodeIds,
      revokedNodeNewIds,
      redactions,
    );
  }

  if (clean.ai) {
    clean.ai = sanitizeAiForExport(clean.ai, effectiveScope, { ...redactOpts, redactions, priorTokens });
  }

  const exportedScope = buildSanitizedExportedScope(
    clean.metadata?.dir || '',
    effectiveScope,
    redactedNodeIds,
    redactions,
    priorTokens,
  );

  const redactedEntries = [];
  const seen = new Set();
  for (const r of redactions) {
    const redactedEntry = redactDeep(sanitizeRedactionEntry(r, effectiveScope, redactedNodeIds), redactOpts);
    const k = JSON.stringify(redactedEntry);
    if (!seen.has(k)) {
      seen.add(k);
      redactedEntries.push(redactedEntry);
    }
  }
  if (redactedEntries.length > 0 || clean.session) {
    const rawDecisions = clean.session?.decisions;
    clean.session = {
      sessionSchema: SESSION_SCHEMA,
      exportedWithNotes: Boolean(clean.session?.exportedWithNotes),
      scope: exportedScope,
      redactions: redactedEntries,
      decisions: rawDecisions
        ? {
            ...rawDecisions,
            viewed: Array.isArray(rawDecisions.viewed)
              ? rawDecisions.viewed.filter((p) => typeof p === 'string' && !isPathInRevokedScope(p, effectiveScope))
              : [],
          }
        : {
            results: {},
            findings: {},
            links: {},
            viewed: [],
            testsFailed: false,
            outside: false,
            summary: '',
            retainedAI: [],
            carried: [],
          },
    };
  }
  return redactDeep(clean, redactOpts);
}

// Verify a single citation against unredacted report files/nodes.
export function verifyCitationAgainstModel(model, citation) {
  if (!isPlainObject(model) || !isPlainObject(citation)) {
    return { ok: false, reason: 'invalid_citation' };
  }
  const path = typeof citation.file === 'string' && citation.file ? citation.file : citation.path;
  const side = citation.side;
  const line = citation.line;
  const rawQuote = citation.quote;
  const quote = typeof rawQuote === 'string' ? rawQuote.trim() : '';
  if (
    typeof path !== 'string' ||
    !path ||
    (side !== 'old' && side !== 'current') ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !quote ||
    quote.length > 500 ||
    /[\r\n]/.test(rawQuote)
  ) {
    return { ok: false, reason: 'invalid_citation' };
  }

  const nodeId =
    typeof citation.nodeId === 'string' && citation.nodeId
      ? citation.nodeId
      : typeof citation.node === 'string' && citation.node
        ? citation.node
        : null;

  if (nodeId) {
    const node = (model.nodes || []).find((n) => n && n.id === nodeId && n.path === path);
    if (node) {
      const ext = extractSideSource(node, side);
      if (!ext.ok) return { ok: false, reason: 'missing_source' };
      const row = ext.lines.find(([ln]) => ln === line);
      if (!row || !row[1].includes(quote)) return { ok: false, reason: 'quote_mismatch' };
      return { ok: true };
    }
  }

  const file = (model.files || []).find((f) => f && f.path === path);
  if (file && typeof file[side] === 'string' && file[side]) {
    const lines = file[side].replace(/\r\n?/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (line <= lines.length && lines[line - 1].includes(quote)) {
      return { ok: true };
    }
  }

  for (const node of model.nodes || []) {
    if (!node || node.path !== path || node.kind === 'module') continue;
    const ext = extractSideSource(node, side);
    if (!ext.ok) continue;
    const row = ext.lines.find(([ln]) => ln === line);
    if (row && row[1].includes(quote)) return { ok: true };
  }

  return { ok: false, reason: 'quote_mismatch' };
}

function assertNoForbiddenKeys(obj, forbiddenList, label) {
  if (!isPlainObject(obj)) return;
  for (const key of forbiddenList) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      throw new SessionImportError(
        'forbidden_import_field',
        `Từ chối nhập phiên chứa trường cấm (${label}.${key}). Giữ nguyên phiên đang mở.`,
      );
    }
  }
}

function validateModelStructure(input) {
  if (
    !isPlainObject(input) ||
    input.schema !== 1 ||
    !isPlainObject(input.metadata) ||
    !Array.isArray(input.nodes) ||
    !Array.isArray(input.files) ||
    !Array.isArray(input.impacts) ||
    !Array.isArray(input.edges) ||
    !Array.isArray(input.stats?.diagnostics)
  ) {
    throw new SessionImportError(
      'invalid_report_schema',
      'Chọn báo cáo JSON hợp lệ được tạo bởi DiffFox.',
    );
  }
  const dict = new Map(input.nodes.map((n) => [n?.id, n]));
  if (
    input.nodes.some(
      (n) =>
        !isPlainObject(n) ||
        !NODE_STATES.has(n.state) ||
        typeof n.name !== 'string' ||
        typeof n.path !== 'string' ||
        !(n.current || n.old),
    ) ||
    input.edges.some(
      (e) => !isPlainObject(e) || !NODE_STATES.has(e.state) || !dict.has(e.from) || !dict.has(e.to),
    ) ||
    input.impacts.some(
      (i) => !isPlainObject(i) || !dict.has(i.id) || [...(i.old || []), ...(i.current || [])].some((id) => !dict.has(id)),
    )
  ) {
    throw new SessionImportError('invalid_graph', 'Đồ thị không hợp lệ.');
  }
  if (
    input.files.some(
      (f) =>
        !isPlainObject(f) ||
        typeof f.path !== 'string' ||
        !Number.isInteger(f.added) ||
        !Number.isInteger(f.removed),
    ) ||
    input.nodes.some((n) =>
      [n.old, n.current].some(
        (v) => v && (!isPlainObject(v) || !Number.isSafeInteger(v.line) || typeof v.code !== 'string' || !Array.isArray(v.steps)),
      ),
    ) ||
    input.edges.some((e) => [e.current, e.old].some((v) => v && !Array.isArray(v))) ||
    typeof (input.metadata.task ?? '') !== 'string' ||
    !Array.isArray(input.metadata.skipped || [])
  ) {
    throw new SessionImportError('unsupported_report_format', 'Định dạng báo cáo không được hỗ trợ.');
  }
  if (
    input.metadata.checks != null &&
    (!Array.isArray(input.metadata.checks) ||
      input.metadata.checks.some(
        (c) => !isPlainObject(c) || typeof c.name !== 'string' || !CHECK_STATUSES.has(c.status),
      ))
  ) {
    throw new SessionImportError('invalid_checks', 'Dữ liệu test không hợp lệ.');
  }
  if (input.stats.contracts != null && !Array.isArray(input.stats.contracts)) {
    throw new SessionImportError('invalid_contracts', 'Dữ liệu phân tích không hợp lệ.');
  }
  requirements(input.metadata.task || '');
  restoreNotes(input.sharedNotes);
  restoreIssues(input.openIssues);
  if (
    input.observations != null &&
    (!Array.isArray(input.observations) ||
      input.observations.some((o) => !isPlainObject(o) || typeof o.key !== 'string' || typeof o.reference !== 'string'))
  ) {
    throw new SessionImportError('invalid_observations', 'Biên bản cũ không hợp lệ.');
  }
}

function validateSessionBlock(rawSession, model) {
  if (rawSession === undefined) return null;
  if (!isPlainObject(rawSession)) {
    throw new SessionImportError('invalid_session', 'Khối session không hợp lệ.');
  }
  if (rawSession.sessionSchema !== SESSION_SCHEMA) {
    throw new SessionImportError(
      'unsupported_session_schema',
      `Phiên bản session (${String(rawSession.sessionSchema)}) không được hỗ trợ.`,
    );
  }
  assertNoForbiddenKeys(rawSession, FORBIDDEN_SESSION_KEYS, 'session');
  if (rawSession.scope !== undefined) {
    if (!isPlainObject(rawSession.scope)) {
      throw new SessionImportError('invalid_session_scope', 'Khối session.scope không hợp lệ.');
    }
    assertNoForbiddenKeys(rawSession.scope, FORBIDDEN_SESSION_KEYS, 'session.scope');
    if (
      typeof rawSession.scope.trustedRulesSource === 'string' &&
      UNTRUSTED_RULES_SOURCES.has(rawSession.scope.trustedRulesSource.trim().toLowerCase())
    ) {
      throw new SessionImportError(
        'untrusted_head_rules',
        'Từ chối nhập quy tắc từ nhánh HEAD không tin cậy.',
      );
    }
    if ((rawSession.scope.dir || '') !== (model.metadata.dir || '')) {
      throw new SessionImportError('dir_mismatch', 'Phạm vi thư mục (dir) của session không khớp báo cáo.');
    }
  }
  if (
    rawSession.redactions !== undefined &&
    (!Array.isArray(rawSession.redactions) ||
      rawSession.redactions.some((r) => !isPlainObject(r) || typeof r.kind !== 'string' || typeof r.reason !== 'string'))
  ) {
    throw new SessionImportError('invalid_redactions', 'Danh sách redactions không hợp lệ.');
  }
  const decisions = rawSession.decisions;
  if (decisions !== undefined) {
    if (!isPlainObject(decisions)) {
      throw new SessionImportError('invalid_decisions', 'Khối session.decisions không hợp lệ.');
    }
    assertNoForbiddenKeys(decisions, FORBIDDEN_SESSION_KEYS, 'session.decisions');
    if (decisions.results !== undefined && !isPlainObject(decisions.results)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.results không hợp lệ.');
    }
    if (decisions.findings !== undefined && !isPlainObject(decisions.findings)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.findings không hợp lệ.');
    }
    if (decisions.links !== undefined && !isPlainObject(decisions.links)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.links không hợp lệ.');
    }
    if (
      decisions.viewed !== undefined &&
      (!Array.isArray(decisions.viewed) || decisions.viewed.some((p) => typeof p !== 'string'))
    ) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.viewed không hợp lệ.');
    }
    if (decisions.retainedAI !== undefined && !Array.isArray(decisions.retainedAI)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.retainedAI không hợp lệ.');
    }
    if (decisions.carried !== undefined && !Array.isArray(decisions.carried)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.carried không hợp lệ.');
    }
    if (decisions.conflictDecisions !== undefined && !isPlainObject(decisions.conflictDecisions)) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.conflictDecisions không hợp lệ.');
    }
    if (
      decisions.conflictNotes !== undefined &&
      (!isPlainObject(decisions.conflictNotes) ||
        Object.values(decisions.conflictNotes).some((v) => typeof v !== 'string'))
    ) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.conflictNotes không hợp lệ.');
    }
    if (
      decisions.conflictNoteScopes !== undefined &&
      (!isPlainObject(decisions.conflictNoteScopes) ||
        Object.values(decisions.conflictNoteScopes).some(
          (v) =>
            !isPlainObject(v) ||
            (v.location !== undefined && typeof v.location !== 'string') ||
            (v.locations !== undefined &&
              (!Array.isArray(v.locations) || v.locations.some((loc) => typeof loc !== 'string'))) ||
            (v.matchedNodeIds !== undefined &&
              (!Array.isArray(v.matchedNodeIds) || v.matchedNodeIds.some((id) => typeof id !== 'string'))) ||
            (v.unverifiedPriorScope !== undefined && typeof v.unverifiedPriorScope !== 'boolean'),
        ))
    ) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.conflictNoteScopes không hợp lệ.');
    }
    if (
      decisions.localGitFreshness !== undefined &&
      (!isPlainObject(decisions.localGitFreshness) ||
        !['verified', 'source_changed', 'unverified_offline', 'unverified_cancelled'].includes(
          decisions.localGitFreshness.status,
        ))
    ) {
      throw new SessionImportError('invalid_decisions', 'session.decisions.localGitFreshness không hợp lệ.');
    }
  }
  return rawSession;
}

function assertSortedIntArrayEqual(actual, expected, label) {
  if (!Array.isArray(actual) || actual.some((v) => !Number.isSafeInteger(v))) {
    throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
  }
  const sortedActual = [...actual].sort((a, b) => a - b);
  const sortedExpected = [...expected].sort((a, b) => a - b);
  if (sortedActual.length !== sortedExpected.length) {
    throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
  }
  for (let i = 0; i < sortedActual.length; i++) {
    if (sortedActual[i] !== sortedExpected[i]) {
      throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
    }
  }
}

function assertSortedStringArrayEqual(actual, expected, label) {
  if (!Array.isArray(actual) || actual.some((v) => typeof v !== 'string')) {
    throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
  }
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  if (sortedActual.length !== sortedExpected.length) {
    throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
  }
  for (let i = 0; i < sortedActual.length; i++) {
    if (sortedActual[i] !== sortedExpected[i]) {
      throw new SessionImportError('ai_tampered', `Danh sách ${label} bị sai lệch.`);
    }
  }
}

function verifyAiMetricsIntegrity(ai, metrics, partOutcomes = []) {
  assertSortedIntArrayEqual(ai.completedParts, metrics.completedParts, 'completedParts');
  assertSortedIntArrayEqual(ai.failedParts, metrics.failedParts, 'failedParts');
  assertSortedIntArrayEqual(ai.unprocessedParts, metrics.unprocessedParts, 'unprocessedParts');
  assertSortedStringArrayEqual(ai.incompleteReasons, metrics.incompleteReasons, 'incompleteReasons');
  const expectedRejected = (partOutcomes || []).reduce((sum, o) => sum + (o.rejected || 0), 0);
  if (
    ai.hasPartialScope !== metrics.hasPartialScope ||
    !Number.isSafeInteger(ai.rejected) ||
    ai.rejected !== expectedRejected ||
    ai.runStatus !== metrics.runStatus ||
    ai.deliveryStatus !== metrics.deliveryStatus ||
    ai.allPacketsValid !== metrics.allPacketsValid ||
    ai.complete !== metrics.complete
  ) {
    throw new SessionImportError(
      'ai_status_tampered',
      'Trạng thái hoàn tất hoặc runStatus/deliveryStatus không khớp dữ liệu gói. Từ chối nhập.',
    );
  }
}

function issueComparisonKey(f) {
  return JSON.stringify([
    f?.path ?? null,
    f?.side ?? null,
    f?.line ?? null,
    f?.quote ?? null,
    f?.title ?? null,
    f?.severity ?? null,
    f?.requirement ?? null,
    f?.why ?? null,
    f?.fix ?? null,
    f?.test ?? null,
    f?.planId ?? null,
    f?.packetPart ?? null,
    f?.evidenceSource ?? null,
    f?.snippetId ?? null,
    f?.nodeId ?? null,
    f?.sourceVersion ?? null,
    f?.contentHash ?? null,
    f?.span ? [f.span.startLine ?? null, f.span.endLine ?? null] : null,
  ]);
}

function summaryComparisonKey(s) {
  return JSON.stringify([s?.part ?? null, s?.summary ?? '', s?.impact ?? '']);
}

function verifyAiIssuesAndSummariesTwoWay(ai, expectedIssues, expectedSummaries) {
  if (!Array.isArray(ai.issues) || ai.issues.length !== expectedIssues.length) {
    throw new SessionImportError(
      'ai_issues_tampered',
      'Danh sách ai.issues không khớp với các gói đã xác minh. Từ chối nhập.',
    );
  }
  const actualIssueKeys = new Set(ai.issues.map(issueComparisonKey));
  const expectedIssueKeys = new Set(expectedIssues.map(issueComparisonKey));
  if (actualIssueKeys.size !== expectedIssueKeys.size) {
    throw new SessionImportError(
      'ai_issues_tampered',
      'Danh sách ai.issues bị thiếu, trùng hoặc sai lệch. Từ chối nhập.',
    );
  }
  for (const k of expectedIssueKeys) {
    if (!actualIssueKeys.has(k)) {
      throw new SessionImportError(
        'ai_issues_tampered',
        'Danh sách ai.issues thiếu nhận xét từ gói đã xác minh. Từ chối nhập.',
      );
    }
  }
  for (const k of actualIssueKeys) {
    if (!expectedIssueKeys.has(k)) {
      throw new SessionImportError(
        'ai_issues_tampered',
        'Danh sách ai.issues chứa nhận xét không khớp gói đã xác minh. Từ chối nhập.',
      );
    }
  }

  if (!Array.isArray(ai.summaries) || ai.summaries.length !== expectedSummaries.length) {
    throw new SessionImportError(
      'ai_summaries_tampered',
      'Danh sách ai.summaries không khớp với các gói đã xác minh. Từ chối nhập.',
    );
  }
  const actualSummaryKeys = new Set(ai.summaries.map(summaryComparisonKey));
  const expectedSummaryKeys = new Set(expectedSummaries.map(summaryComparisonKey));
  if (actualSummaryKeys.size !== expectedSummaryKeys.size) {
    throw new SessionImportError(
      'ai_summaries_tampered',
      'Danh sách ai.summaries bị thiếu, trùng hoặc sai lệch. Từ chối nhập.',
    );
  }
  for (const k of expectedSummaryKeys) {
    if (!actualSummaryKeys.has(k)) {
      throw new SessionImportError(
        'ai_summaries_tampered',
        'Danh sách ai.summaries thiếu tóm tắt từ gói đã xác minh. Từ chối nhập.',
      );
    }
  }
}

const ALLOWED_PROVIDER_STATES = new Set(['called', 'not_called', 'unknown']);

function allowedProviderStatesForDelivery(deliveryStatus) {
  if (deliveryStatus === 'completed_valid') return ['called'];
  if (
    deliveryStatus === 'not_sent' ||
    deliveryStatus === 'cancelled_before_send' ||
    deliveryStatus === 'imported_manual' ||
    deliveryStatus === 'copied_manual'
  ) {
    return ['not_called'];
  }
  if (deliveryStatus === 'transport_unknown') return ['unknown'];
  if (deliveryStatus === 'aborted_in_flight') return ['unknown', 'called'];
  if (deliveryStatus === 'sent_no_valid_result') return ['called', 'unknown'];
  return [];
}

function conservativeProviderStateForDelivery(deliveryStatus) {
  if (deliveryStatus === 'completed_valid') return 'called';
  if (
    deliveryStatus === 'not_sent' ||
    deliveryStatus === 'cancelled_before_send' ||
    deliveryStatus === 'imported_manual' ||
    deliveryStatus === 'copied_manual'
  ) {
    return 'not_called';
  }
  return 'unknown';
}

function validateDisclosureEntry(d, ai, normProv, normMod, totalParts, { requireCurrentRun = false, requireReused = false } = {}) {
  if (!isPlainObject(d) || !Number.isSafeInteger(d.part) || d.part < 1) {
    throw new SessionImportError('invalid_disclosures', 'Bản ghi lịch sử gửi gói không hợp lệ.');
  }
  if (d.providerState !== undefined && !ALLOWED_PROVIDER_STATES.has(d.providerState)) {
    throw new SessionImportError('invalid_disclosures', `providerState ở gói ${d.part} không hợp lệ.`);
  }
  if (d.deliveryStatus !== undefined && !DELIVERY_STATUSES.includes(d.deliveryStatus)) {
    throw new SessionImportError('invalid_disclosures', `deliveryStatus ở gói ${d.part} không hợp lệ.`);
  }
  if (d.deliveryStatus !== undefined && d.providerState !== undefined) {
    if (!allowedProviderStatesForDelivery(d.deliveryStatus).includes(d.providerState)) {
      throw new SessionImportError(
        'invalid_disclosures',
        `Trạng thái providerState và deliveryStatus ở lịch sử gói ${d.part} mâu thuẫn.`,
      );
    }
  }
  if (d.providerState === 'called' && d.providerCalled === false) {
    throw new SessionImportError('invalid_disclosures', `providerCalled ở gói ${d.part} mâu thuẫn với called.`);
  }
  if (d.providerState === 'not_called' && d.providerCalled === true) {
    throw new SessionImportError('invalid_disclosures', `providerCalled ở gói ${d.part} mâu thuẫn với not_called.`);
  }
  if (d.providerState === 'unknown' && typeof d.providerCalled === 'boolean') {
    throw new SessionImportError('invalid_disclosures', `providerCalled ở gói ${d.part} phải là null khi chưa rõ.`);
  }
  if (requireCurrentRun) {
    if (d.part > totalParts || d.planId !== ai.planId) {
      throw new SessionImportError('invalid_disclosures', `Lịch sử gửi gói ${d.part} không khớp planId/số gói.`);
    }
    if (d.provider !== undefined || d.model !== undefined) {
      try {
        const dProv = providerName(d.provider ?? normProv);
        const dMod = modelName(dProv, d.model ?? normMod);
        if (dProv !== normProv || dMod !== normMod) {
          throw new Error('mismatch');
        }
      } catch {
        throw new SessionImportError('invalid_disclosures', `Provider/model trong lịch sử gói ${d.part} không khớp.`);
      }
    }
    if (d.deliveryStatus === undefined || d.providerState === undefined) {
      throw new SessionImportError('invalid_disclosures', `Lịch sử gói ${d.part} thiếu deliveryStatus hoặc providerState.`);
    }
  }
  if (requireReused) {
    if (d.reused === false || d.deliveryStatus !== 'completed_valid' || d.providerState !== 'called') {
      throw new SessionImportError(
        'invalid_disclosures',
        `Bản ghi dùng lại ở gói ${d.part} không có bằng chứng completed_valid/called hợp lệ.`,
      );
    }
  }
}

// Verify packet providerState and reused flags against deliveryStatus and disclosure logs.
function verifyPacketStatesAndDisclosures(ai, normProv, normMod) {
  const totalParts = ai.partOutcomes.length;
  for (const item of ai.partOutcomes) {
    if (item.reused !== undefined && typeof item.reused !== 'boolean') {
      throw new SessionImportError('packet_state_mismatch', `Trường reused ở gói ${item.part} không hợp lệ.`);
    }
    if (item.providerState !== undefined && !ALLOWED_PROVIDER_STATES.has(item.providerState)) {
      throw new SessionImportError('packet_state_mismatch', `providerState ở gói ${item.part} không hợp lệ.`);
    }
    if (item.reused === true && item.deliveryStatus !== 'completed_valid') {
      throw new SessionImportError(
        'packet_state_mismatch',
        `Gói ${item.part} đánh dấu reused nhưng deliveryStatus không phải completed_valid.`,
      );
    }
    if (
      item.providerState !== undefined &&
      !allowedProviderStatesForDelivery(item.deliveryStatus).includes(item.providerState)
    ) {
      throw new SessionImportError(
        'packet_state_mismatch',
        `Trạng thái providerState (${item.providerState}) mâu thuẫn với deliveryStatus (${item.deliveryStatus}) ở gói ${item.part}.`,
      );
    }
  }

  for (const key of ['sentDisclosure', 'reusedDisclosures', 'priorSessionDisclosures', 'allSentDisclosures']) {
    if (ai[key] !== undefined && !Array.isArray(ai[key])) {
      throw new SessionImportError('invalid_disclosures', `Danh sách ${key} không hợp lệ.`);
    }
  }
  for (const d of ai.priorSessionDisclosures || []) {
    validateDisclosureEntry(d, ai, normProv, normMod, totalParts, { requireCurrentRun: false });
  }
  for (const d of ai.allSentDisclosures || []) {
    validateDisclosureEntry(d, ai, normProv, normMod, totalParts, { requireCurrentRun: false });
  }

  if (ai.sentDisclosure === undefined && ai.reusedDisclosures === undefined) {
    const hasUnverifiedReused = ai.partOutcomes.some((o) => o.reused === true);
    const normalizedOutcomes = ai.partOutcomes.map((o) => ({
      ...o,
      providerState: conservativeProviderStateForDelivery(o.deliveryStatus),
      reused: false,
    }));
    const missingLimits = [
      'Thiếu lịch sử gửi/dùng lại theo gói (sentDisclosure/reusedDisclosures): không thể xác minh trạng thái gọi provider hay gói dùng lại, chỉ mở lịch sử chỉ đọc và giữ trạng thái chưa rõ ở gói thiếu bằng chứng.',
    ];
    if (hasUnverifiedReused) {
      missingLimits.push('Không khẳng định gói dùng lại (reused) khi thiếu bản ghi reusedDisclosures chứng minh.');
    }
    return {
      normalizedOutcomes,
      limits: missingLimits,
    };
  }

  const sentList = Array.isArray(ai.sentDisclosure) ? ai.sentDisclosure : [];
  const reusedList = Array.isArray(ai.reusedDisclosures) ? ai.reusedDisclosures : [];
  const sentByPart = new Map();
  const reusedByPart = new Map();

  for (const d of sentList) {
    validateDisclosureEntry(d, ai, normProv, normMod, totalParts, { requireCurrentRun: true });
    if (sentByPart.has(d.part)) {
      throw new SessionImportError('packet_state_mismatch', `Trùng bản ghi sentDisclosure ở gói ${d.part}.`);
    }
    sentByPart.set(d.part, d);
  }
  for (const d of reusedList) {
    validateDisclosureEntry(d, ai, normProv, normMod, totalParts, {
      requireCurrentRun: true,
      requireReused: true,
    });
    if (reusedByPart.has(d.part)) {
      throw new SessionImportError('packet_state_mismatch', `Trùng bản ghi reusedDisclosures ở gói ${d.part}.`);
    }
    reusedByPart.set(d.part, d);
  }
  for (const partNo of sentByPart.keys()) {
    if (reusedByPart.has(partNo)) {
      throw new SessionImportError(
        'packet_state_mismatch',
        `Gói ${partNo} vừa xuất hiện trong sentDisclosure vừa xuất hiện trong reusedDisclosures.`,
      );
    }
  }

  const hashMatches = (a, b) => a === null || a === undefined || b === null || b === undefined || a === b;
  const normalizedOutcomes = [];
  for (const outcome of ai.partOutcomes) {
    const sentRec = sentByPart.get(outcome.part);
    const reusedRec = reusedByPart.get(outcome.part);
    if (outcome.reused === true) {
      if (!reusedRec || sentRec || !hashMatches(outcome.packetHash, reusedRec.packetHash)) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Gói ${outcome.part} đánh dấu reused nhưng không khớp lịch sử reusedDisclosures.`,
        );
      }
      normalizedOutcomes.push({ ...outcome, providerState: 'called', reused: true });
      continue;
    }

    if (reusedRec) {
      throw new SessionImportError(
        'packet_state_mismatch',
        `Lịch sử reusedDisclosures ghi nhận gói ${outcome.part} dùng lại nhưng partOutcomes lại đặt reused=false.`,
      );
    }

    let verifiedProviderState;
    const ds = outcome.deliveryStatus;
    if (ds === 'completed_valid') {
      if (
        !sentRec ||
        sentRec.deliveryStatus !== 'completed_valid' ||
        sentRec.providerState !== 'called' ||
        !hashMatches(outcome.packetHash, sentRec.packetHash)
      ) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Gói ${outcome.part} (completed_valid) thiếu hoặc sai lệch bản ghi sentDisclosure.`,
        );
      }
      verifiedProviderState = 'called';
    } else if (ds === 'imported_manual' || ds === 'copied_manual' || ds === 'cancelled_before_send') {
      if (sentRec) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Gói ${outcome.part} (${ds}) không được phép có bản ghi sentDisclosure.`,
        );
      }
      verifiedProviderState = 'not_called';
    } else if (ds === 'not_sent') {
      if (
        sentRec &&
        (sentRec.deliveryStatus !== 'not_sent' ||
          sentRec.providerState !== 'not_called' ||
          sentRec.localServerRejected !== true ||
          !hashMatches(outcome.packetHash, sentRec.packetHash))
      ) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Bản ghi sentDisclosure cho gói ${outcome.part} (not_sent) không hợp lệ.`,
        );
      }
      verifiedProviderState = 'not_called';
    } else if (ds === 'transport_unknown') {
      if (
        !sentRec ||
        sentRec.deliveryStatus !== 'transport_unknown' ||
        sentRec.providerState !== 'unknown' ||
        !hashMatches(outcome.packetHash, sentRec.packetHash)
      ) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Gói ${outcome.part} (transport_unknown) thiếu hoặc sai lệch bản ghi sentDisclosure.`,
        );
      }
      verifiedProviderState = 'unknown';
    } else if (ds === 'aborted_in_flight' || ds === 'sent_no_valid_result') {
      if (
        !sentRec ||
        sentRec.deliveryStatus !== ds ||
        !allowedProviderStatesForDelivery(ds).includes(sentRec.providerState) ||
        (outcome.providerState !== undefined && outcome.providerState !== sentRec.providerState) ||
        !hashMatches(outcome.packetHash, sentRec.packetHash)
      ) {
        throw new SessionImportError(
          'packet_state_mismatch',
          `Gói ${outcome.part} (${ds}) thiếu hoặc mâu thuẫn với bản ghi sentDisclosure.`,
        );
      }
      verifiedProviderState = sentRec.providerState;
    } else {
      throw new SessionImportError('packet_state_mismatch', `deliveryStatus không hợp lệ ở gói ${outcome.part}.`);
    }

    normalizedOutcomes.push({ ...outcome, providerState: verifiedProviderState, reused: false });
  }

  return { normalizedOutcomes, limits: [] };
}

export function verifyPlannedAiForModel(ai, model, task, opts = {}) {
  if (!isPlainObject(ai)) {
    throw new SessionImportError('invalid_ai', 'Dữ liệu AI không hợp lệ.');
  }
  assertNoForbiddenKeys(ai, FORBIDDEN_AI_EXPORT_KEYS, 'ai');
  if (
    typeof ai.selection?.trustedRulesSource === 'string' &&
    UNTRUSTED_RULES_SOURCES.has(ai.selection.trustedRulesSource.trim().toLowerCase())
  ) {
    throw new SessionImportError('untrusted_head_rules', 'Từ chối quy tắc HEAD không tin cậy trong AI selection.');
  }

  // Legacy v0.1-v0.4 AI payload.
  if (ai.runStatus === undefined) {
    let clean;
    try {
      clean = importReview(ai, model, task);
    } catch (err) {
      throw new SessionImportError('legacy_ai_mismatch', err?.message || 'Kết quả AI cũ không khớp nguồn.');
    }
    if (clean.issues.length !== ai.issues.length) {
      throw new SessionImportError(
        'citation_tampered',
        'Trích dẫn AI không khớp mã nguồn của báo cáo. Từ chối nhập.',
      );
    }
    return {
      ai: clean,
      isLegacy: true,
      limits: ['Phiên bản AI cũ (v0.1–v0.4): không có manifest ngữ cảnh v0.5, chỉ mở lịch sử chỉ đọc.'],
    };
  }

  if (!RUN_STATUSES.includes(ai.runStatus) || !DELIVERY_STATUSES.includes(ai.deliveryStatus)) {
    throw new SessionImportError('invalid_ai_status', 'runStatus hoặc deliveryStatus không hợp lệ.');
  }
  if (typeof ai.planId !== 'string' || !ai.planId.trim()) {
    throw new SessionImportError('missing_plan_id', 'Thiếu planId trong kết quả AI.');
  }
  let normProv, normMod;
  try {
    normProv = providerName(ai.provider);
    normMod = modelName(normProv, ai.model);
  } catch {
    throw new SessionImportError('invalid_provider_model', 'Provider hoặc model không hợp lệ.');
  }
  if (!isPlainObject(ai.target)) {
    throw new SessionImportError('missing_target', 'Thiếu thông tin target trong kết quả AI.');
  }
  const redactions = Array.isArray(opts.redactions) ? opts.redactions : [];
  const hasTaskSecretRedaction =
    redactions.some((r) => r?.kind === 'secret_redaction' && r?.field === 'metadata.task') &&
    (task.includes('[REDACTED]') || task.includes('[LOCAL_PATH]'));
  const expectedTaskVer = computeTaskVersion(task);
  if (
    ai.target.repo !== (model.metadata.repo ?? null) ||
    (ai.target.baseSha ?? null) !== (model.metadata.baseSha ?? null) ||
    (ai.target.headSha ?? null) !== (model.metadata.headSha ?? null) ||
    (ai.target.taskVersion !== expectedTaskVer && !hasTaskSecretRedaction)
  ) {
    throw new SessionImportError(
      'target_mismatch',
      'Thông tin target (repo, baseSha, headSha hoặc taskVersion) không khớp báo cáo hiện tại.',
    );
  }
  if (!Array.isArray(ai.partOutcomes)) {
    throw new SessionImportError('invalid_part_outcomes', 'Thiếu partOutcomes hợp lệ.');
  }

  const totalParts = ai.partOutcomes.length;
  const seenParts = new Set();
  for (const item of ai.partOutcomes) {
    if (!isPlainObject(item)) {
      throw new SessionImportError('invalid_part_outcomes', 'Mục partOutcomes không hợp lệ.');
    }
    if (
      !Number.isSafeInteger(item.part) ||
      item.part < 1 ||
      item.part > totalParts ||
      seenParts.has(item.part) ||
      item.total !== totalParts
    ) {
      throw new SessionImportError('invalid_part_outcomes', 'Chỉ số phần trong partOutcomes không hợp lệ.');
    }
    seenParts.add(item.part);
    if (item.planId !== ai.planId || !DELIVERY_STATUSES.includes(item.deliveryStatus)) {
      throw new SessionImportError('invalid_part_outcomes', 'planId hoặc deliveryStatus của gói không khớp.');
    }
    try {
      const pProv = providerName(item.provider);
      const pMod = modelName(pProv, item.model);
      if (pProv !== normProv || pMod !== normMod) {
        throw new Error('mismatch');
      }
    } catch {
      throw new SessionImportError('invalid_part_outcomes', 'Provider/model của gói không khớp lượt chạy.');
    }
  }

  const stateCheck = verifyPacketStatesAndDisclosures(ai, normProv, normMod);
  const checkedOutcomes = stateCheck.normalizedOutcomes;
  const hasRedactions = redactions.length > 0;
  const limitsOut = [...stateCheck.limits];

  if (hasRedactions) {
    // Redacted export: verify recomputed status flags, two-way issues/summaries, and remaining citations.
    const metrics = computePlannedRunMetrics({
      planStatus: ai.planStatus,
      blockedBeforeNetwork: ai.blockedBeforeNetwork,
      blockReason: ai.blockReason,
      partOutcomes: checkedOutcomes,
      manifest: ai.manifest,
      summary: ai.summary,
      rejected: ai.rejected ?? 0,
      revokedMidRun: ai.revokedMidRun,
      liveStateUnavailable: ai.liveStateUnavailable,
      manual: ai.manual,
    });
    verifyAiMetricsIntegrity(ai, metrics, checkedOutcomes);
    const expected = deriveExpectedSummariesAndIssues(checkedOutcomes, {
      revokedMidRun: Boolean(ai.revokedMidRun),
      liveStateUnavailable: Boolean(ai.liveStateUnavailable),
    });
    verifyAiIssuesAndSummariesTwoWay(ai, expected.issues, expected.summaries);

    for (const outcome of checkedOutcomes) {
      for (const issue of outcome.issues || []) {
        if (issue?.planId !== ai.planId || issue?.packetPart !== outcome.part) {
          throw new SessionImportError(
            'citation_tampered',
            `Thông tin planId/packetPart của nhận xét ở gói ${outcome.part} không khớp.`,
          );
        }
        const res = verifyCitationAgainstModel(model, issue);
        if (!res.ok) {
          throw new SessionImportError(
            'citation_tampered',
            `Trích dẫn ở gói ${outcome.part} (${issue?.path || '?'}:${issue?.line || '?'}) không khớp mã nguồn còn nguyên.`,
          );
        }
      }
    }
    for (const issue of ai.issues || []) {
      if (issue?.planId !== ai.planId) {
        throw new SessionImportError(
          'citation_tampered',
          'Thông tin planId của nhận xét trong ai.issues không khớp lượt chạy.',
        );
      }
      const res = verifyCitationAgainstModel(model, issue);
      if (!res.ok) {
        throw new SessionImportError(
          'citation_tampered',
          `Trích dẫn AI (${issue?.path || '?'}:${issue?.line || '?'}) không khớp mã nguồn còn nguyên.`,
        );
      }
    }
    if (hasTaskSecretRedaction && ai.target.taskVersion !== expectedTaskVer) {
      limitsOut.push(
        'Yêu cầu task đã được khử bí mật khi xuất: không thể kiểm chứng lại taskVersion/planId gốc và đã khóa thử lại.',
      );
    }
    limitsOut.push(
      `Tệp đã lược ${redactions.length} mục thuộc phạm vi thu hồi/loại trừ hoặc khử bí mật; không thể kiểm tra lại planId/packetHash cũ và đã khóa thử lại.`,
    );
    const outAi = structuredClone(ai);
    outAi.partOutcomes = structuredClone(checkedOutcomes);
    outAi.issues = structuredClone(expected.issues);
    outAi.summaries = structuredClone(expected.summaries);
    return { ai: outAi, isLegacy: false, limits: limitsOut };
  }

  // Unredacted export: strictly rebuild plan & verify planId, manifest, packetHash, citations and run metrics.
  const scope = normalizeRevokedScope(opts.revokedScope);
  const vs = ai.verificationScope
    ? sanitizeVerificationScope(ai.verificationScope, ai.target.taskVersion, scope)
    : buildVerificationScope(ai, scope);
  if (ai.verificationScope && vs.taskVersion !== ai.target.taskVersion) {
    throw new SessionImportError(
      'verification_scope_mismatch',
      'verificationScope.taskVersion không khớp target.taskVersion.',
    );
  }
  const changedPaths = Array.isArray(ai.selection?.changedPaths) ? ai.selection.changedPaths : [];
  const excludedPaths = Array.isArray(ai.selection?.excludedPaths) ? ai.selection.excludedPaths : [];
  const rebuiltPlan = planReview(
    model,
    task,
    {
      changedPaths,
      excludedPaths,
      approvedContexts: vs.historicalSnippets,
      requestedSpans: vs.historicalRequestedSpans,
      taskVersion: ai.target.taskVersion,
      trustedRulesSource: ai.selection?.trustedRulesSource ?? null,
    },
    ai.limits || {},
  );

  if (rebuiltPlan.planId !== ai.planId) {
    throw new SessionImportError(
      'plan_id_mismatch',
      'planId trong tệp nhập không khớp kế hoạch dựng lại từ mã nguồn.',
    );
  }

  const origItems = Array.isArray(ai.manifest?.items) ? ai.manifest.items : [];
  const rebuiltItems = Array.isArray(rebuiltPlan.manifest?.items) ? rebuiltPlan.manifest.items : [];
  if (origItems.length !== rebuiltItems.length) {
    throw new SessionImportError(
      'manifest_mismatch',
      'Danh sách manifest.items không khớp phạm vi đã duyệt trong kế hoạch.',
    );
  }
  for (let i = 0; i < rebuiltItems.length; i++) {
    const a = origItems[i];
    const b = rebuiltItems[i];
    if (!a || a.id !== b.id || a.planStatus !== b.planStatus || (a.reason ?? null) !== (b.reason ?? null)) {
      throw new SessionImportError(
        'manifest_mismatch',
        `Trạng thái mục ${b.id} trong manifest không khớp phạm vi đã duyệt.`,
      );
    }
  }

  let verifiedPartOutcomes = checkedOutcomes;
  if (rebuiltPlan.planStatus === 'ready' && !rebuiltPlan.blockedBeforeNetwork) {
    const sanitizedPackets = rebuiltPlan.packets.map((pkt) => sanitizeOutgoingPacket(pkt, rebuiltPlan.limits));
    const expectedHashes = sanitizedPackets.map((pkt) => packetHash(pkt));
    if (checkedOutcomes.length !== sanitizedPackets.length) {
      throw new SessionImportError(
        'packet_count_mismatch',
        'Số lượng gói partOutcomes không khớp kế hoạch.',
      );
    }
    verifiedPartOutcomes = [];
    for (const outcome of checkedOutcomes) {
      const idx = outcome.part - 1;
      const expectedHash = expectedHashes[idx];
      if (outcome.deliveryStatus === 'completed_valid' || outcome.deliveryStatus === 'imported_manual') {
        if (typeof outcome.packetHash !== 'string' || outcome.packetHash !== expectedHash) {
          throw new SessionImportError(
            'packet_hash_mismatch',
            `packetHash ở gói ${outcome.part} không khớp dữ liệu nguồn.`,
          );
        }
        let recheck;
        try {
          const rawCached = JSON.stringify({
            planId: ai.planId,
            part: outcome.part,
            summary: outcome.summary || 'Kết quả đã xác minh',
            impact: outcome.impact || 'Phạm vi không đổi',
            findings: Array.isArray(outcome.issues) ? outcome.issues : [],
          });
          recheck = verifyPacketReview(rawCached, sanitizedPackets[idx], {
            expectedPlanId: ai.planId,
            expectedPart: outcome.part,
            allPackets: sanitizedPackets,
          });
        } catch {
          throw new SessionImportError(
            'citation_tampered',
            `Phát hiện nội dung hoặc trích dẫn sai lệch ở gói ${outcome.part}.`,
          );
        }
        if (
          recheck.deliveryStatus !== 'completed_valid' ||
          recheck.issues.length !== (outcome.issues?.length || 0)
        ) {
          throw new SessionImportError(
            'citation_tampered',
            `Trích dẫn ở gói ${outcome.part} không khớp mã nguồn của gói.`,
          );
        }
        // Verify full finding provenance (planId, packetPart, evidence metadata) matches authoritative recheck.
        for (let j = 0; j < recheck.issues.length; j++) {
          if (issueComparisonKey(outcome.issues[j]) !== issueComparisonKey(recheck.issues[j])) {
            throw new SessionImportError(
              'citation_tampered',
              `Nguồn gốc nhận xét (planId/packetPart/ngữ cảnh) ở gói ${outcome.part} bị sai lệch.`,
            );
          }
        }
        verifiedPartOutcomes.push({ ...outcome, issues: recheck.issues });
      } else if (
        outcome.packetHash !== null &&
        outcome.packetHash !== undefined &&
        outcome.packetHash !== expectedHash
      ) {
        throw new SessionImportError(
          'packet_hash_mismatch',
          `packetHash ở gói ${outcome.part} không khớp dữ liệu nguồn.`,
        );
      } else {
        verifiedPartOutcomes.push(outcome);
      }
    }
  }

  const recomputed = combinePlannedReview(rebuiltPlan, verifiedPartOutcomes, {
    provider: normProv,
    model: normMod,
    task,
    manual: Boolean(ai.manual),
    revokedMidRun: Boolean(ai.revokedMidRun),
    liveStateUnavailable: Boolean(ai.liveStateUnavailable),
    liveStateError: ai.liveStateError ?? null,
    blockReason: ai.blockReason ?? null,
  });

  verifyAiMetricsIntegrity(ai, recomputed, verifiedPartOutcomes);
  verifyAiIssuesAndSummariesTwoWay(ai, recomputed.issues, recomputed.summaries);

  const outAi = structuredClone(ai);
  outAi.completedParts = [...recomputed.completedParts];
  outAi.failedParts = [...recomputed.failedParts];
  outAi.unprocessedParts = [...recomputed.unprocessedParts];
  outAi.incompleteReasons = [...recomputed.incompleteReasons];
  outAi.hasPartialScope = recomputed.hasPartialScope;
  outAi.rejected = recomputed.rejected;
  outAi.runStatus = recomputed.runStatus;
  outAi.deliveryStatus = recomputed.deliveryStatus;
  outAi.allPacketsValid = recomputed.allPacketsValid;
  outAi.complete = recomputed.complete;
  outAi.partOutcomes = structuredClone(verifiedPartOutcomes);
  outAi.issues = structuredClone(recomputed.issues);
  outAi.summaries = structuredClone(recomputed.summaries);
  return { ai: outAi, isLegacy: false, limits: limitsOut };
}

// Fail-closed offline import for v0.1-v0.4 and v0.5 session schema 2 JSON files (0 network calls).
export function importSession(rawOrObject, opts = {}) {
  let input;
  if (typeof rawOrObject === 'string') {
    try {
      input = JSON.parse(rawOrObject);
    } catch {
      throw new SessionImportError('invalid_json', 'Tệp JSON không hợp lệ hoặc bị hỏng.');
    }
  } else {
    input = rawOrObject;
  }

  validateModelStructure(input);
  const model = structuredClone(input);
  const task = model.metadata.task || '';
  const sessionBlock = validateSessionBlock(model.session, model);
  const redactions = Array.isArray(sessionBlock?.redactions) ? sessionBlock.redactions : [];
  const hasRedactions = redactions.length > 0;
  const revokedScope = normalizeRevokedScope(sessionBlock?.scope);

  if (model.evidence) {
    try {
      model.evidence = validateEvidence(model.evidence, model, task);
    } catch (err) {
      throw new SessionImportError('invalid_evidence', err?.message || 'Bằng chứng CI không hợp lệ.');
    }
  }

  const verificationLimits = [];
  if (!SHA_RE.test(model.metadata.baseSha || '') || !SHA_RE.test(model.metadata.headSha || '')) {
    verificationLimits.push(
      'Thiếu commit SHA (baseSha/headSha): không thể đối chiếu nguồn Git đầy đủ hoặc tái sử dụng gói.',
    );
  }

  let verifiedAi = null;
  let aiLegacy = false;
  if (model.ai) {
    const aiRes = verifyPlannedAiForModel(model.ai, model, task, {
      redactions,
      revokedScope,
    });
    verifiedAi = aiRes.ai;
    aiLegacy = aiRes.isLegacy;
    verificationLimits.push(...aiRes.limits);
    model.ai = verifiedAi;
  } else if (!sessionBlock) {
    verificationLimits.push(
      'Tệp báo cáo định dạng cũ (v0.1–v0.4): chưa có khối session v2, chỉ mở lịch sử chỉ đọc.',
    );
  } else if (hasRedactions) {
    verificationLimits.push(
      `Tệp đã lược ${redactions.length} mục thuộc phạm vi thu hồi/loại trừ; chỉ mở lịch sử chỉ đọc.`,
    );
  }

  // Verify any retainedAI citations that are not redacted.
  const retainedRaw = Array.isArray(sessionBlock?.decisions?.retainedAI)
    ? sessionBlock.decisions.retainedAI
    : [];
  for (const item of retainedRaw) {
    if (!isPlainObject(item) || item.redacted) continue;
    if (item.quote) {
      const res = verifyCitationAgainstModel(model, item);
      if (!res.ok) {
        throw new SessionImportError(
          'citation_tampered',
          `Trích dẫn ở vấn đề giữ lại (${item.location || item.file || '?'}) không khớp mã nguồn.`,
        );
      }
    }
  }

  const mode = verificationLimits.length > 0 ? 'readOnlyHistory' : 'verified';
  const retryReusable =
    mode === 'verified' &&
    Boolean(
      verifiedAi &&
        !aiLegacy &&
        verifiedAi.runStatus !== undefined &&
        verifiedAi.planStatus === 'ready' &&
        !verifiedAi.blockedBeforeNetwork &&
        !verifiedAi.revokedMidRun &&
        !verifiedAi.liveStateUnavailable &&
        !verifiedAi.manual,
    );

  if (verifiedAi) {
    verifiedAi.verificationMode = mode;
    verifiedAi.verificationLimits = [...verificationLimits];
    verifiedAi.retryReusable = retryReusable;
  }

  const decisions = sessionBlock?.decisions || {};
  const importedLocalGitFreshness = (() => {
    const rawF = decisions.localGitFreshness || model.metadata?.localGit?.exportedFreshness || null;
    if (
      isPlainObject(rawF) &&
      ['verified', 'source_changed', 'unverified_offline', 'unverified_cancelled'].includes(rawF.status)
    ) {
      return {
        status: rawF.status,
        ...(typeof rawF.reason === 'string' ? { reason: rawF.reason } : {}),
        ...(Array.isArray(rawF.changedParts) ? { changedParts: rawF.changedParts.filter((x) => typeof x === 'string') } : {}),
        ...(typeof rawF.checkedAt === 'string' ? { checkedAt: rawF.checkedAt } : {}),
      };
    }
    return null;
  })();
  if (importedLocalGitFreshness && importedLocalGitFreshness.status !== 'verified') {
    verificationLimits.push(
      `Bản xuất Git cục bộ có trạng thái chưa xác minh (${importedLocalGitFreshness.status}); đã khóa duyệt merge.`,
    );
  }
  const restoredOpen = restoreIssues(model.openIssues);
  const findings = {};
  for (const [k, v] of Object.entries(decisions.findings || {})) {
    if (!isPlainObject(v)) continue;
    if (v.status === 'fail' || v.status === 'pass') {
      findings[k] =
        typeof v.note === 'string' && v.note.trim() ? { status: v.status, note: v.note } : { status: v.status };
    }
  }
  const carried = [];
  const carriedSeen = new Set();
  const coveredTitles = new Set();
  for (const c of decisions.carried || []) {
    if (!isPlainObject(c) || typeof c.id !== 'string' || typeof c.title !== 'string') continue;
    if (!carriedSeen.has(c.id)) {
      carriedSeen.add(c.id);
      carried.push({ ...c });
      coveredTitles.add(c.title);
    }
  }
  for (const r of retainedRaw) {
    if (r?.title && findings[r.id]?.status === 'fail') coveredTitles.add(r.title);
  }
  for (const c of restoredOpen.carried || []) {
    if (coveredTitles.has(c.title) || carriedSeen.has(c.id)) continue;
    carriedSeen.add(c.id);
    carried.push({ ...c });
    findings[c.id] = { status: 'fail' };
  }

  const results = {};
  for (const [k, v] of Object.entries(decisions.results || {})) {
    if (!isPlainObject(v)) continue;
    const entry = {};
    if (v.status === 'pass' || v.status === 'fail') entry.status = v.status;
    if (typeof v.note === 'string' && v.note.trim()) entry.note = v.note;
    if (Object.keys(entry).length > 0) results[k] = entry;
  }

  const conflictDecisions = {};
  if (isPlainObject(decisions.conflictDecisions)) {
    for (const [ck, cv] of Object.entries(decisions.conflictDecisions)) {
      if (!isPlainObject(cv) || typeof cv.decision !== 'string' || typeof cv.binding !== 'string') continue;
      if (!isPlainObject(cv.left) || !isPlainObject(cv.right)) continue;
      conflictDecisions[ck] = {
        ...structuredClone(cv),
        note: typeof cv.note === 'string' ? cv.note : '',
      };
    }
  }

  const conflictNotes = {};
  if (isPlainObject(decisions.conflictNotes)) {
    for (const [ck, noteText] of Object.entries(decisions.conflictNotes)) {
      if (typeof noteText === 'string' && noteText.trim()) {
        conflictNotes[ck] = noteText;
      }
    }
  }

  const conflictNoteScopes = {};
  if (isPlainObject(decisions.conflictNoteScopes)) {
    for (const [ck, rawScope] of Object.entries(decisions.conflictNoteScopes)) {
      if (
        !isPlainObject(rawScope) ||
        (!hasConcreteConflictScope(rawScope) &&
          !Array.isArray(rawScope.locations) &&
          rawScope.unverifiedPriorScope !== true)
      ) {
        continue;
      }
      conflictNoteScopes[ck] = sanitizeExportedConflictScope(rawScope);
    }
  }

  const review = {
    findings,
    ai: verifiedAi,
    retainedAI: retainedRaw.map((r) => ({ ...r })),
    carried,
    conflictDecisions,
    conflictNotes,
    conflictNoteScopes,
    ...(importedLocalGitFreshness ? { localGitFreshness: importedLocalGitFreshness } : {}),
    evidence: model.evidence || null,
    proofs: {},
    testsFailed: Boolean(decisions.testsFailed),
    outside: Boolean(decisions.outside),
    task,
    results,
    links: isPlainObject(decisions.links) ? structuredClone(decisions.links) : {},
    notes: restoreNotes(model.sharedNotes),
    viewed: Array.isArray(decisions.viewed) ? [...decisions.viewed] : [],
    summary: typeof decisions.summary === 'string' ? decisions.summary : '',
    confirm: false,
    revokedScope,
    importMeta: {
      mode,
      verificationLimits: [...verificationLimits],
      retryReusable,
      sessionSchema: sessionBlock ? SESSION_SCHEMA : 1,
      exportedWithNotes: Boolean(sessionBlock?.exportedWithNotes),
      redactions: redactions.map((r) => ({ ...r })),
    },
  };

  return {
    model,
    review,
    mode,
    verificationLimits: [...verificationLimits],
    retryReusable,
  };
}

export function sessionKeys(input) {
  const fullTag = fingerprint(JSON.stringify(input));
  const m = input?.metadata || {};
  if (isPrivateGitHubModel(input)) {
    return {
      active: privateProgressKey(input),
      legacy: [],
    };
  }
  const isLocalGit = m.localGit?.provider === 'local_git' || m.scope === 'local_git';
  if (isLocalGit) {
    const lg = m.localGit || {};
    const localIdentity = {
      scope: 'local_git',
      repoId: lg.repoId || m.repo || '',
      dir: lg.dir || m.dir || '',
      scopeMode: lg.scopeMode || '',
      includeUntracked: Boolean(lg.includeUntracked),
      direct: Boolean(lg.direct),
      baseSha: lg.baseSha || m.baseSha || '',
      headSha: lg.headSha || m.headSha || '',
      snapshotFingerprint: lg.snapshotFingerprint || '',
      files: (input.files || []).map((f) => f?.path || ''),
      nodes: (input.nodes || []).map((n) => [n?.id || '', n?.state || '']),
    };
    const localTag = fingerprint(JSON.stringify(localIdentity));
    return {
      active: 'difffox:v2:localgit:' + localTag,
      legacy: ['difffox:v2:' + fullTag, 'difffox:v1:' + fullTag],
    };
  }
  const isGithubPublic = m.github?.provider === 'github_public' || m.scope === 'github_public';
  if (isGithubPublic) {
    const stableIdentity = {
      scope: 'github_public',
      repo: m.repo || '',
      pr: m.pr || '',
      dir: m.dir || '',
      baseSha: m.github?.mergeBaseSha || m.baseSha || '',
      headSha: m.github?.headSha || m.headSha || '',
      files: (input.files || []).map((f) => f?.path || ''),
      nodes: (input.nodes || []).map((n) => [n?.id || '', n?.state || '']),
    };
    const stableTag = fingerprint(JSON.stringify(stableIdentity));
    return {
      active: 'difffox:v2:gh:' + stableTag,
      legacy: ['difffox:v2:' + fullTag, 'difffox:v1:' + fullTag],
    };
  }
  const keys = { active: 'difffox:v2:' + fullTag, legacy: ['difffox:v1:' + fullTag] };
  if (m.demo && m.sampleCases) {
    const metadata = { ...m };
    delete metadata.sampleCases;
    keys.legacy.push('difffox:v1:' + fingerprint(JSON.stringify({ ...input, metadata })));
  }
  return keys;
}

export function localReview(input, defaults, store, keys = sessionKeys(input)) {
  const current = store.getItem(keys.active);
  const raw = current || keys.legacy.map((k) => store.getItem(k)).find(Boolean);
  if (!raw) return defaults;
  const saved = JSON.parse(raw);
  if (!current) {
    // Preserve the original v1 key as a read-only backup.
    saved.confirm = false;
    saved.proofs = {};
    saved.evidence = defaults.evidence;
  }
  const result = { ...defaults, ...saved };
  if (!isPlainObject(result.conflictDecisions)) result.conflictDecisions = {};
  if (!isPlainObject(result.conflictNotes)) result.conflictNotes = {};
  if (!isPlainObject(result.conflictNoteScopes)) result.conflictNoteScopes = {};
  if (
    result.localGitFreshness &&
    (!isPlainObject(result.localGitFreshness) ||
      !['verified', 'source_changed', 'unverified_offline', 'unverified_cancelled'].includes(
        result.localGitFreshness.status,
      ))
  ) {
    result.localGitFreshness = null;
  }
  if (defaults.revokedScope || saved.revokedScope) {
    mergeRevokedScope(result, defaults.revokedScope);
  }
  if (result.ai) {
    try {
      if (result.ai.runStatus !== undefined) {
        const verified = verifyPlannedAiForModel(result.ai, input, result.task, {
          redactions: result.importMeta?.redactions || [],
          revokedScope: result.revokedScope,
        });
        result.ai = verified.ai;
      } else {
        result.ai = importReview(result.ai, input, result.task);
      }
    } catch {
      result.ai = null;
      result.confirm = false;
      preserveIssues(result, ['Phản hồi AI cũ không còn khớp. Kiểm tra lại các nhận xét.']);
    }
  }
  if (result.evidence) {
    try {
      result.evidence = validateEvidence(result.evidence, input, result.task);
    } catch {
      result.confirm = false;
      result.evidence = null;
      result.proofs = {};
      preserveIssues(result, ['Bằng chứng lưu cục bộ không khớp phiên bản. Kiểm tra lại nguồn.']);
    }
  }
  return result;
}
