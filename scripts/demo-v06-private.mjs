// Offline reproducible demo for DF-606 Private GitHub PR review (0 network, 0 real tokens, 0 AI).
import assert from 'node:assert/strict';
import { assess, findings } from '../src/advice.mjs';
import {
  FIXTURE_CANARIES,
  createDefaultPrivateFixtureState,
} from '../fixtures/github-private.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
  serializePrivateProgress,
} from '../src/github-private-state.mjs';
import { createPrivateGitHubRegistry } from '../src/github-private.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { portable } from '../src/session.mjs';

async function main() {
  console.log('DiffFox v0.6 (DF-606) · Private GitHub PR Bridge Demo (offline fixture · 0 real network/token/AI)');
  const state = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({ fixtureState: state, authLeaseTtlMs: 300_000 });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const paired = registry.pair({ pairCode: codeA });

  // Flow 1: Happy path PR #101 (actions rerun proof passing).
  const loaded101 = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  const m101 = loaded101.model;
  assert.equal(m101.metadata.github.ci.rollup, 'passed');
  console.log('\n[Flow 1 · Happy path] PR #101 loaded · CI:', m101.metadata.github.ci.rollup, '· banner:', loaded101.tokenScopeBanner);

  // Verify zero private content in serialized progress.
  const rows101 = checklist(m101, m101.metadata.task);
  const progress = JSON.stringify(serializePrivateProgress(m101, rows101, { viewed: ['src/pricing.ts'], notes: [{ text: 'RAM_ONLY' }] }));
  assert.equal(progress.includes('src/pricing.ts'), false);
  assert.equal(progress.includes('RAM_ONLY'), false);
  console.log('  localStorage progress payload (hashes only):', progress);

  // Flow 2: Partial permissions PR #102 (outside allowlist Issue + missing Checks: Read).
  const loaded102 = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 102,
  });
  const rows102 = checklist(loaded102.model, loaded102.model.metadata.task);
  const v102 = assess(loaded102.model, rows102, { viewed: ['src/tax.ts'], results: {}, notes: [], confirm: true }, findings(loaded102.model, { lang: 'en' }), { lang: 'en' });
  assert.notEqual(v102.status, 'ready');
  console.log('\n[Flow 2 · Partial permissions] PR #102 verdict:', v102.status, '· checks perm:', loaded102.model.metadata.github.privateBridge.permissions.checks);

  // Flow 3: PLAN v4 — Only Actions jobs revoked (ci_actions_revoked), then full lease expiry.
  state.actionsJobsStatusOverride['9001'] = 403;
  const check = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: paired.bridgeSessionId,
    expectedEpoch: paired.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: m101.metadata.headSha,
    probedSources: m101.metadata.github.privateBridge.probedSources,
  });
  const rev101 = { viewed: ['src/pricing.ts'], results: {}, notes: [{ location: 'src/pricing.ts:4', text: 'Valid PR note' }], confirm: true };
  applyPrivatePartialRevocation(m101, rev101, check.partialRevocations);
  const vAfterActions = assess(m101, checklist(m101, m101.metadata.task), rev101, findings(m101, { lang: 'en' }), { lang: 'en' });
  const mdAfterActions = markdown(m101, checklist(m101, m101.metadata.task), rev101, 'approve', '', findings(m101, { lang: 'en' }), { lang: 'en' });
  assert.equal(mdAfterActions.includes(FIXTURE_CANARIES.actionsPayload9001), false);
  assert.notEqual(vAfterActions.status, 'ready');
  console.log('\n[Flow 3a · Actions revoked] PR #101 CI rollup:', m101.metadata.github.ci.rollup, '· verdict:', vAfterActions.status, '· actions canary leaked:', mdAfterActions.includes(FIXTURE_CANARIES.actionsPayload9001));

  applyPrivateFullScrub(m101, rev101, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  const redactedJson = portable(m101, rev101, { items: [], cases: [] }, true);
  assert.equal(redactedJson.leaseExpiredRedacted, true);
  console.log('[Flow 3b · Auth lease expired] leaseExpiredRedacted:', redactedJson.leaseExpiredRedacted, '· files:', redactedJson.files.length);
  console.log('\nAll DF-606 offline demo checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
