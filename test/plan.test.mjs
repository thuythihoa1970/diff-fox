import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import {
  CONTEXT_SCHEMA,
  DEFAULT_LIMITS as REEXPORT_LIMITS,
  DELIVERY_STATUSES,
  EXCLUSION_REASONS,
  MISSING_SOURCE_DETAILS,
  PLANNER_VERSION,
  PLAN_STATUSES,
  SNIPPET_STATUSES,
  collectContext,
  computeTaskVersion as reexportComputeTaskVersion,
  contentHash,
  extractSpanSource,
  planReview as reexportPlanReview,
} from '../src/context.mjs';
import { DEFAULT_LIMITS, computeTaskVersion, planReview } from '../src/plan.mjs';
import {
  CANARIES,
  callCycle,
  duplicateNames,
  leakAndExclusion,
  missingCallerType,
  rewiredTarget,
  roundingPair,
  sameLineAccessors,
  snippetPresentInPackets,
  variant99Plus1,
  wideCallers100,
} from '../fixtures/context.mjs';
import { meta } from '../fixtures/review.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

function makeApprovals(report, task, selection, filterFn = () => true) {
  const tv = computeTaskVersion(task);
  const collected = collectContext(report, { ...selection, task });
  return collected.candidates.filter(filterFn).map((c) => ({
    id: c.snippetId,
    nodeId: c.nodeId,
    path: c.path,
    side: c.side,
    span: { ...c.span },
    sourceVersion: c.sourceVersion,
    contentHash: c.contentHash,
    taskVersion: tv,
  }));
}

function assertSummaryInvariants(plan) {
  const { entries, supporting, snippets, requests } = plan.summary;
  assert.equal(
    entries.product.discovered,
    entries.product.planned + entries.product.omitted + entries.product.blocked,
  );
  assert.equal(entries.test.discovered, entries.test.planned + entries.test.omitted + entries.test.blocked);
  assert.equal(supporting.discovered, supporting.planned + supporting.omitted + supporting.blocked);
  assert.equal(snippets.discovered, snippets.planned + snippets.omitted + snippets.blocked);
  const omittedSum = Object.values(snippets.omittedByReason).reduce((a, b) => a + b, 0);
  const blockedSum = Object.values(snippets.blockedByReason).reduce((a, b) => a + b, 0);
  assert.equal(omittedSum, snippets.omitted);
  assert.equal(blockedSum, snippets.blocked);
  for (const r of Object.keys(snippets.omittedByReason)) {
    assert.ok(EXCLUSION_REASONS.includes(r));
    assert.notEqual(r, 'budget_exceeded');
  }
  for (const r of Object.keys(snippets.blockedByReason)) {
    assert.equal(r, 'budget_exceeded');
  }
  assert.ok(PLAN_STATUSES.includes(plan.planStatus));
  assert.ok(DELIVERY_STATUSES.includes(plan.deliveryStatus));
  assert.equal(requests.planned, plan.packets.length);
  for (const item of plan.manifest.items) {
    assert.ok(SNIPPET_STATUSES.includes(item.planStatus));
    if (item.reason === 'missing_source') {
      assert.ok(MISSING_SOURCE_DETAILS.includes(item.missingDetail));
    }
  }
}

test('Exports and closed enums from src/plan.mjs and src/context.mjs match contract without TDZ', () => {
  assert.equal(reexportPlanReview, planReview);
  assert.equal(reexportComputeTaskVersion, computeTaskVersion);
  assert.deepEqual(REEXPORT_LIMITS, DEFAULT_LIMITS);
  assert.deepEqual(DEFAULT_LIMITS, {
    maxPacketChars: 20000,
    maxPayloadBytes: 44000,
    maxRequests: 5,
  });
  assert.equal(CONTEXT_SCHEMA, 1);
  assert.equal(PLANNER_VERSION, 'context-v1');
});

test('B02 · planReview distinguishes direct vs rounded callers when approved and rejects cross-variant approval', () => {
  const rp = roundingPair();
  const directSnap = structuredClone(rp.direct);
  const baseSel = { changedPaths: ['pricing.ts'] };
  const directApprovals = makeApprovals(
    rp.direct,
    rp.task,
    baseSel,
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );
  const roundedApprovals = makeApprovals(
    rp.rounded,
    rp.task,
    baseSel,
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );
  const selDirect = { ...baseSel, approvedContexts: directApprovals };
  const selDirectSnap = structuredClone(selDirect);
  const limits = { maxRequests: 5 };
  const limitsSnap = structuredClone(limits);

  const planDirect = planReview(rp.direct, rp.task, selDirect, limits);
  const planRounded = planReview(
    rp.rounded,
    rp.task,
    { ...baseSel, approvedContexts: roundedApprovals },
    limits,
  );

  // Inputs must remain unmutated.
  assert.deepEqual(rp.direct, directSnap);
  assert.deepEqual(selDirect, selDirectSnap);
  assert.deepEqual(limits, limitsSnap);

  for (const plan of [planDirect, planRounded]) {
    assert.equal(plan.planStatus, 'ready');
    assert.equal(plan.blockedBeforeNetwork, false);
    assert.equal(plan.packets.length, 1);
    assertSummaryInvariants(plan);
    assert.equal('callers' in plan.packets[0], false);
    assert.equal('manifest' in plan.packets[0], false);
  }

  assert.notEqual(JSON.stringify(planDirect.packets), JSON.stringify(planRounded.packets));
  const directCaller = rp.direct.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  const roundedCaller = rp.rounded.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  assert.equal(
    snippetPresentInPackets(planDirect.packets, {
      id: directCaller.id,
      nodeId: directCaller.id,
      path: directCaller.path,
      side: 'current',
      line: directCaller.current.line,
      code: directCaller.current.code,
    }),
    true,
  );
  assert.equal(
    snippetPresentInPackets(planRounded.packets, {
      id: roundedCaller.id,
      nodeId: roundedCaller.id,
      path: roundedCaller.path,
      side: 'current',
      line: roundedCaller.current.line,
      code: roundedCaller.current.code,
    }),
    true,
  );

  // Swapping direct's approval onto rounded must fail closed with content_hash_mismatch.
  const swapped = planReview(rp.rounded, rp.task, { ...baseSel, approvedContexts: directApprovals }, limits);
  assert.equal(swapped.planStatus, 'ready');
  assert.equal(swapped.packets[0].context.length, 0);
  const curItem = swapped.manifest.items.find((i) => i.id === 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(curItem.planStatus, 'omitted');
  assert.equal(curItem.reason, 'not_approved');
  assert.equal(curItem.approvalDetail, 'content_hash_mismatch');
});

test('B03 · fail-closed selection, deselected changed file isolation, excludedPaths priority, and 0/7 canaries', () => {
  // 1. Default approvedContexts: [] -> no context snippets sent.
  const rp = roundingPair();
  const defaultPlan = planReview(rp.direct, rp.task, { changedPaths: ['pricing.ts'] });
  assert.equal(defaultPlan.planStatus, 'ready');
  assert.deepEqual(defaultPlan.packets[0].context, []);
  assert.equal(defaultPlan.summary.snippets.planned, 0);
  assert.equal(defaultPlan.summary.snippets.omittedByReason.not_approved, 2);

  // 2. Missing or empty changedPaths -> blocked before network (empty_selection).
  for (const badSel of [undefined, {}, { changedPaths: null }, { changedPaths: [] }]) {
    const blocked = planReview(rp.direct, rp.task, badSel);
    assert.equal(blocked.planStatus, 'blocked');
    assert.equal(blocked.blockedBeforeNetwork, true);
    assert.equal(blocked.blockReason, 'empty_selection');
    assert.deepEqual(blocked.packets, []);
  }

  // 3. Select A, deselect B (with stale valid approvals for B and callerOfB), then deselect all.
  const mkProj = (mult, bSuffix) =>
    new Map([
      ['a.ts', `export function fnA(x: number) { return x * ${mult}; }`],
      ['b.ts', `import { fnA } from './a';\nexport function fnB(x: number) { return fnA(x) + ${bSuffix}; }`],
      ['callerOfA.ts', "import { fnA } from './a';\nexport function runA(x: number) { return fnA(x); }"],
      ['callerOfB.ts', "import { fnB } from './b';\nexport function runB(x: number) { return fnB(x); }"],
    ]);
  const abReport = analyze(mkProj('1.08', '1'), mkProj('1.10', '2'), {
    ...meta,
    task: 'Kiểm tra tách phạm vi chọn A và bỏ chọn B.',
  });
  const abTask = abReport.metadata.task;
  // Approvals generated when only a.ts is selected still include b.ts and callerOfB.ts from collectContext;
  // planReview must block both because b.ts is a deselected changed file in report.files.
  const staleAllApprovals = makeApprovals(abReport, abTask, { changedPaths: ['a.ts'] });
  assert.ok(staleAllApprovals.some((a) => a.path === 'b.ts'));
  assert.ok(staleAllApprovals.some((a) => a.path === 'callerOfB.ts'));
  assert.ok(staleAllApprovals.some((a) => a.path === 'callerOfA.ts'));

  const onlyAPlan = planReview(abReport, abTask, {
    changedPaths: ['a.ts'],
    approvedContexts: staleAllApprovals,
  });
  assert.equal(onlyAPlan.planStatus, 'ready');
  assertSummaryInvariants(onlyAPlan);
  assert.deepEqual(onlyAPlan.selection.changedPaths, ['a.ts']);
  assert.deepEqual(onlyAPlan.selection.deselectedChangedPaths, ['b.ts']);

  const serializedOnlyA = JSON.stringify(onlyAPlan.packets);
  assert.equal(serializedOnlyA.includes('b.ts'), false);
  assert.equal(serializedOnlyA.includes('fnB'), false);
  assert.equal(serializedOnlyA.includes('callerOfB'), false);
  assert.equal(serializedOnlyA.includes('runB'), false);
  assert.equal(serializedOnlyA.includes('a.ts'), true);
  assert.equal(serializedOnlyA.includes('runA'), true);

  const bFileManifest = onlyAPlan.manifest.files.find((f) => f.path === 'b.ts');
  assert.equal(bFileManifest.planStatus, 'omitted');
  assert.equal(bFileManifest.reason, 'outside_selection');
  for (const leakedNodePath of ['b.ts', 'callerOfB.ts']) {
    const items = onlyAPlan.manifest.items.filter((i) => i.path === leakedNodePath);
    assert.ok(items.length > 0);
    for (const item of items) {
      assert.equal(item.planStatus, 'omitted');
      assert.equal(item.reason, 'outside_selection');
    }
  }

  // Deselecting all even with stale approvals blocks with empty_selection.
  const noneSelected = planReview(abReport, abTask, {
    changedPaths: [],
    approvedContexts: staleAllApprovals,
  });
  assert.equal(noneSelected.planStatus, 'blocked');
  assert.equal(noneSelected.blockReason, 'empty_selection');
  assert.deepEqual(noneSelected.packets, []);

  // 4. leakAndExclusion: excludedPaths wins over changedPaths & approvedContexts; HEAD rules ignored; 0/7 canaries.
  const leak = leakAndExclusion();
  const tvLeak = computeTaskVersion(leak.task);
  const sneakyReport = {
    ...leak.report,
    privateNotes: leak.privateNotes,
    mockCredentials: leak.mockCredentials,
    pairingToken: leak.pairingToken,
  };
  const sneakyApprovals = sneakApprovalsFromReport(sneakyReport, tvLeak);
  const leakPlan = planReview(sneakyReport, leak.task, {
    changedPaths: ['pricing.ts', 'secrets/internal.ts', '.difffox-rules.json'],
    excludedPaths: [...leak.excludedPaths, 'private/caller.ts'],
    approvedContexts: sneakyApprovals,
    trustedRulesSource: 'HEAD',
    privateNotes: leak.privateNotes,
  });
  assert.equal(leakPlan.planStatus, 'ready');
  assert.equal(leakPlan.selection.trustedRulesSource, null);
  assert.deepEqual(leakPlan.selection.changedPaths, ['pricing.ts']);
  assert.deepEqual(leakPlan.selection.excludedChangedPaths, ['.difffox-rules.json', 'secrets/internal.ts']);
  const leakPacketStr = JSON.stringify(leakPlan.packets);
  for (const canary of Object.values(CANARIES)) {
    assert.equal(leakPacketStr.includes(canary), false, `Packet leaked ${canary}`);
  }
  const secretFileManifest = leakPlan.manifest.files.find((f) => f.path === 'secrets/internal.ts');
  assert.equal(secretFileManifest.planStatus, 'omitted');
  assert.equal(secretFileManifest.reason, 'excluded_path');
});

function sneakApprovalsFromReport(report, taskVersion) {
  const out = [];
  for (const node of report.nodes) {
    for (const side of ['old', 'current']) {
      if (!node[side]) continue;
      const ext = extractSpanSource(node, side);
      if (!ext.ok) continue;
      out.push({
        id: `${node.id}#${side}:L${ext.span.startLine}-L${ext.span.endLine}`,
        nodeId: node.id,
        path: node.path,
        side,
        span: ext.span,
        sourceVersion: side === 'old' ? report.metadata.baseSha : report.metadata.headSha,
        contentHash: ext.contentHash,
        taskVersion,
      });
    }
  }
  return out;
}

test('B04 · wideCallers100 and variant99Plus1 account for all 100 entries and surface renewPlan99', () => {
  const wide = wideCallers100();
  const wideUnapproved = planReview(wide, wide.metadata.task, { changedPaths: ['pricing.ts'] });
  assert.equal(wideUnapproved.planStatus, 'ready');
  assert.deepEqual(wideUnapproved.summary.entries.product, {
    discovered: 100,
    planned: 0,
    omitted: 100,
    blocked: 0,
  });
  assert.equal(wideUnapproved.summary.snippets.discovered, 200);
  assertSummaryInvariants(wideUnapproved);

  const wideAllApprovals = makeApprovals(wide, wide.metadata.task, { changedPaths: ['pricing.ts'] });
  const widePlanned = planReview(
    wide,
    wide.metadata.task,
    { changedPaths: ['pricing.ts'], approvedContexts: wideAllApprovals },
    { maxRequests: 20 },
  );
  assert.equal(widePlanned.planStatus, 'ready');
  assert.deepEqual(widePlanned.summary.entries.product, {
    discovered: 100,
    planned: 100,
    omitted: 0,
    blocked: 0,
  });
  assertSummaryInvariants(widePlanned);

  const v99 = variant99Plus1();
  const v99Approvals = makeApprovals(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === v99.outlierId && c.side === 'current',
  );
  const v99Plan = planReview(v99.report, v99.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: v99Approvals,
  });
  assert.equal(v99Plan.planStatus, 'ready');
  assert.deepEqual(v99Plan.summary.entries.product, {
    discovered: 100,
    planned: 1,
    omitted: 99,
    blocked: 0,
  });
  const outlierEntry = v99Plan.manifest.entries.find((e) => e.entryId === v99.outlierId);
  assert.equal(outlierEntry.planStatus, 'planned');
  assert.equal(JSON.stringify(v99Plan.packets).includes('renewPlan99'), true);
  assertSummaryInvariants(v99Plan);
});

test('B05 · per-item approved.taskVersion, full-text heading hash, same-line accessors, multi-span, two-side merge and missing_source', () => {
  const rp = roundingPair();
  const taskA = '# Project A\n- [REQ-01] Giữ làm tròn hai chữ số khi gia hạn gói.';
  const taskB = '# Project A\n- [REQ-01] Kiểm tra thuế VAT.';
  const taskHeadingOnlyChanged = '# Project B\n- [REQ-01] Giữ làm tròn hai chữ số khi gia hạn gói.';
  const vA = computeTaskVersion(taskA);
  const vB = computeTaskVersion(taskB);
  const vHeading = computeTaskVersion(taskHeadingOnlyChanged);

  assert.notEqual(vA, vB);
  assert.notEqual(vA, vHeading);
  assert.equal(computeTaskVersion('# Project A\r\n- [REQ-01] Giữ làm tròn hai chữ số khi gia hạn gói.'), vA);

  const curApprovalsA = makeApprovals(
    rp.direct,
    taskA,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );

  // (a) 7-field approval (missing approved.taskVersion) + updated selection.taskVersion = vB -> fail-closed.
  const sevenField = curApprovalsA.map(({ taskVersion: _drop, ...rest }) => rest);
  const plan7 = planReview(rp.direct, taskB, {
    changedPaths: ['pricing.ts'],
    taskVersion: vB,
    approvedContexts: sevenField,
  });
  assert.equal(plan7.packets[0].context.length, 0);
  const item7 = plan7.manifest.items.find((i) => i.id === 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(item7.planStatus, 'omitted');
  assert.equal(item7.reason, 'not_approved');
  assert.equal(item7.approvalDetail, 'approval_task_version_missing');

  // (b) 8-field approval for vA + switch to taskB + update only selection.taskVersion = vB -> fail-closed until re-approved.
  const planStale8 = planReview(rp.direct, taskB, {
    changedPaths: ['pricing.ts'],
    taskVersion: vB,
    approvedContexts: curApprovalsA,
  });
  assert.equal(planStale8.packets[0].context.length, 0);
  const itemStale8 = planStale8.manifest.items.find((i) => i.id === 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(itemStale8.planStatus, 'omitted');
  assert.equal(itemStale8.reason, 'not_approved');
  assert.equal(itemStale8.approvalDetail, 'approval_task_version_mismatch');

  // Re-approving with vB admits the snippet.
  const reapprovedB = curApprovalsA.map((a) => ({ ...a, taskVersion: vB }));
  const planReapprovedB = planReview(rp.direct, taskB, {
    changedPaths: ['pricing.ts'],
    taskVersion: vB,
    approvedContexts: reapprovedB,
  });
  assert.equal(planReapprovedB.packets[0].context.length, 1);

  // (c) Changing ONLY Markdown heading (# Project A -> # Project B) invalidates vA approvals.
  const planHeadingChanged = planReview(rp.direct, taskHeadingOnlyChanged, {
    changedPaths: ['pricing.ts'],
    approvedContexts: curApprovalsA,
  });
  assert.equal(planHeadingChanged.packets[0].context.length, 0);
  const itemHeading = planHeadingChanged.manifest.items.find(
    (i) => i.id === 'billing.ts::renewPlan#current:L2-L5',
  );
  assert.equal(itemHeading.planStatus, 'omitted');
  assert.equal(itemHeading.reason, 'not_approved');

  // Mismatched selection.taskVersion also rejects even if approved.taskVersion matches currentTaskVersion.
  const planBadSelTv = planReview(rp.direct, taskA, {
    changedPaths: ['pricing.ts'],
    taskVersion: vB,
    approvedContexts: curApprovalsA,
  });
  assert.equal(planBadSelTv.packets[0].context.length, 0);
  assert.equal(
    planBadSelTv.manifest.items.find((i) => i.id === 'billing.ts::renewPlan#current:L2-L5').approvalDetail,
    'selection_task_version_mismatch',
  );

  // (d) Same-line getter/setter isolation, content edit invalidation, side flip, multi-span, two-side merge & rewired no-merge.
  const sla = sameLineAccessors();
  const getterCurApproval = makeApprovals(
    sla.report,
    sla.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === sla.getterId && c.side === 'current',
  );
  const slaPlan = planReview(sla.report, sla.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: getterCurApproval,
  });
  assert.equal(slaPlan.packets[0].context.length, 1);
  assert.equal(JSON.stringify(slaPlan.packets).includes('get price('), true);
  assert.equal(JSON.stringify(slaPlan.packets).includes('set price('), false);
  assert.deepEqual(slaPlan.summary.entries.product, {
    discovered: 2,
    planned: 1,
    omitted: 1,
    blocked: 0,
  });
  assert.deepEqual(slaPlan.summary.snippets, {
    unit: 'node_side_span_snippet_id',
    discovered: 4,
    planned: 1,
    omitted: 3,
    blocked: 0,
    omittedByReason: { not_approved: 3 },
    blockedByReason: {},
  });

  // Same-line edit invalidates getter approval.
  const editedPlan = planReview(sla.editedCurrentGetter, sla.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: getterCurApproval,
  });
  assert.equal(editedPlan.packets[0].context.length, 0);

  // Side flip (approve old using current's id or side mismatch) fails closed.
  const flippedApproval = [{ ...getterCurApproval[0], side: 'old' }];
  const flippedPlan = planReview(sla.report, sla.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: flippedApproval,
  });
  assert.equal(flippedPlan.packets[0].context.length, 0);

  // Multi-span node: approve L3-L4, omit L5-L7, and detect span_out_of_bounds.
  const ms = sla.multiSpanNode;
  const msNode = ms.report.nodes.find((n) => n.id === ms.nodeId);
  const span1 = extractSpanSource(msNode, 'current', ms.approvedSpan);
  const span2 = extractSpanSource(msNode, 'current', ms.omittedSpan);
  assert.ok(span1.ok && span2.ok);
  const msPlan = planReview(ms.report, sla.task, {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: ms.nodeId, side: 'current', span: ms.approvedSpan },
      { nodeId: ms.nodeId, side: 'current', span: ms.omittedSpan },
      { nodeId: ms.nodeId, side: 'current', span: { startLine: 1, endLine: 999 } },
    ],
    approvedContexts: [
      {
        id: `${ms.nodeId}#current:L3-L4`,
        nodeId: ms.nodeId,
        path: msNode.path,
        side: 'current',
        span: span1.span,
        sourceVersion: meta.headSha,
        contentHash: span1.contentHash,
        taskVersion: computeTaskVersion(sla.task),
      },
    ],
  });
  assert.equal(msPlan.packets[0].context.length, 1);
  assert.equal(msPlan.packets[0].context[0].id, `${ms.nodeId}#current:L3-L4`);
  assert.equal(
    msPlan.manifest.items.some((i) => i.id === `${ms.nodeId}#current:L5-L7` && i.reason === 'not_approved'),
    true,
  );
  assert.equal(
    msPlan.manifest.items.some(
      (i) => i.reason === 'missing_source' && i.missingDetail === 'span_out_of_bounds',
    ),
    true,
  );

  // Two-side merge when both sides unchanged & approved, vs forbidden merge when rewired === true.
  const bothGetterApprovals = makeApprovals(
    sla.report,
    sla.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.nodeId === sla.getterId,
  );
  const mergedPlan = planReview(sla.report, sla.task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: bothGetterApprovals,
  });
  assert.equal(mergedPlan.packets[0].context.length, 1);
  assert.equal(mergedPlan.packets[0].context[0].side, 'both');
  assert.equal(mergedPlan.packets[0].context[0].sourceRefs.length, 2);
  assert.equal(mergedPlan.summary.entries.product.planned, 1);
  assert.equal(mergedPlan.summary.snippets.planned, 2);

  const rew = rewiredTarget();
  const rewApprovals = makeApprovals(
    rew.report,
    rew.task,
    { changedPaths: ['barrel.ts'] },
    (c) => c.nodeId === rew.callerId,
  );
  assert.equal(rewApprovals.length, 2);
  const rewPlan = planReview(rew.report, rew.task, {
    changedPaths: ['barrel.ts'],
    approvedContexts: rewApprovals,
  });
  assert.equal(rewPlan.packets[0].context.length, 2);
  assert.equal(
    rewPlan.packets[0].context.every((c) => c.side === 'old' || c.side === 'current'),
    true,
  );

  // Missing sources: deleted_in_side (unchanged caller missing old side) and not_in_report_nodes.
  const missingOldReport = structuredClone(rp.direct);
  const renewNode = missingOldReport.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  renewNode.old = null;
  const addedPlan = planReview(missingOldReport, rp.task, { changedPaths: ['pricing.ts'] });
  assert.equal(
    addedPlan.manifest.items.some(
      (i) => i.reason === 'missing_source' && i.missingDetail === 'deleted_in_side',
    ),
    true,
  );
  const mct = missingCallerType();
  const mctPlan = planReview(mct.reportWithOmittedType, mct.task, { changedPaths: ['pricing.ts'] });
  assert.equal(
    mctPlan.manifest.items.some(
      (i) =>
        i.nodeId === mct.targetTypeId &&
        i.reason === 'missing_source' &&
        i.missingDetail === 'not_in_report_nodes',
    ),
    true,
  );
});

test('B06 & B07 · deterministic order-invariant packing, splitting, crossPacketDependencies, UTF-16 vs UTF-8, and tokenEstimate', () => {
  const mkMulti = () => {
    const pricingOld = Array.from({ length: 24 }, (_, i) => `export const p${i} = ${i};`).join('\n');
    const pricingCurrent = Array.from({ length: 24 }, (_, i) => `export const p${i} = ${i + 1};`).join('\n');
    const callerA = [
      "import { p0 } from './pricing';",
      'export function alphaCaller() {',
      '  const a = p0 + 1;',
      '  const b = a + 2;',
      '  return b;',
      '}',
    ].join('\n');
    const callerB = [
      "import { p1 } from './pricing';",
      'export function betaCaller() {',
      '  const x = p1 + 10;',
      '  return x;',
      '}',
    ].join('\n');
    const task = '- [REQ-01] Kiểm tra chia gói ổn định [alphaCaller]\n- [REQ-02] Kiểm tra [betaCaller]';
    const report = analyze(
      new Map([
        ['pricing.ts', pricingOld],
        ['alpha.ts', callerA],
        ['beta.ts', callerB],
      ]),
      new Map([
        ['pricing.ts', pricingCurrent],
        ['alpha.ts', callerA],
        ['beta.ts', callerB],
      ]),
      { ...meta, task },
    );
    return { task, report };
  };

  const { task, report } = mkMulti();
  const approvals = makeApprovals(report, task, { changedPaths: ['pricing.ts'] });
  const limits = { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 20 };

  const planA = planReview(
    report,
    task,
    {
      changedPaths: ['pricing.ts'],
      excludedPaths: ['z.ts', 'a.ts'],
      approvedContexts: approvals,
    },
    limits,
  );
  const planB = planReview(
    report,
    task,
    {
      changedPaths: ['pricing.ts'],
      excludedPaths: ['a.ts', 'z.ts'],
      approvedContexts: [...approvals].reverse(),
    },
    limits,
  );

  assert.equal(planA.planStatus, 'ready');
  assert.ok(planA.packets.length > 1);
  assert.equal(planA.planId, planB.planId);
  assert.deepEqual(planA.packets, planB.packets);
  assert.deepEqual(planA.budget, planB.budget);
  assert.deepEqual(planA.summary, planB.summary);
  assert.ok(planA.manifest.truncated.splitFiles.length >= 1);
  assert.ok(planA.manifest.crossPacketDependencies.length >= 1);

  // Also test splitting a multi-line context snippet across packets while preserving span and sourceRefs.
  const longCaller = [
    "import { p0 } from './pricing';",
    'export function multiLineCaller() {',
    ...Array.from({ length: 12 }, (_, i) => `  const line${i} = p0 + ${i};`),
    '  return line0;',
    '}',
  ].join('\n');
  const snippetSplitReport = analyze(
    new Map([
      ['pricing.ts', 'export const p0 = 1;'],
      ['longCaller.ts', longCaller],
    ]),
    new Map([
      ['pricing.ts', 'export const p0 = 2;'],
      ['longCaller.ts', longCaller],
    ]),
    { ...meta, task },
  );
  const splitSnippetApprovals = makeApprovals(
    snippetSplitReport,
    task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const splitSnippetPlan = planReview(
    snippetSplitReport,
    task,
    { changedPaths: ['pricing.ts'], approvedContexts: splitSnippetApprovals },
    { maxPacketChars: 800, maxPayloadBytes: 800, maxRequests: 20 },
  );
  assert.equal(splitSnippetPlan.planStatus, 'ready');
  assert.ok(splitSnippetPlan.packets.length >= 2);
  assert.ok(splitSnippetPlan.manifest.truncated.splitSnippets.length === 1);
  const snippetChunks = splitSnippetPlan.packets.flatMap((p) => p.context);
  assert.ok(snippetChunks.length >= 2);
  assert.deepEqual(
    snippetChunks.map((c) => c.split),
    snippetChunks.map((_, idx) => ({
      chunkIndex: idx + 1,
      chunkTotal: snippetChunks.length,
      parentSnippetId: 'longCaller.ts::multiLineCaller#current:L2-L16',
    })),
  );

  for (const pkt of planA.packets) {
    const json = JSON.stringify(pkt);
    assert.ok(json.length <= limits.maxPacketChars);
    assert.ok(Buffer.byteLength(json, 'utf8') <= limits.maxPayloadBytes);
  }

  // B07: tokenEstimate & unknown cost vs pricing override.
  assert.equal(planA.limits.tokenEstimate.method, 'heuristic_chars_div_4');
  assert.equal(planA.limits.tokenEstimate.isEstimate, true);
  assert.equal(planA.limits.tokenEstimate.costUSD, null);
  assert.equal(planA.limits.tokenEstimate.costStatus, 'unknown');
  assert.ok(planA.budget.totalBytes >= planA.budget.totalChars);

  const pricedPlan = planReview(
    report,
    task,
    { changedPaths: ['pricing.ts'], approvedContexts: approvals },
    { ...limits, pricing: { inputPerMillionUSD: 2.5 } },
  );
  assert.equal(pricedPlan.limits.tokenEstimate.costStatus, 'estimated');
  assert.equal(typeof pricedPlan.limits.tokenEstimate.costUSD, 'number');

  // B07 Unicode multi-byte: UTF-16 chars fit, UTF-8 bytes exceed -> packet splits by byte limit!
  const unicodeLine = '// Kiểm tra làm tròn 🦊💰 価格計算';
  const linePairCostUtf16 = JSON.stringify([1, unicodeLine]).length;
  const linePairCostUtf8 = Buffer.byteLength(JSON.stringify([1, unicodeLine]), 'utf8');
  assert.ok(linePairCostUtf8 > linePairCostUtf16);

  const uniBody = Array.from({ length: 6 }, () => unicodeLine).join('\n');
  const uniReport = {
    schema: 1,
    metadata: { ...meta, task },
    files: [{ path: 'unicode.ts', old: '', current: uniBody }],
    nodes: [],
    edges: [],
    impacts: [],
  };
  const emptyShellJson = JSON.stringify({
    part: 99999,
    total: 99999,
    requirements: ['Kiểm tra Unicode'],
    files: [],
    context: [],
  });
  const baseChars = emptyShellJson.length;
  const uniTotalChars = JSON.stringify({
    part: 99999,
    total: 99999,
    requirements: ['Kiểm tra Unicode'],
    files: [
      {
        path: 'unicode.ts',
        old: [],
        current: uniBody.split('\n').map((t, i) => [i + 1, t]),
      },
    ],
    context: [],
  }).length;
  const uniTotalBytes = Buffer.byteLength(
    JSON.stringify({
      part: 99999,
      total: 99999,
      requirements: ['Kiểm tra Unicode'],
      files: [
        {
          path: 'unicode.ts',
          old: [],
          current: uniBody.split('\n').map((t, i) => [i + 1, t]),
        },
      ],
      context: [],
    }),
    'utf8',
  );
  assert.ok(uniTotalBytes > uniTotalChars);
  // Choose limits between uniTotalChars and uniTotalBytes so UTF-16 passes single packet, UTF-8 forces split.
  const byteBound = Math.floor((uniTotalChars + uniTotalBytes) / 2);
  assert.ok(byteBound > baseChars + 80);
  const uniPlan = planReview(
    uniReport,
    '- Kiểm tra Unicode',
    { changedPaths: ['unicode.ts'] },
    { maxPacketChars: uniTotalChars + 100, maxPayloadBytes: byteBound, maxRequests: 10 },
  );
  assert.equal(uniPlan.planStatus, 'ready');
  assert.ok(uniPlan.packets.length >= 2);
  for (const b of uniPlan.budget.packets) {
    assert.ok(b.bytes <= byteBound);
  }

  // Single unsplittable line exceeding budget -> blocked before network (packet_budget_exceeded).
  const hugeReport = {
    schema: 1,
    metadata: { ...meta, task: '- Long line check' },
    files: [{ path: 'huge.ts', old: '', current: `export const x = "${'a'.repeat(500)}";` }],
    nodes: [],
    edges: [],
    impacts: [],
  };
  const hugeBlocked = planReview(
    hugeReport,
    '- Long line check',
    { changedPaths: ['huge.ts'] },
    { maxPacketChars: 300, maxPayloadBytes: 300, maxRequests: 5 },
  );
  assert.equal(hugeBlocked.planStatus, 'blocked');
  assert.equal(hugeBlocked.blockedBeforeNetwork, true);
  assert.equal(hugeBlocked.blockReason, 'packet_budget_exceeded');
  assert.deepEqual(hugeBlocked.packets, []);
});

test('B08 · B08.a blocks primary > maxRequests and B08.b trims auxiliary context while keeping Phase 1 omissions immutable', () => {
  const mkFiles = (mult) => {
    const files = new Map([
      ['a.ts', `export function calcA(x: number) { return x * ${mult}; }`],
      [
        'b.ts',
        `import { calcA } from './a';\nexport function calcB(x: number) { return calcA(x) + ${mult}; }`,
      ],
      [
        'secrets/sec.ts',
        `import { calcA } from '../a';\nexport function secFn(x: number) { return calcA(x); }`,
      ],
      [
        'callerB.ts',
        "import { calcB } from './b';\nexport function runFromB(x: number) { return calcB(x); }",
      ],
    ]);
    for (let i = 1; i <= 8; i++) {
      const pad = 'x'.repeat(180);
      files.set(
        `c${i}.ts`,
        `import { calcA } from './a';\nexport function call${i}(x: number) { const s = "${pad}"; return s ? calcA(x) : 0; }`,
      );
    }
    return files;
  };
  const taskA = '# Task A\n- Kiểm tra ngân sách B08';
  const taskPrev = '# Task Prev\n- Kiểm tra ngân sách B08';
  const report = analyze(mkFiles('1.08'), mkFiles('1.10'), { ...meta, task: taskA });

  // Approvals: c1..c6 valid current (6 items -> 6 packets under tight limit);
  // c7 has 7-field approval (missing taskVersion); c8 has old taskPrev approval;
  // b.ts & callerB.ts have valid approvals but b.ts is deselected.
  const validC1ToC6 = makeApprovals(
    report,
    taskA,
    { changedPaths: ['a.ts'] },
    (c) => /^c[1-6]\.ts$/.test(c.path) && c.side === 'current',
  );
  const missingTvC7 = makeApprovals(
    report,
    taskA,
    { changedPaths: ['a.ts'] },
    (c) => c.path === 'c7.ts' && c.side === 'current',
  ).map(({ taskVersion: _drop, ...rest }) => rest);
  const staleTvC8 = makeApprovals(
    report,
    taskPrev,
    { changedPaths: ['a.ts'] },
    (c) => c.path === 'c8.ts' && c.side === 'current',
  );
  const staleOutsideB = makeApprovals(
    report,
    taskA,
    { changedPaths: ['a.ts', 'b.ts'] },
    (c) => (c.path === 'b.ts' || c.path === 'callerB.ts') && c.side === 'current',
  );
  const approvals = [...validC1ToC6, ...missingTvC7, ...staleTvC8, ...staleOutsideB];

  // Tight packet budget so a.ts + c1 share packet 1 and c2..c6 each take a packet (exact 6 > 5).
  const tightLimits5 = { maxPacketChars: 1200, maxPayloadBytes: 1200, maxRequests: 5 };
  const probe = planReview(
    report,
    taskA,
    {
      changedPaths: ['a.ts'],
      excludedPaths: ['secrets/sec.ts'],
      approvedContexts: approvals,
    },
    { ...tightLimits5, maxRequests: 20 },
  );
  assert.equal(probe.planStatus, 'ready');
  assert.equal(probe.limits.primaryRequests, 1);
  const reqCount = probe.summary.requests.required;
  assert.equal(reqCount, 6);

  // B08.b: primary fits (1 <= 5), auxiliary causes 6 > 5 -> keep 100% primary + longest prefix (c1..c5), trim c6.
  const trimmedPlan = planReview(
    report,
    taskA,
    {
      changedPaths: ['a.ts'],
      excludedPaths: ['secrets/sec.ts'],
      approvedContexts: approvals,
    },
    tightLimits5,
  );

  assert.equal(trimmedPlan.planStatus, 'ready');
  assert.equal(trimmedPlan.blockedBeforeNetwork, false);
  assert.equal(trimmedPlan.blockReason, null);
  assert.equal(trimmedPlan.limits.primaryRequests, 1);
  assert.equal(trimmedPlan.limits.requiredRequests, 6);
  assert.equal(trimmedPlan.limits.plannedRequests, 5);
  assert.equal(trimmedPlan.packets.length, 5);
  assert.equal(trimmedPlan.summary.requests.required, 6);
  assert.equal(trimmedPlan.summary.requests.planned, 5);
  assert.equal(trimmedPlan.summary.requests.byDeliveryStatus.not_sent, 5);
  assertSummaryInvariants(trimmedPlan);

  // Verify every primary changed file line appears exactly once per side in final packets.
  const primaryInPkts = trimmedPlan.packets.flatMap((p) => p.files.filter((f) => f.path === 'a.ts'));
  const oldLines = primaryInPkts.flatMap((f) => f.old);
  const curLines = primaryInPkts.flatMap((f) => f.current);
  assert.deepEqual(oldLines, [[1, 'export function calcA(x: number) { return x * 1.08; }']]);
  assert.deepEqual(curLines, [[1, 'export function calcA(x: number) { return x * 1.10; }']]);

  // Verify longest priority prefix c1..c5 is kept and only c6 is blocked (budget_exceeded).
  const keptCtxPaths = trimmedPlan.packets.flatMap((p) => p.context.map((c) => c.path));
  assert.deepEqual(keptCtxPaths, ['c1.ts', 'c2.ts', 'c3.ts', 'c4.ts', 'c5.ts']);
  assert.equal(trimmedPlan.summary.snippets.planned, 5);
  assert.equal(trimmedPlan.summary.snippets.blocked, 1);
  assert.deepEqual(trimmedPlan.summary.snippets.blockedByReason, { budget_exceeded: 1 });
  const c6Cur = trimmedPlan.manifest.items.find((i) => i.path === 'c6.ts' && i.side === 'current');
  assert.equal(c6Cur.planStatus, 'blocked');
  assert.equal(c6Cur.reason, 'budget_exceeded');
  assert.deepEqual(c6Cur.packetParts, []);

  // Re-measured budget/tokenEstimate match finalPackets exactly.
  const expectedChars = trimmedPlan.packets.reduce((s, p) => s + JSON.stringify(p).length, 0);
  const expectedBytes = trimmedPlan.packets.reduce((s, p) => s + Buffer.byteLength(JSON.stringify(p), 'utf8'), 0);
  assert.equal(trimmedPlan.budget.totalChars, expectedChars);
  assert.equal(trimmedPlan.budget.totalBytes, expectedBytes);
  assert.equal(trimmedPlan.budget.packets.length, 5);
  assert.ok(trimmedPlan.budget.totalChars < probe.budget.totalChars);
  assert.ok(trimmedPlan.limits.tokenEstimate.estimatedInputTokens < probe.limits.tokenEstimate.estimatedInputTokens);
  assert.equal(
    trimmedPlan.manifest.crossPacketDependencies.some(
      (d) => d.fromNodeId && d.fromNodeId.startsWith('c6.ts::'),
    ),
    false,
  );

  // Phase 1 omissions retain their exact original reasons.
  const assertPhase1Omissions = (plan) => {
    const c7Cur = plan.manifest.items.find((i) => i.path === 'c7.ts' && i.side === 'current');
    const c8Cur = plan.manifest.items.find((i) => i.path === 'c8.ts' && i.side === 'current');
    const bCur = plan.manifest.items.find((i) => i.path === 'b.ts' && i.side === 'current');
    const callerBCur = plan.manifest.items.find((i) => i.path === 'callerB.ts' && i.side === 'current');
    const secExcl = plan.manifest.items.find((i) => i.path === 'secrets/sec.ts');
    assert.equal(c7Cur.planStatus, 'omitted');
    assert.equal(c7Cur.reason, 'not_approved');
    assert.equal(c7Cur.approvalDetail, 'approval_task_version_missing');
    assert.equal(c8Cur.planStatus, 'omitted');
    assert.equal(c8Cur.reason, 'not_approved');
    assert.equal(c8Cur.approvalDetail, 'approval_task_version_mismatch');
    assert.equal(bCur.planStatus, 'omitted');
    assert.equal(bCur.reason, 'outside_selection');
    assert.equal(callerBCur.planStatus, 'omitted');
    assert.equal(callerBCur.reason, 'outside_selection');
    assert.equal(secExcl.planStatus, 'omitted');
    assert.equal(secExcl.reason, 'excluded_path');
  };
  assertPhase1Omissions(trimmedPlan);

  // B08.a: 6 primary files > 5 maxRequests -> blocks whole plan before network, preserves Phase 1 omissions.
  const b08aBase = mkFiles('1.08');
  const b08aHead = mkFiles('1.10');
  const primary6Paths = ['c1.ts', 'c2.ts', 'c3.ts', 'c4.ts', 'c5.ts', 'c6.ts'];
  for (const p of primary6Paths) {
    b08aHead.set(p, b08aBase.get(p).replace('calcA(x) : 0', 'calcA(x) + 1 : 0'));
  }
  b08aHead.set('secrets/sec.ts', b08aBase.get('secrets/sec.ts').replace('calcA(x);', 'calcA(x) + 1;'));
  const b08aReport = analyze(b08aBase, b08aHead, { ...meta, task: taskA });
  const b08aBlocked = planReview(
    b08aReport,
    taskA,
    {
      changedPaths: primary6Paths,
      excludedPaths: ['secrets/sec.ts'],
      approvedContexts: approvals,
    },
    tightLimits5,
  );
  assert.equal(b08aBlocked.planStatus, 'blocked');
  assert.equal(b08aBlocked.blockedBeforeNetwork, true);
  assert.equal(b08aBlocked.blockReason, 'max_requests_exceeded');
  assert.deepEqual(b08aBlocked.packets, []);
  assert.equal(b08aBlocked.limits.primaryRequests, 6);
  assert.equal(b08aBlocked.limits.requiredRequests, 6);
  assert.equal(b08aBlocked.limits.plannedRequests, 0);
  assert.equal(b08aBlocked.summary.requests.required, 6);
  assert.equal(b08aBlocked.summary.requests.planned, 0);
  assert.equal(
    b08aBlocked.manifest.files.filter((f) => f.planStatus === 'blocked' && f.reason === 'budget_exceeded').length,
    6,
  );
  assert.equal(
    b08aBlocked.manifest.files.find((f) => f.path === 'secrets/sec.ts').planStatus,
    'omitted',
  );
  assert.equal(
    b08aBlocked.manifest.files.find((f) => f.path === 'secrets/sec.ts').reason,
    'excluded_path',
  );
  assertSummaryInvariants(b08aBlocked);

  // Increasing maxRequests to reqCount unlocks ONLY blocked items; Phase 1 omitted items stay omitted.
  const unblockedPlan = planReview(
    report,
    taskA,
    {
      changedPaths: ['a.ts'],
      excludedPaths: ['secrets/sec.ts'],
      approvedContexts: approvals,
    },
    { ...tightLimits5, maxRequests: reqCount },
  );
  assert.equal(unblockedPlan.planStatus, 'ready');
  assert.equal(unblockedPlan.blockedBeforeNetwork, false);
  assert.equal(unblockedPlan.packets.length, reqCount);
  assert.equal(unblockedPlan.summary.snippets.planned, 6);
  assert.equal(unblockedPlan.summary.snippets.blocked, 0);
  assert.equal(unblockedPlan.summary.snippets.omitted, trimmedPlan.summary.snippets.omitted);
  assert.deepEqual(
    unblockedPlan.summary.snippets.omittedByReason,
    trimmedPlan.summary.snippets.omittedByReason,
  );
  assertPhase1Omissions(unblockedPlan);
  assertSummaryInvariants(unblockedPlan);
});

test('B08.b · exact threshold, zero-context-fit, mixed entry planned+blocked, B07 hard block, and planId invalidation', () => {
  // 1. Exact threshold (5 === 5) keeps all 5 packets with 0 trimmed items vs over threshold (6 > 5 -> trims 1).
  const threshBase = new Map([['pricing.ts', 'export function calc(x: number) { return x * 1.08; }\n']]);
  const threshHead = new Map([['pricing.ts', 'export function calc(x: number) { return x * 1.10; }\n']]);
  for (let i = 1; i <= 5; i++) {
    threshBase.set(
      `c${i}.ts`,
      `import { calc } from './pricing';\nexport function call${i}(x: number) { const p = "${'t'.repeat(200)}"; return p ? calc(x) : ${i}; }\n`,
    );
    threshHead.set(`c${i}.ts`, threshBase.get(`c${i}.ts`));
  }
  const threshTask = 'Kiểm tra đúng ngưỡng 5/5 và vượt ngưỡng 6/5.';
  const threshReport = analyze(threshBase, threshHead, { ...meta, task: threshTask });
  const threshApprovals = makeApprovals(
    threshReport,
    threshTask,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const threshLimits = { maxPacketChars: 1200, maxPayloadBytes: 1200, maxRequests: 5 };
  const exact5 = planReview(
    threshReport,
    threshTask,
    { changedPaths: ['pricing.ts'], approvedContexts: threshApprovals },
    threshLimits,
  );
  assert.equal(exact5.planStatus, 'ready');
  assert.equal(exact5.limits.requiredRequests, 5);
  assert.equal(exact5.limits.plannedRequests, 5);
  assert.equal(exact5.summary.snippets.planned, 5);
  assert.equal(exact5.summary.snippets.blocked, 0);
  assertSummaryInvariants(exact5);

  const rp = roundingPair();
  const multiSpanBase = new Map([
    ['pricing.ts', 'export function calc(x: number) { return x * 1.08; }\n'],
    [
      'billing.ts',
      [
        "import { calc } from './pricing';",
        'export function renewPlan(x: number) {',
        '  const a = calc(x);',
        '  const b = a + 1;',
        '  const c = b + 2;',
        `  const pad = "${'p'.repeat(300)}";`,
        '  return pad ? c : 0;',
        '}',
      ].join('\n'),
    ],
  ]);
  const multiSpanHead = new Map(multiSpanBase);
  multiSpanHead.set('pricing.ts', 'export function calc(x: number) { return x * 1.10; }\n');
  const task = 'Kiểm tra hai span của cùng entry.';
  const mixedReport = analyze(multiSpanBase, multiSpanHead, { ...meta, task });
  const node = mixedReport.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  const span1 = { startLine: 2, endLine: 4, startCol: null, endCol: null, excerptMode: 'span_lines' };
  const span2 = { startLine: 5, endLine: 8, startCol: null, endCol: null, excerptMode: 'span_lines' };
  const ext1 = extractSpanSource(node, 'current', span1);
  const ext2 = extractSpanSource(node, 'current', span2);
  assert.equal(ext1.ok && ext2.ok, true);
  const tv = computeTaskVersion(task);
  const mixedSel = {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: node.id, side: 'current', span: span1 },
      { nodeId: node.id, side: 'current', span: span2 },
    ],
    approvedContexts: [
      {
        id: `${node.id}#current:L2-L4`,
        nodeId: node.id,
        path: node.path,
        side: 'current',
        span: ext1.span,
        sourceVersion: meta.headSha,
        contentHash: ext1.contentHash,
        taskVersion: tv,
      },
      {
        id: `${node.id}#current:L5-L8`,
        nodeId: node.id,
        path: node.path,
        side: 'current',
        span: ext2.span,
        sourceVersion: meta.headSha,
        contentHash: ext2.contentHash,
        taskVersion: tv,
      },
    ],
  };

  // Same entryId has both a kept span (L2-L4) and a trimmed span (L5-L8).
  const span1Size = JSON.stringify(
    planReview(mixedReport, task, {
      ...mixedSel,
      requestedSpans: [mixedSel.requestedSpans[0]],
      approvedContexts: [mixedSel.approvedContexts[0]],
    }).packets[0],
  ).length;
  const span2Size = JSON.stringify(
    planReview(mixedReport, task, {
      ...mixedSel,
      requestedSpans: [mixedSel.requestedSpans[1]],
      approvedContexts: [mixedSel.approvedContexts[1]],
    }).packets[0],
  ).length;
  const onePktLimit = {
    maxPacketChars: Math.max(span1Size, span2Size) + 40,
    maxPayloadBytes: Math.max(span1Size, span2Size) + 200,
    maxRequests: 1,
  };
  const mixedProbe = planReview(mixedReport, task, mixedSel, { ...onePktLimit, maxRequests: 5 });
  assert.equal(mixedProbe.planStatus, 'ready');
  assert.equal(mixedProbe.limits.primaryRequests, 1);
  assert.equal(mixedProbe.limits.requiredRequests, 2);

  const mixedTrimmed = planReview(mixedReport, task, mixedSel, onePktLimit);
  assert.equal(mixedTrimmed.planStatus, 'ready');
  assert.equal(mixedTrimmed.limits.plannedRequests, 1);
  assert.equal(mixedTrimmed.limits.requiredRequests, 2);
  assertSummaryInvariants(mixedTrimmed);
  const entryRec = mixedTrimmed.manifest.entries.find((e) => e.entryId === node.id);
  assert.equal(entryRec.planStatus, 'planned');
  assert.deepEqual(entryRec.plannedSnippets, [`${node.id}#current:L2-L4`]);
  assert.deepEqual(entryRec.blockedSnippets, [
    { snippetId: `${node.id}#current:L5-L8`, reason: 'budget_exceeded' },
  ]);
  assert.deepEqual(mixedTrimmed.summary.entries.product, {
    discovered: 1,
    planned: 1,
    omitted: 0,
    blocked: 0,
  });
  assert.equal(mixedTrimmed.summary.snippets.planned, 1);
  assert.equal(mixedTrimmed.summary.snippets.blocked, 1);
  assert.deepEqual(mixedTrimmed.summary.snippets.blockedByReason, { budget_exceeded: 1 });

  // 2. Zero auxiliary context fits (bestK === 0): primary fills maxRequests exactly, all approved contexts blocked.
  const zeroBase = new Map([
    [
      'pricing.ts',
      `export function calc(x: number) {\n  // ${'p'.repeat(240)}\n  return x * 1.08;\n}\n`,
    ],
    [
      'billing.ts',
      "import { calc } from './pricing';\nexport function renewPlan(x: number) {\n  return calc(x);\n}\n",
    ],
  ]);
  const zeroHead = new Map(zeroBase);
  zeroHead.set(
    'pricing.ts',
    `export function calc(x: number) {\n  // ${'p'.repeat(240)}\n  return x * 1.10;\n}\n`,
  );
  const zeroReport = analyze(zeroBase, zeroHead, { ...meta, task });
  const primaryOnlySize = JSON.stringify(
    planReview(zeroReport, task, { changedPaths: ['pricing.ts'] }).packets[0],
  ).length;
  const zeroCtxSel = {
    changedPaths: ['pricing.ts'],
    approvedContexts: makeApprovals(
      zeroReport,
      task,
      { changedPaths: ['pricing.ts'] },
      (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
    ),
  };
  const zeroCtxPlan = planReview(zeroReport, task, zeroCtxSel, {
    maxPacketChars: primaryOnlySize + 40,
    maxPayloadBytes: primaryOnlySize + 200,
    maxRequests: 1,
  });
  assert.equal(zeroCtxPlan.planStatus, 'ready');
  assert.equal(zeroCtxPlan.limits.primaryRequests, 1);
  assert.equal(zeroCtxPlan.limits.requiredRequests, 2);
  assert.equal(zeroCtxPlan.packets.length, 1);
  assert.equal(zeroCtxPlan.packets[0].context.length, 0);
  assert.equal(zeroCtxPlan.summary.snippets.planned, 0);
  assert.equal(zeroCtxPlan.summary.snippets.blocked, 1);
  assert.deepEqual(zeroCtxPlan.summary.snippets.blockedByReason, { budget_exceeded: 1 });
  assert.equal(zeroCtxPlan.packets[0].files[0].old.length, zeroReport.files[0].old.trimEnd().split('\n').length);
  assert.equal(zeroCtxPlan.packets[0].files[0].current.length, zeroReport.files[0].current.trimEnd().split('\n').length);
  assertSummaryInvariants(zeroCtxPlan);

  // 3. B07 hard block: unsplittable oversized line in approved context MUST block (never trimmed away).
  const hugeCtxBase = new Map([
    ['pricing.ts', 'export function calc(x: number) { return x * 1.08; }\n'],
    [
      'hugeCaller.ts',
      `import { calc } from './pricing';\nexport function callHuge(x: number) { return "${'z'.repeat(2500)}" ? calc(x) : 0; }\n`,
    ],
  ]);
  const hugeCtxHead = new Map(hugeCtxBase);
  hugeCtxHead.set('pricing.ts', 'export function calc(x: number) { return x * 1.10; }\n');
  const hugeCtxReport = analyze(hugeCtxBase, hugeCtxHead, { ...meta, task });
  const hugeCtxPlan = planReview(
    hugeCtxReport,
    task,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        hugeCtxReport,
        task,
        { changedPaths: ['pricing.ts'] },
        (c) => c.path === 'hugeCaller.ts' && c.side === 'current',
      ),
    },
    { maxPacketChars: 1000, maxPayloadBytes: 1000, maxRequests: 5 },
  );
  assert.equal(hugeCtxPlan.planStatus, 'blocked');
  assert.equal(hugeCtxPlan.blockedBeforeNetwork, true);
  assert.equal(hugeCtxPlan.blockReason, 'packet_budget_exceeded');
  assert.deepEqual(hugeCtxPlan.packets, []);
  assert.equal(hugeCtxPlan.limits.primaryRequests, 1);

  // 4. PlanId invalidation on budget change, B08.b trimming, and revoking planned or blocked snippet.
  const revBlockedPlan = planReview(
    mixedReport,
    task,
    {
      ...mixedSel,
      approvedContexts: [mixedSel.approvedContexts[0]],
    },
    onePktLimit,
  );
  assert.notEqual(mixedTrimmed.planId, mixedProbe.planId);
  assert.notEqual(mixedTrimmed.planId, revBlockedPlan.planId);
  const revPlannedPlan = planReview(
    mixedReport,
    task,
    {
      ...mixedSel,
      approvedContexts: [mixedSel.approvedContexts[1]],
    },
    onePktLimit,
  );
  assert.notEqual(mixedTrimmed.planId, revPlannedPlan.planId);
});

test('B09 · zero network calls (fetch spy) and static isolation from providers/http', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Unexpected network call during DF-503 planReview');
  };

  try {
    const rp = roundingPair();
    const approvals = makeApprovals(rp.direct, rp.task, { changedPaths: ['pricing.ts'] });
    const res = planReview(rp.direct, rp.task, {
      changedPaths: ['pricing.ts'],
      approvedContexts: approvals,
    });
    assert.equal(res.planStatus, 'ready');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  for (const relPath of ['src/plan.mjs', 'src/context.mjs']) {
    const src = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.equal(/providers\.mjs|server\.mjs|node:http|node:https|node:net/.test(src), false);
    assert.equal(/\bfetch\s*\(/.test(src), false);
  }
});

test('Review P1·B03 · preserve valid leading/trailing path whitespace and block ambiguous normalized keys', () => {
  const mkWsFiles = (orderForward) => {
    const entries = [
      [' a.ts', 'export const SPACE_FILE_SECRET = 1;'],
      ['a.ts', 'export const PLAIN_FILE_OK = 2;'],
    ];
    return new Map(orderForward ? entries : entries.reverse());
  };
  const task = '- Kiểm tra phân biệt tên tệp có dấu cách đầu tên.';

  for (const forward of [true, false]) {
    const report = analyze(new Map(), mkWsFiles(forward), { ...meta, task });
    const plainPlan = planReview(report, task, { changedPaths: ['a.ts'] });
    assert.equal(plainPlan.planStatus, 'ready');
    const plainJson = JSON.stringify(plainPlan.packets);
    assert.equal(plainJson.includes('PLAIN_FILE_OK'), true);
    assert.equal(plainJson.includes('SPACE_FILE_SECRET'), false);
    assert.equal(plainJson.includes('" a.ts"'), false);

    const spacePlan = planReview(report, task, { changedPaths: [' a.ts'] });
    assert.equal(spacePlan.planStatus, 'ready');
    const spaceJson = JSON.stringify(spacePlan.packets);
    assert.equal(spaceJson.includes('SPACE_FILE_SECRET'), true);
    assert.equal(spaceJson.includes('PLAIN_FILE_OK'), false);
  }

  for (const filesOrder of [
    [
      { path: './a.ts', old: '', current: 'export const AMBIGUOUS_SECRET_1 = 1;' },
      { path: 'a.ts', old: '', current: 'export const AMBIGUOUS_SECRET_2 = 2;' },
    ],
    [
      { path: 'a.ts', old: '', current: 'export const AMBIGUOUS_SECRET_2 = 2;' },
      { path: './a.ts', old: '', current: 'export const AMBIGUOUS_SECRET_1 = 1;' },
    ],
  ]) {
    const ambiguousReport = {
      schema: 1,
      metadata: { ...meta, task },
      files: filesOrder,
      nodes: [],
      edges: [],
      impacts: [],
    };
    const blocked = planReview(ambiguousReport, task, { changedPaths: ['a.ts'] });
    assert.equal(blocked.planStatus, 'blocked');
    assert.equal(blocked.blockedBeforeNetwork, true);
    assert.equal(blocked.blockReason, 'ambiguous_path');
    assert.deepEqual(blocked.packets, []);
    const serialized = JSON.stringify(blocked.packets);
    assert.equal(serialized.includes('AMBIGUOUS_SECRET_1'), false);
    assert.equal(serialized.includes('AMBIGUOUS_SECRET_2'), false);
  }
});

test('Review P1·B05 · reject column spans unconditionally even when node has valid column coordinates', () => {
  const pricingOld = 'export function calc(x: number) { return x * 1.08; }';
  const pricingCurrent = 'export function calc(x: number) { return x * 1.10; }';
  const billingSource = [
    "import { calc } from './pricing';",
    'export class A { get price() { return calc(12); /* PRIVATE_IN_NODE_OUTSIDE_COL */ } }',
  ].join('\n');
  const task = '- Từ chối phạm vi cột cho tới khi hỗ trợ cắt cột chính xác.';
  const baseReport = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', billingSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', billingSource],
    ]),
    { ...meta, task },
  );
  // Clone report and attach valid integer startCol/endCol to the node whose code contains PRIVATE_IN_NODE_OUTSIDE_COL.
  const reportWithCols = structuredClone(baseReport);
  const getterNode = reportWithCols.nodes.find((n) => n.id === 'billing.ts::A.price');
  assert.ok(getterNode);
  assert.equal(getterNode.current.code.includes('PRIVATE_IN_NODE_OUTSIDE_COL'), true);
  getterNode.current.startCol = 1;
  getterNode.current.endCol = getterNode.current.code.length;

  // Even when node has valid integer startCol/endCol, column spans within line bounds must fail closed.
  assert.deepEqual(
    extractSpanSource(getterNode, 'current', { startLine: 2, endLine: 2, startCol: 1, endCol: 15 }),
    { ok: false, reason: 'missing_source', missingDetail: 'inseparable_same_line' },
  );
  // Exceeding line length -> span_out_of_bounds.
  assert.deepEqual(
    extractSpanSource(getterNode, 'current', { startLine: 2, endLine: 2, startCol: 1, endCol: 999 }),
    { ok: false, reason: 'missing_source', missingDetail: 'span_out_of_bounds' },
  );

  // Column approval C1-C15 with whole-node hash must be rejected before packing (no PRIVATE_IN_NODE_OUTSIDE_COL leak).
  const plan = planReview(reportWithCols, task, {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: getterNode.id, side: 'current', span: { startLine: 2, endLine: 2, startCol: 1, endCol: 15 } },
      {
        nodeId: getterNode.id,
        side: 'current',
        span: { startLine: 2, endLine: 2, startCol: 1, endCol: 999 },
      },
    ],
    approvedContexts: [
      {
        id: `${getterNode.id}#current:L2-L2:C1-C15`,
        nodeId: getterNode.id,
        path: 'billing.ts',
        side: 'current',
        span: { startLine: 2, endLine: 2, startCol: 1, endCol: 15, excerptMode: 'span_lines' },
        sourceVersion: meta.headSha,
        contentHash: contentHash(getterNode.current.code),
        taskVersion: computeTaskVersion(task),
      },
    ],
  });
  assert.equal(plan.planStatus, 'ready');
  assert.deepEqual(plan.packets[0].context, []);
  assert.equal(JSON.stringify(plan.packets).includes('PRIVATE_IN_NODE_OUTSIDE_COL'), false);
  assert.equal(
    plan.manifest.items.some(
      (i) => i.reason === 'missing_source' && i.missingDetail === 'inseparable_same_line',
    ),
    true,
  );
  assert.equal(
    plan.manifest.items.some(
      (i) => i.reason === 'missing_source' && i.missingDetail === 'span_out_of_bounds',
    ),
    true,
  );

  // Line-based approval (startCol: null, endCol: null) on the same node continues to work normally.
  const linePlan = planReview(reportWithCols, task, {
    changedPaths: ['pricing.ts'],
    approvedContexts: [
      {
        id: `${getterNode.id}#current:L2-L2`,
        nodeId: getterNode.id,
        path: 'billing.ts',
        side: 'current',
        span: { startLine: 2, endLine: 2, startCol: null, endCol: null, excerptMode: 'node_code' },
        sourceVersion: meta.headSha,
        contentHash: contentHash(getterNode.current.code),
        taskVersion: computeTaskVersion(task),
      },
    ],
  });
  assert.equal(linePlan.planStatus, 'ready');
  assert.equal(linePlan.packets[0].context.length, 1);
  assert.equal(linePlan.packets[0].context[0].id, `${getterNode.id}#current:L2-L2`);
});

test('Review P2·B06 · scope callSites by span lines/side and record exact fromParts/toParts', () => {
  const pricingOld = 'export function calc(x: number) { return x * 1.08; }';
  const pricingCurrent = 'export function calc(x: number) { return x * 1.10; }';
  const billingSource = [
    "import { calc } from './pricing';",
    'export function renewPlan(x: number): number {',
    '  const base = x * 2;',
    `  const padA = "${'a'.repeat(160)}";`,
    `  const padB = "${'b'.repeat(160)}";`,
    '  if (padA && padB && x > 0) return calc(base);',
    '  return base;',
    '}',
  ].join('\n');
  const task = '- Kiểm tra phụ thuộc xuyên gói theo từng đoạn và từng phía.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', billingSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', billingSource],
    ]),
    { ...meta, task },
  );
  const renewNode = report.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  assert.ok(renewNode);
  const spanNoCall = { startLine: 3, endLine: 4 };
  const spanWithCall = { startLine: 5, endLine: 7 };
  const ext1 = extractSpanSource(renewNode, 'current', spanNoCall);
  const ext2 = extractSpanSource(renewNode, 'current', spanWithCall);
  assert.ok(ext1.ok && ext2.ok);
  const tv = computeTaskVersion(task);

  const plan = planReview(
    report,
    task,
    {
      changedPaths: ['pricing.ts'],
      requestedSpans: [
        { nodeId: renewNode.id, side: 'current', span: spanNoCall },
        { nodeId: renewNode.id, side: 'current', span: spanWithCall },
      ],
      approvedContexts: [
        {
          id: `${renewNode.id}#current:L3-L4`,
          nodeId: renewNode.id,
          path: 'billing.ts',
          side: 'current',
          span: ext1.span,
          sourceVersion: meta.headSha,
          contentHash: ext1.contentHash,
          taskVersion: tv,
        },
        {
          id: `${renewNode.id}#current:L5-L7`,
          nodeId: renewNode.id,
          path: 'billing.ts',
          side: 'current',
          span: ext2.span,
          sourceVersion: meta.headSha,
          contentHash: ext2.contentHash,
          taskVersion: tv,
        },
      ],
    },
    { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 10 },
  );

  assert.equal(plan.planStatus, 'ready');
  assert.ok(plan.packets.length >= 3);
  const partPricing = plan.packets.find((p) => p.files.some((f) => f.path === 'pricing.ts'))?.part;
  const partNoCall = plan.packets.find((p) =>
    p.context.some((c) => c.id === `${renewNode.id}#current:L3-L4`),
  )?.part;
  const partWithCall = plan.packets.find((p) =>
    p.context.some((c) => c.id === `${renewNode.id}#current:L5-L7`),
  )?.part;
  assert.ok(partPricing && partNoCall && partWithCall);
  assert.notEqual(partNoCall, partWithCall);
  assert.notEqual(partWithCall, partPricing);

  const deps = plan.manifest.crossPacketDependencies.filter(
    (d) =>
      d.type === 'edge_across_packets' && d.fromNodeId === renewNode.id && d.toNodeId === 'pricing.ts::calc',
  );
  assert.equal(deps.length, 1);
  assert.equal(deps[0].side, 'current');
  assert.deepEqual(deps[0].fromParts, [partWithCall]);
  assert.deepEqual(deps[0].toParts, [partPricing]);

  // Two sides (old & current) of an unchanged rewired caller in separate packets keep distinct side-scoped deps.
  const legacySrc = 'export function calc(x: number) { return x * 1.08; }';
  const modernSrc = 'export function calc(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const serviceSrc = [
    "import { calc } from './barrel';",
    `export function run(x: number) { const pad = "${'p'.repeat(220)}"; return pad ? calc(x) : 0; }`,
  ].join('\n');
  const twoSideReport = analyze(
    new Map([
      ['legacy.ts', legacySrc],
      ['modern.ts', modernSrc],
      ['barrel.ts', "export { calc } from './legacy';"],
      ['service.ts', serviceSrc],
    ]),
    new Map([
      ['legacy.ts', legacySrc],
      ['modern.ts', modernSrc],
      ['barrel.ts', "export { calc } from './modern';"],
      ['service.ts', serviceSrc],
    ]),
    { ...meta, task },
  );
  const twoSideApprovals = makeApprovals(twoSideReport, task, { changedPaths: ['barrel.ts'] });
  const twoSidePlan = planReview(
    twoSideReport,
    task,
    { changedPaths: ['barrel.ts'], approvedContexts: twoSideApprovals },
    { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 10 },
  );
  assert.equal(twoSidePlan.planStatus, 'ready');
  const pOld = twoSidePlan.packets.find((p) =>
    p.context.some((c) => c.nodeId === 'service.ts::run' && c.side === 'old'),
  )?.part;
  const pCur = twoSidePlan.packets.find((p) =>
    p.context.some((c) => c.nodeId === 'service.ts::run' && c.side === 'current'),
  )?.part;
  const pLegacy = twoSidePlan.packets.find((p) =>
    p.context.some((c) => c.nodeId === 'legacy.ts::calc' && c.side === 'old'),
  )?.part;
  const pModern = twoSidePlan.packets.find((p) =>
    p.context.some((c) => c.nodeId === 'modern.ts::calc' && c.side === 'current'),
  )?.part;
  assert.ok(pOld && pCur && pLegacy && pModern && pOld !== pCur);
  const twoSideDeps = twoSidePlan.manifest.crossPacketDependencies.filter(
    (d) => d.type === 'edge_across_packets' && d.fromNodeId === 'service.ts::run',
  );
  assert.deepEqual(
    twoSideDeps.map((d) => ({
      side: d.side,
      toNodeId: d.toNodeId,
      fromParts: d.fromParts,
      toParts: d.toParts,
    })),
    [
      { side: 'current', toNodeId: 'modern.ts::calc', fromParts: [pCur], toParts: [pModern] },
      { side: 'old', toNodeId: 'legacy.ts::calc', fromParts: [pOld], toParts: [pLegacy] },
    ],
  );
});

test('B05.a · outlier cohort ranking prioritizes distinct flow without task hint, handles ties/budgets/privacy', () => {
  const ALLOWED_CONTEXT_KEYS = [
    'id',
    'kind',
    'lines',
    'nodeId',
    'path',
    'side',
    'sourceRefs',
    'span',
    'split',
    'symbol',
  ];
  const assertNoInternalContextFields = (plan) => {
    for (const pkt of plan.packets) {
      for (const ctx of pkt.context) {
        for (const k of Object.keys(ctx)) {
          assert.ok(ALLOWED_CONTEXT_KEYS.includes(k), `Unexpected context key: ${k}`);
        }
      }
    }
  };

  // 1. variant99Plus1 with 100 approvals, maxRequests: 20.
  const v99 = variant99Plus1();
  const orderedFrom = (plan) =>
    plan.packets.flatMap((p) => p.context.map((c) => ({ part: p.part, nodeId: c.nodeId })));

  // (a) No hint -> outlier at 1/100, packet 1/3.
  const noHintApprovals = makeApprovals(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'] },
    (c) => c.side === 'current',
  );
  const planNoHint = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: noHintApprovals },
    { maxRequests: 20 },
  );
  assert.equal(planNoHint.planStatus, 'ready');
  assert.equal(planNoHint.packets.length, 3);
  assert.equal(planNoHint.summary.entries.product.planned, 100);
  assertSummaryInvariants(planNoHint);
  assertNoInternalContextFields(planNoHint);
  const ordNoHint = orderedFrom(planNoHint);
  assert.equal(ordNoHint.length, 100);
  assert.deepEqual(ordNoHint[0], { part: 1, nodeId: v99.outlierId });
  assert.deepEqual(ordNoHint[1], { part: 1, nodeId: 'routes/route00.ts::renewPlan00' });

  // Repeat-run & reversed-approval determinism.
  const planNoHintRepeat = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: [...noHintApprovals].reverse() },
    { maxRequests: 20 },
  );
  assert.equal(planNoHintRepeat.planId, planNoHint.planId);
  assert.deepEqual(planNoHintRepeat.packets, planNoHint.packets);

  // (b) Explicit outlier hint [renewPlan99] -> outlier stays 1/100, packet 1/3.
  const taskOutlierHint = `${v99.task}\n- Kiểm tra ngoại lệ [renewPlan99]`;
  const planOutlierHint = planReview(
    v99.report,
    taskOutlierHint,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        v99.report,
        taskOutlierHint,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  assert.deepEqual(orderedFrom(planOutlierHint)[0], { part: 1, nodeId: v99.outlierId });

  // (c) Changed target hint only [calculateTotal] -> outlier STILL ranks 1/100, packet 1/3.
  const taskTargetHint = 'Kiểm tra thay đổi hàm tính giá [calculateTotal]';
  const planTargetHint = planReview(
    v99.report,
    taskTargetHint,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        v99.report,
        taskTargetHint,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  assert.deepEqual(orderedFrom(planTargetHint)[0], { part: 1, nodeId: v99.outlierId });

  // (d) Explicit standard caller hint [renewPlan42] -> renewPlan42 ranks 1/100, outlier ranks 2/100.
  const taskStdHint = `${v99.task}\n- Kiểm tra luồng chuẩn [renewPlan42]`;
  const planStdHint = planReview(
    v99.report,
    taskStdHint,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        v99.report,
        taskStdHint,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  const ordStdHint = orderedFrom(planStdHint);
  assert.deepEqual(ordStdHint[0], { part: 1, nodeId: 'routes/route42.ts::renewPlan42' });
  assert.deepEqual(ordStdHint[1], { part: 1, nodeId: v99.outlierId });

  // 2. Neutral names/paths/positions (start/middle/end), no if/guard outlier, comment/whitespace noise, reversed input order.
  const buildNeutralMap = (outlierIdx, reverseInsert, after) => {
    const entries = [
      [
        'pricing.ts',
        'export function calculateTotal(x: number) { return ' +
          (after ? 'x * 1.08' : 'Math.round(x * 1.08 * 100) / 100') +
          '; }',
      ],
    ];
    const items = [];
    for (let i = 0; i < 100; i++) {
      const tag = String(i).padStart(2, '0');
      const isOutlier = i === outlierIdx;
      const body = isOutlier
        ? [
            "import { calculateTotal } from '../pricing';",
            `export function handleFlow${tag}(x: number) {`,
            '  const raw = calculateTotal(x);',
            '  return Math.round(raw * 100) / 100;',
            '}',
          ].join('\n')
        : [
            "import { calculateTotal } from '../pricing';",
            `// comment variation ${i}`,
            `export function handleFlow${tag}(x: number) {`,
            `  ${' '.repeat(i % 4)}return calculateTotal(x); /* note ${i} */`,
            '}',
          ].join('\n');
      items.push([`handlers/flow${tag}.ts`, body]);
    }
    if (reverseInsert) items.reverse();
    return new Map([...entries, ...items]);
  };
  const neutralTask = 'Kiểm tra các luồng xử lý sau khi đổi công thức tính tổng.';
  for (const pos of [0, 50, 99]) {
    const tag = String(pos).padStart(2, '0');
    const expectedOutlierId = `handlers/flow${tag}.ts::handleFlow${tag}`;
    const repFwd = analyze(buildNeutralMap(pos, false, false), buildNeutralMap(pos, false, true), {
      ...meta,
      task: neutralTask,
    });
    const repRev = analyze(buildNeutralMap(pos, true, false), buildNeutralMap(pos, true, true), {
      ...meta,
      task: neutralTask,
    });
    const pFwd = planReview(
      repFwd,
      neutralTask,
      {
        changedPaths: ['pricing.ts'],
        approvedContexts: makeApprovals(
          repFwd,
          neutralTask,
          { changedPaths: ['pricing.ts'] },
          (c) => c.side === 'current',
        ),
      },
      { maxRequests: 20 },
    );
    const pRev = planReview(
      repRev,
      neutralTask,
      {
        changedPaths: ['pricing.ts'],
        approvedContexts: makeApprovals(
          repRev,
          neutralTask,
          { changedPaths: ['pricing.ts'] },
          (c) => c.side === 'current',
        ).reverse(),
      },
      { maxRequests: 20 },
    );
    assert.deepEqual(orderedFrom(pFwd)[0], { part: 1, nodeId: expectedOutlierId });
    assert.deepEqual(orderedFrom(pRev)[0], { part: 1, nodeId: expectedOutlierId });
    assert.equal(pFwd.planId, pRev.planId);
    assert.deepEqual(pFwd.packets, pRev.packets);
  }

  // 3. Tie-breaking: 97 + 2 + 1 (peer count order: 1 < 2 < 97).
  const buildCohortFiles = (customBodies, after) => {
    const files = new Map([
      [
        'pricing.ts',
        'export function calculateTotal(x: number) { return ' + (after ? 'x * 1.1' : 'x * 1.08') + '; }',
      ],
    ]);
    for (let i = 0; i < 100; i++) {
      const tag = String(i).padStart(2, '0');
      const body =
        customBodies[i] ||
        ["import { calculateTotal } from '../pricing';", `export function fn${tag}(x: number) { return calculateTotal(x); }`].join('\n');
      files.set(`m/mod${tag}.ts`, body);
    }
    return files;
  };
  const pairBody = (tag) =>
    [
      "import { calculateTotal } from '../pricing';",
      `export function fn${tag}(x: number) { const t = calculateTotal(x); return t + 1; }`,
    ].join('\n');
  const singleBody = (tag) =>
    [
      "import { calculateTotal } from '../pricing';",
      `export function fn${tag}(x: number) { const t = calculateTotal(x); return t + 2; }`,
    ].join('\n');
  const r9721 = analyze(
    buildCohortFiles({ 50: pairBody('50'), 60: pairBody('60'), 90: singleBody('90') }, false),
    buildCohortFiles({ 50: pairBody('50'), 60: pairBody('60'), 90: singleBody('90') }, true),
    { ...meta, task: neutralTask },
  );
  const p9721 = planReview(
    r9721,
    neutralTask,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        r9721,
        neutralTask,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  const ord9721 = orderedFrom(p9721);
  assert.equal(ord9721[0].nodeId, 'm/mod90.ts::fn90');
  assert.equal(ord9721[1].nodeId, 'm/mod50.ts::fn50');
  assert.equal(ord9721[2].nodeId, 'm/mod60.ts::fn60');
  assert.equal(ord9721[3].nodeId, 'm/mod00.ts::fn00');

  // 4. Tie-breaking: 98 + 1 + 1 (divergenceScore: guard+4 & extra callSite+2 beats plain singleton; rewired+1 beats 0).
  const helperSrc = 'export function auditLog(x: number) { return x; }';
  const build9811 = (after) => {
    const files = buildCohortFiles(
      {
        10: [
          "import { calculateTotal } from '../pricing';",
          'export function fn10(x: number) { return Math.round(calculateTotal(x) * 100) / 100; }',
        ].join('\n'),
        88: [
          "import { calculateTotal } from '../pricing';",
          "import { auditLog } from '../audit';",
          'export function fn88(x: number, flag = false) {',
          '  if (flag) { auditLog(x); return calculateTotal(x); }',
          '  return calculateTotal(x);',
          '}',
        ].join('\n'),
      },
      after,
    );
    files.set('audit.ts', helperSrc);
    return files;
  };
  const r9811 = analyze(build9811(false), build9811(true), { ...meta, task: neutralTask });
  const p9811 = planReview(
    r9811,
    neutralTask,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        r9811,
        neutralTask,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  const ord9811 = orderedFrom(p9811);
  assert.equal(ord9811[0].nodeId, 'm/mod88.ts::fn88');
  assert.equal(ord9811[1].nodeId, 'm/mod10.ts::fn10');
  assert.equal(ord9811[2].nodeId, 'm/mod00.ts::fn00');

  // Rewired divergence (+1): between two unguarded single-callSite singletons, rewired=true ranks ahead.
  const mod88Plain = [
    "import { calculateTotal } from '../pricing';",
    'export function fn88(x: number) { const v = calculateTotal(x); return v + 5; }',
  ].join('\n');
  const rRewBase = analyze(
    buildCohortFiles({ 10: singleBody('10'), 88: mod88Plain }, false),
    buildCohortFiles({ 10: singleBody('10'), 88: mod88Plain }, true),
    { ...meta, task: neutralTask },
  );
  const rewTargetNode = rRewBase.nodes.find((n) => n.id === 'm/mod88.ts::fn88');
  rewTargetNode.rewired = true;
  const pRewDiv = planReview(
    rRewBase,
    neutralTask,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        rRewBase,
        neutralTask,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  const ordRewDiv = orderedFrom(pRewDiv);
  assert.equal(ordRewDiv[0].nodeId, 'm/mod88.ts::fn88');
  assert.equal(ordRewDiv[1].nodeId, 'm/mod10.ts::fn10');

  // 5. Tight budget keeps outlier in packet 1 within limits; exceeded maxRequests / oversized item block before network (B08).
  const tightPlan = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: noHintApprovals },
    { maxPacketChars: 1200, maxPayloadBytes: 1200, maxRequests: 120 },
  );
  assert.equal(tightPlan.planStatus, 'ready');
  assert.deepEqual(orderedFrom(tightPlan)[0], { part: 1, nodeId: v99.outlierId });
  for (const b of tightPlan.budget.packets) {
    assert.ok(b.chars <= 1200);
    assert.ok(b.bytes <= 1200);
  }
  // B08.b: primary fits (1 <= 2), auxiliary overflows -> keeps primary + longest priority prefix starting with outlierId.
  const exceededPlan = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: noHintApprovals },
    { maxRequests: 2 },
  );
  assert.equal(exceededPlan.planStatus, 'ready');
  assert.equal(exceededPlan.blockedBeforeNetwork, false);
  assert.equal(exceededPlan.limits.primaryRequests, 1);
  assert.ok(exceededPlan.limits.requiredRequests > 2);
  assert.equal(exceededPlan.packets.length, 2);
  const keptOutlierOrd = orderedFrom(exceededPlan);
  assert.equal(keptOutlierOrd[0].nodeId, v99.outlierId);
  assert.equal(keptOutlierOrd[0].part, 1);
  assert.ok(exceededPlan.summary.snippets.blocked > 0);
  assert.deepEqual(Object.keys(exceededPlan.summary.snippets.blockedByReason), ['budget_exceeded']);
  assertSummaryInvariants(exceededPlan);
  const oversizedPlan = planReview(
    v99.report,
    v99.task,
    { changedPaths: ['pricing.ts'], approvedContexts: noHintApprovals },
    { maxPacketChars: 500, maxPayloadBytes: 500, maxRequests: 20 },
  );
  assert.equal(oversizedPlan.planStatus, 'blocked');
  assert.equal(oversizedPlan.blockedBeforeNetwork, true);
  assert.equal(oversizedPlan.blockReason, 'packet_budget_exceeded');
  assert.deepEqual(oversizedPlan.packets, []);

  // 6. Unapproved / excluded outlier with CANARIES: exact reason, 0 canaries, zero indirect influence on approved units.
  const buildPrivacyVariant = (outlierBody, after) => {
    const files = buildCohortFiles({}, after);
    files.set('secrets/outlier.ts', outlierBody);
    files.set(
      'unapproved/outlier.ts',
      outlierBody.replaceAll('secretOutlier', 'unapprovedOutlier'),
    );
    return files;
  };
  const bodyV1 = [
    "import { calculateTotal } from '../pricing';",
    `export function secretOutlier(x: number) { const k = "${CANARIES.excludedBody}"; return k ? calculateTotal(x) : 0; }`,
  ].join('\n');
  const bodyV2 = [
    "import { calculateTotal } from '../pricing';",
    `export function secretOutlier(x: number, vip = true) { if (vip) { const k = "${CANARIES.unapprovedCallerBody}"; return k ? Math.round(calculateTotal(x) * 100) / 100 : 0; } return calculateTotal(x); }`,
  ].join('\n');
  const repPriv1 = analyze(buildPrivacyVariant(bodyV1, false), buildPrivacyVariant(bodyV1, true), {
    ...meta,
    task: neutralTask,
  });
  const repPriv2 = analyze(buildPrivacyVariant(bodyV2, false), buildPrivacyVariant(bodyV2, true), {
    ...meta,
    task: neutralTask,
  });
  const runPriv = (rep) =>
    planReview(
      rep,
      neutralTask,
      {
        changedPaths: ['pricing.ts'],
        excludedPaths: ['secrets/outlier.ts'],
        approvedContexts: makeApprovals(
          rep,
          neutralTask,
          { changedPaths: ['pricing.ts'], excludedPaths: ['secrets/outlier.ts'] },
          (c) => c.path.startsWith('m/mod') && c.side === 'current',
        ),
      },
      { maxRequests: 20 },
    );
  const pPriv1 = runPriv(repPriv1);
  const pPriv2 = runPriv(repPriv2);
  assert.equal(pPriv1.planStatus, 'ready');
  assert.equal(pPriv2.planStatus, 'ready');
  for (const canary of Object.values(CANARIES)) {
    assert.equal(JSON.stringify(pPriv1.packets).includes(canary), false);
    assert.equal(JSON.stringify(pPriv2.packets).includes(canary), false);
  }
  assert.equal(
    pPriv1.manifest.items.some((i) => i.path === 'secrets/outlier.ts' && i.reason === 'excluded_path'),
    true,
  );
  assert.equal(
    pPriv1.manifest.items.some(
      (i) => i.path === 'unapproved/outlier.ts' && i.side === 'current' && i.reason === 'not_approved',
    ),
    true,
  );
  assert.deepEqual(orderedFrom(pPriv1), orderedFrom(pPriv2));
  assert.equal(JSON.stringify(pPriv1.packets), JSON.stringify(pPriv2.packets));

  // 7. B04 & B05.b-d regressions: wideCallers100 preserves alphabetical order; cycle/rewired/duplicateNames stay sound.
  const wide = wideCallers100();
  const widePlanned = planReview(
    wide,
    wide.metadata.task,
    {
      changedPaths: ['pricing.ts'],
      approvedContexts: makeApprovals(
        wide,
        wide.metadata.task,
        { changedPaths: ['pricing.ts'] },
        (c) => c.side === 'current',
      ),
    },
    { maxRequests: 20 },
  );
  const wideOrder = orderedFrom(widePlanned).map((x) => x.nodeId);
  assert.equal(wideOrder.length, 100);
  const wideSorted = [...wideOrder].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(wideOrder, wideSorted);
  assert.ok(callCycle().report.impacts.length > 0);
  assert.equal(rewiredTarget().report.impacts.length > 0, true);
  const dupIds = duplicateNames().report.impacts.map((i) => i.id);
  assert.equal(new Set(dupIds).size, dupIds.length);
});
