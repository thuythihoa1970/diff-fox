import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const PROTO_DIR = path.join(ROOT, 'prototype', 'v0.7-df702');
const DOC_DIR = path.join(ROOT, 'docs', 'v0.7');
const SHOT_DIR = path.join(DOC_DIR, 'screenshots-df702');

const EXPECTED_SHOTS = [
  '01-main-large-en-desktop.png',
  '02-main-large-flows-tab.png',
  '03-main-large-questions-tab.png',
  '04-main-large-jump-to-code.png',
  '05-main-large-vi-locale-stable.png',
  '06-missing-ci-green-no-before.png',
  '07-missing-conflict-and-incomplete.png',
  '08-missing-zero-signals-not-safe.png',
  '09-edge-head-changed-stale.png',
  '10-edge-partial-revoke-flow-interrupted.png',
  '11-edge-full-revoke-neutral.png',
  '12-grayscale-en.png',
  '13-mobile-375x812-blocker-above-fold.png',
  '14-edge-partial-revoke-one-side-behavior.png',
];

function loadPrototypeRuntime() {
  const dataCode = fs.readFileSync(path.join(PROTO_DIR, 'data.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  const sandbox = { console, URL, URLSearchParams, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(dataCode, sandbox, { filename: 'prototype/v0.7-df702/data.js' });
  vm.runInContext(appCode, sandbox, { filename: 'prototype/v0.7-df702/app.js' });
  return { data: sandbox.DIFFFOX_V07_DF702_DATA, app: sandbox.DIFFFOX_V07_DF702_APP };
}

test('deliverables exist: prototype, UX scenarios doc, README, and all 14 screenshots', () => {
  for (const rel of [
    path.join(PROTO_DIR, 'index.html'),
    path.join(PROTO_DIR, 'styles.css'),
    path.join(PROTO_DIR, 'data.js'),
    path.join(PROTO_DIR, 'app.js'),
    path.join(PROTO_DIR, 'README.vi.md'),
    path.join(DOC_DIR, 'df-702-ux-scenarios.vi.md'),
  ]) {
    assert.ok(fs.existsSync(rel), `Missing deliverable: ${path.relative(ROOT, rel)}`);
    assert.ok(fs.statSync(rel).size > 0, `Empty deliverable: ${path.relative(ROOT, rel)}`);
  }

  for (const shot of EXPECTED_SHOTS) {
    const p = path.join(SHOT_DIR, shot);
    assert.ok(fs.existsSync(p), `Missing screenshot: ${shot}`);
    assert.ok(fs.statSync(p).size > 10_000, `Screenshot unexpectedly small: ${shot}`);
  }
});

test('prototype is 100% offline, file://-safe, with zero external assets, network APIs, or local paths', () => {
  const indexHtml = fs.readFileSync(path.join(PROTO_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(indexHtml, /type\s*=\s*["']module["']/i, 'Must use classic scripts for file:// safety');
  assert.doesNotMatch(indexHtml, /<script[^>]+src\s*=\s*["']https?:/i);
  assert.doesNotMatch(indexHtml, /<link[^>]+href\s*=\s*["']https?:/i);

  const filesToScan = [
    path.join(PROTO_DIR, 'index.html'),
    path.join(PROTO_DIR, 'styles.css'),
    path.join(PROTO_DIR, 'data.js'),
    path.join(PROTO_DIR, 'app.js'),
    path.join(PROTO_DIR, 'README.vi.md'),
    path.join(DOC_DIR, 'df-702-ux-scenarios.vi.md'),
  ];

  for (const file of filesToScan) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    assert.doesNotMatch(text, /url\(\s*["']?https?:/i, `${rel} must not reference external url()`);
    assert.doesNotMatch(text, /\/Users\//, `${rel} must not leak local macOS paths`);
    assert.doesNotMatch(text, /\/home\/[a-z0-9_-]+\//i, `${rel} must not leak local Linux paths`);
  }

  for (const jsFile of ['data.js', 'app.js']) {
    const src = fs.readFileSync(path.join(PROTO_DIR, jsFile), 'utf8');
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${jsFile} must not call fetch()`);
    assert.doesNotMatch(src, /\bXMLHttpRequest\b/, `${jsFile} must not use XMLHttpRequest`);
    assert.doesNotMatch(src, /\bWebSocket\b/, `${jsFile} must not use WebSocket`);
    assert.doesNotMatch(src, /\bEventSource\b/, `${jsFile} must not use EventSource`);
    assert.doesNotMatch(src, /\bsendBeacon\b/, `${jsFile} must not use sendBeacon`);
  }
});

test('scope lock: prototype excludes DF-705 AST clustering and repetitive-group outlier labels', () => {
  const { data, app } = loadPrototypeRuntime();
  const dataSrc = fs.readFileSync(path.join(PROTO_DIR, 'data.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  for (const text of [dataSrc, appSrc]) {
    assert.doesNotMatch(text, /Outlier in repetitive group/i);
    assert.doesNotMatch(text, /repetitive-adapters/i);
    assert.doesNotMatch(text, /ngoại lệ nhóm lặp/i);
  }
  const html = app.renderApp(app.createInitialState(), data);
  assert.doesNotMatch(html, /Outlier in repetitive group/i);
  assert.doesNotMatch(html, /cluster/i);
});

test('i18n parity: every tr.* reference exists in both en and vi locales', () => {
  const { data } = loadPrototypeRuntime();
  const appSrc = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  const refs = [...appSrc.matchAll(/\btr\.([a-zA-Z0-9_]+)(?:\.([a-zA-Z0-9_]+))?/g)];
  for (const lang of ['en', 'vi']) {
    const tr = data.i18n[lang];
    for (const m of refs) {
      assert.ok(m[1] in tr, `Missing i18n key ${lang}.${m[1]}`);
      if (m[2]) {
        assert.ok(typeof tr[m[1]] === 'object' && m[2] in tr[m[1]], `Missing i18n key ${lang}.${m[1]}.${m[2]}`);
      }
    }
  }
});

test('default locale is EN and switching EN <-> VI keeps identical deterministic ordering across all scenarios and tabs', () => {
  const { data, app } = loadPrototypeRuntime();
  const init = app.createInitialState();
  assert.equal(init.lang, 'en');

  const sumTabs = ['behavior', 'flows', 'questions'];
  const riskTabs = ['priority', 'blockers', 'risks', 'missing', 'remaining', 'all'];

  for (const scenarioId of data.scenarioOrder) {
    const enState = app.reduce(init, { type: 'SET_SCENARIO', value: scenarioId }, data);
    const viState = app.reduce(enState, { type: 'SET_LANG', value: 'vi' }, data);
    const enSum = app.computeSummary(enState, data);
    const viSum = app.computeSummary(viState, data);
    const enOv = app.computeOverview(enState, data);
    const viOv = app.computeOverview(viState, data);

    for (const tab of sumTabs) {
      assert.deepEqual(
        app.getVisibleSummaryItems(viSum, tab, true).map((x) => x.id),
        app.getVisibleSummaryItems(enSum, tab, true).map((x) => x.id),
        `Summary order diverged between EN/VI for ${scenarioId}/${tab}`,
      );
    }
    for (const tab of riskTabs) {
      assert.deepEqual(
        app.getVisibleRiskItems(viOv, tab).map((x) => x.id),
        app.getVisibleRiskItems(enOv, tab).map((x) => x.id),
        `Risk overview order diverged between EN/VI for ${scenarioId}/${tab}`,
      );
    }
  }
});

test('State 1 (main-large-blocker): DOM order, all 3 summary groups populated, pinned blocker bar, DF-701 preserved, 1-click code jump, Esc restore', () => {
  const { data, app } = loadPrototypeRuntime();
  let state = app.createInitialState();
  const sum = app.computeSummary(state, data);
  const ov = app.computeOverview(state, data);

  assert.equal(sum.behaviors.length, 4);
  assert.equal(sum.flows.length, 3);
  assert.equal(sum.questions.length, 3);
  assert.equal(sum.counts.conflicts, 1);
  assert.equal(app.getVisibleSummaryItems(sum, 'behavior', false).length, 2);
  assert.equal(ov.totalBlockers, 7);
  assert.equal(ov.overflowBlockersCount, 2);
  assert.equal(ov.approveLocked, true);

  const html = app.renderApp(state, data);
  const idxVerdict = html.indexOf('id="verdict"');
  const idxBsum = html.indexOf('id="business-summary"');
  const idxRo = html.indexOf('id="risk-overview"');
  assert.ok(idxVerdict > 0 && idxVerdict < idxBsum && idxBsum < idxRo, 'DOM order must be #verdict -> #business-summary -> #risk-overview');
  assert.match(html, /id="bsum-blocker-bar"/);
  assert.match(html, /View top blocker/);
  assert.match(html, /Jump to blockers \(7\)/);
  assert.match(html, /\+2 more blockers outside Top 5/);
  assert.match(html, /Show all blockers \(7\)/);
  assert.match(html, /id="approve-btn"[^>]*disabled/);

  // 1-click expand summary group
  state = app.reduce(state, { type: 'TOGGLE_SUM_EXPAND' }, data);
  assert.equal(app.getVisibleSummaryItems(sum, 'behavior', state.sumExpanded).length, 4);

  // 1-click jump to code highlights .code-line.cited; Esc restores exact tab & expansion
  state = app.reduce(state, { type: 'OPEN_CODE', itemId: 'blk-01-ci-unit', source: 'blocker-bar', scrollY: 180 }, data);
  const htmlCode = app.renderApp(state, data);
  assert.match(htmlCode, /id="code-inspector"/);
  assert.match(htmlCode, /code-line cited line/);
  state = app.reduce(state, { type: 'CLOSE_CODE' }, data);
  assert.equal(state.activeCodeRef, null);
  assert.equal(state.sumTab, 'behavior');
  assert.equal(state.sumExpanded, true);
  assert.equal(state.returnAnchor.scrollY, 180);
});

test('Review Point 1 (missing-ci-green-no-before): green HEAD CI job never promotes unmeasured Before side or overall item to evidenced', () => {
  const { data, app } = loadPrototypeRuntime();
  const state = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'missing-ci-green-no-before' }, data);
  const sum = app.computeSummary(state, data);
  const item = sum.behaviors.find((x) => x.id === 'ci-nb-01');
  assert.ok(item);
  assert.equal(item.statedReq.epistemic, 'stated_req');
  assert.equal(item.before.epistemic, 'missing_data', 'CI green on HEAD must NOT prove Before behavior');
  assert.equal(item.after.epistemic, 'evidenced', 'HEAD direct measurement proves After side');
  assert.notEqual(item.epistemic, 'evidenced', 'Overall item must NOT be promoted when Before lacks proof');
  assert.equal(item.epistemic, 'missing_data');

  const html = app.renderApp(state, data);
  assert.match(html, /● \[STATED REQ\]/);
  assert.match(html, /▲ \[MISSING DATA\]/);
  assert.match(html, /■ \[EVIDENCED CHANGE\]/);
  assert.match(html, /confirms job status only/);
});

test('State 2 (missing-conflict-incomplete & missing-zero-signals-not-safe): 4 epistemic labels, conflict, cappedRefs, NOT verified safe', () => {
  const { data, app } = loadPrototypeRuntime();
  const s2a = app.applyQueryParams(app.createInitialState(), '?scenario=missing-conflict-incomplete&lang=en&sumTab=questions', data);
  const html2a = app.renderApp(s2a, data);
  assert.match(html2a, /cappedRefs/);
  assert.match(html2a, /Issue #410/);
  assert.match(html2a, /src\/tax\.ts:18/);

  const s2b = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'missing-zero-signals-not-safe' }, data);
  const sum2b = app.computeSummary(s2b, data);
  const ov2b = app.computeOverview(s2b, data);
  assert.equal(sum2b.zeroSignalsButIncomplete, true);
  assert.equal(ov2b.zeroRisksButIncomplete, true);
  assert.equal(ov2b.approveLocked, true);
  const html2b = app.renderApp(s2b, data);
  assert.match(html2b, /PR is NOT verified safe/);
  assert.doesNotMatch(html2b, /All clear|Safe to merge|Ready to approve/i);
  assert.match(html2b, /id="approve-btn"[^>]*disabled/);
});

test('State 3a (edge-head-changed): stale badges, separate Stale: N, View old snapshot, permission filter on old snapshot path', () => {
  const { data, app } = loadPrototypeRuntime();
  const sUnrev = app.applyQueryParams(app.createInitialState(), '?scenario=edge-head-changed&lang=en&revokeOldPath=0', data);
  const sumUnrev = app.computeSummary(sUnrev, data);
  const ovUnrev = app.computeOverview(sUnrev, data);
  assert.equal(sumUnrev.counts.evidenced, 0);
  assert.equal(sumUnrev.counts.stale, 2);
  assert.equal(ovUnrev.counts.stale, 2);
  const htmlUnrev = app.renderApp(sUnrev, data);
  assert.match(htmlUnrev, /\[STALE · OLD HEAD\]/);
  assert.match(htmlUnrev, /View old snapshot/);
  assert.match(htmlUnrev, /Reload latest/);

  const sRev = app.applyQueryParams(app.createInitialState(), '?scenario=edge-head-changed&lang=en&revokeOldPath=1', data);
  const sumRev = app.computeSummary(sRev, data);
  const ovRev = app.computeOverview(sRev, data);
  assert.equal(sumRev.counts.stale, 1);
  assert.equal(ovRev.counts.stale, 1);
  const combinedJson = JSON.stringify({ sumRev, ovRev });
  assert.ok(!combinedJson.includes('src/secret-billing.ts'));
  assert.ok(!combinedJson.includes('CANARY_OLD_SNAP_883'));
  const htmlRev = app.renderApp(sRev, data);
  const contentFromSummary = htmlRev.slice(htmlRev.indexOf('id="business-summary"'));
  assert.ok(!contentFromSummary.includes('src/secret-billing.ts'));
  assert.ok(!contentFromSummary.includes('CANARY_OLD_SNAP_883'));
});

test('State 3b (edge-partial-revoke): multi-source conflict downgrade, A->B->C losing B creates NO A->C edge, directEdgeAC control works, 0 canary', () => {
  const { data, app } = loadPrototypeRuntime();

  // Revoke Issue #410 and Node B (src/canary-vault.ts), NO permitted direct edge (A, C)
  const sRev = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&revokeIssue=1&revokeVault=1&directEdgeAC=0&sumTab=flows',
    data,
  );
  const sumRev = app.computeSummary(sRev, data);
  const ovRev = app.computeOverview(sRev, data);

  const flow = sumRev.flows.find((x) => x.id === 'prv-flow-abc');
  assert.ok(flow);
  assert.equal(flow.chainInterrupted, true, 'Missing intermediate node B must mark chain interrupted');
  assert.equal(flow.edgesOut.length, 0, 'Must NOT fabricate direct edge A -> C');
  assert.equal(flow.segments.length, 2);
  assert.equal(flow.target.path, 'src/checkout.ts');
  assert.equal(flow.epistemic, 'missing_data');

  const q = sumRev.questions.find((x) => x.id === 'prv-q-conflict');
  assert.ok(q);
  assert.equal(q.isConflict, false);
  assert.equal(q.epistemic, 'inference', '2-source conflict must downgrade when Issue #410 is revoked');
  assert.equal(q.target.path, 'src/pricing.ts');

  assert.equal(sumRev.neutralHiddenCount, 1);
  assert.equal(ovRev.neutralRevokedBlockers, 1);

  const combinedJson = JSON.stringify({ sumRev, ovRev });
  const htmlRev = app.renderApp(sRev, data);
  const contentFromSummary = htmlRev.slice(htmlRev.indexOf('id="business-summary"'));
  for (const canary of [
    'CANARY_ISSUE_SECRET_991',
    'CANARY_VAULT_TOKEN_772',
    'CANARY_FLOW_NODE_B_554',
    'CANARY_BEFORE_TITLE_611',
    'CANARY_BEFORE_BODY_612',
    'CANARY_AFTER_TITLE_613',
    'CANARY_AFTER_BODY_614',
    'src/canary-vault.ts',
    'vaultTaxAdapter',
    'calculateVaultFee',
    'Issue #410',
  ]) {
    assert.ok(!combinedJson.includes(canary), `Canary leaked in JSON: ${canary}`);
    assert.ok(!contentFromSummary.includes(canary), `Canary leaked in rendered summary/overview HTML: ${canary}`);
  }
  assert.ok(!contentFromSummary.includes('A→C'));
  assert.match(contentFromSummary, /\[interrupted · restricted scope\]/);

  // Control case: permitted direct edge (A, C) exists in model.edges -> A -> C retained, still 0 leak of B
  const sCtrl = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&revokeIssue=1&revokeVault=1&directEdgeAC=1&sumTab=flows',
    data,
  );
  const sumCtrl = app.computeSummary(sCtrl, data);
  const flowCtrl = sumCtrl.flows.find((x) => x.id === 'prv-flow-abc');
  assert.equal(flowCtrl.chainInterrupted, false);
  assert.deepEqual(
    Array.from(flowCtrl.edgesOut, (e) => `${e.from}->${e.to}`),
    ['A->C'],
  );
  assert.ok(!JSON.stringify(flowCtrl).includes('CANARY_FLOW_NODE_B_554'));
  assert.ok(!JSON.stringify(flowCtrl).includes('src/canary-vault.ts'));
});

test('AC6 one-sided behavior revocation (Before revoked / After kept & After revoked / Before kept): rebuilds title/body fail-closed, preserves surviving snapshot proof & target, 0 canary in EN and VI', () => {
  const { data, app } = loadPrototypeRuntime();
  const canaries = [
    'CANARY_BEFORE_TITLE_611',
    'CANARY_BEFORE_BODY_612',
    'CANARY_AFTER_TITLE_613',
    'CANARY_AFTER_BODY_614',
    'CANARY_VAULT_TOKEN_772',
    'CANARY_ISSUE_SECRET_991',
    'src/canary-vault.ts',
    'vaultTaxAdapter',
    'calculateVaultFee',
    'Issue #410',
  ];

  // Unrevoked baseline: both sides directly proven on matching snapshot -> overall 'evidenced'
  const sUnrev = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&revokeIssue=0&revokeVault=0&sumTab=behavior',
    data,
  );
  const sumUnrev = app.computeSummary(sUnrev, data);
  for (const id of ['prv-beh-revoke-before-keep-after', 'prv-beh-keep-before-revoke-after']) {
    const it = sumUnrev.behaviors.find((x) => x.id === id);
    assert.ok(it, `Missing unrevoked item ${id}`);
    assert.equal(it.before.epistemic, 'evidenced');
    assert.equal(it.after.epistemic, 'evidenced');
    assert.equal(it.epistemic, 'evidenced');
    assert.equal(it.sourceWasFiltered, false);
  }

  // Revoked in BOTH EN and VI locales
  for (const lang of ['en', 'vi']) {
    const sRev = app.applyQueryParams(
      app.createInitialState(),
      `?scenario=edge-partial-revoke&lang=${lang}&revokeIssue=1&revokeVault=1&directEdgeAC=0&sumTab=behavior`,
      data,
    );
    const sumRev = app.computeSummary(sRev, data);
    const ovRev = app.computeOverview(sRev, data);
    const behBeforeRev = sumRev.behaviors.find((x) => x.id === 'prv-beh-revoke-before-keep-after');
    const behAfterRev = sumRev.behaviors.find((x) => x.id === 'prv-beh-keep-before-revoke-after');

    assert.ok(behBeforeRev && behAfterRev);

    // Before revoked, After kept
    assert.equal(behBeforeRev.sourceWasFiltered, true);
    assert.equal(behBeforeRev.sideRevoked.before, true);
    assert.equal(behBeforeRev.sideRevoked.after, false);
    assert.equal(behBeforeRev.before.epistemic, 'missing_data');
    assert.equal(behBeforeRev.before.sources.length, 0);
    assert.equal(behBeforeRev.after.epistemic, 'evidenced');
    assert.equal(behBeforeRev.epistemic, 'missing_data');
    assert.equal(behBeforeRev.target.path, 'src/pricing.ts');
    assert.equal(behBeforeRev.target.line, 18);

    // After revoked, Before kept
    assert.equal(behAfterRev.sourceWasFiltered, true);
    assert.equal(behAfterRev.sideRevoked.before, false);
    assert.equal(behAfterRev.sideRevoked.after, true);
    assert.equal(behAfterRev.before.epistemic, 'evidenced');
    assert.equal(behAfterRev.after.epistemic, 'missing_data');
    assert.equal(behAfterRev.after.sources.length, 0);
    assert.equal(behAfterRev.epistemic, 'missing_data');
    assert.equal(behAfterRev.target.path, 'src/pricing.ts');
    assert.equal(behAfterRev.target.line, 12);

    const fieldsToCheck = [
      behBeforeRev.title,
      behBeforeRev.before.text,
      behBeforeRev.after.text,
      behAfterRev.title,
      behAfterRev.before.text,
      behAfterRev.after.text,
    ].join('\n');
    const jsonBlob = JSON.stringify({ sumRev, ovRev });
    const html = app.renderApp(sRev, data);
    const contentFromSummary = html.slice(html.indexOf('id="business-summary"'));

    for (const canary of canaries) {
      assert.ok(!fieldsToCheck.includes(canary), `[${lang}] Canary leaked in rebuilt item fields: ${canary}`);
      assert.ok(!jsonBlob.includes(canary), `[${lang}] Canary leaked in JSON: ${canary}`);
      assert.ok(!contentFromSummary.includes(canary), `[${lang}] Canary leaked in HTML: ${canary}`);
    }

    // Surviving code targets open .code-line.cited for exact permitted line
    const sOpenAfter = app.reduce(sRev, { type: 'OPEN_CODE', itemId: 'prv-beh-revoke-before-keep-after' }, data);
    const htmlOpenAfter = app.renderApp(sOpenAfter, data);
    assert.match(htmlOpenAfter, /src\/pricing\.ts:18/);
    assert.match(htmlOpenAfter, /code-line cited line/);

    const sOpenBefore = app.reduce(sRev, { type: 'OPEN_CODE', itemId: 'prv-beh-keep-before-revoke-after' }, data);
    const htmlOpenBefore = app.renderApp(sOpenBefore, data);
    assert.match(htmlOpenBefore, /src\/pricing\.ts:12/);
    assert.match(htmlOpenBefore, /code-line cited line/);
  }
});

test('State 3c (edge-full-revoke): single neutral card, 0 items/flows/questions/links, 0 canary anywhere', () => {
  const { data, app } = loadPrototypeRuntime();
  const sFull = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'edge-full-revoke' }, data);
  const sumFull = app.computeSummary(sFull, data);
  const ovFull = app.computeOverview(sFull, data);

  assert.equal(sumFull.fullRevoked, true);
  assert.equal(sumFull.behaviors.length, 0);
  assert.equal(sumFull.flows.length, 0);
  assert.equal(sumFull.questions.length, 0);
  assert.ok(sumFull.neutralCard);
  assert.equal(sumFull.neutralCard.target, null);
  assert.equal(ovFull.items.length, 1);
  assert.equal(ovFull.approveLocked, true);

  const combinedJson = JSON.stringify({ sumFull, ovFull });
  const html = app.renderApp(sFull, data);
  for (const canary of data.canaries) {
    assert.ok(!combinedJson.includes(canary), `Canary leaked in full-revoke JSON: ${canary}`);
    assert.ok(!html.includes(canary), `Canary leaked in full-revoke HTML: ${canary}`);
  }
});
