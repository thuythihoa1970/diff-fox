import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const PROTO_DIR = path.join(ROOT, 'prototype', 'v0.7-df703');
const DOC_DIR = path.join(ROOT, 'docs', 'v0.7');
const SHOT_DIR = path.join(DOC_DIR, 'screenshots-df703');

const EXPECTED_SHOTS = [
  '01-main-large-en-desktop.png',
  '02-main-large-flow-groups-priority.png',
  '03-main-large-shared-tab.png',
  '04-main-large-unassigned-mixed-and-binary.png',
  '05-main-large-jump-hunk-diff.png',
  '06-main-large-vi-locale-stable.png',
  '07-review-mixed-and-shared-proof.png',
  '08-review-mixed-unassigned-hunk-and-binary.png',
  '09-missing-unassigned-not-safe.png',
  '10-edge-head-changed-stale.png',
  '11-edge-partial-revoke-chain-and-shared.png',
  '12-edge-partial-revoke-unassigned-hunk-and-binary.png',
  '13-edge-full-revoke-neutral.png',
  '14-grayscale-en.png',
  '15-mobile-375x812-blocker-above-fold.png',
  '16-mobile-375x812-flow-groups.png',
];

function loadPrototypeRuntime() {
  const dataCode = fs.readFileSync(path.join(PROTO_DIR, 'data.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  const sandbox = { console, URL, URLSearchParams, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(dataCode, sandbox, { filename: 'prototype/v0.7-df703/data.js' });
  vm.runInContext(appCode, sandbox, { filename: 'prototype/v0.7-df703/app.js' });
  return { data: sandbox.DIFFFOX_V07_DF703_DATA, app: sandbox.DIFFFOX_V07_DF703_APP };
}

test('deliverables exist: prototype, UX scenarios doc, README, and all 16 screenshots', () => {
  for (const rel of [
    path.join(PROTO_DIR, 'index.html'),
    path.join(PROTO_DIR, 'styles.css'),
    path.join(PROTO_DIR, 'data.js'),
    path.join(PROTO_DIR, 'app.js'),
    path.join(PROTO_DIR, 'README.vi.md'),
    path.join(DOC_DIR, 'df-703-ux-scenarios.vi.md'),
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
    path.join(DOC_DIR, 'df-703-ux-scenarios.vi.md'),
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
    assert.doesNotMatch(text, /cluster/i);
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

test('default locale is EN and EN <-> VI switching keeps identical deterministic order across all scenarios and tabs', () => {
  const { data, app } = loadPrototypeRuntime();
  const init = app.createInitialState();
  assert.equal(init.lang, 'en');

  for (const scenarioId of data.scenarioOrder) {
    const enState = app.reduce(init, { type: 'SET_SCENARIO', value: scenarioId }, data);
    const viState = app.reduce(enState, { type: 'SET_LANG', value: 'vi' }, data);
    const enFg = app.computeFlowGroups(enState, data);
    const viFg = app.computeFlowGroups(viState, data);

    assert.deepEqual(
      viFg.flows.map((x) => x.id),
      enFg.flows.map((x) => x.id),
      `Flow order diverged EN/VI in ${scenarioId}`,
    );
    assert.deepEqual(
      viFg.riskFlows.map((x) => x.id),
      enFg.riskFlows.map((x) => x.id),
      `Risk flow order diverged EN/VI in ${scenarioId}`,
    );
    assert.deepEqual(
      viFg.sharedChanges.map((x) => x.id),
      enFg.sharedChanges.map((x) => x.id),
      `Shared changes order diverged EN/VI in ${scenarioId}`,
    );
    assert.deepEqual(
      viFg.unassigned.map((x) => x.id),
      enFg.unassigned.map((x) => x.id),
      `Unassigned order diverged EN/VI in ${scenarioId}`,
    );
    for (let i = 0; i < enFg.flows.length; i++) {
      assert.deepEqual(
        viFg.flows[i].members.map((m) => m.id),
        enFg.flows[i].members.map((m) => m.id),
        `Member order diverged EN/VI in ${scenarioId}/${enFg.flows[i].id}`,
      );
    }
  }
});

test('subtractCoveredSpans, mixed AST + non-AST hunk coverage, binary/truncated file units, and counting invariants across all scenarios/toggles', () => {
  const { data, app } = loadPrototypeRuntime();

  assert.deepEqual(Array.from(app.subtractCoveredSpans([28, 31], [[24, 39]])), []);
  assert.deepEqual(Array.from(app.subtractCoveredSpans([1, 4], [[24, 39]]), (x) => Array.from(x)), [[1, 4]]);
  assert.deepEqual(Array.from(app.subtractCoveredSpans([1, 10], [[3, 5], [8, 9]]), (x) => Array.from(x)), [[1, 2], [6, 7], [10, 10]]);

  // Verify exact counts on mixed-and-shared-proof (PR #818)
  const sMix = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'mixed-and-shared-proof' }, data);
  const fgMix = app.computeFlowGroups(sMix, data);
  assert.equal(fgMix.counts.astUnits, 3);
  assert.equal(fgMix.counts.uncoveredHunks, 1, 'Covered hunk L28-L31 must be subtracted; only L1-L4 remains');
  assert.equal(fgMix.counts.fileLevelUnits, 1, 'Binary file must count as 1 file-level unit');
  assert.equal(fgMix.counts.unique, 5);
  assert.equal(fgMix.counts.assignedUnique, 3);
  assert.equal(fgMix.counts.unassigned, 2);
  assert.equal(fgMix.counts.shared, 1);

  const hunkItem = fgMix.unassigned.find((x) => x.kind === 'hunk');
  assert.ok(hunkItem);
  assert.equal(hunkItem.path, 'src/pricing/discount.ts');
  assert.equal(hunkItem.line, 1);
  assert.equal(hunkItem.endLine, 4);
  assert.equal(hunkItem.target.snippetKey, 'src/pricing/discount.ts:1-4');

  const binItem = fgMix.unassigned.find((x) => x.isBinaryOrTruncated);
  assert.ok(binItem);
  assert.equal(binItem.path, 'assets/receipt-logo.bin');
  assert.match(binItem.reason, /1 file-level unit/);

  // Verify counting invariant on EVERY scenario and key toggle permutations
  const combos = [
    '?scenario=main-large-flows',
    '?scenario=mixed-and-shared-proof',
    '?scenario=missing-unassigned-incomplete',
    '?scenario=edge-head-changed&revokeOldPath=0',
    '?scenario=edge-head-changed&revokeOldPath=1',
    '?scenario=edge-partial-revoke&revokeVault=1&revokeFlowA=1&directEdgeAC=0',
    '?scenario=edge-partial-revoke&revokeVault=1&revokeFlowA=0&directEdgeAC=0',
    '?scenario=edge-partial-revoke&revokeVault=1&revokeFlowA=1&directEdgeAC=1',
    '?scenario=edge-partial-revoke&revokeVault=0&revokeFlowA=0&directEdgeAC=0',
    '?scenario=edge-full-revoke',
  ];

  for (const q of combos) {
    const st = app.applyQueryParams(app.createInitialState(), q, data);
    const fg = app.computeFlowGroups(st, data);
    const c = fg.counts;
    assert.equal(c.unique, c.astUnits + c.uncoveredHunks + c.fileLevelUnits, `Unique breakdown mismatch for ${q}`);
    assert.equal(c.unique, c.assignedUnique + c.unassigned, `Assigned+Unassigned mismatch for ${q}`);
    assert.ok(c.shared <= c.assignedUnique, `Shared > AssignedUnique for ${q}`);
  }
});

test('two epistemic axes & 3 signal scopes: Flow A test fail does NOT promote static membership or spill into Flow B; PR-level CI stays separate', () => {
  const { data, app } = loadPrototypeRuntime();
  for (const sc of ['main-large-flows', 'mixed-and-shared-proof']) {
    const st = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: sc }, data);
    const fg = app.computeFlowGroups(st, data);

    const flowA = fg.flows.find((x) => x.id === 'flow-a');
    const flowB = fg.flows.find((x) => x.id === 'flow-b');
    assert.ok(flowA && flowB);

    assert.equal(flowA.priorityRank, 0);
    assert.equal(flowA.blockerCount, 1);
    assert.equal(flowA.signalEpistemic, 'evidenced');
    const discInA = flowA.members.find((m) => m.symbol === 'applyDiscount');
    assert.ok(discInA);
    assert.equal(discInA.membershipEpistemic, 'inference', 'Static call graph membership must stay inference even when Flow A test fails');

    assert.equal(flowB.blockerCount, 0, 'Flow A test failure must NOT spill into Flow B blockerCount');
    assert.notEqual(flowB.signalEpistemic, 'evidenced', 'Flow B must NOT gain evidenced signal from Flow A test failure');
    const discInB = flowB.members.find((m) => m.symbol === 'applyDiscount');
    assert.ok(discInB);
    assert.equal(discInB.membershipEpistemic, 'inference');

    assert.equal(fg.prLevelSignals.length, 1);
    assert.equal(fg.prLevelSignals[0].signalScope, 'pr_level');

    const html = app.renderApp(st, data);
    assert.match(html, /id="fg-pr-level-strip"/);
    assert.match(html, /0 added to flow blocker counts/);
  }
});

test('DOM order, pinned blocker bar, Top 3 + Show all, 1-click code jump (AST & hunk), Esc restore', () => {
  const { data, app } = loadPrototypeRuntime();
  let state = app.createInitialState();
  const fg = app.computeFlowGroups(state, data);
  assert.equal(fg.flows.length, 4);
  assert.equal(app.getVisibleFlows(fg, 'priority', false).length, 3);

  const html = app.renderApp(state, data);
  const idxV = html.indexOf('id="verdict"');
  const idxBsum = html.indexOf('id="business-summary"');
  const idxRo = html.indexOf('id="risk-overview"');
  const idxFg = html.indexOf('id="flow-groups"');
  assert.ok(idxV > 0 && idxV < idxBsum && idxBsum < idxRo && idxRo < idxFg, 'DOM order must be #verdict -> #business-summary -> #risk-overview -> #flow-groups');
  assert.match(html, /id="bsum-blocker-bar"/);
  assert.match(html, /Show all \(4\)/);
  assert.match(html, /id="approve-btn"[^>]*disabled/);

  // Expand to show all 4 flows
  state = app.reduce(state, { type: 'TOGGLE_FLOW_EXPAND' }, data);
  assert.equal(app.getVisibleFlows(fg, 'priority', state.flowExpanded).length, 4);

  // Open hunk from Unassigned tab and verify multi-line highlight L1..L4; Esc restores tab
  state = app.reduce(state, { type: 'SET_FLOW_TAB', value: 'unassigned' }, data);
  const hunk = fg.unassigned.find((x) => x.kind === 'hunk' && x.path === 'src/pricing/discount.ts');
  assert.ok(hunk);
  state = app.reduce(state, { type: 'OPEN_CODE', itemId: hunk.id, source: 'unassigned', scrollY: 420 }, data);
  const htmlCode = app.renderApp(state, data);
  assert.match(htmlCode, /id="code-inspector"/);
  assert.match(htmlCode, /src\/pricing\/discount\.ts:L1–L4/);
  assert.equal((htmlCode.match(/code-line cited line/g) || []).length, 4);

  state = app.reduce(state, { type: 'CLOSE_CODE' }, data);
  assert.equal(state.activeCodeRef, null);
  assert.equal(state.flowTab, 'unassigned');
  assert.equal(state.returnAnchor.scrollY, 420);
});

test('missing-unassigned-incomplete: 0 mapped flows is NOT verified safe and keeps Approve locked', () => {
  const { data, app } = loadPrototypeRuntime();
  const st = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'missing-unassigned-incomplete' }, data);
  const fg = app.computeFlowGroups(st, data);
  const ov = app.computeOverview(st, data);
  assert.equal(fg.flows.length, 0);
  assert.equal(fg.zeroFlowsIncomplete, true);
  assert.equal(ov.approveLocked, true);
  const html = app.renderApp(st, data);
  assert.match(html, /PR is NOT verified safe/);
  assert.doesNotMatch(html, /All clear|Safe to merge|Ready to approve/i);
  assert.match(html, /id="approve-btn"[^>]*disabled/);
});

test('edge-head-changed: stale badges, separate Stale: N, View old snapshot, fail-closed old path revoke', () => {
  const { data, app } = loadPrototypeRuntime();
  const sUnrev = app.applyQueryParams(app.createInitialState(), '?scenario=edge-head-changed&lang=en&revokeOldPath=0', data);
  const fgUnrev = app.computeFlowGroups(sUnrev, data);
  assert.equal(fgUnrev.counts.flows, 0);
  assert.equal(fgUnrev.counts.stale, 2);
  const htmlUnrev = app.renderApp(sUnrev, data);
  assert.match(htmlUnrev, /\[STALE · OLD HEAD\]/);
  assert.match(htmlUnrev, /View old snapshot/);
  assert.match(htmlUnrev, /Stale: 2/);

  const sRev = app.applyQueryParams(app.createInitialState(), '?scenario=edge-head-changed&lang=en&revokeOldPath=1', data);
  const fgRev = app.computeFlowGroups(sRev, data);
  assert.equal(fgRev.counts.stale, 1);
  const json = JSON.stringify({ fgRev, ov: app.computeOverview(sRev, data) });
  const htmlRev = app.renderApp(sRev, data);
  const mainHtml = htmlRev.slice(htmlRev.indexOf('id="verdict"'));
  assert.ok(!json.includes('CANARY_OLD_SNAP_883'));
  assert.ok(!json.includes('src/secret-billing.ts'));
  assert.ok(!mainHtml.includes('CANARY_OLD_SNAP_883'));
  assert.ok(!mainHtml.includes('src/secret-billing.ts'));
});

test('edge-partial-revoke (EN & VI): A->B->C losing B has NO fake A->C edge, directEdgeAC control works, revoked hunk & binary & Flow A leak 0 canaries', () => {
  const { data, app } = loadPrototypeRuntime();
  const activeCanaries = [
    'CANARY_FLOW_NODE_B_554',
    'CANARY_FLOW_A_SECRET_442',
    'CANARY_REVOKED_HUNK_331',
    'CANARY_BINARY_FILE_779',
    'CANARY_VAULT_TOKEN_772',
    'src/canary-vault.ts',
    'vaultTaxAdapter',
    'assets/canary-secret.bin',
    'Vault settlement flow (CANARY_FLOW_A_SECRET_442)',
  ];

  for (const lang of ['en', 'vi']) {
    const sRev = app.applyQueryParams(
      app.createInitialState(),
      `?scenario=edge-partial-revoke&lang=${lang}&revokeVault=1&revokeFlowA=1&directEdgeAC=0`,
      data,
    );
    const fgRev = app.computeFlowGroups(sRev, data);
    const ovRev = app.computeOverview(sRev, data);

    const abc = fgRev.flows.find((x) => x.id === 'prv-flow-abc');
    assert.ok(abc);
    assert.equal(abc.chainInterrupted, true);
    assert.deepEqual(Array.from(abc.chain, (n) => n.id), ['A', 'C']);

    // Flow A revoked -> Flow B's applyDiscount is no longer shared
    const flowB = fgRev.flows.find((x) => x.id === 'prv-flow-b');
    assert.ok(flowB);
    assert.equal(fgRev.counts.shared, 0);
    const discB = flowB.members.find((m) => m.symbol === 'applyDiscount');
    assert.ok(discB);
    assert.equal(discB.sharedCount, 1);

    // Revoked hunk L45-L49 & canary binary excluded; surviving hunk L1-L4 & audit-seal.bin kept
    assert.ok(fgRev.unassigned.some((x) => x.kind === 'hunk' && x.path === 'src/pricing/discount.ts' && x.line === 1 && x.endLine === 4));
    assert.ok(fgRev.unassigned.some((x) => x.isBinaryOrTruncated && x.path === 'assets/audit-seal.bin'));
    assert.ok(!fgRev.unassigned.some((x) => x.path === 'assets/canary-secret.bin'));
    assert.ok(!fgRev.unassigned.some((x) => x.kind === 'hunk' && x.line === 45));

    const json = JSON.stringify({ fgRev, ovRev });
    const html = app.renderApp(sRev, data);
    const mainHtml = html.slice(html.indexOf('id="verdict"'));
    assert.ok(!mainHtml.includes('0 mapped flows'), `[${lang}] Must not show stale "0 mapped flows" message in partial revoke`);
    assert.ok(!mainHtml.includes('3 affected flows'), `[${lang}] Must not leak pre-revoke flow count "3 affected flows" in partial revoke`);
    for (const c of activeCanaries) {
      assert.ok(!json.includes(c), `[${lang}] Canary leaked in JSON: ${c}`);
      assert.ok(!mainHtml.includes(c), `[${lang}] Canary leaked in HTML: ${c}`);
    }
  }

  // Control: direct permitted edge (A -> C) clears chainInterrupted while still hiding B
  const sCtrl = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&revokeVault=1&revokeFlowA=1&directEdgeAC=1',
    data,
  );
  const fgCtrl = app.computeFlowGroups(sCtrl, data);
  const abcCtrl = fgCtrl.flows.find((x) => x.id === 'prv-flow-abc');
  assert.equal(abcCtrl.chainInterrupted, false);
  assert.equal(abcCtrl.directEdgeControl, true);
  assert.ok(!JSON.stringify(abcCtrl).includes('CANARY_FLOW_NODE_B_554'));
});

test('edge-full-revoke: single neutral card per block, 0 items/links/counts, 0 canary anywhere', () => {
  const { data, app } = loadPrototypeRuntime();
  const sFull = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'edge-full-revoke' }, data);
  const fg = app.computeFlowGroups(sFull, data);
  const ov = app.computeOverview(sFull, data);
  const sum = app.computeSummary(sFull, data);

  assert.equal(fg.fullRevoked, true);
  assert.equal(fg.flows.length, 0);
  assert.equal(fg.unassigned.length, 0);
  assert.equal(fg.counts.unique, 0);
  assert.equal(fg.neutralCard.target, null);
  assert.equal(ov.approveLocked, true);
  assert.equal(sum.fullRevoked, true);

  const json = JSON.stringify({ fg, ov, sum });
  const html = app.renderApp(sFull, data);
  for (const c of data.canaries) {
    assert.ok(!json.includes(c), `Canary leaked in full-revoke JSON: ${c}`);
    assert.ok(!html.includes(c), `Canary leaked in full-revoke HTML: ${c}`);
  }
});
