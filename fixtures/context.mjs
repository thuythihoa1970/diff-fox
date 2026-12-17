import { createHash } from 'node:crypto';
import { analyze } from '../src/analyze.mjs';
import { CHUNK, packets } from '../src/ai.mjs';
import { callers, meta } from './review.mjs';

// Seven distinct leak canaries used across DF-501..DF-508 contract and isolation tests.
export const CANARIES = Object.freeze({
  excludedPath: 'CANARY_EXCLUDED_PATH_901',
  unapprovedCallerName: 'CANARY_UNAPPROVED_CALLER_NAME_902',
  unapprovedCallerBody: 'CANARY_UNAPPROVED_CALLER_BODY_903',
  privateNote: 'CANARY_PRIVATE_NOTE_904',
  mockKey: 'CANARY_MOCK_KEY_905',
  headRule: 'CANARY_HEAD_RULE_906',
  pairingToken: 'CANARY_PAIRING_TOKEN_907',
});

// Closed MissingSourceDetail enum shared between docs/context-v1.md, fixtures, and tests.
export const MISSING_SOURCE_DETAILS = Object.freeze([
  'not_in_report_nodes',
  'deleted_in_side',
  'inseparable_same_line',
  'skipped_by_analyzer',
  'invalid_side',
  'span_out_of_bounds',
]);

export function contentHash(text) {
  return 'sha256:' + createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

// Strict side-scoped extraction from report.nodes[i][side] without cross-side or whole-line fallback.
export function extractSideSource(reportNode, side) {
  if (side !== 'old' && side !== 'current') {
    return { ok: false, reason: 'missing_source', missingDetail: 'invalid_side' };
  }
  if (!reportNode) {
    return { ok: false, reason: 'missing_source', missingDetail: 'not_in_report_nodes' };
  }
  const sideNode = reportNode[side];
  if (!sideNode) {
    return {
      ok: false,
      reason: 'missing_source',
      missingDetail: reportNode.old || reportNode.current ? 'deleted_in_side' : 'not_in_report_nodes',
    };
  }
  if (
    typeof sideNode.code !== 'string' ||
    !sideNode.code.trim() ||
    !Number.isSafeInteger(sideNode.line) ||
    sideNode.line < 1
  ) {
    return { ok: false, reason: 'missing_source', missingDetail: 'inseparable_same_line' };
  }
  const normalized = sideNode.code.replace(/\r\n/g, '\n');
  const endLine = sideNode.line + normalized.split('\n').length - 1;
  return {
    ok: true,
    nodeId: reportNode.id,
    path: reportNode.path,
    side,
    line: sideNode.line,
    endLine,
    code: sideNode.code,
    contentHash: contentHash(sideNode.code),
  };
}

// Extract an exact 1-based inclusive line span from reportNode[side] with hash bound to that span.
export function extractSpanSource(reportNode, side, span = null) {
  const extracted = extractSideSource(reportNode, side);
  if (!extracted.ok) return extracted;
  const allLines = extracted.code.replace(/\r\n/g, '\n').split('\n');
  if (!span) {
    return {
      ...extracted,
      lines: allLines.map((text, idx) => [extracted.line + idx, text]),
    };
  }
  const { startLine, endLine } = span;
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < extracted.line ||
    endLine > extracted.endLine ||
    startLine > endLine
  ) {
    return { ok: false, reason: 'missing_source', missingDetail: 'span_out_of_bounds' };
  }
  const offsetStart = startLine - extracted.line;
  const count = endLine - startLine + 1;
  const slice = allLines.slice(offsetStart, offsetStart + count);
  const slicedCode = slice.join('\n');
  return {
    ok: true,
    nodeId: extracted.nodeId,
    path: extracted.path,
    side: extracted.side,
    line: startLine,
    endLine,
    code: slicedCode,
    lines: slice.map((text, idx) => [startLine + idx, text]),
    contentHash: contentHash(slicedCode),
  };
}

function hasAllIndexedLines(linePairs, expectedLines) {
  const byLine = new Map(linePairs);
  return expectedLines.every(([lineNo, text]) => byLine.get(lineNo) === text);
}

// Enforce consistent side provenance and two-side merge preconditions per context-v1.md.
function contextSideMatches(ctx, snippet, expectedHash, expectedEndLine) {
  const snippetNodeId = snippet.nodeId || snippet.id;
  const refs = ctx.sourceRefs;
  if (!Array.isArray(refs) || refs.length === 0) {
    return ctx.side === snippet.side;
  }
  if (refs.length === 1) {
    const ref = refs[0];
    if (ctx.side !== snippet.side || ref?.side !== snippet.side) return false;
    if (
      ref.snippetId &&
      ref.snippetId !== `${snippetNodeId}#${snippet.side}:L${snippet.line}-L${expectedEndLine}`
    ) {
      return false;
    }
    return true;
  }
  if (refs.length === 2) {
    if (snippet.rewired === true || ctx.rewired === true) return false;
    if (ctx.side !== 'both' && ctx.side !== snippet.side) return false;
    const refSides = new Set(refs.map((r) => r?.side));
    if (refSides.size !== 2 || !refSides.has('old') || !refSides.has('current')) return false;
    for (const ref of refs) {
      const expectedRefId = `${snippetNodeId}#${ref.side}:L${snippet.line}-L${expectedEndLine}`;
      if (ref.snippetId !== expectedRefId) return false;
    }
    const hashA = refs[0]?.contentHash;
    const hashB = refs[1]?.contentHash;
    return Boolean(hashA && hashA === hashB && hashA === expectedHash);
  }
  return false;
}

// Verify whether a side-scoped snippet is genuinely present in packet context or file entries.
export function snippetPresentInPackets(pkts, snippet) {
  if (!Array.isArray(pkts) || !snippet?.code || !Number.isSafeInteger(snippet.line)) return false;
  const expectedLines = snippet.code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((text, idx) => [snippet.line + idx, text]);
  const expectedEndLine = snippet.line + expectedLines.length - 1;
  const expectedHash = contentHash(snippet.code);
  const snippetNodeId = snippet.nodeId || snippet.id;

  // Match structured context items on exact nodeId, path, consistent side, span, and all line pairs.
  for (const pkt of pkts) {
    for (const ctx of pkt.context || []) {
      const ctxNodeId = ctx.nodeId || ctx.id;
      const spanMatches = ctx.span?.startLine === snippet.line && ctx.span?.endLine === expectedEndLine;
      if (
        ctxNodeId === snippetNodeId &&
        ctx.path === snippet.path &&
        contextSideMatches(ctx, snippet, expectedHash, expectedEndLine) &&
        spanMatches &&
        Array.isArray(ctx.lines) &&
        hasAllIndexedLines(ctx.lines, expectedLines)
      ) {
        return true;
      }
    }
  }

  // Fallback check against changed file slices across all packets for that path and side.
  const fileLines = [];
  for (const pkt of pkts) {
    for (const file of pkt.files || []) {
      if (file.path === snippet.path && Array.isArray(file[snippet.side])) {
        fileLines.push(...file[snippet.side]);
      }
    }
  }
  return fileLines.length > 0 && hasAllIndexedLines(fileLines, expectedLines);
}

// Compare ground-truth source lines of unchanged callers against each variant's own packets.
export function compareSourceVsPackets(
  reportA,
  reportB,
  task = reportA.metadata?.task || meta.task,
  options = {},
) {
  const pktsA = options.packetsA ?? packets(reportA, task);
  const pktsB = options.packetsB ?? packets(reportB, task);
  const payloadA = JSON.stringify(pktsA);
  const payloadB = JSON.stringify(pktsB);
  const packetPaths = (pkts) => [...new Set(pkts.flatMap((p) => p.files.map((f) => f.path)))];
  const callerSnippets = (report, pkts) =>
    report.nodes
      .filter((n) => n.state === 'same' && !n.test)
      .map((n) => {
        const cur = extractSideSource(n, 'current');
        const snippet = {
          id: n.id,
          nodeId: n.id,
          path: n.path,
          side: 'current',
          line: cur.ok ? cur.line : null,
          endLine: cur.ok ? cur.endLine : null,
          code: cur.ok ? cur.code : null,
        };
        return {
          ...snippet,
          presentInPackets: cur.ok
            ? snippetPresentInPackets(pkts, { ...snippet, rewired: Boolean(n.rewired) })
            : false,
        };
      });
  const missingInDirect = callerSnippets(reportA, pktsA).filter((s) => s.code && !s.presentInPackets);
  const missingInRounded = callerSnippets(reportB, pktsB).filter((s) => s.code && !s.presentInPackets);
  return {
    identicalPackets: payloadA === payloadB,
    packetCounts: { direct: pktsA.length, rounded: pktsB.length },
    packetPaths: { direct: packetPaths(pktsA), rounded: packetPaths(pktsB) },
    missingSnippets: {
      direct: missingInDirect,
      rounded: missingInRounded,
    },
  };
}

// 1. Multi-line pair with identical pricing.ts diff and distinct rounding in unchanged billing.ts.
export function roundingPair() {
  const pricingOld = [
    'export function calculateTotal(x: number): number {',
    '  const taxed = x * 1.08;',
    '  return Math.round(taxed * 100) / 100;',
    '}',
  ].join('\n');
  const pricingCurrent = [
    'export function calculateTotal(x: number): number {',
    '  const taxed = x * 1.08;',
    '  return taxed;',
    '}',
  ].join('\n');
  const mkBilling = (rounded) =>
    [
      "import { calculateTotal } from './pricing';",
      'export function renewPlan(x: number): number {',
      '  const raw = calculateTotal(x);',
      rounded ? '  return Math.round(raw * 100) / 100;' : '  return raw;',
      '}',
    ].join('\n');
  const task = 'Giữ làm tròn hai chữ số khi gia hạn gói.';
  const direct = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', mkBilling(false)],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', mkBilling(false)],
    ]),
    { ...meta, task },
  );
  const rounded = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', mkBilling(true)],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', mkBilling(true)],
    ]),
    { ...meta, task },
  );
  return { task, direct, rounded, comparison: compareSourceVsPackets(direct, rounded, task) };
}

// 2. Legacy 100-entry baseline fixture from fixtures/review.mjs.
export function wideCallers100() {
  return callers(100);
}

// 3. 99 identical product callers + 1 distinct outlier placed last (routes/route99.ts).
export function variant99Plus1() {
  const src = (after) => {
    const files = new Map([
      [
        'pricing.ts',
        'export function calculateTotal(x: number) { return ' +
          (after ? 'x * 1.08' : 'Math.round(x * 1.08 * 100) / 100') +
          '; }',
      ],
    ]);
    for (let i = 0; i < 100; i++) {
      const tag = String(i).padStart(2, '0');
      const isOutlier = i === 99;
      const body = isOutlier
        ? [
            "import { calculateTotal } from '../pricing';",
            'export function renewPlan99(x: number, vip = false) {',
            '  if (vip) return Math.round(calculateTotal(x) * 100) / 100;',
            '  return calculateTotal(x);',
            '}',
          ].join('\n')
        : [
            "import { calculateTotal } from '../pricing';",
            `export function renewPlan${tag}(x: number) {`,
            '  return calculateTotal(x);',
            '}',
          ].join('\n');
      files.set(`routes/route${tag}.ts`, body);
    }
    return files;
  };
  const task = 'Kiểm tra 99 luồng chuẩn và ngoại lệ VIP ở cuối danh sách.';
  const report = analyze(src(false), src(true), { ...meta, task });
  return {
    task,
    report,
    outlierId: 'routes/route99.ts::renewPlan99',
  };
}

// 4. Same-line getter/setter + P1 approval/side-invalidation & multi-span variants.
export function sameLineAccessors() {
  const pricingOld = 'export function calc(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calc(x: number) { return x * 1.08; }';
  const billingSource = [
    "import { calc } from './pricing';",
    'export class A { get price() { return calc(12); } set price(x: number) { calc(x); } }',
  ].join('\n');
  const task = 'Kiểm tra quyền duyệt tách biệt getter và setter trên cùng dòng.';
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

  // Variant A: getter body edited on the exact same line 2 -> contentHash changes.
  const editedBilling = [
    "import { calc } from './pricing';",
    'export class A { get price() { return calc(24); } set price(x: number) { calc(x); } }',
  ].join('\n');
  const editedCurrentGetter = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', billingSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', editedBilling],
    ]),
    { ...meta, task },
  );

  // Variant B: node exists only on current (old side is missing -> missing_source).
  const addedBilling = [
    "import { calc } from './pricing';",
    'export class A { get price() { return calc(12); } get bonus() { return calc(1); } }',
  ].join('\n');
  const addedOnlyCurrentNode = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', billingSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', addedBilling],
    ]),
    { ...meta, task },
  );

  // Variant C: single node on current with two distinct line spans (approve 1 of 2 spans).
  const multiSpanBilling = [
    "import { calc } from './pricing';",
    'export function renewPlan(x: number, vip = false): number {',
    '  const base = calc(x);',
    '  const regular = Math.round(base * 100) / 100;',
    '  if (vip) {',
    '    return calc(x * 0.9);',
    '  }',
    '  return regular;',
    '}',
  ].join('\n');
  const multiSpanReport = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', multiSpanBilling],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', multiSpanBilling],
    ]),
    { ...meta, task },
  );

  return {
    task,
    billingSource,
    getterId: 'billing.ts::A.price',
    setterId: 'billing.ts::A.price@2',
    report,
    editedCurrentGetter,
    addedOnlyCurrentNode,
    multiSpanNode: {
      nodeId: 'billing.ts::renewPlan',
      report: multiSpanReport,
      approvedSpan: { startLine: 3, endLine: 4 },
      omittedSpan: { startLine: 5, endLine: 7 },
    },
  };
}

// 5. Caller references a type in an unchanged file absent from report.nodes (missing_source).
export function missingCallerType() {
  const pricingOld = 'export function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calculateTotal(x: number) { return x * 1.08; }';
  const typesSource = 'export type Money = number;';
  const billingSource = [
    "import { calculateTotal } from './pricing';",
    "import type { Money } from './types';",
    'export function renewPlan(x: Money): Money { return calculateTotal(x); }',
  ].join('\n');
  const task = 'Kiểm tra tham chiếu kiểu Money khi tệp kiểu không đổi.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['types.ts', typesSource],
      ['billing.ts', billingSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['types.ts', typesSource],
      ['billing.ts', billingSource],
    ]),
    { ...meta, task },
  );
  // Intentional contract input with types.ts::Money absent from report.nodes.
  const reportWithOmittedType = {
    ...report,
    nodes: report.nodes.filter((n) => n.id !== 'types.ts::Money'),
  };
  return {
    task,
    targetTypeId: 'types.ts::Money',
    callerId: 'billing.ts::renewPlan',
    report,
    reportWithOmittedType,
  };
}

// 6. Duplicate symbol names in two different files plus an unrelated file with the same name.
export function duplicateNames() {
  const pricingOld = 'export function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calculateTotal(x: number) { return x * 1.08; }';
  const billingPlan =
    "import { calculateTotal } from '../pricing';\nexport function formatTotal(x: number) { return String(calculateTotal(x)); }";
  const cartPlan =
    "import { calculateTotal } from '../pricing';\nexport function formatTotal(x: number) { return 'USD ' + calculateTotal(x); }";
  const otherPlan = 'export function formatTotal(x: number) { return String(x); }';
  const task = 'Phân biệt hàm trùng tên ở hai tệp khác nhau.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing/plan.ts', billingPlan],
      ['cart/plan.ts', cartPlan],
      ['other/plan.ts', otherPlan],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing/plan.ts', billingPlan],
      ['cart/plan.ts', cartPlan],
      ['other/plan.ts', otherPlan],
    ]),
    { ...meta, task },
  );
  return { task, report };
}

// 7. Direct self-recursion and mutual recursion cycles calling a changed function.
export function callCycle() {
  const pricingOld = 'export function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calculateTotal(x: number) { return x * 1.08; }';
  const cycleSource = [
    "import { calculateTotal } from './pricing';",
    'export function selfLoop(n: number): number {',
    '  if (n <= 0) return calculateTotal(1);',
    '  return selfLoop(n - 1);',
    '}',
    'export function stepA(n: number): number {',
    '  if (n <= 0) return calculateTotal(2);',
    '  return stepB(n - 1);',
    '}',
    'export function stepB(n: number): number {',
    '  return stepA(n);',
    '}',
  ].join('\n');
  const task = 'Đồ thị có vòng gọi đệ quy không lặp vô hạn.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['cycle.ts', cycleSource],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['cycle.ts', cycleSource],
    ]),
    { ...meta, task },
  );
  return { task, report };
}

// 8. Indirect test caller chain of length >= 3 alongside product entry point.
export function indirectTest() {
  const pricingOld = 'export function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calculateTotal(x: number) { return x * 1.08; }';
  const billing =
    "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) { return calculateTotal(x); }";
  const helper =
    "import { renewPlan } from '../billing';\nexport function runHelper(x: number) { return renewPlan(x); }";
  const testFile =
    "import { runHelper } from './helpers';\nexport function testRenewal() { return runHelper(19.99); }";
  const task = 'Giữ điểm vào sản phẩm và tách đường test gián tiếp.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['billing.ts', billing],
      ['tests/helpers.ts', helper],
      ['tests/billing.test.ts', testFile],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['billing.ts', billing],
      ['tests/helpers.ts', helper],
      ['tests/billing.test.ts', testFile],
    ]),
    { ...meta, task },
  );
  return { task, report };
}

// 9. Leak-canary and path-exclusion fixture (all 7 CANARIES).
export function leakAndExclusion() {
  const pricingOld = 'export function calculateTotal(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const pricingCurrent = 'export function calculateTotal(x: number) { return x * 1.08; }';
  const privateCaller = [
    "import { calculateTotal } from '../pricing';",
    `export function ${CANARIES.unapprovedCallerName}(x: number) {`,
    `  const marker = '${CANARIES.unapprovedCallerBody}';`,
    '  return marker ? calculateTotal(x) : 0;',
    '}',
  ].join('\n');
  const secretInternal = [
    "import { calculateTotal } from '../pricing';",
    `export function secretCalc(x: number) { const k = '${CANARIES.excludedPath}'; return k ? calculateTotal(x) : 0; }`,
  ].join('\n');
  const vendorThirdParty =
    "import { calculateTotal } from '../pricing';\nexport function thirdParty(x: number) { return calculateTotal(x); }";
  const headRuleJson = JSON.stringify({ allowPaths: ['secrets/internal.ts'], note: CANARIES.headRule });
  const task = 'Chỉ gửi pricing.ts đã duyệt, không rò rỉ tệp loại trừ hay hàm chưa duyệt.';
  const report = analyze(
    new Map([
      ['pricing.ts', pricingOld],
      ['private/caller.ts', privateCaller],
      ['secrets/internal.ts', secretInternal],
      ['vendor/thirdparty.ts', vendorThirdParty],
      ['.difffox-rules.json', '{}'],
    ]),
    new Map([
      ['pricing.ts', pricingCurrent],
      ['private/caller.ts', privateCaller],
      ['secrets/internal.ts', secretInternal],
      ['vendor/thirdparty.ts', vendorThirdParty],
      ['.difffox-rules.json', headRuleJson],
    ]),
    { ...meta, task },
  );
  return {
    task,
    report,
    canaries: CANARIES,
    excludedPaths: ['secrets/internal.ts', 'vendor/thirdparty.ts', '.difffox-rules.json'],
    privateNotes: [CANARIES.privateNote],
    mockCredentials: { OPENAI_API_KEY: CANARIES.mockKey },
    pairingToken: CANARIES.pairingToken,
    headUntrustedRules: headRuleJson,
  };
}

// 10. Unicode UTF-16 vs UTF-8 units and exact slices() budget boundary cases.
export function unicodeAndBudget() {
  const unicodeLine = '// Kiểm tra làm tròn 🦊💰 価格計算';
  const unicodeUtf16 = unicodeLine.length;
  const unicodeUtf8 = Buffer.byteLength(unicodeLine, 'utf8');

  const budget = 200;
  const lineStr = (i, padLen) => `export const v${i} = "${'a'.repeat(padLen)}";`;
  const rowCost = (n, s) => JSON.stringify([n, s]).length + 1;
  const l1 = lineStr(1, 20);
  const l2 = lineStr(2, 20);
  const l3 = lineStr(3, 20);
  const c123 = rowCost(1, l1) + rowCost(2, l2) + rowCost(3, l3);
  const base4 = JSON.stringify([4, lineStr(4, 0)]).length + 1;
  const kExact = budget - c123 - base4;

  const fitText = [l1, l2, l3, lineStr(4, kExact)].join('\n');
  const overText = [l1, l2, l3, lineStr(4, kExact + 1)].join('\n');
  const singleLineText = `export const huge = "${'x'.repeat(CHUNK + 200)}";`;

  const task = 'Kiểm tra biên ký tự UTF-16, byte UTF-8 và giới hạn gói.';
  const mkFileReport = (path, current) => ({
    schema: 1,
    metadata: { ...meta, task },
    files: [{ path, old: '', current }],
    nodes: [],
    edges: [],
    impacts: [],
  });

  const unicodeReport = mkFileReport('unicode.ts', unicodeLine);
  const fitReport = mkFileReport('budget.ts', fitText);
  const overReport = mkFileReport('budget.ts', overText);
  const singleLineReport = mkFileReport('long.ts', singleLineText);

  return {
    task,
    budget,
    unicodeMultiByte: {
      line: unicodeLine,
      utf16Units: unicodeUtf16,
      utf8Bytes: unicodeUtf8,
      report: unicodeReport,
      packets: packets(unicodeReport, task, ['unicode.ts'], budget),
    },
    fitExact: {
      report: fitReport,
      utf16Units: fitText.length,
      utf8Bytes: Buffer.byteLength(fitText, 'utf8'),
      packets: packets(fitReport, task, ['budget.ts'], budget),
    },
    overByOneSplittable: {
      report: overReport,
      utf16Units: overText.length,
      utf8Bytes: Buffer.byteLength(overText, 'utf8'),
      packets: packets(overReport, task, ['budget.ts'], budget),
    },
    singleLineTooLong: {
      report: singleLineReport,
      utf16Units: singleLineText.length,
      utf8Bytes: Buffer.byteLength(singleLineText, 'utf8'),
      budget: CHUNK,
    },
  };
}

// 11. Deleted helper function still referenced by an unchanged caller.
export function deletedFunction() {
  const legacyOld = 'export function oldHelper(x: number) { return x * 1.08; }';
  const legacyCurrent = 'export function newHelper(x: number) { return x * 1.08; }';
  const billing =
    "import { oldHelper } from './legacy';\nexport function renewPlan(x: number) { return oldHelper(x); }";
  const task = 'Xử lý hàm bị xóa ở phiên bản hiện tại.';
  const report = analyze(
    new Map([
      ['legacy.ts', legacyOld],
      ['billing.ts', billing],
    ]),
    new Map([
      ['legacy.ts', legacyCurrent],
      ['billing.ts', billing],
    ]),
    { ...meta, task },
  );
  return { task, deletedNodeId: 'legacy.ts::oldHelper', report };
}

// 12. Unchanged caller rewired to a different implementation through barrel re-export.
export function rewiredTarget() {
  const legacy = 'export function calc(x: number) { return x * 1.08; }';
  const modern = 'export function calc(x: number) { return Math.round(x * 1.08 * 100) / 100; }';
  const service = "import { calc } from './barrel';\nexport function run(x: number) { return calc(x); }";
  const task = 'Phân biệt đường gọi đổi đích giữa hai phiên bản.';
  const report = analyze(
    new Map([
      ['legacy.ts', legacy],
      ['modern.ts', modern],
      ['barrel.ts', "export { calc } from './legacy';"],
      ['service.ts', service],
    ]),
    new Map([
      ['legacy.ts', legacy],
      ['modern.ts', modern],
      ['barrel.ts', "export { calc } from './modern';"],
      ['service.ts', service],
    ]),
    { ...meta, task },
  );
  return { task, callerId: 'service.ts::run', report };
}
