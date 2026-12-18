import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, indexSnapshot } from '../src/analyze.mjs';
import {
  CONTEXT_SCHEMA,
  MISSING_SOURCE_DETAILS,
  PLANNER_VERSION,
  collectContext,
  contentHash,
  extractSideSource,
} from '../src/context.mjs';
import {
  CANARIES,
  callCycle,
  deletedFunction,
  duplicateNames,
  indirectTest,
  leakAndExclusion,
  missingCallerType,
  rewiredTarget,
  roundingPair,
  sameLineAccessors,
  variant99Plus1,
  wideCallers100,
} from '../fixtures/context.mjs';
import { meta } from '../fixtures/review.mjs';

const VALID_MISSING_DETAILS = new Set(MISSING_SOURCE_DETAILS);
const OMITTED_REF_KEYS = ['from', 'to', 'kind', 'targetPath', 'targetKind', 'line'];

function assertValidMissingDetails(result) {
  for (const item of result.missing) {
    assert.equal(item.reason, 'missing_source');
    assert.ok(
      VALID_MISSING_DETAILS.has(item.missingDetail),
      `Invalid missingDetail: ${item.missingDetail}`,
    );
  }
}

function assertCleanOmittedRefs(report) {
  for (const side of ['old', 'current']) {
    for (const ref of report.contextMeta?.omittedRefs?.[side] || []) {
      assert.deepEqual(Object.keys(ref).sort(), [...OMITTED_REF_KEYS].sort());
      assert.equal('code' in ref, false);
    }
  }
}

test('B02 · collectContext distinguishes direct and rounded callers with exact hashes and spans', () => {
  const rp = roundingPair();
  const directSnap = structuredClone(rp.direct);
  const selection = { changedPaths: ['pricing.ts'] };
  const selectionSnap = structuredClone(selection);

  const directCtx = collectContext(rp.direct, selection);
  const roundedCtx = collectContext(rp.rounded, selection);

  // Inputs must remain unmutated.
  assert.deepEqual(rp.direct, directSnap);
  assert.deepEqual(selection, selectionSnap);

  for (const ctx of [directCtx, roundedCtx]) {
    assert.equal(ctx.contextSchema, CONTEXT_SCHEMA);
    assert.equal(ctx.plannerVersion, PLANNER_VERSION);
    assert.equal(ctx.localOnly, true);
    assertValidMissingDetails(ctx);
    assert.equal(ctx.summary.entries.product.discovered, 1);
    assert.equal(ctx.candidates.length, 2);
  }

  const directCur = directCtx.candidates.find(
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );
  const roundedCur = roundedCtx.candidates.find(
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );
  assert.ok(directCur && roundedCur);
  assert.equal(directCur.snippetId, 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(roundedCur.snippetId, 'billing.ts::renewPlan#current:L2-L5');
  assert.equal(directCur.sourceVersion, meta.headSha);
  assert.equal(directCur.contentHash, 'sha256:69b55d52b6d6af8c');
  assert.equal(roundedCur.contentHash, 'sha256:1adedfa1296c5188');
  assert.notEqual(directCur.contentHash, roundedCur.contentHash);
  assert.deepEqual(directCur.entryIds, ['billing.ts::renewPlan']);
  assert.equal(directCur.canMergeSides, true);
  assert.deepEqual(directCur.span, {
    startLine: 2,
    endLine: 5,
    startCol: null,
    endCol: null,
    excerptMode: 'node_code',
  });
});

test('B03 · excludedPaths wins over changedPaths, ignores HEAD rules, and leaks no forbidden secrets', () => {
  const leak = leakAndExclusion();
  const res = collectContext(leak.report, {
    changedPaths: ['pricing.ts', 'secrets/internal.ts'],
    excludedPaths: leak.excludedPaths,
    trustedRulesSource: 'local-config',
  });
  assertValidMissingDetails(res);

  assert.deepEqual(res.selection.changedPaths, ['pricing.ts']);
  assert.deepEqual(res.selection.excludedChangedPaths, ['secrets/internal.ts']);
  assert.equal(res.selection.trustedRulesSource, 'local-config');

  const candidatePaths = new Set(res.candidates.map((c) => c.path));
  assert.equal(candidatePaths.has('secrets/internal.ts'), false);
  assert.equal(candidatePaths.has('vendor/thirdparty.ts'), false);
  assert.equal(candidatePaths.has('.difffox-rules.json'), false);

  assert.ok(res.excluded.some((e) => e.path === 'secrets/internal.ts' && e.reason === 'excluded_path'));
  assert.ok(res.excluded.some((e) => e.path === 'vendor/thirdparty.ts' && e.reason === 'excluded_path'));
  assert.equal(res.excluded.every((e) => !('code' in e)), true);

  const serialized = JSON.stringify(res);
  for (const canary of [
    CANARIES.excludedPath,
    CANARIES.headRule,
    CANARIES.privateNote,
    CANARIES.mockKey,
    CANARIES.pairingToken,
  ]) {
    assert.equal(serialized.includes(canary), false, `Leaked canary ${canary}`);
  }

  // Excluding private/caller.ts as well removes all 7 canaries from the collector output.
  const fullExcluded = collectContext(leak.report, {
    changedPaths: ['pricing.ts'],
    excludedPaths: [...leak.excludedPaths, 'private/caller.ts'],
  });
  const fullSerialized = JSON.stringify(fullExcluded);
  for (const canary of Object.values(CANARIES)) {
    assert.equal(fullSerialized.includes(canary), false, `Leaked canary ${canary}`);
  }
  assert.equal(fullExcluded.candidates.length, 0);
});

test('B04 · wideCallers100 and variant99Plus1 collect all 100 product entries without silent truncation', () => {
  const wide = wideCallers100();
  const t0 = performance.now();
  const wideRes = collectContext(wide, { changedPaths: ['pricing.ts'] });
  const wideMs = performance.now() - t0;
  assertValidMissingDetails(wideRes);
  assert.equal(wideRes.summary.entries.product.discovered, 100);
  assert.equal(wideRes.summary.supporting.discovered, 0);
  assert.equal(wideRes.candidates.length, 200);
  assert.ok(Number.isFinite(wideMs) && wideMs < 5000);
  assert.ok(wideRes.taskLinks.length >= 1);

  const v99 = variant99Plus1();
  const t1 = performance.now();
  const v99Res = collectContext(v99.report, {
    changedPaths: ['pricing.ts'],
    task: [
      '[REQ-01] Giữ làm tròn ở tất cả luồng gọi [calculateTotal]',
      '[REQ-02] Giữ nhánh VIP ở cuối danh sách [renewPlan99]',
    ].join('\n'),
  });
  const v99Ms = performance.now() - t1;
  assertValidMissingDetails(v99Res);
  assert.equal(v99Res.summary.entries.product.discovered, 100);
  assert.equal(v99Res.summary.supporting.discovered, 0);
  assert.equal(v99Res.candidates.length, 200);
  assert.ok(Number.isFinite(v99Ms) && v99Ms < 5000);
  assert.equal(v99Res.summary.taskLinks.total, 2);
  assert.equal(v99Res.summary.taskLinks.linked, 2);

  const outlierCur = v99Res.candidates.find(
    (c) => c.nodeId === v99.outlierId && c.side === 'current',
  );
  const standardCur = v99Res.candidates.find(
    (c) => c.nodeId === 'routes/route00.ts::renewPlan00' && c.side === 'current',
  );
  assert.ok(outlierCur && standardCur);
  assert.ok(outlierCur.lines.some(([, line]) => line.includes('if (vip)')));
  assert.deepEqual(outlierCur.guards, ['vip']);
  assert.deepEqual(outlierCur.requirementIds, ['REQ-01', 'REQ-02']);
  assert.deepEqual(standardCur.requirementIds, ['REQ-01']);
  assert.notEqual(outlierCur.contentHash, standardCur.contentHash);
});

test('B05 · sameLineAccessors, editedCurrentGetter, addedOnlyCurrentNode, and missingCallerType', () => {
  const sla = sameLineAccessors();
  const slaRes = collectContext(sla.report, { changedPaths: ['pricing.ts'] });
  assertValidMissingDetails(slaRes);
  assert.equal(slaRes.summary.entries.product.discovered, 2);
  assert.equal(slaRes.candidates.length, 4);

  const getterCur = slaRes.candidates.find((c) => c.nodeId === sla.getterId && c.side === 'current');
  const setterCur = slaRes.candidates.find((c) => c.nodeId === sla.setterId && c.side === 'current');
  assert.ok(getterCur && setterCur);
  assert.notEqual(getterCur.snippetId, setterCur.snippetId);
  assert.notEqual(getterCur.contentHash, setterCur.contentHash);
  assert.equal(getterCur.lines.some(([, l]) => l.includes('set price(')), false);
  assert.equal(setterCur.lines.some(([, l]) => l.includes('get price(')), false);

  // Variant A: same line edited -> old and current hashes differ, cannot merge sides.
  const editedRes = collectContext(sla.editedCurrentGetter, { changedPaths: ['pricing.ts'] });
  const editedGetterOld = editedRes.candidates.find(
    (c) => c.nodeId === sla.getterId && c.side === 'old',
  );
  const editedGetterCur = editedRes.candidates.find(
    (c) => c.nodeId === sla.getterId && c.side === 'current',
  );
  assert.ok(editedGetterOld && editedGetterCur);
  assert.notEqual(editedGetterOld.contentHash, editedGetterCur.contentHash);
  assert.equal(editedGetterCur.canMergeSides, false);

  // Variant B: added node on current -> old side recorded as deleted_in_side without fallback.
  const addedRes = collectContext(sla.addedOnlyCurrentNode, { changedPaths: ['pricing.ts'] });
  assertValidMissingDetails(addedRes);
  assert.ok(
    addedRes.candidates.some((c) => c.nodeId === 'billing.ts::A.bonus' && c.side === 'current'),
  );
  assert.equal(
    addedRes.candidates.some((c) => c.nodeId === 'billing.ts::A.bonus' && c.side === 'old'),
    false,
  );
  assert.ok(
    addedRes.missing.some(
      (m) =>
        m.nodeId === 'billing.ts::A.bonus' &&
        m.side === 'old' &&
        m.reason === 'missing_source' &&
        m.missingDetail === 'deleted_in_side',
    ),
  );

  // Missing caller type: verify omittedRefs metadata (no code) and missing_source report.
  const mct = missingCallerType();
  assertCleanOmittedRefs(mct.report);
  assert.ok(
    mct.report.contextMeta.omittedRefs.current.some(
      (r) =>
        r.from === mct.callerId &&
        r.to === mct.targetTypeId &&
        r.kind === 'ref' &&
        r.targetPath === 'types.ts' &&
        r.targetKind === 'type' &&
        r.line === 3,
    ),
  );
  for (const rpt of [mct.report, mct.reportWithOmittedType]) {
    const mctRes = collectContext(rpt, { changedPaths: ['pricing.ts'] });
    assertValidMissingDetails(mctRes);
    assert.ok(
      mctRes.missing.some(
        (m) =>
          m.nodeId === mct.targetTypeId &&
          m.fromNodeId === mct.callerId &&
          m.side === 'current' &&
          m.reason === 'missing_source' &&
          m.missingDetail === 'not_in_report_nodes',
      ),
    );
  }
});

test('B05 · duplicateNames, callCycle, indirectTest, deletedFunction, and rewiredTarget', () => {
  // Duplicate symbol names across files.
  const dup = duplicateNames();
  const dupRes = collectContext(dup.report, { changedPaths: ['pricing.ts'] });
  assertValidMissingDetails(dupRes);
  const dupIds = new Set(dupRes.entries.map((e) => e.entryId));
  assert.deepEqual([...dupIds].sort(), ['billing/plan.ts::formatTotal', 'cart/plan.ts::formatTotal']);

  // Direct and mutual recursion cycles terminate cleanly.
  const cyc = callCycle();
  const cycRes = collectContext(cyc.report, { changedPaths: ['pricing.ts'] });
  assertValidMissingDetails(cycRes);
  const cycIds = new Set(cycRes.entries.map((e) => e.entryId));
  assert.deepEqual([...cycIds].sort(), ['cycle.ts::selfLoop', 'cycle.ts::stepA', 'cycle.ts::stepB']);

  // Indirect test chain separated from product entry point.
  const ind = indirectTest();
  const indRes = collectContext(ind.report, { changedPaths: ['pricing.ts'] });
  assertValidMissingDetails(indRes);
  assert.equal(indRes.summary.entries.product.discovered, 1);
  assert.equal(indRes.summary.entries.test.discovered, 2);
  const testEntry = indRes.candidates.find(
    (c) => c.nodeId === 'tests/billing.test.ts::testRenewal' && c.side === 'current',
  );
  assert.ok(testEntry && testEntry.test === true && testEntry.hop >= 3);

  // Deleted function still called on old side.
  const del = deletedFunction();
  const delRes = collectContext(del.report, { changedPaths: ['legacy.ts'] });
  assertValidMissingDetails(delRes);
  const delCallerOld = delRes.candidates.find(
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'old',
  );
  const delCallerCur = delRes.candidates.find(
    (c) => c.nodeId === 'billing.ts::renewPlan' && c.side === 'current',
  );
  assert.ok(delCallerOld && delCallerCur);
  assert.equal(delCallerOld.rewired, true);
  assert.equal(delCallerOld.canMergeSides, false);
  assert.equal(delCallerOld.callSites.length, 1);
  assert.equal(delCallerCur.callSites.length, 0);

  // Rewired barrel target: verify edgeSiteViaPaths and barrel exclusion.
  const rew = rewiredTarget();
  assertCleanOmittedRefs(rew.report);
  const oldVia = rew.report.contextMeta.edgeSiteViaPaths.old.find(
    (e) => e.from === rew.callerId && e.to === 'legacy.ts::calc',
  );
  const curVia = rew.report.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === rew.callerId && e.to === 'modern.ts::calc',
  );
  assert.deepEqual(oldVia?.sites, [{ siteIndex: 0, viaPaths: ['barrel.ts'], resolved: true }]);
  assert.deepEqual(curVia?.sites, [{ siteIndex: 0, viaPaths: ['barrel.ts'], resolved: true }]);

  const rewRes = collectContext(rew.report, { changedPaths: ['barrel.ts'] });
  assertValidMissingDetails(rewRes);
  assert.equal(rewRes.summary.entries.product.discovered, 1);
  assert.equal(rewRes.summary.supporting.discovered, 2);
  assert.equal(rewRes.summary.supporting.byKind.callee, 2);
  const rewCallerCur = rewRes.candidates.find((c) => c.nodeId === rew.callerId && c.side === 'current');
  assert.ok(rewCallerCur);
  assert.equal(rewCallerCur.rewired, true);
  assert.equal(rewCallerCur.canMergeSides, false);
  assert.deepEqual(rewCallerCur.viaPaths, ['barrel.ts']);
  assert.ok(rewRes.candidates.some((c) => c.nodeId === 'legacy.ts::calc' && c.side === 'old'));
  assert.ok(rewRes.candidates.some((c) => c.nodeId === 'modern.ts::calc' && c.side === 'current'));

  // Excluding the barrel drops all barrel-routed sites and produces zero candidates.
  const rewExcluded = collectContext(rew.report, {
    changedPaths: ['barrel.ts'],
    excludedPaths: ['barrel.ts'],
  });
  assert.equal(rewExcluded.candidates.length, 0);
  assert.ok(rewExcluded.excluded.some((e) => e.path === 'barrel.ts' && e.reason === 'excluded_path'));
});

test('Wildcard export * and namespace import * as ns barrels trace full viaPaths', () => {
  const mk = (target) =>
    new Map([
      ['legacy.ts', 'export function calc(x: number) { return x * 1.08; }'],
      ['modern.ts', 'export function calc(x: number) { return Math.round(x * 1.08 * 100) / 100; }'],
      ['sub.ts', `export * from './${target}';`],
      ['barrel.ts', "export * from './sub';"],
      [
        'service.ts',
        [
          "import { calc } from './barrel';",
          "import * as ns from './barrel';",
          'export function run(x: number) { return calc(x) + ns.calc(x); }',
        ].join('\n'),
      ],
    ]);
  const report = analyze(mk('legacy'), mk('modern'), meta);
  const curEdge = report.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === 'service.ts::run' && e.to === 'modern.ts::calc',
  );
  assert.deepEqual(curEdge?.sites, [
    { siteIndex: 0, viaPaths: ['barrel.ts', 'sub.ts'], resolved: true },
    { siteIndex: 1, viaPaths: ['barrel.ts', 'sub.ts'], resolved: true },
  ]);

  const res = collectContext(report, { changedPaths: ['sub.ts'] });
  const caller = res.candidates.find((c) => c.nodeId === 'service.ts::run' && c.side === 'current');
  assert.ok(caller);
  assert.equal(caller.callSites.length, 2);
  assert.deepEqual(caller.viaPaths, ['barrel.ts', 'sub.ts']);
});

test('2 aliases on the same line with different guards filter siteIndex before maxSitesPerEdge while preserving node_code', () => {
  // Variant (a): pricing.ts changed; calcA via barrelA.ts, calcB via excluded barrelB.ts on one line.
  const mkVariantA = (body, orderAB = true) =>
    new Map([
      ['pricing.ts', `export function calc(x: number) { return ${body}; }`],
      ['barrelA.ts', "export { calc } from './pricing';"],
      ['barrelB.ts', "export { calc } from './pricing';"],
      [
        'service.ts',
        [
          "import { calc as calcA } from './barrelA';",
          "import { calc as calcB } from './barrelB';",
          'export function run(x: number, flag: boolean) {',
          orderAB
            ? '  return flag ? calcA(x) : calcB(x);'
            : '  return flag ? calcB(x) : calcA(x);',
          '}',
        ].join('\n'),
      ],
    ]);

  const reportA = analyze(mkVariantA('x * 1.08'), mkVariantA('x * 1.1'), meta);
  const serviceNodeA = reportA.nodes.find((n) => n.id === 'service.ts::run');
  const expectedA = extractSideSource(serviceNodeA, 'current');
  const resA = collectContext(reportA, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
  });
  const candA = resA.candidates.find((c) => c.nodeId === 'service.ts::run' && c.side === 'current');
  assert.ok(candA);
  assert.deepEqual(
    candA.callSites.map((s) => ({ expr: s.expr, guard: s.guard, viaPaths: s.viaPaths })),
    [{ expr: 'calcA', guard: 'flag', viaPaths: ['barrelA.ts'] }],
  );
  assert.deepEqual(candA.guards, ['flag']);
  assert.equal(candA.span.excerptMode, 'node_code');
  assert.equal(candA.contentHash, expectedA.contentHash);
  assert.deepEqual(candA.lines, expectedA.lines);

  // Place excluded calcB at siteIndex 0 and valid calcA at siteIndex 1 with maxSitesPerEdge: 1.
  const reportARev = analyze(mkVariantA('x * 1.08', false), mkVariantA('x * 1.1', false), meta);
  const resARev = collectContext(reportARev, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
    maxSitesPerEdge: 1,
  });
  const candARev = resARev.candidates.find(
    (c) => c.nodeId === 'service.ts::run' && c.side === 'current',
  );
  assert.ok(candARev);
  assert.deepEqual(
    candARev.callSites.map((s) => ({ siteIndex: s.siteIndex, expr: s.expr, guard: s.guard })),
    [{ siteIndex: 1, expr: 'calcA', guard: '!(flag)' }],
  );
  assert.deepEqual(candARev.guards, ['!(flag)']);

  // Variant (b): barrelA.ts rewired (legacy -> modern), barrelB.ts unchanged (modern) on same line.
  const mkVariantB = (barrelATarget, orderAB = true) =>
    new Map([
      ['legacy.ts', 'export function calc(x: number) { return x * 1.08; }'],
      ['modern.ts', 'export function calc(x: number) { return Math.round(x * 1.08 * 100) / 100; }'],
      ['barrelA.ts', `export { calc } from './${barrelATarget}';`],
      ['barrelB.ts', "export { calc } from './modern';"],
      [
        'service.ts',
        [
          "import { calc as calcA } from './barrelA';",
          "import { calc as calcB } from './barrelB';",
          'export function run(x: number, flag: boolean) {',
          orderAB
            ? '  return flag ? calcA(x) : calcB(x);'
            : '  return flag ? calcB(x) : calcA(x);',
          '}',
        ].join('\n'),
      ],
    ]);

  const reportB = analyze(mkVariantB('legacy'), mkVariantB('modern'), meta);
  const serviceNodeB = reportB.nodes.find((n) => n.id === 'service.ts::run');
  const expectedB = extractSideSource(serviceNodeB, 'current');
  const resB = collectContext(reportB, { changedPaths: ['barrelA.ts'] });
  const candB = resB.candidates.find((c) => c.nodeId === 'service.ts::run' && c.side === 'current');
  assert.ok(candB);
  assert.deepEqual(
    candB.callSites.map((s) => ({ expr: s.expr, guard: s.guard, viaPaths: s.viaPaths })),
    [{ expr: 'calcA', guard: 'flag', viaPaths: ['barrelA.ts'] }],
  );
  assert.deepEqual(candB.guards, ['flag']);
  assert.equal(candB.span.excerptMode, 'node_code');
  assert.equal(candB.contentHash, expectedB.contentHash);
  assert.deepEqual(candB.lines, expectedB.lines);

  // Order-independence with maxSitesPerEdge: 1 when unselected calcB is at siteIndex 0.
  const reportBRev = analyze(mkVariantB('legacy', false), mkVariantB('modern', false), meta);
  const resBRev = collectContext(reportBRev, {
    changedPaths: ['barrelA.ts'],
    maxSitesPerEdge: 1,
  });
  const candBRev = resBRev.candidates.find(
    (c) => c.nodeId === 'service.ts::run' && c.side === 'current',
  );
  assert.ok(candBRev);
  assert.deepEqual(
    candBRev.callSites.map((s) => ({ siteIndex: s.siteIndex, expr: s.expr, guard: s.guard })),
    [{ siteIndex: 1, expr: 'calcA', guard: '!(flag)' }],
  );
  assert.deepEqual(candBRev.guards, ['!(flag)']);

  // Modified unselected target (modern.ts::calc modified on current) with only barrelA.ts selected:
  // calcB at siteIndex 0 must still be filtered before maxSitesPerEdge (for both limit=1 and limit=8).
  const mkVariantBModifiedTarget = (barrelATarget, modernBody) =>
    new Map([
      ['legacy.ts', 'export function calc(x: number) { return x * 1.08; }'],
      ['modern.ts', `export function calc(x: number) { return ${modernBody}; }`],
      ['barrelA.ts', `export { calc } from './${barrelATarget}';`],
      ['barrelB.ts', "export { calc } from './modern';"],
      [
        'service.ts',
        [
          "import { calc as calcA } from './barrelA';",
          "import { calc as calcB } from './barrelB';",
          'export function run(x: number, flag: boolean) {',
          '  return flag ? calcB(x) : calcA(x);',
          '}',
        ].join('\n'),
      ],
    ]);
  const reportBModTarget = analyze(
    mkVariantBModifiedTarget('legacy', 'Math.round(x * 1.08 * 100) / 100'),
    mkVariantBModifiedTarget('modern', 'Math.round(x * 1.10 * 100) / 100'),
    meta,
  );
  assert.equal(reportBModTarget.nodes.find((n) => n.id === 'modern.ts::calc')?.state, 'modified');

  for (const limit of [1, 8]) {
    const resBMod = collectContext(reportBModTarget, {
      changedPaths: ['barrelA.ts'],
      maxSitesPerEdge: limit,
    });
    assertValidMissingDetails(resBMod);
    assert.equal(resBMod.summary.entries.product.discovered, 1);
    assert.equal(resBMod.summary.supporting.discovered, 2);

    const modCurCaller = resBMod.candidates.find(
      (c) => c.nodeId === 'service.ts::run' && c.side === 'current',
    );
    const modOldCaller = resBMod.candidates.find(
      (c) => c.nodeId === 'service.ts::run' && c.side === 'old',
    );
    assert.ok(modCurCaller && modOldCaller);
    assert.deepEqual(
      modCurCaller.callSites.map((s) => ({
        to: s.to,
        siteIndex: s.siteIndex,
        expr: s.expr,
        guard: s.guard,
        viaPaths: s.viaPaths,
      })),
      [
        {
          to: 'modern.ts::calc',
          siteIndex: 1,
          expr: 'calcA',
          guard: '!(flag)',
          viaPaths: ['barrelA.ts'],
        },
      ],
    );
    assert.deepEqual(modCurCaller.guards, ['!(flag)']);
    assert.deepEqual(
      modOldCaller.callSites.map((s) => ({
        to: s.to,
        siteIndex: s.siteIndex,
        expr: s.expr,
        guard: s.guard,
        viaPaths: s.viaPaths,
      })),
      [
        {
          to: 'legacy.ts::calc',
          siteIndex: 0,
          expr: 'calcA',
          guard: '!(flag)',
          viaPaths: ['barrelA.ts'],
        },
      ],
    );
    assert.deepEqual(modOldCaller.guards, ['!(flag)']);
    assert.ok(resBMod.candidates.some((c) => c.nodeId === 'modern.ts::calc' && c.side === 'current'));
    assert.ok(resBMod.candidates.some((c) => c.nodeId === 'legacy.ts::calc' && c.side === 'old'));
  }
});

test('Fail-closed when edgeSiteViaPaths has resolved=false or contextMeta is missing', () => {
  // 1. resolved: false drops site fail-closed with site_via_paths_unresolved.
  const rew = rewiredTarget();
  const unresolvedReport = structuredClone(rew.report);
  unresolvedReport.contextMeta.edgeSiteViaPaths.current[0].sites[0].resolved = false;
  const unresolvedRes = collectContext(unresolvedReport, { changedPaths: ['barrel.ts'] });
  assertValidMissingDetails(unresolvedRes);
  assert.equal(
    unresolvedRes.candidates.some((c) => c.nodeId === rew.callerId && c.side === 'current'),
    false,
  );
  assert.ok(
    unresolvedRes.provenanceIssues.some(
      (p) => p.code === 'site_via_paths_unresolved' && p.side === 'current' && p.siteIndex === 0,
    ),
  );

  // 2. Missing contextMeta on rewiredTarget fails closed with rewired_provenance_unavailable.
  const strippedRewired = structuredClone(rew.report);
  delete strippedRewired.contextMeta;
  const strippedRewRes = collectContext(strippedRewired, { changedPaths: ['barrel.ts'] });
  assertValidMissingDetails(strippedRewRes);
  assert.equal(strippedRewRes.candidates.length, 0);
  assert.ok(
    strippedRewRes.provenanceIssues.some((p) => p.code === 'rewired_provenance_unavailable'),
  );
  assert.ok(
    strippedRewRes.missing.some(
      (m) =>
        m.nodeId === rew.callerId &&
        m.missingDetail === 'skipped_by_analyzer' &&
        m.provenanceReason === 'rewired_provenance_unavailable',
    ),
  );

  // 3. Missing contextMeta on the 2-alias barrel report with excludedPaths fails closed.
  const mkTwoAlias = () =>
    new Map([
      ['pricing.ts', 'export function calc(x: number) { return x * 1.1; }'],
      ['barrelA.ts', "export { calc } from './pricing';"],
      ['barrelB.ts', "export { calc } from './pricing';"],
      [
        'service.ts',
        [
          "import { calc as calcA } from './barrelA';",
          "import { calc as calcB } from './barrelB';",
          'export function run(x: number, flag: boolean) { return flag ? calcA(x) : calcB(x); }',
        ].join('\n'),
      ],
    ]);
  const twoAliasReport = analyze(
    new Map([
      ...mkTwoAlias(),
      ['pricing.ts', 'export function calc(x: number) { return x * 1.08; }'],
    ]),
    mkTwoAlias(),
    meta,
  );
  const strippedTwoAlias = structuredClone(twoAliasReport);
  delete strippedTwoAlias.contextMeta;
  const strippedTwoAliasRes = collectContext(strippedTwoAlias, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
  });
  assertValidMissingDetails(strippedTwoAliasRes);
  assert.equal(strippedTwoAliasRes.candidates.length, 0);
  assert.ok(
    strippedTwoAliasRes.provenanceIssues.some((p) => p.code === 'rewired_provenance_unavailable'),
  );
  assert.ok(
    strippedTwoAliasRes.missing.some(
      (m) =>
        m.missingDetail === 'skipped_by_analyzer' &&
        m.provenanceReason === 'rewired_provenance_unavailable',
    ),
  );
});

test('R1 · mismatched site counts, extra metadata, and duplicate siteIndex drop the entire edge fail-closed', () => {
  const mkTwoAlias = (body) =>
    new Map([
      ['pricing.ts', `export function calc(x: number) { return ${body}; }`],
      ['barrelA.ts', "export { calc } from './pricing';"],
      ['barrelB.ts', "export { calc } from './pricing';"],
      [
        'service.ts',
        [
          "import { calc as calcA } from './barrelA';",
          "import { calc as calcB } from './barrelB';",
          'export function run(x: number, flag: boolean) { return flag ? calcA(x) : calcB(x); }',
        ].join('\n'),
      ],
    ]);
  const baseReport = analyze(mkTwoAlias('x * 1.08'), mkTwoAlias('x * 1.1'), meta);

  // Case 1: first site (calcA) removed from edge.current while metadata still has [0, 1].
  // Site B shifts to index 0 and must NOT inherit calcA's barrelA.ts provenance or guard.
  const shiftedReport = structuredClone(baseReport);
  const curEdge = shiftedReport.edges.find(
    (e) => e.from === 'service.ts::run' && e.to === 'pricing.ts::calc',
  );
  curEdge.current.shift();
  const shiftedRes = collectContext(shiftedReport, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
  });
  assert.equal(
    shiftedRes.candidates.some((c) => c.nodeId === 'service.ts::run' && c.side === 'current'),
    false,
  );
  assert.ok(
    shiftedRes.provenanceIssues.some(
      (p) => p.code === 'site_via_paths_unresolved' && p.side === 'current' && p.siteIndex === null,
    ),
  );

  // Case 2: extra metadata entry [0, 1, 2] when edge.current only has 2 sites.
  const extraMetaReport = structuredClone(baseReport);
  const curMeta = extraMetaReport.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === 'service.ts::run' && e.to === 'pricing.ts::calc',
  );
  curMeta.sites.push({ siteIndex: 2, viaPaths: ['barrelA.ts'], resolved: true });
  const extraRes = collectContext(extraMetaReport, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
  });
  assert.equal(
    extraRes.candidates.some((c) => c.nodeId === 'service.ts::run' && c.side === 'current'),
    false,
  );
  assert.ok(
    extraRes.provenanceIssues.some(
      (p) => p.code === 'site_via_paths_unresolved' && p.side === 'current',
    ),
  );

  // Case 3: duplicate siteIndex [0, 0] drops the entire edge on current fail-closed.
  const dupMetaReport = structuredClone(baseReport);
  const dupCurMeta = dupMetaReport.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === 'service.ts::run' && e.to === 'pricing.ts::calc',
  );
  dupCurMeta.sites[1].siteIndex = 0;
  const dupRes = collectContext(dupMetaReport, {
    changedPaths: ['pricing.ts'],
    excludedPaths: ['barrelB.ts'],
  });
  assert.equal(
    dupRes.candidates.some((c) => c.nodeId === 'service.ts::run' && c.side === 'current'),
    false,
  );
  assert.ok(
    dupRes.provenanceIssues.some(
      (p) => p.code === 'site_via_paths_unresolved' && p.side === 'current',
    ),
  );
});

test('R2 · multi-level diamond export * chain with dead branch and cycle runs in linear visits', () => {
  const levels = 20;
  const mkDiamond = (targetBody) => {
    const files = new Map([
      ['target.ts', `export function calc(x: number) { return ${targetBody}; }`],
      ['dead.ts', 'export function unused() { return 0; }'],
      ['d0.ts', "export * from './l1';\nexport * from './r1';"],
      ['service.ts', "import { calc } from './d0';\nexport function run(x: number) { return calc(x); }"],
    ]);
    for (let i = 1; i <= levels; i++) {
      const nextTarget = i === levels ? './target' : `./l${i + 1}';\nexport * from './r${i + 1}`;
      const dLines =
        i === levels
          ? ["export * from './target';"]
          : [`export * from './l${i + 1}';`, `export * from './r${i + 1}';`];
      if (i === 5) dLines.push("export * from './dead';");
      if (i === 3) dLines.push("export * from './d1';");
      files.set(`l${i}.ts`, `export * from './d${i}';`);
      files.set(`r${i}.ts`, `export * from './d${i}';`);
      files.set(`d${i}.ts`, dLines.join('\n'));
      void nextTarget;
    }
    return files;
  };

  const headFiles = mkDiamond('x * 1.1');
  const snap = indexSnapshot(headFiles);
  assert.ok(
    snap.wildcardVisits <= headFiles.size * 3,
    `Expected linear wildcard visits <= ${headFiles.size * 3}, got ${snap.wildcardVisits}`,
  );

  const report = analyze(mkDiamond('x * 1.08'), headFiles, meta);
  const curEdge = report.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === 'service.ts::run' && e.to === 'target.ts::calc',
  );
  assert.ok(curEdge);
  assert.equal(curEdge.sites.length, 1);
  assert.equal(curEdge.sites[0].resolved, true);
  assert.equal(curEdge.sites[0].viaPaths.includes('dead.ts'), false);
  assert.equal(curEdge.sites[0].viaPaths.includes('d0.ts'), true);
  for (let i = 1; i <= levels; i++) {
    assert.equal(curEdge.sites[0].viaPaths.includes(`l${i}.ts`), true);
    assert.equal(curEdge.sites[0].viaPaths.includes(`r${i}.ts`), true);
    assert.equal(curEdge.sites[0].viaPaths.includes(`d${i}.ts`), true);
  }
  assert.equal(curEdge.sites[0].viaPaths.length, 1 + levels * 3);
});

test('R3 · direct callees only, separate entry vs supporting counts, and non-leaking taskLinks', () => {
  const mkChain = (mult) =>
    new Map([
      ['deep.ts', 'export function deepHelper(x: number) { return x + 1; }'],
      ['helper.ts', "import { deepHelper } from './deep';\nexport function helper(x: number) { return deepHelper(x); }"],
      ['changed.ts', `import { helper } from './helper';\nexport function calc(x: number) { return helper(x) * ${mult}; }`],
      ['caller.ts', "import { calc } from './changed';\nexport function run(x: number) { return calc(x); }"],
    ]);
  const report = analyze(mkChain('1.08'), mkChain('1.10'), meta);
  const res = collectContext(report, {
    changedPaths: ['changed.ts'],
    task: '[REQ-01] Kiểm tra hàm tính toán [calc]',
  });
  assertValidMissingDetails(res);

  // Only caller (entry) and 1-hop helper (supporting) are collected; deepHelper is excluded from forward scope.
  assert.equal(res.summary.entries.product.discovered, 1);
  assert.equal(res.summary.supporting.discovered, 1);
  assert.equal(res.summary.supporting.byKind.callee, 1);
  assert.equal(res.summary.snippets.entrySnippets, 2);
  assert.equal(res.summary.snippets.supportingSnippets, 2);
  assert.deepEqual(
    res.entries.map((e) => e.entryId),
    ['caller.ts::run'],
  );
  assert.deepEqual(
    res.supporting.map((s) => s.nodeId),
    ['helper.ts::helper'],
  );
  assert.equal(
    res.candidates.some((c) => c.nodeId === 'deep.ts::deepHelper'),
    false,
  );
  assert.equal(res.summary.taskLinks.linked, 1);
  for (const c of res.candidates) {
    assert.deepEqual(c.requirementIds, ['REQ-01']);
    assert.ok(c.reasons.includes('task_criterion'));
  }

  // Task criterion naming an excluded symbol must never leak that symbol into taskLinks.
  const leak = leakAndExclusion();
  const leakTaskRes = collectContext(leak.report, {
    changedPaths: ['pricing.ts'],
    excludedPaths: leak.excludedPaths,
    task: '[REQ-01] Không dùng [secretCalc]\n[REQ-02] Giữ làm tròn [calculateTotal]',
  });
  const req1Link = leakTaskRes.taskLinks.find((t) => t.requirementId === 'REQ-01');
  const req2Link = leakTaskRes.taskLinks.find((t) => t.requirementId === 'REQ-02');
  assert.deepEqual(req1Link.matchedNodeIds, []);
  assert.deepEqual(req1Link.candidateSnippetIds, []);
  assert.deepEqual(req2Link.matchedNodeIds, ['pricing.ts::calculateTotal']);
  assert.equal(JSON.stringify(leakTaskRes.taskLinks).includes('secrets/internal.ts'), false);
  assert.equal(JSON.stringify(leakTaskRes.taskLinks).includes(CANARIES.excludedPath), false);
});

test('extractSideSource enforces closed MissingSourceDetail enum and strict side isolation', () => {
  assert.deepEqual(extractSideSource(null, 'current'), {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'not_in_report_nodes',
  });
  assert.deepEqual(extractSideSource({}, 'other'), {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'invalid_side',
  });
  assert.deepEqual(extractSideSource({ id: 'a::f', path: 'a.ts', current: { line: 1, code: ' ' } }, 'current'), {
    ok: false,
    reason: 'missing_source',
    missingDetail: 'inseparable_same_line',
  });
  assert.equal(contentHash('x').startsWith('sha256:'), true);
});
