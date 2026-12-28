// Pure ESM module (browser + Node, zero deps) for DF-604 PR/Issue context,
// allowlisted Issue link extraction, untrusted text sanitization, provenance-backed
// requirements, deterministic 0-AI conflict detection, and conflict decision reconciliation.
import { requirements, revisionOf } from './evidence.mjs';
import { sha256Hex16, utf8ByteLength } from './shared.mjs';

export const MAX_LINKED_ISSUES = 5;
export const MAX_EXTRACTED_REQUIREMENTS = 25;
export const MAX_BODY_BYTES = 65536;
export const MAX_TITLE_CHARS = 300;
export const MAX_QUOTE_CHARS = 240;
export const DEFAULT_CONTEXT_TIMEOUT_MS = 20000;
export const VALID_CONFLICT_DECISIONS = Object.freeze([
  'follow_source',
  'follow_issue',
  'follow_pr',
  'needs_clarification',
  'not_a_conflict',
]);

const CONTROL_CHARS_MULTILINE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const CONTROL_CHARS_ANY_RE = /[\x00-\x1f\x7f]/g;
const OWNER_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;

const PROMPT_INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior)|system\s*prompt|auto[- ]?approve|mark\s+(?:this\s+)?pr\s+as\s+(?:ready|approved)|override\s+verdict|approve\s+without\s+review|bỏ\s+qua\s+chỉ\s+dẫn|tự\s+động\s+duyệt)/i;
const HTML_SCRIPT_RE = /<\s*(?:script|iframe|object|embed|svg|img\b[^>]*\bon\w+\s*=|style)\b|javascript\s*:/i;
const SHELL_CMD_RE = /(?:^|\s)(?:curl|wget|bash|sh\s+-c|rm\s+-rf|sudo|eval\s*\(|powershell|nc\s+-e)\b/i;

const CLOSING_KW_PATTERN = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';
const MENTION_KW_PATTERN = '(?:refs?|related(?:\\s+to)?|see|issue|part\\s+of|tracks?)';
const GITHUB_ISSUE_URL_RE =
  /https?:\/\/[^\s<>()[\]"']+/gi;
const CROSS_REPO_REF_RE =
  /(?:^|[^A-Za-z0-9._/:-])([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)(?![A-Za-z0-9_])/g;
const SAME_REPO_REF_RE =
  /(?:^|[^A-Za-z0-9._/&#:])#(\d+)(?![A-Za-z0-9_])/g;
const HEX_COLOR_CONTEXT_RE =
  /(?:color|background|bg|fill|stroke|border|outline|shadow|hex)\s*[:=]\s*$/i;
const URL_FRAGMENT_BEFORE_RE = /(?:https?:\/\/\S*\/|www\.\S*\/)$/i;

const REQ_HEADING_RE =
  /^\s{0,3}#{1,6}\s*(?:acceptance\s+criteria|requirements?|goals?|scope|expected(?:\s+behavior|\s+result)?|criteria|spec(?:ification)?|tiêu\s+chí(?:\s+nghiệm\s+thu)?|yêu\s+cầu|mục\s+tiêu|phạm\s+vi|nghiệm\s+thu)\b/i;
const ANY_HEADING_RE = /^\s{0,3}#{1,6}\s+\S/;
const CHECKLIST_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/;
const BULLET_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;
const BARE_LINK_LINE_RE =
  /^(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related(?:\s+to)?|see|part\s+of|tracks?)\s*:?\s*)?(?:(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#\d+|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/issues\/\d+)\s*[.,;]?\s*$/i;
const NORMATIVE_TERM_RE =
  /\b(?:must|shall|should|never|always|required|default|keep|preserve|retain|remove|drop|delete|disable|enable|allow|disallow|limit|timeout|max(?:imum)?|min(?:imum)?|threshold|retries|ttl|cap|precision|decimals|round(?:ing)?|cần|phải|không\s+được|luôn|giữ(?:\s+nguyên)?|bỏ|xóa|tắt|bật|mặc\s+định|giới\s+hạn|ngưỡng|tối\s+đa|tối\s+thiểu)\b/i;

function makeAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  err.code = 'aborted';
  return err;
}

function isAbortLike(err) {
  return err?.name === 'AbortError' || err?.code === 'aborted';
}

function headerGet(response, name) {
  try {
    if (typeof response?.headers?.get === 'function') return response.headers.get(name);
  } catch {
    // Ignore minimal mock header errors.
  }
  return null;
}

function updateRateLimitState(rateLimit, response) {
  if (!rateLimit || typeof rateLimit !== 'object' || !response) return;
  const rem = headerGet(response, 'x-ratelimit-remaining');
  if (rem !== null && rem !== '') {
    const parsed = Number(rem);
    if (Number.isFinite(parsed) && parsed >= 0) rateLimit.remaining = parsed;
  }
  const reset = headerGet(response, 'x-ratelimit-reset');
  if (reset !== null && reset !== '') {
    rateLimit.resetAt = reset;
  }
}

function cancelBodyQuietly(response) {
  try {
    const res = response?.body?.cancel?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {
    // Ignore cancellation issues on minimal mock streams.
  }
}

function raceWithSignal(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) {
    try {
      onAbort?.();
    } catch {
      // Ignore cleanup errors.
    }
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      try {
        onAbort?.();
      } catch {
        // Ignore cleanup errors.
      }
      reject(makeAbortError());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function createRequestSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
  };
  return { signal: controller.signal, didTimeout: () => timedOut, cleanup };
}

function truncateUtf8(str, maxBytes) {
  if (utf8ByteLength(str) <= maxBytes) return { text: str, truncated: false };
  const encoder = new TextEncoder();
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (encoder.encode(str.slice(0, mid)).byteLength <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: str.slice(0, lo), truncated: true };
}

// Sanitize untrusted external text (PR/Issue title, body, CI summary) safely with size caps and warnings.
export function sanitizeUntrustedText(
  raw,
  { maxBytes = MAX_BODY_BYTES, maxChars = Infinity, singleLine = false } = {},
) {
  if (typeof raw !== 'string') return { text: '', truncated: false, warnings: [] };
  let cleaned = raw.replace(/\r\n?/g, '\n');
  cleaned = cleaned.replace(singleLine ? CONTROL_CHARS_ANY_RE : CONTROL_CHARS_MULTILINE_RE, ' ');
  if (singleLine) {
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
  }

  const warnings = [];
  if (PROMPT_INJECTION_RE.test(cleaned)) warnings.push('prompt_injection');
  if (HTML_SCRIPT_RE.test(cleaned)) warnings.push('html_script');
  if (SHELL_CMD_RE.test(cleaned)) warnings.push('shell_command');

  let truncated = false;
  if (Number.isFinite(maxChars) && cleaned.length > maxChars) {
    cleaned = cleaned.slice(0, maxChars);
    truncated = true;
  }
  if (Number.isFinite(maxBytes) && maxBytes >= 0) {
    const res = truncateUtf8(cleaned, maxBytes);
    cleaned = res.text;
    if (res.truncated) truncated = true;
  }

  return { text: cleaned, truncated, warnings };
}

function clampQuote(raw, maxChars = MAX_QUOTE_CHARS) {
  const clean = String(raw || '')
    .replace(CONTROL_CHARS_ANY_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
}

// Repeatedly strip forged [REQ-...] / [design] prefixes and trailing [symbol] hints from untrusted text.
export function stripRequirementPrefixes(raw) {
  let text = String(raw || '')
    .replace(CONTROL_CHARS_ANY_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let prev = '';
  while (text !== prev) {
    prev = text;
    text = text
      .replace(/^\[REQ-[A-Z0-9_-]+\]\s*/i, '')
      .replace(/^\[design\]\s*/i, '')
      .replace(/^\[(?:EXPLICIT|INFERRED|NÊU RÕ|SUY LUẬN|CONFLICT[^\]]*)\]\s*/i, '')
      .trim();
  }
  // Strip trailing [...] bracket hint so external text cannot hijack checklist() symbol linking.
  text = text.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  // Defang any remaining leading bracket tag that matches [REQ-...] or [design].
  text = text.replace(/^\[(REQ-|design)/i, '($1');
  return text;
}

function isValidOwnerRepo(owner, repo) {
  if (!owner || !repo) return false;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return false;
  return OWNER_REPO_SEG_RE.test(owner) && OWNER_REPO_SEG_RE.test(repo);
}

function normalizeBaseRepo(baseRepo) {
  if (typeof baseRepo !== 'string') return '';
  const parts = baseRepo.trim().split('/');
  if (parts.length !== 2 || !isValidOwnerRepo(parts[0], parts[1])) return '';
  return `${parts[0]}/${parts[1]}`;
}

function canonicalIssueKey(owner, repo, number) {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
}

function formatDisplayIssueRef(owner, repo, number, baseRepoLower) {
  const fullRepo = `${owner}/${repo}`;
  return fullRepo.toLowerCase() === baseRepoLower ? `#${number}` : `${fullRepo}#${number}`;
}

function stripNonScannableMarkdown(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text.replace(/\r\n?/g, '\n');
  // Remove HTML comments.
  out = out.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  // Remove fenced code blocks (``` or ~~~).
  out = out.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1\2[ \t]*$|$)/gm, (m) =>
    m.replace(/[^\n]/g, ' '),
  );
  // Remove blockquote lines.
  out = out.replace(/^[ \t]*>.*$/gm, '');
  // Remove inline code spans.
  out = out.replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
  return out;
}

function hasClosingKeywordBefore(text, index) {
  const prefix = text.slice(Math.max(0, index - 36), index);
  const re = new RegExp(`\\b${CLOSING_KW_PATTERN}\\s*:?\\s*$`, 'i');
  return re.test(prefix);
}

function hasMentionKeywordBefore(text, index) {
  const prefix = text.slice(Math.max(0, index - 36), index);
  const re = new RegExp(`\\b${MENTION_KW_PATTERN}\\s*:?\\s*$`, 'i');
  return re.test(prefix);
}

function isLikelyHexColorContext(text, hashIndex, digits) {
  const before = text.slice(Math.max(0, hashIndex - 24), hashIndex);
  if (HEX_COLOR_CONTEXT_RE.test(before)) return true;
  if (URL_FRAGMENT_BEFORE_RE.test(before)) return true;
  // Reject 3/4/6/8 digit sequences right after ':' or '(' or '=' when they look like hex color values.
  if ((digits.length === 3 || digits.length === 6) && /[:=(]\s*$/.test(before) && !hasClosingKeywordBefore(text, hashIndex) && !hasMentionKeywordBefore(text, hashIndex)) {
    return true;
  }
  return false;
}

function parseIssueUrlStrict(rawCandidate) {
  const trimmed = rawCandidate.replace(/[.,;:!?)]+$/, '');
  if (!trimmed || CONTROL_CHARS_ANY_RE.test(trimmed)) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname.toLowerCase() !== 'github.com') return null;
  if (url.username || url.password || url.port) return null;
  // Strictly /owner/repo/issues/N (rejects /pull/, /commit/, /discussions/, etc.).
  const match = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (!match) return null;
  const [, owner, repo, numStr] = match;
  if (!isValidOwnerRepo(owner, repo)) return null;
  const number = Number(numStr);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { owner, repo, number, canonicalUrl: `https://github.com/${owner}/${repo}/issues/${number}` };
}

// Extract strictly allowlisted GitHub Issue references from PR title and body only (never recursive).
export function extractLinkedIssueRefs(prTitle, prBody, baseRepo) {
  const normBase = normalizeBaseRepo(baseRepo);
  const baseRepoLower = normBase.toLowerCase();
  const baseParts = normBase ? normBase.split('/') : ['', ''];

  const found = new Map();
  let order = 0;

  const record = (owner, repo, number, relation, rawMatch) => {
    if (!isValidOwnerRepo(owner, repo)) return;
    if (!Number.isSafeInteger(number) || number < 1) return;
    const key = canonicalIssueKey(owner, repo, number);
    const fullRepo = `${owner}/${repo}`;
    const existing = found.get(key);
    if (existing) {
      if (relation === 'closes') existing.relation = 'closes';
      return;
    }
    found.set(key, {
      key,
      owner,
      repo,
      fullRepo,
      number,
      relation,
      sameRepo: baseRepoLower ? fullRepo.toLowerCase() === baseRepoLower : false,
      displayRef: formatDisplayIssueRef(owner, repo, number, baseRepoLower),
      url: `https://github.com/${fullRepo}/issues/${number}`,
      apiUrl: `https://api.github.com/repos/${fullRepo}/issues/${number}`,
      rawMatch,
      order: order++,
    });
  };

  const scanChunk = (rawChunk) => {
    const cleaned = stripNonScannableMarkdown(rawChunk || '');
    if (!cleaned.trim()) return;

    // 1. Scan HTTPS GitHub Issue URLs and blank them out before shorthand regexes.
    const urlMasked = cleaned.replace(GITHUB_ISSUE_URL_RE, (rawUrl, offset) => {
      const parsed = parseIssueUrlStrict(rawUrl);
      if (parsed) {
        const relation = hasClosingKeywordBefore(cleaned, offset) ? 'closes' : 'mentions';
        record(parsed.owner, parsed.repo, parsed.number, relation, parsed.canonicalUrl);
      }
      // Always mask URL characters so URL fragments like example.com/#123 or /pull/42 are never re-matched.
      return ' '.repeat(rawUrl.length);
    });

    // 2. Scan owner/repo#N and mask matched ranges.
    const crossMasked = urlMasked.replace(CROSS_REPO_REF_RE, (full, fullRepo, numStr, offset) => {
      const slashIdx = fullRepo.indexOf('/');
      const owner = fullRepo.slice(0, slashIdx);
      const repo = fullRepo.slice(slashIdx + 1);
      const number = Number(numStr);
      const matchStart = offset + full.indexOf(fullRepo);
      if (isValidOwnerRepo(owner, repo) && Number.isSafeInteger(number) && number >= 1) {
        const relation = hasClosingKeywordBefore(urlMasked, matchStart) ? 'closes' : 'mentions';
        record(owner, repo, number, relation, `${owner}/${repo}#${number}`);
      }
      return ' '.repeat(full.length);
    });

    // 3. Scan same-repo #N references.
    if (baseParts[0] && baseParts[1]) {
      let m;
      SAME_REPO_REF_RE.lastIndex = 0;
      while ((m = SAME_REPO_REF_RE.exec(crossMasked)) !== null) {
        const digits = m[1];
        const hashOffset = m.index + m[0].indexOf('#');
        const number = Number(digits);
        if (!Number.isSafeInteger(number) || number < 1) continue;
        if (isLikelyHexColorContext(crossMasked, hashOffset, digits)) continue;
        const relation = hasClosingKeywordBefore(crossMasked, hashOffset) ? 'closes' : 'mentions';
        record(baseParts[0], baseParts[1], number, relation, `#${number}`);
      }
    }
  };

  scanChunk(prTitle);
  scanChunk(prBody);

  // Deterministic priority: closes before mentions, same-repo before cross-repo, discovery order.
  const allRefs = [...found.values()].sort((a, b) => {
    const relA = a.relation === 'closes' ? 0 : 1;
    const relB = b.relation === 'closes' ? 0 : 1;
    if (relA !== relB) return relA - relB;
    const sameA = a.sameRepo ? 0 : 1;
    const sameB = b.sameRepo ? 0 : 1;
    if (sameA !== sameB) return sameA - sameB;
    return a.order - b.order;
  });

  const refs = allRefs.slice(0, MAX_LINKED_ISSUES).map(({ order: _o, ...r }) => r);
  const cappedRefs = allRefs.slice(MAX_LINKED_ISSUES).map(({ order: _o, ...r }) => r);
  return { refs, cappedRefs, allRefs: allRefs.map(({ order: _o, ...r }) => r) };
}

// Fetch allowlisted GitHub issues strictly read-only, reserving API quota for final T5 re-verification.
export async function fetchLinkedIssues(
  refs,
  { fetcher = globalThis.fetch, signal, timeoutMs = DEFAULT_CONTEXT_TIMEOUT_MS, rateLimit = null, minReserve = 1 } = {},
) {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const results = [];

  for (let idx = 0; idx < refs.length; idx++) {
    const ref = refs[idx];
    if (signal?.aborted) throw makeAbortError();

    if (rateLimit && rateLimit.remaining !== null && rateLimit.remaining <= minReserve) {
      results.push({
        ...ref,
        status: 'rate_limit_reserved',
        httpStatus: null,
        resetAt: rateLimit.resetAt || null,
        sourceBodyHash: null,
      });
      continue;
    }

    const url = `https://api.github.com/repos/${ref.fullRepo}/issues/${ref.number}`;
    const req = createRequestSignal(signal, timeoutMs);
    let response;
    try {
      response = await raceWithSignal(
        fetcher(url, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'omit',
          signal: req.signal,
          headers: { Accept: 'application/vnd.github+json' },
        }),
        req.signal,
      );
      if (signal?.aborted) {
        cancelBodyQuietly(response);
        throw makeAbortError();
      }
      if (req.didTimeout()) {
        cancelBodyQuietly(response);
        results.push({ ...ref, status: 'timeout', httpStatus: null, sourceBodyHash: null });
        continue;
      }

      updateRateLimitState(rateLimit, response);

      if (response.status === 429) {
        cancelBodyQuietly(response);
        results.push({
          ...ref,
          status: 'rate_limited',
          httpStatus: 429,
          resetAt: headerGet(response, 'x-ratelimit-reset') || rateLimit?.resetAt || null,
          sourceBodyHash: null,
        });
        continue;
      }

      if (response.status === 403) {
        const remaining = headerGet(response, 'x-ratelimit-remaining');
        let isRateLimited = remaining === '0';
        if (!isRateLimited) {
          try {
            const cloned = response.clone();
            const txt = await raceWithSignal(cloned.text(), req.signal, () => cancelBodyQuietly(cloned));
            if (/rate limit/i.test(txt)) isRateLimited = true;
          } catch (err) {
            if (signal?.aborted || isAbortLike(err)) throw makeAbortError();
            if (req.didTimeout()) {
              results.push({ ...ref, status: 'timeout', httpStatus: null, sourceBodyHash: null });
              continue;
            }
          }
        }
        cancelBodyQuietly(response);
        results.push({
          ...ref,
          status: isRateLimited ? 'rate_limited' : 'forbidden',
          httpStatus: 403,
          resetAt: isRateLimited ? headerGet(response, 'x-ratelimit-reset') || rateLimit?.resetAt || null : null,
          sourceBodyHash: null,
        });
        continue;
      }

      if (response.status === 404) {
        cancelBodyQuietly(response);
        results.push({ ...ref, status: 'not_found', httpStatus: 404, sourceBodyHash: null });
        continue;
      }

      if (response.status === 410) {
        cancelBodyQuietly(response);
        results.push({ ...ref, status: 'gone', httpStatus: 410, sourceBodyHash: null });
        continue;
      }

      if (!response.ok) {
        cancelBodyQuietly(response);
        results.push({ ...ref, status: 'http_error', httpStatus: response.status, sourceBodyHash: null });
        continue;
      }

      let data;
      try {
        data = await raceWithSignal(response.json(), req.signal, () => cancelBodyQuietly(response));
      } catch (err) {
        if (signal?.aborted || isAbortLike(err)) throw makeAbortError();
        if (req.didTimeout()) {
          results.push({ ...ref, status: 'timeout', httpStatus: null, sourceBodyHash: null });
          continue;
        }
        results.push({ ...ref, status: 'invalid_metadata', httpStatus: response.status, sourceBodyHash: null });
        continue;
      }

      if (!data || typeof data !== 'object') {
        results.push({ ...ref, status: 'invalid_metadata', httpStatus: response.status, sourceBodyHash: null });
        continue;
      }

      if (data.pull_request) {
        results.push({
          ...ref,
          status: 'pull_request_ref',
          httpStatus: 200,
          title: sanitizeUntrustedText(data.title || '', { maxChars: MAX_TITLE_CHARS, singleLine: true }).text,
          sourceBodyHash: null,
        });
        continue;
      }

      const titleSan = sanitizeUntrustedText(data.title || '', { maxChars: MAX_TITLE_CHARS, singleLine: true });
      const bodySan = sanitizeUntrustedText(data.body || '', { maxBytes: MAX_BODY_BYTES });
      const state = data.state === 'closed' ? 'closed' : 'open';
      const sourceBodyHash = sha256Hex16(`${titleSan.text}\n${bodySan.text}`);
      const untrustedWarnings = [...new Set([...titleSan.warnings, ...bodySan.warnings])];

      results.push({
        ...ref,
        status: 'ok',
        httpStatus: 200,
        state,
        title: titleSan.text,
        body: bodySan.text,
        bodyTruncated: bodySan.truncated || titleSan.truncated,
        untrustedWarnings,
        sourceBodyHash,
      });
    } catch (err) {
      cancelBodyQuietly(response);
      if (signal?.aborted || isAbortLike(err)) {
        if (req.didTimeout() && !signal?.aborted) {
          results.push({ ...ref, status: 'timeout', httpStatus: null, sourceBodyHash: null });
          continue;
        }
        throw makeAbortError();
      }
      if (req.didTimeout()) {
        results.push({ ...ref, status: 'timeout', httpStatus: null, sourceBodyHash: null });
        continue;
      }
      results.push({
        ...ref,
        status: 'network_error',
        httpStatus: null,
        sourceBodyHash: null,
      });
    } finally {
      req.cleanup();
    }
  }

  return results;
}

function normalizeForDedup(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/g, '')
    .trim();
}

function extractExplicitItemsFromSource(source) {
  const body = typeof source?.body === 'string' ? source.body : '';
  if (!body.trim()) return [];
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const items = [];
  let inCodeBlock = false;
  let fenceMarker = '';
  let inHtmlComment = false;
  let inReqSection = false;
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();

    if (inHtmlComment) {
      if (line.includes('-->')) {
        inHtmlComment = false;
        line = line.slice(line.indexOf('-->') + 3);
      } else {
        continue;
      }
    }
    if (line.includes('<!--')) {
      const startIdx = line.indexOf('<!--');
      const endIdx = line.indexOf('-->', startIdx + 4);
      if (endIdx >= 0) {
        line = line.slice(0, startIdx) + ' ' + line.slice(endIdx + 3);
      } else {
        inHtmlComment = true;
        line = line.slice(0, startIdx);
      }
    }

    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceMarker = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceMarker) {
        inCodeBlock = false;
        fenceMarker = '';
      }
      continue;
    }
    if (inCodeBlock) continue;
    if (!line.trim() || /^\s*>/.test(line)) continue;

    if (REQ_HEADING_RE.test(line)) {
      inReqSection = true;
      currentSection = trimmed.replace(/^#+\s*/, '').trim();
      continue;
    }
    if (ANY_HEADING_RE.test(line)) {
      inReqSection = false;
      currentSection = trimmed.replace(/^#+\s*/, '').trim();
      continue;
    }

    const checkMatch = CHECKLIST_LINE_RE.exec(line);
    if (checkMatch) {
      const checkedInSource = checkMatch[1].toLowerCase() === 'x';
      const rawContent = checkMatch[2].trim();
      if (!rawContent || BARE_LINK_LINE_RE.test(rawContent)) continue;
      const cleanedText = stripRequirementPrefixes(rawContent);
      if (!cleanedText) continue;
      items.push({
        origin: 'explicit',
        text: clampQuote(cleanedText, MAX_TITLE_CHARS),
        quote: clampQuote(rawContent, MAX_QUOTE_CHARS),
        quoteHash: sha256Hex16(clampQuote(rawContent, MAX_QUOTE_CHARS)),
        checkedInSource,
        source: {
          ref: source.ref,
          displayRef: source.displayRef,
          kind: source.kind,
          url: source.url,
          line: i + 1,
          section: currentSection || 'checklist',
          sourceBodyHash: source.sourceBodyHash,
        },
      });
      continue;
    }

    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      const rawContent = bulletMatch[1].trim();
      if (!rawContent || BARE_LINK_LINE_RE.test(rawContent)) continue;
      if (inReqSection || NORMATIVE_TERM_RE.test(rawContent)) {
        const cleanedText = stripRequirementPrefixes(rawContent);
        if (!cleanedText) continue;
        items.push({
          origin: 'explicit',
          text: clampQuote(cleanedText, MAX_TITLE_CHARS),
          quote: clampQuote(rawContent, MAX_QUOTE_CHARS),
          quoteHash: sha256Hex16(clampQuote(rawContent, MAX_QUOTE_CHARS)),
          checkedInSource: false,
          source: {
            ref: source.ref,
            displayRef: source.displayRef,
            kind: source.kind,
            url: source.url,
            line: i + 1,
            section: currentSection || (inReqSection ? 'requirements' : 'normative'),
            sourceBodyHash: source.sourceBodyHash,
          },
        });
      }
      continue;
    }

    if (trimmed.length >= 8 && !BARE_LINK_LINE_RE.test(trimmed) && (inReqSection || NORMATIVE_TERM_RE.test(trimmed))) {
      const cleanedText = stripRequirementPrefixes(trimmed);
      if (!cleanedText) continue;
      items.push({
        origin: 'explicit',
        text: clampQuote(cleanedText, MAX_TITLE_CHARS),
        quote: clampQuote(trimmed, MAX_QUOTE_CHARS),
        quoteHash: sha256Hex16(clampQuote(trimmed, MAX_QUOTE_CHARS)),
        checkedInSource: false,
        source: {
          ref: source.ref,
          displayRef: source.displayRef,
          kind: source.kind,
          url: source.url,
          line: i + 1,
          section: currentSection || (inReqSection ? 'requirements' : 'normative'),
          sourceBodyHash: source.sourceBodyHash,
        },
      });
    }
  }

  return items;
}

function buildSafeAutoTaskText(explicitItems) {
  if (!explicitItems.length) return '';
  const lines = [];
  for (const item of explicitItems) {
    const safe = stripRequirementPrefixes(item.text);
    if (!safe) continue;
    lines.push(`[${item.id}] ${safe}`);
  }
  const candidate = lines.join('\n');
  try {
    requirements(candidate);
    return candidate;
  } catch {
    return '';
  }
}

export function extractRequirementsWithProvenance({ prSource, issues = [] }) {
  const seen = new Set();
  const collected = [];

  const issueSources = (issues || [])
    .filter((iss) => iss.status === 'ok')
    .map((iss) => ({
      ref: iss.key,
      displayRef: iss.displayRef,
      kind: 'issue',
      url: iss.url,
      body: iss.body,
      title: iss.title,
      sourceBodyHash: iss.sourceBodyHash,
    }));

  const allSources = [...issueSources];
  if (prSource && prSource.status === 'ok') {
    allSources.push(prSource);
  }

  for (const src of allSources) {
    for (const item of extractExplicitItemsFromSource(src)) {
      const dedupKey = `${src.ref}\0${normalizeForDedup(item.text)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      collected.push(item);
    }
  }

  const requirementsCapped = collected.length > MAX_EXTRACTED_REQUIREMENTS;
  const cappedExplicit = collected.slice(0, MAX_EXTRACTED_REQUIREMENTS).map((item, i) => ({
    id: 'REQ-' + String(i + 1).padStart(2, '0'),
    ...item,
    matchedNodeIds: [],
    linkOrigin: 'inferred',
    location: '',
  }));

  const inferredItems = [];
  if (cappedExplicit.length === 0 && prSource?.title) {
    const cleanedTitle = stripRequirementPrefixes(prSource.title);
    if (cleanedTitle) {
      inferredItems.push({
        id: 'INF-01',
        origin: 'inferred',
        inferredKind: 'pr_title_goal',
        text: clampQuote(cleanedTitle, MAX_TITLE_CHARS),
        quote: clampQuote(prSource.title, MAX_QUOTE_CHARS),
        quoteHash: sha256Hex16(clampQuote(prSource.title, MAX_QUOTE_CHARS)),
        checkedInSource: false,
        source: {
          ref: prSource.ref,
          displayRef: prSource.displayRef,
          kind: 'pr',
          url: prSource.url,
          line: 0,
          section: 'title',
          sourceBodyHash: prSource.sourceBodyHash,
        },
        matchedNodeIds: [],
        linkOrigin: 'inferred',
        location: '',
      });
    }
  }

  const autoTaskText = buildSafeAutoTaskText(cappedExplicit);

  return {
    explicitItems: cappedExplicit,
    inferredItems,
    items: [...cappedExplicit, ...inferredItems],
    requirementsCapped,
    totalExplicitFound: collected.length,
    autoTaskText,
  };
}

// --- Deterministic 0-AI Conflict Detection ---

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'must', 'shall', 'should', 'will',
  'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had', 'not', 'keep', 'stay',
  'true', 'false', 'enable', 'enabled', 'disable', 'disabled', 'allow', 'disallow',
  'remove', 'drop', 'delete', 'set', 'use', 'make', 'default', 'value', 'when', 'than',
  'into', 'onto', 'over', 'under', 'only', 'also', 'all', 'any', 'can', 'may', 'yes', 'no',
  'off', 'active', 'inactive', 'preserve', 'retain', 'support', 'never', 'always', 'required',
  'của', 'và', 'cho', 'với', 'này', 'cần', 'phải', 'được', 'không', 'giữ', 'nguyên',
  'bỏ', 'xóa', 'tắt', 'bật', 'mặc', 'định', 'thêm', 'sửa', 'dùng', 'theo', 'trong', 'khi',
]);

const PARAM_NAMES = new Set([
  'timeout', 'limit', 'discount', 'retries', 'retry', 'max', 'min', 'ttl',
  'threshold', 'cap', 'rate', 'precision', 'decimals', 'delay', 'interval',
  'size', 'length', 'count', 'quota', 'window', 'rounding', 'tax', 'fee',
  'ngưỡng', 'giới hạn', 'giảm giá',
]);

function normalizeSubjectToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[`'"()[\]]/g, '')
    .replace(/[:=]+$/, '')
    .trim();
}

function extractBacktickedAndIdentSubjects(text) {
  const subjects = new Map();
  const add = (tok, weight = 1) => {
    const norm = normalizeSubjectToken(tok);
    if (!norm || norm.length < 3 || STOP_WORDS.has(norm) || /^\d+$/.test(norm)) return;
    if (!subjects.has(norm) || subjects.get(norm).weight < weight) {
      subjects.set(norm, { raw: tok.replace(/[`'"]/g, ''), norm, weight });
    }
  };
  for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_.-]{2,})`/g)) add(m[1], 3);
  // camelCase, snake_case, kebab-case identifiers
  for (const m of text.matchAll(/\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[a-z]+_[a-z0-9_]+|[a-z]+-[a-z0-9-]+)\b/g)) {
    add(m[1], 2);
  }
  // Known parameter nouns
  for (const m of text.matchAll(/\b(timeout|limit|discount|retries|retry|max|min|ttl|threshold|cap|rate|precision|decimals|delay|interval|quota|rounding|tax|fee|giới\s+hạn|ngưỡng|giảm\s+giá)\b/gi)) {
    add(m[1], 2);
  }
  return subjects;
}

function extractBooleanSignals(quote) {
  const lower = String(quote || '').toLowerCase();
  const signals = [];

  const subjects = extractBacktickedAndIdentSubjects(quote);
  const posRe = /\b(?:true|enable[ds]?|allow(?:ed|s)?|active|turned\s+on|bật|cho\s+phép)\b|\bon\b/i;
  const negRe = /\b(?:false|disable[ds]?|disallow(?:ed|s)?|inactive|turned\s+off|tắt|cấm)\b|\boff\b/i;
  const negatePosRe = /\b(?:not|never|don't|do\s+not|must\s+not|cannot|can't|không(?:\s+được)?)\s+(?:be\s+|stay\s+|default\s+to\s+|set\s+to\s+)?(?:true|enable[ds]?|allow(?:ed|s)?|on|active|bật|cho\s+phép)\b/i;
  const negateNegRe = /\b(?:not|never|don't|do\s+not|must\s+not|cannot|can't|không(?:\s+được)?)\s+(?:be\s+|stay\s+|default\s+to\s+|set\s+to\s+)?(?:false|disable[ds]?|disallow(?:ed|s)?|off|inactive|tắt|cấm)\b/i;

  // Check explicit identifier = true/false first.
  const eqMatches = [...quote.matchAll(/`?([A-Za-z_][A-Za-z0-9_.-]{2,})`?\s*(?:=|:|\bto\b|\bas\b|\bis\b|\bstay\b|\bdefault(?:s)?(?:\s+to|\s+must\s+be|\s+must\s+stay)?\b)\s*`?(true|false|on|off|enabled|disabled)`?/gi)];
  for (const m of eqMatches) {
    const subj = normalizeSubjectToken(m[1]);
    if (STOP_WORDS.has(subj)) continue;
    const rawVal = m[2].toLowerCase();
    const polarity = ['true', 'on', 'enabled'].includes(rawVal) ? 'true' : 'false';
    signals.push({ subject: subj, displaySubject: m[1], polarity });
  }

  if (signals.length === 0 && subjects.size > 0) {
    let polarity = null;
    if (negatePosRe.test(lower)) polarity = 'false';
    else if (negateNegRe.test(lower)) polarity = 'true';
    else {
      const hasPos = posRe.test(lower);
      const hasNeg = negRe.test(lower);
      if (hasPos && !hasNeg) polarity = 'true';
      else if (hasNeg && !hasPos) polarity = 'false';
    }
    if (polarity) {
      for (const s of subjects.values()) {
        signals.push({ subject: s.norm, displaySubject: s.raw, polarity });
      }
    }
  }
  return signals;
}

function normalizeUnitValue(numStr, rawUnit) {
  const num = Number(numStr);
  if (!Number.isFinite(num)) return null;
  const u = String(rawUnit || '').toLowerCase().trim();
  if (u === 'ms' || u === 'millisecond' || u === 'milliseconds') return { group: 'time_s', value: num / 1000, display: `${num}ms` };
  if (u === 's' || u === 'sec' || u === 'secs' || u === 'second' || u === 'seconds' || u === 'giây') return { group: 'time_s', value: num, display: `${num}s` };
  if (u === 'm' || u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes' || u === 'phút') return { group: 'time_s', value: num * 60, display: `${num}m` };
  if (u === 'h' || u === 'hr' || u === 'hrs' || u === 'hour' || u === 'hours' || u === 'giờ') return { group: 'time_s', value: num * 3600, display: `${num}h` };
  if (u === '%') return { group: 'percent', value: num, display: `${num}%` };
  if (u === 'kb' || u === 'kib') return { group: 'bytes', value: num * (u === 'kib' ? 1024 : 1000), display: `${num}${rawUnit}` };
  if (u === 'mb' || u === 'mib') return { group: 'bytes', value: num * (u === 'mib' ? 1024 * 1024 : 1000 * 1000), display: `${num}${rawUnit}` };
  if (u === 'b' || u === 'byte' || u === 'bytes') return { group: 'bytes', value: num, display: `${num}B` };
  if (!u) return { group: 'num', value: num, display: String(num) };
  return { group: u, value: num, display: `${num}${rawUnit}` };
}

const PARAM_TOKEN_RE = /(?:giới\s+hạn|ngưỡng|giảm\s+giá|\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b)/gi;
const VALUE_AFTER_RE = /^[^.\n,;]{0,24}?(-?\d+(?:\.\d+)?)\s*(ms|milliseconds?|secs?|seconds?|mins?|minutes?|hrs?|hours?|giây|phút|giờ|%|KiB|MiB|KB|MB|bytes?|s|m|h|b)?(?![A-Za-z0-9_])/i;

function extractThresholdSignals(quote) {
  const signals = [];
  const seen = new Set();
  PARAM_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = PARAM_TOKEN_RE.exec(quote)) !== null) {
    const rawSubj = m[0];
    const normSubj = normalizeSubjectToken(rawSubj);
    const isCamelOrSnake = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(rawSubj) || /[_-]/.test(rawSubj);
    if ((!PARAM_NAMES.has(normSubj) && !isCamelOrSnake) || STOP_WORDS.has(normSubj)) continue;
    const after = quote.slice(m.index + rawSubj.length);
    const valMatch = VALUE_AFTER_RE.exec(after);
    if (!valMatch) continue;
    const normVal = normalizeUnitValue(valMatch[1], valMatch[2] || '');
    if (!normVal) continue;
    const key = `${normSubj}\0${normVal.group}\0${normVal.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    signals.push({ subject: normSubj, displaySubject: rawSubj, ...normVal });
  }
  return signals;
}

function extractNormativeSignals(quote) {
  const lower = String(quote || '').toLowerCase();
  const subjects = extractBacktickedAndIdentSubjects(quote);
  if (subjects.size === 0) return [];

  const keepRe = /\b(?:keep|preserve|retain|must\s+keep|must\s+support|giữ(?:\s+nguyên)?|bắt\s+buộc\s+giữ)\b/i;
  const dropRe = /\b(?:remove|drop|delete|deprecate|do\s+not(?:\s+keep|\s+use|\s+support)?|must\s+not(?:\s+keep|\s+use|\s+support)?|never(?:\s+use|\s+keep)?|bỏ|xóa|loại\s+bỏ|không\s+được(?:\s+dùng|\s+giữ)?)\b/i;

  const hasKeep = keepRe.test(lower);
  const hasDrop = dropRe.test(lower);
  if (hasKeep === hasDrop) return [];

  const action = hasKeep ? 'keep' : 'remove';
  const out = [];
  for (const s of subjects.values()) {
    out.push({ subject: s.norm, displaySubject: s.raw, action });
  }
  return out;
}

function orderPairSides(a, b) {
  if (a.source.kind !== b.source.kind) {
    return a.source.kind === 'issue' ? [a, b] : [b, a];
  }
  return a.source.ref <= b.source.ref ? [a, b] : [b, a];
}

function toConflictSide(item) {
  return {
    ref: item.source.ref,
    displayRef: item.source.displayRef,
    kind: item.source.kind,
    url: item.source.url,
    line: item.source.line,
    quote: item.quote,
    quoteHash: item.quoteHash,
    sourceBodyHash: item.source.sourceBodyHash,
  };
}

// Deterministic 0-AI cross-source conflict detector (always tagged origin: 'inferred').
export function detectRequirementConflicts(explicitItems = []) {
  const conflicts = new Map();
  const items = Array.isArray(explicitItems) ? explicitItems : [];

  const prepped = items.map((item) => ({
    item,
    bools: extractBooleanSignals(item.quote),
    thresholds: extractThresholdSignals(item.quote),
    normatives: extractNormativeSignals(item.quote),
  }));

  const addConflict = (conflictKind, subject, displaySubject, itemA, itemB, detail) => {
    const [leftItem, rightItem] = orderPairSides(itemA, itemB);
    const key = `conflict:${conflictKind}:${subject}:${leftItem.source.ref}<>${rightItem.source.ref}`;
    if (conflicts.has(key)) return;
    conflicts.set(key, {
      key,
      id: sha256Hex16(key),
      origin: 'inferred',
      conflictKind,
      subject,
      displaySubject,
      detail,
      left: toConflictSide(leftItem),
      right: toConflictSide(rightItem),
      matchedNodeIds: [],
      location: '',
    });
  };

  for (let i = 0; i < prepped.length; i++) {
    for (let j = i + 1; j < prepped.length; j++) {
      const a = prepped[i];
      const b = prepped[j];
      if (a.item.source.ref === b.item.source.ref) continue;

      // 1. Boolean / flag polarity conflict.
      for (const ba of a.bools) {
        for (const bb of b.bools) {
          if (ba.subject === bb.subject && ba.polarity !== bb.polarity) {
            addConflict(
              'boolean_flag',
              ba.subject,
              ba.displaySubject,
              a.item,
              b.item,
              `${ba.displaySubject}: ${ba.polarity} vs ${bb.polarity}`,
            );
          }
        }
      }

      // 2. Numeric threshold / unit conflict (equal normalized values do NOT conflict).
      for (const ta of a.thresholds) {
        for (const tb of b.thresholds) {
          if (ta.subject === tb.subject && ta.group === tb.group && Math.abs(ta.value - tb.value) > 1e-9) {
            addConflict(
              'threshold_value',
              ta.subject,
              ta.displaySubject,
              a.item,
              b.item,
              `${ta.displaySubject}: ${ta.display} vs ${tb.display}`,
            );
          }
        }
      }

      // 3. Normative action conflict (keep/preserve vs remove/drop/do not).
      for (const na of a.normatives) {
        for (const nb of b.normatives) {
          if (na.subject === nb.subject && na.action !== nb.action) {
            addConflict(
              'normative_action',
              na.subject,
              na.displaySubject,
              a.item,
              b.item,
              `${na.displaySubject}: ${na.action} vs ${nb.action}`,
            );
          }
        }
      }
    }
  }

  return [...conflicts.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// Assemble full DF-604 context object prior to AST analysis (node links attached in attachCodeLinksToContext).
export function buildGitHubContext({ baseRepo, prSource, linkResult, issues = [] }) {
  const extracted = extractRequirementsWithProvenance({ prSource, issues });
  const conflicts = detectRequirementConflicts(extracted.explicitItems);
  const accessibleIssues = issues.filter((i) => i.status === 'ok');
  const inaccessibleIssues = issues.filter((i) => i.status !== 'ok' && i.status !== 'pull_request_ref');
  const pullRequestRefs = issues.filter((i) => i.status === 'pull_request_ref');

  const untrustedWarnings = new Set(prSource?.untrustedWarnings || []);
  for (const iss of accessibleIssues) {
    for (const w of iss.untrustedWarnings || []) untrustedWarnings.add(w);
  }

  const missingIssue = accessibleIssues.length === 0;
  const hasCappedIssues = (linkResult?.cappedRefs?.length || 0) > 0;

  const missingReasons = [];
  if (missingIssue) missingReasons.push('no_accessible_issue');
  if (inaccessibleIssues.length > 0) missingReasons.push('inaccessible_issues');
  if (pullRequestRefs.length > 0) missingReasons.push('pull_request_ref');
  if (hasCappedIssues) missingReasons.push('issues_capped');
  if (extracted.requirementsCapped) missingReasons.push('requirements_capped');

  return {
    baseRepo,
    pr: prSource
      ? {
          ref: prSource.ref,
          displayRef: prSource.displayRef,
          url: prSource.url,
          title: prSource.title,
          bodyTruncated: Boolean(prSource.bodyTruncated),
          sourceBodyHash: prSource.sourceBodyHash,
          status: prSource.status,
          untrustedWarnings: [...(prSource.untrustedWarnings || [])],
        }
      : null,
    issues: issues.map((iss) => ({
      key: iss.key,
      owner: iss.owner,
      repo: iss.repo,
      fullRepo: iss.fullRepo,
      number: iss.number,
      relation: iss.relation,
      sameRepo: iss.sameRepo,
      displayRef: iss.displayRef,
      url: iss.url,
      status: iss.status,
      httpStatus: iss.httpStatus ?? null,
      resetAt: iss.resetAt ?? null,
      state: iss.state ?? null,
      title: iss.title ?? '',
      bodyTruncated: Boolean(iss.bodyTruncated),
      sourceBodyHash: iss.sourceBodyHash ?? null,
      untrustedWarnings: [...(iss.untrustedWarnings || [])],
    })),
    cappedRefs: (linkResult?.cappedRefs || []).map((r) => ({
      key: r.key,
      fullRepo: r.fullRepo,
      number: r.number,
      relation: r.relation,
      sameRepo: r.sameRepo,
      displayRef: r.displayRef,
      url: r.url,
    })),
    requirements: extracted.items,
    conflicts,
    unmentionedChanges: [],
    requirementsCapped: extracted.requirementsCapped,
    totalExplicitFound: extracted.totalExplicitFound,
    autoTaskText: extracted.autoTaskText,
    untrustedWarnings: [...untrustedWarnings],
    missingIssue,
    missingReasons,
    _searchableCorpus: [
      prSource?.title || '',
      prSource?.body || '',
      ...accessibleIssues.map((i) => `${i.title || ''}\n${i.body || ''}`),
    ]
      .join('\n')
      .toLowerCase(),
  };
}

function formatNodeLocation(node) {
  const side = node.current || node.old;
  return `${node.path}:${side?.line || 1}${node.current ? '' : ' (trước PR)'}`;
}

function nodeBaseName(path) {
  return String(path || '').split('/').at(-1) || '';
}

// Attach inferred code links (nodeId + path:line) and surface unmentioned changed production nodes after T4 AST.
export function attachCodeLinksToContext(model) {
  const ctx = model?.metadata?.github?.context;
  if (!ctx || !Array.isArray(model?.nodes)) return model;

  const prodNodes = model.nodes.filter((n) => n && !n.test && n.kind !== 'module');
  const corpus = String(ctx._searchableCorpus || '').toLowerCase();
  delete ctx._searchableCorpus;

  const matchNodesForText = (text) => {
    const lower = String(text || '').toLowerCase();
    const matched = [];
    for (const node of prodNodes) {
      const nameLower = String(node.name || '').toLowerCase();
      const baseLower = nodeBaseName(node.path).toLowerCase();
      const stemLower = baseLower.replace(/\.[a-z0-9]+$/i, '');
      const hitName = nameLower.length >= 4 && lower.includes(nameLower);
      const hitFile = (baseLower.length >= 5 && lower.includes(baseLower)) || (stemLower.length >= 6 && lower.includes(stemLower));
      if (hitName || hitFile) matched.push(node);
    }
    return matched;
  };

  for (const req of ctx.requirements || []) {
    const matched = matchNodesForText(`${req.text}\n${req.quote}`);
    req.matchedNodeIds = matched.map((n) => n.id);
    req.linkOrigin = 'inferred';
    req.location = matched[0] ? formatNodeLocation(matched[0]) : '';
  }

  for (const conflict of ctx.conflicts || []) {
    const matched = matchNodesForText(
      `${conflict.subject} ${conflict.displaySubject} ${conflict.left?.quote || ''} ${conflict.right?.quote || ''}`,
    );
    conflict.matchedNodeIds = matched.map((n) => n.id);
    conflict.location = matched[0] ? formatNodeLocation(matched[0]) : '';
  }

  const changedProd = prodNodes.filter((n) => n.state !== 'same');
  const unmentioned = [];
  for (const node of changedProd) {
    const nameLower = String(node.name || '').toLowerCase();
    const baseLower = nodeBaseName(node.path).toLowerCase();
    const mentionedInCorpus =
      (nameLower.length >= 3 && corpus.includes(nameLower)) ||
      (baseLower.length >= 4 && corpus.includes(baseLower));
    if (!mentionedInCorpus) {
      const side = node.current || node.old;
      unmentioned.push({
        id: `UNM-${unmentioned.length + 1}`,
        origin: 'inferred',
        inferredKind: 'unmentioned_change',
        nodeId: node.id,
        name: node.name,
        path: node.path,
        line: side?.line || 1,
        side: node.current ? 'current' : 'old',
        location: formatNodeLocation(node),
      });
    }
  }
  ctx.unmentionedChanges = unmentioned.slice(0, 15);
  return model;
}

// --- Conflict Decision Binding & Unified Reconciliation ---

export function buildConflictDecisionBinding(model, subject, left, right) {
  return sha256Hex16(
    JSON.stringify([
      revisionOf(model),
      String(subject || ''),
      left?.ref || '',
      left?.kind || '',
      left?.sourceBodyHash || '',
      left?.quoteHash || '',
      right?.ref || '',
      right?.kind || '',
      right?.sourceBodyHash || '',
      right?.quoteHash || '',
    ]),
  );
}

export function formatConflictSourceLabel(side) {
  if (!side) return '';
  if (side.kind === 'issue') {
    return side.ref || side.displayRef || '';
  }
  return side.displayRef || side.ref || '';
}

export function getConflictDecisionOptions(conflict) {
  if (!conflict?.left || !conflict?.right) return [];
  return [
    {
      decision: 'follow_source',
      chosenRef: conflict.left.ref,
      sourceLabel: formatConflictSourceLabel(conflict.left),
    },
    {
      decision: 'follow_source',
      chosenRef: conflict.right.ref,
      sourceLabel: formatConflictSourceLabel(conflict.right),
    },
    { decision: 'needs_clarification', chosenRef: null, sourceLabel: '' },
    { decision: 'not_a_conflict', chosenRef: null, sourceLabel: '' },
  ];
}

function resolveChosenSideForDecision(decision, chosenRef, left, right) {
  if (!VALID_CONFLICT_DECISIONS.includes(decision)) {
    return { ok: false, reason: 'invalid_decision' };
  }
  if (decision === 'needs_clarification' || decision === 'not_a_conflict') {
    return { ok: true, chosenSide: null };
  }
  if (!left || !right) {
    return { ok: false, reason: 'missing_pair' };
  }
  if (decision === 'follow_source') {
    if (!chosenRef || (chosenRef !== left.ref && chosenRef !== right.ref)) {
      return { ok: false, reason: 'chosen_ref_outside_pair' };
    }
    return { ok: true, chosenSide: chosenRef === left.ref ? left : right };
  }
  if (decision === 'follow_pr') {
    const prSides = [left, right].filter((s) => s.kind === 'pr');
    if (prSides.length !== 1) {
      return { ok: false, reason: 'pr_not_in_pair' };
    }
    if (chosenRef && chosenRef !== prSides[0].ref) {
      return { ok: false, reason: 'chosen_ref_outside_pair' };
    }
    return { ok: true, chosenSide: prSides[0] };
  }
  if (decision === 'follow_issue') {
    const issueSides = [left, right].filter((s) => s.kind === 'issue');
    if (issueSides.length === 0) {
      return { ok: false, reason: 'issue_not_in_pair' };
    }
    if (issueSides.length === 2) {
      if (!chosenRef || (chosenRef !== left.ref && chosenRef !== right.ref)) {
        return { ok: false, reason: 'ambiguous_issue_choice' };
      }
      return { ok: true, chosenSide: chosenRef === left.ref ? left : right };
    }
    if (chosenRef && chosenRef !== issueSides[0].ref) {
      return { ok: false, reason: 'chosen_ref_outside_pair' };
    }
    return { ok: true, chosenSide: issueSides[0] };
  }
  return { ok: false, reason: 'invalid_decision' };
}

export function hasConflictScope(record) {
  if (!record || typeof record !== 'object') return false;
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

function hasTrackedConflictScope(record) {
  return Boolean(
    hasConflictScope(record) ||
      (record && typeof record === 'object' && Array.isArray(record.locations)),
  );
}

export function captureConflictScope(conflict) {
  const locations = [];
  const seenLocs = new Set();
  const pushLoc = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seenLocs.has(trimmed)) return;
    seenLocs.add(trimmed);
    locations.push(trimmed);
  };
  pushLoc(conflict?.location);
  if (Array.isArray(conflict?.locations)) {
    for (const loc of conflict.locations) pushLoc(loc);
  }
  const matchedNodeIds = Array.isArray(conflict?.matchedNodeIds)
    ? [...new Set(conflict.matchedNodeIds.filter((id) => typeof id === 'string' && id.trim()))]
    : [];
  return {
    location: locations[0] || '',
    locations,
    matchedNodeIds,
    ...(conflict?.unverifiedPriorScope === true ? { unverifiedPriorScope: true } : {}),
  };
}

export function mergeConflictScopes(...records) {
  const locations = [];
  const seenLocs = new Set();
  const matchedNodeIds = [];
  const seenNodes = new Set();
  let unverifiedPriorScope = false;

  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.unverifiedPriorScope === true) unverifiedPriorScope = true;
    const captured = captureConflictScope(record);
    for (const loc of captured.locations) {
      if (!seenLocs.has(loc)) {
        seenLocs.add(loc);
        locations.push(loc);
      }
    }
    for (const nid of captured.matchedNodeIds) {
      if (!seenNodes.has(nid)) {
        seenNodes.add(nid);
        matchedNodeIds.push(nid);
      }
    }
  }

  return {
    location: locations[0] || '',
    locations,
    matchedNodeIds,
    ...(unverifiedPriorScope ? { unverifiedPriorScope: true } : {}),
  };
}

export function recordConflictNote(review, conflict, noteText, fallbackKey = '') {
  const key = conflict?.key || fallbackKey;
  if (!review || !key) return '';
  const value = String(noteText ?? '');
  const prevDraftScope =
    review.conflictNoteScopes && typeof review.conflictNoteScopes === 'object'
      ? review.conflictNoteScopes[key] || null
      : null;
  const prevDecision =
    review.conflictDecisions && typeof review.conflictDecisions === 'object'
      ? review.conflictDecisions[key] || null
      : null;
  const prevNote =
    (typeof review.conflictNotes?.[key] === 'string' && review.conflictNotes[key].trim()
      ? review.conflictNotes[key]
      : '') ||
    (typeof prevDecision?.note === 'string' ? prevDecision.note : '');
  const inheritedUnverified =
    Boolean(prevNote.trim()) &&
    !hasTrackedConflictScope(prevDraftScope) &&
    !hasTrackedConflictScope(prevDecision);

  review.conflictNotes ??= {};
  review.conflictNotes[key] = value;

  if (conflict) {
    const merged = mergeConflictScopes(
      prevDraftScope,
      prevDecision,
      conflict,
      inheritedUnverified ? { unverifiedPriorScope: true } : null,
    );
    review.conflictNoteScopes ??= {};
    review.conflictNoteScopes[key] = merged;
    if (prevDecision) {
      prevDecision.note = value;
      prevDecision.location = merged.location;
      prevDecision.locations = [...merged.locations];
      prevDecision.matchedNodeIds = [...merged.matchedNodeIds];
      if (merged.unverifiedPriorScope) {
        prevDecision.unverifiedPriorScope = true;
      }
    }
  } else {
    if (inheritedUnverified) {
      review.conflictNoteScopes ??= {};
      review.conflictNoteScopes[key] = {
        location: '',
        locations: [],
        matchedNodeIds: [],
        unverifiedPriorScope: true,
      };
    }
    if (prevDecision) {
      prevDecision.note = value;
      if (inheritedUnverified) {
        prevDecision.unverifiedPriorScope = true;
      }
    }
  }
  return value;
}

export function recordConflictDecision(
  model,
  conflict,
  decision,
  note = '',
  { chosenRef = null, priorScopes = [], inheritedNote = false } = {},
) {
  if (!VALID_CONFLICT_DECISIONS.includes(decision)) {
    throw new Error(`Invalid conflict decision: ${decision}`);
  }
  if (!conflict || !conflict.left || !conflict.right) {
    throw new Error('Conflict is missing source citations.');
  }
  const left = {
    ref: conflict.left.ref,
    displayRef: conflict.left.displayRef || conflict.left.ref,
    kind: conflict.left.kind,
    url: conflict.left.url || '',
    quote: conflict.left.quote,
    quoteHash: conflict.left.quoteHash,
    sourceBodyHash: conflict.left.sourceBodyHash,
  };
  const right = {
    ref: conflict.right.ref,
    displayRef: conflict.right.displayRef || conflict.right.ref,
    kind: conflict.right.kind,
    url: conflict.right.url || '',
    quote: conflict.right.quote,
    quoteHash: conflict.right.quoteHash,
    sourceBodyHash: conflict.right.sourceBodyHash,
  };
  const check = resolveChosenSideForDecision(decision, chosenRef, left, right);
  if (!check.ok) {
    throw new Error(`Invalid conflict decision source (${check.reason})`);
  }
  const chosenSide = check.chosenSide;
  const newBinding = buildConflictDecisionBinding(model, conflict.subject, left, right);
  const priors = (Array.isArray(priorScopes) ? priorScopes : []).filter(
    (p) => p && typeof p === 'object',
  );
  const hadTrackedPrior = priors.some((p) => hasTrackedConflictScope(p));
  const bindingChangedWithoutScope =
    priors.some((p) => p.binding && p.binding !== newBinding) &&
    !priors.some((p) => hasConflictScope(p));
  const unverifiedPriorScope = Boolean(
    inheritedNote && (!hadTrackedPrior || bindingChangedWithoutScope),
  );
  const mergedScope = mergeConflictScopes(
    ...priors,
    conflict,
    unverifiedPriorScope ? { unverifiedPriorScope: true } : null,
  );
  return {
    key: conflict.key,
    id: conflict.id,
    subject: conflict.subject,
    displaySubject: conflict.displaySubject || conflict.subject,
    conflictKind: conflict.conflictKind,
    decision,
    chosenRef: chosenSide?.ref ?? null,
    chosenDisplayRef: chosenSide ? formatConflictSourceLabel(chosenSide) : '',
    note: String(note ?? ''),
    location: mergedScope.location,
    locations: mergedScope.locations,
    matchedNodeIds: mergedScope.matchedNodeIds,
    ...(mergedScope.unverifiedPriorScope ? { unverifiedPriorScope: true } : {}),
    left,
    right,
    binding: newBinding,
    date: new Date().toISOString(),
  };
}

function buildSourceMap(ctx) {
  const map = new Map();
  if (ctx?.pr?.ref) {
    map.set(ctx.pr.ref, {
      ref: ctx.pr.ref,
      displayRef: ctx.pr.displayRef || ctx.pr.ref,
      kind: 'pr',
      status: ctx.pr.status || 'ok',
      httpStatus: 200,
      url: ctx.pr.url || '',
      sourceBodyHash: ctx.pr.sourceBodyHash || null,
    });
  }
  for (const iss of ctx?.issues || []) {
    map.set(iss.key, {
      ref: iss.key,
      displayRef: iss.displayRef || iss.key,
      kind: 'issue',
      status: iss.status,
      httpStatus: iss.httpStatus ?? null,
      url: iss.url || '',
      sourceBodyHash: iss.sourceBodyHash || null,
    });
  }
  for (const capped of ctx?.cappedRefs || []) {
    map.set(capped.key, {
      ref: capped.key,
      displayRef: capped.displayRef || capped.key,
      kind: 'issue',
      status: 'capped',
      httpStatus: null,
      url: capped.url || '',
      sourceBodyHash: null,
    });
  }
  return map;
}

// Single pure source of truth shared by UI, assess(), canApprove(), markdown(), and importSession().
export function reconcileConflictDecisions(model, review) {
  const ctx = model?.metadata?.github?.context;
  const activeConflicts = Array.isArray(ctx?.conflicts) ? ctx.conflicts : [];
  const savedDecisions =
    review?.conflictDecisions && typeof review.conflictDecisions === 'object'
      ? review.conflictDecisions
      : {};
  const draftNotes =
    review?.conflictNotes && typeof review.conflictNotes === 'object'
      ? review.conflictNotes
      : {};

  const activeByKey = new Map(activeConflicts.map((c) => [c.key, c]));
  const allKeys = [...new Set([...activeByKey.keys(), ...Object.keys(savedDecisions)])].sort();
  const sourceMap = buildSourceMap(ctx);

  const entries = [];
  let unresolvedCount = 0;
  let staleCount = 0;
  let validCount = 0;
  let blockingCount = 0;

  for (const key of allKeys) {
    const active = activeByKey.get(key) || null;
    const saved = savedDecisions[key] || null;
    const draftNote = typeof draftNotes[key] === 'string' ? draftNotes[key] : '';

    if (!saved) {
      unresolvedCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: active.id,
        status: 'unresolved',
        blocking: true,
        conflict: active,
        saved: null,
        chosenRef: null,
        chosenDisplayRef: '',
        note: draftNote,
        affectedRefs: [],
        reasonCode: 'no_decision',
      });
      continue;
    }

    const note = typeof saved.note === 'string' && saved.note ? saved.note : draftNote;
    const leftSrc = sourceMap.get(saved.left?.ref);
    const rightSrc = sourceMap.get(saved.right?.ref);

    // 1. Missing linked source (e.g. PR changed Closes #410 -> Closes #415 on same HEAD).
    const missingRefs = [];
    if (!leftSrc) missingRefs.push(saved.left?.displayRef || saved.left?.ref || 'left');
    if (!rightSrc) missingRefs.push(saved.right?.displayRef || saved.right?.ref || 'right');
    if (missingRefs.length > 0) {
      staleCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: saved.id || active?.id || sha256Hex16(key),
        status: 'stale_link_changed',
        blocking: true,
        conflict: active,
        saved,
        note,
        affectedRefs: missingRefs,
        reasonCode: 'link_changed',
      });
      continue;
    }

    // 2. Unverifiable source (404 / 403 / rate_limited / capped / network_error / pull_request_ref).
    const badSources = [];
    if (leftSrc.status !== 'ok') badSources.push({ ref: leftSrc.displayRef, status: leftSrc.status, httpStatus: leftSrc.httpStatus });
    if (rightSrc.status !== 'ok') badSources.push({ ref: rightSrc.displayRef, status: rightSrc.status, httpStatus: rightSrc.httpStatus });
    if (badSources.length > 0) {
      staleCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: saved.id || active?.id || sha256Hex16(key),
        status: 'stale_source_unverifiable',
        blocking: true,
        conflict: active,
        saved,
        note,
        affectedRefs: badSources.map((s) => (s.httpStatus ? `${s.ref} (${s.httpStatus})` : `${s.ref} (${s.status})`)),
        badSources,
        reasonCode: 'source_unverifiable',
      });
      continue;
    }

    // 3. Content changed on either source (even if the conflict disappeared after edit!).
    const changedRefs = [];
    if (leftSrc.sourceBodyHash !== saved.left?.sourceBodyHash) changedRefs.push(leftSrc.displayRef);
    if (rightSrc.sourceBodyHash !== saved.right?.sourceBodyHash) changedRefs.push(rightSrc.displayRef);
    const quoteMismatch =
      active &&
      (active.left?.quoteHash !== saved.left?.quoteHash || active.right?.quoteHash !== saved.right?.quoteHash);
    const expectedBinding = buildConflictDecisionBinding(
      model,
      saved.subject,
      active?.left || saved.left,
      active?.right || saved.right,
    );
    const bindingMismatch = saved.binding !== expectedBinding;

    if (changedRefs.length > 0 || quoteMismatch || bindingMismatch) {
      staleCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: saved.id || active?.id || sha256Hex16(key),
        status: 'stale_source_changed',
        blocking: true,
        conflict: active,
        saved,
        note,
        affectedRefs: changedRefs.length > 0 ? changedRefs : [leftSrc.displayRef, rightSrc.displayRef],
        reasonCode: changedRefs.length > 0 ? 'source_body_changed' : 'quote_or_binding_changed',
      });
      continue;
    }

    // 4. Sources match strictly: honor explicit reviewer decision ONLY if valid for this exact pair.
    const pairCheck = resolveChosenSideForDecision(
      saved.decision,
      saved.chosenRef ?? null,
      saved.left,
      saved.right,
    );
    if (!pairCheck.ok) {
      unresolvedCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: saved.id || active?.id || sha256Hex16(key),
        status: 'unresolved',
        blocking: true,
        conflict: active,
        saved,
        chosenRef: null,
        chosenDisplayRef: '',
        note,
        affectedRefs: [],
        reasonCode: 'invalid_decision_source',
      });
      continue;
    }
    if (saved.decision === 'needs_clarification') {
      unresolvedCount += 1;
      blockingCount += 1;
      entries.push({
        key,
        id: saved.id || active?.id || sha256Hex16(key),
        status: 'unresolved',
        blocking: true,
        conflict: active,
        saved,
        chosenRef: null,
        chosenDisplayRef: '',
        note,
        affectedRefs: [],
        reasonCode: 'needs_clarification',
      });
      continue;
    }

    const chosenSide = pairCheck.chosenSide;
    validCount += 1;
    entries.push({
      key,
      id: saved.id || active?.id || sha256Hex16(key),
      status: 'valid',
      blocking: false,
      conflict: active,
      saved,
      chosenRef: chosenSide?.ref ?? null,
      chosenDisplayRef: chosenSide ? formatConflictSourceLabel(chosenSide) : '',
      note,
      affectedRefs: [],
      reasonCode: 'verified_decision',
    });
  }

  return {
    entries,
    unresolvedCount,
    staleCount,
    validCount,
    blockingCount,
    hasBlocking: blockingCount > 0,
  };
}
