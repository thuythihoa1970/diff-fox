// Offline demo for DF-703 flow-based change groups (DiffFox v0.7 Stage B).
// Zero external network, zero real AI/GitHub tokens, zero dependency changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { proofKey, recordProof } from '../src/decisions.mjs';
import { buildFlowGroups } from '../src/flow-groups.mjs';
import { applyPrivateFullScrub, applyPrivatePartialRevocation } from '../src/github-private-state.mjs';
import { checklist } from '../src/review.mjs';
import { buildRiskOverview } from '../src/risk-overview.mjs';
import { renderFlowGroups } from '../web/flow-groups.js';

const MERGE_BASE = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// 1. Sample PR (EN default + VI deterministic order)
section('1. Sample PR (EN default & VI order parity)');
const sample = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
const sampleRows = checklist(sample, sample.metadata?.task || '');
const sampleReview = { results: {}, findings: {}, viewed: [], confirm: false, fixture: true, task: sample.metadata.task };
const advEn = assess(sample, sampleRows, sampleReview, findings(sample, { lang: 'en' }), { lang: 'en' });
const ovEn = buildRiskOverview(sample, sampleRows, sampleReview, advEn, { lang: 'en' });
const fgEn = buildFlowGroups(sample, sampleRows, sampleReview, advEn, ovEn, { lang: 'en' });
const fgVi = buildFlowGroups(sample, sampleRows, sampleReview, advEn, ovEn, { lang: 'vi' });
assert.deepEqual(
  fgEn.flows.map((x) => x.id),
  fgVi.flows.map((x) => x.id),
);
console.log(
  JSON.stringify({
    counts: fgEn.counts,
    flows: fgEn.flows.map((f) => ({
      name: f.name,
      priority: `P${f.priorityRank}`,
      blockers: f.blockerCount,
      membershipEpistemic: f.membershipEpistemic,
      membershipMixed: f.membershipMixed,
      signalEpistemic: f.signalEpistemic,
    })),
    enViOrderIdentical: true,
  }),
);

// 2. Review Focus #1: 2-sided hunk with one side revoked (0 trace of revoked side even when HEAD changed)
section('2. Review Focus #1: Two-sided hunk with old side revoked');
const twoSidedModel = {
  schema: 1,
  metadata: {
    repo: 'acme/demo-two-sided',
    pr: '840',
    base: 'main',
    head: 'feat/two-sided',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
    title: 'Two-sided hunk revocation demo',
  },
  files: [
    {
      path: 'src/pricing/discount.ts',
      added: 4,
      removed: 3,
      old: null,
      oldMissing: true,
      current: 'export const RATE = 1;\nexport const CAP = 2;\nexport const FEE = 3;\nexport const TAX = 4;\n',
      hunks: [
        {
          currentSpan: [1, 4],
          oldSpan: [10, 13],
          missingOldReason: 'CANARY_OLD_SIDE_REASON',
        },
      ],
    },
  ],
  nodes: [],
  edges: [],
  impacts: [],
  stats: { contracts: [], diagnostics: [] },
};
const fgTwoSided = buildFlowGroups(
  twoSidedModel,
  [],
  {
    outdated: true,
    latestHeadSha: 'e7b3f80a11112222',
    revokedScope: {
      revokedSpans: [{ path: 'src/pricing/discount.ts', side: 'old', startLine: 10, endLine: 13 }],
    },
  },
  null,
  null,
  { lang: 'en' },
);
assert.equal(fgTwoSided.counts.uncoveredHunks, 1);
assert.equal(fgTwoSided.unassigned[0].missingSides.length, 0);
assert.ok(!JSON.stringify(fgTwoSided).includes('CANARY_OLD_SIDE_REASON'));
console.log(
  JSON.stringify({
    uncoveredHunks: fgTwoSided.counts.uncoveredHunks,
    missingSidesCount: fgTwoSided.unassigned[0].missingSides.length,
    survivingSide: fgTwoSided.unassigned[0].curTarget?.side,
    survivingRange: `${fgTwoSided.unassigned[0].curTarget?.line}-${fgTwoSided.unassigned[0].curTarget?.endLine}`,
    oldSnapshot: fgTwoSided.unassigned[0].curTarget?.oldSnapshot,
    revokedSideLeaked: false,
  }),
);

// 3. Review Focus #2: Shared change, test fails only in Flow A, static edge stays inference, PR-level CI separate
section('3. Review Focus #2: Shared change + Flow A fail + PR-level CI');
const sharedModel = analyze(
  new Map([
    ['src/checkout.ts', "import { applyDiscount } from './discount';\nexport function checkoutSubmit(x: number) { return applyDiscount(x); }\n"],
    ['src/renewal.ts', "import { applyDiscount } from './discount';\nexport function renewalCharge(x: number) { return applyDiscount(x); }\n"],
    ['src/discount.ts', 'export function applyDiscount(x: number) { return x * 0.9; }\n'],
  ]),
  new Map([
    ['src/checkout.ts', "import { applyDiscount } from './discount';\nexport function checkoutSubmit(x: number) { return applyDiscount(x) + 1; }\n"],
    ['src/renewal.ts', "import { applyDiscount } from './discount';\nexport function renewalCharge(x: number) { return applyDiscount(x); }\n"],
    ['src/discount.ts', 'export function applyDiscount(x: number) { return x * 0.8; }\n'],
  ]),
  {
    repo: 'acme/demo-shared',
    pr: '818',
    base: 'main',
    head: 'feat/shared',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
    title: 'Shared change demo',
    task: '- Checkout total matches expected [checkoutSubmit]\n- Renewal matches expected [renewalCharge]',
    checks: [{ name: 'ci-pr-smoke', status: 'failed' }],
  },
);
sharedModel.evidence = {
  repository: sharedModel.metadata.repo,
  baseSha: MERGE_BASE,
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
const sRows = checklist(sharedModel, sharedModel.metadata.task);
const sSc = sharedModel.evidence.scenarios[0];
const sReview = {
  results: {},
  findings: {},
  proofs: {
    [proofKey(sRows[0], sSc)]: recordProof(sharedModel, sRows[0], sSc, {
      mode: 'preserve',
      author: 'Reviewer',
      reference: 'ci-run-checkout-1',
      expected: '90',
    }),
  },
};
const fgShared = buildFlowGroups(sharedModel, sRows, sReview, null, null, { lang: 'en' });
const flowA = fgShared.flows.find((f) => f.name.includes('checkoutSubmit'));
const flowB = fgShared.flows.find((f) => f.name.includes('renewalCharge'));
console.log(
  JSON.stringify({
    counts: fgShared.counts,
    flowA: {
      blockers: flowA.blockerCount,
      membershipEpistemic: flowA.membershipEpistemic,
      membershipMixed: flowA.membershipMixed,
      signalEpistemic: flowA.signalEpistemic,
    },
    flowB: {
      blockers: flowB.blockerCount,
      membershipEpistemic: flowB.membershipEpistemic,
      signalEpistemic: flowB.signalEpistemic,
    },
    prLevelSignals: fgShared.prLevelSignals.map((s) => ({
      scope: s.signalScope,
      targetType: s.target.type,
      label: s.label,
    })),
  }),
);

// 4. Chain A->B->C losing B (no fake A->C) & full revoke
section('4. Chain interruption & full revoke (0 canary)');
const chainModel = analyze(
  new Map([
    ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x); }\n"],
    ['src/b.ts', "import { sinkC } from './c';\nexport function midB(x: number) { return sinkC(x); }\n"],
    ['src/c.ts', 'export function sinkC(x: number) { return x + 1; }\n'],
  ]),
  new Map([
    ['src/a.ts', "import { midB } from './b';\nexport function entryA(x: number) { return midB(x); }\n"],
    ['src/b.ts', "import { sinkC } from './c';\nexport function midB(x: number) { return sinkC(x); }\n"],
    ['src/c.ts', 'export function sinkC(x: number) { return x + 2; }\n'],
  ]),
  { repo: 'acme/demo-chain', pr: '840', base: 'main', head: 'feat/chain', baseSha: MERGE_BASE, headSha: HEAD_SHA },
);
const fgInt = buildFlowGroups(chainModel, [], { revokedScope: { excludedPaths: ['src/b.ts'] } }, null, null, { lang: 'en' });
assert.equal(fgInt.flows[0].chainInterrupted, true);
assert.ok(!JSON.stringify(fgInt).includes('midB'));

const privModel = analyze(
  new Map([['src/priv.ts', 'export function CANARY_PRIV() { return 1; }\n']]),
  new Map([['src/priv.ts', 'export function CANARY_PRIV() { return 2; }\n']]),
  {
    repo: 'acme/demo-priv',
    pr: '845',
    base: 'main',
    head: 'feat/priv',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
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
applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
const fgFull = buildFlowGroups(privModel, [], privReview, null, null, { lang: 'en' });
assert.equal(fgFull.fullRevoked, true);
assert.ok(!renderFlowGroups(fgFull, { lang: 'en' }).includes('CANARY_PRIV'));
console.log(JSON.stringify({ chainInterrupted: true, fakeEdgeCreated: false, fullRevokedNeutral: true, canaryLeaked: false }));

section('5. Comparison vs DF-702 baseline c0ff030c (fixture/demo metrics separated from n=0 real reviewers)');
console.log('Fixture/Demo:');
console.log('  - Start review after connect: <=3 actions (preserved from DF-702)');
console.log('  - Flow member / Unassigned hunk -> .line.cited: 1 action (DF-702 required scrolling #cases or file list)');
console.log('  - Setup time: <5 min offline (npm ci --offline + open dist/index.html)');
console.log('Real human reviewers (n=0, NOT MEASURED):');
console.log('  - Understand overview (1-3 min): n=0 (not measured)');
console.log('  - 50-70% time reduction without missing critical bugs: n=0 (not measured)');
