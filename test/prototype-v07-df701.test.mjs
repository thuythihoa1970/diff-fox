import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const PROTO_DIR = path.join(ROOT, 'prototype', 'v0.7');
const DOC_DIR = path.join(ROOT, 'docs', 'v0.7');
const SHOT_DIR = path.join(DOC_DIR, 'screenshots');

const EXPECTED_SHOTS = [
  '01-main-en-overflow-top5.png',
  '02-main-en-all-blockers-expanded.png',
  '03-main-en-jump-to-code.png',
  '04-main-vi-locale-stable.png',
  '05-missing-data-and-conflict.png',
  '06-missing-zero-risks-not-safe.png',
  '07-edge-head-changed-stale.png',
  '08-edge-partial-revoke-multisource.png',
  '09-edge-full-revoke-neutral.png',
  '10-grayscale-en.png',
  '11-mobile-375x812.png',
];

function loadPrototypeRuntime() {
  const dataCode = fs.readFileSync(path.join(PROTO_DIR, 'data.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  const sandbox = { console, URL, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(dataCode, sandbox, { filename: 'prototype/v0.7/data.js' });
  vm.runInContext(appCode, sandbox, { filename: 'prototype/v0.7/app.js' });
  return { data: sandbox.DIFFFOX_V07_DATA, app: sandbox.DIFFFOX_V07_APP };
}

test('deliverables exist: prototype, UX scenarios doc, README, and all 11 screenshots', () => {
  for (const rel of [
    path.join(PROTO_DIR, 'index.html'),
    path.join(PROTO_DIR, 'styles.css'),
    path.join(PROTO_DIR, 'data.js'),
    path.join(PROTO_DIR, 'app.js'),
    path.join(PROTO_DIR, 'README.vi.md'),
    path.join(DOC_DIR, 'df-701-ux-scenarios.vi.md'),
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
    path.join(DOC_DIR, 'df-701-ux-scenarios.vi.md'),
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

test('default locale is EN and switching EN <-> VI keeps identical deterministic item ordering', () => {
  const { data, app } = loadPrototypeRuntime();
  const init = app.createInitialState();
  assert.equal(init.lang, 'en');

  const tabs = ['priority', 'blockers', 'risks', 'missing', 'remaining', 'all'];
  for (const scenarioId of data.scenarioOrder) {
    const enState = app.reduce(init, { type: 'SET_SCENARIO', value: scenarioId }, data);
    const viState = app.reduce(enState, { type: 'SET_LANG', value: 'vi' }, data);
    const enOv = app.computeOverview(enState, data);
    const viOv = app.computeOverview(viState, data);
    for (const tab of tabs) {
      const enIds = app.getVisibleItems(enOv, tab).map((x) => x.id);
      const viIds = app.getVisibleItems(viOv, tab).map((x) => x.id);
      assert.deepEqual(viIds, enIds, `Ordering diverged between EN and VI for ${scenarioId}/${tab}`);
    }
  }
});

test('State 1 (main-large-overflow): >5 blockers overflow banner, 1-click expand, remaining 22, 1-click code jump, Esc restore, approve locked', () => {
  const { data, app } = loadPrototypeRuntime();
  let state = app.createInitialState();
  const ov = app.computeOverview(state, data);

  assert.equal(ov.top5.length, 5);
  assert.equal(ov.totalBlockers, 7);
  assert.equal(ov.shownBlockersInTop5, 5);
  assert.equal(ov.overflowBlockersCount, 2);
  assert.equal(ov.counts.remaining, 22);
  assert.equal(ov.approveLocked, true);

  const htmlTop5 = app.renderApp(state, data);
  assert.match(htmlTop5, /\+2 more blockers outside Top 5/);
  assert.match(htmlTop5, /Show all blockers \(7\)/);
  assert.match(htmlTop5, /id="approve-btn"[^>]*disabled/);

  // 1-click expand to all 7 blockers
  state = app.reduce(state, { type: 'SHOW_ALL_BLOCKERS' }, data);
  assert.equal(state.tab, 'blockers');
  const htmlBlockers = app.renderApp(state, data);
  assert.equal((htmlBlockers.match(/data-item-id=/g) || []).length, 7);

  // Remaining tab exposes all 22 low-risk items
  const remState = app.reduce(state, { type: 'SET_TAB', value: 'remaining' }, data);
  assert.equal(app.getVisibleItems(ov, remState.tab).length, 22);

  // 1-click open code highlights .code-line.cited and Esc restores exact tab + scrollY
  state = app.reduce(state, { type: 'OPEN_CODE', itemId: 'blk-01-ci-unit', scrollY: 420 }, data);
  const htmlCode = app.renderApp(state, data);
  assert.match(htmlCode, /id="code-inspector"/);
  assert.match(htmlCode, /code-line cited line/);

  state = app.reduce(state, { type: 'CLOSE_CODE' }, data);
  assert.equal(state.activeCodeItemId, null);
  assert.equal(state.tab, 'blockers');
  assert.equal(state.lastScrollY, 420);
});

test('State 2 (missing-incomplete & missing-zero-risks): 3 epistemic labels and NOT verified safe banner when 0 risks + missing data', () => {
  const { data, app } = loadPrototypeRuntime();
  const s2a = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'missing-incomplete' }, data);
  const html2a = app.renderApp(s2a, data);
  assert.match(html2a, /■ \[EVIDENCE\]/);
  assert.match(html2a, /▲ \[MISSING DATA\]/);
  assert.match(html2a, /◆ \[INFERENCE\]/);

  const s2b = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'missing-zero-risks' }, data);
  const ov2b = app.computeOverview(s2b, data);
  const html2b = app.renderApp(s2b, data);
  assert.equal(ov2b.totalBlockers, 0);
  assert.equal(ov2b.risks.length, 0);
  assert.ok(ov2b.counts.missingData > 0);
  assert.equal(ov2b.zeroRisksButIncomplete, true);
  assert.equal(ov2b.approveLocked, true);
  assert.match(html2b, /PR is NOT verified safe/);
  assert.doesNotMatch(html2b, /All clear|Safe to merge|Ready to approve/i);
  assert.match(html2b, /id="approve-btn"[^>]*disabled/);
});

test('State 3a (edge-head-changed): stale badges, separate stale count, View old snapshot, and permission filter on old snapshot path', () => {
  const { data, app } = loadPrototypeRuntime();
  const sUnrevoked = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-head-changed&lang=en&tab=all&revokeOldPath=0',
    data,
  );
  const ovUnrevoked = app.computeOverview(sUnrevoked, data);
  assert.equal(ovUnrevoked.counts.evidence, 0);
  assert.equal(ovUnrevoked.counts.inference, 0);
  assert.equal(ovUnrevoked.counts.stale, 2);
  assert.equal(ovUnrevoked.zeroRisksButIncomplete, false);
  const htmlUnrevoked = app.renderApp(sUnrevoked, data);
  assert.match(htmlUnrevoked, /\[STALE · OLD HEAD\]/);
  assert.match(htmlUnrevoked, /View old snapshot/);
  assert.match(htmlUnrevoked, /Reload latest/);

  // Revoke old snapshot path -> same filter scrubs path and canary from overview data & overview markup
  const sRevoked = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-head-changed&lang=en&tab=all&revokeOldPath=1',
    data,
  );
  const ovRevoked = app.computeOverview(sRevoked, data);
  assert.equal(ovRevoked.counts.stale, 1);
  const ovJson = JSON.stringify(ovRevoked);
  assert.ok(!ovJson.includes('src/secret-billing.ts'));
  assert.ok(!ovJson.includes('CANARY_OLD_SNAP_883'));
  const htmlRevoked = app.renderApp(sRevoked, data);
  const overviewSection = htmlRevoked.slice(htmlRevoked.indexOf('id="risk-overview"'));
  assert.ok(!overviewSection.includes('src/secret-billing.ts'));
  assert.ok(!overviewSection.includes('CANARY_OLD_SNAP_883'));
});

test('State 3b (edge-partial-revoke): multi-source rebuild, 2-source conflict downgrade, target rebind, neutral blocker count, and 0 canary', () => {
  const { data, app } = loadPrototypeRuntime();

  // Before revoke: both sources visible
  const sBefore = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&tab=all&revokeIssue=0&revokeVault=0',
    data,
  );
  const ovBefore = app.computeOverview(sBefore, data);
  const conflictBefore = ovBefore.items.find((x) => x.id === 'prv-multi-conflict');
  assert.equal(conflictBefore.epistemic, 'evidence');
  assert.match(conflictBefore.title, /Issue #410/);
  const ciBefore = ovBefore.items.find((x) => x.id === 'prv-multi-ci-code');
  assert.equal(ciBefore.target.path, 'src/canary-vault.ts');

  // After partial revoke: Issue #410 and src/canary-vault.ts revoked
  const sAfter = app.applyQueryParams(
    app.createInitialState(),
    '?scenario=edge-partial-revoke&lang=en&tab=all&revokeIssue=1&revokeVault=1',
    data,
  );
  const ovAfter = app.computeOverview(sAfter, data);
  const conflictAfter = ovAfter.items.find((x) => x.id === 'prv-multi-conflict');
  assert.equal(conflictAfter.epistemic, 'inference', '2-source conflict must downgrade when one source is revoked');
  assert.equal(conflictAfter.priorityRank, 2);
  assert.equal(conflictAfter.target.path, 'src/pricing.ts');
  assert.equal(conflictAfter.target.line, 18);

  const ciAfter = ovAfter.items.find((x) => x.id === 'prv-multi-ci-code');
  assert.equal(ciAfter.epistemic, 'evidence');
  assert.equal(ciAfter.target.path, 'src/pricing.ts', 'Target must rebind to remaining permitted source');
  assert.equal(ciAfter.target.line, 12);

  assert.ok(!ovAfter.items.some((x) => x.id === 'prv-vault-only-blocker'));
  assert.equal(ovAfter.neutralRevokedBlockers, 1);

  // Zero canary leakage in computed overview JSON and rendered #risk-overview HTML
  const ovJson = JSON.stringify(ovAfter);
  const htmlAfter = app.renderApp(sAfter, data);
  const overviewSection = htmlAfter.slice(htmlAfter.indexOf('id="risk-overview"'));
  for (const canary of [
    'CANARY_ISSUE_SECRET_991',
    'CANARY_VAULT_TOKEN_772',
    'src/canary-vault.ts',
    'calculateVaultFee',
    'Issue #410',
  ]) {
    assert.ok(!ovJson.includes(canary), `Canary leaked in computed overview JSON: ${canary}`);
    assert.ok(!overviewSection.includes(canary), `Canary leaked in #risk-overview HTML: ${canary}`);
  }
});

test('State 3c (edge-full-revoke): single neutral card, neutral hidden blocker count, and 0 canary anywhere', () => {
  const { data, app } = loadPrototypeRuntime();
  const sFull = app.reduce(app.createInitialState(), { type: 'SET_SCENARIO', value: 'edge-full-revoke' }, data);
  const ovFull = app.computeOverview(sFull, data);
  assert.equal(ovFull.fullRevoked, true);
  assert.equal(ovFull.items.length, 1);
  assert.equal(ovFull.items[0].epistemic, 'missing_data');
  assert.equal(ovFull.neutralRevokedBlockers, 2);
  assert.equal(ovFull.approveLocked, true);

  const ovJson = JSON.stringify(ovFull);
  const html = app.renderApp(sFull, data);
  for (const canary of data.canaries) {
    assert.ok(!ovJson.includes(canary), `Canary leaked in full-revoke JSON: ${canary}`);
    assert.ok(!html.includes(canary), `Canary leaked in full-revoke HTML: ${canary}`);
  }
});
