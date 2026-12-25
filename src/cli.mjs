import { parseArgs } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import { analyze, ignored } from './analyze.mjs';
import { validateChecks, assess } from './advice.mjs';
import { instructions, verifyPacketReview } from './ai.mjs';
import { collectContext, extractSpanSource, makeSnippetId } from './context.mjs';
import { validateEvidence } from './evidence.mjs';
import { resolveRange, snapshots } from './git.mjs';
import { modelName, providerName } from './models.mjs';
import { DELIVERY_STATUSES, computeTaskVersion, planReview } from './plan.mjs';
import { generate, listModels } from './providers.mjs';
import { checklist } from './review.mjs';
import {
  makeExecutionKey,
  packetHash,
  retryPlannedReview,
  runPlannedReview,
  sanitizeOutgoingPacket,
} from './run.mjs';
import {
  FORBIDDEN_AI_EXPORT_KEYS,
  formatSafeErrorByCode,
  sanitizeReportForOutput,
  sanitizeSafeErrorCode,
} from './session.mjs';
import { redactSecrets } from './shared.mjs';

export const USAGE = `DiffFox 0.5 · local Git review for TypeScript and JavaScript
difffox --repo ./project --base main --head HEAD --task task.md --out review.html
  --repo PATH                 repository root (default .)
  --base REF                  target branch (default main)
  --head REF                  proposed commit (default HEAD)
  --direct                    compare tips directly instead of using the merge base
  --dir PATH                  limit both revisions to one subdirectory
  --repository ID             canonical repository ID, defaults to the clone directory name
  --evidence PATH             schema 2 observations for both commits, requires source review
  --checks PATH               JSON test results stamped with the full proposed commit SHA
  --task PATH                 one acceptance criterion per line, optional [functionName]
  --title TITLE               pull request title
  --pr NUMBER                 pull request number
  --out FILE                  standalone HTML or .json (default review.html)
  --force                     overwrite an existing report
  --models PROVIDER           list available models, then exit
  --ai PROVIDER               opt in to review by openai, anthropic, gemini or ollama
  --model ID                  required with --ai, no substitutions
  --preview-ai                inspect Git scope, packets and budget offline without calling providers
  --file PATH                 limit AI scope to specific changed file(s) (repeatable)
  --exclude PATH              permanently exclude path/prefix from AI scope (repeatable, wins over --file)
  --approve-context SPEC      approve context "<nodeId>#(old|current)[:L<start>-L<end>]" (repeatable)
  --selection FILE            JSON selection file ({ changedPaths, excludedPaths, approvedContexts, ... })
  --max-requests N            cap review requests (default 5)
  --max-packet-chars N        cap UTF-16 characters per packet (default 20000)
  --max-payload-bytes N       cap UTF-8 bytes per packet (default 44000)
  --format json|text          preview output format (default json)
  --show-packets              include approved packet payloads on stdout in --format text preview
  --confirm-plan ID           full planId from preview required before sending to --ai
  --confirm-execution KEY     executionKey from a --preview-ai run with the same --ai/--model, required with --confirm-plan
  --retry-from FILE           reuse valid packet results from a prior partial/cancelled JSON report
Exit codes: 0 ok | 1 failed/IO | 2 CLI/Git/retry error | 3 blocked | 4 incomplete evidence | 5 partial | 6 cancelled
AI sends task, changed files (both revisions) and approved context only after --confirm-plan and --confirm-execution, and only to the confirmed provider/model.
Only committed sources are read; partial clones must fetch commits and blobs locally first.`;

const CONFIRMATION_BLOCK_REASONS = new Set([
  'plan_confirmation_required',
  'plan_changed_reconfirmation_required',
  'provider_or_model_changed',
]);

class CliError extends Error {
  constructor(exitCode, message, code = 'cli_error') {
    super(message);
    this.exitCode = exitCode;
    this.code = code;
  }
}

const SAFE_BARE_CLI_ARG_RE = /^[A-Za-z0-9_./][A-Za-z0-9_./@-]*$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function sanitizeCliText(text, env = {}) {
  return redactSecrets(typeof text === 'string' ? text : String(text || ''), {
    env,
    secretEnvOnly: true,
  });
}

// Format a CLI option with POSIX single-quoting when the value has spaces, quotes, metachars, or a leading dash.
export function formatCliFlagArg(flag, value, fallbackPlaceholder = '<path>') {
  if (typeof value !== 'string' || !value || CONTROL_CHAR_RE.test(value)) {
    return `${flag} ${fallbackPlaceholder}`;
  }
  if (SAFE_BARE_CLI_ARG_RE.test(value)) {
    return `${flag} ${value}`;
  }
  return `${flag}='${value.replace(/'/g, "'\\''")}'`;
}

export function parseApproveContextSpec(spec) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new CliError(
      2,
      'Invalid --approve-context spec: expected "<nodeId>#(old|current)[:L<start>-L<end>]".',
    );
  }
  const match = spec.trim().match(/^(.+?)#(old|current)(?::L(\d+)-L(\d+))?$/);
  if (!match || !match[1].trim()) {
    throw new CliError(
      2,
      'Invalid --approve-context spec: expected "<nodeId>#(old|current)[:L<start>-L<end>]".',
    );
  }
  const nodeId = match[1].trim();
  const side = match[2];
  let span = null;
  if (match[3] !== undefined) {
    const startLine = Number(match[3]);
    const endLine = Number(match[4]);
    if (
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine
    ) {
      throw new CliError(2, 'Invalid line range in --approve-context spec.');
    }
    span = { startLine, endLine };
  }
  return { raw: spec.trim(), nodeId, side, span };
}

export function classifyCliOutcome(ai, { signalAborted = false } = {}) {
  if (!ai || typeof ai !== 'object') return { exitCode: 1, category: 'failed' };
  if (ai.blockedBeforeNetwork === true || ai.runStatus === 'blocked' || ai.planStatus === 'blocked') {
    return { exitCode: 3, category: 'blocked' };
  }
  const hasAbortedPart =
    Array.isArray(ai.partOutcomes) &&
    ai.partOutcomes.some(
      (p) => p?.deliveryStatus === 'aborted_in_flight' || p?.deliveryStatus === 'cancelled_before_send',
    );
  if (
    ai.revokedMidRun === true ||
    ai.liveStateUnavailable === true ||
    ai.runStatus === 'cancelled' ||
    signalAborted === true ||
    ai.deliveryStatus === 'aborted_in_flight' ||
    ai.deliveryStatus === 'cancelled_before_send' ||
    hasAbortedPart
  ) {
    return { exitCode: 6, category: 'cancelled' };
  }
  if (ai.runStatus === 'partial') return { exitCode: 5, category: 'partial' };
  if (ai.runStatus === 'failed') return { exitCode: 1, category: 'failed' };
  if (ai.runStatus === 'completed' && ai.complete === false) {
    return { exitCode: 4, category: 'incomplete_evidence' };
  }
  if (ai.runStatus === 'completed' && ai.complete === true) {
    return { exitCode: 0, category: 'completed' };
  }
  return { exitCode: 1, category: 'failed' };
}

export function shouldWriteAiOutput(ai) {
  if (!ai || typeof ai !== 'object') return false;
  if (ai.blockedBeforeNetwork === true || ai.runStatus === 'blocked') return false;
  if (ai.revokedMidRun === true || ai.liveStateUnavailable === true) return false;
  return Array.isArray(ai.completedParts) && ai.completedParts.length > 0;
}

function normalizePath(p) {
  if (typeof p !== 'string' || !p) return '';
  return p.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/');
}

function isPathExcluded(rawPath, excludedList) {
  const p = normalizePath(rawPath);
  if (!p) return false;
  if (ignored(p)) return true;
  for (const rawEx of excludedList) {
    const ex = normalizePath(rawEx);
    if (!ex) continue;
    if (p === ex) return true;
    const prefix = ex.endsWith('/') ? ex : `${ex}/`;
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = typeof err?.code === 'string' ? ` (${err.code})` : '';
    throw new CliError(2, `Cannot read ${label} file${code}.`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const locMatch = String(err?.message || '').match(
      /\b(?:at position \d+(?: \(line \d+ column \d+\))?|line \d+ column \d+)\b/i,
    );
    const loc = locMatch ? ` (${locMatch[0]})` : '';
    throw new CliError(2, `Invalid JSON in ${label} file${loc}.`);
  }
}

function loadSelectionData(selectionPath) {
  if (!selectionPath) return null;
  const data = readJsonFile(selectionPath, '--selection');
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CliError(2, '--selection file must contain a JSON object.');
  }
  for (const key of ['changedPaths', 'excludedPaths', 'approvedContexts', 'requestedSpans']) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      throw new CliError(2, `--selection.${key} must be an array.`);
    }
  }
  return data;
}

function loadRetryState(retryPath) {
  if (!retryPath) return null;
  const parsed = readJsonFile(retryPath, '--retry-from');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(2, '--retry-from file must contain a JSON object.');
  }
  const prevAi = typeof parsed.planId === 'string' && Array.isArray(parsed.partOutcomes) ? parsed : parsed.ai;
  if (
    !prevAi ||
    typeof prevAi !== 'object' ||
    Array.isArray(prevAi) ||
    typeof prevAi.planId !== 'string' ||
    !prevAi.planId.trim() ||
    !Array.isArray(prevAi.partOutcomes) ||
    prevAi.partOutcomes.length === 0
  ) {
    throw new CliError(2, '--retry-from file is missing valid AI planId or partOutcomes.');
  }
  if (
    prevAi.revokedMidRun === true ||
    prevAi.liveStateUnavailable === true ||
    prevAi.blockedBeforeNetwork === true ||
    prevAi.runStatus === 'blocked' ||
    prevAi.planStatus !== 'ready'
  ) {
    throw new CliError(2, '--retry-from file holds a blocked, unready, or revoked run and cannot be reused.');
  }
  if (Array.isArray(parsed.session?.redactions) && parsed.session.redactions.length > 0) {
    throw new CliError(2, '--retry-from file contains redacted history and cannot be reused (readOnlyHistory).');
  }
  if (prevAi.retryReusable === false || prevAi.verificationMode === 'readOnlyHistory') {
    throw new CliError(2, '--retry-from file is marked readOnlyHistory and cannot be reused.');
  }
  if (
    prevAi.manual === true ||
    prevAi.deliveryStatus === 'imported_manual' ||
    prevAi.deliveryStatus === 'copied_manual'
  ) {
    throw new CliError(2, '--retry-from file holds a manual review and cannot be reused for API retry.');
  }
  for (const forbidden of FORBIDDEN_AI_EXPORT_KEYS) {
    if (Object.hasOwn(prevAi, forbidden) && prevAi[forbidden] !== undefined) {
      throw new CliError(2, `--retry-from file contains forbidden field (${forbidden}).`);
    }
  }
  if (typeof prevAi.provider !== 'string' || typeof prevAi.model !== 'string') {
    throw new CliError(2, '--retry-from file is missing provider or model.');
  }
  let normProvider;
  let normModel;
  try {
    normProvider = providerName(prevAi.provider);
    normModel = modelName(normProvider, prevAi.model);
  } catch {
    throw new CliError(2, '--retry-from file contains an invalid provider or model.');
  }

  const expectedTotal = prevAi.partOutcomes.length;
  const seenParts = new Set();
  for (const item of prevAi.partOutcomes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CliError(2, '--retry-from file contains an invalid partOutcomes entry.');
    }
    if (
      !Number.isSafeInteger(item.part) ||
      item.part < 1 ||
      item.part > expectedTotal ||
      seenParts.has(item.part)
    ) {
      throw new CliError(2, '--retry-from file contains invalid or duplicate part numbers.');
    }
    seenParts.add(item.part);
    if (!Number.isSafeInteger(item.total) || item.total !== expectedTotal) {
      throw new CliError(2, '--retry-from file contains mismatched part total.');
    }
    if (typeof item.planId !== 'string' || item.planId !== prevAi.planId) {
      throw new CliError(2, '--retry-from file contains a part with mismatched planId.');
    }
    if (typeof item.deliveryStatus !== 'string' || !DELIVERY_STATUSES.includes(item.deliveryStatus)) {
      throw new CliError(2, '--retry-from file contains an invalid part deliveryStatus.');
    }
    if (typeof item.provider !== 'string' || typeof item.model !== 'string') {
      throw new CliError(2, '--retry-from file contains a part missing provider or model.');
    }
    let itemProvider;
    let itemModel;
    try {
      itemProvider = providerName(item.provider);
      itemModel = modelName(itemProvider, item.model);
    } catch {
      throw new CliError(2, '--retry-from file contains an invalid part provider or model.');
    }
    if (itemProvider !== normProvider || itemModel !== normModel) {
      throw new CliError(2, '--retry-from file mixes providers or models across parts.');
    }
    if (
      item.deliveryStatus === 'completed_valid' &&
      (typeof item.packetHash !== 'string' ||
        !item.packetHash.trim() ||
        !Array.isArray(item.issues) ||
        typeof item.summary !== 'string' ||
        typeof item.impact !== 'string')
    ) {
      throw new CliError(2, '--retry-from file contains an incomplete completed_valid part.');
    }
  }
  if (seenParts.size !== expectedTotal) {
    throw new CliError(2, '--retry-from file is missing partOutcomes entries.');
  }
  assertCompletedPartsMatch(prevAi);
  return prevAi;
}

function assertCompletedPartsMatch(prevAi) {
  const expectedCompleted = prevAi.partOutcomes
    .filter((item) => item.deliveryStatus === 'completed_valid')
    .map((item) => item.part)
    .sort((a, b) => a - b);
  if (!Array.isArray(prevAi.completedParts) || prevAi.completedParts.length !== expectedCompleted.length) {
    throw new CliError(2, '--retry-from file has completedParts inconsistent with partOutcomes.');
  }
  const actualCompleted = [...prevAi.completedParts];
  if (actualCompleted.some((p) => !Number.isSafeInteger(p))) {
    throw new CliError(2, '--retry-from file contains invalid completedParts.');
  }
  actualCompleted.sort((a, b) => a - b);
  for (let i = 0; i < expectedCompleted.length; i++) {
    if (actualCompleted[i] !== expectedCompleted[i]) {
      throw new CliError(2, '--retry-from file has completedParts inconsistent with partOutcomes.');
    }
  }
}

function validateRetryAgainstPlan(prevAi, freshPlan) {
  if (prevAi.partOutcomes.length !== freshPlan.packets.length) {
    throw new CliError(2, '--retry-from file packet count does not match the current plan.');
  }
  let sanitizedPackets;
  try {
    sanitizedPackets = freshPlan.packets.map((pkt) => sanitizeOutgoingPacket(pkt, freshPlan.limits));
  } catch {
    return;
  }
  const expectedHashes = sanitizedPackets.map((pkt) => packetHash(pkt));
  assertCompletedPartsMatch(prevAi);

  for (const item of prevAi.partOutcomes) {
    const idx = item.part - 1;
    const pkt = sanitizedPackets[idx];
    const expectedHash = expectedHashes[idx];
    if (item.deliveryStatus === 'completed_valid') {
      if (item.packetHash !== expectedHash) {
        throw new CliError(2, '--retry-from file contains a completed part with mismatched packetHash.');
      }
      let recheck;
      try {
        const rawCached = JSON.stringify({
          planId: freshPlan.planId,
          part: pkt.part,
          summary: item.summary || 'Verified cached result',
          impact: item.impact || 'Unchanged packet scope',
          findings: item.issues,
        });
        recheck = verifyPacketReview(rawCached, pkt, {
          expectedPlanId: freshPlan.planId,
          expectedPart: pkt.part,
          allPackets: sanitizedPackets,
        });
      } catch {
        throw new CliError(2, '--retry-from file contains tampered or invalid cached findings.');
      }
      if (recheck.deliveryStatus !== 'completed_valid' || recheck.issues.length !== item.issues.length) {
        throw new CliError(2, '--retry-from file contains tampered or invalid cached findings.');
      }
    } else if (
      item.packetHash !== null &&
      item.packetHash !== undefined &&
      item.packetHash !== expectedHash
    ) {
      throw new CliError(2, '--retry-from file contains a part with mismatched packetHash.');
    }
  }
}

function parseNumericLimit(raw) {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  return trimmed ? Number(trimmed) : NaN;
}

function buildSelection(targetModel, targetTask, cliFiles, cliExcludes, approveSpecs, selectionData) {
  const changedPaths = cliFiles.length
    ? [...cliFiles]
    : Array.isArray(selectionData?.changedPaths)
      ? [...selectionData.changedPaths]
      : targetModel.files.map((f) => f.path);

  const excludedPaths = [
    ...(Array.isArray(selectionData?.excludedPaths) ? selectionData.excludedPaths : []),
    ...cliExcludes,
  ];
  const approvedContexts = Array.isArray(selectionData?.approvedContexts)
    ? [...selectionData.approvedContexts]
    : [];
  const requestedSpans = Array.isArray(selectionData?.requestedSpans)
    ? [...selectionData.requestedSpans]
    : [];

  if (approveSpecs.length > 0) {
    const collected = collectContext(targetModel, {
      changedPaths,
      excludedPaths,
      trustedRulesSource: selectionData?.trustedRulesSource ?? null,
      maxSitesPerEdge: selectionData?.maxSitesPerEdge,
      task: targetTask,
      taskLinks: selectionData?.taskLinks,
    });
    const nodesById = new Map((targetModel.nodes || []).map((n) => [n.id, n]));
    const taskVer = computeTaskVersion(targetTask);

    for (const spec of approveSpecs) {
      if (spec.span) {
        requestedSpans.push({ nodeId: spec.nodeId, side: spec.side, span: spec.span });
      }
      const node = nodesById.get(spec.nodeId);
      const inferredPath = node?.path || (spec.nodeId.includes('::') ? spec.nodeId.split('::')[0] : '');
      const excluded = inferredPath ? isPathExcluded(inferredPath, excludedPaths) : false;
      const ext = !excluded && node ? extractSpanSource(node, spec.side, spec.span) : { ok: false };
      if (ext.ok) {
        approvedContexts.push({
          id: makeSnippetId(node.id, spec.side, ext.span),
          nodeId: node.id,
          path: node.path,
          side: spec.side,
          span: ext.span,
          sourceVersion: collected.sourceVersions[spec.side] ?? null,
          contentHash: ext.contentHash,
          taskVersion: taskVer,
        });
      } else {
        approvedContexts.push({
          id: spec.raw,
          nodeId: spec.nodeId,
          path: inferredPath || null,
          side: spec.side,
          span: spec.span,
          sourceVersion: null,
          contentHash: null,
          taskVersion: taskVer,
        });
      }
    }
  }

  const selection = {
    changedPaths,
    excludedPaths,
    approvedContexts,
    requestedSpans,
  };
  if (selectionData?.taskVersion !== undefined) selection.taskVersion = selectionData.taskVersion;
  if (selectionData?.trustedRulesSource !== undefined) {
    selection.trustedRulesSource = selectionData.trustedRulesSource;
  }
  if (selectionData?.maxSitesPerEdge !== undefined) {
    selection.maxSitesPerEdge = selectionData.maxSitesPerEdge;
  }
  if (selectionData?.taskLinks !== undefined) selection.taskLinks = selectionData.taskLinks;
  return selection;
}

export function formatPreviewText(preview, { showPackets = false } = {}) {
  const { git, planId, planStatus, blockReason, limits, budget, summary, manifest, packets } = preview;
  const { provider, model, executionKey } = preview;
  const lines = [];
  const dirSuffix = git.dir ? ` | dir: ${git.dir}` : '';
  lines.push(
    `Git: base ${git.base} (${git.baseSha}) -> head ${git.head} (${git.headSha}) [${git.mode}]${dirSuffix}`,
  );
  lines.push(`Plan: ${planId} · status: ${planStatus}${blockReason ? ` · blockReason: ${blockReason}` : ''}`);

  if (provider && model) {
    lines.push(`Target: ${provider} · ${model}`);
    if (executionKey) {
      lines.push(`Execution key: ${executionKey}`);
      lines.push(
        `Confirm: --ai ${provider} --model ${model} --confirm-plan ${planId} --confirm-execution ${executionKey}`,
      );
    }
  }

  const selectedFiles = (manifest?.files || []).filter((f) => f.planStatus === 'planned');
  const blockedFiles = (manifest?.files || []).filter((f) => f.planStatus === 'blocked');
  const omittedFiles = (manifest?.files || []).filter((f) => f.planStatus === 'omitted');
  lines.push(
    `Files (selected): ${
      selectedFiles.length
        ? selectedFiles.map((f) => `${f.path} [part ${f.packetParts.join(',')}]`).join(', ')
        : '(none)'
    }`,
  );
  if (blockedFiles.length) {
    lines.push(`Files (blocked): ${blockedFiles.map((f) => `${f.path} (${f.reason})`).join(', ')}`);
  }

  const plannedItems = (manifest?.items || []).filter((i) => i.planStatus === 'planned');
  const omittedItems = (manifest?.items || []).filter((i) => i.planStatus === 'omitted');
  const blockedItems = (manifest?.items || []).filter((i) => i.planStatus === 'blocked');

  lines.push(`Approved context (${plannedItems.length}):`);
  if (!plannedItems.length) {
    lines.push('  (none)');
  } else {
    for (const item of plannedItems) {
      const spanTxt = item.span ? `L${item.span.startLine}-L${item.span.endLine}` : 'L?-L?';
      lines.push(
        `  + ${item.id} (${item.kind}, ${item.side}, ${spanTxt}) [part ${item.packetParts.join(',')}]`,
      );
    }
  }

  lines.push('Excluded / Omitted / Uncovered:');
  const uncoveredCount =
    (git.skipped?.length || 0) +
    omittedFiles.length +
    omittedItems.length +
    blockedItems.length +
    (manifest?.rejectedApprovals?.length || 0);
  if (uncoveredCount === 0) {
    lines.push('  (none)');
  } else {
    for (const skippedPath of git.skipped || []) {
      lines.push(`  - file ${skippedPath} (skipped_by_git)`);
    }
    for (const f of omittedFiles) {
      lines.push(`  - file ${f.path} (${f.reason})`);
    }
    for (const item of omittedItems) {
      const spanTxt = item.span ? `, L${item.span.startLine}-L${item.span.endLine}` : '';
      const detail = item.missingDetail || item.approvalDetail;
      lines.push(
        `  - ${item.id} (${item.kind}, ${item.side || 'any'}${spanTxt}) -> ${item.reason}${detail ? `:${detail}` : ''}`,
      );
    }
    for (const item of blockedItems) {
      const spanTxt = item.span ? `, L${item.span.startLine}-L${item.span.endLine}` : '';
      lines.push(
        `  - ${item.id} (${item.kind}, ${item.side || 'any'}${spanTxt}) -> blocked:${item.reason}`,
      );
    }
    for (const rej of manifest?.rejectedApprovals || []) {
      lines.push(`  - approval ${rej.id || rej.nodeId || rej.path || 'unknown'} (${rej.reason})`);
    }
  }

  if (manifest?.crossPacketDependencies?.length) {
    lines.push(
      `Cross-packet dependencies (${manifest.crossPacketDependencies.length}): ${manifest.crossPacketDependencies
        .map((d) => d.type)
        .join(', ')}`,
    );
  }

  const prod = summary?.entries?.product || { discovered: 0, planned: 0, omitted: 0, blocked: 0 };
  const test = summary?.entries?.test || { discovered: 0, planned: 0, omitted: 0, blocked: 0 };
  const snips = summary?.snippets || { discovered: 0, planned: 0, omitted: 0, blocked: 0 };
  lines.push(
    `Coverage: product ${prod.planned}/${prod.discovered} · test ${test.planned}/${test.discovered} · snippets ${snips.planned}/${snips.discovered} (omitted: ${snips.omitted}, blocked: ${snips.blocked})`,
  );

  const est = limits?.tokenEstimate || { estimatedInputTokens: 0, costStatus: 'unknown' };
  const primaryTxt = Number.isSafeInteger(limits?.primaryRequests)
    ? ` · primary: ${limits.primaryRequests}`
    : '';
  lines.push(
    `Packets: ${limits.plannedRequests}/${limits.maxRequests} (required: ${limits.requiredRequests}${primaryTxt} · ${budget.totalChars} chars / ${budget.totalBytes} bytes / ~${est.estimatedInputTokens} est. tokens, cost: ${est.costStatus})`,
  );
  for (const pb of budget?.packets || []) {
    lines.push(
      `  packet ${pb.part}: ${pb.chars} chars / ${pb.bytes} bytes / ~${pb.estimatedInputTokens} est. tokens`,
    );
  }

  // B08.a: derive narrowing hints strictly from Phase-1-passed blockedFiles (never omitted/excluded/skipped).
  if (planStatus === 'blocked' && blockReason === 'max_requests_exceeded') {
    const primaryCount = Number.isSafeInteger(limits?.primaryRequests)
      ? limits.primaryRequests
      : limits.requiredRequests;
    const sampleFile = blockedFiles[0]?.path || null;
    const sampleDirEntry = blockedFiles.find((f) => typeof f.path === 'string' && f.path.includes('/'));
    const rawRelDir = sampleDirEntry
      ? sampleDirEntry.path.slice(0, sampleDirEntry.path.lastIndexOf('/'))
      : null;
    const combinedDir = rawRelDir ? (git?.dir ? `${git.dir.replace(/\/+$/, '')}/${rawRelDir}` : rawRelDir) : null;
    const sampleDir =
      combinedDir &&
      !combinedDir.startsWith('/') &&
      !CONTROL_CHAR_RE.test(combinedDir) &&
      combinedDir.split('/').every((seg) => seg && seg !== '.' && seg !== '..')
        ? combinedDir
        : null;
    const sampleExclude = blockedFiles.length > 1 ? blockedFiles[blockedFiles.length - 1].path : null;
    const fileFlag = formatCliFlagArg('--file', sampleFile, '<path>');
    const dirFlag = formatCliFlagArg('--dir', sampleDir, '<subdir>');
    const excludeFlag = formatCliFlagArg('--exclude', sampleExclude, '<path>');
    lines.push(
      `Blocked (B08.a): primary changes need ${primaryCount} request(s) (full scope: ${limits.requiredRequests}), exceeding limit ${limits.maxRequests}.`,
    );
    lines.push('DiffFox does not automatically drop primary changes or raise --max-requests.');
    lines.push(
      "How to narrow scope with valid CLI flags (POSIX sh/bash/zsh quoting; uses --flag='...' for spaces, quotes, special chars, or leading '-'):",
    );
    lines.push(
      `  ${fileFlag} (repeatable; replace any prior --file flags — adding --file accumulates instead of narrowing)`,
    );
    lines.push(`  ${dirFlag} (limit both revisions to one subdirectory)`);
    lines.push(`  ${excludeFlag} (repeatable: exclude a selected file or prefix)`);
    lines.push('  --selection <file> (supply an explicit JSON selection of changedPaths/approvedContexts)');
    lines.push(
      `  --max-requests ${primaryCount} (optional manual opt-in only to allow enough requests)`,
    );
  }

  // B08.b: list trimmed auxiliary context snippets when primary changes fit within maxRequests.
  const budgetBlockedItems =
    planStatus === 'ready' ? blockedItems.filter((i) => i.reason === 'budget_exceeded') : [];
  if (budgetBlockedItems.length > 0) {
    const primaryCount = Number.isSafeInteger(limits?.primaryRequests)
      ? limits.primaryRequests
      : limits.plannedRequests;
    lines.push(
      `Partial scope (B08.b): kept all ${selectedFiles.length} primary changed file(s) (primary: ${primaryCount}) and ${plannedItems.length} approved context snippet(s) in ${limits.plannedRequests}/${limits.maxRequests} packet(s) (full scope required ${limits.requiredRequests}).`,
    );
    lines.push(`Trimmed auxiliary context (${budgetBlockedItems.length}):`);
    for (const item of budgetBlockedItems) {
      const spanTxt = item.span ? `, L${item.span.startLine}-L${item.span.endLine}` : '';
      lines.push(`  ~ ${item.id} (${item.kind}, ${item.side || 'any'}${spanTxt}) -> budget_exceeded`);
    }
    lines.push(
      `Re-measured payload: ${limits.plannedRequests} request(s) · ${budget.totalChars} chars / ${budget.totalBytes} bytes / ~${est.estimatedInputTokens} est. tokens.`,
    );
    lines.push(
      'Preview made 0 network calls. Nothing is sent automatically; confirm the new planId/executionKey before running --ai.',
    );
  }

  if (showPackets && packets.length > 0) {
    lines.push('Instructions:');
    lines.push(preview.instructions);
    lines.push('Packets:');
    lines.push(JSON.stringify(packets, null, 2));
  } else {
    lines.push('Hint: use --format json or --show-packets to inspect packet payloads on stdout.');
  }

  return lines.join('\n') + '\n';
}

function writeReportOutput(outPath, model, force, env = {}, excludedPaths = []) {
  const revokedScope = Array.isArray(excludedPaths) && excludedPaths.length > 0 ? { excludedPaths } : undefined;
  const cleanModel = sanitizeReportForOutput(model, { env, revokedScope });
  const json = JSON.stringify(cleanModel);
  const result = /\.html$/i.test(outPath)
    ? readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8').replace(
        /<script id="model" type="application\/json">[\s\S]*?<\/script>/,
        () => '<script id="model" type="application/json">' + json.replace(/</g, '\\u003c') + '</script>',
      )
    : json;
  writeFileSync(outPath, result, { flag: force ? 'w' : 'wx', mode: 0o600 });
  return cleanModel;
}

function writeAssessSummary(stdout, stderr, outLabel, model, task, skipped, env = {}) {
  const out = (text) => stdout(sanitizeCliText(text, env));
  out(
    `${outLabel} · ${model.files.length} changed files · ${model.impacts.length} possible caller paths · ${model.stats.diagnostics.length} syntax diagnostics · ${skipped.length} excluded changes\n`,
  );
  const advice = assess(model, checklist(model, task), { viewed: [], results: {}, ai: model.ai });
  out(advice.label + ' · ' + advice.reason + '\n');
  for (const c of advice.cases) {
    out(
      '  ' +
        c.row.requirementId +
        ' · ' +
        (c.scenario?.testId || c.row.text) +
        ' · ' +
        (c.before ?? '—') +
        ' → ' +
        (c.actual ?? '—') +
        ' · ' +
        c.reason +
        '\n',
    );
  }
  for (const item of advice.items.slice(0, 5)) {
    out('  ' + (item.location || '') + ' · ' + item.title + ' · ' + item.action + '\n');
  }
  if (skipped.length) stderr('Outside analysis: ' + skipped.slice(0, 10).join(', ') + '\n');
  if (!model.files.length) stderr('No supported changes. Check refs, scope and committed files.\n');
}

export async function runCli(argv, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const env = opts.env || process.env;
  const signal = opts.signal;
  const stdout = opts.stdout || ((s) => process.stdout.write(s));
  const rawStderr = opts.stderr || ((s) => process.stderr.write(s));
  const stderr = (text) => rawStderr(sanitizeCliText(text, env));
  const fetcher = opts.fetcher;
  const transport = opts.transport;

  try {
    const singleStrings = Object.fromEntries(
      [
        'base',
        'head',
        'task',
        'checks',
        'evidence',
        'repository',
        'repo',
        'dir',
        'title',
        'pr',
        'out',
        'ai',
        'model',
        'models',
        'max-requests',
        'max-packet-chars',
        'max-payload-bytes',
        'selection',
        'format',
        'confirm-plan',
        'confirm-execution',
        'retry-from',
      ].map((k) => [k, { type: 'string' }]),
    );
    const multiStrings = Object.fromEntries(
      ['file', 'exclude', 'approve-context'].map((k) => [k, { type: 'string', multiple: true }]),
    );

    let v;
    try {
      v = parseArgs({
        args: argv,
        options: {
          ...singleStrings,
          ...multiStrings,
          'preview-ai': { type: 'boolean' },
          'show-packets': { type: 'boolean' },
          direct: { type: 'boolean' },
          force: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
        },
      }).values;
    } catch (err) {
      throw new CliError(2, err.message);
    }

    if (v.help) {
      stdout(USAGE + '\n');
      return 0;
    }

    if (v.models !== undefined) {
      if (Object.keys(v).length !== 1) throw new CliError(2, 'Use --models PROVIDER on its own.');
      let prov;
      try {
        prov = providerName(v.models);
      } catch (err) {
        throw new CliError(2, err.message);
      }
      const models = await listModels(prov, { env, fetcher, signal });
      stdout(models.length ? models.join('\n') + '\n' : '');
      return 0;
    }

    const format = v.format ?? 'json';
    if (format !== 'json' && format !== 'text') {
      throw new CliError(2, 'Use --format json or --format text.');
    }

    const isPreview = Boolean(v['preview-ai']);
    if (!v.ai && 'model' in v) {
      throw new CliError(2, 'Choose --ai PROVIDER with --model ID.');
    }
    if (!v.ai && !isPreview && ('confirm-plan' in v || 'confirm-execution' in v || 'retry-from' in v)) {
      throw new CliError(
        2,
        'Use --confirm-plan / --confirm-execution / --retry-from with --ai PROVIDER --model ID.',
      );
    }
    if (
      !v.ai &&
      !isPreview &&
      ['max-requests', 'max-packet-chars', 'max-payload-bytes', 'show-packets'].some((k) => k in v)
    ) {
      throw new CliError(2, 'Choose --ai PROVIDER with --model ID, or use --preview-ai.');
    }

    let provider = null;
    let chosen = null;
    if (v.ai !== undefined) {
      try {
        provider = providerName(v.ai);
        chosen = modelName(provider, v.model);
      } catch (err) {
        throw new CliError(2, err.message);
      }
    }

    const outLabel = v.out || 'review.html';
    if ((!isPreview || v.out !== undefined) && !/\.(html|json)$/i.test(outLabel)) {
      throw new CliError(2, 'Use .html or .json');
    }
    const outPath = resolvePath(cwd, outLabel);

    const approveSpecs = (v['approve-context'] || []).map(parseApproveContextSpec);
    const selectionPath = v.selection ? resolvePath(cwd, v.selection) : null;
    const selectionData = loadSelectionData(selectionPath);
    const retryPath = v['retry-from'] ? resolvePath(cwd, v['retry-from']) : null;
    const prevAi = provider && !isPreview ? loadRetryState(retryPath) : null;

    if (!isPreview && !v.force && existsSync(outPath)) {
      throw new CliError(2, 'Report exists. Choose a new --out or use --force.');
    }

    const repo = resolvePath(cwd, v.repo || '.');
    const base = v.base || 'main';
    const head = v.head || 'HEAD';
    const taskPath = v.task ? resolvePath(cwd, v.task) : null;
    let task = '';
    if (taskPath) {
      try {
        task = readFileSync(taskPath, 'utf8');
      } catch (err) {
        const code = typeof err?.code === 'string' ? ` (${err.code})` : '';
        throw new CliError(2, `Cannot read --task file${code}.`);
      }
    }

    const cliFiles = v.file || [];
    const cliExcludes = v.exclude || [];
    const limits = {};
    if (v['max-requests'] !== undefined) limits.maxRequests = parseNumericLimit(v['max-requests']);
    if (v['max-packet-chars'] !== undefined) {
      limits.maxPacketChars = parseNumericLimit(v['max-packet-chars']);
    }
    if (v['max-payload-bytes'] !== undefined) {
      limits.maxPayloadBytes = parseNumericLimit(v['max-payload-bytes']);
    }

    const snap = snapshots(repo, base, head, v.dir, Boolean(v.direct));
    const buildModel = (s, currentTask = task) => {
      let checks = [];
      if (v.checks) {
        const checksData = readJsonFile(resolvePath(cwd, v.checks), '--checks');
        try {
          checks = validateChecks(checksData, s.headSha);
        } catch (err) {
          throw new CliError(2, err.message);
        }
      }
      const m = analyze(s.base, s.head, {
        title: v.title || 'Review ' + head,
        repo: v.repository || basename(repo),
        pr: v.pr,
        task: currentTask,
        base,
        head,
        baseSha: s.baseSha,
        headSha: s.headSha,
        dir: v.dir,
        skipped: s.skipped,
        checks,
      });
      if (v.evidence) {
        const evData = readJsonFile(resolvePath(cwd, v.evidence), '--evidence');
        try {
          m.evidence = validateEvidence(evData, m);
        } catch (err) {
          throw new CliError(2, err.message);
        }
      }
      return m;
    };

    const model = buildModel(snap);

    const effectiveExcludedPaths = [
      ...(Array.isArray(selectionData?.excludedPaths) ? selectionData.excludedPaths : []),
      ...cliExcludes,
    ];

    if (!provider && !isPreview) {
      const cleanModel = writeReportOutput(outPath, model, Boolean(v.force), env, effectiveExcludedPaths);
      writeAssessSummary(
        stdout,
        stderr,
        outLabel,
        cleanModel,
        cleanModel.metadata.task,
        cleanModel.metadata.skipped || [],
        env,
      );
      return 0;
    }

    const selection = buildSelection(model, task, cliFiles, cliExcludes, approveSpecs, selectionData);

    if (isPreview) {
      const plan = planReview(model, task, selection, limits);
      const previewPayload = {
        provider: provider || null,
        model: chosen || null,
        git: {
          repo: model.metadata.repo,
          base,
          head,
          baseSha: snap.baseSha,
          headSha: snap.headSha,
          mode: v.direct ? 'direct' : 'merge-base',
          dir: v.dir || '',
          skipped: snap.skipped,
        },
        ...plan,
        // Target lock: bound to the effective provider/model; null when no target or the plan is blocked.
        executionKey:
          provider && chosen && plan.planStatus === 'ready' && !plan.blockedBeforeNetwork
            ? makeExecutionKey(plan.planId, provider, chosen)
            : null,
        instructions,
      };
      if (format === 'text') {
        stdout(formatPreviewText(previewPayload, { showPackets: Boolean(v['show-packets']) }));
      } else {
        stdout(JSON.stringify(previewPayload, null, 2) + '\n');
      }
      return plan.planStatus === 'blocked' ? 3 : 0;
    }

    const getCurrentState = async () => {
      const liveRange = resolveRange(repo, base, head, Boolean(v.direct));
      const liveTask = taskPath ? readFileSync(taskPath, 'utf8') : '';
      const liveSelectionData = selectionPath ? loadSelectionData(selectionPath) : null;
      const rangeSame = liveRange.baseSha === snap.baseSha && liveRange.headSha === snap.headSha;
      const taskSame = liveTask === task;
      const selSame = JSON.stringify(liveSelectionData) === JSON.stringify(selectionData);
      if (rangeSame && taskSame && selSame) {
        return { report: model, task, selection, limits };
      }
      const liveSnap = snapshots(repo, base, head, v.dir, Boolean(v.direct));
      const liveModel = buildModel(liveSnap, liveTask);
      const liveSelection = buildSelection(
        liveModel,
        liveTask,
        cliFiles,
        cliExcludes,
        approveSpecs,
        liveSelectionData,
      );
      return { report: liveModel, task: liveTask, selection: liveSelection, limits };
    };

    const baseTransport = typeof transport === 'function' ? transport : generate;
    const loggedTransport = async (prov, mod, pkt, runOpts) => {
      stderr(sanitizeCliText(`${prov} · ${mod} · ${pkt.part}/${pkt.total}\n`, env));
      return await baseTransport(prov, mod, pkt, runOpts);
    };

    const runOpts = {
      report: model,
      task,
      selection,
      limits,
      expectedPlanId: v['confirm-plan'],
      expectedExecutionKey: v['confirm-execution'],
      requireExecutionKey: true,
      provider,
      model: chosen,
      transport: loggedTransport,
      signal,
      env,
      fetcher,
      getCurrentState,
    };

    if (prevAi) {
      const prePlan = planReview(model, task, selection, limits);
      const prevProv = providerName(prevAi.provider);
      const prevMod = modelName(prevProv, prevAi.model);
      if (
        prePlan.planStatus === 'ready' &&
        !prePlan.blockedBeforeNetwork &&
        typeof v['confirm-plan'] === 'string' &&
        v['confirm-plan'] === prePlan.planId &&
        typeof v['confirm-execution'] === 'string' &&
        v['confirm-execution'] === makeExecutionKey(prePlan.planId, provider, chosen) &&
        prevAi.planId === prePlan.planId &&
        prevProv === provider &&
        prevMod === chosen
      ) {
        validateRetryAgainstPlan(prevAi, prePlan);
      }
    }

    const ai = prevAi ? await retryPlannedReview(prevAi, runOpts) : await runPlannedReview(runOpts);
    const { exitCode, category } = classifyCliOutcome(ai, {
      signalAborted: Boolean(signal?.aborted),
    });

    if (shouldWriteAiOutput(ai)) {
      model.ai = ai;
      const cleanModel = writeReportOutput(outPath, model, Boolean(v.force), env, effectiveExcludedPaths);
      writeAssessSummary(
        stdout,
        stderr,
        outLabel,
        cleanModel,
        cleanModel.metadata.task,
        cleanModel.metadata.skipped || [],
        env,
      );
      if (exitCode !== 0) {
        const reasons =
          Array.isArray(ai.incompleteReasons) && ai.incompleteReasons.length
            ? ` · reasons=${ai.incompleteReasons.join(',')}`
            : '';
        stderr(
          sanitizeCliText(
            `DiffFox [${category}]: plan=${ai.planId} · runStatus=${ai.runStatus} · deliveryStatus=${ai.deliveryStatus} · completed=${ai.completedParts.length}/${ai.partOutcomes.length}${reasons}\n`,
            env,
          ),
        );
      }
      return exitCode;
    }

    const hasRestrictedScope =
      effectiveExcludedPaths.length > 0 ||
      Boolean(ai.selection?.excludedPaths?.length) ||
      Boolean(ai.revokedMidRun) ||
      Boolean(ai.liveStateUnavailable);
    const detail =
      ai.blockReason ||
      (ai.revokedMidRun ? 'revoked_mid_run' : '') ||
      (ai.liveStateUnavailable ? 'live_state_unavailable' : '') ||
      ai.deliveryStatus;
    const safeDetail = hasRestrictedScope ? sanitizeSafeErrorCode(detail, 'provider_error') : detail;
    const nextHint = ai.nextPlan?.planId ? ` · confirm=${ai.nextPlan.planId}` : '';
    // Never echo a new executionKey here: the user must re-run the offline preview for the target.
    const targetHint = CONFIRMATION_BLOCK_REASONS.has(ai.blockReason)
      ? ` · next: run --preview-ai --ai ${provider} --model ${chosen}, then confirm with --confirm-plan and --confirm-execution`
      : ai.blockReason === 'max_requests_exceeded' && ai.limits
        ? ` · primary=${ai.limits.primaryRequests ?? ai.limits.requiredRequests} required=${ai.limits.requiredRequests} limit=${ai.limits.maxRequests} · narrow by replacing --file, or using --dir, --exclude, or --selection (or raise --max-requests explicitly)`
        : '';
    const errCodes = (ai.partOutcomes || [])
      .map((p) =>
        p?.errorCode
          ? hasRestrictedScope
            ? sanitizeSafeErrorCode(p.errorCode, 'provider_error')
            : p.errorCode
          : null,
      )
      .filter(Boolean)
      .slice(0, 3)
      .join(',');
    const errHint = errCodes ? ` · codes=${errCodes}` : '';
    const failedWithErr = (ai.partOutcomes || []).find((p) => Boolean(p?.error));
    const errMsg = failedWithErr
      ? hasRestrictedScope
        ? formatSafeErrorByCode(
            failedWithErr.errorCode || failedWithErr.deliveryStatus || safeDetail || 'provider_error',
            'provider_error',
          )
        : failedWithErr.error
      : ai.liveStateError
        ? hasRestrictedScope
          ? formatSafeErrorByCode('live_state_unavailable', 'live_state_unavailable')
          : ai.liveStateError
        : null;
    stderr(
      sanitizeCliText(
        `DiffFox [${category}]: plan=${ai.planId} · runStatus=${ai.runStatus} · reason=${safeDetail}${errHint}${nextHint}${targetHint}${errMsg ? ' · ' + errMsg : ''}\n`,
        env,
      ),
    );
    return exitCode;
  } catch (err) {
    let exitCode = 1;
    if (err instanceof CliError) {
      exitCode = err.exitCode;
    } else if (
      err?.code === 'EEXIST' ||
      err?.code === 'git_missing_object' ||
      err?.code === 'git_error' ||
      err?.code === 'cli_error' ||
      String(err?.code || '').startsWith('ERR_PARSE_ARGS_')
    ) {
      exitCode = 2;
    }
    const rawMsg =
      err?.code === 'EEXIST'
        ? 'Report exists. Choose a new --out or use --force.'
        : err?.message || 'Unknown error';
    stderr(sanitizeCliText(`DiffFox: ${rawMsg}\n`, env));
    return exitCode;
  }
}
