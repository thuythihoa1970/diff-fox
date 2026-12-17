import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { includeFile } from '../src/input.mjs';
import { packets } from '../src/ai.mjs';
import {
  CANARIES,
  callCycle,
  contentHash,
  deletedFunction,
  duplicateNames,
  extractSideSource,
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
const MISSING_DETAILS = new Set([
  'not_in_report_nodes',
  'deleted_in_side',
  'inseparable_same_line',
  'skipped_by_analyzer',
]);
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

// Minimal fail-closed approval validator reflecting PLAN v2.1 P1 rules.
function validateApproval(approved, reportNode, side, sourceVersion) {
  const extracted = extractSideSource(reportNode, side);
  if (!extracted.ok) return extracted;
  const expectedId = `${reportNode.id}#${side}:L${extracted.line}-L${extracted.endLine}`;
  if (
    !approved ||
    approved.id !== expectedId ||
    approved.nodeId !== reportNode.id ||
    approved.path !== reportNode.path ||
    approved.side !== side ||
    approved.sourceVersion !== sourceVersion ||
    approved.contentHash !== extracted.contentHash
  ) {
    return { ok: false, reason: 'not_approved', detail: 'approval_mismatch' };
  }
  return { ok: true, extracted };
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
  assert.equal(live.routes, wide.impacts.length);
  assert.equal(live.provided, new Set(widePkts[0].callers.map((c) => c.route[0])).size);

  const cmpRaw = execFileSync(process.execPath, ['scripts/baseline.mjs', '--compare-040'], {
    cwd: ROOT,
    env: cleanEnv,
    encoding: 'utf8',
  });
  const cmp = JSON.parse(cmpRaw);
  assert.equal(cmp.match, true);
  assert.deepEqual(cmp.differences, []);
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
  assert.equal(rp.comparison.missingSnippets.direct.length, 1);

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

  // Multi-span on same (nodeId, side): approve 1 of 2 spans -> 1 entry planned + 2 segments (1 planned, 1 omitted).
  const msItems = [
    {
      id: `${sla.multiSpanNode.nodeId}#current:L3-L4`,
      entryId: sla.multiSpanNode.nodeId,
      planStatus: 'planned',
    },
    {
      id: `${sla.multiSpanNode.nodeId}#current:L5-L7`,
      entryId: sla.multiSpanNode.nodeId,
      planStatus: 'omitted',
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
  assert.equal(blocks.length, 6);

  const [ex1Selection, ex2B02, ex3B03, ex4GetterSetter, ex5MultiSpan, ex6B08] = blocks;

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

  // Cross-check Example 5 (multi-span on current: 1 entry, 2 segments).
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

  // Cross-check Example 6 (B08 blocked state).
  assert.ok(PLAN_STATUSES.has(ex6B08.planStatus));
  assert.equal(ex6B08.limits.tokenEstimate.isEstimate, true);
  assert.equal(ex6B08.limits.tokenEstimate.costStatus, 'unknown');
  validateB08Summary(ex6B08);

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

  // Negative test 3: reclassifying omitted permission reason into blockedByReason in B08 must fail validator.
  const poisonedB08 = structuredClone(ex6B08);
  poisonedB08.summary.snippets.blockedByReason = { budget_exceeded: 6, not_approved: 2 };
  assert.throws(() => validateB08Summary(poisonedB08), /cannot be reclassified as blocked/);

  // Sanity check unused closed-dictionary constant coverage.
  assert.equal(MISSING_DETAILS.size, 4);
  assert.equal(contentHash('x').startsWith('sha256:'), true);
});
