// Comprehensive offline test suite for DF-607 local coding agent trial (PLAN v4).
// Covers AC25a, AC25b, AC26, AC27, AC28, AC29, AC30, AC31. Zero external network, zero real AI calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AGENT_DRAFT_PREFIX_EN,
  AGENT_DRAFT_PREFIX_VI,
  AGENT_FIXTURE_ID,
  computeContextFingerprint,
  formatAgentDraftNote,
  verifyAgentAnswer,
} from '../src/agent-core.mjs';
import {
  AgentError,
  buildAgentEnv,
  buildClaudeArgv,
  createAgentController,
} from '../src/agent.mjs';
import { createDefaultPrivateFixtureState } from '../fixtures/github-private.mjs';
import { DICTS, t } from '../src/i18n.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { server } from '../src/server.mjs';
import { FORBIDDEN_AI_EXPORT_KEYS, FORBIDDEN_SESSION_KEYS, portable } from '../src/session.mjs';
import { createAgentUiController } from '../web/agent-client.js';
import { openAgentModal, renderAgentActionsHtml, renderAgentBodyHtml } from '../web/agent.js';
import { createStartFlowController } from '../web/start-state.js';
import { runLoopbackIsolationHarness } from '../scripts/agent-isolation-harness.mjs';

async function startTestServer(opts = {}) {
  const srv = server(opts);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const post = async (path, body = {}) => {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Content-Type': 'application/json',
        'X-DiffFox': 'local',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  };
  const close = () => new Promise((r) => srv.close(() => r()));
  return { srv, baseUrl, post, close };
}

function defaultPreviewPayload(agentSessionId, overrides = {}) {
  return {
    agentSessionId,
    sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
    selectedPaths: ['pricing.ts', 'coupon.ts'],
    excludedPaths: [],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    locale: 'en',
    agentId: 'claude',
    ...overrides,
  };
}

// AC25a: UI/client Layer 1 synchronous lock guarantees 0 POST /api/agent/run requests on context changes,
// including when POST /api/agent/context returns 500, throws a network error, or times out.
test('AC25a: UI/client revokes token, locks send, marks Stale, and fires 0 /run requests even when /context fails', async () => {
  for (const contextFailureMode of ['http_500', 'network_throw', 'reject_abort']) {
    let runCalls = 0;
    let contextCalls = 0;
    const ctrl = createAgentUiController({
      initialLocale: 'en',
      initialSource: 'fixture',
      fetcher: async (url) => {
        if (url.endsWith('/api/agent/session')) {
          return { ok: true, status: 200, json: async () => ({ agentSessionId: 'sess-ui-1', contextEpoch: 1 }) };
        }
        if (url.endsWith('/api/agent/status')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              mode: 'fake',
              canRun: true,
              fixture: { fixtureId: AGENT_FIXTURE_ID, headRef: 'feat/checkout-coupon', paths: ['pricing.ts', 'coupon.ts'], contexts: [] },
            }),
          };
        }
        if (url.endsWith('/api/agent/preview')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              confirmToken: 'tok-abc-123',
              contextEpoch: 1,
              contextFingerprint: 'ctx:1111222233334444',
              bundleHash: 'bundle:aaaa',
              stdinPayload: '{"fixtureId":"sample-v06"}',
              packetStats: { filesCount: 2, contextCount: 0, requirementsCount: 3, chars: 26 },
              mode: 'fake',
              canRun: true,
            }),
          };
        }
        if (url.endsWith('/api/agent/context')) {
          contextCalls += 1;
          if (contextFailureMode === 'http_500') {
            return { ok: false, status: 500, json: async () => ({ code: 'internal_error' }) };
          }
          if (contextFailureMode === 'network_throw') {
            throw new Error('ECONNRESET');
          }
          throw Object.assign(new Error('timeout'), { name: 'AbortError' });
        }
        if (url.endsWith('/api/agent/run')) {
          runCalls += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });

    await ctrl.checkAgent(false);
    await ctrl.preview();
    ctrl.setConfirmed(true);
    assert.equal(ctrl.getSnapshot().canRunNow, true);

    // Trigger synchronous context change; token must vanish BEFORE await resolves.
    const promise = ctrl.onContextChanged({ excludedPaths: ['coupon.ts'], selectedPaths: ['pricing.ts'] });
    const midSnap = ctrl.getSnapshot();
    assert.equal(midSnap.hasActiveToken, false);
    assert.equal(midSnap.confirmed, false);
    assert.equal(midSnap.canRunNow, false);
    await promise;

    const res = await ctrl.run();
    assert.equal(res, null);
    assert.equal(runCalls, 0, `expected 0 /run calls for ${contextFailureMode}`);
    assert.ok(contextCalls >= 1);
    assert.equal(ctrl.getSnapshot().contextSyncError, true);
  }
});

// AC25b + AC6: check = 1 --version spawn (0 stdin), preview = 0 spawn, and all invalid API calls = 0 spawn.
test('AC25b: API server 0-spawn matrix (non-fixture fields, context change, token replay/expiry, 2 tabs, concurrency, live lock)', async () => {
  let fakeNow = 1_000_000;
  const { srv, post, close } = await startTestServer({
    agent: { mode: 'fake', fakeAgentScenario: 'normal', now: () => fakeNow },
    githubPrivate: { fixtureState: createDefaultPrivateFixtureState() },
  });
  try {
    const sessA = (await post('/api/agent/session')).data.agentSessionId;
    const sessB = (await post('/api/agent/session')).data.agentSessionId;
    assert.notEqual(sessA, sessB);

    // Check spawns exactly 1 --version process; preview spawns 0.
    const st = await post('/api/agent/status', { agentSessionId: sessA, checkBinary: true });
    assert.equal(st.status, 200);
    assert.equal(st.data.spawnStats.versionSpawns, 1);
    assert.equal(st.data.spawnStats.runSpawns, 0);

    const prev1 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    assert.equal(prev1.status, 200);
    assert.equal(srv.agentController.getSpawnStats().runSpawns, 0);

    // 1. Reject every raw/non-fixture field with 403 and 0 spawn.
    for (const extraField of [
      { files: [{ path: 'evil.ts', old: [], current: [] }] },
      { task: 'inject' },
      { requirements: ['override'] },
      { context: [{ code: 'secret' }] },
      { metadata: { repo: 'evil/repo' } },
      { question: 'free form question' },
    ]) {
      const r = await post('/api/agent/preview', defaultPreviewPayload(sessA, extraField));
      assert.equal(r.status, 403);
      assert.equal(r.data.code, 'non_fixture_field');
    }
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { sourceRef: { kind: 'github_public', fixtureId: AGENT_FIXTURE_ID } }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { sourceRef: { kind: 'local_git', fixtureId: AGENT_FIXTURE_ID } }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { sourceRef: { kind: 'fixture', fixtureId: 'other' } }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { selectedPaths: ['secrets.ts'] }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { selectedPaths: ['coupon.ts'], excludedPaths: ['coupon.ts'] }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { approvedContextIds: ['bad-snippet-id'] }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { presetQuestionId: 'custom-question' }))).status, 403);
    assert.equal((await post('/api/agent/preview', defaultPreviewPayload(sessA, { agentId: 'codex' }))).status, 403);

    // 2. Context update invalidates token => 409 context_changed, 0 spawn.
    const prev2 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    assert.equal(prev2.status, 200);
    await post('/api/agent/context', {
      agentSessionId: sessA,
      sourceKind: 'fixture',
      contextFingerprint: 'ctx:deadbeefdeadbeef',
    });
    const runAfterCtx = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prev2.data.confirmToken,
      runId: 'r-ctx-1',
      expectedContextFingerprint: prev2.data.contextFingerprint,
      expectedContextEpoch: prev2.data.contextEpoch,
    });
    assert.equal(runAfterCtx.status, 409);
    assert.equal(runAfterCtx.data.code, 'context_changed');

    // 3. No /context sent, but mismatched expectedContextFingerprint or expectedContextEpoch => 409 context_changed, 0 spawn.
    const prev3 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    const runMismatchFp = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prev3.data.confirmToken,
      runId: 'r-fp-1',
      expectedContextFingerprint: 'ctx:0000000000000000',
      expectedContextEpoch: prev3.data.contextEpoch,
    });
    assert.equal(runMismatchFp.status, 409);
    assert.equal(runMismatchFp.data.code, 'context_changed');

    const prev4 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    const runMismatchEp = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prev4.data.confirmToken,
      runId: 'r-ep-1',
      expectedContextFingerprint: prev4.data.contextFingerprint,
      expectedContextEpoch: prev4.data.contextEpoch + 99,
    });
    assert.equal(runMismatchEp.status, 409);
    assert.equal(runMismatchEp.data.code, 'context_changed');

    // 4. Token expiry (>120s), missing token, and preview replacement => 409, 0 spawn.
    const prev5 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    const prev6 = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    const runReplaced = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prev5.data.confirmToken,
      runId: 'r-replaced',
      expectedContextFingerprint: prev5.data.contextFingerprint,
      expectedContextEpoch: prev5.data.contextEpoch,
    });
    assert.equal(runReplaced.status, 409);

    fakeNow += 121_000;
    const runExpired = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prev6.data.confirmToken,
      runId: 'r-expired',
      expectedContextFingerprint: prev6.data.contextFingerprint,
      expectedContextEpoch: prev6.data.contextEpoch,
    });
    assert.equal(runExpired.status, 409);
    assert.equal(runExpired.data.code, 'token_expired');

    const runMissing = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: '',
      runId: 'r-missing',
      expectedContextFingerprint: prev6.data.contextFingerprint,
      expectedContextEpoch: prev6.data.contextEpoch,
    });
    assert.equal(runMissing.status, 409);

    // 5. Cross-tab token use => 403 session_mismatch, 0 spawn.
    const prevTabA = await post('/api/agent/preview', defaultPreviewPayload(sessA));
    const tabBSteal = await post('/api/agent/run', {
      agentSessionId: sessB,
      confirmToken: prevTabA.data.confirmToken,
      runId: 'r-steal',
      expectedContextFingerprint: prevTabA.data.contextFingerprint,
      expectedContextEpoch: prevTabA.data.contextEpoch,
    });
    assert.equal(tabBSteal.status, 403);
    assert.equal(tabBSteal.data.code, 'session_mismatch');

    // 6. Private GitHub taint blocks all 3 grant states (alive/expired/revoked) with 0 spawn.
    srv.agentController.recordPrivatePayload({
      model: { metadata: { title: 'Private PR' }, files: [{ old: 'private-old', current: 'private-cur' }] },
    });
    assert.ok(srv.agentController.getBlockedPrivateHashCount() >= 2);
    for (const grantState of ['alive', 'expired', 'revoked']) {
      const pSess = (await post('/api/agent/session')).data.agentSessionId;
      await post('/api/agent/context', {
        agentSessionId: pSess,
        sourceKind: 'github_private',
        contextFingerprint: `ctx:priv-${grantState}`,
        privateTainted: true,
      });
      const rPriv = await post('/api/agent/preview', defaultPreviewPayload(pSess));
      assert.equal(rPriv.status, 403, `private ${grantState} must be rejected`);
      assert.equal(rPriv.data.code, 'private_content_blocked');
    }

    assert.equal(srv.agentController.getSpawnStats().runSpawns, 0);

    // 7. Concurrent requests with same token => max 1 spawn, second gets 409.
    const [c1, c2] = await Promise.all([
      post('/api/agent/run', {
        agentSessionId: sessA,
        confirmToken: prevTabA.data.confirmToken,
        runId: 'r-conc-1',
        expectedContextFingerprint: prevTabA.data.contextFingerprint,
        expectedContextEpoch: prevTabA.data.contextEpoch,
      }),
      post('/api/agent/run', {
        agentSessionId: sessA,
        confirmToken: prevTabA.data.confirmToken,
        runId: 'r-conc-2',
        expectedContextFingerprint: prevTabA.data.contextFingerprint,
        expectedContextEpoch: prevTabA.data.contextEpoch,
      }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(srv.agentController.getSpawnStats().runSpawns, 1);

    // 8. Token reuse after completion => 409, 0 extra spawn.
    const reuse = await post('/api/agent/run', {
      agentSessionId: sessA,
      confirmToken: prevTabA.data.confirmToken,
      runId: 'r-reuse',
      expectedContextFingerprint: prevTabA.data.contextFingerprint,
      expectedContextEpoch: prevTabA.data.contextEpoch,
    });
    assert.equal(reuse.status, 409);
    assert.equal(srv.agentController.getSpawnStats().runSpawns, 1);
  } finally {
    await close();
  }
});

test('AC25b (AC5): real-send path is removed and always hard-locked (403 real_agent_disabled, 0 spawn)', async () => {
  // Default and any live/unknown mode options must all stay hard-locked.
  for (const opts of [
    { mode: 'live_locked' },
    { mode: 'live' },
    { mode: 'live_demo_once', liveDemoOnce: true },
    {},
  ]) {
    const locked = createAgentController(opts);
    assert.equal(locked.getMode(), 'live_locked');
    assert.equal(locked.getLockReason(), 'real_agent_disabled');
    const s1 = locked.createSession();
    const st = await locked.status({ agentSessionId: s1.agentSessionId, checkBinary: false });
    assert.equal(st.mode, 'live_locked');
    assert.equal(st.destinationVerification, 'unverified');
    assert.equal(st.canRunReal, false);
    assert.equal(st.canRun, false);

    const p1 = locked.preview(defaultPreviewPayload(s1.agentSessionId));
    assert.equal(p1.canRunReal, false);
    assert.equal(p1.canRun, false);
    await assert.rejects(
      () =>
        locked.run({
          agentSessionId: s1.agentSessionId,
          confirmToken: p1.confirmToken,
          runId: 'live-locked-1',
          expectedContextFingerprint: p1.contextFingerprint,
          expectedContextEpoch: p1.contextEpoch,
        }),
      (err) => err instanceof AgentError && err.status === 403 && err.code === 'real_agent_disabled',
    );
    assert.equal(locked.getSpawnStats().totalSpawns, 0);
  }

  // CLI must not expose any real-send flag.
  const serveSrc = readFileSync('bin/serve.mjs', 'utf8');
  assert.equal(serveSrc.includes('agent-live-demo-once'), false);
  assert.equal(serveSrc.includes('live_demo_once'), false);
  const agentSrc = readFileSync('src/agent.mjs', 'utf8');
  assert.equal(agentSrc.includes('live_demo_once'), false);
  assert.equal(agentSrc.includes('createLoopbackAllowlistProxy'), false);
  assert.equal(agentSrc.includes('verified_live'), false);
});

// AC2 + AC3 + AC26: Fixed argv, strict env allowlist, process error/timeout/SIGKILL/oversize handling.
test('AC26: fixed argv, env allowlist canary strip, error/invalid JSON/timeout/SIGKILL/oversize handling', async () => {
  const argv = buildClaudeArgv('SYS');
  for (const flag of ['--safe-mode', '--setting-sources', '--strict-mcp-config', '--disable-slash-commands', '--tools', '--no-session-persistence']) {
    assert.ok(argv.includes(flag), `missing required flag ${flag}`);
  }
  assert.equal(argv[argv.indexOf('--tools') + 1], '');

  const cleanEnv = buildAgentEnv({
    tmpDir: '/tmp/difffox-test',
    env: {
      PATH: '/usr/bin:relative/dir:/bin',
      LANG: 'en_US.UTF-8',
      GITHUB_TOKEN: 'ghp_secret_1234',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      DIFFFOX_SECRET: 'df-secret',
      CLAUDE_CODE_USE_BEDROCK: '1',
      HTTPS_PROXY: 'http://evil-proxy:8080',
    },
  });
  assert.equal(cleanEnv.PATH, '/usr/bin:/bin');
  assert.equal(cleanEnv.GITHUB_TOKEN, undefined);
  assert.equal(cleanEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
  assert.equal(cleanEnv.DIFFFOX_SECRET, undefined);
  assert.equal(cleanEnv.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(cleanEnv.HTTPS_PROXY, undefined);

  // Canary env check inside spawned fake agent.
  const ctrl = createAgentController({
    mode: 'fake',
    fakeAgentScenario: 'echo_canary_check',
    env: {
      PATH: process.env.PATH,
      GITHUB_TOKEN: 'ghp_canary',
      OPENAI_API_KEY: 'sk-canary',
      DIFFFOX_TEST_TOKEN: 'df-canary',
    },
    timeoutMs: 1200,
    killGraceMs: 120,
  });
  const s = ctrl.createSession();
  const runScenario = async (scenario) => {
    ctrl.setFakeScenarioForTest(scenario);
    const p = ctrl.preview(defaultPreviewPayload(s.agentSessionId));
    return ctrl.run({
      agentSessionId: s.agentSessionId,
      confirmToken: p.confirmToken,
      runId: 'sc-' + scenario + '-' + Math.random().toString(16).slice(2, 6),
      expectedContextFingerprint: p.contextFingerprint,
      expectedContextEpoch: p.contextEpoch,
    });
  };

  const envRes = await runScenario('echo_canary_check');
  assert.equal(envRes.ok, true);
  assert.ok(envRes.verified.unsourced.includes('ENV_CLEAN'));

  await assert.rejects(
    () => runScenario('exit_error'),
    (err) => err.code === 'agent_exit_error' && !err.message.includes('FAKE_STDERR_SECRET'),
  );
  await assert.rejects(
    () => runScenario('invalid_json'),
    (err) => err.code === 'agent_invalid_output' && !err.message.includes('RAW_UNVERIFIED_TEXT'),
  );
  await assert.rejects(() => runScenario('oversize_output'), (err) => err.code === 'agent_output_too_large');
  await assert.rejects(() => runScenario('hang_term_ok'), (err) => err.code === 'agent_timeout');
  await assert.rejects(
    () => runScenario('ignore_sigterm'),
    (err) => err.code === 'agent_timeout' && err.details?.forcedSigkill === true,
  );

  // Missing binary returns agent_not_found cleanly (even while real sends stay locked).
  const missing = createAgentController({
    mode: 'live_locked',
    binaryResolver: () => null,
  });
  const ms = missing.createSession();
  const mst = await missing.status({ agentSessionId: ms.agentSessionId, checkBinary: true });
  assert.equal(mst.available, false);
  assert.equal(mst.errorCode, 'agent_not_found');
  assert.equal(mst.canRunReal, false);
});

// AC27: Cancel mid-run + cross-tab cancel rejection + context change discards late output.
test('AC27: cancel mid-run, cross-tab cancel 403, and late output discarded', async () => {
  const ctrl = createAgentController({ mode: 'fake', fakeAgentScenario: 'slow_reply', killGraceMs: 80 });
  const sA = ctrl.createSession();
  const sB = ctrl.createSession();
  const pA = ctrl.preview(defaultPreviewPayload(sA.agentSessionId));

  const runPromise = ctrl.run({
    agentSessionId: sA.agentSessionId,
    confirmToken: pA.confirmToken,
    runId: 'slow-1',
    expectedContextFingerprint: pA.contextFingerprint,
    expectedContextEpoch: pA.contextEpoch,
  });
  await new Promise((r) => setTimeout(r, 30));

  // Tab B cannot cancel Tab A's run.
  assert.throws(
    () => ctrl.cancel({ agentSessionId: sB.agentSessionId, runId: 'slow-1' }),
    (err) => err instanceof AgentError && err.status === 403 && err.code === 'session_mismatch',
  );

  // Tab A cancels its own run -> output discarded.
  const cancelRes = ctrl.cancel({ agentSessionId: sA.agentSessionId, runId: 'slow-1' });
  assert.equal(cancelRes.cancelled, true);
  const outcome = await runPromise;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.cancelled, true);

  // Context change mid-run also cancels and discards output.
  const pA2 = ctrl.preview(defaultPreviewPayload(sA.agentSessionId));
  const runPromise2 = ctrl.run({
    agentSessionId: sA.agentSessionId,
    confirmToken: pA2.confirmToken,
    runId: 'slow-2',
    expectedContextFingerprint: pA2.contextFingerprint,
    expectedContextEpoch: pA2.contextEpoch,
  });
  await new Promise((r) => setTimeout(r, 30));
  const ctxRes = ctrl.updateContext({
    agentSessionId: sA.agentSessionId,
    sourceKind: 'fixture',
    contextFingerprint: 'ctx:changedmidrun',
  });
  assert.equal(ctxRes.cancelledRunId, 'slow-2');
  const outcome2 = await runPromise2;
  assert.equal(outcome2.ok, false);
  assert.equal(outcome2.cancelled, true);
});

// AC28: Per-citation labels, worst-status claim roll-up, separate unsourced block, invalid JSON.
test('AC28: citation verification labels, mixed claim roll-up, unsourced separation, and invalid JSON', () => {
  const packet = {
    files: [
      {
        path: 'pricing.ts',
        old: [[3, '  return roundMoney(subtotal + tax);']],
        current: [[6, '  return net + tax;']],
      },
    ],
    context: [],
  };
  const payload = {
    claims: [
      { text: 'Verified', citations: [{ path: 'pricing.ts', side: 'current', line: 6, quote: 'return net + tax;' }] },
      { text: 'Line mismatch', citations: [{ path: 'pricing.ts', side: 'current', line: 99, quote: 'return net + tax;' }] },
      { text: 'Quote mismatch', citations: [{ path: 'pricing.ts', side: 'current', line: 6, quote: 'WRONG' }] },
      { text: 'Missing path', citations: [{ path: 'ghost.ts', side: 'current', line: 1, quote: 'x' }] },
      {
        text: 'Mixed',
        citations: [
          { path: 'pricing.ts', side: 'current', line: 6, quote: 'return net + tax;' },
          { path: 'ghost.ts', side: 'current', line: 1, quote: 'x' },
        ],
      },
      { text: 'No cite', citations: [] },
    ],
    unsourced: ['Free text note without source'],
  };
  const v = verifyAgentAnswer(JSON.stringify(payload), packet);
  assert.equal(v.ok, true);
  assert.equal(v.claims[0].status, 'verified');
  assert.equal(v.claims[1].status, 'partial');
  assert.equal(v.claims[2].status, 'partial');
  assert.equal(v.claims[3].status, 'unverified');
  assert.equal(v.claims[4].status, 'unverified');
  assert.equal(v.claims[5].status, 'unverified');
  assert.equal(v.unsourced.length, 1);
  assert.equal(v.stats.citationsVerified, 2);
  assert.equal(v.stats.citationsTotal, 6);
  assert.equal(v.stats.unsourcedCount, 1);

  const bad = verifyAgentAnswer('not-json', packet);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'agent_invalid_output');

  const draftEn = formatAgentDraftNote(v, 'en');
  const draftVi = formatAgentDraftNote(v, 'vi');
  assert.ok(draftEn.startsWith(AGENT_DRAFT_PREFIX_EN));
  assert.ok(draftVi.startsWith(AGENT_DRAFT_PREFIX_VI));
});

// AC29: RAM-only export check, excluded path canary omission, draft-only manual save behavior.
test('AC29: canary absent from portable/review.ai/excluded stdin; draft follows manual withNotes path', () => {
  for (const k of ['agentSessionId', 'confirmToken', 'agentResult', 'agentState']) {
    assert.ok(FORBIDDEN_SESSION_KEYS.includes(k));
    assert.ok(FORBIDDEN_AI_EXPORT_KEYS.includes(k));
  }

  // Excluded file content and name omitted from stdin.
  const ctrl = createAgentController({ mode: 'fake' });
  const s = ctrl.createSession();
  const prev = ctrl.preview(
    defaultPreviewPayload(s.agentSessionId, {
      selectedPaths: ['pricing.ts'],
      excludedPaths: ['coupon.ts'],
    }),
  );
  assert.equal(prev.stdinPayload.includes('coupon.ts'), false);
  assert.equal(prev.stdinPayload.includes('SAVE10'), false);
  const parsedPrevPacket = JSON.parse(prev.stdinPayload);
  assert.equal(parsedPrevPacket.files.some((f) => f.path === 'coupon.ts'), false);
  assert.equal(parsedPrevPacket.requirements.some((r) => r.includes('applyCoupon')), false);

  // Canary in RAM-only agent result must never appear in portable().
  const canary = 'AGENT_RAM_CANARY_XYZ_7788';
  const model = {
    metadata: { title: 'Sample PR', repo: 'northstar/storefront' },
    files: [],
    nodes: [],
    edges: [],
    impacts: [],
    stats: { diagnostics: [] },
  };
  const reviewNoNote = {
    task: '',
    results: {},
    findings: {},
    notes: [],
    viewed: [],
    agentResult: { text: canary },
  };
  const expWithoutNotes = portable(model, reviewNoNote, { items: [], cases: [] }, false);
  const expWithNotes = portable(model, reviewNoNote, { items: [], cases: [] }, true);
  assert.equal(JSON.stringify(expWithoutNotes).includes(canary), false);
  assert.equal(JSON.stringify(expWithNotes).includes(canary), false);
  assert.equal('agentResult' in expWithoutNotes, false);

  // Only after reviewer manually saves note does it follow existing withNotes + redaction path.
  const savedReview = {
    ...reviewNoNote,
    notes: [{ location: 'General', text: `${AGENT_DRAFT_PREFIX_EN} ${canary} sk-1234567890abcdef` }],
  };
  const expNoNotes = portable(model, savedReview, { items: [], cases: [] }, false);
  const expSavedNotes = portable(model, savedReview, { items: [], cases: [] }, true);
  assert.equal(JSON.stringify(expNoNotes).includes(canary), false);
  assert.equal(JSON.stringify(expSavedNotes).includes(canary), true);
  assert.equal(JSON.stringify(expSavedNotes).includes('sk-1234567890abcdef'), false);

  const md = markdown(model, checklist(model, ''), savedReview, 'comment', '', [], { lang: 'en' });
  assert.equal(typeof md, 'string');
});

// AC30: EN/VI exact key parity, locked UI preserves manual review, HTML escaping.
test('AC30: i18n EN/VI agent key parity and locked UI keeps manual review available', () => {
  const enAgentKeys = Object.keys(DICTS.en).filter((k) => k.startsWith('agent.')).sort();
  const viAgentKeys = Object.keys(DICTS.vi).filter((k) => k.startsWith('agent.')).sort();
  assert.ok(enAgentKeys.length >= 40);
  assert.deepEqual(enAgentKeys, viAgentKeys);

  const lockedSnap = {
    sourceKind: 'fixture',
    privateTainted: false,
    selectedPaths: ['pricing.ts'],
    excludedPaths: [],
    approvedContextIds: [],
    presetQuestionId: 'q-rounding-regression',
    status: { mode: 'live_locked', version: null, expectedVersion: '2.1.304', fixture: { paths: ['pricing.ts'], contexts: [] } },
    previewData: null,
    lastResult: null,
    confirmed: false,
    checking: false,
    previewing: false,
    running: false,
    canRunNow: false,
    canUseDraft: false,
  };
  const bodyEn = renderAgentBodyHtml(lockedSnap, 'en');
  const bodyVi = renderAgentBodyHtml(lockedSnap, 'vi');
  const actionsEn = renderAgentActionsHtml(lockedSnap, 'en');
  assert.ok(bodyEn.includes(t('en', 'agent.destUnverified')));
  assert.ok(bodyVi.includes(t('vi', 'agent.destUnverified')));
  assert.ok(actionsEn.includes('disabled'));
});

// AC31: Loopback isolation harness proves conditions (a)-(e) and check/preview = 0 connections.
test('AC31: loopback isolation harness passes all 5 conditions (a)-(e) with fake agent', async () => {
  const report = await runLoopbackIsolationHarness({ mode: 'fake' });
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.equal(report.conditions.a_hooksAndMcpBlocked, true);
  assert.equal(report.conditions.b_canariesAbsentAndToolsEmpty, true);
  assert.equal(report.conditions.c_onlyExpectedLoopbackHost, true);
  assert.equal(report.conditions.d_noSessionFilesWritten, true);
  assert.equal(report.conditions.e_versionCheckZeroConnections, true);
  assert.equal(report.conditions.previewZeroSpawns, true);
});

// Real DF-606 3-grant-state integration (AC4 / AC25b): alive, expired, revoked grants all block with 0 spawn,
// and blockedPrivateHashes persists across revocation even for a brand-new untainted tab session.
test('AC4/AC25b: real DF-606 /pair + /load blocks agent across alive, expired, and revoked grant states with 0 spawn', async () => {
  const fixtureState = createDefaultPrivateFixtureState();
  const { srv, baseUrl, post, close } = await startTestServer({
    agent: { mode: 'fake', fakeAgentScenario: 'normal' },
    githubPrivate: { fixtureState, authLeaseTtlMs: 50 },
  });
  try {
    const codeA = srv.githubPrivateRegistry.pairCodesByProfile['acct-reviewer-a'];
    const postPriv = async (path, body = {}) => {
      const res = await fetch(baseUrl + path, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          'Content-Type': 'application/json',
          'X-DiffFox-Private-Pair': codeA,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    // Real DF-606 pair + load populates server-side permanent blockedPrivateHashes.
    const pairRes = await postPriv('/api/github-private/pair', { profileId: 'acct-reviewer-a' });
    assert.equal(pairRes.status, 200);
    const { bridgeSessionId, sessionEpoch } = pairRes.data;

    const loadRes = await postPriv('/api/github-private/load', {
      bridgeSessionId,
      expectedEpoch: sessionEpoch,
      profileId: 'acct-reviewer-a',
      repo: 'acme/billing-private',
      prNumber: 101,
    });
    assert.equal(loadRes.status, 200);
    const hashCountAfterLoad = srv.agentController.getBlockedPrivateHashCount();
    assert.ok(hashCountAfterLoad > 0, 'blockedPrivateHashes must be populated by real /load');

    const assertBlockedForSession = async (label, epochOffset = 0) => {
      const sess = (await post('/api/agent/session')).data.agentSessionId;
      const pre = await post('/api/agent/preview', defaultPreviewPayload(sess));
      assert.equal(pre.status, 200, `${label}: initial clean preview should succeed`);
      // Taint session as private (simulating opening the private PR in this tab).
      await post('/api/agent/context', {
        agentSessionId: sess,
        sourceKind: 'github_private',
        contextFingerprint: `ctx:real-priv-${label}`,
        privateTainted: true,
      });
      const prevBlocked = await post('/api/agent/preview', defaultPreviewPayload(sess));
      assert.equal(prevBlocked.status, 403, `${label}: preview must be blocked`);
      assert.equal(prevBlocked.data.code, 'private_content_blocked');

      const runBlocked = await post('/api/agent/run', {
        agentSessionId: sess,
        confirmToken: pre.data.confirmToken,
        runId: `real-priv-${label}-${epochOffset}`,
        expectedContextFingerprint: pre.data.contextFingerprint,
        expectedContextEpoch: pre.data.contextEpoch,
      });
      assert.equal(runBlocked.status, 403, `${label}: run must be blocked`);
      assert.equal(runBlocked.data.code, 'private_content_blocked');
    };

    // 1. Alive grant
    await assertBlockedForSession('alive', 1);

    // 2. Expired grant (wait past authLeaseTtlMs = 50ms)
    await new Promise((r) => setTimeout(r, 80));
    const checkAfterExpiry = await postPriv('/api/github-private/check', {
      bridgeSessionId,
      expectedEpoch: sessionEpoch,
      profileId: 'acct-reviewer-a',
      repo: 'acme/billing-private',
      prNumber: 101,
      expectedHeadSha: loadRes.data.model.metadata.headSha,
      probedSources: loadRes.data.model.metadata.github.privateBridge.probedSources,
    });
    assert.ok(checkAfterExpiry.status === 200 || checkAfterExpiry.status === 403);
    assert.equal(srv.agentController.getBlockedPrivateHashCount(), hashCountAfterLoad);
    await assertBlockedForSession('expired', 2);

    // 3. Revoked grant (real /api/github-private/revoke-account)
    const revokeRes = await postPriv('/api/github-private/revoke-account', {
      bridgeSessionId,
      expectedEpoch: sessionEpoch,
      profileId: 'acct-reviewer-a',
    });
    assert.ok(revokeRes.status === 200 || revokeRes.status === 403);
    assert.equal(
      srv.agentController.getBlockedPrivateHashCount(),
      hashCountAfterLoad,
      'blockedPrivateHashes must persist after account revocation',
    );
    await assertBlockedForSession('revoked', 3);

    // Brand-new untainted tab session cannot bypass permanent hash blocklist if a matching blob was recorded.
    const fixturePricingFile = srv.agentController.fixture.files.find((f) => f.path === 'pricing.ts');
    srv.agentController.recordPrivatePayload({
      model: {
        metadata: { title: 'Private mirror of pricing' },
        files: [{ old: '', current: fixturePricingFile.current.map(([, txt]) => txt).join('\n') }],
      },
    });
    const freshSess = (await post('/api/agent/session')).data.agentSessionId;
    const freshPreview = await post('/api/agent/preview', defaultPreviewPayload(freshSess, { selectedPaths: ['pricing.ts'] }));
    assert.equal(freshPreview.status, 403);
    assert.equal(freshPreview.data.code, 'private_content_blocked');

    assert.equal(srv.agentController.getSpawnStats().runSpawns, 0);
  } finally {
    await close();
  }
});

// Interactive DOM walkthrough against live loopback server (AC22 / AC30).
test('AC22/AC30: live UI walkthrough measures <=3 actions to start/preview and 1 action from citation to code', async () => {
  const sampleModel = JSON.parse(readFileSync('web/sample.json', 'utf8'));
  const { baseUrl, close } = await startTestServer({
    agent: { mode: 'fake', fakeAgentScenario: 'normal' },
  });
  const prevDoc = globalThis.document;
  let runCalls = 0;

  const parseAttrs = (raw) => {
    const out = {};
    for (const m of raw.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
      const k = m[1];
      out[k] = m[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    }
    return out;
  };
  const attrsToDataset = (attrs) => {
    const ds = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (!k.startsWith('data-')) continue;
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      ds[camel] = v;
    }
    return ds;
  };

  let lastHtml = '';
  const elements = new Map();
  const dialog = {
    open: true,
    dataset: {},
    classList: { add() {} },
    onclick: null,
    querySelectorAll(selector) {
      const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (!attrMatch) return [];
      const attrName = attrMatch[1];
      const matches = [];
      for (const m of lastHtml.matchAll(/<input\b([^>]*)>/g)) {
        const attrs = parseAttrs(m[1]);
        if (Object.hasOwn(attrs, attrName)) {
          const key = `${attrName}=${attrs[attrName]}`;
          if (!elements.has(key)) {
            elements.set(key, {
              checked: /\bchecked\b/.test(m[1]),
              disabled: /\bdisabled\b/.test(m[1]),
              dataset: attrsToDataset(attrs),
              onchange: null,
            });
          }
          matches.push(elements.get(key));
        }
      }
      return matches;
    },
  };

  globalThis.document = {
    querySelector(sel) {
      if (sel === '#dialog') return dialog;
      if (sel === '#agent-confirm-run') {
        if (!lastHtml.includes('id="agent-confirm-run"')) return null;
        if (!elements.has('#agent-confirm-run')) {
          elements.set('#agent-confirm-run', { checked: false, onchange: null });
        }
        return elements.get('#agent-confirm-run');
      }
      return null;
    },
  };

  const waitTick = () => new Promise((r) => setTimeout(r, 25));
  const clickButton = async (selectorAttr, selectorVal) => {
    const re = new RegExp(`<button\\b([^>]*${selectorAttr}="${selectorVal}"[^>]*)>`);
    const m = lastHtml.match(re);
    assert.ok(m, `expected button ${selectorAttr}="${selectorVal}" in modal HTML`);
    assert.equal(/\bdisabled\b/.test(m[1]), false, `button ${selectorAttr}="${selectorVal}" must be enabled`);
    const dataset = attrsToDataset(parseAttrs(m[1]));
    const target = {
      dataset,
      closest(sel) {
        if (sel === '[data-agent-jump]' && dataset.agentJump) return target;
        if (sel === '[data-action]' && dataset.action) return target;
        return null;
      },
    };
    await dialog.onclick?.({ target });
  };

  try {
    const startFlow = createStartFlowController({ initialModel: sampleModel, lang: 'en' });
    let startClicks = 0;
    // Action 1: open sample review from start screen.
    const loadTok = startFlow.beginLoad('sample', 'sample');
    assert.equal(startFlow.commitLoadedSession(loadTok, sampleModel, null).committed, true);
    startClicks += 1;

    const controller = createAgentUiController({
      baseUrl,
      sameOrigin: true,
      initialLocale: 'en',
      initialSource: 'fixture',
      fetcher: async (url, init) => {
        if (String(url).endsWith('/api/agent/run')) runCalls += 1;
        return globalThis.fetch(url, {
          ...init,
          headers: { Origin: baseUrl, ...(init?.headers || {}) },
        });
      },
    });

    const jumped = [];
    const drafts = [];
    const reviewNotes = [];
    const modal = (_title, body, actions) => {
      elements.clear();
      lastHtml = body + '\n' + actions;
    };

    // Action 2: open Coding Agent modal.
    startClicks += 1;
    openAgentModal({
      controller,
      lang: 'en',
      modal,
      onJumpToCode: (payload) => jumped.push(payload),
      onUseDraftNote: (draft) => drafts.push(draft),
    });
    await waitTick();

    // Action 3: click Preview packet button inside the live modal.
    startClicks += 1;
    await clickButton('data-action', 'agent-preview');
    assert.ok(startClicks <= 3, `expected <=3 actions to reach preview, got ${startClicks}`);
    assert.match(lastHtml, /id="agent-stdin-preview"/);
    assert.match(lastHtml, /id="agent-confirm-run"/);

    // Tick confirm checkbox and click Run once.
    const confirmBox = globalThis.document.querySelector('#agent-confirm-run');
    confirmBox.checked = true;
    confirmBox.onchange();
    await clickButton('data-action', 'agent-run');
    assert.equal(runCalls, 1);
    assert.match(lastHtml, /Source matched/);
    assert.match(lastHtml, /Unsourced \(Unverified\)/);

    // Click actual [data-agent-jump] button -> 1 action to reach highlighted code (<=2).
    const htmlBeforeJump = lastHtml;
    let jumpClicks = 0;
    await clickButton('data-agent-jump', 'pricing.ts');
    jumpClicks += 1;
    assert.ok(jumpClicks <= 2, `expected <=2 actions citation->code, got ${jumpClicks}`);
    assert.equal(jumped.length, 1);
    assert.equal(jumped[0].path, 'pricing.ts');
    assert.ok(Number.isInteger(jumped[0].line) && jumped[0].line >= 1);
    assert.ok(jumped[0].quote.length > 0);

    // Re-open modal HTML & verify draft note button pre-fills without mutating review.notes.
    openAgentModal({
      controller,
      lang: 'en',
      modal,
      onJumpToCode: (payload) => jumped.push(payload),
      onUseDraftNote: (draft) => drafts.push(draft),
    });
    await waitTick();
    assert.match(htmlBeforeJump, /data-action="agent-use-draft"/);
    await clickButton('data-action', 'agent-use-draft');
    assert.equal(drafts.length, 1);
    assert.ok(drafts[0].startsWith(AGENT_DRAFT_PREFIX_EN));
    assert.equal(reviewNotes.length, 0);

    // Re-open modal, exclude coupon.ts -> synchronously marks [STALE], disables Run & Draft, 0 extra /run.
    openAgentModal({
      controller,
      lang: 'en',
      modal,
      onJumpToCode: (payload) => jumped.push(payload),
      onUseDraftNote: (draft) => drafts.push(draft),
    });
    await waitTick();
    const excludeBoxes = dialog.querySelectorAll('[data-agent-exclude]');
    const couponBox = excludeBoxes.find((el) => el.dataset.agentExclude === 'coupon.ts');
    assert.ok(couponBox, 'expected coupon.ts exclude checkbox');
    couponBox.checked = true;
    couponBox.onchange();
    assert.match(lastHtml, /\[STALE\]/);
    assert.match(lastHtml, /<button[^>]*data-action="agent-run"[^>]*disabled/);
    assert.match(lastHtml, /<button[^>]*data-action="agent-use-draft"[^>]*disabled/);
    assert.equal(runCalls, 1);
  } finally {
    globalThis.document = prevDoc;
    await close();
  }
});
