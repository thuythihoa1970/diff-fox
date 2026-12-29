// Offline demo for DF-701 risk-first PR overview (DiffFox v0.7 Stage B).
// Zero external network, zero real AI/GitHub tokens, zero dependency changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
} from '../src/github-private-state.mjs';
import { buildRiskOverview } from '../src/risk-overview.mjs';
import { checklist } from '../src/review.mjs';
import { renderRiskOverview } from '../web/risk-overview.js';

const MERGE_BASE = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// 1. Bundled sample (EN default + VI deterministic order)
section('1. Sample PR (EN default & VI order parity)');
const sample = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
const sampleRows = checklist(sample, sample.metadata?.task || '');
const sampleReview = { results: {}, findings: {}, viewed: [], confirm: false };
const ovSampleEn = buildRiskOverview(sample, sampleRows, sampleReview, null, { lang: 'en' });
const ovSampleVi = buildRiskOverview(sample, sampleRows, sampleReview, null, { lang: 'vi' });
assert.deepEqual(
  ovSampleEn.items.map((x) => x.id),
  ovSampleVi.items.map((x) => x.id),
);
console.log(JSON.stringify({ counts: ovSampleEn.counts, top5Ids: ovSampleEn.top5.map((x) => x.id), enViOrderIdentical: true }));

// 2. Large PR with >5 blockers (7 blockers + 22+ low-risk files)
section('2. Large PR (>5 blockers overflow + 1-click expand)');
const beforeLarge = new Map();
const afterLarge = new Map();
for (let i = 1; i <= 22; i++) {
  const k = `src/m/file-${String(i).padStart(2, '0')}.ts`;
  beforeLarge.set(k, `export const v${i} = ${i};\n`);
  afterLarge.set(k, `export const v${i} = ${i};\n// doc\n`);
}
beforeLarge.set('src/core/bad.ts', 'export const bad = () => 1;\n');
afterLarge.set('src/core/bad.ts', 'export const bad = () => (1;\n');
const largeModel = analyze(beforeLarge, afterLarge, {
  repo: 'acme/demo-large',
  pr: '512',
  base: 'main',
  head: 'feat/large',
  baseSha: MERGE_BASE,
  headSha: HEAD_SHA,
  title: 'Large demo PR',
  skipped: ['db/schema.sql', 'infra/main.tf'],
  checks: Array.from({ length: 6 }, (_, i) => ({ name: `suite-${i + 1}`, status: 'failed' })),
});
const ovLarge = buildRiskOverview(largeModel, checklist(largeModel, largeModel.metadata?.task || ''), { results: {}, findings: {} }, null, { lang: 'en' });
console.log(
  JSON.stringify({
    totalBlockers: ovLarge.totalBlockers,
    shownInTop5: ovLarge.shownBlockersInTop5,
    overflowBlockers: ovLarge.overflowBlockersCount,
    remaining: ovLarge.counts.remaining,
    expandClicks: 1,
  }),
);

// 3. Zero risks but incomplete data
section('3. Zero risk signals with incomplete data (NOT verified safe)');
const incModel = analyze(
  new Map([['src/ok.ts', 'export const ok = 1;\n']]),
  new Map([['src/ok.ts', 'export const ok = 2;\n']]),
  {
    repo: 'acme/demo-incomplete',
    pr: '521',
    base: 'main',
    head: 'feat/inc',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
    title: 'Incomplete CI PR',
    checks: [{ name: 'ci', status: 'pending' }],
  },
);
const ovInc = buildRiskOverview(incModel, checklist(incModel, incModel.metadata?.task || ''), { results: {}, findings: {} }, null, { lang: 'en' });
assert.equal(ovInc.zeroRisksButIncomplete, true);
console.log(JSON.stringify({ blockers: ovInc.totalBlockers, risks: ovInc.risks.length, missingData: ovInc.counts.missingData, zeroRisksButIncomplete: ovInc.zeroRisksButIncomplete }));

// 4. HEAD changed (stale evidence + View old snapshot + old-path revocation)
section('4. HEAD changed (stale separation & old-snapshot permission filter)');
const driftModel = analyze(
  new Map([
    ['src/a.ts', 'export const a = 1;\n'],
    ['src/revoked-old.ts', 'export const s = "CANARY_OLD";\n'],
  ]),
  new Map([
    ['src/a.ts', 'export const a = (1;\n'],
    ['src/revoked-old.ts', 'export const s = ("CANARY_OLD";\n'],
  ]),
  {
    repo: 'acme/demo-drift',
    pr: '530',
    base: 'main',
    head: 'feat/drift',
    baseSha: MERGE_BASE,
    headSha: HEAD_SHA,
    title: 'HEAD drift demo',
  },
);
const ovDrift = buildRiskOverview(
  driftModel,
  checklist(driftModel, driftModel.metadata?.task || ''),
  { outdated: true, latestHeadSha: 'e7b3f80a11112222', revokedScope: { revokedPaths: ['src/revoked-old.ts'] } },
  null,
  { lang: 'en' },
);
assert.ok(!JSON.stringify(ovDrift).includes('CANARY_OLD'));
console.log(JSON.stringify({ headChanged: ovDrift.headChanged, validEvidence: ovDrift.counts.evidence, staleCount: ovDrift.counts.stale, canaryLeaked: false }));

// 5. Partial & full revoke (private PR, 0 canary)
section('5. Private PR partial & full revoke (0 canary leakage)');
const privModel = analyze(
  new Map([['src/priv.ts', 'export const p = 1;\n']]),
  new Map([['src/priv.ts', 'export const p = 2;\n']]),
  {
    repo: 'acme/demo-priv',
    pr: '604',
    base: 'main',
    head: 'feat/priv',
    baseSha: MERGE_BASE,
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
      context: { issues: [{ key: '88', ref: 'issue:88', displayRef: '#88', status: 'ok', title: 'CANARY_ISS', body: '' }], conflicts: [], requirements: [] },
      ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
    },
  },
);
const privReview = {
  results: { 'r-1': { status: 'fail', note: 'CANARY_NOTE' } },
  privateAuthState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
};
applyPrivatePartialRevocation(privModel, privReview, { issueKeys: ['88'], ciChecks: true });
const ovPrivPartial = buildRiskOverview(privModel, [{ key: 'r-1', kind: 'task', requirementId: 'R1', text: 'x', ids: [] }], privReview, null, { lang: 'en' });
assert.ok(!JSON.stringify(ovPrivPartial).includes('CANARY_NOTE'));
applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
const ovPrivFull = buildRiskOverview(privModel, [{ key: 'r-1', kind: 'task', requirementId: 'R1', text: 'x', ids: [] }], privReview, null, { lang: 'en' });
const fullHtml = renderRiskOverview(ovPrivFull, { filter: 'all', lang: 'en' });
assert.ok(!fullHtml.includes('CANARY_PRIV_TITLE') && !fullHtml.includes('CANARY_ISS') && !fullHtml.includes('CANARY_NOTE'));
console.log(JSON.stringify({ partialItems: ovPrivPartial.items.length, fullItems: ovPrivFull.items.length, hiddenBlockers: ovPrivFull.neutralRevokedBlockers, canaryLeaked: false }));

section('6. Comparison vs v0.6 (fixture/demo metrics separated from n=0 real reviewers)');
console.log('Fixture/Demo:');
console.log('  - Start review after connect: <=3 clicks (unchanged from v0.6)');
console.log('  - Alert/risk -> code (.line.cited): 1 click in DF-701 overview (vs 2 clicks via verdict modal in v0.6)');
console.log('  - Expand >5 blockers: 1 click (Show all blockers)');
console.log('Real human reviewers (n=0, NOT MEASURED):');
console.log('  - Understand overview (1-3 min): n=0 (not measured)');
console.log('  - 50-70% time reduction without missing critical bugs: n=0 (not measured)');
