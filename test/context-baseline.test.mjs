import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { includeFile } from '../src/input.mjs';
import { packets } from '../src/ai.mjs';
import { compareBaseline040, measureBaseline, measureWideCallerCoverage } from '../scripts/baseline.mjs';
import {
  CANARIES,
  MISSING_SOURCE_DETAILS,
  callCycle,
  compareSourceVsPackets,
  contentHash,
  deletedFunction,
  duplicateNames,
  extractSideSource,
  extractSpanSource,
  indirectTest,
  leakAndExclusion,
  missingCallerType,
  rewiredTarget,
  roundingPair,
  sameLineAccessors,
  unicodeAndBudget,
  variant99Plus1,
  wideCallers100,
} from '../fixtures/context.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

const EXCLUSION_REASONS = new Set([
  'not_approved',
  'excluded_path',
  'missing_source',
  'budget_exceeded',
  'outside_selection',
]);
const MISSING_DETAILS = new Set(MISSING_SOURCE_DETAILS);
const PLAN_STATUSES = new Set(['ready', 'blocked']);
const SNIPPET_STATUSES = new Set(['planned', 'omitted', 'blocked']);
const DELIVERY_STATUSES = new Set([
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

// Minimal fail-closed approval validator reflecting PLAN v2.1 P1 and P2-01 span rules.
function validateApproval(approved, reportNode, side, sourceVersion, span = null) {
  const extracted = extractSpanSource(reportNode, side, span);
  if (!extracted.ok) return extracted;
  const expectedId = `${reportNode.id}#${side}:L${extracted.line}-L${extracted.endLine}`;
  if (
    !approved ||
    approved.id !== expectedId ||
    approved.nodeId !== reportNode.id ||
    approved.path !== reportNode.path ||
    approved.side !== side ||
    approved.span?.startLine !== extracted.line ||
    approved.span?.endLine !== extracted.endLine ||
    approved.sourceVersion !== sourceVersion ||
    approved.contentHash !== extracted.contentHash
  ) {
    return { ok: false, reason: 'not_approved', detail: 'approval_mismatch' };
  }
  return { ok: true, extracted };
}

// Independent two-side merge contract validator per docs/context-v1.md#L43-48.
function validateMergedContextItem(ctx, report, approvedContexts, { baseSha, headSha }) {
  const reportNode = report.nodes.find((n) => n.id === ctx.nodeId);
  if (!reportNode) return { ok: false, reason: 'missing_source', detail: 'not_in_report_nodes' };
  if (ctx.path !== reportNode.path) return { ok: false, reason: 'path_mismatch' };
  if (reportNode.rewired === true || ctx.rewired === true) {
    return { ok: false, reason: 'merge_disallowed_rewired' };
  }
  if (ctx.side !== 'both' || !Array.isArray(ctx.sourceRefs) || ctx.sourceRefs.length !== 2) {
    return { ok: false, reason: 'invalid_merge_shape' };
  }

  const oldSrc = extractSpanSource(reportNode, 'old', ctx.span);
  const curSrc = extractSpanSource(reportNode, 'current', ctx.span);
  if (!oldSrc.ok) return oldSrc;
  if (!curSrc.ok) return curSrc;
  if (
    oldSrc.line !== curSrc.line ||
    oldSrc.endLine !== curSrc.endLine ||
    oldSrc.contentHash !== curSrc.contentHash
  ) {
    return { ok: false, reason: 'merge_sources_differ' };
  }
  if (JSON.stringify(ctx.lines) !== JSON.stringify(curSrc.lines)) {
    return { ok: false, reason: 'lines_mismatch' };
  }

  for (const [side, src, expectedVersion] of [
    ['old', oldSrc, baseSha],
    ['current', curSrc, headSha],
  ]) {
    const ref = ctx.sourceRefs.find((r) => r?.side === side);
    if (!ref) return { ok: false, reason: 'missing_side_ref', side };
    const expectedId = `${reportNode.id}#${side}:L${src.line}-L${src.endLine}`;
    if (ref.snippetId !== expectedId) return { ok: false, reason: 'span_mismatch', side };
    if (ref.sourceVersion !== expectedVersion) return { ok: false, reason: 'version_mismatch', side };
    if (ref.contentHash !== src.contentHash) return { ok: false, reason: 'hash_mismatch', side };
    const approved = approvedContexts.find((a) => a.id === expectedId && a.side === side);
    const check = validateApproval(approved, reportNode, side, expectedVersion, ctx.span);
    if (!check.ok) return check;
  }
  return { ok: true };
}

// Entry-level aggregator reflecting PLAN v2.1 P2 rules.
function aggregateEntries(items, planStatus = 'ready') {
  const byEntry = new Map();
  for (const item of items) {
    if (!byEntry.has(item.entryId)) byEntry.set(item.entryId, []);
    byEntry.get(item.entryId).push(item);
  }
  const counts = { discovered: byEntry.size, planned: 0, omitted: 0, blocked: 0 };
  const details = [];
  for (const [entryId, group] of byEntry) {
    const hasPlanned = planStatus === 'ready' && group.some((i) => i.planStatus === 'planned');
    const hasBlocked = group.some((i) => i.planStatus === 'blocked');
    const status = hasPlanned ? 'planned' : hasBlocked ? 'blocked' : 'omitted';
    counts[status]++;
    details.push({
      entryId,
      planStatus: status,
      omittedSnippets: group.filter((i) => i.planStatus === 'omitted').map((i) => i.id),
    });
  }
  return { counts, details };
}

function assertPacketClean(packet, { forbidTexts = [] } = {}) {
  const serialized = JSON.stringify(packet);
  for (const canary of Object.values(CANARIES)) {
    if (serialized.includes(canary)) {
      throw new Error(`Packet leaked canary: ${canary}`);
    }
  }
  if ('localManifest' in packet || 'manifest' in packet || 'manifestItems' in packet) {
    throw new Error('Packet must not include local manifest fields');
  }
  for (const forbidden of forbidTexts) {
    if (serialized.includes(forbidden)) {
      throw new Error(`Packet leaked forbidden text: ${forbidden}`);
    }
  }
}

function validateGetterSetterSpec(docObj) {
  assertPacketClean(docObj.packetExcerptExample, { forbidTexts: ['set price('] });
  const ids = docObj.localManifest.items.map((item) => item.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error('Duplicate snippetId detected in localManifest.items');
  }
  const { counts } = aggregateEntries(docObj.localManifest.items, docObj.planStatus);
  assert.deepEqual(counts, { discovered: 2, planned: 1, omitted: 1, blocked: 0 });
  assert.deepEqual(docObj.summary.entries.product, counts);
  assert.equal(
    docObj.summary.snippets.discovered,
    docObj.summary.snippets.planned + docObj.summary.snippets.omitted + docObj.summary.snippets.blocked,
  );
}

function validateB08Summary(docObj) {
  assert.equal(docObj.planStatus, 'blocked');
  assert.equal(docObj.blockedBeforeNetwork, true);
  assert.equal(docObj.packets.length, 0);
  const { entries, snippets, requests } = docObj.summary;
  assert.equal(
    entries.product.discovered,
    entries.product.planned + entries.product.omitted + entries.product.blocked,
  );
  assert.equal(entries.test.discovered, entries.test.planned + entries.test.omitted + entries.test.blocked);
  assert.equal(snippets.discovered, snippets.planned + snippets.omitted + snippets.blocked);
  const omittedSum = Object.values(snippets.omittedByReason).reduce((a, b) => a + b, 0);
  const blockedSum = Object.values(snippets.blockedByReason).reduce((a, b) => a + b, 0);
  if (omittedSum !== snippets.omitted || blockedSum !== snippets.blocked) {
    throw new Error('B08 snippet reason totals do not match summary counts');
  }
  for (const reason of Object.keys(snippets.omittedByReason)) {
    if (reason === 'budget_exceeded') {
      throw new Error('budget_exceeded belongs in blockedByReason, not omittedByReason');
    }
  }
  for (const reason of Object.keys(snippets.blockedByReason)) {
    if (reason === 'not_approved' || reason === 'excluded_path' || reason === 'missing_source') {
      throw new Error(`Permission/source omission reason ${reason} cannot be reclassified as blocked`);
    }
  }
  assert.ok(requests.required > requests.maxAllowed);
  assert.equal(requests.planned, 0);
}

function validateB08bSummary(docObj) {
  assert.equal(docObj.planStatus, 'ready');
  assert.equal(docObj.blockedBeforeNetwork, false);
  assert.equal(docObj.blockReason, null);
  assert.ok(docObj.limits.primaryRequests <= docObj.limits.maxRequests);
  assert.ok(docObj.limits.requiredRequests > docObj.limits.maxRequests);
  assert.equal(docObj.limits.plannedRequests, docObj.summary.requests.planned);
  assert.ok(docObj.summary.requests.planned <= docObj.summary.requests.maxAllowed);
  assert.ok(docObj.summary.snippets.planned > 0);
  assert.ok(docObj.summary.snippets.blocked > 0);
  const { entries, snippets, requests } = docObj.summary;
  assert.equal(
    entries.product.discovered,
    entries.product.planned + entries.product.omitted + entries.product.blocked,
  );
  assert.equal(entries.test.discovered, entries.test.planned + entries.test.omitted + entries.test.blocked);
  assert.equal(snippets.discovered, snippets.planned + snippets.omitted + snippets.blocked);
  const omittedSum = Object.values(snippets.omittedByReason).reduce((a, b) => a + b, 0);
  const blockedSum = Object.values(snippets.blockedByReason).reduce((a, b) => a + b, 0);
  if (omittedSum !== snippets.omitted || blockedSum !== snippets.blocked) {
    throw new Error('B08.b snippet reason totals do not match summary counts');
  }
  for (const reason of Object.keys(snippets.omittedByReason)) {
    if (reason === 'budget_exceeded') {
      throw new Error('budget_exceeded belongs in blockedByReason, not omittedByReason');
    }
  }
  for (const reason of Object.keys(snippets.blockedByReason)) {
    if (reason === 'not_approved' || reason === 'excluded_path' || reason === 'missing_source') {
      throw new Error(`Permission/source omission reason ${reason} cannot be reclassified as blocked`);
    }
  }
  assert.equal(requests.byDeliveryStatus.not_sent, requests.planned);
}

// Group 1: Historical snapshot integrity (read-only).
test('Group 1 · historical snapshots baseline-030.json and baseline-040.json remain intact', () => {
  const b030 = JSON.parse(readFileSync(resolve(ROOT, 'fixtures/baseline-030.json'), 'utf8'));
  assert.deepEqual(b030, {
    missing: 'ready',
    unrelated: 'ready',
    intendedWithoutProof: 'ready',
    citationAccepted: 1,
    indistinguishable: true,
    routes: 100,
    checklist: 101,
    provided: 8,
  });

  const b040 = JSON.parse(readFileSync(resolve(ROOT, 'fixtures/baseline-040.json'), 'utf8'));
  assert.equal(b040.provenance.productCodeSha, '76bf6ffd72b1837688e8158a5715356f2b088598');
  assert.equal(b040.provenance.productVersion, '0.4.0');
  assert.equal(b040.provenance.measurementScript.path, 'scripts/baseline.mjs');
  assert.equal(b040.provenance.measurementScript.addedIn, 'DF-501');
  assert.equal(b040.provenance.verificationSummary.liveModelCalls, 0);
  assert.equal(b040.provenance.verificationSummary.apiKeysRequired, false);
  assert.equal(b040.baseline.indistinguishable, true);
  assert.equal(b040.baseline.wide100.discoveredProductEntries, 100);
  assert.equal(b040.baseline.wide100.uniqueCallerNamesInPacket, 8);
  assert.equal(b040.baseline.wide100.callerBodiesInPacket, 0);
  assert.equal(b040.baseline.wide100.silentlyOmittedEntries, 92);
});

// Group 2: Single-command execution & live self-consistency without API keys.
test('Group 2 · scripts/baseline.mjs runs offline and matches live packets() payloads', () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPENAI_API_KEY;
  delete cleanEnv.ANTHROPIC_API_KEY;
  delete cleanEnv.GEMINI_API_KEY;

  const raw = execFileSync(process.execPath, ['scripts/baseline.mjs'], {
    cwd: ROOT,
    env: cleanEnv,
    encoding: 'utf8',
  });
  const live = JSON.parse(raw);

  for (const key of [
    'missing',
    'unrelated',
    'intendedWithoutProof',
    'citationAccepted',
    'indistinguishable',
    'routes',
    'checklist',
    'provided',
    'packetSizes',
    'roundingPair',
    'wide100',
    'variant99Plus1',
    'edgeCases',
  ]) {
    assert.ok(Object.hasOwn(live, key), `Missing baseline key: ${key}`);
  }

  const pair = roundingPair();
  const pairDirectPkts = packets(pair.direct, pair.task);
  const pairRoundedPkts = packets(pair.rounded, pair.task);
  assert.equal(
    live.roundingPair.identicalPackets,
    JSON.stringify(pairDirectPkts) === JSON.stringify(pairRoundedPkts),
  );
  assert.deepEqual(
    live.packetSizes.roundingPairDirect,
    pairDirectPkts.map((p) => {
      const json = JSON.stringify(p);
      return { part: p.part, chars: json.length, bytes: Buffer.byteLength(json, 'utf8') };
    }),
  );

  const wide = wideCallers100();
  const widePkts = packets(wide, wide.metadata.task);
  const wideProductIds = new Set(wide.impacts.filter((i) => !i.test).map((i) => i.id));
  const wideNamesByAllPackets = new Set();
  for (const pkt of widePkts) {
    for (const c of pkt.callers || []) {
      const matched = wide.nodes.find((n) => !n.test && n.name === c.route?.[0]);
      if (matched && wideProductIds.has(matched.id)) wideNamesByAllPackets.add(matched.id);
    }
    for (const ctx of pkt.context || []) {
      const ctxId = ctx.entryId || ctx.nodeId || ctx.id;
      if (ctxId && wideProductIds.has(ctxId)) wideNamesByAllPackets.add(ctxId);
    }
  }
  const liveWideCoverage = measureWideCallerCoverage(wide, widePkts);
  assert.equal(live.routes, wide.impacts.length);
  assert.equal(live.provided, wideNamesByAllPackets.size);
  assert.equal(live.provided, liveWideCoverage.uniqueCallerNamesInPacket);
  assert.equal(live.wide100.uniqueCallerNamesInPacket, liveWideCoverage.uniqueCallerNamesInPacket);
  assert.equal(live.wide100.callerBodiesInPacket, liveWideCoverage.callerBodiesInPacket);
  assert.equal(live.wide100.entriesMissingCallerName, liveWideCoverage.entriesMissingCallerName);
  assert.equal(live.wide100.entriesMissingCallerBody, liveWideCoverage.entriesMissingCallerBody);

  const cmpRaw = execFileSync(process.execPath, ['scripts/baseline.mjs', '--compare-040'], {
    cwd: ROOT,
    env: cleanEnv,
    encoding: 'utf8',
  });
  const cmp = JSON.parse(cmpRaw);
  assert.equal(typeof cmp.match, 'boolean');
  assert.ok(Array.isArray(cmp.differences));
  assert.equal(cmp.match, cmp.differences.length === 0);
  assert.equal(cmp.snapshotProvenance.productCodeSha, '76bf6ffd72b1837688e8158a5715356f2b088598');

  // Simulated v0.5 improvement: flipping v0.4 bugs produces explicit diffs without failing tests.
  const improved = structuredClone(measureBaseline());
  improved.edgeCases.leakUnapprovedCallerNameV04 = false;
  improved.roundingPair.identicalPackets = false;
  const simulatedCmp = compareBaseline040(improved);
  assert.equal(simulatedCmp.match, false);
  const diffPaths = simulatedCmp.differences.map((d) => d.path);
  assert.ok(diffPaths.includes('edgeCases.leakUnapprovedCallerNameV04'));
  assert.ok(diffPaths.includes('roundingPair.identicalPackets'));
});

// P1-03: multi-packet caller name and body deduplication with fixed synthetic packet 1 and reversed order.
test('Group 2b · measureWideCallerCoverage deduplicates names and bodies across multiple packets', () => {
  const wide = wideCallers100();
  const fixedPkt1 = {
    part: 1,
    total: 3,
    files: [],
    callers: Array.from({ length: 8 }, (_, i) => ({
      side: 'current',
      route: [`renewPlan${i}`, 'calculateTotal'],
    })),
    context: [],
  };
  const node0 = wide.nodes.find((n) => n.id === 'route0.ts::renewPlan0');
  const src0 = extractSpanSource(node0, 'current');
  const bodyCtx0 = {
    id: 'route0.ts::renewPlan0#current:L1-L1',
    nodeId: 'route0.ts::renewPlan0',
    path: 'route0.ts',
    side: 'current',
    span: { startLine: src0.line, endLine: src0.endLine },
    lines: src0.lines,
  };
  const pkt2 = {
    part: 2,
    total: 3,
    files: [],
    callers: [{ side: 'current', route: ['renewPlan8', 'calculateTotal'] }],
    context: [bodyCtx0],
  };
  const pkt3 = {
    part: 3,
    total: 3,
    files: [],
    callers: [{ side: 'current', route: ['renewPlan8', 'calculateTotal'] }],
    context: [structuredClone(bodyCtx0)],
  };

  for (const sequence of [
    [fixedPkt1, pkt2, pkt3],
    [pkt3, pkt2, fixedPkt1],
  ]) {
    const cov = measureWideCallerCoverage(wide, sequence);
    assert.equal(cov.discoveredProductEntries, 100);
    assert.equal(cov.uniqueCallerNamesInPacket, 9);
    assert.equal(cov.callerBodiesInPacket, 1);
    assert.equal(cov.entriesMissingCallerName, 91);
    assert.equal(cov.entriesMissingCallerBody, 99);
  }

  // Entry present only via context (not callers) must count toward both name and body coverage.
  const node9 = wide.nodes.find((n) => n.id === 'route9.ts::renewPlan9');
  const src9 = extractSpanSource(node9, 'current');
  const pkt4ContextOnly = {
    part: 4,
    total: 4,
    files: [],
    callers: [],
    context: [
      {
        id: 'route9.ts::renewPlan9#current:L1-L1',
        nodeId: 'route9.ts::renewPlan9',
        path: 'route9.ts',
        side: 'current',
        span: { startLine: src9.line, endLine: src9.endLine },
        lines: src9.lines,
      },
    ],
  };
  const covWithContextOnly = measureWideCallerCoverage(wide, [fixedPkt1, pkt2, pkt3, pkt4ContextOnly]);
  assert.equal(covWithContextOnly.uniqueCallerNamesInPacket, 10);
  assert.equal(covWithContextOnly.callerBodiesInPacket, 2);
});

// Group 3: Permanent structural invariants for all 12 fixtures in fixtures/context.mjs.
test('Group 3 · all 12 v0.5 fixtures satisfy permanent structural and P1/P2 invariants', () => {
  // 1. roundingPair
  const rp = roundingPair();
  const rpDirectNode = rp.direct.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  const rpRoundedNode = rp.rounded.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  assert.ok(rpDirectNode && rpRoundedNode);
  assert.notEqual(
    extractSideSource(rpDirectNode, 'current').contentHash,
    extractSideSource(rpRoundedNode, 'current').contentHash,
  );
  assert.deepEqual(rp.comparison, compareSourceVsPackets(rp.direct, rp.rounded, rp.task));

  // 2 & 3. wideCallers100 & variant99Plus1
  const wide = wideCallers100();
  assert.equal(wide.impacts.length, 100);
  const v99 = variant99Plus1();
  assert.equal(v99.report.impacts.length, 100);
  assert.equal(v99.report.impacts.at(-1).id, 'routes/route99.ts::renewPlan99');
  assert.match(v99.report.nodes.find((n) => n.id === v99.outlierId).current.code, /if \(vip\)/);

  // 4. sameLineAccessors + P1 strict side extraction & multi-span
  const sla = sameLineAccessors();
  const getterNode = sla.report.nodes.find((n) => n.id === sla.getterId);
  const setterNode = sla.report.nodes.find((n) => n.id === sla.setterId);
  assert.equal(getterNode.name, 'A.price');
  assert.equal(setterNode.name, 'A.price');
  assert.notEqual(getterNode.id, setterNode.id);
  assert.equal(getterNode.current.line, 2);
  assert.equal(setterNode.current.line, 2);

  // Never read reportNode.code; always read reportNode[side].code.
  assert.equal(getterNode.code, undefined);
  const curGetter = extractSideSource(getterNode, 'current');
  assert.equal(curGetter.ok, true);
  assert.equal(curGetter.code, 'get price() { return calc(12); }');
  const approval = {
    id: `${sla.getterId}#current:L2-L2`,
    nodeId: sla.getterId,
    path: 'billing.ts',
    side: 'current',
    span: { startLine: 2, endLine: 2 },
    sourceVersion: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    contentHash: curGetter.contentHash,
  };
  assert.equal(
    validateApproval(approval, getterNode, 'current', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb').ok,
    true,
  );

  // P1 test: edit getter body on same line 2 -> old approval must be rejected.
  const editedNode = sla.editedCurrentGetter.nodes.find((n) => n.id === sla.getterId);
  assert.equal(editedNode.current.line, 2);
  assert.equal(
    validateApproval(approval, editedNode, 'current', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb').ok,
    false,
  );

  // P1 test: ask for old side with current-only approval -> rejected.
  assert.equal(
    validateApproval(approval, getterNode, 'old', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').ok,
    false,
  );

  // P1 test: missing side (added node missing old) -> missing_source, no cross-side fallback.
  const bonusNode = sla.addedOnlyCurrentNode.nodes.find((n) => n.id === 'billing.ts::A.bonus');
  assert.ok(bonusNode);
  const missingOld = extractSideSource(bonusNode, 'old');
  assert.deepEqual(missingOld, { ok: false, reason: 'missing_source', missingDetail: 'deleted_in_side' });
  assert.ok(MISSING_DETAILS.has(missingOld.missingDetail));

  // Direct tests for invalid_side and span_out_of_bounds against closed MissingSourceDetail enum.
  const invalidSideRes = extractSideSource(getterNode, 'invalid');
  assert.deepEqual(invalidSideRes, { ok: false, reason: 'missing_source', missingDetail: 'invalid_side' });
  assert.ok(MISSING_DETAILS.has(invalidSideRes.missingDetail));

  // P2-01 multi-span on same (nodeId, side): approve ONLY lines 3-4, evaluate 3-4 vs 5-7 dynamically.
  const msNode = sla.multiSpanNode.report.nodes.find((n) => n.id === sla.multiSpanNode.nodeId);
  const outOfRangeSpan = extractSpanSource(msNode, 'current', { startLine: 1, endLine: 99 });
  const invertedSpan = extractSpanSource(msNode, 'current', { startLine: 6, endLine: 4 });
  assert.deepEqual(outOfRangeSpan, {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'span_out_of_bounds',
  });
  assert.deepEqual(invertedSpan, {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'span_out_of_bounds',
  });
  assert.ok(MISSING_DETAILS.has(outOfRangeSpan.missingDetail));
  const span34Src = extractSpanSource(msNode, 'current', sla.multiSpanNode.approvedSpan);
  const span57Src = extractSpanSource(msNode, 'current', sla.multiSpanNode.omittedSpan);
  assert.equal(span34Src.ok, true);
  assert.equal(span57Src.ok, true);
  const span34Approval = {
    id: `${sla.multiSpanNode.nodeId}#current:L3-L4`,
    nodeId: sla.multiSpanNode.nodeId,
    path: 'billing.ts',
    side: 'current',
    span: sla.multiSpanNode.approvedSpan,
    sourceVersion: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    contentHash: span34Src.contentHash,
  };
  const eval34 = validateApproval(
    span34Approval,
    msNode,
    'current',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    sla.multiSpanNode.approvedSpan,
  );
  const eval57 = validateApproval(
    span34Approval,
    msNode,
    'current',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    sla.multiSpanNode.omittedSpan,
  );
  assert.equal(eval34.ok, true);
  assert.equal(eval57.ok, false);

  // Tampering only approved.span (3-4 -> 3-5) must reject approval.
  const tamperedSpanApproval = { ...span34Approval, span: { startLine: 3, endLine: 5 } };
  assert.equal(
    validateApproval(
      tamperedSpanApproval,
      msNode,
      'current',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sla.multiSpanNode.approvedSpan,
    ).ok,
    false,
  );

  const msItems = [
    {
      id: `${sla.multiSpanNode.nodeId}#current:L3-L4`,
      entryId: sla.multiSpanNode.nodeId,
      planStatus: eval34.ok ? 'planned' : 'omitted',
    },
    {
      id: `${sla.multiSpanNode.nodeId}#current:L5-L7`,
      entryId: sla.multiSpanNode.nodeId,
      planStatus: eval57.ok ? 'planned' : 'omitted',
    },
  ];
  const msAgg = aggregateEntries(msItems, 'ready');
  assert.deepEqual(msAgg.counts, { discovered: 1, planned: 1, omitted: 0, blocked: 0 });
  assert.deepEqual(msAgg.details[0].omittedSnippets, [`${sla.multiSpanNode.nodeId}#current:L5-L7`]);

  // 5. missingCallerType (invariant on intentionally omitted type input)
  const mct = missingCallerType();
  assert.ok(mct.reportWithOmittedType.nodes.some((n) => n.id === mct.callerId));
  const missingTypeNode = mct.reportWithOmittedType.nodes.find((n) => n.id === mct.targetTypeId);
  assert.deepEqual(extractSideSource(missingTypeNode, 'current'), {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'not_in_report_nodes',
  });

  // 6. duplicateNames
  const dup = duplicateNames();
  assert.deepEqual(dup.report.impacts.map((i) => i.id).sort(), [
    'billing/plan.ts::formatTotal',
    'cart/plan.ts::formatTotal',
  ]);

  // 7. callCycle
  const cyc = callCycle();
  assert.ok(cyc.report.edges.some((e) => e.from === 'cycle.ts::stepA' && e.to === 'cycle.ts::stepB'));
  assert.ok(cyc.report.edges.some((e) => e.from === 'cycle.ts::stepB' && e.to === 'cycle.ts::stepA'));

  // 8. indirectTest
  const ind = indirectTest();
  assert.equal(ind.report.impacts.filter((i) => !i.test).length, 1);
  assert.ok(ind.report.impacts.some((i) => i.test && i.current.length >= 3));

  // 9. leakAndExclusion
  const leak = leakAndExclusion();
  assert.equal(Object.keys(leak.canaries).length, 7);
  assert.equal(new Set(Object.values(leak.canaries)).size, 7);
  assert.equal(includeFile('vendor/thirdparty.ts'), false);
  assert.equal(includeFile('.difffox-rules.json'), false);
  assert.equal(includeFile('secrets/internal.ts'), true);

  // 10. unicodeAndBudget
  const uni = unicodeAndBudget();
  assert.ok(uni.unicodeMultiByte.utf8Bytes > uni.unicodeMultiByte.utf16Units);
  assert.equal(uni.fitExact.packets.length, 1);
  assert.equal(uni.overByOneSplittable.packets.length, 2);
  assert.deepEqual(
    uni.overByOneSplittable.packets.flatMap((p) => p.files[0].current.map(([n]) => n)),
    [1, 2, 3, 4],
  );
  assert.throws(
    () => packets(uni.singleLineTooLong.report, uni.task, ['long.ts'], uni.singleLineTooLong.budget),
    /quá dài/,
  );

  // 11. deletedFunction
  const del = deletedFunction();
  const delNode = del.report.nodes.find((n) => n.id === del.deletedNodeId);
  assert.equal(delNode.state, 'removed');
  assert.equal(extractSideSource(delNode, 'old').ok, true);
  assert.deepEqual(extractSideSource(delNode, 'current'), {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'deleted_in_side',
  });

  // 12. rewiredTarget
  const rew = rewiredTarget();
  const rewNode = rew.report.nodes.find((n) => n.id === rew.callerId);
  assert.equal(rewNode.state, 'same');
  assert.equal(rewNode.rewired, true);
  assert.equal(rew.report.impacts[0].old.at(-1), 'legacy.ts::calc');
  assert.equal(rew.report.impacts[0].current.at(-1), 'modern.ts::calc');
});

// Group 4: Specification JSON validation of docs/context-v1.md + negative leak/approval tests.
test('Group 4 · docs/context-v1.md JSON examples are valid, consistent with fixtures, and reject leaks', () => {
  const md = readFileSync(resolve(ROOT, 'docs/context-v1.md'), 'utf8');
  const blocks = [...md.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]));
  assert.equal(blocks.length, 7);

  const [ex1Selection, ex2B02, ex3B03, ex4GetterSetter, ex5MultiSpan, ex6B08, ex7B08b] = blocks;

  // Validate closed enums and estimate invariants.
  assert.equal(ex1Selection.limits.tokenEstimate.isEstimate, true);
  assert.equal(ex1Selection.limits.tokenEstimate.costUSD, null);
  assert.equal(ex1Selection.limits.tokenEstimate.costStatus, 'unknown');

  // Cross-check B02 packet lines and hashes against fixtures/context.mjs roundingPair().
  const rp = roundingPair();
  const directBilling = extractSideSource(
    rp.direct.nodes.find((n) => n.id === 'billing.ts::renewPlan'),
    'current',
  );
  const roundedBilling = extractSideSource(
    rp.rounded.nodes.find((n) => n.id === 'billing.ts::renewPlan'),
    'current',
  );
  assert.equal(ex2B02.directPacket.context[0].lines.map(([, text]) => text).join('\n'), directBilling.code);
  assert.equal(ex2B02.roundedPacket.context[0].lines.map(([, text]) => text).join('\n'), roundedBilling.code);
  assert.equal(ex2B02.directPacket.context[0].sourceRefs[0].contentHash, directBilling.contentHash);
  assert.equal(ex2B02.roundedPacket.context[0].sourceRefs[0].contentHash, roundedBilling.contentHash);
  assertPacketClean(ex2B02.directPacket);
  assertPacketClean(ex2B02.roundedPacket);

  // P1-01: verify full B02 sample packets pass, and dropping a line / swapping side / cross-variant detects gaps.
  const b02Check = compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
    packetsA: [ex2B02.directPacket],
    packetsB: [ex2B02.roundedPacket],
  });
  assert.equal(b02Check.identicalPackets, false);
  assert.equal(b02Check.missingSnippets.direct.length, 0);
  assert.equal(b02Check.missingSnippets.rounded.length, 0);

  const droppedLineDirect = structuredClone(ex2B02.directPacket);
  droppedLineDirect.context[0].lines.pop();
  const droppedCheck = compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
    packetsA: [droppedLineDirect],
    packetsB: [ex2B02.roundedPacket],
  });
  assert.equal(droppedCheck.missingSnippets.direct.length, 1);
  assert.equal(droppedCheck.missingSnippets.direct[0].id, 'billing.ts::renewPlan');
  assert.equal(droppedCheck.missingSnippets.rounded.length, 0);

  const swappedSideRounded = structuredClone(ex2B02.roundedPacket);
  swappedSideRounded.context[0].side = 'old';
  swappedSideRounded.context[0].sourceRefs[0].side = 'old';
  const swappedCheck = compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
    packetsA: [ex2B02.directPacket],
    packetsB: [swappedSideRounded],
  });
  assert.equal(swappedCheck.missingSnippets.direct.length, 0);
  assert.equal(swappedCheck.missingSnippets.rounded.length, 1);

  // Single-field side contradiction tests: changing ONLY context.side OR ONLY sourceRefs[0].side must fail.
  const onlyContextSideWrong = structuredClone(ex2B02.roundedPacket);
  onlyContextSideWrong.context[0].side = 'old';
  assert.equal(
    compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
      packetsA: [ex2B02.directPacket],
      packetsB: [onlyContextSideWrong],
    }).missingSnippets.rounded.length,
    1,
  );

  const onlyRefSideWrong = structuredClone(ex2B02.roundedPacket);
  onlyRefSideWrong.context[0].sourceRefs[0].side = 'old';
  assert.equal(
    compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
      packetsA: [ex2B02.directPacket],
      packetsB: [onlyRefSideWrong],
    }).missingSnippets.rounded.length,
    1,
  );

  // Presence check on valid merged packet vs invalid old span in snippetId.
  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const validMergedRounded = structuredClone(ex2B02.roundedPacket);
  validMergedRounded.context[0].side = 'both';
  validMergedRounded.context[0].rewired = false;
  validMergedRounded.context[0].sourceRefs = [
    {
      snippetId: 'billing.ts::renewPlan#old:L2-L5',
      side: 'old',
      sourceVersion: baseSha,
      contentHash: roundedBilling.contentHash,
    },
    {
      snippetId: 'billing.ts::renewPlan#current:L2-L5',
      side: 'current',
      sourceVersion: headSha,
      contentHash: roundedBilling.contentHash,
    },
  ];
  assert.equal(
    compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
      packetsA: [ex2B02.directPacket],
      packetsB: [validMergedRounded],
    }).missingSnippets.rounded.length,
    0,
  );

  const wrongSpanMergedPresence = structuredClone(validMergedRounded);
  wrongSpanMergedPresence.context[0].sourceRefs[0].snippetId = 'billing.ts::renewPlan#old:L2-L4';
  assert.equal(
    compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
      packetsA: [ex2B02.directPacket],
      packetsB: [wrongSpanMergedPresence],
    }).missingSnippets.rounded.length,
    1,
  );

  // Independent two-side merge contract checks against report and per-side approvals (docs/context-v1.md#L43-48).
  const bothRoundedApprovals = [
    {
      id: 'billing.ts::renewPlan#old:L2-L5',
      nodeId: 'billing.ts::renewPlan',
      path: 'billing.ts',
      side: 'old',
      span: { startLine: 2, endLine: 5 },
      sourceVersion: baseSha,
      contentHash: roundedBilling.contentHash,
    },
    {
      id: 'billing.ts::renewPlan#current:L2-L5',
      nodeId: 'billing.ts::renewPlan',
      path: 'billing.ts',
      side: 'current',
      span: { startLine: 2, endLine: 5 },
      sourceVersion: headSha,
      contentHash: roundedBilling.contentHash,
    },
  ];

  // (a) Both sides validly approved, identical span/hash, not rewired -> passes.
  assert.deepEqual(
    validateMergedContextItem(validMergedRounded.context[0], rp.rounded, bothRoundedApprovals, {
      baseSha,
      headSha,
    }),
    { ok: true },
  );

  // (b) Only current approved (old approval missing) -> rejected.
  assert.equal(
    validateMergedContextItem(validMergedRounded.context[0], rp.rounded, [bothRoundedApprovals[1]], {
      baseSha,
      headSha,
    }).reason,
    'not_approved',
  );

  // (c) Wrong span in old snippetId -> rejected.
  assert.equal(
    validateMergedContextItem(wrongSpanMergedPresence.context[0], rp.rounded, bothRoundedApprovals, {
      baseSha,
      headSha,
    }).reason,
    'span_mismatch',
  );

  // (d) Wrong old sourceVersion -> rejected.
  const wrongVersionMerged = structuredClone(validMergedRounded);
  wrongVersionMerged.context[0].sourceRefs[0].sourceVersion = 'cccccccccccccccccccccccccccccccccccccccc';
  assert.equal(
    validateMergedContextItem(wrongVersionMerged.context[0], rp.rounded, bothRoundedApprovals, {
      baseSha,
      headSha,
    }).reason,
    'version_mismatch',
  );

  // (e) Mutated old contentHash -> rejected.
  const mismatchedHashMerged = structuredClone(validMergedRounded);
  mismatchedHashMerged.context[0].sourceRefs[0].contentHash = 'sha256:0000000000000000';
  assert.equal(
    validateMergedContextItem(mismatchedHashMerged.context[0], rp.rounded, bothRoundedApprovals, {
      baseSha,
      headSha,
    }).reason,
    'hash_mismatch',
  );

  // (f) rewiredTarget() with BOTH sides validly approved, identical code, and ctx.rewired omitted -> rejected from report.
  const rew = rewiredTarget();
  const rewNode = rew.report.nodes.find((n) => n.id === rew.callerId);
  const rewCur = extractSpanSource(rewNode, 'current');
  const rewMergedCtx = {
    id: `${rew.callerId}#both:L${rewCur.line}-L${rewCur.endLine}`,
    nodeId: rew.callerId,
    path: rewNode.path,
    side: 'both',
    span: { startLine: rewCur.line, endLine: rewCur.endLine },
    sourceRefs: [
      {
        snippetId: `${rew.callerId}#old:L${rewCur.line}-L${rewCur.endLine}`,
        side: 'old',
        sourceVersion: baseSha,
        contentHash: rewCur.contentHash,
      },
      {
        snippetId: `${rew.callerId}#current:L${rewCur.line}-L${rewCur.endLine}`,
        side: 'current',
        sourceVersion: headSha,
        contentHash: rewCur.contentHash,
      },
    ],
    lines: rewCur.lines,
  };
  const rewApprovals = [
    {
      id: `${rew.callerId}#old:L${rewCur.line}-L${rewCur.endLine}`,
      nodeId: rew.callerId,
      path: rewNode.path,
      side: 'old',
      span: { startLine: rewCur.line, endLine: rewCur.endLine },
      sourceVersion: baseSha,
      contentHash: rewCur.contentHash,
    },
    {
      id: `${rew.callerId}#current:L${rewCur.line}-L${rewCur.endLine}`,
      nodeId: rew.callerId,
      path: rewNode.path,
      side: 'current',
      span: { startLine: rewCur.line, endLine: rewCur.endLine },
      sourceVersion: headSha,
      contentHash: rewCur.contentHash,
    },
  ];
  assert.equal(
    validateMergedContextItem(rewMergedCtx, rew.report, rewApprovals, { baseSha, headSha }).reason,
    'merge_disallowed_rewired',
  );
  const rewiredPresence = compareSourceVsPackets(rew.report, rew.report, rew.task, {
    packetsA: [{ ...ex2B02.directPacket, context: [rewMergedCtx] }],
    packetsB: [{ ...ex2B02.directPacket, context: [rewMergedCtx] }],
  });
  assert.ok(rewiredPresence.missingSnippets.direct.some((s) => s.id === rew.callerId));

  // (g) Wrong ctx.path on merged packet item -> rejected even if approvals match reportNode.path.
  const wrongPathMerged = structuredClone(validMergedRounded.context[0]);
  wrongPathMerged.path = 'other.ts';
  assert.equal(
    validateMergedContextItem(wrongPathMerged, rp.rounded, bothRoundedApprovals, {
      baseSha,
      headSha,
    }).reason,
    'path_mismatch',
  );

  const crossVariantCheck = compareSourceVsPackets(rp.direct, rp.rounded, rp.task, {
    packetsA: [ex2B02.directPacket],
    packetsB: [ex2B02.directPacket],
  });
  assert.equal(crossVariantCheck.missingSnippets.direct.length, 0);
  assert.equal(crossVariantCheck.missingSnippets.rounded.length, 1);

  // Cross-check B03 rejected caller packet contains zero caller paths/names.
  assert.equal(ex3B03.packet.context.length, 0);
  assertPacketClean(ex3B03.packet, { forbidTexts: ['billing.ts', 'renewPlan'] });

  // Cross-check Example 4 (getter/setter 2 entries, 4 segments).
  const sla = sameLineAccessors();
  const getterCurrent = extractSideSource(
    sla.report.nodes.find((n) => n.id === sla.getterId),
    'current',
  );
  assert.equal(ex4GetterSetter.packetExcerptExample.context[0].lines[0][1], getterCurrent.code);
  assert.equal(
    ex4GetterSetter.packetExcerptExample.context[0].sourceRefs[0].contentHash,
    getterCurrent.contentHash,
  );
  assert.equal(ex4GetterSetter.summary.snippets.discovered, 4);
  validateGetterSetterSpec(ex4GetterSetter);
  for (const item of ex4GetterSetter.localManifest.items) {
    assert.ok(SNIPPET_STATUSES.has(item.planStatus));
    assert.ok(DELIVERY_STATUSES.has(item.deliveryStatus));
    if (item.reason) assert.ok(EXCLUSION_REASONS.has(item.reason));
  }

  // Cross-check Example 5 (multi-span on current: 1 entry, 2 segments) dynamically against source spans.
  const msNode = sla.multiSpanNode.report.nodes.find((n) => n.id === sla.multiSpanNode.nodeId);
  const approvedEx5 = ex5MultiSpan.selection.approvedContexts[0];
  const dynamicEx5Items = ex5MultiSpan.localManifest.items.map((item) => {
    const src = extractSpanSource(msNode, item.side, item.span);
    assert.equal(src.ok, true);
    assert.equal(item.id, `${item.nodeId}#${item.side}:L${src.line}-L${src.endLine}`);
    assert.equal(item.contentHash, src.contentHash);
    const check = validateApproval(approvedEx5, msNode, item.side, item.sourceVersion, item.span);
    return {
      ...item,
      planStatus: check.ok ? 'planned' : 'omitted',
    };
  });
  assert.deepEqual(
    dynamicEx5Items.map((i) => i.planStatus),
    ['planned', 'omitted'],
  );
  assert.deepEqual(
    aggregateEntries(dynamicEx5Items, ex5MultiSpan.planStatus).counts,
    ex5MultiSpan.summary.entries.product,
  );
  assert.deepEqual(ex5MultiSpan.summary.entries.product, {
    discovered: 1,
    planned: 1,
    omitted: 0,
    blocked: 0,
  });
  assert.deepEqual(ex5MultiSpan.summary.snippets, {
    unit: 'node_side_span_snippet_id',
    discovered: 2,
    planned: 1,
    omitted: 1,
    blocked: 0,
    omittedByReason: { not_approved: 1 },
    blockedByReason: {},
  });

  // (h) Order-independent multi-span merge approvals: L3-4 first vs reversed vs missing old L5-7.
  const span34Old = extractSpanSource(msNode, 'old', sla.multiSpanNode.approvedSpan);
  const span34Cur = extractSpanSource(msNode, 'current', sla.multiSpanNode.approvedSpan);
  const span57Old = extractSpanSource(msNode, 'old', sla.multiSpanNode.omittedSpan);
  const span57Cur = extractSpanSource(msNode, 'current', sla.multiSpanNode.omittedSpan);
  const mkApproval = (src, side, version, span) => ({
    id: `${msNode.id}#${side}:L${src.line}-L${src.endLine}`,
    nodeId: msNode.id,
    path: msNode.path,
    side,
    span,
    sourceVersion: version,
    contentHash: src.contentHash,
  });
  const old34 = mkApproval(span34Old, 'old', baseSha, sla.multiSpanNode.approvedSpan);
  const cur34 = mkApproval(span34Cur, 'current', headSha, sla.multiSpanNode.approvedSpan);
  const old57 = mkApproval(span57Old, 'old', baseSha, sla.multiSpanNode.omittedSpan);
  const cur57 = mkApproval(span57Cur, 'current', headSha, sla.multiSpanNode.omittedSpan);
  const merged57Ctx = {
    id: `${msNode.id}#both:L${span57Cur.line}-L${span57Cur.endLine}`,
    nodeId: msNode.id,
    path: msNode.path,
    side: 'both',
    span: sla.multiSpanNode.omittedSpan,
    sourceRefs: [
      {
        snippetId: old57.id,
        side: 'old',
        sourceVersion: baseSha,
        contentHash: span57Old.contentHash,
      },
      {
        snippetId: cur57.id,
        side: 'current',
        sourceVersion: headSha,
        contentHash: span57Cur.contentHash,
      },
    ],
    lines: span57Cur.lines,
  };
  assert.deepEqual(
    validateMergedContextItem(merged57Ctx, sla.multiSpanNode.report, [old34, cur34, old57, cur57], {
      baseSha,
      headSha,
    }),
    { ok: true },
  );
  assert.deepEqual(
    validateMergedContextItem(merged57Ctx, sla.multiSpanNode.report, [cur57, old57, cur34, old34], {
      baseSha,
      headSha,
    }),
    { ok: true },
  );
  assert.equal(
    validateMergedContextItem(merged57Ctx, sla.multiSpanNode.report, [old34, cur34, cur57], {
      baseSha,
      headSha,
    }).reason,
    'not_approved',
  );

  // Cross-check Example 6 (B08.a blocked state) and Example 7 (B08.b auxiliary context trimmed).
  assert.ok(PLAN_STATUSES.has(ex6B08.planStatus));
  assert.equal(ex6B08.limits.primaryRequests, 6);
  assert.equal(ex6B08.limits.tokenEstimate.isEstimate, true);
  assert.equal(ex6B08.limits.tokenEstimate.costStatus, 'unknown');
  validateB08Summary(ex6B08);

  assert.ok(PLAN_STATUSES.has(ex7B08b.planStatus));
  assert.equal(ex7B08b.limits.primaryRequests, 1);
  assert.equal(ex7B08b.limits.requiredRequests, 6);
  assert.equal(ex7B08b.limits.plannedRequests, 5);
  assert.equal(ex7B08b.limits.tokenEstimate.isEstimate, true);
  assert.equal(ex7B08b.limits.tokenEstimate.costStatus, 'unknown');
  validateB08bSummary(ex7B08b);
  assert.equal(ex7B08b.localManifest.entries[0].planStatus, 'planned');
  assert.equal(ex7B08b.localManifest.entries[0].blockedSnippets[0].reason, 'budget_exceeded');
  assert.equal(ex7B08b.localManifest.entries[0].omittedSides[0].reason, 'not_approved');

  // Negative test 1: canary injected into cloned B03 packet must fail leak validator.
  const poisonedB03 = structuredClone(ex3B03.packet);
  poisonedB03.files[0].current.push([99, `// ${CANARIES.excludedPath}`]);
  assert.throws(() => assertPacketClean(poisonedB03), /canary/);

  // Negative test 2: setter code or duplicate snippetId in cloned getter/setter spec must fail validator.
  const poisonedSetter = structuredClone(ex4GetterSetter);
  poisonedSetter.packetExcerptExample.context[0].lines.push([2, 'set price(x: number) { calc(x); }']);
  assert.throws(() => validateGetterSetterSpec(poisonedSetter), /forbidden text/);

  const duplicatedSnippet = structuredClone(ex4GetterSetter);
  duplicatedSnippet.localManifest.items[2].id = duplicatedSnippet.localManifest.items[0].id;
  assert.throws(() => validateGetterSetterSpec(duplicatedSnippet), /Duplicate snippetId/);

  // Negative test 3: reclassifying omitted permission reason into blockedByReason in B08.a/B08.b must fail validator.
  const poisonedB08 = structuredClone(ex6B08);
  poisonedB08.summary.snippets.blockedByReason = { budget_exceeded: 6, not_approved: 2 };
  assert.throws(() => validateB08Summary(poisonedB08), /cannot be reclassified as blocked/);
  const poisonedB08b = structuredClone(ex7B08b);
  poisonedB08b.summary.snippets.blockedByReason = { budget_exceeded: 1, not_approved: 1 };
  assert.throws(() => validateB08bSummary(poisonedB08b), /cannot be reclassified as blocked/);

  // Verify closed MissingSourceDetail dictionary in docs/context-v1.md matches MISSING_DETAILS exactly.
  const missingMatch = md.match(/\*\*`MissingSourceDetail`\*\*[^\n]*\n\s*-\s*([^\n]+)/);
  assert.ok(missingMatch, 'MissingSourceDetail section not found in docs/context-v1.md');
  const docMissingDetails = new Set([...missingMatch[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  assert.deepEqual(docMissingDetails, MISSING_DETAILS);
  assert.equal(MISSING_DETAILS.size, 6);
  assert.equal(contentHash('x').startsWith('sha256:'), true);
});
