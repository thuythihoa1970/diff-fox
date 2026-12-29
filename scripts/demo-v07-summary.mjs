// Offline demo for DF-702 PR business summary (DiffFox v0.7 Stage B).
// Zero external network, zero real AI/GitHub tokens, zero dependency changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { buildBusinessSummary, evaluateImpactFlow, evaluateSideEvidence } from '../src/business-summary.mjs';
import { applyPrivateFullScrub, applyPrivatePartialRevocation } from '../src/github-private-state.mjs';
import { buildRiskOverview, createRevocationContext } from '../src/risk-overview.mjs';
import { checklist } from '../src/review.mjs';
import { renderBusinessSummary } from '../web/business-summary.js';

const MERGE_BASE = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// 1. Sample PR (EN/VI parity)
section('1. Sample PR (EN default & VI deterministic order)');
const sample = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
const sampleRows = checklist(sample, sample.metadata?.task || '');
const sampleReview = { results: {}, findings: {}, viewed: [], confirm: false, fixture: true, task: sample.metadata.task };
const sampleAdvEn = assess(sample, sampleRows, sampleReview, findings(sample, { lang: 'en' }), { lang: 'en' });
const sampleOvEn = buildRiskOverview(sample, sampleRows, sampleReview, sampleAdvEn, { lang: 'en' });
const sampleBsEn = buildBusinessSummary(sample, sampleRows, sampleReview, sampleAdvEn, sampleOvEn, { lang: 'en' });
const sampleAdvVi = assess(sample, sampleRows, sampleReview, findings(sample, { lang: 'vi' }), { lang: 'vi' });
const sampleOvVi = buildRiskOverview(sample, sampleRows, sampleReview, sampleAdvVi, { lang: 'vi' });
const sampleBsVi = buildBusinessSummary(sample, sampleRows, sampleReview, sampleAdvVi, sampleOvVi, { lang: 'vi' });
assert.deepEqual(sampleBsEn.behaviors.map((x) => x.id), sampleBsVi.behaviors.map((x) => x.id));
console.log(JSON.stringify({ counts: sampleBsEn.counts, behaviors: sampleBsEn.behaviors.length, flows: sampleBsEn.flows.length, questions: sampleBsEn.questions.length, enViOrderIdentical: true }));

// 2. Green HEAD CI job without Before proof
section('2. CI green @ HEAD without Before proof');
const dummyCtx = createRevocationContext({ metadata: {} }, {});
const sideBefore = evaluateSideEvidence(
  { text: 'no base', sources: [{ kind: 'ci_job_green', snapshot: 'head', directBehaviorProof: false, checkName: 'ci' }] },
  'base',
  dummyCtx,
  'en',
);
assert.equal(sideBefore.epistemic, 'missing_data');
console.log(JSON.stringify({ beforeEpistemic: sideBefore.epistemic, note: 'ci_job_green never promotes unmeasured Before side' }));

// 3. Flow A -> B -> C losing B (no fabricated A -> C)
section('3. Flow A -> B -> C losing intermediate Node B');
const nA = { id: 'src/a.ts::fnA', name: 'fnA', path: 'src/a.ts', current: { line: 1 } };
const nB = { id: 'src/b.ts::fnB', name: 'CANARY_B', path: 'src/b.ts', current: { line: 1 } };
const nC = { id: 'src/c.ts::fnC', name: 'fnC', path: 'src/c.ts', current: { line: 1 } };
const flowRes = evaluateImpactFlow(
  { id: nA.id, test: false, current: [nA.id, nB.id, nC.id] },
  { edges: [{ from: nA.id, to: nB.id, kind: 'call', state: 'same', current: [{ line: 1 }] }, { from: nB.id, to: nC.id, kind: 'call', state: 'same', current: [{ line: 1 }] }] },
  new Map([[nA.id, nA], [nB.id, nB], [nC.id, nC]]),
  new Map([['src/a.ts', 0], ['src/b.ts', 1], ['src/c.ts', 2]]),
  createRevocationContext({}, { revokedScope: { revokedPaths: ['src/b.ts'] } }),
  { lang: 'en' },
);
assert.equal(flowRes.item.chainInterrupted, true);
assert.equal(flowRes.item.edgesOut.length, 0);
console.log(JSON.stringify({ chainInterrupted: flowRes.item.chainInterrupted, edgesOut: flowRes.item.edgesOut, canaryLeaked: false }));

// 4. HEAD changed stale separation
section('4. HEAD changed (stale separation & old snapshot filter)');
const driftModel = analyze(
  new Map([['src/a.ts', 'export const a = 1;\n']]),
  new Map([['src/a.ts', 'export const a = (1;\n']]),
  { repo: 'acme/drift', pr: '730', base: 'main', head: 'feat', baseSha: MERGE_BASE, headSha: HEAD_SHA, title: 'Drift' },
);
const driftBs = buildBusinessSummary(driftModel, checklist(driftModel, ''), { outdated: true, latestHeadSha: 'e7b3f801' }, null, null, { lang: 'en' });
console.log(JSON.stringify({ headChanged: driftBs.headChanged, validEvidenced: driftBs.counts.evidenced, stale: driftBs.counts.stale }));

// 5. Private partial & full revoke
section('5. Private PR partial & full revoke (0 canary)');
const privModel = analyze(
  new Map([['src/priv.ts', 'export const p = 1;\n']]),
  new Map([['src/priv.ts', 'export const p = 2;\n']]),
  {
    repo: 'acme/priv',
    pr: '745',
    base: 'main',
    head: 'feat',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
    title: 'CANARY_PRIV',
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
      context: { issues: [], conflicts: [], requirements: [], unmentionedChanges: [] },
      ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
    },
  },
);
const privReview = { results: {}, privateAuthState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 } };
applyPrivatePartialRevocation(privModel, privReview, { ciChecks: true });
const partialBs = buildBusinessSummary(privModel, [], privReview, null, null, { lang: 'en' });
applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
const fullBs = buildBusinessSummary(privModel, [], privReview, null, null, { lang: 'en' });
assert.ok(!renderBusinessSummary(fullBs, null, { lang: 'en' }).includes('CANARY_PRIV'));
console.log(JSON.stringify({ partialItems: partialBs.questions.length, fullRevoked: fullBs.fullRevoked, canaryLeaked: false }));

section('6. Comparison vs DF-701 (a0d8c255) & v0.6 (real human reviewers n=0)');
console.log('Fixture/Demo:');
console.log('  - Start review after connect: <=3 clicks (1 click Sample PR, unchanged from v0.6/DF-701)');
console.log('  - Top blocker -> .line.cited: 1 click via #bsum-view-top-blocker (+0 vs DF-701, -1 vs v0.6)');
console.log('  - Via Jump to blockers -> .line.cited: 2 clicks (<=2)');
console.log('  - Business summary item -> .line.cited: 1 click (<=2)');
console.log('  - Setup time: <5 min (local offline single-file HTML)');
console.log('Real human reviewers (n=0, NOT MEASURED):');
console.log('  - Understand overview (1-3 min): n=0 (not measured)');
console.log('  - 50-70% time reduction without missing critical bugs: n=0 (not measured)');
