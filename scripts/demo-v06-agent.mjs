// Offline reproducible demo for DF-607 local coding agent trial (0 external network, 0 real keys).
import assert from 'node:assert/strict';
import { AGENT_DRAFT_PREFIX_EN, AGENT_FIXTURE_ID } from '../src/agent-core.mjs';
import { createAgentController } from '../src/agent.mjs';
import { portable } from '../src/session.mjs';
import { createAgentUiController } from '../web/agent-client.js';

async function main() {
  console.log('DiffFox v0.6 (DF-607) · Local Coding Agent Trial Demo (offline fake agent · 0 external network)');

  // 1. Default mode keeps real agent sends hard-locked (403 real_agent_disabled, 0 spawn).
  const locked = createAgentController({ mode: 'live_locked' });
  const lockedSess = locked.createSession();
  const lockedPreview = locked.preview({
    agentSessionId: lockedSess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  let lockedErr = null;
  try {
    await locked.run({
      agentSessionId: lockedSess.agentSessionId,
      confirmToken: lockedPreview.confirmToken,
      runId: 'demo-locked-1',
      expectedContextFingerprint: lockedPreview.contextFingerprint,
      expectedContextEpoch: lockedPreview.contextEpoch,
    });
  } catch (err) {
    lockedErr = err.code;
  }
  assert.equal(lockedErr, 'real_agent_disabled');
  assert.equal(locked.getSpawnStats().totalSpawns, 0);
  console.log('[1/4] Default real-agent lock verified:', lockedErr, '· spawns:', locked.getSpawnStats().totalSpawns);

  // 2. Fake agent happy path + excluded canary omitted from stdin.
  const fake = createAgentController({ mode: 'fake', fakeAgentScenario: 'normal' });
  const sess = fake.createSession();
  const st = await fake.status({ agentSessionId: sess.agentSessionId, checkBinary: true });
  assert.equal(st.spawnStats.versionSpawns, 1);
  assert.equal(st.spawnStats.runSpawns, 0);

  const preview = fake.preview({
    agentSessionId: sess.agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts'],
    excludedPaths: ['coupon.ts'],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
  });
  assert.equal(preview.stdinPayload.includes('coupon.ts'), false);
  assert.equal(preview.stdinPayload.includes('SAVE10'), false);
  assert.equal(preview.spawnStats.runSpawns, 0);

  const result = await fake.run({
    agentSessionId: sess.agentSessionId,
    confirmToken: preview.confirmToken,
    runId: 'demo-fake-1',
    expectedContextFingerprint: preview.contextFingerprint,
    expectedContextEpoch: preview.contextEpoch,
  });
  assert.equal(result.ok, true);
  assert.ok(result.verified.stats.citationsVerified >= 1);
  console.log(
    '[2/4] Fake agent run verified · citations matched:',
    `${result.verified.stats.citationsVerified}/${result.verified.stats.citationsTotal}`,
    '· unsourced:',
    result.verified.stats.unsourcedCount,
    '· excluded canary leaked:',
    preview.stdinPayload.includes('SAVE10'),
  );

  // 3. UI client Layer 1 lock + draft note prefix check.
  let runCalls = 0;
  const ui = createAgentUiController({
    initialLocale: 'en',
    initialSource: 'fixture',
    fetcher: async (url) => {
      if (url.endsWith('/api/agent/run')) runCalls += 1;
      if (url.endsWith('/api/agent/session')) {
        return { ok: true, status: 200, json: async () => sess };
      }
      if (url.endsWith('/api/agent/status')) {
        return { ok: true, status: 200, json: async () => st };
      }
      if (url.endsWith('/api/agent/context')) {
        return { ok: false, status: 500, json: async () => ({ code: 'simulated_error' }) };
      }
      return { ok: true, status: 200, json: async () => preview };
    },
  });
  await ui.checkAgent(false);
  await ui.preview();
  ui.setConfirmed(true);
  await ui.onContextChanged({ presetQuestionId: 'q-tax-order' });
  await ui.run();
  assert.equal(runCalls, 0);
  console.log('[3/4] UI Layer-1 lock verified (even on /context 500) · /run calls:', runCalls);

  // 4. RAM-only check: agent result never enters portable() export.
  const exported = portable(
    { metadata: { title: 'Sample', repo: 'northstar/storefront' }, files: [], nodes: [], edges: [], impacts: [], stats: { diagnostics: [] } },
    { task: '', results: {}, findings: {}, notes: [], viewed: [], agentResult: result },
    { items: [], cases: [] },
    false,
  );
  assert.equal('agentResult' in exported, false);
  assert.equal(JSON.stringify(exported).includes(AGENT_DRAFT_PREFIX_EN), false);
  console.log('[4/4] RAM-only export check verified · agentResult in portable():', 'agentResult' in exported);

  console.log('\nAll DF-607 offline demo checks passed. (Human timing metrics remain unmeasured.)');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
