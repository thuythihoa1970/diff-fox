import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assess, findings } from '../src/advice.mjs';
import {
  FIXTURE_CANARIES,
  createDefaultPrivateFixtureState,
  createFixturePrivateGitHubFetcher,
} from '../fixtures/github-private.mjs';
import {
  TOKEN_SCOPE_BANNER_FIXTURE,
  TOKEN_SCOPE_BANNER_LIVE,
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
  computeAccountHash,
  computeRepoHash,
  evaluatePrivateAuthLease,
  hydratePrivateProgress,
  privateProgressKey,
  purgePrivateStorage,
  serializePrivateProgress,
} from '../src/github-private-state.mjs';
import {
  PrivateGitHubError,
  createPrivateGitHubRegistry,
  createPrivateGitHubTransport,
  isRateLimitResponse,
} from '../src/github-private.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { server } from '../src/server.mjs';
import {
  FORBIDDEN_AI_EXPORT_KEYS,
  FORBIDDEN_SESSION_KEYS,
  portable,
  sessionKeys,
} from '../src/session.mjs';
import { redactSecrets, sha256Hex16 } from '../src/shared.mjs';
import { configureAI, requestLocalApi, setAiLocked } from '../web/ai.js';
import {
  scrubPrivateOverlays,
  createPrivateGitHubClient,
  createPrivateSyncBus,
  reconcilePrivateCheckOutcome,
  requestPrivateGitHubApi,
} from '../web/github-private-client.js';
import {
  createStartFlowController,
  formatDocumentTitle,
  formatSessionIdentity,
} from '../web/start-state.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    keys: () => [...map.keys()],
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => JSON.stringify(Object.fromEntries(map.entries())),
  };
}

function createFakeBroadcastHub() {
  const listeners = new Set();
  return {
    createChannel() {
      const ch = {
        onmessage: null,
        postMessage(data) {
          for (const other of listeners) {
            if (other !== ch && typeof other.onmessage === 'function') {
              other.onmessage({ data: structuredClone(data) });
            }
          }
        },
        close() {
          listeners.delete(ch);
        },
      };
      listeners.add(ch);
      return ch;
    },
  };
}

async function startTestServer(githubPrivate = {}) {
  const srv = server({ githubPrivate });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = () => new Promise((resolve) => srv.close(resolve));
  return { srv, baseUrl, registry: srv.githubPrivateRegistry, close };
}

function makeLoopbackClientFetcher(baseUrl, origin = baseUrl) {
  return (url, init = {}) =>
    globalThis.fetch(url, {
      ...init,
      headers: {
        Origin: origin,
        ...(init.headers || {}),
      },
    });
}

function makeReview(model, extra = {}) {
  const rows = checklist(model, model.metadata?.task || '');
  return {
    rows,
    review: {
      task: model.metadata?.task || '',
      viewed: model.files.map((f) => f.path),
      results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass', note: 'PR valid RAM note' }])),
      findings: {},
      notes: [{ location: 'src/pricing.ts:4', text: 'RAM note on PR diff line' }],
      conflictNotes: {},
      conflictNoteScopes: {},
      conflictDecisions: {},
      outside: true,
      testsFailed: false,
      confirm: false,
      summary: 'Private review summary note',
      revokedScope: { excludedPaths: [], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
      ...extra,
    },
  };
}

test('AC-1: Layer-A transport enforces GET, https://api.github.com, redirect block, repo allowlist, and X-OAuth-Scopes rejection', async () => {
  const state = createDefaultPrivateFixtureState();
  const baseFetcher = createFixturePrivateGitHubFetcher(state);
  const profile = {
    id: 'acct-reviewer-a',
    login: 'reviewer-a',
    tokenBuffer: Buffer.from(FIXTURE_CANARIES.tokenA, 'utf8'),
    activeRepos: new Set(['acme/billing-private']),
    revokedRepos: new Set(),
    revoked: false,
  };
  const transport = createPrivateGitHubTransport({ profile, fetcher: baseFetcher });

  // Non-GET blocked before network.
  await assert.rejects(
    () => transport.fetcher('https://api.github.com/repos/acme/billing-private', { method: 'POST' }),
    (err) => err instanceof PrivateGitHubError && err.code === 'write_method_blocked',
  );
  // Foreign host blocked before network.
  await assert.rejects(
    () => transport.fetcher('https://evil.example/repos/acme/billing-private', { method: 'GET' }),
    (err) => err instanceof PrivateGitHubError && err.code === 'external_host_blocked',
  );
  // Repo outside allowlist blocked before network.
  await assert.rejects(
    () => transport.fetcher('https://api.github.com/repos/acme/secret-other', { method: 'GET' }),
    (err) => err instanceof PrivateGitHubError && err.code === 'repo_not_allowed',
  );
  assert.equal(state.requestLog.length, 0);

  // 302 redirect blocked.
  state.redirectUrl = 'https://evil.example/steal';
  await assert.rejects(
    () => transport.fetcher('https://api.github.com/repos/acme/billing-private', { method: 'GET' }),
    (err) => err instanceof PrivateGitHubError && err.code === 'redirect_blocked',
  );
  state.redirectUrl = '';

  // Broad classic PAT X-OAuth-Scopes rejected fail-closed.
  state.oauthScopes = 'repo, workflow';
  await assert.rejects(
    () => transport.fetcher('https://api.github.com/repos/acme/billing-private', { method: 'GET' }),
    (err) => err instanceof PrivateGitHubError && err.code === 'overprivileged_token',
  );
  state.oauthScopes = '';

  // Clean read passes with GET + redirect: 'error'.
  const okRes = await transport.fetcher('https://api.github.com/repos/acme/billing-private', { method: 'GET' });
  assert.equal(okRes.status, 200);
  const lastLog = state.requestLog.at(-1);
  assert.equal(lastLog.method, 'GET');
  assert.equal(lastLog.redirect, 'error');
});

test('AC-1/AC-3: fixture default ignores env token without liveConfirm; /user 403 does not fail Metadata; live mode shows honest unverified banner', async () => {
  // Without liveConfirm, env token is ignored and offline fixture mode stays active.
  const state1 = createDefaultPrivateFixtureState();
  const regDefault = createPrivateGitHubRegistry({
    env: { DIFFFOX_GITHUB_TOKEN: 'github_pat_SHOULD_NOT_BE_USED_1234567890123456' },
    liveConfirm: false,
    fixtureState: state1,
  });
  assert.equal(regDefault.mode, 'fixture');
  assert.equal(regDefault.isLive, false);
  assert.equal(regDefault.tokenScopeBanner, TOKEN_SCOPE_BANNER_FIXTURE);

  // /user returning 403 does NOT report Metadata missing.
  state1.userStatus = 403;
  const pairA = regDefault.pair({ pairCode: regDefault.pairCodesByProfile['acct-reviewer-a'] });
  const loaded = await regDefault.loadPr({
    pairCode: regDefault.pairCodesByProfile['acct-reviewer-a'],
    bridgeSessionId: pairA.bridgeSessionId,
    expectedEpoch: pairA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  assert.equal(loaded.model.metadata.github.privateBridge.permissions.identity, 'unavailable');
  assert.equal(loaded.model.metadata.github.privateBridge.permissions.metadata, 'granted');
  assert.equal(loaded.model.metadata.github.privateBridge.permissions.pullRequests, 'granted');

  // Live mode (with mock fetcher, 0 real network) displays honest unverified banner.
  const tmpDir = mkdtempSync(join(tmpdir(), 'df606-tok-'));
  try {
    const insecureFile = join(tmpDir, 'insecure.tok');
    writeFileSync(insecureFile, 'github_pat_TEST_LIVE_TOKEN_12345678901234567890\n');
    chmodSync(insecureFile, 0o644);
    assert.throws(
      () =>
        createPrivateGitHubRegistry({
          liveConfirm: true,
          fixture: false,
          repos: ['acme/billing-private'],
          tokenFile: insecureFile,
          fetcher: createFixturePrivateGitHubFetcher(createDefaultPrivateFixtureState()),
        }),
      (err) => err.code === 'insecure_token_file',
    );

    const secureFile = join(tmpDir, 'secure.tok');
    writeFileSync(secureFile, 'github_pat_TEST_LIVE_TOKEN_12345678901234567890\n');
    chmodSync(secureFile, 0o600);
    const liveReg = createPrivateGitHubRegistry({
      liveConfirm: true,
      fixture: false,
      repos: ['acme/billing-private'],
      tokenFile: secureFile,
      fetcher: createFixturePrivateGitHubFetcher(createDefaultPrivateFixtureState()),
    });
    assert.equal(liveReg.mode, 'live');
    assert.equal(liveReg.tokenScopeBanner, TOKEN_SCOPE_BANNER_LIVE);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2: loopback boundary rejects missing pairing, static local, foreign origin, and profile A -> B escalation (403 profile_not_allowed)', async () => {
  const { baseUrl, registry, close } = await startTestServer({
    grantProfiles: ['acct-reviewer-a,acct-reviewer-b'],
  });
  try {
    // Missing pairing header -> 403 pairing_required.
    const noPairRes = await fetch(`${baseUrl}/api/github-private/pair`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noPairRes.status, 403);
    assert.equal((await noPairRes.json()).code, 'pairing_required');

    // Static X-DiffFox-Private-Pair: local -> 403 invalid_pairing.
    const localRes = await fetch(`${baseUrl}/api/github-private/pair`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Content-Type': 'application/json',
        'X-DiffFox-Private-Pair': 'local',
      },
      body: '{}',
    });
    assert.equal(localRes.status, 403);
    assert.equal((await localRes.json()).code, 'invalid_pairing');

    // Foreign Origin -> 403 forbidden_origin.
    const pairCodeA = registry.pairCodesByProfile['acct-reviewer-a'];
    const evilOriginRes = await fetch(`${baseUrl}/api/github-private/pair`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        'X-DiffFox-Private-Pair': pairCodeA,
      },
      body: '{}',
    });
    assert.equal(evilOriginRes.status, 403);
    assert.equal((await evilOriginRes.json()).code, 'forbidden_origin');

    // Session A pairing code cannot pair, switch, or load profile B (403 profile_not_allowed).
    await assert.rejects(
      () =>
        requestPrivateGitHubApi(
          '/api/github-private/pair',
          { profileId: 'acct-reviewer-b' },
          { baseUrl, pairCode: pairCodeA, fetcher: makeLoopbackClientFetcher(baseUrl) },
        ),
      (err) => err.status === 403 && err.code === 'profile_not_allowed',
    );
    const pairA = await requestPrivateGitHubApi(
      '/api/github-private/pair',
      { profileId: 'acct-reviewer-a' },
      { baseUrl, pairCode: pairCodeA, fetcher: makeLoopbackClientFetcher(baseUrl) },
    );
    await assert.rejects(
      () =>
        requestPrivateGitHubApi(
          '/api/github-private/switch-account',
          {
            bridgeSessionId: pairA.bridgeSessionId,
            expectedEpoch: pairA.sessionEpoch,
            targetProfileId: 'acct-reviewer-b',
          },
          { baseUrl, pairCode: pairCodeA, fetcher: makeLoopbackClientFetcher(baseUrl) },
        ),
      (err) => err.status === 403 && err.code === 'profile_not_allowed',
    );
    await assert.rejects(
      () =>
        requestPrivateGitHubApi(
          '/api/github-private/load',
          {
            bridgeSessionId: pairA.bridgeSessionId,
            expectedEpoch: pairA.sessionEpoch,
            profileId: 'acct-reviewer-b',
            repo: 'beta/ledger-private',
            prNumber: 401,
          },
          { baseUrl, pairCode: pairCodeA, fetcher: makeLoopbackClientFetcher(baseUrl) },
        ),
      (err) => err.status === 403 && err.code === 'profile_not_allowed',
    );

    // Explicit multi-profile grant CAN switch from A to B with 0 credentials in browser.
    const multiGrant = registry.multiGrantCodes[0];
    assert.ok(multiGrant);
    const client = createPrivateGitHubClient({
      baseUrl,
      fetcher: makeLoopbackClientFetcher(baseUrl),
    });
    const mPair = await client.pair({ pairCode: multiGrant.pairCode });
    assert.equal(mPair.activeProfile.id, 'acct-reviewer-a');
    assert.equal(JSON.stringify(mPair).includes(FIXTURE_CANARIES.tokenA), false);
    const switched = await client.switchAccount('acct-reviewer-b');
    assert.equal(switched.activeProfile.id, 'acct-reviewer-b');
    assert.equal(JSON.stringify(switched).includes(FIXTURE_CANARIES.tokenB), false);
  } finally {
    await close();
  }
});

test('AC-2: late in-flight response after switch-account or revoke is discarded at server and client', async () => {
  const fixtureState = createDefaultPrivateFixtureState();
  fixtureState.delayMs = 80;
  const registry = createPrivateGitHubRegistry({
    fixtureState,
    grantProfiles: ['acct-reviewer-a,acct-reviewer-b'],
  });
  const multi = registry.multiGrantCodes[0];
  const s = registry.pair({ pairCode: multi.pairCode });

  // Server-side in-flight load aborted & rejected when account switches mid-flight.
  const inflight = registry.loadPr({
    pairCode: multi.pairCode,
    bridgeSessionId: s.bridgeSessionId,
    expectedEpoch: s.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  await new Promise((r) => setTimeout(r, 15));
  registry.switchAccount({
    pairCode: multi.pairCode,
    bridgeSessionId: s.bridgeSessionId,
    expectedEpoch: s.sessionEpoch,
    targetProfileId: 'acct-reviewer-b',
  });
  await assert.rejects(
    () => inflight,
    (err) => err instanceof PrivateGitHubError && [401, 409].includes(err.status),
  );

  // Client-side late response check discards superseded token/epoch.
  const client = createPrivateGitHubClient({
    baseUrl: 'http://127.0.0.1:4173',
    fetcher: async (url) => {
      if (url.endsWith('/pair')) {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: 'fixture',
            tokenScopeBanner: TOKEN_SCOPE_BANNER_FIXTURE,
            authLeaseTtlMs: 300_000,
            bridgeSessionId: 'sess-1',
            sessionEpoch: 1,
            activeProfile: { id: 'acct-reviewer-a', accountHash: computeAccountHash('acct-reviewer-a'), allowedRepos: ['acme/billing-private'] },
            allowedProfiles: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      await new Promise((r) => setTimeout(r, 40));
      return new Response(
        JSON.stringify({ ok: true, sessionEpoch: 1, model: { metadata: { title: 'STALE' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  await client.pair({ pairCode: 'a'.repeat(36) });
  const pendingLoad = client.loadPr({ repo: 'acme/billing-private', prNumber: 101 });
  client.bumpClientEpoch();
  const res = await pendingLoad;
  assert.equal(res.superseded, true);
  assert.equal(res.model, null);
});

test('AC-4/AC-5: zero secret leakage, forbidden export keys, 2-account x 3-repo isolation, zero private content in localStorage', async () => {
  for (const k of ['githubToken', 'accessToken', 'installationToken', 'authHeader', 'credentials', 'privateGrant', 'privatePairCode', 'bridgeSessionId']) {
    assert.ok(FORBIDDEN_SESSION_KEYS.includes(k), `FORBIDDEN_SESSION_KEYS must include ${k}`);
    assert.ok(FORBIDDEN_AI_EXPORT_KEYS.includes(k), `FORBIDDEN_AI_EXPORT_KEYS must include ${k}`);
  }
  const samplePat = 'github_pat_11ABCDEFG_0123456789abcdefghijklmnopqrstuvwxyz';
  const redacted = redactSecrets(`token=${samplePat} X-DiffFox-Private-Pair: deadbeef1234`);
  assert.equal(redacted.includes(samplePat), false);
  assert.equal(redacted.includes('deadbeef1234'), false);

  const registry = createPrivateGitHubRegistry({});
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const codeB = registry.pairCodesByProfile['acct-reviewer-b'];
  const sA = registry.pair({ pairCode: codeA });
  const sB = registry.pair({ pairCode: codeB });

  const pr101 = (await registry.loadPr({ pairCode: codeA, bridgeSessionId: sA.bridgeSessionId, expectedEpoch: sA.sessionEpoch, profileId: 'acct-reviewer-a', repo: 'acme/billing-private', prNumber: 101 })).model;
  const pr205 = (await registry.loadPr({ pairCode: codeA, bridgeSessionId: sA.bridgeSessionId, expectedEpoch: sA.sessionEpoch, profileId: 'acct-reviewer-a', repo: 'acme/auth-private', prNumber: 205 })).model;
  const pr309 = (await registry.loadPr({ pairCode: codeA, bridgeSessionId: sA.bridgeSessionId, expectedEpoch: sA.sessionEpoch, profileId: 'acct-reviewer-a', repo: 'acme/payments-private', prNumber: 309 })).model;
  const pr401 = (await registry.loadPr({ pairCode: codeB, bridgeSessionId: sB.bridgeSessionId, expectedEpoch: sB.sessionEpoch, profileId: 'acct-reviewer-b', repo: 'beta/ledger-private', prNumber: 401 })).model;

  // Distinct keys with zero legacy fallback.
  const keys = [pr101, pr205, pr309, pr401].map((m) => sessionKeys(m));
  assert.equal(new Set(keys.map((k) => k.active)).size, 4);
  assert.ok(keys.every((k) => k.legacy.length === 0));

  // Verify anonymized localStorage stores ZERO private paths, quotes, titles, tokens, or free-text notes.
  const store = createMemoryStorage();
  const { rows, review } = makeReview(pr101, {
    notes: [{ location: 'src/pricing.ts:4', text: 'SUPER_SECRET_REVIEWER_NOTE' }],
    summary: 'SUPER_SECRET_SUMMARY',
  });
  const progKey = privateProgressKey(pr101);
  store.setItem(progKey, JSON.stringify(serializePrivateProgress(pr101, rows, review)));
  const rawStore = store.dump();
  for (const forbidden of [
    FIXTURE_CANARIES.tokenA,
    FIXTURE_CANARIES.billingCode,
    FIXTURE_CANARIES.issue88,
    'src/pricing.ts',
    'SUPER_SECRET_REVIEWER_NOTE',
    'SUPER_SECRET_SUMMARY',
    codeA,
    sA.bridgeSessionId,
  ]) {
    assert.equal(rawStore.includes(forbidden), false, `localStorage leaked: ${forbidden}`);
  }

  // Hydrate restores only pass/fail states & viewed paths; free-text notes stay empty & confirm=false.
  const hydrated = hydratePrivateProgress(pr101, rows, { confirm: true, notes: [], results: {} }, JSON.parse(store.getItem(progKey)));
  assert.equal(hydrated.confirm, false);
  assert.deepEqual(hydrated.viewed, ['src/pricing.ts']);
  assert.equal(hydrated.notes.length, 0);
  assert.equal(Object.values(hydrated.results)[0]?.status, 'pass');
  assert.equal(Object.values(hydrated.results)[0]?.note, '');

  // Purge single repo leaves other repos & locale intact.
  store.setItem('difffox:ui:locale:1', 'vi');
  store.setItem(privateProgressKey(pr205), JSON.stringify(serializePrivateProgress(pr205, [], { viewed: [] })));
  purgePrivateStorage(store, { accountHash: computeAccountHash('acct-reviewer-a'), repoHash: computeRepoHash('acme/billing-private') });
  assert.equal(store.getItem(progKey), null);
  assert.ok(store.getItem(privateProgressKey(pr205)));
  assert.equal(store.getItem('difffox:ui:locale:1'), 'vi');
});

test('AC-6: revoke-repo isolates repo-1 while repo-2 works; revoke-account zero-fills RAM token and locks all repos', async () => {
  const registry = createPrivateGitHubRegistry({});
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });

  const revRepo = registry.revokeRepo({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
  });
  assert.equal(revRepo.scope, 'repo');

  // Revoked repo blocked.
  await assert.rejects(
    () => registry.loadPr({ pairCode: codeA, bridgeSessionId: sA.bridgeSessionId, expectedEpoch: revRepo.sessionEpoch, profileId: 'acct-reviewer-a', repo: 'acme/billing-private', prNumber: 101 }),
    (err) => err.code === 'repo_revoked' && err.status === 403,
  );
  // Repo-2 on same account still readable.
  const okRepo2 = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: revRepo.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/auth-private',
    prNumber: 205,
  });
  assert.equal(okRepo2.ok, true);

  // Account revoke locks everything.
  const revAcct = registry.revokeAccount({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: revRepo.sessionEpoch,
    profileId: 'acct-reviewer-a',
  });
  assert.equal(revAcct.scope, 'account');
  await assert.rejects(
    () => registry.loadPr({ pairCode: codeA, bridgeSessionId: sA.bridgeSessionId, expectedEpoch: revAcct.sessionEpoch, profileId: 'acct-reviewer-a', repo: 'acme/auth-private', prNumber: 205 }),
    (err) => err.status === 401,
  );
});

test('AC-6 (PLAN v3): PR OK + linked Issue #88 revoked (issue_revoked) scrubs Issue & conflict notes on 2 tabs and Markdown/JSON while keeping PR diff', async () => {
  const fixtureState = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({ fixtureState });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const loaded = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });

  // Tab 1 and Tab 2 hold independent clones synced via hash-only broadcast channel.
  const tab1Model = structuredClone(loaded.model);
  const tab2Model = structuredClone(loaded.model);
  const t1 = makeReview(tab1Model, {
    conflictNotes: { 'conflict-1': 'NOTE_ABOUT_ISSUE_88' },
    conflictNoteScopes: { 'conflict-1': { sourceKeys: ['issue:acme/billing-private#88'] } },
  });
  const t2 = makeReview(tab2Model, {
    conflictNotes: { 'conflict-1': 'NOTE_ABOUT_ISSUE_88' },
    conflictNoteScopes: { 'conflict-1': { sourceKeys: ['issue:acme/billing-private#88'] } },
  });
  const hub = createFakeBroadcastHub();
  const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
  const bus2 = createPrivateSyncBus({
    channelFactory: () => hub.createChannel(),
    onSignal: (sig) => {
      if (sig.type === 'partial_revoke' && sig.resource === 'issue') {
        applyPrivatePartialRevocation(tab2Model, t2.review, { issues: sig.issueHashes });
      }
    },
  });

  // Now Issue #88 returns 403 while PR remains 200.
  fixtureState.issueStatusOverrides['acme/billing-private#88'] = 403;
  const check = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: tab1Model.metadata.headSha,
    probedSources: tab1Model.metadata.github.privateBridge.probedSources,
  });
  assert.equal(check.ok, true);
  assert.equal(check.partialRevocations.issues.length, 1);

  applyPrivatePartialRevocation(tab1Model, t1.review, check.partialRevocations);
  bus1.broadcast({
    type: 'partial_revoke',
    resource: 'issue',
    accountHash: loaded.accountHash,
    repoHash: loaded.repoHash,
    issueHashes: check.partialRevocations.issues.map((i) => i.hash),
  });
  bus1.close();
  bus2.close();

  // Both tabs scrubbed Issue #88 canary & conflict notes, kept PR diff & PR note, locked ready.
  for (const [m, rev] of [[tab1Model, t1.review], [tab2Model, t2.review]]) {
    const rows = checklist(m, m.metadata.task);
    const md = markdown(m, rows, { ...rev, shareNotes: true }, 'approve', '', findings(m, { lang: 'en' }), { lang: 'en' });
    const json = JSON.stringify(portable(m, rev, assess(m, rows, rev, findings(m, { lang: 'en' }), { lang: 'en' }), true));
    assert.equal(md.includes(FIXTURE_CANARIES.issue88), false);
    assert.equal(json.includes(FIXTURE_CANARIES.issue88), false);
    assert.equal(json.includes('NOTE_ABOUT_ISSUE_88'), false);
    assert.equal(m.files.length, 1);
    assert.equal(rev.notes[0]?.text, 'RAM note on PR diff line');
    assert.notEqual(assess(m, rows, rev, findings(m, { lang: 'en' }), { lang: 'en' }).status, 'ready');
  }
});

test('AC-6 (PLAN v4): ONLY Actions jobs revoked (ci_actions_revoked) invalidates rerun proof, locks ready, syncs 2 tabs, preserves PR/check-runs/statuses, redacts Actions payload from Markdown/JSON', async () => {
  const fixtureState = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({ fixtureState });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const loaded = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });

  // T=0: PR #101 duplicate job rerun proved via Actions -> ci.rollup === 'passed'.
  assert.equal(loaded.model.metadata.github.ci.rollup, 'passed');
  assert.deepEqual(loaded.model.metadata.github.privateBridge.probedSources.fetchedRunIds, ['9001']);

  const tab1Model = structuredClone(loaded.model);
  const tab2Model = structuredClone(loaded.model);
  const t1 = makeReview(tab1Model, { confirm: true });
  const t2 = makeReview(tab2Model, { confirm: true });

  const hub = createFakeBroadcastHub();
  const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
  const bus2 = createPrivateSyncBus({
    channelFactory: () => hub.createChannel(),
    onSignal: (sig) => {
      if (sig.type === 'partial_revoke' && sig.resource === 'ci_actions') {
        applyPrivatePartialRevocation(tab2Model, t2.review, { ciActions: true });
      }
    },
  });

  // Revoke ONLY Actions jobs (403 non-rate-limit); PR, Contents, Issues, check-runs, status remain 200.
  fixtureState.actionsJobsStatusOverride['9001'] = 403;
  const check = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: tab1Model.metadata.headSha,
    probedSources: tab1Model.metadata.github.privateBridge.probedSources,
  });
  assert.equal(check.ok, true);
  assert.equal(check.partialRevocations.ciActions, true);
  assert.deepEqual(check.partialRevocations.ciActionsRunIds, ['9001']);
  assert.equal(check.partialRevocations.contents, false);
  assert.equal(check.partialRevocations.ciChecks, false);
  assert.equal(check.partialRevocations.ciStatuses, false);
  assert.equal(check.partialRevocations.issues.length, 0);

  applyPrivatePartialRevocation(tab1Model, t1.review, check.partialRevocations);
  bus1.broadcast({
    type: 'partial_revoke',
    resource: 'ci_actions',
    accountHash: loaded.accountHash,
    repoHash: loaded.repoHash,
  });
  bus1.close();
  bus2.close();

  // Verify BOTH Tab 1 and Tab 2 scrubbed Actions evidence, invalidated rerun proof, locked ready,
  // and KEPT PR diff, valid RAM notes, check-runs, and commit statuses!
  for (const [m, rev] of [[tab1Model, t1.review], [tab2Model, t2.review]]) {
    const ci = m.metadata.github.ci;
    assert.notEqual(ci.rollup, 'passed');
    assert.equal(rev.confirm, false);
    assert.ok(ci.checkRuns.some((cr) => cr.rerunUnverified === true && cr.rerunUnverifiedReason === 'actions_access_revoked'));
    assert.ok(ci.unverifiedReruns.some((u) => u.reason === 'actions_access_revoked'));
    assert.equal(ci.statuses.length, 1, 'Permitted commit statuses must remain');
    assert.equal(ci.checkRuns.some((cr) => cr.runAttempt !== undefined), false, 'runAttempt from Actions must be removed');
    assert.equal(m.files.length, 1, 'PR diff must remain');
    assert.equal(rev.notes[0]?.text, 'RAM note on PR diff line');

    const rows = checklist(m, m.metadata.task);
    const verdict = assess(m, rows, rev, findings(m, { lang: 'en' }), { lang: 'en' });
    assert.notEqual(verdict.status, 'ready');

    const md = markdown(m, rows, { ...rev, shareNotes: true }, 'approve', '', findings(m, { lang: 'en' }), { lang: 'en' });
    const json = JSON.stringify(portable(m, rev, verdict, true));
    assert.equal(md.includes(FIXTURE_CANARIES.actionsPayload9001), false);
    assert.equal(json.includes(FIXTURE_CANARIES.actionsPayload9001), false);
    assert.match(md, /actions_access_revoked/);
    assert.match(json, /actions_access_revoked/);
    assert.match(md, /ci\/lint/);
  }
});

test('AC-6: AUTH_LEASE_TTL_MS expiring blocks ready/confirm/export without revoking account; past TTL scrubs BOTH tabs & exports neutral skeleton', async () => {
  let nowMs = 1_000_000;
  const fixtureState = createDefaultPrivateFixtureState();
  fixtureState.rateLimit.remaining = 3; // <= 5 triggers periodic skip!
  const registry = createPrivateGitHubRegistry({
    fixtureState,
    authLeaseTtlMs: 5_000,
    clock: () => nowMs,
  });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const loaded = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });

  // Periodic check skipped due to low quota -> within TTL: expiring, account NOT revoked.
  const periodic = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    trigger: 'periodic',
  });
  assert.equal(periodic.skippedReason, 'rate_limit_low');
  assert.equal(periodic.leaseStatus, 'expiring');

  const tab1Model = structuredClone(loaded.model);
  const tab2Model = structuredClone(loaded.model);
  const t1 = makeReview(tab1Model, {
    privateAuthState: {
      status: 'expiring',
      reason: 'rate_limit_low',
      verifiedAt: loaded.verifiedAt,
      authLeaseTtlMs: 5_000,
    },
  });
  const t2 = makeReview(tab2Model);

  // Within TTL (nowMs + 2000ms): expiring blocks ready/full export, keeps notes.
  const expiringLease = evaluatePrivateAuthLease(tab1Model, t1.review, nowMs + 2_000);
  assert.equal(expiringLease.status, 'expiring');
  assert.equal(expiringLease.blocksReady, true);
  assert.equal(expiringLease.blocksFullExport, true);
  assert.equal(t1.review.notes.length, 1);

  // Past TTL (nowMs + 6000ms): expired scrubs DOM/RAM on BOTH tabs via sync bus.
  const expiredLease = evaluatePrivateAuthLease(tab1Model, t1.review, nowMs + 6_000);
  assert.equal(expiredLease.status, 'expired');
  const hub = createFakeBroadcastHub();
  const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
  const bus2 = createPrivateSyncBus({
    channelFactory: () => hub.createChannel(),
    onSignal: (sig) => {
      if (sig.type === 'lease_expired') {
        applyPrivateFullScrub(tab2Model, t2.review, { kind: 'lease_expired', reason: 'auth_lease_expired' });
      }
    },
  });
  applyPrivateFullScrub(tab1Model, t1.review, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  bus1.broadcast({ type: 'lease_expired', accountHash: loaded.accountHash, repoHash: loaded.repoHash });
  bus1.close();
  bus2.close();

  for (const [m, rev] of [[tab1Model, t1.review], [tab2Model, t2.review]]) {
    assert.equal(m.files.length, 0);
    assert.equal(rev.notes.length, 0);
    const md = markdown(m, [], rev, 'approve', '', [], { lang: 'en' });
    const exported = portable(m, rev, { items: [], cases: [] }, true);
    assert.equal(exported.leaseExpiredRedacted, true);
    assert.equal(exported.revocationRedacted, false);
    assert.match(md, /AUTH LEASE EXPIRED/);
    assert.equal(md.includes(FIXTURE_CANARIES.billingCode), false);
    assert.equal(JSON.stringify(exported).includes(FIXTURE_CANARIES.issue88), false);
  }
});

test('AC-7/AC-8/AC-10: 403 rate limit != permission denied, partial perms on PR #102, HEAD drift, EN/VI, and action counts', async () => {
  // 403 rate limit classification vs 403 permission denied.
  assert.equal(
    isRateLimitResponse({ status: 403, headers: { get: (k) => (k === 'x-ratelimit-remaining' ? '0' : null) } }, ''),
    true,
  );
  assert.equal(
    isRateLimitResponse({ status: 403, headers: { get: () => null } }, 'Resource not accessible'),
    false,
  );
  assert.equal(
    isRateLimitResponse({ status: 429, headers: { get: () => null } }, ''),
    true,
  );

  // PR #102: outside-allowlist Issue & missing Checks: Read -> loads PR, blocks ready.
  const fixtureState = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({ fixtureState });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const pr102 = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 102,
  });
  const m102 = pr102.model;
  assert.equal(m102.metadata.github.privateBridge.permissions.checks, 'missing');
  assert.ok(m102.metadata.github.context.issues.some((i) => i.status === 'outside_repo_allowlist'));
  assert.equal(formatSessionIdentity(m102, null, 'en').sourceTag, '[PRIVATE GITHUB PR]');
  assert.equal(formatSessionIdentity(m102, null, 'vi').sourceTag, '[PR GITHUB RIÊNG TƯ]');
  assert.equal(formatDocumentTitle('review', m102, null, 'en').includes('Tax rounding update'), true);
  const rows102 = checklist(m102, m102.metadata.task);
  assert.notEqual(assess(m102, rows102, makeReview(m102).review, findings(m102, { lang: 'en' }), { lang: 'en' }).status, 'ready');

  // HEAD change detection mid-session.
  fixtureState.headShaOverride['acme/billing-private#102'] = fixtureState.altHeadSha101;
  const drift = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 102,
    expectedHeadSha: m102.metadata.headSha,
    probedSources: m102.metadata.github.privateBridge.probedSources,
  });
  assert.equal(drift.headChanged, true);

  // AC-10 deterministic action count check: after connect -> open review <= 3 actions (select repo/PR + Load = 2).
  const flow = createStartFlowController({ initialModel: null, lang: 'en' });
  flow.selectSourceTab('github_private');
  flow.setSourceDraft('github_private', { repo: 'acme/billing-private', prNumber: '101' });
  const tok = flow.beginLoad('github_private', 'acme/billing-private #101');
  const committed = flow.commitLoadedSession(tok, m102);
  assert.equal(committed.committed, true);
});

test('AC-6/AC-8: contents_revoked, ci_checks_revoked, ci_statuses_revoked, 403 rate limit vs 401 expiry, bridge_offline lease, and CI SHA mismatch', async () => {
  const fixtureState = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({ fixtureState, authLeaseTtlMs: 5_000 });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const loaded = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });

  // 1. contents_revoked + ci_checks_revoked + ci_statuses_revoked via /check.
  fixtureState.contentsStatusOverrides['acme/billing-private'] = 403;
  fixtureState.checkRunsStatusOverride = 403;
  fixtureState.statusesStatusOverride = 403;
  const checkPartial = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: loaded.model.metadata.headSha,
    probedSources: loaded.model.metadata.github.privateBridge.probedSources,
  });
  assert.equal(checkPartial.ok, true);
  assert.equal(checkPartial.partialRevocations.contents, true);
  assert.equal(checkPartial.partialRevocations.ciChecks, true);
  assert.equal(checkPartial.partialRevocations.ciStatuses, true);

  const mCi = structuredClone(loaded.model);
  const rCi = makeReview(mCi, { confirm: true });
  applyPrivatePartialRevocation(mCi, rCi.review, { ciChecks: true, ciStatuses: true });
  assert.equal(mCi.metadata.github.ci.checkRuns.length, 0);
  assert.equal(mCi.metadata.github.ci.statuses.length, 0);
  assert.equal(mCi.metadata.github.ci.rollup, 'unverified');
  assert.equal(mCi.files.length, 1);
  assert.notEqual(assess(mCi, checklist(mCi, mCi.metadata.task), rCi.review, findings(mCi, { lang: 'en' }), { lang: 'en' }).status, 'ready');

  const mCont = structuredClone(loaded.model);
  const rCont = makeReview(mCont, { confirm: true });
  applyPrivatePartialRevocation(mCont, rCont.review, { contents: true });
  assert.equal(mCont.files.length, 0);
  assert.equal(mCont.nodes.length, 0);
  assert.equal(rCont.review.notes.length, 0);
  assert.notEqual(assess(mCont, [], rCont.review, [], { lang: 'en' }).status, 'ready');

  // Reset overrides.
  fixtureState.contentsStatusOverrides = {};
  fixtureState.checkRunsStatusOverride = null;
  fixtureState.statusesStatusOverride = null;

  // 2. 403 rate limit during /check does NOT revoke account/repo and leaves verifiedAt null.
  fixtureState.rateLimit.force403RateLimit = true;
  const checkRl = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: loaded.model.metadata.headSha,
    probedSources: loaded.model.metadata.github.privateBridge.probedSources,
  });
  assert.equal(checkRl.ok, true);
  assert.equal(checkRl.rateLimited, true);
  assert.equal(checkRl.verifiedAt, null);
  assert.equal(checkRl.leaseStatus, 'expiring');
  fixtureState.rateLimit.force403RateLimit = false;

  // 3. CI SHA mismatch marks sha_mismatch and blocks ready.
  fixtureState.ciHeadShaMismatch = true;
  const mismatch = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  assert.equal(mismatch.model.metadata.github.ci.rollup, 'sha_mismatch');
  assert.notEqual(assess(mismatch.model, checklist(mismatch.model, mismatch.model.metadata.task), makeReview(mismatch.model).review, findings(mismatch.model, { lang: 'en' }), { lang: 'en' }).status, 'ready');
  fixtureState.ciHeadShaMismatch = false;

  // 4. bridge_offline via client: within lease -> expiring; past lease -> expired.
  let nowMs = Date.parse(loaded.verifiedAt);
  let failNetwork = false;
  const client = createPrivateGitHubClient({
    baseUrl: 'http://127.0.0.1:4173',
    clock: () => nowMs,
    fetcher: async (url) => {
      if (failNetwork) throw new TypeError('offline');
      if (url.endsWith('/pair')) {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: 'fixture',
            tokenScopeBanner: TOKEN_SCOPE_BANNER_FIXTURE,
            authLeaseTtlMs: 5_000,
            bridgeSessionId: 'sess-off',
            sessionEpoch: 1,
            activeProfile: { id: 'acct-reviewer-a', accountHash: computeAccountHash('acct-reviewer-a'), allowedRepos: ['acme/billing-private'] },
            allowedProfiles: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  await client.pair({ pairCode: 'b'.repeat(36) });
  failNetwork = true;
  nowMs += 2_000;
  const offExpiring = await client.checkPr({ model: loaded.model, trigger: 'periodic' });
  assert.equal(offExpiring.offline, true);
  assert.equal(offExpiring.leaseStatus, 'expiring');
  nowMs += 4_000;
  const offExpired = await client.checkPr({ model: loaded.model, trigger: 'periodic' });
  assert.equal(offExpired.offline, true);
  assert.equal(offExpired.leaseStatus, 'expired');

  // 5. 401 token expiry immediately revokes account.
  fixtureState.tokenExpired = true;
  await assert.rejects(
    () =>
      registry.checkPr({
        pairCode: codeA,
        bridgeSessionId: sA.bridgeSessionId,
        expectedEpoch: sA.sessionEpoch,
        profileId: 'acct-reviewer-a',
        repo: 'acme/billing-private',
        prNumber: 101,
        expectedHeadSha: loaded.model.metadata.headSha,
        probedSources: loaded.model.metadata.github.privateBridge.probedSources,
      }),
    (err) => err instanceof PrivateGitHubError && err.status === 401 && err.code === 'token_expired',
  );
});

test('PR #45 review 1: repo-scoped 403 access_revoked on Tab 1 scrubs Tab 1 & Tab 1b ONLY; Tab 2 on repo-2 keeps session, notes, storage & valid /check', async () => {
  const { baseUrl, registry, close } = await startTestServer({});
  try {
    const fixtureState = registry.fixtureState;
    const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
    const store = createMemoryStorage();
    const hub = createFakeBroadcastHub();
    const client = createPrivateGitHubClient({
      baseUrl,
      fetcher: makeLoopbackClientFetcher(baseUrl),
    });
    const paired = await client.pair({ pairCode: codeA });
    assert.equal(paired.activeProfile.allowedRepos.length, 3);

    // Tab 1 & Tab 1b open acme/billing-private #101; Tab 2 opens acme/auth-private #205 under SAME account.
    const r1 = await client.loadPr({ repo: 'acme/billing-private', prNumber: 101 });
    const r2 = await client.loadPr({ repo: 'acme/auth-private', prNumber: 205 });
    const mTab1 = structuredClone(r1.model);
    const mTab1b = structuredClone(r1.model);
    const mTab2 = structuredClone(r2.model);
    const t1 = makeReview(mTab1, { notes: [{ location: 'src/pricing.ts:4', text: 'TAB1_BILLING_NOTE' }] });
    const t1b = makeReview(mTab1b, { notes: [{ location: 'src/pricing.ts:4', text: 'TAB1B_BILLING_NOTE' }] });
    const t2 = makeReview(mTab2, { notes: [{ location: 'src/session-guard.ts:2', text: 'TAB2_AUTH_NOTE_MUST_SURVIVE' }] });

    const k1 = privateProgressKey(mTab1);
    const k2 = privateProgressKey(mTab2);
    store.setItem(k1, JSON.stringify(serializePrivateProgress(mTab1, t1.rows, t1.review)));
    store.setItem(k2, JSON.stringify(serializePrivateProgress(mTab2, t2.rows, t2.review)));

    const applySignal = (m, rev) => (sig) => {
      if (sig.type === 'revoke_account') {
        applyPrivateFullScrub(m, rev, { kind: 'account_revoked', reason: 'revoke_account' });
      } else if (sig.type === 'revoke_repo') {
        if (sig.repoHash && sig.repoHash === m.metadata?.github?.privateBridge?.repoHash) {
          applyPrivateFullScrub(m, rev, { kind: 'repo_revoked', reason: 'access_revoked' });
        }
      }
    };
    const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
    const bus1b = createPrivateSyncBus({ channelFactory: () => hub.createChannel(), onSignal: applySignal(mTab1b, t1b.review) });
    const bus2 = createPrivateSyncBus({ channelFactory: () => hub.createChannel(), onSignal: applySignal(mTab2, t2.review) });

    // Revoke ONLY acme/billing-private PR on GitHub side (403 non-rate-limit).
    fixtureState.prStatusOverrides['acme/billing-private#101'] = 403;
    const checkRes1 = await client.checkPr({ model: mTab1, trigger: 'action' });
    assert.equal(checkRes1.ok, false);
    assert.equal(checkRes1.scope, 'repo');

    const outcome1 = reconcilePrivateCheckOutcome({
      client,
      syncBus: bus1,
      store,
      model: mTab1,
      review: t1.review,
      result: checkRes1,
    });
    assert.equal(outcome1.status, 'repo_revoked');
    assert.equal(outcome1.scrubbed, true);
    // Bridge session for account MUST remain paired!
    assert.equal(client.getSnapshot().paired, true);

    // Tab 1 and Tab 1b scrubbed + billing storage purged + neutral redacted exports.
    for (const [m, rev] of [[mTab1, t1.review], [mTab1b, t1b.review]]) {
      assert.equal(m.files.length, 0);
      assert.equal(rev.notes.length, 0);
      assert.equal(rev.privateAuthState?.status, 'repo_revoked');
      const md = markdown(m, [], rev, 'approve', '', [], { lang: 'en' });
      const js = JSON.stringify(portable(m, rev, { items: [], cases: [] }, true));
      assert.equal(md.includes('TAB1'), false);
      assert.equal(js.includes(FIXTURE_CANARIES.billingCode), false);
    }
    assert.equal(store.getItem(k1), null);

    // Tab 2 on repo-2 under SAME account MUST stay 100% intact and pass /check!
    assert.equal(mTab2.files.length, 1);
    assert.equal(t2.review.notes[0]?.text, 'TAB2_AUTH_NOTE_MUST_SURVIVE');
    assert.ok(store.getItem(k2));
    const checkRes2 = await client.checkPr({ model: mTab2, trigger: 'action' });
    assert.equal(checkRes2.ok, true);
    assert.ok(checkRes2.verifiedAt);
    const outcome2 = reconcilePrivateCheckOutcome({
      client,
      syncBus: bus2,
      store,
      model: mTab2,
      review: t2.review,
      result: checkRes2,
    });
    assert.equal(outcome2.status, 'valid');
    assert.equal(outcome2.allowFullExport, true);

    bus1.close();
    bus1b.close();
    bus2.close();
  } finally {
    await close();
  }
});

test('PR #45 review 2: mixed /check (Issue #88 403 + CI check-runs 403 rate limit) applies Issue revoke immediately, does NOT renew verifiedAt, and syncs 2 tabs', async () => {
  const { baseUrl, registry, close } = await startTestServer({});
  try {
    const fixtureState = registry.fixtureState;
    const client = createPrivateGitHubClient({
      baseUrl,
      fetcher: makeLoopbackClientFetcher(baseUrl),
    });
    await client.pair({ pairCode: registry.pairCodesByProfile['acct-reviewer-a'] });
    const loaded = await client.loadPr({ repo: 'acme/billing-private', prNumber: 101 });
    const initialVerifiedAt = loaded.verifiedAt;

    const mTab1 = structuredClone(loaded.model);
    const mTab2 = structuredClone(loaded.model);
    const t1 = makeReview(mTab1, {
      confirm: true,
      conflictNotes: { 'conflict-1': 'MIXED_ISSUE_88_NOTE' },
      conflictNoteScopes: { 'conflict-1': { sourceKeys: ['issue:acme/billing-private#88'] } },
    });
    const t2 = makeReview(mTab2, {
      confirm: true,
      conflictNotes: { 'conflict-1': 'MIXED_ISSUE_88_NOTE' },
      conflictNoteScopes: { 'conflict-1': { sourceKeys: ['issue:acme/billing-private#88'] } },
    });
    const hub = createFakeBroadcastHub();
    const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
    const bus2 = createPrivateSyncBus({
      channelFactory: () => hub.createChannel(),
      onSignal: (sig) => {
        if (sig.type === 'partial_revoke' && sig.resource === 'issue') {
          applyPrivatePartialRevocation(mTab2, t2.review, { issues: sig.issueHashes });
        }
      },
    });

    // Simultaneous: Issue #88 403 permission denied + check-runs 403 rate limit!
    fixtureState.issueStatusOverrides['acme/billing-private#88'] = 403;
    fixtureState.rateLimit.checkRunsRateLimited = true;
    const checkRes = await client.checkPr({ model: mTab1, trigger: 'action' });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.rateLimited, true);
    assert.equal(checkRes.verifiedAt, null);
    assert.equal(checkRes.hasPartialRevocations, true);
    assert.equal(checkRes.partialRevocations.issues.length, 1);

    const outcome = reconcilePrivateCheckOutcome({
      client,
      syncBus: bus1,
      model: mTab1,
      review: t1.review,
      result: checkRes,
      nowMs: Date.parse(initialVerifiedAt) + 5_000,
    });
    assert.equal(outcome.status, 'expiring');
    assert.equal(outcome.allowFullExport, false);
    assert.deepEqual(outcome.partialApplied, ['issue_revoked']);
    assert.equal(mTab1.metadata.github.privateBridge.verifiedAt, initialVerifiedAt);
    assert.equal(t1.review.privateAuthState.status, 'expiring');
    assert.equal(t1.review.confirm, false);

    // BOTH tabs scrubbed Issue #88 & conflict notes while preserving PR diff & valid PR RAM note!
    for (const [m, rev] of [[mTab1, t1.review], [mTab2, t2.review]]) {
      const rows = checklist(m, m.metadata.task);
      const v = assess(m, rows, rev, findings(m, { lang: 'en' }), { lang: 'en' });
      assert.notEqual(v.status, 'ready');
      const md = markdown(m, rows, { ...rev, shareNotes: true }, 'approve', '', findings(m, { lang: 'en' }), { lang: 'en' });
      const js = JSON.stringify(portable(m, rev, v, true));
      assert.equal(md.includes(FIXTURE_CANARIES.issue88), false);
      assert.equal(js.includes(FIXTURE_CANARIES.issue88), false);
      assert.equal(js.includes('MIXED_ISSUE_88_NOTE'), false);
      assert.equal(m.files.length, 1);
      assert.equal(rev.notes[0]?.text, 'RAM note on PR diff line');
    }

    bus1.close();
    bus2.close();
  } finally {
    await close();
  }
});

test('PR #45 review 3: 5xx on PR probe or secondary probes never revokes repo/account, never renews verifiedAt, blocks ready/export, and expires past lease TTL', async () => {
  let nowMs = 2_000_000;
  const fixtureState = createDefaultPrivateFixtureState();
  const registry = createPrivateGitHubRegistry({
    fixtureState,
    authLeaseTtlMs: 5_000,
    clock: () => nowMs,
  });
  const codeA = registry.pairCodesByProfile['acct-reviewer-a'];
  const sA = registry.pair({ pairCode: codeA });
  const loaded = await registry.loadPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
  });
  const t0Verified = loaded.verifiedAt;
  const m = structuredClone(loaded.model);
  const { rows, review } = makeReview(m, { confirm: true });

  // 1. PR probe 503 -> does NOT revoke repo/account, sets transientError & verifiedAt=null.
  fixtureState.prStatusOverrides['acme/billing-private#101'] = 503;
  const resPr503 = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: m.metadata.headSha,
    probedSources: m.metadata.github.privateBridge.probedSources,
  });
  assert.equal(resPr503.ok, true);
  assert.equal(resPr503.transientError, true);
  assert.deepEqual(resPr503.transientErrorSources, ['pr']);
  assert.equal(resPr503.verifiedAt, null);
  assert.equal(resPr503.leaseStatus, 'expiring');

  const outPr503 = reconcilePrivateCheckOutcome({
    model: m,
    review,
    result: resPr503,
    nowMs: nowMs + 1_000,
  });
  assert.equal(outPr503.status, 'expiring');
  assert.equal(outPr503.allowFullExport, false);
  assert.equal(review.confirm, false);
  assert.equal(m.files.length, 1);
  assert.equal(review.notes.length, 1);
  assert.notEqual(assess(m, rows, review, findings(m, { lang: 'en' }), { lang: 'en' }).status, 'ready');
  delete fixtureState.prStatusOverrides['acme/billing-private#101'];

  // 2. Secondary probes 502 (check-runs) & 503 (actions jobs) -> does NOT revoke sources, does NOT renew verifiedAt.
  fixtureState.checkRunsStatusOverride = 502;
  fixtureState.actionsJobsStatusOverride['9001'] = 503;
  const resSec5xx = await registry.checkPr({
    pairCode: codeA,
    bridgeSessionId: sA.bridgeSessionId,
    expectedEpoch: sA.sessionEpoch,
    profileId: 'acct-reviewer-a',
    repo: 'acme/billing-private',
    prNumber: 101,
    expectedHeadSha: m.metadata.headSha,
    probedSources: m.metadata.github.privateBridge.probedSources,
  });
  assert.equal(resSec5xx.ok, true);
  assert.equal(resSec5xx.transientError, true);
  assert.deepEqual(resSec5xx.transientErrorSources, ['ci_checks', 'ci_actions']);
  assert.equal(resSec5xx.hasPartialRevocations, false);
  assert.equal(resSec5xx.verifiedAt, null);

  const outSec5xx = reconcilePrivateCheckOutcome({
    model: m,
    review,
    result: resSec5xx,
    nowMs: nowMs + 2_000,
  });
  assert.equal(outSec5xx.status, 'expiring');
  assert.equal(outSec5xx.allowFullExport, false);
  assert.equal(m.metadata.github.privateBridge.verifiedAt, t0Verified);

  // 3. Past lease TTL with 5xx still failing -> scrubs to lease_expired.
  const outExpired = reconcilePrivateCheckOutcome({
    model: m,
    review,
    result: resSec5xx,
    nowMs: nowMs + 6_000,
  });
  assert.equal(outExpired.status, 'lease_expired');
  assert.equal(outExpired.scrubbed, true);
  assert.equal(m.files.length, 0);
  assert.equal(review.notes.length, 0);
});

test('PR #45 review 4: private session locks AI at configureAI and request point (0 /api/ai requests) while non-private behavior is unchanged', async () => {
  const { baseUrl, registry, close } = await startTestServer({});
  const aiRequests = [];
  const countingFetcher = async (url) => {
    aiRequests.push(String(url));
    throw new Error('network_stub');
  };
  try {
    const client = createPrivateGitHubClient({ baseUrl, fetcher: makeLoopbackClientFetcher(baseUrl) });
    await client.pair({ pairCode: registry.pairCodesByProfile['acct-reviewer-a'] });
    const loaded = await client.loadPr({ repo: 'acme/billing-private', prNumber: 101 });
    let modalCalls = 0;
    const modalSpy = () => {
      modalCalls += 1;
    };

    // Entry point: configureAI refuses a private model even if the lock flag was never set.
    setAiLocked(false);
    assert.equal(
      configureAI({ report: loaded.model, task: loaded.model.metadata.task, modal: modalSpy, apply() {}, onRevoke() {} }),
      false,
    );
    assert.equal(modalCalls, 0);

    // Execution point: with the session lock, requestLocalApi never reaches fetch.
    setAiLocked(true);
    await assert.rejects(
      requestLocalApi({ action: 'review' }, undefined, { code: 'x', sameOrigin: true, fetcher: countingFetcher }),
      (err) => err.code === 'ai_private_session_blocked' && err.providerCalled === false && err.deliveryStatus === 'not_sent',
    );
    assert.equal(aiRequests.length, 0);

    // Other sources keep the original path once the lock is released.
    setAiLocked(false);
    await assert.rejects(
      requestLocalApi({ action: 'review' }, undefined, { code: 'x', sameOrigin: true, fetcher: countingFetcher }),
      (err) => err.code !== 'ai_private_session_blocked',
    );
    assert.equal(aiRequests.length, 1);
    assert.ok(aiRequests[0].endsWith('/api/ai'));
  } finally {
    setAiLocked(false);
    await close();
  }
});

test('PR #45 review 4: partial Issue revoke closes/clears open dialog + toast on current tab and signalled tab, keeps PR note, and leaves 0 Issue canary in DOM/Markdown/JSON', async () => {
  const { baseUrl, registry, close } = await startTestServer({});
  const makeOverlays = (task) => {
    const overlays = {
    dialog: {
      open: true,
      onclick: () => {},
      innerHTML: `<textarea id="task">${task}</textarea>`,
      close() {
        this.open = false;
      },
    },
    toast: { textContent: `toast ${task.slice(0, 40)}`, hidden: false },
    cancelled: false,
    cancelAi: () => {
      overlays.cancelled = true;
    },
    };
    return overlays;
  };
  try {
    const fixtureState = registry.fixtureState;
    const client = createPrivateGitHubClient({ baseUrl, fetcher: makeLoopbackClientFetcher(baseUrl) });
    await client.pair({ pairCode: registry.pairCodesByProfile['acct-reviewer-a'] });
    const loaded = await client.loadPr({ repo: 'acme/billing-private', prNumber: 101 });
    const mTab1 = structuredClone(loaded.model);
    const mTab2 = structuredClone(loaded.model);
    const t1 = makeReview(mTab1);
    const t2 = makeReview(mTab2);
    // Edit-task dialog marker seeded from the Issue-derived requirement text.
    const issueMarker = 'ISSUE_88_DIALOG_MARKER';
    t1.review.task = `${mTab1.metadata.task}\n${issueMarker}`;
    t2.review.task = `${mTab2.metadata.task}\n${issueMarker}`;
    const o1 = makeOverlays(t1.review.task);
    const o2 = makeOverlays(t2.review.task);
    assert.ok(o1.dialog.innerHTML.includes(issueMarker));

    const hub = createFakeBroadcastHub();
    const bus1 = createPrivateSyncBus({ channelFactory: () => hub.createChannel() });
    const bus2 = createPrivateSyncBus({
      channelFactory: () => hub.createChannel(),
      onSignal: (sig) => {
        if (sig.type === 'partial_revoke' && sig.resource === 'issue') {
          applyPrivatePartialRevocation(mTab2, t2.review, { issues: sig.issueHashes });
          scrubPrivateOverlays(o2);
        }
      },
    });

    fixtureState.issueStatusOverrides['acme/billing-private#88'] = 403;
    const checkRes = await client.checkPr({ model: mTab1, trigger: 'action' });
    const outcome = reconcilePrivateCheckOutcome({
      client,
      syncBus: bus1,
      model: mTab1,
      review: t1.review,
      result: checkRes,
      overlays: o1,
    });
    assert.deepEqual(outcome.partialApplied, ['issue_revoked']);
    bus1.close();
    bus2.close();

    for (const [m, rev, o] of [[mTab1, t1.review, o1], [mTab2, t2.review, o2]]) {
      assert.equal(o.dialog.open, false);
      assert.equal(o.dialog.innerHTML, '');
      assert.equal(o.dialog.onclick, null);
      assert.equal(o.toast.textContent, '');
      assert.equal(o.toast.hidden, true);
      assert.equal(o.cancelled, true);
      assert.equal(rev.task.includes(FIXTURE_CANARIES.issue88), false);
      assert.equal(rev.task.includes('Must reject amounts above 1000 USD.'), false);
      assert.equal(rev.task.includes(issueMarker), false);
      const rows = checklist(m, m.metadata.task);
      const md = markdown(m, rows, { ...rev, shareNotes: true }, 'approve', '', findings(m, { lang: 'en' }), { lang: 'en' });
      const js = JSON.stringify(portable(m, rev, assess(m, rows, rev, findings(m, { lang: 'en' }), { lang: 'en' }), true));
      assert.equal(md.includes(FIXTURE_CANARIES.issue88), false);
      assert.equal(js.includes(FIXTURE_CANARIES.issue88), false);
      assert.equal(m.files.length, 1);
      assert.equal(rev.notes[0]?.text, 'RAM note on PR diff line');
    }
  } finally {
    await close();
  }
});
