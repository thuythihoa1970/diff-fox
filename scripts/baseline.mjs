import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assess } from '../src/advice.mjs';
import { packets, parseReview } from '../src/ai.mjs';
import { callers, price, reviewed, wrongClaim } from '../fixtures/review.mjs';
import {
  callCycle,
  deletedFunction,
  duplicateNames,
  extractSideSource,
  indirectTest,
  leakAndExclusion,
  missingCallerType,
  rewiredTarget,
  roundingPair,
  sameLineAccessors,
  snippetPresentInPackets,
  unicodeAndBudget,
  variant99Plus1,
} from '../fixtures/context.mjs';

// Measure unique product entry name and body coverage across ALL packets (deduplicated by entryId).
export function measureWideCallerCoverage(report, pkts) {
  const productEntryIds = [...new Set(report.impacts.filter((i) => !i.test).map((i) => i.id))];
  const productSet = new Set(productEntryIds);
  const nodesById = new Map(report.nodes.map((n) => [n.id, n]));
  const idsByName = new Map();
  for (const entryId of productEntryIds) {
    const displayName = nodesById.get(entryId)?.name;
    if (!displayName) continue;
    if (!idsByName.has(displayName)) idsByName.set(displayName, []);
    idsByName.get(displayName).push(entryId);
  }

  const nameCoveredIds = new Set();
  const bodyCoveredIds = new Set();
  let callerRecordsInPackets = 0;

  for (const pkt of pkts) {
    for (const c of pkt.callers || []) {
      callerRecordsInPackets++;
      const explicitId = c.entryId || c.nodeId;
      if (explicitId && productSet.has(explicitId)) {
        nameCoveredIds.add(explicitId);
        continue;
      }
      const label = c.route?.[0];
      const matches = label ? idsByName.get(label) || [] : [];
      if (matches.length === 1) nameCoveredIds.add(matches[0]);
    }
    for (const ctx of pkt.context || []) {
      const ctxId = ctx.entryId || ctx.nodeId || ctx.id;
      if (ctxId && productSet.has(ctxId)) nameCoveredIds.add(ctxId);
    }
  }

  for (const entryId of productEntryIds) {
    const node = nodesById.get(entryId);
    if (!node) continue;
    const hasBody = ['current', 'old'].some((side) => {
      const extracted = extractSideSource(node, side);
      return (
        extracted.ok &&
        snippetPresentInPackets(pkts, {
          ...extracted,
          id: entryId,
          nodeId: entryId,
        })
      );
    });
    if (hasBody) bodyCoveredIds.add(entryId);
  }

  const discoveredProductEntries = productEntryIds.length;
  const uniqueCallerNamesInPacket = nameCoveredIds.size;
  const callerBodiesInPacket = bodyCoveredIds.size;
  return {
    discoveredProductEntries,
    callerRecordsInPacket: pkts[0]?.callers?.length ?? 0,
    callerRecordsInPackets,
    uniqueCallerNamesInPacket,
    callerBodiesInPacket,
    entriesMissingCallerName: discoveredProductEntries - uniqueCallerNamesInPacket,
    entriesMissingCallerBody: discoveredProductEntries - callerBodiesInPacket,
    silentlyOmittedEntries: discoveredProductEntries - uniqueCallerNamesInPacket,
  };
}

const packetSizesFor = (pkts) =>
  pkts.map((pkt) => {
    const json = JSON.stringify(pkt);
    return {
      part: pkt.part,
      chars: json.length,
      bytes: Buffer.byteLength(json, 'utf8'),
    };
  });

function diffValues(expected, actual, prefix = '') {
  if (Object.is(expected, actual)) return [];
  if (typeof expected !== typeof actual || expected === null || actual === null) {
    return [{ path: prefix || '$', expected, actual }];
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [{ path: prefix || '$', expected, actual }];
    }
    const diffs = [];
    const maxLen = Math.max(expected.length, actual.length);
    for (let i = 0; i < maxLen; i++) {
      diffs.push(...diffValues(expected[i], actual[i], `${prefix}[${i}]`));
    }
    return diffs;
  }
  if (typeof expected === 'object') {
    const diffs = [];
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const next = prefix ? `${prefix}.${key}` : key;
      diffs.push(...diffValues(expected[key], actual[key], next));
    }
    return diffs;
  }
  return [{ path: prefix || '$', expected, actual }];
}

// Compute live deterministic measurements directly from src/ and fixtures/ (never reads snapshots).
export function measureBaseline() {
  const report = price();
  const wide = callers(100);
  const directCallers = callers(1, false);
  const roundedCallers = callers(1, true);
  const plan = (m) => packets(m, m.metadata.task);
  const snapshot = (m) => {
    const { rows, review } = reviewed(m);
    return assess(m, rows, review).status;
  };

  const sampleReport = JSON.parse(readFileSync(new URL('../web/sample.json', import.meta.url), 'utf8'));
  const samplePkts = plan(sampleReport);
  const pricePkts = plan(report);
  const directCallersPkts = plan(directCallers);
  const roundedCallersPkts = plan(roundedCallers);
  const widePkts = plan(wide);

  const pair = roundingPair();
  const pairDirectPkts = plan(pair.direct);
  const pairRoundedPkts = plan(pair.rounded);
  const directBilling = pair.direct.nodes.find((n) => n.id === 'billing.ts::renewPlan');
  const roundedBilling = pair.rounded.nodes.find((n) => n.id === 'billing.ts::renewPlan');

  const v99 = variant99Plus1();
  const v99Pkts = plan(v99.report);
  const v99Payload = JSON.stringify(v99Pkts);

  const sla = sameLineAccessors();
  const slaGetter = sla.report.nodes.find((n) => n.id === sla.getterId);
  const slaSetter = sla.report.nodes.find((n) => n.id === sla.setterId);

  const mct = missingCallerType();
  const leak = leakAndExclusion();
  const leakPkts = packets(leak.report, leak.task, ['pricing.ts']);
  const uni = unicodeAndBudget();
  const dup = duplicateNames();
  const cyc = callCycle();
  const ind = indirectTest();
  const del = deletedFunction();
  const rew = rewiredTarget();

  const wideCoverage = measureWideCallerCoverage(wide, widePkts);

  return {
    missing: snapshot(report),
    unrelated: snapshot(price('0.80', [{ name: 'lint', status: 'passed' }])),
    intendedWithoutProof: snapshot(price('0.90')),
    citationAccepted: parseReview(
      JSON.stringify({ summary: 'Giảm giá', impact: 'Giá', findings: [wrongClaim] }),
      pricePkts[0],
    ).issues.length,
    indistinguishable: JSON.stringify(directCallersPkts) === JSON.stringify(roundedCallersPkts),
    routes: wide.impacts.length,
    checklist: reviewed(wide).rows.length,
    provided: wideCoverage.uniqueCallerNamesInPacket,
    packetSizes: {
      sample: packetSizesFor(samplePkts),
      price: packetSizesFor(pricePkts),
      callersDirect: packetSizesFor(directCallersPkts),
      callersRounded: packetSizesFor(roundedCallersPkts),
      roundingPairDirect: packetSizesFor(pairDirectPkts),
      roundingPairRounded: packetSizesFor(pairRoundedPkts),
      wide100: packetSizesFor(widePkts),
      variant99Plus1: packetSizesFor(v99Pkts),
    },
    roundingPair: {
      identicalPackets: pair.comparison.identicalPackets,
      packetCount: { direct: pairDirectPkts.length, rounded: pairRoundedPkts.length },
      changedPaths: pair.direct.files.map((f) => f.path),
      unchangedCallerPath: 'billing.ts',
      sourceDiffLines: {
        direct: extractSideSource(directBilling, 'current'),
        rounded: extractSideSource(roundedBilling, 'current'),
      },
      missingSnippets: pair.comparison.missingSnippets,
    },
    wide100: {
      discoveredProductEntries: wideCoverage.discoveredProductEntries,
      checklistRows: reviewed(wide).rows.length,
      callerRecordsPerFileCapV04: 20,
      callerRecordsPerPacketCapV04: 16,
      callerRecordsInPacket: wideCoverage.callerRecordsInPacket,
      callerRecordsInPackets: wideCoverage.callerRecordsInPackets,
      uniqueCallerNamesInPacket: wideCoverage.uniqueCallerNamesInPacket,
      callerBodiesInPacket: wideCoverage.callerBodiesInPacket,
      entriesMissingCallerName: wideCoverage.entriesMissingCallerName,
      entriesMissingCallerBody: wideCoverage.entriesMissingCallerBody,
      silentlyOmittedEntries: wideCoverage.silentlyOmittedEntries,
    },
    variant99Plus1: {
      totalEntries: v99.report.impacts.length,
      outlierId: v99.outlierId,
      outlierPresentInPacket: v99Payload.includes('renewPlan99'),
    },
    edgeCases: {
      sameLineAccessors: {
        getterId: slaGetter?.id ?? null,
        setterId: slaSetter?.id ?? null,
        sameLine: slaGetter?.current?.line === slaSetter?.current?.line,
        line: slaGetter?.current?.line ?? null,
        sameDisplayName: slaGetter?.name === slaSetter?.name,
      },
      missingCallerType: {
        callerPresent: mct.reportWithOmittedType.nodes.some((n) => n.id === mct.callerId),
        targetTypePresent: mct.reportWithOmittedType.nodes.some((n) => n.id === mct.targetTypeId),
      },
      duplicateNames: {
        impactIds: dup.report.impacts.map((i) => i.id),
      },
      callCycle: {
        impactIds: cyc.report.impacts.map((i) => i.id),
        edgeCount: cyc.report.edges.length,
      },
      indirectTest: {
        productEntries: ind.report.impacts.filter((i) => !i.test).length,
        testEntries: ind.report.impacts.filter((i) => i.test).length,
        maxTestDepth: Math.max(...ind.report.impacts.filter((i) => i.test).map((i) => i.current.length)),
      },
      leakUnapprovedCallerNameV04: JSON.stringify(leakPkts).includes(leak.canaries.unapprovedCallerName),
      unicodeMultiByte: {
        utf16Units: uni.unicodeMultiByte.utf16Units,
        utf8Bytes: uni.unicodeMultiByte.utf8Bytes,
        fitExactPackets: uni.fitExact.packets.length,
        overByOnePackets: uni.overByOneSplittable.packets.length,
      },
      deletedFunction: {
        nodeId: del.deletedNodeId,
        state: del.report.nodes.find((n) => n.id === del.deletedNodeId)?.state ?? null,
      },
      rewiredTarget: {
        callerId: rew.callerId,
        rewired: Boolean(rew.report.nodes.find((n) => n.id === rew.callerId)?.rewired),
        oldTarget: rew.report.impacts[0]?.old?.at(-1) ?? null,
        currentTarget: rew.report.impacts[0]?.current?.at(-1) ?? null,
      },
    },
  };
}

export function compareBaseline040(live = measureBaseline()) {
  const snapshot = JSON.parse(
    readFileSync(new URL('../fixtures/baseline-040.json', import.meta.url), 'utf8'),
  );
  const differences = diffValues(snapshot.baseline, live);
  return {
    match: differences.length === 0,
    differences,
    snapshotProvenance: snapshot.provenance,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  if (process.argv.includes('--compare-040')) {
    console.log(JSON.stringify(compareBaseline040(), null, 2));
  } else {
    console.log(JSON.stringify(measureBaseline(), null, 2));
  }
}
