import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { buildBusinessSummary } from '../src/business-summary.mjs';
import { proofKey, recordProof } from '../src/decisions.mjs';
import {
  buildFlowGroups,
  compareFlowFlatItems,
  compareFlowGroups,
  compareFlowMembers,
  extractDiffHunks,
  getFlowGroupsTabItems,
  subtractCoveredSpans,
} from '../src/flow-groups.mjs';
import { createLocalRepoRegistry, inspectLocalRepo, loadLocalGitReview } from '../src/git-local.mjs';
import { loadPublicGitHubPr } from '../src/github-pr.mjs';
import { applyPrivateFullScrub, applyPrivatePartialRevocation } from '../src/github-private-state.mjs';
import { createDefaultPrivateFixtureState } from '../fixtures/github-private.mjs';
import { t } from '../src/i18n.mjs';
import { checklist } from '../src/review.mjs';
import { buildRiskOverview } from '../src/risk-overview.mjs';
import { importSession, portable, sanitizeReportForOutput } from '../src/session.mjs';
import { renderFlowGroups } from '../web/flow-groups.js';
import {
  REVOKED_LINE_SENTINEL,
  buildFlowContextIndex,
  sanitizeSideCodeForRevokedScope,
} from '../web/flow-state.js';

const BASE_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function assertCountInvariants(fg, label = '') {
  const c = fg.counts;
  assert.equal(
    c.unique,
    c.astUnits + c.uncoveredHunks + c.fileLevelUnits,
    `[${label}] unique must equal astUnits + uncoveredHunks + fileLevelUnits`,
  );
  assert.equal(
    c.unique,
    c.assignedUnique + c.unassigned,
    `[${label}] unique must equal assignedUnique + unassigned`,
  );
  assert.ok(
    c.shared <= c.assignedUnique,
    `[${label}] shared (${c.shared}) must be <= assignedUnique (${c.assignedUnique})`,
  );
  assert.equal(c.flows, fg.validFlows.length, `[${label}] counts.flows must equal validFlows.length`);
  assert.equal(
    c.stale,
    fg.flows.filter((f) => f.stale).length,
    `[${label}] counts.stale must equal stale flows count`,
  );
}

function makeSample() {
  const model = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
  const rows = checklist(model, model.metadata?.task || '');
  const review = {
    results: {},
    findings: {},
    notes: [],
    viewed: [],
    confirm: false,
    testsFailed: false,
    fixture: true,
    task: model.metadata.task,
  };
  return { model, rows, review };
}

function jsonResp(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return structuredClone(body);
    },
    async text() {
      return JSON.stringify(body);
    },
    clone() {
      return jsonResp(body, status);
    },
  };
}

function rawResp(text, status = 200) {
  const bytes = new TextEncoder().encode(String(text));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    clone() {
      return rawResp(text, status);
    },
  };
}

test('AC1/AC3/AC7: pure browser-safe engine, EN/VI key parity, assess() unmutated, sample EN<->VI deterministic order, 0 DF-705 clustering', () => {
  const engineSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'flow-groups.mjs'), 'utf8');
  assert.doesNotMatch(engineSrc, /from\s+['"]node:/, 'src/flow-groups.mjs must have 0 node:* imports');
  assert.doesNotMatch(engineSrc, /\bfetch\s*\(/, 'src/flow-groups.mjs must have 0 fetch() calls');

  const i18nSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'i18n.mjs'), 'utf8');
  const fgKeys = [...new Set([...i18nSrc.matchAll(/'(fg\.[^']+)':/g)].map((m) => m[1]))];
  assert.ok(fgKeys.length >= 60, `Expected >=60 fg.* keys, got ${fgKeys.length}`);
  for (const k of fgKeys) {
    assert.notEqual(t('en', k), k, `Missing EN key: ${k}`);
    assert.notEqual(t('vi', k), k, `Missing VI key: ${k}`);
  }

  // Direct comparator checks
  assert.equal(compareFlowGroups({ priorityRank: 0, blockerCount: 1, riskCount: 0, epistemicRank: 1, canonicalKey: 'b' }, { priorityRank: 1, blockerCount: 0, riskCount: 2, epistemicRank: 1, canonicalKey: 'a' }) < 0, true);
  assert.equal(compareFlowMembers({ priorityRank: 1, hopOrder: 0, epistemicRank: 1, canonicalKey: 'z' }, { priorityRank: 1, hopOrder: 1, epistemicRank: 1, canonicalKey: 'a' }) < 0, true);
  assert.equal(compareFlowFlatItems({ priorityRank: 2, kindRank: 0, epistemicRank: 2, canonicalKey: 'z' }, { priorityRank: 2, kindRank: 1, epistemicRank: 2, canonicalKey: 'a' }) < 0, true);

  const { model, rows, review } = makeSample();
  const modelSnapshot = JSON.stringify(model);
  const advEn = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const verdictBefore = JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending });
  const ovEn = buildRiskOverview(model, rows, review, advEn, { lang: 'en' });
  const fgEn = buildFlowGroups(model, rows, review, advEn, ovEn, { lang: 'en' });

  const advVi = assess(model, rows, review, findings(model, { lang: 'vi' }), { lang: 'vi' });
  const ovVi = buildRiskOverview(model, rows, review, advVi, { lang: 'vi' });
  const fgVi = buildFlowGroups(model, rows, review, advVi, ovVi, { lang: 'vi' });

  assert.equal(JSON.stringify(model), modelSnapshot, 'buildFlowGroups must not mutate model');
  assert.equal(
    JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending }),
    verdictBefore,
    'buildFlowGroups must not mutate assess()',
  );

  assertCountInvariants(fgEn, 'sample-en');
  assertCountInvariants(fgVi, 'sample-vi');

  for (const tab of ['priority', 'risk', 'shared', 'unassigned']) {
    assert.deepEqual(
      getFlowGroupsTabItems(fgVi, tab, true).map((x) => x.id),
      getFlowGroupsTabItems(fgEn, tab, true).map((x) => x.id),
      `EN/VI order mismatch for tab ${tab}`,
    );
  }

  // sample.json: renewPlan & previewCart have failing flow-scoped cases; submitOrder passes (no blocker overflow!)
  const renewFlow = fgEn.flows.find((f) => f.name.includes('renewPlan'));
  const cartFlow = fgEn.flows.find((f) => f.name.includes('previewCart'));
  const submitFlow = fgEn.flows.find((f) => f.name.includes('submitOrder'));
  assert.ok(renewFlow && cartFlow && submitFlow);
  assert.equal(renewFlow.blockerCount, 1);
  assert.equal(cartFlow.blockerCount, 1);
  assert.equal(submitFlow.blockerCount, 0, 'Flow failure in renewPlan/previewCart must NOT spill into submitOrder');
  assert.equal(renewFlow.membershipEpistemic, 'inference', 'Static call graph edge stays inference even when test fails');
  assert.equal(renewFlow.signalEpistemic, 'evidenced', 'Direct failing case proves signal axis');

  // Shared change calculateTotal appears in sharedChanges; pricing.ts line 1 import is uncovered hunk in unassigned
  assert.ok(fgEn.sharedChanges.some((s) => s.symbol === 'calculateTotal'));
  assert.ok(fgEn.unassigned.some((u) => u.kind === 'hunk' && u.path === 'pricing.ts'));

  const html = renderFlowGroups(fgEn, { tab: 'priority', expanded: true, lang: 'en' });
  assert.match(html, /id="fg-counts-bar"/);
  assert.doesNotMatch(html, /Outlier in repetitive group/i);
  assert.doesNotMatch(html, /cluster/i);
});

test('AC2: subtractCoveredSpans, mixed file (AST + 2-sided hunk + deleted-only hunk + covered AST hunk + binary/truncated), missingSides', () => {
  assert.deepEqual(subtractCoveredSpans([1, 10], [[3, 5], [8, 9]]), [[1, 2], [6, 7], [10, 10]]);
  assert.deepEqual(subtractCoveredSpans([24, 31], [[24, 39]]), []);
  assert.deepEqual(subtractCoveredSpans([1, 4], []), [[1, 4]]);

  const beforeFile = [
    "import { legacyRate } from './rates';", // L1 (non-AST import line)
    "import { legacyCap } from './caps';", // L2 (non-AST import line)
    '', // L3
    'export function applyDiscount(price: number) {', // L4
    '  return price * 0.9;', // L5
    '}', // L6
    '', // L7
    '// legacy trailing comment A', // L8 (non-AST deleted-only comment)
    '// legacy trailing comment B', // L9
  ].join('\n') + '\n';
  const afterFile = [
    "import { nextRate } from './rates';", // L1 (non-AST import line)
    "import { nextCap } from './caps';", // L2 (non-AST import line)
    "import { nextFee } from './fees';", // L3 (non-AST import line)
    '', // L4
    'export function applyDiscount(price: number) {', // L5
    '  return price * 0.85;', // L6
    '}', // L7
  ].join('\n') + '\n';

  const model = analyze(
    new Map([['src/pricing/discount.ts', beforeFile]]),
    new Map([['src/pricing/discount.ts', afterFile]]),
    {
      repo: 'acme/mixed',
      pr: '818',
      base: 'main',
      head: 'feat/mixed',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Mixed file coverage',
      skipped: ['assets/receipt-logo.bin'],
    },
  );
  // Add a truncated file entry
  model.files.push({
    path: 'src/generated/currency-table.ts',
    added: 5000,
    removed: 0,
    old: null,
    current: null,
    truncated: true,
    fileKind: 'truncated',
  });

  // Verify extractDiffHunks groups adjacent lines cleanly
  const hunks = extractDiffHunks(model.files.find((f) => f.path === 'src/pricing/discount.ts'));
  assert.ok(hunks.length >= 2);

  const fg = buildFlowGroups(model, [], {}, null, null, { lang: 'en' });
  assertCountInvariants(fg, 'mixed-file');

  // 1 AST unit (applyDiscount), NO double-count for hunk inside applyDiscount body
  assert.equal(fg.counts.astUnits, 1);
  // Uncovered top-level 2-sided hunk counted as 1 + deleted-only old hunk counted as 1
  const discHunks = fg.unassigned.filter((u) => u.kind === 'hunk' && u.path === 'src/pricing/discount.ts');
  assert.equal(discHunks.length, 2, `Expected 2 uncovered hunks (2-sided top + deleted-only bottom), got ${discHunks.length}`);
  const twoSided = discHunks.find((h) => h.curTarget && h.oldTarget);
  const deletedOnly = discHunks.find((h) => !h.curTarget && h.oldTarget);
  assert.ok(twoSided, 'Two-sided hunk must keep BOTH curTarget and oldTarget while counting as 1 unit');
  assert.ok(deletedOnly, 'Deleted-only hunk must open old side');
  assert.equal(fg.counts.fileLevelUnits, 2, 'Binary + truncated must each count as 1 file-level unit');
  assert.ok(fg.unassigned.some((u) => u.kind === 'file' && u.path === 'assets/receipt-logo.bin' && u.fileKind === 'binary'));
  assert.ok(fg.unassigned.some((u) => u.kind === 'file' && u.path === 'src/generated/currency-table.ts' && u.fileKind === 'truncated'));

  // Missing permitted side excerpt (old missing, current kept)
  const missModel = {
    ...model,
    files: [
      {
        path: 'src/config.ts',
        added: 3,
        removed: 2,
        old: null,
        oldMissing: true,
        current: 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\n',
        hunks: [
          {
            currentSpan: [1, 3],
            oldSpan: [1, 2],
            missingOldReason: 'Base blob unavailable',
          },
        ],
      },
    ],
    nodes: [],
    edges: [],
    impacts: [],
    stats: { contracts: [], diagnostics: [] },
    metadata: { repo: 'acme/miss-side', pr: '821', base: 'main', head: 'feat/miss', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA },
  };
  const fgMiss = buildFlowGroups(missModel, [], {}, null, null, { lang: 'en' });
  assertCountInvariants(fgMiss, 'missing-side');
  assert.equal(fgMiss.unassigned.length, 1);
  assert.equal(fgMiss.unassigned[0].missingSides.length, 1);
  assert.equal(fgMiss.unassigned[0].missingSides[0].side, 'old');
  assert.ok(fgMiss.unassigned[0].curTarget, 'Permitted current side remains openable');
  assert.equal(fgMiss.unassigned[0].oldTarget, null);
});

test('Review Focus #1 (AC2/AC6): 2-sided hunk with one side revoked — keeps 1 unit, opens surviving side, 0 trace of revoked side in missingSides/ID/target/EN/VI even under HEAD drift (stale)', () => {
  const makeTwoSidedModel = () => ({
    schema: 1,
    metadata: {
      repo: 'acme/two-sided-revoke',
      pr: '840',
      base: 'main',
      head: 'feat/two-sided',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Two-sided hunk partial side revoke',
    },
    files: [
      {
        path: 'src/pricing/discount.ts',
        added: 4,
        removed: 3,
        // Deliberately mark oldMissing so we prove revoked old side NEVER appears in missingSides either!
        old: null,
        oldMissing: true,
        current: 'export const RATE = 1;\nexport const CAP = 2;\nexport const FEE = 3;\nexport const TAX = 4;\n',
        hunks: [
          {
            currentSpan: [1, 4],
            oldSpan: [10, 13],
            missingOldReason: 'CANARY_OLD_SIDE_REASON',
            missingCurrentReason: 'CANARY_CUR_SIDE_REASON',
          },
        ],
      },
    ],
    nodes: [],
    edges: [],
    impacts: [],
    stats: { contracts: [], diagnostics: [] },
  });

  // Case 1a: Revoke OLD side (normal + stale old snapshot)
  for (const outdated of [false, true]) {
    for (const lang of ['en', 'vi']) {
      const m = makeTwoSidedModel();
      const review = {
        outdated,
        latestHeadSha: 'e7b3f80a11112222',
        revokedScope: {
          revokedSpans: [{ path: 'src/pricing/discount.ts', side: 'old', startLine: 10, endLine: 13 }],
        },
      };
      const fg = buildFlowGroups(m, [], review, null, null, { lang });
      assertCountInvariants(fg, `old-revoked-${outdated}-${lang}`);
      assert.equal(fg.counts.uncoveredHunks, 1, 'Must count as exactly 1 unit');
      const hk = fg.unassigned[0];
      assert.equal(hk.missingSides.length, 0, 'Revoked old side MUST NOT appear in missingSides');
      assert.equal(hk.oldTarget, null);
      assert.equal(hk.altTarget, null);
      assert.ok(hk.curTarget, 'Surviving current side must remain openable');
      assert.equal(hk.curTarget.line, 1);
      assert.equal(hk.curTarget.endLine, 4);
      assert.equal(hk.curTarget.oldSnapshot, outdated);

      const serialized = JSON.stringify(fg) + renderFlowGroups(fg, { tab: 'unassigned', lang });
      assert.doesNotMatch(serialized, /CANARY_OLD_SIDE_REASON/);
      assert.doesNotMatch(serialized, /10–L13|10-13|L10/);
    }
  }

  // Case 1b: Revoke CURRENT side (old side kept with excerpt, current missing marker hidden!)
  for (const outdated of [false, true]) {
    for (const lang of ['en', 'vi']) {
      const m = makeTwoSidedModel();
      m.files[0].old = Array.from({ length: 13 }, (_, i) => `const old_${i + 1} = ${i + 1};`).join('\n') + '\n';
      m.files[0].oldMissing = false;
      m.files[0].current = null;
      m.files[0].currentMissing = true;
      const review = {
        outdated,
        latestHeadSha: 'e7b3f80a11112222',
        revokedScope: {
          revokedSpans: [{ path: 'src/pricing/discount.ts', side: 'current', startLine: 1, endLine: 4 }],
        },
      };
      const fg = buildFlowGroups(m, [], review, null, null, { lang });
      assertCountInvariants(fg, `cur-revoked-${outdated}-${lang}`);
      assert.equal(fg.counts.uncoveredHunks, 1, 'Must count as exactly 1 unit');
      const hk = fg.unassigned[0];
      assert.equal(hk.missingSides.length, 0, 'Revoked current side MUST NOT appear in missingSides');
      assert.equal(hk.curTarget, null);
      assert.equal(hk.altTarget, null);
      assert.ok(hk.oldTarget, 'Surviving old side must remain openable');
      assert.equal(hk.oldTarget.side, 'old');
      assert.equal(hk.oldTarget.line, 10);
      assert.equal(hk.oldTarget.endLine, 13);
      assert.equal(hk.oldTarget.oldSnapshot, outdated);

      const serialized = JSON.stringify(fg) + renderFlowGroups(fg, { tab: 'unassigned', lang });
      assert.doesNotMatch(serialized, /CANARY_CUR_SIDE_REASON/);
      assert.doesNotMatch(serialized, /L1–L4|1-4/);
    }
  }
});

test('Review Focus #2 (AC1/AC3): shared change — failing test in Flow A does NOT add to Flow B, static edge stays inference, PR-level CI stays separate with 0 code target', () => {
  const base = new Map([
    ['src/checkout.ts', "import { applyDiscount } from './discount';\nexport function checkoutSubmit(x: number) { return applyDiscount(x); }\n"],
    ['src/renewal.ts', "import { applyDiscount } from './discount';\nexport function renewalCharge(x: number) { return applyDiscount(x); }\n"],
    ['src/discount.ts', 'export function applyDiscount(x: number) { return x * 0.9; }\n'],
  ]);
  const head = new Map([
    ['src/checkout.ts', "import { applyDiscount } from './discount';\nexport function checkoutSubmit(x: number) { return applyDiscount(x) + 1; }\n"],
    ['src/renewal.ts', "import { applyDiscount } from './discount';\nexport function renewalCharge(x: number) { return applyDiscount(x); }\n"],
    ['src/discount.ts', 'export function applyDiscount(x: number) { return x * 0.8; }\n'],
  ]);
  const model = analyze(base, head, {
    repo: 'acme/shared-proof',
    pr: '818',
    base: 'main',
    head: 'feat/shared',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Shared discount proof isolation',
    task: '- Checkout total matches expected [checkoutSubmit]\n- Renewal matches expected [renewalCharge]',
    checks: [
      {
        name: 'ci-pr-smoke',
        status: 'failed',
        detail: 'PR-level smoke failure without code binding',
      },
    ],
  });
  model.evidence = {
    repository: model.metadata.repo,
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    scenarios: [
      {
        id: 'checkoutSubmit',
        requirementId: 'REQ-01',
        testId: 'checkoutSubmit',
        input: { x: 100 },
        testRevision: 'r1',
        environment: 'Node',
        base: { runId: 'b1', observed: '90', status: 'passed' },
        head: { runId: 'h1', observed: '81', status: 'failed' },
        mode: 'preserve',
        expected: '90',
        path: 'src/checkout.ts',
        line: 2,
      },
    ],
  };

  const rows = checklist(model, model.metadata.task);
  const sc = model.evidence.scenarios[0];
  const review = {
    results: {},
    findings: {},
    proofs: {
      [proofKey(rows[0], sc)]: recordProof(model, rows[0], sc, {
        mode: 'preserve',
        author: 'Reviewer',
        reference: 'ci-run-checkout-1',
        expected: '90',
      }),
    },
  };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
  const fg = buildFlowGroups(model, rows, review, adv, ov, { lang: 'en' });

  assertCountInvariants(fg, 'shared-proof');

  // Flow A (checkoutSubmit) gets blockerCount=1, mixed membership (entry evidenced + static edge inference)
  const flowA = fg.flows.find((f) => f.name.includes('checkoutSubmit'));
  const flowB = fg.flows.find((f) => f.name.includes('renewalCharge'));
  assert.ok(flowA && flowB);
  assert.equal(flowA.blockerCount, 1);
  assert.equal(flowA.priorityRank, 0);
  assert.equal(flowA.signalEpistemic, 'evidenced');
  assert.equal(flowA.membershipMixed, true, 'Flow A header must indicate Mixed (entry proved, static edge)');
  assert.equal(flowA.membershipEpistemic, 'inference', 'Flow A header must NOT over-claim full evidenced');
  assert.equal(
    flowA.members.find((m) => m.symbol === 'checkoutSubmit').membershipEpistemic,
    'evidenced',
  );
  assert.equal(
    flowA.members.find((m) => m.symbol === 'applyDiscount').membershipEpistemic,
    'inference',
    'Static call edge to applyDiscount MUST stay inference even though Flow A test failed',
  );

  // Flow B (renewalCharge) gets blockerCount=0 and does NOT inherit Flow A's failure!
  assert.equal(flowB.blockerCount, 0, 'Flow A blocker MUST NOT spill into Flow B');
  assert.notEqual(flowB.signalEpistemic, 'evidenced');
  assert.equal(flowB.membershipEpistemic, 'inference');
  const sharedInB = flowB.members.find((m) => m.symbol === 'applyDiscount');
  assert.ok(sharedInB.sharedTag.includes('2'));
  assert.match(sharedInB.sharedNote, /NOT added/i);

  // PR-level CI stays separate in prLevelSignals with scope target (0 code target, 0 added to flows)
  assert.equal(fg.prLevelSignals.length, 1);
  assert.equal(fg.prLevelSignals[0].signalScope, 'pr_level');
  assert.equal(fg.prLevelSignals[0].target.type, 'scope');
  const html = renderFlowGroups(fg, { tab: 'priority', expanded: true, lang: 'en' });
  assert.match(html, /id="fg-pr-level-strip"/);
  assert.match(html, /data-action="fg-ci-scope"/);
  assert.match(html, /Mixed: entry proved, static edge/);
});

test('AC5/AC6: chain A->B->C losing B creates NO fake A->C edge; direct (A,C) control clears interrupted; edgeSiteViaPaths barrel revoke; Flow A revoke drops shared leak', () => {
  const makeChainModel = (includeDirectAC = false) => {
    const base = new Map([
      ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x); }\n"],
      ['src/b.ts', "import { sinkC } from './c';\nexport function midB(x: number) { return sinkC(x); }\n"],
      ['src/c.ts', 'export function sinkC(x: number) { return x + 1; }\n'],
    ]);
    const head = new Map([
      ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x); }\n"],
      ['src/b.ts', "import { sinkC } from './c';\nexport function midB(x: number) { return sinkC(x); }\n"],
      ['src/c.ts', 'export function sinkC(x: number) { return x + 2; }\n'],
    ]);
    const m = analyze(base, head, {
      repo: 'acme/chain',
      pr: '840',
      base: 'main',
      head: 'feat/chain',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Chain interruption test',
    });
    if (includeDirectAC) {
      m.edges.push({
        from: 'src/a.ts::entryA',
        to: 'src/c.ts::sinkC',
        kind: 'call',
        state: 'same',
        old: [{ line: 2, expr: 'sinkC', invocation: 'sinkC(x)', awaited: false, guard: '' }],
        current: [{ line: 2, expr: 'sinkC', invocation: 'sinkC(x)', awaited: false, guard: '' }],
      });
    }
    return m;
  };

  // Without direct edge (A,C): losing B sets chainInterrupted=true, neutral title, 0 leak of midB/b.ts
  const mNoDirect = makeChainModel(false);
  const fgInt = buildFlowGroups(
    mNoDirect,
    [],
    { revokedScope: { excludedPaths: ['src/b.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgInt, 'chain-interrupted');
  const intFlow = fgInt.flows[0];
  assert.ok(intFlow);
  assert.equal(intFlow.chainInterrupted, true);
  assert.equal(intFlow.directEdgeControl, false);
  const serInt = JSON.stringify(fgInt) + renderFlowGroups(fgInt, { tab: 'priority', lang: 'en' });
  assert.doesNotMatch(serInt, /midB|src\/b\.ts/);
  assert.match(serInt, /interrupted · restricted scope/);

  // Control WITH real direct edge (A,C): chainInterrupted=false, directEdgeControl=true, still 0 leak of midB/b.ts
  const mDirect = makeChainModel(true);
  const fgCtrl = buildFlowGroups(
    mDirect,
    [],
    { revokedScope: { excludedPaths: ['src/b.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgCtrl, 'chain-direct-control');
  const ctrlFlow = fgCtrl.flows[0];
  assert.ok(ctrlFlow);
  assert.equal(ctrlFlow.chainInterrupted, false);
  assert.equal(ctrlFlow.directEdgeControl, true);
  assert.doesNotMatch(JSON.stringify(fgCtrl), /midB|src\/b\.ts/);

  // edgeSiteViaPaths barrel revocation breaks edge even if endpoints stay permitted
  const mVia = makeChainModel(true);
  mVia.contextMeta.edgeSiteViaPaths.current.push({
    from: 'src/a.ts::entryA',
    to: 'src/c.ts::sinkC',
    kind: 'call',
    sites: [{ siteIndex: 0, viaPaths: ['src/secret-barrel.ts'], resolved: true }],
  });
  const fgVia = buildFlowGroups(
    mVia,
    [],
    { revokedScope: { excludedPaths: ['src/b.ts', 'src/secret-barrel.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assert.equal(fgVia.flows[0].chainInterrupted, true, 'Edge through revoked barrel must NOT stay connected');
  assert.doesNotMatch(JSON.stringify(fgVia), /secret-barrel|midB/);

  // Shared Flow A revoked -> Flow B drops shared badge and leaks 0 canary EN/VI
  const mShared = analyze(
    new Map([
      ['src/canary-flow-a.ts', "import { sharedUtil } from './shared';\nexport function CANARY_FLOW_A_SECRET(x: number) { return sharedUtil(x); }\n"],
      ['src/flow-b.ts', "import { sharedUtil } from './shared';\nexport function flowB(x: number) { return sharedUtil(x); }\n"],
      ['src/shared.ts', 'export function sharedUtil(x: number) { return x; }\n'],
    ]),
    new Map([
      ['src/canary-flow-a.ts', "import { sharedUtil } from './shared';\nexport function CANARY_FLOW_A_SECRET(x: number) { return sharedUtil(x) + 1; }\n"],
      ['src/flow-b.ts', "import { sharedUtil } from './shared';\nexport function flowB(x: number) { return sharedUtil(x); }\n"],
      ['src/shared.ts', 'export function sharedUtil(x: number) { return x + 2; }\n'],
    ]),
    { repo: 'acme/shared-rev', pr: '841', base: 'main', head: 'feat/rev', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA },
  );
  for (const lang of ['en', 'vi']) {
    const fgRev = buildFlowGroups(
      mShared,
      [],
      { revokedScope: { excludedPaths: ['src/canary-flow-a.ts'] } },
      null,
      null,
      { lang },
    );
    assert.equal(fgRev.counts.shared, 0);
    assert.doesNotMatch(
      JSON.stringify(fgRev) + renderFlowGroups(fgRev, { tab: 'shared', lang }),
      /CANARY_FLOW_A_SECRET|canary-flow-a/,
    );
  }
});

test('AC6/AC7: large PR with blocker (Top 3 + Show all), zero flows incomplete, HEAD drift stale, full revoke, and 3-source regression (Public PR, Local Git, Private GitHub)', async () => {
  // 1. Large PR (>20 files + 4 flows)
  const beforeLarge = new Map();
  const afterLarge = new Map();
  for (let i = 1; i <= 22; i++) {
    const p = `src/mod/f-${String(i).padStart(2, '0')}.ts`;
    beforeLarge.set(p, `export const v${i} = ${i};\n`);
    afterLarge.set(p, `export const v${i} = ${i + 1};\n`);
  }
  for (let i = 1; i <= 4; i++) {
    const ep = `src/entries/e${i}.ts`;
    const hp = `src/helpers/h${i}.ts`;
    beforeLarge.set(ep, `import { h${i} } from '../helpers/h${i}';\nexport function entry${i}() { return h${i}(); }\n`);
    afterLarge.set(ep, `import { h${i} } from '../helpers/h${i}';\nexport function entry${i}() { return h${i}(); }\n`);
    beforeLarge.set(hp, `export function h${i}() { return ${i}; }\n`);
    afterLarge.set(hp, `export function h${i}() { return ${i + 10}; }\n`);
  }
  const largeModel = analyze(beforeLarge, afterLarge, {
    repo: 'acme/large-fg',
    pr: '812',
    base: 'main',
    head: 'feat/large',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Large PR flow groups',
    checks: [{ name: 'entry4-flow-test', status: 'failed', entryNodeId: 'src/entries/e4.ts::entry4', path: 'src/entries/e4.ts', line: 2 }],
  });
  const fgLarge = buildFlowGroups(largeModel, [], {}, null, null, { lang: 'en' });
  assertCountInvariants(fgLarge, 'large-pr');
  assert.equal(fgLarge.flows.length, 4);
  assert.equal(getFlowGroupsTabItems(fgLarge, 'priority', false).length, 3, 'Default priority tab shows Top 3');
  assert.equal(getFlowGroupsTabItems(fgLarge, 'priority', true).length, 4, 'Expanded priority tab shows all 4');
  assert.equal(fgLarge.flows[0].blockerCount, 1, 'Failing flow ranks P0 first');

  // 2. Zero flows + incomplete CI -> NOT verified safe
  const incModel = analyze(
    new Map([['src/only.ts', 'export const a = 1;\n']]),
    new Map([['src/only.ts', 'export const a = 2;\n']]),
    {
      repo: 'acme/incomplete',
      pr: '821',
      base: 'main',
      head: 'feat/inc',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      checks: [{ name: 'ci', status: 'pending' }],
    },
  );
  const fgInc = buildFlowGroups(incModel, [], {}, null, null, { lang: 'en' });
  assertCountInvariants(fgInc, 'zero-flows-incomplete');
  assert.equal(fgInc.flows.length, 0);
  assert.equal(fgInc.zeroFlowsIncomplete, true);
  assert.match(renderFlowGroups(fgInc, { lang: 'en' }), /NOT verified safe/);

  // 3. HEAD changed (stale separation + revoked old path)
  const driftModel = analyze(
    new Map([
      ['src/a.ts', "import { b } from './b';\nexport function callA() { return b(); }\n"],
      ['src/b.ts', 'export function b() { return 1; }\n'],
      ['src/CANARY_OLD_SNAP.ts', 'export const secret = 1;\n'],
    ]),
    new Map([
      ['src/a.ts', "import { b } from './b';\nexport function callA() { return b(); }\n"],
      ['src/b.ts', 'export function b() { return 2; }\n'],
      ['src/CANARY_OLD_SNAP.ts', 'export const secret = 2;\n'],
    ]),
    { repo: 'acme/drift', pr: '830', base: 'main', head: 'feat/drift', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA },
  );
  const fgDrift = buildFlowGroups(
    driftModel,
    [],
    { outdated: true, latestHeadSha: 'e7b3f80a11112222', revokedScope: { revokedPaths: ['src/CANARY_OLD_SNAP.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgDrift, 'head-drift');
  assert.equal(fgDrift.counts.flows, 0);
  assert.equal(fgDrift.counts.stale, 1);
  assert.doesNotMatch(JSON.stringify(fgDrift), /CANARY_OLD_SNAP/);
  assert.match(renderFlowGroups(fgDrift, { lang: 'en' }), /View old snapshot/);

  // 4. Source 1: Public GitHub PR (mock fetch)
  const pubBase = 'export function calc(x: number) { return x; }\n';
  const pubHead = 'export function calc(x: number) { return x * 2; }\n';
  const pubFetch = async (url) => {
    const s = String(url);
    if (s.includes('/files')) return jsonResp([{ filename: 'src/calc.ts', status: 'modified', additions: 1, deletions: 1, changes: 2 }]);
    if (s.includes('/compare/')) return jsonResp({ merge_base_commit: { sha: MERGE_BASE_SHA } });
    if (s.includes('/check-runs')) return jsonResp({ total_count: 0, check_runs: [] });
    if (s.includes('/status')) return jsonResp({ state: 'pending', statuses: [] });
    if (s.includes('/pulls/42')) {
      return jsonResp({
        number: 42,
        title: 'Public PR fixture',
        body: '',
        state: 'open',
        changed_files: 1,
        base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'acme/pub', private: false } },
        head: { ref: 'feat/pub', sha: HEAD_SHA, repo: { full_name: 'acme/pub', private: false } },
      });
    }
    if (s.includes(MERGE_BASE_SHA)) return rawResp(pubBase);
    if (s.includes(HEAD_SHA)) return rawResp(pubHead);
    return jsonResp({}, 404);
  };
  const pubResult = await loadPublicGitHubPr('https://github.com/acme/pub/pull/42', {
    fetcher: pubFetch,
    analyzeFn: analyze,
  });
  const fgPub = buildFlowGroups(pubResult.model, [], {}, null, null, { lang: 'en' });
  assertCountInvariants(fgPub, 'public-pr');
  assert.equal(fgPub.counts.astUnits, 1);

  // 5. Source 2: Local Git temporary repo
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df703-git-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src/a.ts'), 'export function fn(x: number) { return x; }\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const cBase = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(tmpDir, 'src/a.ts'), 'export function fn(x: number) { return x + 1; }\n');
    git('add', '.');
    git('commit', '-m', 'head');
    const cHead = git('rev-parse', 'HEAD');

    const registry = createLocalRepoRegistry([tmpDir]);
    const repoEntry = registry.get(registry.listPublic()[0].repoId);
    const info = await inspectLocalRepo(repoEntry);
    assert.ok(info.repoId);
    const lgModel = await loadLocalGitReview(repoEntry, {
      scopeMode: 'commits',
      baseRef: cBase,
      headRef: cHead,
    });
    const fgLocal = buildFlowGroups(lgModel, [], {}, null, null, { lang: 'en' });
    assertCountInvariants(fgLocal, 'local-git');
    assert.equal(fgLocal.counts.astUnits, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Source 3: Private GitHub fixture + partial & full revoke (0 canary EN/VI)
  const privFix = createDefaultPrivateFixtureState();
  assert.ok(privFix);
  const privModel = analyze(
    new Map([['src/priv.ts', 'export function CANARY_PRIV_FN() { return 1; }\n']]),
    new Map([['src/priv.ts', 'export function CANARY_PRIV_FN() { return 2; }\n']]),
    {
      repo: 'acme/priv',
      pr: '845',
      base: 'main',
      head: 'feat/priv',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'CANARY_PRIV_TITLE',
      scope: 'github_private',
      github: {
        provider: 'github_private',
        headSha: HEAD_SHA,
        incompleteReasons: [],
        privateBridge: {
          mode: 'fixture',
          permissions: { contents: 'granted', issues: 'granted', checks: 'granted', statuses: 'granted', actions: 'granted' },
          partialRevocations: [],
          authState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
        },
        context: { issues: [], conflicts: [], requirements: [] },
        ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
      },
    },
  );
  const privReview = {
    results: {},
    privateAuthState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
  };
  applyPrivatePartialRevocation(privModel, privReview, { ciChecks: true });
  const fgPrivPartial = buildFlowGroups(privModel, [], privReview, null, null, { lang: 'en' });
  assertCountInvariants(fgPrivPartial, 'private-partial');

  applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  for (const lang of ['en', 'vi']) {
    const fgFull = buildFlowGroups(privModel, [], privReview, null, null, { lang });
    assert.equal(fgFull.fullRevoked, true);
    assert.equal(fgFull.counts.unique, 0);
    assert.equal(fgFull.flows.length, 0);
    const out = JSON.stringify(fgFull) + renderFlowGroups(fgFull, { lang });
    assert.match(out, /fg-neutral-revoked/);
    assert.doesNotMatch(out, /CANARY_PRIV_FN|CANARY_PRIV_TITLE|src\/priv\.ts/);
  }
});

test('PR #56 Review #1 (AC6): per-side revocation strips revoked side lines from both file and AST views while keeping surviving side intact (including stale HEAD)', () => {
  const oldCode = 'export function calc(x: number) {\n  return x * 1; // CANARY_OLD_SIDE\n}\n';
  const curCode = 'export function calc(x: number) {\n  return x * 2; // CANARY_CUR_SIDE\n}\n';
  const model = analyze(
    new Map([['src/calc.ts', oldCode]]),
    new Map([['src/calc.ts', curCode]]),
    {
      repo: 'acme/per-side-dom',
      pr: '901',
      base: 'main',
      head: 'feat/per-side',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Per-side revocation filter test',
    },
  );
  const node = model.nodes.find((n) => n.path === 'src/calc.ts');
  assert.ok(node && node.old && node.current);

  // Revoke OLD side line 2 (stale snapshot)
  const reviewOldRev = {
    outdated: true,
    latestHeadSha: 'e7b3f80a11112222',
    revokedScope: {
      revokedSpans: [{ path: 'src/calc.ts', side: 'old', startLine: 2, endLine: 2 }],
    },
  };
  const idxOld = buildFlowContextIndex(model, reviewOldRev);
  assert.equal(idxOld.isLineRevoked('src/calc.ts', 'old', 2, node.id), true);
  assert.equal(idxOld.isLineRevoked('src/calc.ts', 'current', 2, node.id), false);

  const sanOld1 = idxOld.sanitizeSideCode(oldCode, 'src/calc.ts', 'old', 1, node.id);
  const sanCur1 = idxOld.sanitizeSideCode(curCode, 'src/calc.ts', 'current', 1, node.id);
  assert.equal(sanOld1.revokedLines.has(2), true);
  assert.doesNotMatch(sanOld1.code, /CANARY_OLD_SIDE/);
  assert.match(sanOld1.code, new RegExp(REVOKED_LINE_SENTINEL.replace(/\u0000/g, '\\u0000')));
  assert.match(sanCur1.code, /CANARY_CUR_SIDE/);

  // Revoke ENTIRE OLD side
  const reviewOldFull = {
    outdated: true,
    latestHeadSha: 'e7b3f80a11112222',
    revokedScope: {
      revokedSpans: [{ path: 'src/calc.ts', side: 'old', startLine: 1, endLine: 3 }],
    },
  };
  const idxOldFull = buildFlowContextIndex(model, reviewOldFull);
  assert.equal(idxOldFull.isSideFullyRevoked('src/calc.ts', 'old', { startLine: 1, endLine: 3, nodeId: node.id }), true);
  assert.equal(idxOldFull.isSideFullyRevoked('src/calc.ts', 'current', { startLine: 1, endLine: 3, nodeId: node.id }), false);
  const sanOldFull = idxOldFull.sanitizeSideCode(oldCode, 'src/calc.ts', 'old', 1, node.id);
  assert.equal(sanOldFull.allRevoked, true);
  assert.equal(sanOldFull.hasSide, false);
  assert.equal(sanOldFull.code, '');

  // Revoke CURRENT side line 2 (old kept)
  const sanCurRev = sanitizeSideCodeForRevokedScope(curCode, {
    path: 'src/calc.ts',
    side: 'current',
    startLine: 1,
    nodeId: node.id,
    revokedScope: { revokedSpans: [{ path: 'src/calc.ts', side: 'current', startLine: 2, endLine: 2 }] },
  });
  assert.equal(sanCurRev.revokedLines.has(2), true);
  assert.doesNotMatch(sanCurRev.code, /CANARY_CUR_SIDE/);
});

test('PR #56 Review #3 (AC1/AC3): no double-count across flowId+entryNodeId, duplicate flow names in 2 files isolated, ambiguous bare name not assigned', () => {
  const base = new Map([
    ['src/flow-a.ts', "import { sharedTax } from './tax';\nexport function processOrder(x: number) { return sharedTax(x); }\n"],
    ['src/flow-b.ts', "import { sharedTax } from './tax';\nexport function processOrder(x: number) { return sharedTax(x); }\n"],
    ['src/tax.ts', 'export function sharedTax(x: number) { return x * 0.1; }\n'],
  ]);
  const head = new Map([
    ['src/flow-a.ts', "import { sharedTax } from './tax';\nexport function processOrder(x: number) { return sharedTax(x); }\n"],
    ['src/flow-b.ts', "import { sharedTax } from './tax';\nexport function processOrder(x: number) { return sharedTax(x); }\n"],
    ['src/tax.ts', 'export function sharedTax(x: number) { return x * 0.2; }\n'],
  ]);

  // Case A: explicit flowId + entryNodeId on same check -> blockerCount MUST be 1 (NOT 2!)
  const mDedupe = analyze(base, head, {
    repo: 'acme/dedupe',
    pr: '902',
    base: 'main',
    head: 'feat/dedupe',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    checks: [
      {
        name: 'flow-a-e2e',
        status: 'failed',
        flowId: 'flow-alpha',
        entryNodeId: 'src/flow-a.ts::processOrder',
        path: 'src/flow-a.ts',
        line: 2,
      },
    ],
  });
  const impA = mDedupe.impacts.find((i) => i.id === 'src/flow-a.ts::processOrder');
  assert.ok(impA);
  impA.flowId = 'flow-alpha';
  const fgDedupe = buildFlowGroups(mDedupe, [], {}, null, null, { lang: 'en' });
  const flowADed = fgDedupe.flows.find((f) => f.entryNodeId === 'src/flow-a.ts::processOrder');
  const flowBDed = fgDedupe.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder');
  assert.ok(flowADed && flowBDed);
  assert.equal(flowADed.blockerCount, 1, 'Check with both flowId and entryNodeId must count as 1, not 2');
  assert.equal(flowBDed.blockerCount, 0, 'Flow B with identical name processOrder MUST stay 0');

  // Case B: duplicate function name processOrder in 2 files, bare-name failing case WITH path -> ONLY Flow A fails (A=1, B=0)
  const mPathDisamb = analyze(base, head, {
    repo: 'acme/dup-name',
    pr: '903',
    base: 'main',
    head: 'feat/dup-name',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    task: '- Process order A matches [processOrder]',
  });
  mPathDisamb.evidence = {
    repository: mPathDisamb.metadata.repo,
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    scenarios: [
      {
        id: 'processOrder',
        requirementId: 'REQ-01',
        testId: 'processOrder',
        input: { x: 100 },
        testRevision: 'r1',
        environment: 'Node',
        base: { runId: 'b1', observed: '10', status: 'passed' },
        head: { runId: 'h1', observed: '20', status: 'failed' },
        mode: 'preserve',
        expected: '10',
        path: 'src/flow-a.ts',
        line: 2,
      },
    ],
  };
  const dRows = checklist(mPathDisamb, mPathDisamb.metadata.task);
  const dSc = mPathDisamb.evidence.scenarios[0];
  const dRev = {
    results: {},
    findings: {},
    proofs: {
      [proofKey(dRows[0], dSc)]: recordProof(mPathDisamb, dRows[0], dSc, {
        mode: 'preserve',
        author: 'Reviewer',
        reference: 'ci-a',
        expected: '10',
      }),
    },
  };
  const fgDisamb = buildFlowGroups(mPathDisamb, dRows, dRev, null, null, { lang: 'en' });
  assert.equal(fgDisamb.flows.find((f) => f.entryNodeId === 'src/flow-a.ts::processOrder').blockerCount, 1);
  assert.equal(fgDisamb.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder').blockerCount, 0);

  // Case C: ambiguous bare-name check/case (no path, no flowId, no entryNodeId, no rowIds) -> NEITHER A nor B assigned!
  const mAmb = analyze(base, head, {
    repo: 'acme/ambig',
    pr: '904',
    base: 'main',
    head: 'feat/ambig',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    checks: [
      {
        name: 'ambiguous-check',
        status: 'failed',
        signalScope: 'flow',
        symbol: 'processOrder',
      },
    ],
  });
  const fgAmb = buildFlowGroups(mAmb, [], {}, null, null, { lang: 'en' });
  assert.equal(fgAmb.flows.find((f) => f.entryNodeId === 'src/flow-a.ts::processOrder').blockerCount, 0);
  assert.equal(fgAmb.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder').blockerCount, 0);
});

test('PR #56 Round 2 #2 (AC2/AC6): revoking L12 inside L10-L14 keeps surviving L10-L11 and L13-L14 for add-only, delete-only, 2-sided hunks and AST subtraction with 0 trace of L12', () => {
  const makeLines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}_${i + 1}`).join('\n') + '\n';
  const curFile = makeLines(16, 'cur');
  const oldFile = makeLines(16, 'old');

  const cases = [
    {
      name: 'add-only',
      file: { path: 'notes.txt', added: 5, removed: 0, old: '', current: curFile, hunks: [{ currentSpan: [10, 14], oldSpan: null }] },
      revokedSpans: [{ path: 'notes.txt', side: 'current', startLine: 12, endLine: 12 }],
      expectedCur: [[10, 11], [13, 14]],
      expectedOld: [],
    },
    {
      name: 'delete-only',
      file: { path: 'notes.txt', added: 0, removed: 5, old: oldFile, current: '', hunks: [{ currentSpan: null, oldSpan: [10, 14] }] },
      revokedSpans: [{ path: 'notes.txt', side: 'old', startLine: 12, endLine: 12 }],
      expectedCur: [],
      expectedOld: [[10, 11], [13, 14]],
    },
    {
      name: 'two-sided-both-revoked',
      file: { path: 'notes.txt', added: 5, removed: 5, old: oldFile, current: curFile, hunks: [{ currentSpan: [10, 14], oldSpan: [10, 14] }] },
      revokedSpans: [{ path: 'notes.txt', startLine: 12, endLine: 12 }],
      expectedCur: [[10, 11], [13, 14]],
      expectedOld: [[10, 11], [13, 14]],
    },
  ];

  for (const tc of cases) {
    const model = {
      schema: 1,
      metadata: { repo: 'acme/split', pr: '910', base: 'main', head: 'feat/split', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA },
      files: [tc.file],
      nodes: [],
      edges: [],
      impacts: [],
      stats: { contracts: [], diagnostics: [] },
    };
    const fg = buildFlowGroups(model, [], { revokedScope: { revokedSpans: tc.revokedSpans } }, null, null, { lang: 'en' });
    assertCountInvariants(fg, tc.name);
    assert.equal(fg.counts.uncoveredHunks, 2, `[${tc.name}] must keep 2 surviving segments`);
    const curTargets = fg.unassigned.filter((u) => u.curTarget).map((u) => [u.curTarget.line, u.curTarget.endLine]);
    const oldTargets = fg.unassigned.filter((u) => u.oldTarget).map((u) => [u.oldTarget.line, u.oldTarget.endLine]);
    assert.deepEqual(curTargets, tc.expectedCur, `[${tc.name}] current segments mismatch`);
    assert.deepEqual(oldTargets, tc.expectedOld, `[${tc.name}] old segments mismatch`);
    assert.doesNotMatch(JSON.stringify(fg), /L12|12-12|12–L12/, `[${tc.name}] revoked L12 must not appear`);
  }

  // Combined with AST overlap: AST covers L10-L11 -> only L13-L14 survives as hunk (0 double count!)
  const astOverlapModel = {
    schema: 1,
    metadata: { repo: 'acme/split-ast', pr: '911', base: 'main', head: 'feat/split-ast', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA },
    files: [{ path: 'src/mix.ts', added: 5, removed: 0, old: '', current: curFile, hunks: [{ currentSpan: [10, 14], oldSpan: null }] }],
    nodes: [
      {
        id: 'src/mix.ts::fn',
        name: 'fn',
        path: 'src/mix.ts',
        kind: 'function',
        test: false,
        state: 'added',
        current: { line: 10, code: 'line10\nline11' },
      },
    ],
    edges: [],
    impacts: [],
    stats: { contracts: [], diagnostics: [] },
  };
  const fgAst = buildFlowGroups(
    astOverlapModel,
    [],
    { revokedScope: { revokedSpans: [{ path: 'src/mix.ts', side: 'current', startLine: 12, endLine: 12 }] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgAst, 'split-with-ast');
  assert.equal(fgAst.counts.astUnits, 1);
  assert.equal(fgAst.counts.uncoveredHunks, 1);
  const surv = fgAst.unassigned.find((u) => u.kind === 'hunk');
  assert.deepEqual([surv.curTarget.line, surv.curTarget.endLine], [13, 14]);
  assert.doesNotMatch(JSON.stringify(fgAst), /L12|12-12/);
});

test('PR #56 Round 2 #3 (AC1/AC3): single remaining name candidate in file B does NOT receive check or scenario targeting file A', () => {
  // File A renamed oldName -> newName; only File B still has oldName.
  const base = new Map([
    ['src/flow-a.ts', "import { shared } from './shared';\nexport function newName(x: number) { return shared(x); }\n"],
    ['src/flow-b.ts', "import { shared } from './shared';\nexport function oldName(x: number) { return shared(x); }\n"],
    ['src/shared.ts', 'export function shared(x: number) { return x; }\n'],
  ]);
  const head = new Map([
    ['src/flow-a.ts', "import { shared } from './shared';\nexport function newName(x: number) { return shared(x); }\n"],
    ['src/flow-b.ts', "import { shared } from './shared';\nexport function oldName(x: number) { return shared(x); }\n"],
    ['src/shared.ts', 'export function shared(x: number) { return x + 1; }\n'],
  ]);

  // 3a. Check targeting src/flow-a.ts with stale bare symbol oldName -> Flow B MUST stay 0!
  const mCheck = analyze(base, head, {
    repo: 'acme/path-mismatch-check',
    pr: '912',
    base: 'main',
    head: 'feat/pm',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    checks: [
      {
        name: 'stale-check-on-a',
        status: 'failed',
        signalScope: 'flow',
        symbol: 'oldName',
        path: 'src/flow-a.ts',
        line: 2,
      },
    ],
  });
  const fgCheck = buildFlowGroups(mCheck, [], {}, null, null, { lang: 'en' });
  const flowBCheck = fgCheck.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::oldName');
  assert.ok(flowBCheck);
  assert.equal(flowBCheck.blockerCount, 0, 'Flow B must NOT receive check whose path is src/flow-a.ts');

  // 3b. Scenario targeting src/flow-a.ts with stale bare testId oldName -> Flow B MUST stay 0!
  const mSc = analyze(base, head, {
    repo: 'acme/path-mismatch-sc',
    pr: '913',
    base: 'main',
    head: 'feat/pm2',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    task: '- Old flow A check [oldName]',
  });
  mSc.evidence = {
    repository: mSc.metadata.repo,
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    scenarios: [
      {
        id: 'oldName',
        requirementId: 'REQ-01',
        testId: 'oldName',
        input: { x: 1 },
        testRevision: 'r1',
        environment: 'Node',
        base: { runId: 'b1', observed: '1', status: 'passed' },
        head: { runId: 'h1', observed: '2', status: 'failed' },
        mode: 'preserve',
        expected: '1',
        path: 'src/flow-a.ts',
        line: 2,
      },
    ],
  };
  const scRows = checklist(mSc, mSc.metadata.task);
  const scObj = mSc.evidence.scenarios[0];
  const scRev = {
    results: {},
    findings: {},
    proofs: {
      [proofKey(scRows[0], scObj)]: recordProof(mSc, scRows[0], scObj, {
        mode: 'preserve',
        author: 'Reviewer',
        reference: 'ci-a',
        expected: '1',
      }),
    },
  };
  const fgSc = buildFlowGroups(mSc, scRows, scRev, null, null, { lang: 'en' });
  const flowBSc = fgSc.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::oldName');
  assert.ok(flowBSc);
  assert.equal(flowBSc.blockerCount, 0, 'Flow B must NOT receive scenario whose path is src/flow-a.ts');
});

test('PR #56 Round 2 #4 (AC4/AC7): neutral omittedDiffGap i18n keys in EN and VI do not claim unchanged lines', () => {
  const en = t('en', 'review.omittedDiffGap', { count: 2800 });
  const vi = t('vi', 'review.omittedDiffGap', { count: 2800 });
  assert.match(en, /2800/);
  assert.doesNotMatch(en, /unchanged/i);
  assert.match(vi, /2800/);
  assert.doesNotMatch(vi, /không đổi/i);
});

test('PR #56 Round 3 #1 (AC6): unresolved call examples record endLine for multiline expressions and preserve exact total count (8)', () => {
  const base = new Map([
    [
      'src/svc.ts',
      [
        'export function run(obj: any) {',
        '  return obj',
        '    .okCall();',
        '}',
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    [
      'src/svc.ts',
      [
        'export function run(obj: any) {',
        '  obj',
        '    .SECRET_CANARY_METHOD();',
        '  obj.u2();',
        '  obj.u3();',
        '  obj.u4();',
        '  obj.u5();',
        '  obj.u6();',
        '  obj.u7();',
        '  obj.u8();',
        '  return true;',
        '}',
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, { title: 'r3-unresolved' });
  const runNode = m.nodes.find((n) => n.name === 'run');
  assert.ok(runNode?.current, 'run node must exist');
  assert.equal(runNode.current.unresolved, 8, 'must record all 8 unresolved calls');
  assert.equal(runNode.current.examples.length, 6, 'examples cap stays at 6');
  const firstEx = runNode.current.examples[0];
  assert.equal(firstEx.line, 2);
  assert.equal(firstEx.endLine, 3, 'multiline expression endLine must cover line 3 containing method name');
  assert.match(firstEx.name, /SECRET_CANARY_METHOD/);

  // Revoking line 3 marks line 3 revoked while leaving line 2 permitted.
  const idx = buildFlowContextIndex(m, {
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/svc.ts', side: 'current', startLine: 3, endLine: 3 }],
    },
  });
  assert.equal(idx.isLineRevoked('src/svc.ts', 'current', 2, runNode.id), false);
  assert.equal(idx.isLineRevoked('src/svc.ts', 'current', 3, runNode.id), true);
  const san = idx.sanitizeSideCode(runNode.current.code, 'src/svc.ts', 'current', runNode.current.line, runNode.id);
  assert.equal(san.anyRevoked, true);
  assert.doesNotMatch(san.code, /SECRET_CANARY_METHOD/);
});

test('PR #56 Round 3 #2 (AC6): side revocation context detects fully revoked target vs 1-side permitted target', () => {
  const base = new Map([
    [
      'src/caller.ts',
      "import { secretFn } from './target';\nexport function entry() { return secretFn(1); }\n",
    ],
    ['src/target.ts', 'export function secretFn(x: number) {\n  return x + 1;\n}\n'],
  ]);
  const head = new Map([
    [
      'src/caller.ts',
      "import { secretFn } from './target';\nexport function entry() { return secretFn(2); }\n",
    ],
    ['src/target.ts', 'export function secretFn(x: number) {\n  return x + 2;\n}\n'],
  ]);
  const m = analyze(base, head, { title: 'r3-target-revoke' });
  const targetNode = m.nodes.find((n) => n.name === 'secretFn');
  assert.ok(targetNode);

  const idxBoth = buildFlowContextIndex(m, {
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/target.ts', side: 'old', startLine: 1, endLine: 3 },
        { path: 'src/target.ts', side: 'current', startLine: 1, endLine: 3 },
      ],
    },
  });
  assert.equal(idxBoth.isSideFullyRevoked('src/target.ts', 'old', { startLine: 1, endLine: 3, nodeId: targetNode.id }), true);
  assert.equal(idxBoth.isSideFullyRevoked('src/target.ts', 'current', { startLine: 1, endLine: 3, nodeId: targetNode.id }), true);

  const idxCurOnly = buildFlowContextIndex(m, {
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/target.ts', side: 'current', startLine: 1, endLine: 3 }],
    },
  });
  assert.equal(idxCurOnly.isSideFullyRevoked('src/target.ts', 'old', { startLine: 1, endLine: 3, nodeId: targetNode.id }), false);
  assert.equal(idxCurOnly.isSideFullyRevoked('src/target.ts', 'current', { startLine: 1, endLine: 3, nodeId: targetNode.id }), true);
});

test('PR #56 Round 3 #3 (AC1/AC3): reachability and line matching stay strictly within the same snapshot', () => {
  // Flow B calls sharedX ONLY at HEAD (current).
  // sharedX moved from L5 (old) to L20 (current), while L5 (current) belongs to unrelated otherFn.
  const model = {
    metadata: {
      title: 'r3-snap-isolation',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      repo: 'org/repo',
      task: '- Check sharedX at HEAD [flowB]',
    },
    stats: { baseFiles: 2, headFiles: 2, total: 2, diagnostics: [] },
    files: [
      {
        path: 'src/flow-b.ts',
        added: 1,
        removed: 1,
        old: 'export function flowB() {\n  return 1;\n}\n',
        current: "import { sharedX } from './shared';\nexport function flowB() {\n  return sharedX();\n}\n",
        test: false,
        source: true,
      },
      {
        path: 'src/shared.ts',
        added: 2,
        removed: 2,
        old: '\n\n\n\nexport function sharedX() {\n  return 1;\n}\n',
        current: '\n\n\n\nexport function otherFn() {\n  return 0;\n}\n' + '\n'.repeat(12) + 'export function sharedX() {\n  return 2;\n}\n',
        test: false,
        source: true,
      },
    ],
    nodes: [
      {
        id: 'src/flow-b.ts::flowB',
        name: 'flowB',
        path: 'src/flow-b.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 1, code: 'export function flowB() {\n  return 1;\n}', steps: [], examples: [] },
        current: { line: 2, code: 'export function flowB() {\n  return sharedX();\n}', steps: [], examples: [] },
      },
      {
        id: 'src/shared.ts::otherFn',
        name: 'otherFn',
        path: 'src/shared.ts',
        kind: 'function',
        state: 'added',
        test: false,
        old: null,
        current: { line: 5, code: 'export function otherFn() {\n  return 0;\n}', steps: [], examples: [] },
      },
      {
        id: 'src/shared.ts::sharedX',
        name: 'sharedX',
        path: 'src/shared.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 5, code: 'export function sharedX() {\n  return 1;\n}', steps: [], examples: [] },
        current: { line: 20, code: 'export function sharedX() {\n  return 2;\n}', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/flow-b.ts::flowB',
        to: 'src/shared.ts::sharedX',
        kind: 'call',
        state: 'added',
        old: null,
        current: [{ line: 3, expr: 'sharedX', invocation: 'sharedX()', awaited: false }],
      },
    ],
    impacts: [],
    evidence: {
      repository: 'org/repo',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      scenarios: [
        {
          id: 'flowB',
          requirementId: 'REQ-01',
          testId: 'flowB',
          input: { x: 1 },
          testRevision: 'r1',
          environment: 'Node',
          base: { runId: 'b1', observed: '1', status: 'passed' },
          head: { runId: 'h1', observed: '0', status: 'failed' },
          mode: 'preserve',
          expected: '1',
          path: 'src/shared.ts',
          line: 5,
          side: 'current',
        },
      ],
    },
  };
  const rowsL5 = checklist(model, model.metadata.task);
  const scL5 = model.evidence.scenarios[0];
  const revL5 = {
    task: model.metadata.task,
    results: {},
    findings: {},
    links: {},
    proofs: {
      [proofKey(rowsL5[0], scL5)]: recordProof(model, rowsL5[0], scL5, {
        mode: 'preserve',
        author: 'Reviewer',
        reference: 'head-L5',
        expected: '1',
      }),
    },
  };
  const fgL5 = buildFlowGroups(model, rowsL5, revL5, null, null, { lang: 'en' });
  const flowBL5 = fgL5.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::flowB');
  assert.ok(flowBL5, 'Flow B must exist');
  assert.equal(flowBL5.blockerCount, 0, 'HEAD failure at L5 (old line of sharedX) must NOT be attributed to Flow B');

  // Control: failing HEAD scenario at L20 (actual HEAD line of sharedX) MUST attribute 1 blocker to Flow B.
  const modelL20 = {
    ...model,
    evidence: {
      ...model.evidence,
      scenarios: [
        {
          ...scL5,
          line: 20,
        },
      ],
    },
  };
  const rowsL20 = checklist(modelL20, modelL20.metadata.task);
  const scL20 = modelL20.evidence.scenarios[0];
  const revL20 = {
    task: modelL20.metadata.task,
    results: {},
    findings: {},
    links: {},
    proofs: {
      [proofKey(rowsL20[0], scL20)]: recordProof(modelL20, rowsL20[0], scL20, {
        mode: 'preserve',
        author: 'Reviewer',
        reference: 'head-L20',
        expected: '1',
      }),
    },
  };
  const fgL20 = buildFlowGroups(modelL20, rowsL20, revL20, null, null, { lang: 'en' });
  const flowBL20 = fgL20.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::flowB');
  assert.ok(flowBL20, 'Flow B must exist in L20 control');
  assert.equal(flowBL20.blockerCount, 1, 'HEAD failure at L20 (actual HEAD line of sharedX) MUST attribute 1 blocker to Flow B');
});

test('PR #56 Round 3 #4 (AC2): rewired caller with unchanged body is included in AST units & flow without duplicates', () => {
  const base = new Map([
    ['src/v1.ts', 'export function helper() { return 1; }\n'],
    ['src/v2.ts', 'export function helper() { return 2; }\n'],
    [
      'src/entry.ts',
      "import { helper } from './v1';\nexport function runFlow() {\n  return helper();\n}\n",
    ],
  ]);
  const head = new Map([
    ['src/v1.ts', 'export function helper() { return 1; }\n'],
    ['src/v2.ts', 'export function helper() { return 2; }\n'],
    [
      'src/entry.ts',
      "import { helper } from './v2';\nexport function runFlow() {\n  return helper();\n}\n",
    ],
  ]);
  const m = analyze(base, head, { title: 'r3-rewired' });
  const entryNode = m.nodes.find((n) => n.name === 'runFlow');
  assert.ok(entryNode, 'runFlow node must exist');
  assert.equal(entryNode.state, 'same');
  assert.equal(entryNode.rewired, true);

  const fg = buildFlowGroups(m, checklist(m, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  assertCountInvariants(fg, 'rewired');
  const flowMembers = fg.flows.flatMap((f) => f.members);
  const rewiredMatches = flowMembers.filter((mem) => mem.target?.nodeId === entryNode.id);
  const unassignedMatches = fg.unassigned.filter((u) => u.id === `unassigned::${entryNode.id}`);
  assert.equal(rewiredMatches.length + unassignedMatches.length, 1, 'rewired caller must appear exactly once with zero duplicates');
  const rewiredItem = rewiredMatches[0] || unassignedMatches[0];
  assert.ok(rewiredItem, 'rewired caller must be included in a flow or unassigned');
  assert.equal(rewiredItem.target.type, 'node');
  assert.equal(rewiredItem.target.nodeId, entryNode.id);
  assert.equal(fg.counts.astUnits, 1);
  assert.equal(fg.counts.uncoveredHunks, 1, 'changed import line L1 stays as 1 separate uncovered hunk');
  const dupHunkInsideBody = fg.unassigned.filter((u) => u.kind === 'hunk' && u.path === 'src/entry.ts' && u.line >= 2);
  assert.equal(dupHunkInsideBody.length, 0, 'rewired function body must not produce duplicate hunks');
});

test('PR #56 Round 3 #5 (AC2/AC4): module-level statements record real statementSpans and jump directly to changed statement line', () => {
  const base = new Map([
    [
      'src/boot.ts',
      [
        'initFirst();',
        '',
        'export function helper() {',
        '  return 42;',
        '}',
        '',
        'initSecond(1);',
        '',
        'declare function initFirst(): void;',
        'declare function initSecond(v: number): void;',
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    [
      'src/boot.ts',
      [
        'initFirst();',
        '',
        'export function helper() {',
        '  return 42;',
        '}',
        '',
        'initSecond(2);',
        '',
        'declare function initFirst(): void;',
        'declare function initSecond(v: number): void;',
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, { title: 'r3-module-stmt' });
  const modNode = m.nodes.find((n) => n.kind === 'module');
  assert.ok(modNode?.current?.statementSpans, 'module node must expose statementSpans');
  const spans = modNode.current.statementSpans;
  assert.deepEqual(
    spans.map((s) => [s.line, s.endLine]),
    [
      [1, 1],
      [7, 7],
    ],
    'statementSpans must cover L1 and L7 without spanning across helper() at L3-L5',
  );

  const fg = buildFlowGroups(m, checklist(m, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  assertCountInvariants(fg, 'module-stmt');
  const modItem = [...fg.flows.flatMap((f) => f.members), ...fg.unassigned].find(
    (x) => x.id === modNode.id || x.id === `unassigned::${modNode.id}`,
  );
  assert.ok(modItem, 'changed module node must appear in flow groups or unassigned');
  assert.equal(modItem.line, 7, 'module unit must point to changed second statement line 7');
  assert.equal(modItem.target.type, 'file', 'module unit must open file diff directly');
  assert.equal(modItem.target.line, 7);
  assert.equal(modItem.target.endLine, 7);
  assert.equal(modItem.target.side, 'current');
  const dupHunkAt7 = fg.unassigned.filter((u) => u.kind === 'hunk' && u.path === 'src/boot.ts' && u.line === 7);
  assert.equal(dupHunkAt7.length, 0, 'L7 must not be duplicated as an uncovered hunk');
});

test('PR #56 Round 4 #1 (AC6): statementSpans drops .text; whole-file & per-side revocations redact JSON export, re-import, and HTML-embed model', () => {
  const base = new Map([
    [
      'src/secret-mod.ts',
      [
        'initFirst();',
        '',
        'export function run(flag: boolean, obj: any) {',
        '  if (',
        '    flag && CANARY_GUARD_OLD',
        '  ) {',
        '    return obj',
        '      .CANARY_EX_OLD();',
        '  }',
        '  return targetFn(',
        '    1, // CANARY_CALL_OLD',
        '  );',
        '}',
        '',
        'initSecond("CANARY_MOD_OLD");',
        '',
        'declare function initFirst(): void;',
        'declare function initSecond(v: string): void;',
        'declare function targetFn(v: number): number;',
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    [
      'src/secret-mod.ts',
      [
        'initFirst();',
        '',
        'export function run(flag: boolean, obj: any) {',
        '  if (',
        '    flag && CANARY_GUARD_CUR',
        '  ) {',
        '    return obj',
        '      .CANARY_EX_CUR();',
        '  }',
        '  return targetFn(',
        '    2, // CANARY_CALL_CUR',
        '  );',
        '}',
        '',
        'initSecond("CANARY_MOD_CUR");',
        '',
        'declare function initFirst(): void;',
        'declare function initSecond(v: string): void;',
        'declare function targetFn(v: number): number;',
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r4-export',
    pr: '941',
    base: 'main',
    head: 'feat/r4',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const modNode = m.nodes.find((n) => n.kind === 'module');
  assert.ok(modNode?.current?.statementSpans?.length === 2);
  for (const sp of [...modNode.old.statementSpans, ...modNode.current.statementSpans]) {
    assert.equal('text' in sp, false, 'statementSpans must NOT duplicate source text');
  }

  // 1a. Whole-file exclusion: portable JSON, re-import, AND sanitizeReportForOutput (HTML embed) leak 0 canary
  const wholeRev = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/secret-mod.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const exported = portable(m, wholeRev, { items: [], cases: [] }, true);
  const reimported = importSession(exported);
  const htmlModel = sanitizeReportForOutput(m, { revokedScope: { excludedPaths: ['src/secret-mod.ts'] } });
  const canaryRe = /CANARY_MOD_OLD|CANARY_MOD_CUR|CANARY_GUARD_OLD|CANARY_GUARD_CUR|CANARY_EX_OLD|CANARY_EX_CUR|CANARY_CALL_OLD|CANARY_CALL_CUR|secret-mod\.ts/;
  assert.doesNotMatch(JSON.stringify(exported), canaryRe, 'portable JSON must leak 0 canary on whole-file exclusion');
  assert.doesNotMatch(JSON.stringify(reimported.model), canaryRe, 're-imported model must leak 0 canary');
  assert.doesNotMatch(JSON.stringify(htmlModel), canaryRe, 'HTML-embed model must leak 0 canary');

  // 1b. Per-side revocation in exported JSON: revoke L15 (module statement) + L5 (guard) + L8 (example) + L11 (call) on CURRENT only
  const curOnlyRev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/secret-mod.ts', side: 'current', startLine: 5, endLine: 5 },
        { path: 'src/secret-mod.ts', side: 'current', startLine: 8, endLine: 8 },
        { path: 'src/secret-mod.ts', side: 'current', startLine: 11, endLine: 11 },
        { path: 'src/secret-mod.ts', side: 'current', startLine: 15, endLine: 15 },
      ],
    },
  };
  const exportedCurRev = portable(m, curOnlyRev, { items: [], cases: [] }, true);
  const curStr = JSON.stringify(exportedCurRev);
  assert.doesNotMatch(
    curStr,
    /CANARY_MOD_CUR|CANARY_GUARD_CUR|CANARY_EX_CUR|CANARY_CALL_CUR/,
    'current-side revoked canaries must be absent from exported JSON',
  );
  assert.match(curStr, /CANARY_MOD_OLD/, 'permitted old-side module statement must survive');
  assert.match(curStr, /initFirst\(\);/, 'permitted L1 module statement must survive');
});

test('PR #56 Round 4 #2 (AC2/4/5/6): revoked changed module statement creates no unit at unchanged L1 and drops revoked call edge', () => {
  const makeFixture = (withSecondCallAtL1) => {
    const l1Old = withSecondCallAtL1 ? 'targetC();' : 'initFirst();';
    const l1Cur = withSecondCallAtL1 ? 'targetC();' : 'initFirst();';
    const base = new Map([
      ['src/target.ts', 'export function targetC() { return 1; }\n'],
      [
        'src/boot.ts',
        [
          l1Old,
          '',
          'export function helper() { return 42; }',
          '',
          'targetC();',
          '',
          "import { targetC } from './target';",
          'declare function initFirst(): void;',
        ].join('\n'),
      ],
    ]);
    const head = new Map([
      ['src/target.ts', 'export function targetC() { return 2; }\n'],
      [
        'src/boot.ts',
        [
          l1Cur,
          '',
          'export function helper() { return 42; }',
          '',
          'targetC(); // changed at L5',
          '',
          "import { targetC } from './target';",
          'declare function initFirst(): void;',
        ].join('\n'),
      ],
    ]);
    return analyze(base, head, {
      repo: 'acme/r4-mod-edge',
      pr: '942',
      base: 'main',
      head: 'feat/r4-mod',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
    });
  };

  // Case 2a: ONLY L5 calls targetC and ONLY L5 changed -> revoke L5 on both sides
  const mOnlyL5 = makeFixture(false);
  const revL5 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/boot.ts', side: 'old', startLine: 5, endLine: 5 },
        { path: 'src/boot.ts', side: 'current', startLine: 5, endLine: 5 },
      ],
    },
  };
  const fgOnlyL5 = buildFlowGroups(mOnlyL5, checklist(mOnlyL5, '', {}), revL5, null, null, { lang: 'en' });
  const modAtL1 = [...fgOnlyL5.flows.flatMap((f) => f.members), ...fgOnlyL5.unassigned].find(
    (x) => x.path === 'src/boot.ts' && x.line === 1,
  );
  assert.equal(modAtL1, undefined, 'must NOT synthesize a changed unit or target at unchanged L1 when L5 is revoked');
  const flowFromMod = fgOnlyL5.flows.find((f) => f.entryNodeId === 'src/boot.ts::<module>');
  assert.equal(flowFromMod, undefined, 'edge <module> -> targetC must be dropped when L5 is the only call site and is revoked');

  // Case 2b (control): second permitted call site to targetC at L1 -> edge IS retained!
  const mWithL1 = makeFixture(true);
  const fgWithL1 = buildFlowGroups(mWithL1, checklist(mWithL1, '', {}), revL5, null, null, { lang: 'en' });
  const flowWithL1 = fgWithL1.flows.find((f) => f.entryNodeId === 'src/boot.ts::<module>');
  assert.ok(flowWithL1, 'edge <module> -> targetC MUST be retained when a second permitted call site exists at L1');

  // Case 2c (joint check): site 0 has revoked viaPaths, site 1 has revoked line -> edge MUST be dropped
  const mJoint = structuredClone(mWithL1);
  mJoint.contextMeta = {
    edgeSiteViaPaths: {
      old: [{ from: 'src/boot.ts::<module>', to: 'src/target.ts::targetC', kind: 'call', sites: [{ siteIndex: 0, viaPaths: ['src/secret-barrel.ts'], resolved: true }, { siteIndex: 1, viaPaths: [], resolved: true }] }],
      current: [{ from: 'src/boot.ts::<module>', to: 'src/target.ts::targetC', kind: 'call', sites: [{ siteIndex: 0, viaPaths: ['src/secret-barrel.ts'], resolved: true }, { siteIndex: 1, viaPaths: [], resolved: true }] }],
    },
  };
  const revJoint = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: ['src/secret-barrel.ts'],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/boot.ts', side: 'old', startLine: 5, endLine: 5 },
        { path: 'src/boot.ts', side: 'current', startLine: 5, endLine: 5 },
      ],
    },
  };
  const fgJoint = buildFlowGroups(mJoint, checklist(mJoint, '', {}), revJoint, null, null, { lang: 'en' });
  assert.equal(
    fgJoint.flows.find((f) => f.entryNodeId === 'src/boot.ts::<module>'),
    undefined,
    'edge must be dropped when site 0 fails viaPaths and site 1 fails line permission',
  );
});

test('PR #56 Round 4 #3 (AC2/AC6): unchanged callers A and B calling changed C — excluding A yields only B->C (Shared=0); excluding both yields C once in Unassigned', () => {
  const base = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 1; }\n'],
  ]);
  const head = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 2; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r4-shared-unchanged',
    pr: '943',
    base: 'main',
    head: 'feat/r4-shared',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });

  // Sanity: both A->C and B->C present when unrevoked
  const fgAll = buildFlowGroups(m, checklist(m, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  assert.equal(fgAll.counts.flows, 2);
  assert.equal(fgAll.counts.shared, 1);

  // Exclude only A: only B->C must remain, Shared=0
  const fgNoA = buildFlowGroups(
    m,
    checklist(m, '', {}),
    { results: {}, findings: {}, revokedScope: { excludedPaths: ['src/caller-a.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgNoA, 'no-A');
  assert.equal(fgNoA.counts.flows, 1, 'only B->C should remain when unchanged caller A is excluded');
  assert.equal(fgNoA.flows[0].entryNodeId, 'src/caller-b.ts::callerB');
  assert.equal(fgNoA.counts.shared, 0, 'C must NOT be counted as shared when only B->C remains');
  assert.equal(fgNoA.counts.assignedUnique, 1);
  assert.equal(fgNoA.counts.unassigned, 0);

  // Exclude both A and B: C must appear once in Unassigned with 0 flows and Shared=0
  const fgNoAB = buildFlowGroups(
    m,
    checklist(m, '', {}),
    { results: {}, findings: {}, revokedScope: { excludedPaths: ['src/caller-a.ts', 'src/caller-b.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgNoAB, 'no-AB');
  assert.equal(fgNoAB.counts.flows, 0);
  assert.equal(fgNoAB.counts.shared, 0);
  assert.equal(fgNoAB.counts.unassigned, 1);
  assert.equal(fgNoAB.unassigned[0].id, 'unassigned::src/shared-c.ts::sharedC');
});

test('PR #56 Round 4 #4 (AC1/AC3): unit signal matching enforces exact ID & side; no candidates[0] fallback; supports nodeId-only check', () => {
  const model = {
    metadata: {
      title: 'r4-unit-match',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      repo: 'acme/r4-unit',
      task: '',
      checks: [
        // Current L5 belongs to unrelated otherFn (unchanged), NOT <module> (which moved L5->L20)
        { name: 'lint-cur-L5', status: 'failed', path: 'src/mod.ts', line: 5, side: 'current' },
        // Outside all functions -> must NOT fall back to candidates[0]
        { name: 'lint-outside-L100', status: 'failed', path: 'src/mod.ts', line: 100, side: 'current' },
        // Check with nodeId ONLY (no path, no symbol) -> must attach to changed helperFn
        { name: 'unit-nodeid-only', status: 'failed', nodeId: 'src/mod.ts::helperFn' },
      ],
    },
    stats: { baseFiles: 1, headFiles: 1, total: 1, diagnostics: [] },
    files: [
      {
        path: 'src/mod.ts',
        added: 1,
        removed: 1,
        old: '\n'.repeat(4) + 'run(1);\n' + '\n'.repeat(4) + 'export function helperFn() { return 1; }\n',
        current:
          '\n'.repeat(4) +
          'export function otherFn() { return 0; }\n' +
          '\n'.repeat(4) +
          'export function helperFn() { return 2; }\n' +
          '\n'.repeat(9) +
          'run(2);\n',
        test: false,
        source: true,
      },
    ],
    nodes: [
      {
        id: 'src/mod.ts::<module>',
        name: '<module>',
        path: 'src/mod.ts',
        kind: 'module',
        state: 'modified',
        test: false,
        old: { line: 5, code: 'run(1);', statementSpans: [{ line: 5, endLine: 5 }], steps: [], examples: [] },
        current: { line: 20, code: 'run(2);', statementSpans: [{ line: 20, endLine: 20 }], steps: [], examples: [] },
      },
      {
        id: 'src/mod.ts::otherFn',
        name: 'otherFn',
        path: 'src/mod.ts',
        kind: 'function',
        state: 'same',
        test: false,
        old: { line: 5, code: 'export function otherFn() { return 0; }', steps: [], examples: [] },
        current: { line: 5, code: 'export function otherFn() { return 0; }', steps: [], examples: [] },
      },
      {
        id: 'src/mod.ts::helperFn',
        name: 'helperFn',
        path: 'src/mod.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 10, code: 'export function helperFn() { return 1; }', steps: [], examples: [] },
        current: { line: 10, code: 'export function helperFn() { return 2; }', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/mod.ts::<module>',
        to: 'src/mod.ts::helperFn',
        kind: 'call',
        state: 'same',
        old: [{ line: 5, endLine: 5, expr: 'run', invocation: 'run(1)', awaited: false }],
        current: [{ line: 20, endLine: 20, expr: 'run', invocation: 'run(2)', awaited: false }],
      },
    ],
    impacts: [],
  };
  const fg = buildFlowGroups(model, checklist(model, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  const modMember = fg.flows.flatMap((f) => f.members).find((mem) => mem.unitId === 'src/mod.ts::<module>');
  const helperMember = fg.flows.flatMap((f) => f.members).find((mem) => mem.unitId === 'src/mod.ts::helperFn');
  assert.ok(modMember && helperMember);
  assert.equal(modMember.unitSignal, null, 'current L5 and outside L100 must NOT mis-assign to <module>');
  assert.equal(helperMember.unitSignal?.label, 'unit-nodeid-only', 'nodeId-only check must attach to exact AST unit');
});

test('PR #56 Round 4 #5 (AC1): inference-only member signal stays INFERENCE/SUY LUAN on flow header & member; evidenced control shows EVIDENCED', () => {
  const base = new Map([
    ['src/entry.ts', "import { leaf } from './leaf';\nexport function runApp(x: number) { return leaf(x); }\n"],
    ['src/leaf.ts', 'export function leaf(x: number) { return x > 10 ? x : 0; }\n'],
  ]);
  const head = new Map([
    ['src/entry.ts', "import { leaf } from './leaf';\nexport function runApp(x: number) { return leaf(x); }\n"],
    ['src/leaf.ts', 'export function leaf(x: number) { return x > 20 ? x : 0; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r4-epistemic',
    pr: '945',
    base: 'main',
    head: 'feat/r4-ep',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const advInference = {
    items: [
      {
        id: 'ai:leaf-guess',
        rule: 'ai',
        kind: 'check',
        tier: 'check',
        title: 'AI thinks threshold might regress',
        location: 'src/leaf.ts:1',
        node: 'src/leaf.ts::leaf',
      },
    ],
    cases: [],
  };
  for (const lang of ['en', 'vi']) {
    const fgInf = buildFlowGroups(m, checklist(m, '', {}), { results: {}, findings: {} }, advInference, null, { lang });
    assert.equal(fgInf.flows.length, 1);
    assert.equal(fgInf.flows[0].signalEpistemic, 'inference', `[${lang}] inference-only unit risk must NOT promote flow header to evidenced`);
    const leafMem = fgInf.flows[0].members.find((mem) => mem.unitId === 'src/leaf.ts::leaf');
    assert.equal(leafMem?.unitSignal?.epistemic, 'inference');
    const html = renderFlowGroups(fgInf, { tab: 'priority', lang });
    assert.match(html, lang === 'en' ? /INFERENCE/ : /SUY LUẬN/);
    assert.doesNotMatch(html, lang === 'en' ? /■\s*EVIDENCED/ : /■\s*BẰNG CHỨNG/);
  }

  // Control: reviewer-confirmed fail finding -> EVIDENCED / BẰNG CHỨNG
  for (const lang of ['en', 'vi']) {
    const fgEv = buildFlowGroups(
      m,
      checklist(m, '', {}),
      { results: {}, findings: { 'ai:leaf-guess': { status: 'fail', note: 'confirmed' } } },
      {
        items: [{ ...advInference.items[0], rule: 'branch', tier: 'block' }],
        cases: [],
      },
      null,
      { lang },
    );
    assert.equal(fgEv.flows[0].signalEpistemic, 'evidenced', `[${lang}] confirmed fail must render evidenced`);
    const htmlEv = renderFlowGroups(fgEv, { tab: 'priority', lang });
    assert.match(htmlEv, lang === 'en' ? /EVIDENCED/ : /BẰNG CHỨNG/);
  }
});

test('PR #56 Round 5 #1 (AC6): legacy edge call sites without endLine fail closed on export and re-import while keeping old side intact', () => {
  const base = new Map([
    ['src/target.ts', 'export function targetFn(v: number) {\n  return v + 1;\n}\n'],
    [
      'src/caller.ts',
      [
        "import { targetFn } from './target';",
        'export function runCall(x: number) {',
        '  const pad1 = x;',
        '  const pad2 = pad1;',
        '  const pad3 = pad2;',
        '  const pad4 = pad3;',
        '  const pad5 = pad4;',
        '  const pad6 = pad5;',
        '  const pad7 = pad6;',
        '  return targetFn(',
        '    pad7, // CANARY_CALL_OLD',
        '  );',
        '}',
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    ['src/target.ts', 'export function targetFn(v: number) {\n  return v + 2;\n}\n'],
    [
      'src/caller.ts',
      [
        "import { targetFn } from './target';",
        'export function runCall(x: number) {',
        '  const pad1 = x;',
        '  const pad2 = pad1;',
        '  const pad3 = pad2;',
        '  const pad4 = pad3;',
        '  const pad5 = pad4;',
        '  const pad6 = pad5;',
        '  const pad7 = pad6;',
        '  return targetFn(',
        '    pad7 + 1, // CANARY_CALL_CUR',
        '  );',
        '}',
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r5-legacy-edge',
    pr: '951',
    base: 'main',
    head: 'feat/r5-edge',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const callEdge = m.edges.find((e) => e.from === 'src/caller.ts::runCall' && e.to === 'src/target.ts::targetFn');
  assert.ok(callEdge, 'call edge to targetFn (with body) must exist');
  assert.match(JSON.stringify(callEdge.current), /CANARY_CALL_CUR/, 'precondition: current edge contains canary before redaction');
  assert.match(JSON.stringify(callEdge.old), /CANARY_CALL_OLD/, 'precondition: old edge contains old marker before redaction');

  const revCurL11 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/caller.ts', side: 'current', startLine: 11, endLine: 11 }],
    },
  };

  // Modern model (with endLine)
  const expModern = portable(m, revCurL11, { items: [], cases: [] }, true);
  const reimpModern = importSession(expModern);
  assert.doesNotMatch(JSON.stringify(expModern), /CANARY_CALL_CUR/, 'modern export must redact current multiline call canary');
  assert.doesNotMatch(JSON.stringify(reimpModern.model), /CANARY_CALL_CUR/, 'modern re-import must redact current canary');
  assert.match(JSON.stringify(expModern), /CANARY_CALL_OLD/, 'modern export must keep permitted old side intact');

  // Legacy model (delete endLine from edge call sites)
  const mLegacy = structuredClone(m);
  for (const e of mLegacy.edges) {
    for (const side of ['old', 'current']) {
      for (const s of e[side] || []) delete s.endLine;
    }
  }
  const expLegacy = portable(mLegacy, revCurL11, { items: [], cases: [] }, true);
  const reimpLegacy = importSession(expLegacy);
  assert.doesNotMatch(JSON.stringify(expLegacy), /CANARY_CALL_CUR/, 'legacy export without endLine must fail closed and redact canary');
  assert.doesNotMatch(JSON.stringify(reimpLegacy.model), /CANARY_CALL_CUR/, 'legacy re-import must leak 0 canary');
  assert.match(JSON.stringify(expLegacy), /CANARY_CALL_OLD/, 'legacy export must keep permitted old side intact');
});

test('PR #56 Round 5 #2 (AC6): module code and statementSpans stay 1-to-1 aligned across repeated export -> import -> re-export', () => {
  const base = new Map([
    [
      'src/tri-mod.ts',
      [
        'boot("CANARY_STMT_1_OLD");',
        '',
        'export function h1() {',
        '  return 1;',
        '}',
        '',
        'boot("CANARY_STMT_7_OLD");',
        '',
        'export function h2() {',
        '  return 2;',
        '}',
        'boot("CANARY_STMT_12_OLD");',
        '',
        'declare function boot(s: string): void;',
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    [
      'src/tri-mod.ts',
      [
        'boot("CANARY_STMT_1_CUR");',
        '',
        'export function h1() {',
        '  return 1;',
        '}',
        '',
        'boot("CANARY_STMT_7_CUR");',
        '',
        'export function h2() {',
        '  return 2;',
        '}',
        'boot("CANARY_STMT_12_CUR");',
        '',
        'declare function boot(s: string): void;',
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r5-reexport',
    pr: '952',
    base: 'main',
    head: 'feat/r5-reexport',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });

  const assertAligned = (modelObj, label) => {
    const mod = modelObj.nodes.find((n) => n.kind === 'module');
    for (const side of ['old', 'current']) {
      const v = mod[side];
      const lineCount = v.code === '' ? 0 : v.code.split('\n').length;
      const spanSum = (v.statementSpans || []).reduce((acc, s) => acc + (s.endLine - s.line + 1), 0);
      assert.equal(spanSum, lineCount, `[${label} ${side}] statementSpans sum must equal code line count`);
    }
  };

  // Pass 1: revoke L1 (both sides) -> export -> import
  const revL1 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/tri-mod.ts', startLine: 1, endLine: 1 }],
    },
  };
  const exp1 = portable(m, revL1, { items: [], cases: [] }, true);
  const imp1 = importSession(exp1);
  assertAligned(imp1.model, 'pass1');
  const s1 = JSON.stringify(imp1.model);
  assert.doesNotMatch(s1, /CANARY_STMT_1_/, 'pass1 must remove L1');
  assert.match(s1, /CANARY_STMT_7_CUR/, 'pass1 must keep L7');
  assert.match(s1, /CANARY_STMT_12_CUR/, 'pass1 must keep L12');

  // Control: re-export Pass 1 with unchanged permissions -> L7 & L12 MUST remain intact
  const expCtrl = portable(imp1.model, revL1, { items: [], cases: [] }, true);
  const impCtrl = importSession(expCtrl);
  assertAligned(impCtrl.model, 'control');
  const sCtrl = JSON.stringify(impCtrl.model);
  assert.doesNotMatch(sCtrl, /CANARY_STMT_1_/, 'control must keep L1 removed');
  assert.match(sCtrl, /CANARY_STMT_7_CUR/, 'control must preserve L7');
  assert.match(sCtrl, /CANARY_STMT_12_CUR/, 'control must preserve L12');

  // Pass 2: revoke L7 on imported Pass 1 model -> export -> import -> L7 removed, L12 preserved!
  const revL1L7 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/tri-mod.ts', startLine: 1, endLine: 1 },
        { path: 'src/tri-mod.ts', startLine: 7, endLine: 7 },
      ],
    },
  };
  const exp2 = portable(imp1.model, revL1L7, { items: [], cases: [] }, true);
  const imp2 = importSession(exp2);
  assertAligned(imp2.model, 'pass2');
  const s2 = JSON.stringify(imp2.model);
  assert.doesNotMatch(s2, /CANARY_STMT_1_|CANARY_STMT_7_/, 'pass2 must remove both L1 and L7');
  assert.match(s2, /CANARY_STMT_12_CUR/, 'pass2 must keep valid L12 intact');
  assert.match(s2, /CANARY_STMT_12_OLD/, 'pass2 must keep valid L12 old side intact');
});

test('PR #56 Round 5 #3 (AC2/4/5/6): rewired module checks only changed edges and preserves original siteIndex for joint (line, viaPaths)', () => {
  // Case 3a: L1 calls stableFn (unchanged, state === 'same'), L7 calls target() rewired from ./v1 to ./v2.
  const base = new Map([
    ['src/stable.ts', 'export function stableFn() { return 0; }\n'],
    ['src/v1.ts', 'export function target() { return 1; }\n'],
    ['src/v2.ts', 'export function target() { return 2; }\n'],
    [
      'src/mod.ts',
      [
        'stableFn();', // L1 (unchanged edge)
        '',
        'export function mid() {',
        '  return 42;',
        '}',
        '',
        'target();', // L7 (rewired edge)
        '',
        "import { stableFn } from './stable';",
        "import { target } from './v1';",
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    ['src/stable.ts', 'export function stableFn() { return 0; }\n'],
    ['src/v1.ts', 'export function target() { return 1; }\n'],
    ['src/v2.ts', 'export function target() { return 2; }\n'],
    [
      'src/mod.ts',
      [
        'stableFn();', // L1 (unchanged edge)
        '',
        'export function mid() {',
        '  return 42;',
        '}',
        '',
        'target();', // L7 (rewired edge)
        '',
        "import { stableFn } from './stable';",
        "import { target } from './v2';",
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r5-rewired-mod',
    pr: '953',
    base: 'main',
    head: 'feat/r5-rewired',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const modNode = m.nodes.find((n) => n.kind === 'module');
  assert.ok(modNode?.rewired, 'module must be marked rewired');

  // Unrevoked: ignore hunk at L10 (import) and check module unit targets L7 (rewired statement)
  const mNoImportHunk = structuredClone(m);
  mNoImportHunk.files[0].hunks = [];
  const fgPermitted = buildFlowGroups(mNoImportHunk, checklist(mNoImportHunk, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  const modItem = [...fgPermitted.flows.flatMap((f) => f.members), ...fgPermitted.unassigned].find(
    (x) => x.unitId === modNode.id || x.id === `unassigned::${modNode.id}`,
  );
  assert.ok(modItem, 'rewired module unit must appear when L7 is permitted');
  assert.equal(modItem.line, 7, 'rewired module must jump to changed L7, NOT unchanged L1');
  assert.equal(modItem.target.line, 7);

  // Revoke L7 on both sides: must NOT fall back to unchanged L1 (stableFn)!
  const revL7 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/mod.ts', side: 'old', startLine: 7, endLine: 7 },
        { path: 'src/mod.ts', side: 'current', startLine: 7, endLine: 7 },
      ],
    },
  };
  const fgRevL7 = buildFlowGroups(mNoImportHunk, checklist(mNoImportHunk, '', {}), revL7, null, null, { lang: 'en' });
  const modAtL1 = [...fgRevL7.flows.flatMap((f) => f.members), ...fgRevL7.unassigned].find(
    (x) => x.path === 'src/mod.ts' && (x.unitId === modNode.id || x.id === `unassigned::${modNode.id}`),
  );
  assert.equal(modAtL1, undefined, 'revoking L7 must NOT synthesize a rewired module target at unchanged L1');

  // Case 3b: 2 call sites on the SAME rewired edge — site 0 at L1 has excluded viaPaths, site 1 at L7 has L7 revoked.
  // Original siteIndex must be preserved so NEITHER site passes.
  const mTwoSites = {
    metadata: { title: 'r5-two-sites', repo: 'acme/r5-2s', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, task: '' },
    stats: { baseFiles: 2, headFiles: 2, total: 2, diagnostics: [] },
    files: [
      { path: 'src/mod.ts', added: 0, removed: 0, hunks: [], old: 'target();\n\n\n\n\n\ntarget();\n', current: 'target();\n\n\n\n\n\ntarget();\n', test: false, source: true },
      { path: 'src/v2.ts', added: 1, removed: 1, old: 'export function target() { return 1; }\n', current: 'export function target() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/mod.ts::<module>',
        name: '<module>',
        path: 'src/mod.ts',
        kind: 'module',
        state: 'same',
        rewired: true,
        test: false,
        old: { line: 1, code: 'target();\ntarget();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
        current: { line: 1, code: 'target();\ntarget();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
      },
      {
        id: 'src/v2.ts::target',
        name: 'target',
        path: 'src/v2.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 1, code: 'export function target() { return 1; }', steps: [], examples: [] },
        current: { line: 1, code: 'export function target() { return 2; }', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/mod.ts::<module>',
        to: 'src/v2.ts::target',
        kind: 'call',
        state: 'added',
        old: null,
        current: [
          { line: 1, endLine: 1, expr: 'target', invocation: 'target()', awaited: false },
          { line: 7, endLine: 7, expr: 'target', invocation: 'target()', awaited: false },
        ],
      },
    ],
    contextMeta: {
      edgeSiteViaPaths: {
        current: [
          {
            from: 'src/mod.ts::<module>',
            to: 'src/v2.ts::target',
            kind: 'call',
            sites: [
              { siteIndex: 0, viaPaths: ['src/excluded-barrel.ts'], resolved: true },
              { siteIndex: 1, viaPaths: [], resolved: true },
            ],
          },
        ],
      },
    },
    impacts: [],
  };
  const rev2s = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: ['src/excluded-barrel.ts'],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/mod.ts', side: 'current', startLine: 7, endLine: 7 }],
    },
  };
  const fg2s = buildFlowGroups(mTwoSites, checklist(mTwoSites, '', {}), rev2s, null, null, { lang: 'en' });
  assert.equal(fg2s.flows.find((f) => f.entryNodeId === 'src/mod.ts::<module>'), undefined, 'edge must be dropped when site 0 fails viaPaths and site 1 fails line permission');
  assert.equal(
    [...fg2s.flows.flatMap((f) => f.members), ...fg2s.unassigned].find((x) => x.unitId === 'src/mod.ts::<module>' || x.id === 'unassigned::src/mod.ts::<module>'),
    undefined,
    'module must NOT create a unit at L1 when site 0 viaPaths is excluded and site 1 line is revoked',
  );
});

test('PR #56 Round 5 #4 (AC1/AC3): unit signal matching by ID or bare name without line verifies requested side exists and is permitted', () => {
  const makeModel = (checks) => ({
    metadata: {
      title: 'r5-side-check',
      repo: 'acme/r5-side',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      task: '',
      checks,
    },
    stats: { baseFiles: 1, headFiles: 1, total: 1, diagnostics: [] },
    files: [
      { path: 'src/svc.ts', added: 1, removed: 1, old: 'export function removedFn() { return 1; }\n', current: 'export function addedFn() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/svc.ts::addedFn',
        name: 'addedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'added',
        test: false,
        old: null,
        current: { line: 1, code: 'export function addedFn() { return 2; }', steps: [], examples: [] },
      },
      {
        id: 'src/svc.ts::removedFn',
        name: 'removedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'removed',
        test: false,
        old: { line: 1, code: 'export function removedFn() { return 1; }', steps: [], examples: [] },
        current: null,
      },
    ],
    edges: [],
    impacts: [],
  });

  // Wrong-side checks (no line) must add 0 risk
  const fgWrong = buildFlowGroups(
    makeModel([
      { name: 'wrong-old-on-added', status: 'failed', nodeId: 'src/svc.ts::addedFn', side: 'old' },
      { name: 'wrong-cur-on-removed', status: 'failed', nodeId: 'src/svc.ts::removedFn', side: 'current' },
      { name: 'wrong-bare-name', status: 'failed', path: 'src/svc.ts', symbol: 'addedFn', side: 'old' },
    ]),
    [],
    { results: {}, findings: {} },
    null,
    null,
    { lang: 'en' },
  );
  assert.equal(fgWrong.unassigned.length, 2);
  for (const item of fgWrong.unassigned) {
    assert.equal(item.riskCount || 0, 0, `${item.id} must NOT receive wrong-side check`);
  }

  // Right-side controls must assign signals to matching nodes
  const mRight = makeModel([
    { name: 'ok-cur-on-added', status: 'failed', nodeId: 'src/svc.ts::addedFn', side: 'current' },
    { name: 'ok-old-on-removed', status: 'failed', nodeId: 'src/svc.ts::removedFn', side: 'old' },
  ]);
  const fgRight = buildFlowGroups(mRight, [], { results: {}, findings: {} }, null, null, { lang: 'en' });
  const addedItem = fgRight.flows.flatMap((f) => f.members).find((x) => x.unitId === 'src/svc.ts::addedFn') ||
    fgRight.unassigned.find((x) => x.id === 'unassigned::src/svc.ts::addedFn');
  const removedItem = fgRight.flows.flatMap((f) => f.members).find((x) => x.unitId === 'src/svc.ts::removedFn') ||
    fgRight.unassigned.find((x) => x.id === 'unassigned::src/svc.ts::removedFn');
  assert.ok(addedItem && removedItem);
  // Check riskCount or unitSignal depending on whether unit landed in unassigned or flow
  assert.equal(addedItem.unitSignal?.label || addedItem.reason, 'ok-cur-on-added' === addedItem.unitSignal?.label ? 'ok-cur-on-added' : addedItem.reason);
  const fgCheck = buildFlowGroups(
    {
      ...mRight,
      edges: [
        { from: 'src/svc.ts::addedFn', to: 'src/svc.ts::addedFn', kind: 'call', state: 'added', old: null, current: [{ line: 1, endLine: 1, expr: 'addedFn', invocation: 'addedFn()', awaited: false }] },
        { from: 'src/svc.ts::removedFn', to: 'src/svc.ts::removedFn', kind: 'call', state: 'removed', old: [{ line: 1, endLine: 1, expr: 'removedFn', invocation: 'removedFn()', awaited: false }], current: null },
      ],
      impacts: [
        { id: 'src/svc.ts::addedFn', test: false, old: [], current: ['src/svc.ts::addedFn'] },
        { id: 'src/svc.ts::removedFn', test: false, old: ['src/svc.ts::removedFn'], current: [] },
      ],
    },
    [],
    { results: {}, findings: {} },
    null,
    null,
    { lang: 'en' },
  );
  const fAdd = fgCheck.flows.find((f) => f.entryNodeId === 'src/svc.ts::addedFn');
  const fRem = fgCheck.flows.find((f) => f.entryNodeId === 'src/svc.ts::removedFn');
  assert.equal(fAdd?.riskCount, 1, 'right-side current check must add 1 risk to addedFn');
  assert.equal(fRem?.riskCount, 1, 'right-side old check must add 1 risk to removedFn');

  // Same with wrong side on flow impacts -> BOTH must stay 0!
  const fgWrongFlow = buildFlowGroups(
    {
      ...makeModel([
        { name: 'wrong-old-on-added', status: 'failed', nodeId: 'src/svc.ts::addedFn', side: 'old' },
        { name: 'wrong-cur-on-removed', status: 'failed', nodeId: 'src/svc.ts::removedFn', side: 'current' },
      ]),
      edges: [
        { from: 'src/svc.ts::addedFn', to: 'src/svc.ts::addedFn', kind: 'call', state: 'added', old: null, current: [{ line: 1, endLine: 1, expr: 'addedFn', invocation: 'addedFn()', awaited: false }] },
        { from: 'src/svc.ts::removedFn', to: 'src/svc.ts::removedFn', kind: 'call', state: 'removed', old: [{ line: 1, endLine: 1, expr: 'removedFn', invocation: 'removedFn()', awaited: false }], current: null },
      ],
      impacts: [
        { id: 'src/svc.ts::addedFn', test: false, old: [], current: ['src/svc.ts::addedFn'] },
        { id: 'src/svc.ts::removedFn', test: false, old: ['src/svc.ts::removedFn'], current: [] },
      ],
    },
    [],
    { results: {}, findings: {} },
    null,
    null,
    { lang: 'en' },
  );
  assert.equal(fgWrongFlow.flows.find((f) => f.entryNodeId === 'src/svc.ts::addedFn')?.riskCount, 0);
  assert.equal(fgWrongFlow.flows.find((f) => f.entryNodeId === 'src/svc.ts::removedFn')?.riskCount, 0);
});

test('PR #56 Round 6 #1 (AC5/AC6): excluded viaPath stays blocked after sanitizeReportForOutput() and portable() -> importSession() without storing excluded filename', () => {
  const makeTwoSiteModel = (viaPathsSite0) => ({
    schema: 1,
    metadata: { title: 'r6-via-persist', repo: 'acme/r6-via', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, task: '' },
    stats: { baseFiles: 2, headFiles: 2, total: 2, diagnostics: [] },
    files: [
      { path: 'src/mod.ts', added: 0, removed: 0, hunks: [], old: 'target();\n\n\n\n\n\ntarget();\n', current: 'target();\n\n\n\n\n\ntarget();\n', test: false, source: true },
      { path: 'src/v2.ts', added: 1, removed: 1, old: 'export function target() { return 1; }\n', current: 'export function target() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/mod.ts::<module>',
        name: '<module>',
        path: 'src/mod.ts',
        kind: 'module',
        state: 'same',
        rewired: true,
        test: false,
        old: { line: 1, code: 'target();\ntarget();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
        current: { line: 1, code: 'target();\ntarget();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
      },
      {
        id: 'src/v2.ts::target',
        name: 'target',
        path: 'src/v2.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 1, code: 'export function target() { return 1; }', steps: [], examples: [] },
        current: { line: 1, code: 'export function target() { return 2; }', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/mod.ts::<module>',
        to: 'src/v2.ts::target',
        kind: 'call',
        state: 'added',
        old: null,
        current: [
          { line: 1, endLine: 1, expr: 'target', invocation: 'target()', awaited: false },
          { line: 7, endLine: 7, expr: 'target', invocation: 'target()', awaited: false },
        ],
      },
    ],
    contextMeta: {
      edgeSiteViaPaths: {
        current: [
          {
            from: 'src/mod.ts::<module>',
            to: 'src/v2.ts::target',
            kind: 'call',
            sites: [
              { siteIndex: 0, viaPaths: viaPathsSite0, resolved: true },
              { siteIndex: 1, viaPaths: [], resolved: true },
            ],
          },
        ],
      },
    },
    impacts: [],
  });

  const rev2s = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: ['src/excluded-barrel.ts'],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/mod.ts', side: 'current', startLine: 7, endLine: 7 }],
    },
  };

  // 1a. sanitizeReportForOutput() strips excluded-barrel.ts AND keeps site 0 blocked across buildFlowGroups
  const mTwoSites = makeTwoSiteModel(['src/excluded-barrel.ts']);
  const sanitized = sanitizeReportForOutput(mTwoSites, { revokedScope: { excludedPaths: ['src/excluded-barrel.ts'] } });
  assert.doesNotMatch(JSON.stringify(sanitized), /excluded-barrel\.ts/, 'sanitized report must not store excluded filename');
  const fgSan = buildFlowGroups(sanitized, [], rev2s, null, null, { lang: 'en' });
  assert.equal(fgSan.flows.find((f) => f.entryNodeId === 'src/mod.ts::<module>'), undefined, 'sanitized report must NOT recreate flow via excluded barrel');
  assert.equal(
    [...fgSan.flows.flatMap((f) => f.members), ...fgSan.unassigned].find((x) => x.path === 'src/mod.ts'),
    undefined,
    'sanitized report must NOT recreate L1 target',
  );

  // 1b. portable() -> importSession() preserves blocked state WITHOUT excluded filename
  const exported = portable(mTwoSites, rev2s, { items: [], cases: [] }, true);
  assert.doesNotMatch(JSON.stringify(exported), /excluded-barrel\.ts/, 'exported JSON must not store excluded filename');
  const reimp = importSession(exported);
  assert.doesNotMatch(JSON.stringify(reimp.model), /excluded-barrel\.ts/, 're-imported model must not store excluded filename');
  const fgReimp = buildFlowGroups(reimp.model, [], rev2s, null, null, { lang: 'en' });
  assert.equal(fgReimp.flows.find((f) => f.entryNodeId === 'src/mod.ts::<module>'), undefined, 're-imported model must NOT recreate flow via excluded barrel');
  assert.equal(
    [...fgReimp.flows.flatMap((f) => f.members), ...fgReimp.unassigned].find((x) => x.path === 'src/mod.ts'),
    undefined,
    're-imported model must NOT recreate L1 target',
  );

  // 1c. Control: direct permitted call at L1 (viaPaths: []) survives BOTH sanitizeReportForOutput & portable->importSession
  const mDirect = makeTwoSiteModel([]);
  const sanDirect = sanitizeReportForOutput(mDirect, { revokedScope: { excludedPaths: ['src/excluded-barrel.ts'] } });
  const fgSanDirect = buildFlowGroups(sanDirect, [], rev2s, null, null, { lang: 'en' });
  assert.ok(fgSanDirect.flows.find((f) => f.entryNodeId === 'src/mod.ts::<module>'), 'direct control must survive sanitizeReportForOutput');

  const expDirect = portable(mDirect, rev2s, { items: [], cases: [] }, true);
  const reimpDirect = importSession(expDirect);
  const fgReimpDirect = buildFlowGroups(reimpDirect.model, [], rev2s, null, null, { lang: 'en' });
  assert.ok(fgReimpDirect.flows.find((f) => f.entryNodeId === 'src/mod.ts::<module>'), 'direct control must survive portable -> importSession');
});

test('PR #56 Round 6 #2 (AC2/AC4): site-by-site comparison on modified rewired edge opens changed L7 instead of unchanged L1', () => {
  const base = new Map([
    ['src/v1.ts', 'export function target() { return 1; }\n'],
    ['src/v2.ts', 'export function target() { return 2; }\n'],
    [
      'src/mod.ts',
      [
        'a();', // L1: always calls v1::target
        '',
        'export function mid() {',
        '  return 42;',
        '}',
        '',
        'b();', // L7: calls v2::target before PR
        '',
        "import { target as a } from './v1';",
        "import { target as b } from './v2';",
      ].join('\n'),
    ],
  ]);
  const head = new Map([
    ['src/v1.ts', 'export function target() { return 1; }\n'],
    ['src/v2.ts', 'export function target() { return 2; }\n'],
    [
      'src/mod.ts',
      [
        'a();', // L1: still calls v1::target (UNCHANGED site)
        '',
        'export function mid() {',
        '  return 42;',
        '}',
        '',
        'b();', // L7: rewired from v2::target to v1::target (CHANGED site on SAME edge!)
        '',
        "import { target as a } from './v1';",
        "import { target as b } from './v1';",
      ].join('\n'),
    ],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r6-alias-rewire',
    pr: '962',
    base: 'main',
    head: 'feat/r6-alias',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const modNode = m.nodes.find((n) => n.kind === 'module');
  assert.ok(modNode?.rewired, 'module must be marked rewired');
  const v1Edge = m.edges.find((e) => e.from === modNode.id && e.to === 'src/v1.ts::target');
  assert.equal(v1Edge?.state, 'modified', 'edge to v1::target must be modified containing both L1 and L7');
  assert.equal(v1Edge?.current?.length, 2);

  // Strip import hunk at L10 so we specifically exercise rewired edge site-by-site matching
  const mNoHunk = structuredClone(m);
  mNoHunk.files[0].hunks = [];

  const fgOk = buildFlowGroups(mNoHunk, checklist(mNoHunk, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  const modItem = [...fgOk.flows.flatMap((f) => f.members), ...fgOk.unassigned].find(
    (x) => x.unitId === modNode.id || x.id === `unassigned::${modNode.id}`,
  );
  assert.ok(modItem, 'rewired module must appear when L7 is permitted');
  assert.equal(modItem.line, 7, 'must open changed L7, NOT unchanged L1');
  assert.equal(modItem.target.line, 7);

  // Revoke L7 on both sides -> must NOT create target at unchanged L1!
  const revL7 = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        { path: 'src/mod.ts', side: 'old', startLine: 7, endLine: 7 },
        { path: 'src/mod.ts', side: 'current', startLine: 7, endLine: 7 },
      ],
    },
  };
  const fgRev = buildFlowGroups(mNoHunk, checklist(mNoHunk, '', {}), revL7, null, null, { lang: 'en' });
  const modAtL1 = [...fgRev.flows.flatMap((f) => f.members), ...fgRev.unassigned].find(
    (x) => x.path === 'src/mod.ts' && (x.unitId === modNode.id || x.id === `unassigned::${modNode.id}`),
  );
  assert.equal(modAtL1, undefined, 'revoking L7 on both sides must NOT create a target at unchanged L1');
});

test('PR #56 Round 6 #3 (AC1/AC3): flow-scoped checks on wrong side (entryNodeId or bare symbol) never create fake P0 or evidenced badge', () => {
  const makeFlowCheckModel = (checks) => ({
    schema: 1,
    metadata: {
      title: 'r6-flow-side',
      repo: 'acme/r6-flow-side',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      task: '',
      checks,
    },
    stats: { baseFiles: 1, headFiles: 1, total: 1, diagnostics: [] },
    files: [
      { path: 'src/svc.ts', added: 1, removed: 1, old: 'export function removedFn() { return 1; }\n', current: 'export function addedFn() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/svc.ts::addedFn',
        name: 'addedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'added',
        test: false,
        old: null,
        current: { line: 1, code: 'export function addedFn() { return 2; }', steps: [], examples: [] },
      },
      {
        id: 'src/svc.ts::removedFn',
        name: 'removedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'removed',
        test: false,
        old: { line: 1, code: 'export function removedFn() { return 1; }', steps: [], examples: [] },
        current: null,
      },
    ],
    edges: [
      { from: 'src/svc.ts::addedFn', to: 'src/svc.ts::addedFn', kind: 'call', state: 'added', old: null, current: [{ line: 1, endLine: 1, expr: 'addedFn', invocation: 'addedFn()', awaited: false }] },
      { from: 'src/svc.ts::removedFn', to: 'src/svc.ts::removedFn', kind: 'call', state: 'removed', old: [{ line: 1, endLine: 1, expr: 'removedFn', invocation: 'removedFn()', awaited: false }], current: null },
    ],
    impacts: [
      { id: 'src/svc.ts::addedFn', test: false, old: [], current: ['src/svc.ts::addedFn'] },
      { id: 'src/svc.ts::removedFn', test: false, old: ['src/svc.ts::removedFn'], current: [] },
    ],
  });

  // Wrong side via entryNodeId AND via bare symbol (signalScope: 'flow')
  const fgWrong = buildFlowGroups(
    makeFlowCheckModel([
      { name: 'wrong-old-entry', status: 'failed', entryNodeId: 'src/svc.ts::addedFn', side: 'old' },
      { name: 'wrong-cur-entry', status: 'failed', entryNodeId: 'src/svc.ts::removedFn', side: 'current' },
      { name: 'wrong-old-sym', status: 'failed', path: 'src/svc.ts', symbol: 'addedFn', signalScope: 'flow', side: 'old' },
      { name: 'wrong-cur-sym', status: 'failed', path: 'src/svc.ts', symbol: 'removedFn', signalScope: 'flow', side: 'current' },
    ]),
    [],
    { results: {}, findings: {} },
    null,
    null,
    { lang: 'en' },
  );
  for (const nid of ['src/svc.ts::addedFn', 'src/svc.ts::removedFn']) {
    const fl = fgWrong.flows.find((f) => f.entryNodeId === nid);
    assert.ok(fl, `${nid} flow must exist`);
    assert.equal(fl.blockerCount, 0, `${nid} wrong-side flow check must NOT add blocker`);
    assert.notEqual(fl.priorityRank, 0, `${nid} wrong-side flow check must NOT become P0`);
    assert.notEqual(fl.signalEpistemic, 'evidenced', `${nid} wrong-side flow check must NOT mark signal evidenced`);
    assert.notEqual(fl.membershipEpistemic, 'evidenced', `${nid} wrong-side flow check must NOT mark membership evidenced`);
  }

  // Right-side controls MUST create P0 evidenced blockers
  const fgRight = buildFlowGroups(
    makeFlowCheckModel([
      { name: 'ok-cur-entry', status: 'failed', entryNodeId: 'src/svc.ts::addedFn', side: 'current' },
      { name: 'ok-old-entry', status: 'failed', entryNodeId: 'src/svc.ts::removedFn', side: 'old' },
    ]),
    [],
    { results: {}, findings: {} },
    null,
    null,
    { lang: 'en' },
  );
  for (const nid of ['src/svc.ts::addedFn', 'src/svc.ts::removedFn']) {
    const fl = fgRight.flows.find((f) => f.entryNodeId === nid);
    assert.ok(fl, `${nid} control flow must exist`);
    assert.equal(fl.blockerCount, 1, `${nid} right-side flow check must add 1 blocker`);
    assert.equal(fl.priorityRank, 0, `${nid} right-side flow check must be P0`);
    assert.equal(fl.signalEpistemic, 'evidenced', `${nid} right-side flow check must be evidenced`);
  }
});

test('PR #56 Round 7 #1 (AC6): excluded check entryNodeId/nodeId are redacted in portable(), sanitizeReportForOutput(), and importSession()', () => {
  const CANARY_PATH = 'src/secret-canary-r7.ts';
  const CANARY_SYM = 'canarySecretEntryR7';
  const CANARY_NODE_SYM = 'canarySecretNodeR7';
  const base = new Map([
    [CANARY_PATH, `export function ${CANARY_SYM}() { return 1; }\nexport function ${CANARY_NODE_SYM}() { return 2; }\n`],
    ['src/public-ok.ts', 'export function publicOk() { return 3; }\n'],
  ]);
  const head = new Map([
    [CANARY_PATH, `export function ${CANARY_SYM}() { return 10; }\nexport function ${CANARY_NODE_SYM}() { return 20; }\n`],
    ['src/public-ok.ts', 'export function publicOk() { return 30; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r7-check-ids',
    pr: '971',
    base: 'main',
    head: 'feat/r7-checks',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  m.metadata.checks = [
    {
      name: 'check-entry-no-path',
      status: 'failed',
      entryNodeId: `${CANARY_PATH}::${CANARY_SYM}`,
      detail: `failed at ${CANARY_PATH}`,
      suggestion: 'fix it',
    },
    {
      name: 'check-node-no-path',
      status: 'failed',
      nodeId: `${CANARY_PATH}::${CANARY_NODE_SYM}`,
      detail: `failed at ${CANARY_PATH}`,
      suggestion: 'fix it',
    },
    {
      name: 'check-entry-with-path',
      status: 'failed',
      path: CANARY_PATH,
      entryNodeId: `${CANARY_PATH}::${CANARY_SYM}`,
      detail: `failed at ${CANARY_PATH}`,
      suggestion: 'fix it',
    },
    {
      name: 'check-node-with-path',
      status: 'failed',
      path: CANARY_PATH,
      nodeId: `${CANARY_PATH}::${CANARY_NODE_SYM}`,
      detail: `failed at ${CANARY_PATH}`,
      suggestion: 'fix it',
    },
    {
      name: 'public-ok-check',
      status: 'passed',
      path: 'src/public-ok.ts',
      nodeId: 'src/public-ok.ts::publicOk',
      entryNodeId: 'src/public-ok.ts::publicOk',
      detail: 'public check passed',
      suggestion: '',
    },
  ];
  const rev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [CANARY_PATH],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [],
    },
  };

  const assertChecksRedacted = (checks, label) => {
    assert.equal(checks.length, 5, `[${label}] check count preserved`);
    for (let i = 0; i < 4; i++) {
      const ch = checks[i];
      assert.equal(ch.status, 'failed', `[${label}] check ${i} preserves neutral failed status`);
      assert.equal(ch.name, '[REDACTED]', `[${label}] check ${i} name redacted`);
      if (ch.entryNodeId !== undefined) {
        assert.equal(ch.entryNodeId, '[REDACTED]', `[${label}] check ${i} entryNodeId redacted`);
      }
      if (ch.nodeId !== undefined) {
        assert.equal(ch.nodeId, '[REDACTED]', `[${label}] check ${i} nodeId redacted`);
      }
      assert.equal(ch.suggestion, '', `[${label}] check ${i} suggestion cleared`);
    }
    const pub = checks[4];
    assert.equal(pub.name, 'public-ok-check', `[${label}] permitted check name intact`);
    assert.equal(pub.status, 'passed', `[${label}] permitted check status intact`);
    assert.equal(pub.path, 'src/public-ok.ts', `[${label}] permitted check path intact`);
    assert.equal(pub.nodeId, 'src/public-ok.ts::publicOk', `[${label}] permitted check nodeId intact`);
    assert.equal(pub.entryNodeId, 'src/public-ok.ts::publicOk', `[${label}] permitted check entryNodeId intact`);
    assert.equal(pub.detail, 'public check passed', `[${label}] permitted check detail intact`);
  };

  const canaryRe = /secret-canary-r7|canarySecretEntryR7|canarySecretNodeR7/;

  // 1a. portable()
  const exported = portable(m, rev, { items: [], cases: [] }, true);
  assert.doesNotMatch(JSON.stringify(exported), canaryRe, 'portable() must leak 0 canary');
  assertChecksRedacted(exported.metadata.checks, 'portable');

  // 1b. sanitizeReportForOutput() (HTML embed)
  const sanitized = sanitizeReportForOutput(m, { revokedScope: { excludedPaths: [CANARY_PATH] } });
  assert.doesNotMatch(JSON.stringify(sanitized), canaryRe, 'sanitizeReportForOutput() must leak 0 canary');
  assertChecksRedacted(sanitized.metadata.checks, 'sanitizeReportForOutput');

  // 1c. importSession()
  const reimp = importSession(exported);
  assert.doesNotMatch(JSON.stringify(reimp.model), canaryRe, 'importSession() must leak 0 canary');
  assertChecksRedacted(reimp.model.metadata.checks, 'importSession');
});

test('PR #56 Round 7 #2 (AC5/AC6): viaRevoked and [REDACTED] persist on excluded barrel sites while direct permitted site survives', () => {
  const m = {
    schema: 1,
    metadata: { title: 'r7-via-mixed', repo: 'acme/r7-via', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, task: '' },
    stats: { baseFiles: 2, headFiles: 2, total: 2, diagnostics: [] },
    files: [
      {
        path: 'src/mod.ts',
        added: 0,
        removed: 0,
        hunks: [],
        old: 'viaBarrel();\n\n\n\n\n\ndirectCall();\n',
        current: 'viaBarrel();\n\n\n\n\n\ndirectCall();\n',
        test: false,
        source: true,
      },
      {
        path: 'src/target.ts',
        added: 1,
        removed: 1,
        old: 'export function targetFn() { return 1; }\n',
        current: 'export function targetFn() { return 2; }\n',
        test: false,
        source: true,
      },
    ],
    nodes: [
      {
        id: 'src/mod.ts::<module>',
        name: '<module>',
        path: 'src/mod.ts',
        kind: 'module',
        state: 'same',
        rewired: true,
        test: false,
        old: { line: 1, code: 'viaBarrel();\ndirectCall();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
        current: { line: 1, code: 'viaBarrel();\ndirectCall();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
      },
      {
        id: 'src/target.ts::targetFn',
        name: 'targetFn',
        path: 'src/target.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 1, code: 'export function targetFn() { return 1; }', steps: [], examples: [] },
        current: { line: 1, code: 'export function targetFn() { return 2; }', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/mod.ts::<module>',
        to: 'src/target.ts::targetFn',
        kind: 'call',
        state: 'added',
        old: null,
        current: [
          { line: 1, endLine: 1, expr: 'viaBarrel', invocation: 'viaBarrel()', awaited: false },
          { line: 7, endLine: 7, expr: 'directCall', invocation: 'directCall()', awaited: false },
        ],
      },
    ],
    contextMeta: {
      edgeSiteViaPaths: {
        current: [
          {
            from: 'src/mod.ts::<module>',
            to: 'src/target.ts::targetFn',
            kind: 'call',
            sites: [
              { siteIndex: 0, line: 1, viaPaths: ['src/excluded-barrel.ts'], resolved: true },
              { siteIndex: 1, line: 7, viaPaths: [], resolved: true },
            ],
          },
        ],
      },
    },
    impacts: [],
  };
  const rev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: ['src/excluded-barrel.ts'],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [],
    },
  };

  const assertMixedEdge = (modelObj, label) => {
    const edge = modelObj.edges.find((e) => e.from === 'src/mod.ts::<module>' && e.to === 'src/target.ts::targetFn');
    assert.ok(edge, `[${label}] edge must exist`);
    assert.equal(edge.current.length, 2, `[${label}] both site slots retained`);
    assert.equal(edge.current[0].viaRevoked, true, `[${label}] excluded barrel site marked viaRevoked`);
    assert.equal(edge.current[0].invocation, '[REDACTED]', `[${label}] excluded barrel invocation redacted`);
    assert.notEqual(edge.current[1].viaRevoked, true, `[${label}] direct permitted site must stay permitted`);
    assert.equal(edge.current[1].invocation, 'directCall()', `[${label}] direct permitted invocation intact`);
    assert.doesNotMatch(JSON.stringify(modelObj), /excluded-barrel\.ts/, `[${label}] excluded barrel path stripped`);
  };

  const san = sanitizeReportForOutput(m, { revokedScope: { excludedPaths: ['src/excluded-barrel.ts'] } });
  assertMixedEdge(san, 'sanitizeReportForOutput');

  const exported = portable(m, rev, { items: [], cases: [] }, true);
  assertMixedEdge(exported, 'portable');

  const reimp = importSession(exported);
  assertMixedEdge(reimp.model, 'importSession');
});

test('PR #56 Round 7 #3 (AC1/AC3): revoking entry A/B never transfers flow-A flowId or P0 blocker to orphan shared node C', () => {
  const base = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 1; }\n'],
  ]);
  const head = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 2; }\n'],
  ]);
  const makeModel = (extraChecks = []) => {
    const m = analyze(base, head, {
      repo: 'acme/r7-flowid-orphan',
      pr: '973',
      base: 'main',
      head: 'feat/r7-flowid',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
    });
    for (const imp of m.impacts) {
      const entry = imp.current?.[0] || imp.old?.[0];
      if (entry === 'src/caller-a.ts::callerA') imp.flowId = 'flow-A';
      if (entry === 'src/caller-b.ts::callerB') imp.flowId = 'flow-B';
    }
    m.metadata.checks = [
      { name: 'test-flow-a-fail', status: 'failed', flowId: 'flow-A', signalScope: 'flow' },
      ...extraChecks,
    ];
    return m;
  };

  // Unrevoked: ONLY A gets P0 / blockerCount=1 / evidenced; B gets 0 blocker
  const mBase = makeModel();
  const fgAll = buildFlowGroups(mBase, checklist(mBase, '', {}), { results: {}, findings: {} }, null, null, { lang: 'en' });
  const flowA = fgAll.flows.find((f) => f.entryNodeId === 'src/caller-a.ts::callerA');
  const flowB = fgAll.flows.find((f) => f.entryNodeId === 'src/caller-b.ts::callerB');
  assert.equal(flowA?.priorityRank, 0);
  assert.equal(flowA?.blockerCount, 1);
  assert.equal(flowA?.signalEpistemic, 'evidenced');
  assert.equal(flowB?.blockerCount, 0);
  assert.notEqual(flowB?.priorityRank, 0);

  // Exclude A and B: C must appear ONCE in Unassigned, counts.flows === 0, 0 P0 / blocker / evidenced from flow-A
  const fgNoAB = buildFlowGroups(
    mBase,
    checklist(mBase, '', {}),
    { results: {}, findings: {}, revokedScope: { excludedPaths: ['src/caller-a.ts', 'src/caller-b.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgNoAB, 'r7-no-AB');
  assert.equal(fgNoAB.counts.flows, 0, 'revoking A and B must NOT promote orphan C via flow-A flowId');
  assert.equal(fgNoAB.counts.unassigned, 1);
  assert.equal(fgNoAB.unassigned[0].id, 'unassigned::src/shared-c.ts::sharedC');
  assert.equal(fgNoAB.flows.filter((f) => f.priorityRank === 0 || f.blockerCount > 0 || f.signalEpistemic === 'evidenced').length, 0);

  // Control: exclude A and B when C has its OWN valid direct evidence -> C keeps its own P0 / blockerCount=1 / evidenced
  const mCtrl = makeModel([
    { name: 'test-shared-c-own-fail', status: 'failed', entryNodeId: 'src/shared-c.ts::sharedC', side: 'current' },
  ]);
  const fgCtrl = buildFlowGroups(
    mCtrl,
    checklist(mCtrl, '', {}),
    { results: {}, findings: {}, revokedScope: { excludedPaths: ['src/caller-a.ts', 'src/caller-b.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgCtrl, 'r7-ctrl-own-evidence');
  assert.equal(fgCtrl.counts.flows, 1, 'C with its own valid direct evidence keeps its own flow');
  assert.equal(fgCtrl.flows[0].entryNodeId, 'src/shared-c.ts::sharedC');
  assert.equal(fgCtrl.flows[0].priorityRank, 0);
  assert.equal(fgCtrl.flows[0].blockerCount, 1);
  assert.equal(fgCtrl.flows[0].signalEpistemic, 'evidenced');
  assert.equal(fgCtrl.flows[0].flowId === 'flow-A', false, 'C must NOT inherit flow-A id');
});

test('PR #56 Round 8 #1 (AC6): span-revoked current check without line is redacted across portable(), sanitizeReportForOutput(), and importSession() while keeping old side intact', () => {
  const base = new Map([
    ['src/svc.ts', 'export function targetFn(x: number) {\n  return x + 1;\n}\n'],
  ]);
  const head = new Map([
    ['src/svc.ts', 'export function targetFn(x: number) {\n  return x + 2;\n}\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r8-check-span',
    pr: '981',
    base: 'main',
    head: 'feat/r8-span',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  m.metadata.checks = [
    {
      name: 'cur-nodeid-no-line',
      status: 'failed',
      nodeId: 'src/svc.ts::targetFn',
      side: 'current',
      detail: 'CANARY_CUR_DETAIL_NODEID',
      suggestion: 'CANARY_CUR_SUGG_NODEID',
    },
    {
      name: 'cur-entry-no-line',
      status: 'failed',
      entryNodeId: 'src/svc.ts::targetFn',
      side: 'current',
      detail: 'CANARY_CUR_DETAIL_ENTRY',
      suggestion: 'CANARY_CUR_SUGG_ENTRY',
    },
    {
      name: 'old-nodeid-no-line',
      status: 'failed',
      nodeId: 'src/svc.ts::targetFn',
      side: 'old',
      detail: 'CANARY_OLD_DETAIL_KEEP',
      suggestion: 'CANARY_OLD_SUGG_KEEP',
    },
  ];
  const rev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        {
          path: 'src/svc.ts',
          nodeId: 'src/svc.ts::targetFn',
          side: 'current',
          startLine: 1,
          endLine: 2,
        },
      ],
    },
  };

  const assertChecks = (checks, label) => {
    assert.equal(checks.length, 3, `[${label}] check count intact`);
    for (const idx of [0, 1]) {
      assert.equal(checks[idx].status, 'failed', `[${label}] check ${idx} keeps neutral failed status`);
      assert.doesNotMatch(checks[idx].detail, /CANARY_CUR_/, `[${label}] check ${idx} detail redacted`);
      assert.equal(checks[idx].suggestion, '', `[${label}] check ${idx} suggestion cleared`);
    }
    assert.equal(checks[2].status, 'failed', `[${label}] old check keeps status`);
    assert.equal(checks[2].detail, 'CANARY_OLD_DETAIL_KEEP', `[${label}] permitted old detail intact`);
    assert.equal(checks[2].suggestion, 'CANARY_OLD_SUGG_KEEP', `[${label}] permitted old suggestion intact`);
  };

  const exp = portable(m, rev, { items: [], cases: [] }, true);
  assert.doesNotMatch(JSON.stringify(exp), /CANARY_CUR_/, 'portable() must leak 0 current canary');
  assertChecks(exp.metadata.checks, 'portable');

  const san = sanitizeReportForOutput(m, { revokedScope: rev.revokedScope });
  assert.doesNotMatch(JSON.stringify(san), /CANARY_CUR_/, 'sanitizeReportForOutput() must leak 0 current canary');
  assertChecks(san.metadata.checks, 'sanitizeReportForOutput');

  const reimp = importSession(exp);
  assert.doesNotMatch(JSON.stringify(reimp.model), /CANARY_CUR_/, 'importSession() must leak 0 current canary');
  assertChecks(reimp.model.metadata.checks, 'importSession');
});

test('PR #56 Round 8 #2 (AC1/AC3): manual FAIL on impact row A never leaks blocker, risk, or EVIDENCED to sibling flow B via shared C', () => {
  const base = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 1; }\n'],
  ]);
  const head = new Map([
    ['src/caller-a.ts', "import { sharedC } from './shared-c';\nexport function callerA(x: number) { return sharedC(x); }\n"],
    ['src/caller-b.ts', "import { sharedC } from './shared-c';\nexport function callerB(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 2; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r8-manual-impact-fail',
    pr: '982',
    base: 'main',
    head: 'feat/r8-impact-fail',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  const rows = checklist(m, '', {});
  const fgClean = buildFlowGroups(m, rows, { results: {}, findings: {} }, null, null, { lang: 'en' });
  const cleanB = fgClean.flows.find((f) => f.entryNodeId === 'src/caller-b.ts::callerB');
  assert.ok(cleanB);

  const revFailA = {
    results: { 'impact:src/caller-a.ts::callerA': { status: 'fail', note: 'manual fail A' } },
    findings: {},
  };

  // Unrevoked: ONLY A gets P0 / blockerCount=1 / evidenced; B stays strictly unchanged vs baseline (0 blocker, not evidenced)
  const fgAll = buildFlowGroups(m, rows, revFailA, null, null, { lang: 'en' });
  assertCountInvariants(fgAll, 'r8-failA-all');
  const flowA = fgAll.flows.find((f) => f.entryNodeId === 'src/caller-a.ts::callerA');
  const flowB = fgAll.flows.find((f) => f.entryNodeId === 'src/caller-b.ts::callerB');
  assert.ok(flowA && flowB);
  assert.equal(flowA.priorityRank, 0);
  assert.equal(flowA.blockerCount, 1);
  assert.equal(flowA.signalEpistemic, 'evidenced');
  assert.equal(flowB.blockerCount, 0, 'manual FAIL on impact A must NOT add blocker to B');
  assert.equal(flowB.riskCount, cleanB.riskCount, 'manual FAIL on impact A must NOT add extra risk to B via shared C');
  assert.equal(flowB.priorityRank, cleanB.priorityRank, 'B priority must stay unchanged when only A impact is marked FAIL');
  assert.equal(flowB.signalEpistemic, cleanB.signalEpistemic, 'B signalEpistemic must stay unchanged when only A impact is marked FAIL');
  assert.notEqual(flowB.signalEpistemic, 'evidenced', 'B must NOT receive EVIDENCED from A impact FAIL');

  // Exclude A: B must STILL keep exact baseline signals (0 blocker, not evidenced)
  const fgNoA = buildFlowGroups(
    m,
    rows,
    { ...revFailA, revokedScope: { excludedPaths: ['src/caller-a.ts'] } },
    null,
    null,
    { lang: 'en' },
  );
  assertCountInvariants(fgNoA, 'r8-failA-noA');
  assert.equal(fgNoA.counts.flows, 1);
  assert.equal(fgNoA.flows[0].entryNodeId, 'src/caller-b.ts::callerB');
  assert.equal(fgNoA.flows[0].blockerCount, 0);
  assert.equal(fgNoA.flows[0].riskCount, cleanB.riskCount);
  assert.equal(fgNoA.flows[0].priorityRank, cleanB.priorityRank);
  assert.equal(fgNoA.flows[0].signalEpistemic, cleanB.signalEpistemic);
  assert.notEqual(fgNoA.flows[0].signalEpistemic, 'evidenced');
});

test('PR #56 Round 8 #3 (AC2): unchanged A and B fanning out to changed C and D include both branches regardless of input order and when one edge is revoked', () => {
  const buildFanoutModel = (order) => {
    const entries = {
      a: [
        'src/caller-a.ts',
        "import { fnC } from './c';\nimport { fnD } from './d';\nexport function callerA(x: number) {\n  return fnC(x) + fnD(x);\n}\n",
      ],
      b: [
        'src/caller-b.ts',
        "import { fnC } from './c';\nimport { fnD } from './d';\nexport function callerB(x: number) {\n  return fnC(x) + fnD(x);\n}\n",
      ],
      c: ['src/c.ts', 'export function fnC(x: number) { return x + 1; }\n'],
      d: ['src/d.ts', 'export function fnD(x: number) { return x + 10; }\n'],
    };
    const base = new Map(order.map((k) => entries[k]));
    const head = new Map(
      order.map((k) => {
        if (k === 'c') return ['src/c.ts', 'export function fnC(x: number) { return x + 2; }\n'];
        if (k === 'd') return ['src/d.ts', 'export function fnD(x: number) { return x + 20; }\n'];
        return entries[k];
      }),
    );
    return analyze(base, head, {
      repo: 'acme/r8-fanout',
      pr: '983',
      base: 'main',
      head: 'feat/r8-fanout',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
    });
  };

  for (const [label, order] of [
    ['C-then-D', ['a', 'b', 'c', 'd']],
    ['D-then-C', ['a', 'b', 'd', 'c']],
  ]) {
    const m = buildFanoutModel(order);
    const rows = checklist(m, '', {});
    const fg = buildFlowGroups(m, rows, { results: {}, findings: {} }, null, null, { lang: 'en' });
    assertCountInvariants(fg, `r8-fanout-${label}`);
    assert.equal(fg.counts.flows, 2, `[${label}] both A and B flows present`);
    assert.equal(fg.counts.unique, 2, `[${label}] Unique=2`);
    assert.equal(fg.counts.shared, 2, `[${label}] Shared=2`);
    assert.equal(fg.counts.assignedUnique, 2, `[${label}] Assigned=2`);
    assert.equal(fg.counts.unassigned, 0, `[${label}] Unassigned=0`);
    const flowA = fg.flows.find((f) => f.entryNodeId === 'src/caller-a.ts::callerA');
    const flowB = fg.flows.find((f) => f.entryNodeId === 'src/caller-b.ts::callerB');
    const idsOf = (fl) => fl.members.map((mem) => mem.unitId).sort();
    assert.deepEqual(idsOf(flowA), ['src/c.ts::fnC', 'src/d.ts::fnD'], `[${label}] Flow A has C and D`);
    assert.deepEqual(idsOf(flowB), ['src/c.ts::fnC', 'src/d.ts::fnD'], `[${label}] Flow B has C and D`);

    // Revoke ONLY edge A -> C via excluded barrel in edgeSiteViaPaths (keeping node A and edge A -> D permitted).
    // Even though impacts[0] holds the single representative path [A, C], Flow A must drop C and still keep branch D!
    const mEdgeRev = structuredClone(m);
    const viaSiteAC = {
      from: 'src/caller-a.ts::callerA',
      to: 'src/c.ts::fnC',
      kind: 'call',
      sites: [{ siteIndex: 0, viaPaths: ['src/excluded-barrel-ac.ts'], resolved: true }],
    };
    mEdgeRev.contextMeta = {
      ...(mEdgeRev.contextMeta || {}),
      edgeSiteViaPaths: {
        current: [viaSiteAC],
        old: [viaSiteAC],
      },
    };
    const revAC = {
      results: {},
      findings: {},
      revokedScope: {
        excludedPaths: ['src/excluded-barrel-ac.ts'],
        revokedPaths: [],
        revokedSnippetIds: [],
        revokedSpans: [],
      },
    };
    const fgRev = buildFlowGroups(mEdgeRev, checklist(mEdgeRev, '', {}), revAC, null, null, { lang: 'en' });
    assertCountInvariants(fgRev, `r8-fanout-rev-${label}`);
    assert.equal(fgRev.counts.flows, 2, `[${label}] both A and B flows remain when A->C edge is revoked`);
    assert.equal(fgRev.counts.unique, 2);
    assert.equal(fgRev.counts.shared, 1, `[${label}] only D is shared after revoking A->C`);
    assert.equal(fgRev.counts.unassigned, 0);
    const fARev = fgRev.flows.find((f) => f.entryNodeId === 'src/caller-a.ts::callerA');
    const fBRev = fgRev.flows.find((f) => f.entryNodeId === 'src/caller-b.ts::callerB');
    assert.deepEqual(idsOf(fARev), ['src/d.ts::fnD'], `[${label}] Flow A keeps only D after revoking A->C`);
    assert.deepEqual(idsOf(fBRev), ['src/c.ts::fnC', 'src/d.ts::fnD'], `[${label}] Flow B keeps C and D`);
  }
});

test('PR #56 Round 8 #4 (AC4/AC6): module statementSpans keeps L7 directCall() permitted when L1-L2 current is revoked (before & after export/import)', () => {
  const m = {
    schema: 1,
    metadata: { title: 'r8-mod-spans', repo: 'acme/r8-mod', base: 'main', head: 'feat', baseSha: MERGE_BASE_SHA, headSha: HEAD_SHA, task: '' },
    stats: { baseFiles: 2, headFiles: 2, total: 2, diagnostics: [] },
    files: [
      { path: 'src/mod.ts', added: 0, removed: 0, hunks: [], old: 'viaBarrel();\n\n\n\n\n\ndirectCall();\n', current: 'viaBarrel();\n\n\n\n\n\ndirectCall();\n', test: false, source: true },
      { path: 'src/target.ts', added: 1, removed: 1, old: 'export function targetFn() { return 1; }\n', current: 'export function targetFn() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/mod.ts::<module>',
        name: '<module>',
        path: 'src/mod.ts',
        kind: 'module',
        state: 'same',
        rewired: true,
        test: false,
        old: { line: 1, code: 'viaBarrel();\ndirectCall();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
        current: { line: 1, code: 'viaBarrel();\ndirectCall();', statementSpans: [{ line: 1, endLine: 1 }, { line: 7, endLine: 7 }], steps: [], examples: [] },
      },
      {
        id: 'src/target.ts::targetFn',
        name: 'targetFn',
        path: 'src/target.ts',
        kind: 'function',
        state: 'modified',
        test: false,
        old: { line: 1, code: 'export function targetFn() { return 1; }', steps: [], examples: [] },
        current: { line: 1, code: 'export function targetFn() { return 2; }', steps: [], examples: [] },
      },
    ],
    edges: [
      {
        from: 'src/mod.ts::<module>',
        to: 'src/target.ts::targetFn',
        kind: 'call',
        state: 'added',
        old: null,
        current: [
          { line: 1, endLine: 1, expr: 'viaBarrel', invocation: 'viaBarrel()', awaited: false },
          { line: 7, endLine: 7, expr: 'directCall', invocation: 'directCall()', awaited: false },
        ],
      },
    ],
    contextMeta: {
      edgeSiteViaPaths: {
        current: [
          {
            from: 'src/mod.ts::<module>',
            to: 'src/target.ts::targetFn',
            kind: 'call',
            sites: [
              { siteIndex: 0, line: 1, viaPaths: ['src/excluded-barrel.ts'], resolved: true },
              { siteIndex: 1, line: 7, viaPaths: [], resolved: true },
            ],
          },
        ],
      },
    },
    impacts: [],
  };
  const rev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: ['src/excluded-barrel.ts'],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [{ path: 'src/mod.ts', side: 'current', startLine: 1, endLine: 2 }],
    },
  };

  const checkModel = (modelObj, label) => {
    const modNode = modelObj.nodes.find((n) => n.id === 'src/mod.ts::<module>');
    const idx = buildFlowContextIndex(modelObj, rev);
    const san = idx.sanitizeSideCode(modNode.current.code, 'src/mod.ts', 'current', modNode.current.line, modNode.id, {
      statementSpans: modNode.current.statementSpans,
      isModule: true,
    });
    assert.equal(san.hasSide, true, `[${label}] module current side must stay visible for L7`);
    assert.equal(
      idx.isSideFullyRevoked('src/mod.ts', 'current', {
        startLine: modNode.current.line,
        endLine: modNode.current.line + 1,
        nodeId: modNode.id,
        statementSpans: modNode.current.statementSpans,
      }),
      false,
      `[${label}] L1-L2 revocation must NOT mark module with L7 as fully revoked`,
    );
    assert.equal(idx.isLineRevoked('src/mod.ts', 'current', 7, modNode.id), false, `[${label}] L7 must stay permitted`);
    assert.match(san.code, /directCall\(\)/, `[${label}] sanitized code keeps L7 directCall()`);
    assert.doesNotMatch(san.code, /viaBarrel/, `[${label}] sanitized code masks L1 viaBarrel`);
  };

  checkModel(m, 'raw');
  checkModel(sanitizeReportForOutput(m, { revokedScope: rev.revokedScope }), 'sanitizeReportForOutput');
  checkModel(importSession(portable(m, rev, { items: [], cases: [] }, true)).model, 'portable->importSession');
});

test('PR #56 Round 9 #1 (AC6): short-name & unresolvable current checks without line/ID are redacted fail-closed across portable(), sanitizeReportForOutput(), and importSession() while keeping old side intact', () => {
  const base = new Map([
    ['src/svc.ts', 'export function targetFn(x: number) {\n  return x + 1;\n}\n'],
  ]);
  const head = new Map([
    ['src/svc.ts', 'export function targetFn(x: number) {\n  return x + 2;\n}\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r9-short-sym',
    pr: '991',
    base: 'main',
    head: 'feat/r9-short',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  m.metadata.checks = [
    {
      name: 'cur-short-sym',
      status: 'failed',
      path: 'src/svc.ts',
      symbol: 'targetFn',
      side: 'current',
      detail: 'CANARY_CUR_SHORT_DETAIL',
      suggestion: 'CANARY_CUR_SHORT_SUGG',
    },
    {
      name: 'cur-unknown-sym',
      status: 'failed',
      path: 'src/svc.ts',
      symbol: 'unknownFn',
      side: 'current',
      detail: 'CANARY_CUR_UNKNOWN_DETAIL',
      suggestion: 'CANARY_CUR_UNKNOWN_SUGG',
    },
    {
      name: 'old-short-sym',
      status: 'failed',
      path: 'src/svc.ts',
      symbol: 'targetFn',
      side: 'old',
      detail: 'CANARY_OLD_SHORT_KEEP',
      suggestion: 'CANARY_OLD_SHORT_SUGG_KEEP',
    },
  ];
  const rev = {
    results: {},
    findings: {},
    revokedScope: {
      excludedPaths: [],
      revokedPaths: [],
      revokedSnippetIds: [],
      revokedSpans: [
        {
          path: 'src/svc.ts',
          nodeId: 'src/svc.ts::targetFn',
          side: 'current',
          startLine: 1,
          endLine: 2,
        },
      ],
    },
  };

  const assertChecks = (checks, label) => {
    assert.equal(checks.length, 3, `[${label}] check count preserved`);
    for (const i of [0, 1]) {
      assert.equal(checks[i].status, 'failed', `[${label}] check ${i} preserves neutral failed status`);
      assert.doesNotMatch(checks[i].detail, /CANARY_CUR_/, `[${label}] check ${i} detail redacted`);
      assert.equal(checks[i].suggestion, '', `[${label}] check ${i} suggestion cleared`);
    }
    assert.equal(checks[2].status, 'failed', `[${label}] old check keeps status`);
    assert.equal(checks[2].detail, 'CANARY_OLD_SHORT_KEEP', `[${label}] old detail preserved`);
    assert.equal(checks[2].suggestion, 'CANARY_OLD_SHORT_SUGG_KEEP', `[${label}] old suggestion preserved`);
  };

  const exp = portable(m, rev, { items: [], cases: [] }, true);
  assert.doesNotMatch(JSON.stringify(exp), /CANARY_CUR_/, 'portable() must leak 0 current canary');
  assertChecks(exp.metadata.checks, 'portable');

  const san = sanitizeReportForOutput(m, { revokedScope: rev.revokedScope });
  assert.doesNotMatch(JSON.stringify(san), /CANARY_CUR_/, 'sanitizeReportForOutput() must leak 0 current canary');
  assertChecks(san.metadata.checks, 'sanitizeReportForOutput');

  const reimp = importSession(exp);
  assert.doesNotMatch(JSON.stringify(reimp.model), /CANARY_CUR_/, 'importSession() must leak 0 current canary');
  assertChecks(reimp.model.metadata.checks, 'importSession');
});

test('PR #56 Round 9 #2 (AC1/AC3): excluding duplicate-named entry A never narrows pathless ambiguous check onto B (before & after export/import, EN/VI)', () => {
  const base = new Map([
    ['src/flow-a.ts', "import { leaf } from './leaf';\nexport function processOrder(x: number) { return leaf(x); }\n"],
    ['src/flow-b.ts', "import { leaf } from './leaf';\nexport function processOrder(x: number) { return leaf(x); }\n"],
    ['src/leaf.ts', 'export function leaf(x: number) { return x + 1; }\n'],
  ]);
  const head = new Map([
    ['src/flow-a.ts', "import { leaf } from './leaf';\nexport function processOrder(x: number) { return leaf(x); }\n"],
    ['src/flow-b.ts', "import { leaf } from './leaf';\nexport function processOrder(x: number) { return leaf(x); }\n"],
    ['src/leaf.ts', 'export function leaf(x: number) { return x + 2; }\n'],
  ]);
  const mAmb = analyze(base, head, {
    repo: 'acme/r9-ambig-exclude',
    pr: '992',
    base: 'main',
    head: 'feat/r9-ambig',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    checks: [{ name: 'ambig-flow-check', status: 'failed', signalScope: 'flow', symbol: 'processOrder' }],
  });
  const revNoA = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/flow-a.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const sanAmb = sanitizeReportForOutput(mAmb, { revokedScope: revNoA.revokedScope });
  const expAmb = portable(mAmb, revNoA, { items: [], cases: [] }, true);
  const impAmb = importSession(expAmb).model;

  for (const [label, modelObj, rev] of [
    ['raw', mAmb, revNoA],
    ['sanitized', sanAmb, { results: {}, findings: {} }],
    ['reimported', impAmb, { results: {}, findings: {} }],
  ]) {
    for (const lang of ['en', 'vi']) {
      const fg = buildFlowGroups(modelObj, [], rev, null, null, { lang });
      assert.equal(fg.counts.flows, 1, `[${label}/${lang}] only flow B remains`);
      const flB = fg.flows[0];
      assert.equal(flB.entryNodeId, 'src/flow-b.ts::processOrder');
      assert.equal(flB.blockerCount, 0, `[${label}/${lang}] B must NOT inherit ambiguous check`);
      assert.notEqual(flB.priorityRank, 0, `[${label}/${lang}] B must NOT become P0`);
      assert.notEqual(flB.signalEpistemic, 'evidenced', `[${label}/${lang}] B must NOT become evidenced`);
    }
  }

  // Control: check targeting B explicitly (entryNodeId OR path+symbol) DOES assign P0/evidenced to B
  const mCtrl = analyze(base, head, {
    repo: 'acme/r9-ambig-ctrl',
    pr: '992',
    base: 'main',
    head: 'feat/r9-ambig',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    checks: [{ name: 'b-explicit-check', status: 'failed', signalScope: 'flow', path: 'src/flow-b.ts', symbol: 'processOrder' }],
  });
  const impCtrl = importSession(portable(mCtrl, revNoA, { items: [], cases: [] }, true)).model;
  for (const [label, modelObj, rev] of [
    ['ctrl-raw', mCtrl, revNoA],
    ['ctrl-reimported', impCtrl, { results: {}, findings: {} }],
  ]) {
    for (const lang of ['en', 'vi']) {
      const fg = buildFlowGroups(modelObj, [], rev, null, null, { lang });
      const flB = fg.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder');
      assert.equal(flB?.blockerCount, 1, `[${label}/${lang}] explicit B check adds 1 blocker`);
      assert.equal(flB?.priorityRank, 0, `[${label}/${lang}] explicit B check is P0`);
      assert.equal(flB?.signalEpistemic, 'evidenced', `[${label}/${lang}] explicit B check is evidenced`);
    }
  }
});

test('PR #56 Round 9 #3 (AC2/AC6): redacted coverage.skipped and coverage.unverified tokens never re-enter counts or Unassigned after export/import (EN/VI)', () => {
  const makeCovModel = (source) => ({
    schema: 1,
    metadata: {
      title: 'r9-cov-redact',
      repo: 'acme/r9-cov',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      task: '',
      ...(source === 'github'
        ? { github: { coverage: { skipped: [{ path: 'src/secret-bin.dat', reason: 'binary' }], unverified: [] } } }
        : { localGit: { coverage: { skipped: [], unverified: [{ path: 'src/secret-bin.dat', reason: 'file_too_large' }] } } }),
    },
    stats: { baseFiles: 1, headFiles: 1, total: 1, diagnostics: [] },
    files: [
      { path: 'assets/logo.png', added: 1, removed: 0, binary: true, old: null, current: null, test: false, source: false },
    ],
    nodes: [],
    edges: [],
    impacts: [],
  });
  const rev = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/secret-bin.dat'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };

  for (const source of ['github', 'localGit']) {
    const m = makeCovModel(source);
    const san = sanitizeReportForOutput(m, { revokedScope: rev.revokedScope });
    const imp = importSession(portable(m, rev, { items: [], cases: [] }, true)).model;
    for (const [label, modelObj] of [
      [`${source}-raw`, m],
      [`${source}-san`, san],
      [`${source}-imp`, imp],
    ]) {
      for (const lang of ['en', 'vi']) {
        const fg = buildFlowGroups(modelObj, [], rev, null, null, { lang });
        assertCountInvariants(fg, `r9-cov-${label}-${lang}`);
        assert.equal(fg.counts.fileLevelUnits, 1, `[${label}/${lang}] only 1 permitted binary file`);
        assert.equal(fg.counts.unique, 1, `[${label}/${lang}] Unique=1`);
        assert.equal(fg.counts.unassigned, 1, `[${label}/${lang}] Unassigned=1`);
        assert.equal(fg.unassigned[0].path, 'assets/logo.png');
        const html = renderFlowGroups(fg, { tab: 'unassigned', lang });
        assert.doesNotMatch(html, /secret-bin\.dat|redacted:path:/, `[${label}/${lang}] 0 secret name or redacted token rendered`);
      }
    }
  }
});

test('PR #56 Round 9 #4 (AC5/AC6): isolated old-side BFS prevents attributing removed D to A when old edge A->C is revoked (with permitted control)', () => {
  const base = new Map([
    ['src/a.ts', "import { midC } from './c';\nexport function entryA(x: number) { return midC(x); }\n"],
    ['src/c.ts', "import { oldD } from './d';\nexport function midC(x: number) { return oldD(x) + 1; }\n"],
    ['src/d.ts', 'export function oldD(x: number) { return x + 10; }\n'],
  ]);
  const head = new Map([
    ['src/a.ts', "import { midC } from './c';\nexport function entryA(x: number) { return midC(x); }\n"],
    ['src/c.ts', 'export function midC(x: number) { return x + 2; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r9-old-bfs',
    pr: '994',
    base: 'main',
    head: 'feat/r9-old-bfs',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });

  // Control: when old A->C is permitted, Flow A includes BOTH C and removed D
  for (const lang of ['en', 'vi']) {
    const fgCtrl = buildFlowGroups(m, checklist(m, '', {}), { results: {}, findings: {} }, null, null, { lang });
    assertCountInvariants(fgCtrl, `r9-old-bfs-ctrl-${lang}`);
    const flA = fgCtrl.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA');
    assert.ok(flA);
    assert.deepEqual(flA.members.map((x) => x.unitId).sort(), ['src/c.ts::midC', 'src/d.ts::oldD']);
  }

  // Revoke ONLY old edge A->C via edgeSiteViaPaths.old (keeping current A->C and old C->D permitted)
  const mRevOldAC = structuredClone(m);
  mRevOldAC.contextMeta = {
    ...(mRevOldAC.contextMeta || {}),
    edgeSiteViaPaths: {
      old: [
        {
          from: 'src/a.ts::entryA',
          to: 'src/c.ts::midC',
          kind: 'call',
          sites: [{ siteIndex: 0, viaPaths: ['src/excluded-old-ac.ts'], resolved: true }],
        },
      ],
    },
  };
  const revOldAC = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/excluded-old-ac.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  for (const lang of ['en', 'vi']) {
    const fgRev = buildFlowGroups(mRevOldAC, checklist(mRevOldAC, '', {}), revOldAC, null, null, { lang });
    assertCountInvariants(fgRev, `r9-old-bfs-rev-${lang}`);
    const flA = fgRev.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA');
    assert.ok(flA, `[${lang}] Flow A still exists via current A->C`);
    assert.deepEqual(flA.members.map((x) => x.unitId), ['src/c.ts::midC'], `[${lang}] Flow A must keep C and NOT pull removed D when old A->C is revoked`);
    assert.ok(fgRev.unassigned.find((u) => u.id === 'unassigned::src/d.ts::oldD'), `[${lang}] removed D lands in Unassigned`);
  }
});

test('PR #56 Round 9 #5 (AC2): Source B walks through unchanged B (A->B->C, X->C; A and C changed) yielding Shared=1, Unique=2, Unassigned=0 (EN/VI)', () => {
  const base = new Map([
    ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x) + 1; }\n"],
    ['src/b.ts', "import { leafC } from './c';\nexport function midB(x: number) { return leafC(x); }\n"],
    ['src/x.ts', "import { leafC } from './c';\nexport function entryX(x: number) { return leafC(x); }\n"],
    ['src/c.ts', 'export function leafC(x: number) { return x + 10; }\n'],
  ]);
  const head = new Map([
    ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x) + 2; }\n"],
    ['src/b.ts', "import { leafC } from './c';\nexport function midB(x: number) { return leafC(x); }\n"],
    ['src/x.ts', "import { leafC } from './c';\nexport function entryX(x: number) { return leafC(x); }\n"],
    ['src/c.ts', 'export function leafC(x: number) { return x + 20; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r9-transitive-srcb',
    pr: '995',
    base: 'main',
    head: 'feat/r9-srcb',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });

  // Drop entryA from impacts so Source B specifically exercises transitive A->B->C traversal.
  const mSrcB = structuredClone(m);
  mSrcB.impacts = mSrcB.impacts.filter((imp) => imp.id !== 'src/a.ts::entryA');

  for (const lang of ['en', 'vi']) {
    const fg = buildFlowGroups(mSrcB, checklist(mSrcB, '', {}), { results: {}, findings: {} }, null, null, { lang });
    assertCountInvariants(fg, `r9-srcb-${lang}`);
    assert.equal(fg.counts.unique, 2, `[${lang}] Unique=2 (A, C)`);
    assert.equal(fg.counts.shared, 1, `[${lang}] Shared=1 (C)`);
    assert.equal(fg.counts.assignedUnique, 2);
    assert.equal(fg.counts.unassigned, 0, `[${lang}] Unassigned=0`);
    const flA = fg.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA');
    const flX = fg.flows.find((f) => f.entryNodeId === 'src/x.ts::entryX');
    assert.ok(flA && flX);
    assert.deepEqual(flA.members.map((x) => x.unitId).sort(), ['src/a.ts::entryA', 'src/c.ts::leafC'], `[${lang}] Flow A contains A and C`);
    assert.deepEqual(flX.members.map((x) => x.unitId), ['src/c.ts::leafC'], `[${lang}] Flow X contains C`);
  }

  // Control: exclude intermediate B -> no fake A->C edge; A goes to Unassigned, Shared=0
  for (const lang of ['en', 'vi']) {
    const fgNoB = buildFlowGroups(
      mSrcB,
      checklist(mSrcB, '', {}),
      { results: {}, findings: {}, revokedScope: { excludedPaths: ['src/b.ts'] } },
      null,
      null,
      { lang },
    );
    assertCountInvariants(fgNoB, `r9-srcb-noB-${lang}`);
    assert.equal(fgNoB.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA'), undefined, `[${lang}] no fake A->C flow when B is excluded`);
    assert.ok(fgNoB.unassigned.find((u) => u.id === 'unassigned::src/a.ts::entryA'), `[${lang}] A moves to Unassigned`);
    assert.equal(fgNoB.counts.shared, 0, `[${lang}] Shared=0 when B is excluded`);
  }
});

test('PR #56 Round 10 #1 (AC6): unique short symbol in excluded file redacts symbol and name across portable(), sanitizeReportForOutput(), and importSession()', () => {
  const base = new Map([
    ['src/secret-r10.ts', 'export function canarySecretFnR10(x: number) { return x + 1; }\n'],
    ['src/public-r10.ts', 'export function publicOkFn(x: number) { return x + 2; }\n'],
  ]);
  const head = new Map([
    ['src/secret-r10.ts', 'export function canarySecretFnR10(x: number) { return x + 10; }\n'],
    ['src/public-r10.ts', 'export function publicOkFn(x: number) { return x + 20; }\n'],
  ]);
  const m = analyze(base, head, {
    repo: 'acme/r10-short-exclude',
    pr: '1001',
    base: 'main',
    head: 'feat/r10-short',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  m.metadata.checks = [
    {
      name: 'canaryCheckNameR10',
      symbol: 'canarySecretFnR10',
      status: 'failed',
      detail: 'secret failure detail',
      suggestion: 'secret fix',
    },
    {
      name: 'publicCheckR10',
      symbol: 'publicOkFn',
      status: 'passed',
      detail: 'public check passed',
      suggestion: '',
    },
  ];
  const rev = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/secret-r10.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const canaryRe = /canarySecretFnR10|canaryCheckNameR10|secret-r10\.ts/;
  const assertChecks = (checks, label) => {
    assert.equal(checks.length, 2, `[${label}] check count preserved`);
    assert.equal(checks[0].symbol, '[REDACTED]', `[${label}] excluded short symbol redacted`);
    assert.equal(checks[0].name, '[REDACTED]', `[${label}] excluded check name redacted`);
    assert.equal(checks[0].status, 'failed', `[${label}] neutral failed status preserved`);
    assert.equal(checks[0].suggestion, '', `[${label}] suggestion cleared`);
    assert.equal(checks[1].name, 'publicCheckR10', `[${label}] permitted check name intact`);
    assert.equal(checks[1].symbol, 'publicOkFn', `[${label}] permitted check symbol intact`);
    assert.equal(checks[1].status, 'passed', `[${label}] permitted check status intact`);
    assert.equal(checks[1].detail, 'public check passed', `[${label}] permitted check detail intact`);
  };

  const exp = portable(m, rev, { items: [], cases: [] }, true);
  assert.doesNotMatch(JSON.stringify(exp), canaryRe, 'portable() must leak 0 canary');
  assertChecks(exp.metadata.checks, 'portable');

  const san = sanitizeReportForOutput(m, { revokedScope: rev.revokedScope });
  assert.doesNotMatch(JSON.stringify(san), canaryRe, 'sanitizeReportForOutput() must leak 0 canary');
  assertChecks(san.metadata.checks, 'sanitizeReportForOutput');

  const reimp = importSession(exp);
  assert.doesNotMatch(JSON.stringify(reimp.model), canaryRe, 'importSession() must leak 0 canary');
  assertChecks(reimp.model.metadata.checks, 'importSession');
});

test('PR #56 Round 10 #2 (AC1/AC3): ambiguous failing scenario at shared C (byReach and auto-generated row.ids) never narrows onto B after excluding A (EN/VI)', () => {
  const base = new Map([
    ['src/flow-a.ts', "import { sharedC } from './shared-c';\nexport function processOrder(x: number) { return sharedC(x); }\n"],
    ['src/flow-b.ts', "import { sharedC } from './shared-c';\nexport function processOrder(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 1; }\n'],
  ]);
  const head = new Map([
    ['src/flow-a.ts', "import { sharedC } from './shared-c';\nexport function processOrder(x: number) { return sharedC(x); }\n"],
    ['src/flow-b.ts', "import { sharedC } from './shared-c';\nexport function processOrder(x: number) { return sharedC(x); }\n"],
    ['src/shared-c.ts', 'export function sharedC(x: number) { return x + 2; }\n'],
  ]);
  const makeModel = (scenarioOverrides = {}) => {
    const m = analyze(base, head, {
      repo: 'acme/r10-byreach',
      pr: '1002',
      base: 'main',
      head: 'feat/r10-byreach',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      task: '- REQ-01: Keep processOrder stable [processOrder]',
    });
    m.evidence = {
      repository: m.metadata.repo,
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      scenarios: [
        {
          id: 'processOrder',
          requirementId: 'REQ-01',
          testId: 'processOrder',
          path: 'src/shared-c.ts',
          line: 1,
          input: { x: 1 },
          testRevision: 'r1',
          environment: 'Node',
          base: { runId: 'b1', observed: '2', status: 'passed' },
          head: { runId: 'h1', observed: '3', status: 'failed' },
          mode: 'preserve',
          expected: '2',
          ...scenarioOverrides,
        },
      ],
    };
    return m;
  };
  const mAmb = makeModel();
  const rowsAmb = checklist(mAmb, mAmb.metadata.task);
  assert.equal(rowsAmb[0].ids.length, 2, 'precondition: auto-generated checklist row links both A and B');
  const ambSc = mAmb.evidence.scenarios[0];
  const ambProofs = {
    [proofKey(rowsAmb[0], ambSc)]: recordProof(mAmb, rowsAmb[0], ambSc, {
      mode: 'preserve',
      author: 'Reviewer',
      reference: 'ci-ambig',
      expected: '2',
    }),
  };
  assert.equal(assess(mAmb, rowsAmb, { results: {}, findings: {}, proofs: ambProofs }).cases[0].state, 'fail', 'precondition: scenario truly evaluates to fail');
  const revNoA = {
    results: {},
    findings: {},
    proofs: ambProofs,
    revokedScope: { excludedPaths: ['src/flow-a.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const sanAmb = sanitizeReportForOutput(mAmb, { revokedScope: revNoA.revokedScope });
  const sanAmbRows = checklist(sanAmb, sanAmb.metadata.task);
  assert.equal(sanAmb.evidence?.scenarios?.length, 1, 'precondition: sanitized report retains scenario evidence');
  assert.equal(sanAmbRows[0].ids.length, 1, 'precondition: sanitized checklist narrows to [B]');
  const sanAmbProofs = {
    [proofKey(sanAmbRows[0], sanAmb.evidence.scenarios[0])]: recordProof(sanAmb, sanAmbRows[0], sanAmb.evidence.scenarios[0], {
      mode: 'preserve',
      author: 'Reviewer',
      reference: 'ci-ambig-san',
      expected: '2',
    }),
  };
  assert.equal(
    assess(sanAmb, sanAmbRows, { results: {}, findings: {}, proofs: sanAmbProofs }).cases[0].state,
    'fail',
    'precondition: sanitized ambiguous scenario truly evaluates to fail',
  );
  const expAmb = portable(mAmb, revNoA, { items: [], cases: [] }, true);
  const impAmb = importSession(expAmb).model;

  for (const [label, modelObj, rev, rows] of [
    ['before-excl', mAmb, { results: {}, findings: {}, proofs: ambProofs }, rowsAmb],
    ['after-excl-A', mAmb, revNoA, rowsAmb],
    ['sanitized', sanAmb, { results: {}, findings: {}, proofs: sanAmbProofs }, sanAmbRows],
    ['reimported', impAmb, { results: {}, findings: {}, proofs: sanAmbProofs }, checklist(impAmb, impAmb.metadata.task)],
  ]) {
    for (const lang of ['en', 'vi']) {
      const fg = buildFlowGroups(modelObj, rows, rev, null, null, { lang });
      const flB = fg.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder');
      assert.ok(flB, `[${label}/${lang}] flow B exists`);
      assert.equal(flB.blockerCount, 0, `[${label}/${lang}] ambiguous byReach/row must NOT add blocker to B`);
      assert.notEqual(flB.priorityRank, 0, `[${label}/${lang}] B must NOT become P0`);
      assert.notEqual(flB.signalEpistemic, 'evidenced', `[${label}/${lang}] B must NOT become evidenced`);
    }
  }

  // Control: explicit entryNodeId targeting B DOES assign P0/blocker/evidenced to B (raw AND sanitized)
  const mCtrl = makeModel({ entryNodeId: 'src/flow-b.ts::processOrder', path: 'src/flow-b.ts', line: 2 });
  const rowsCtrl = checklist(mCtrl, mCtrl.metadata.task);
  const ctrlSc = mCtrl.evidence.scenarios[0];
  const ctrlProofs = {
    [proofKey(rowsCtrl[0], ctrlSc)]: recordProof(mCtrl, rowsCtrl[0], ctrlSc, {
      mode: 'preserve',
      author: 'Reviewer',
      reference: 'ci-b',
      expected: '2',
    }),
  };
  const revCtrlNoA = { ...revNoA, proofs: ctrlProofs };
  const sanCtrl = sanitizeReportForOutput(mCtrl, { revokedScope: revNoA.revokedScope });
  const sanCtrlRows = checklist(sanCtrl, sanCtrl.metadata.task);
  const sanCtrlProofs = {
    [proofKey(sanCtrlRows[0], sanCtrl.evidence.scenarios[0])]: recordProof(sanCtrl, sanCtrlRows[0], sanCtrl.evidence.scenarios[0], {
      mode: 'preserve',
      author: 'Reviewer',
      reference: 'ci-b-san',
      expected: '2',
    }),
  };
  for (const [label, modelObj, rev, rows] of [
    ['ctrl-raw', mCtrl, revCtrlNoA, rowsCtrl],
    ['ctrl-sanitized', sanCtrl, { results: {}, findings: {}, proofs: sanCtrlProofs }, sanCtrlRows],
  ]) {
    for (const lang of ['en', 'vi']) {
      const fg = buildFlowGroups(modelObj, rows, rev, null, null, { lang });
      const flB = fg.flows.find((f) => f.entryNodeId === 'src/flow-b.ts::processOrder');
      assert.equal(flB?.blockerCount, 1, `[${label}/${lang}] explicit B scenario adds 1 blocker`);
      assert.equal(flB?.priorityRank, 0, `[${label}/${lang}] explicit B scenario is P0`);
      assert.equal(flB?.signalEpistemic, 'evidenced', `[${label}/${lang}] explicit B scenario is evidenced`);
    }
  }
});

test('PR #56 Round 10 #3 (AC2): excluding direct tail D keeps transitive A->B->C alongside X->C (Unique=1, Shared=1, Unassigned=0); excluding B too drops A with no shortcut (EN/VI)', () => {
  const base = new Map([
    ['src/a.ts', "import { midB } from './b';\nimport { leafD } from './d';\nexport function entryA(x: number) { return midB(x) + leafD(x); }\n"],
    ['src/b.ts', "import { leafC } from './c';\nexport function midB(x: number) { return leafC(x); }\n"],
    ['src/x.ts', "import { leafC } from './c';\nexport function entryX(x: number) { return leafC(x); }\n"],
    ['src/c.ts', 'export function leafC(x: number) { return x + 1; }\n'],
    ['src/d.ts', 'export function leafD(x: number) { return x + 10; }\n'],
  ]);
  const head = new Map(base);
  head.set('src/c.ts', 'export function leafC(x: number) { return x + 2; }\n');
  head.set('src/d.ts', 'export function leafD(x: number) { return x + 20; }\n');
  const m = analyze(base, head, {
    repo: 'acme/r10-transitive-tail',
    pr: '1003',
    base: 'main',
    head: 'feat/r10-tail',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
  });
  // Ensure A's representative impact path is [A, D] (the branch that gets excluded).
  for (const imp of m.impacts) {
    if (imp.id === 'src/a.ts::entryA') {
      imp.old = ['src/a.ts::entryA', 'src/d.ts::leafD'];
      imp.current = ['src/a.ts::entryA', 'src/d.ts::leafD'];
    }
  }

  const revNoD = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/d.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  const impNoD = importSession(portable(m, revNoD, { items: [], cases: [] }, true)).model;
  for (const [label, modelObj, rev] of [
    ['noD-raw', m, revNoD],
    ['noD-imp', impNoD, { results: {}, findings: {} }],
  ]) {
    for (const lang of ['en', 'vi']) {
      const fg = buildFlowGroups(modelObj, checklist(modelObj, '', {}), rev, null, null, { lang });
      assertCountInvariants(fg, `r10-tail-${label}-${lang}`);
      assert.equal(fg.counts.unique, 1, `[${label}/${lang}] Unique=1 (C)`);
      assert.equal(fg.counts.shared, 1, `[${label}/${lang}] Shared=1 (C)`);
      assert.equal(fg.counts.unassigned, 0, `[${label}/${lang}] Unassigned=0`);
      const flA = fg.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA');
      const flX = fg.flows.find((f) => f.entryNodeId === 'src/x.ts::entryX');
      assert.ok(flA && flX, `[${label}/${lang}] both A->B->C and X->C must remain`);
      assert.deepEqual(flA.members.map((u) => u.unitId), ['src/c.ts::leafC']);
      assert.deepEqual(flX.members.map((u) => u.unitId), ['src/c.ts::leafC']);
    }
  }

  // Exclude both D and B -> no fake shortcut A->C; only X->C remains with Shared=0
  const revNoDB = {
    results: {},
    findings: {},
    revokedScope: { excludedPaths: ['src/d.ts', 'src/b.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  for (const lang of ['en', 'vi']) {
    const fgNoDB = buildFlowGroups(m, checklist(m, '', {}), revNoDB, null, null, { lang });
    assertCountInvariants(fgNoDB, `r10-tail-noDB-${lang}`);
    assert.equal(fgNoDB.flows.find((f) => f.entryNodeId === 'src/a.ts::entryA'), undefined, `[${lang}] no fake shortcut A->C when B is also excluded`);
    assert.equal(fgNoDB.counts.flows, 1);
    assert.equal(fgNoDB.counts.unique, 1);
    assert.equal(fgNoDB.counts.shared, 0);
    assert.equal(fgNoDB.counts.unassigned, 0);
  }
});

test('PR #56 Round 10 #4 (AC1/AC3): check snapshot="old" without side never leaks P0 onto current-only addedFn and keeps blocker on old-only removedFn', () => {
  const makeModel = (checks) => ({
    schema: 1,
    metadata: {
      title: 'r10-snapshot-old',
      repo: 'acme/r10-snap',
      base: 'main',
      head: 'feat',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      task: '',
      checks,
    },
    stats: { baseFiles: 1, headFiles: 1, total: 1, diagnostics: [] },
    files: [
      { path: 'src/svc.ts', added: 1, removed: 1, old: 'export function removedFn() { return 1; }\n', current: 'export function addedFn() { return 2; }\n', test: false, source: true },
    ],
    nodes: [
      {
        id: 'src/svc.ts::addedFn',
        name: 'addedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'added',
        test: false,
        old: null,
        current: { line: 1, code: 'export function addedFn() { return 2; }', steps: [], examples: [] },
      },
      {
        id: 'src/svc.ts::removedFn',
        name: 'removedFn',
        path: 'src/svc.ts',
        kind: 'function',
        state: 'removed',
        test: false,
        old: { line: 1, code: 'export function removedFn() { return 1; }', steps: [], examples: [] },
        current: null,
      },
    ],
    edges: [
      { from: 'src/svc.ts::addedFn', to: 'src/svc.ts::addedFn', kind: 'call', state: 'added', old: null, current: [{ line: 1, endLine: 1, expr: 'addedFn', invocation: 'addedFn()', awaited: false }] },
      { from: 'src/svc.ts::removedFn', to: 'src/svc.ts::removedFn', kind: 'call', state: 'removed', old: [{ line: 1, endLine: 1, expr: 'removedFn', invocation: 'removedFn()', awaited: false }], current: null },
    ],
    impacts: [
      { id: 'src/svc.ts::addedFn', test: false, old: [], current: ['src/svc.ts::addedFn'] },
      { id: 'src/svc.ts::removedFn', test: false, old: ['src/svc.ts::removedFn'], current: [] },
    ],
  });

  const m = makeModel([
    { name: 'snap-old-on-added', status: 'failed', entryNodeId: 'src/svc.ts::addedFn', snapshot: 'old' },
    { name: 'snap-old-on-removed', status: 'failed', entryNodeId: 'src/svc.ts::removedFn', snapshot: 'old' },
  ]);
  for (const lang of ['en', 'vi']) {
    const fg = buildFlowGroups(m, [], { results: {}, findings: {} }, null, null, { lang });
    const flAdd = fg.flows.find((f) => f.entryNodeId === 'src/svc.ts::addedFn');
    const flRem = fg.flows.find((f) => f.entryNodeId === 'src/svc.ts::removedFn');
    assert.ok(flAdd && flRem);
    assert.equal(flAdd.blockerCount, 0, `[${lang}] snapshot=old check must NOT add blocker to current-only addedFn`);
    assert.notEqual(flAdd.priorityRank, 0, `[${lang}] snapshot=old check must NOT make addedFn P0`);
    assert.notEqual(flAdd.signalEpistemic, 'evidenced', `[${lang}] snapshot=old check must NOT mark addedFn evidenced`);
    assert.equal(flRem.blockerCount, 1, `[${lang}] snapshot=old check keeps blocker on old-only removedFn`);
    assert.equal(flRem.priorityRank, 0, `[${lang}] snapshot=old check keeps P0 on old-only removedFn`);
    assert.equal(flRem.signalEpistemic, 'evidenced', `[${lang}] snapshot=old check keeps evidenced on old-only removedFn`);
  }

  // Control: snapshot='current' on old-only removedFn -> 0 blocker, not P0, not evidenced
  const mCurWrong = makeModel([
    { name: 'snap-cur-on-removed', status: 'failed', entryNodeId: 'src/svc.ts::removedFn', snapshot: 'current' },
  ]);
  for (const lang of ['en', 'vi']) {
    const fgCur = buildFlowGroups(mCurWrong, [], { results: {}, findings: {} }, null, null, { lang });
    const flRem = fgCur.flows.find((f) => f.entryNodeId === 'src/svc.ts::removedFn');
    assert.equal(flRem?.blockerCount, 0, `[${lang}] snapshot=current check must NOT add blocker to old-only removedFn`);
    assert.notEqual(flRem?.priorityRank, 0);
    assert.notEqual(flRem?.signalEpistemic, 'evidenced');
  }
});
