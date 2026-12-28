import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const PROTO_DIR = path.join(ROOT, 'prototype', 'v0.6');
const DOC_DIR = path.join(ROOT, 'docs', 'v0.6');
const SHOT_DIR = path.join(DOC_DIR, 'screenshots');

const EXPECTED_SHOTS = [
  '01-start-connect.png',
  '02-pr-queue.png',
  '03-pr-overview.png',
  '04-requirements-conflict.png',
  '05-diagram-evidence-inference.png',
  '06-code-3way-tradeoff.png',
  '07-trace-alert-to-line.png',
  '08-rereview-head-v2.png',
  '09-summary-no-auto-approve.png',
  '10-edge-cases-permission.png',
];

function loadPrototypeRuntime() {
  const dataCode = fs.readFileSync(path.join(PROTO_DIR, 'data.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(PROTO_DIR, 'app.js'), 'utf8');
  const sandbox = { console, URL, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(dataCode, sandbox, { filename: 'prototype/v0.6/data.js' });
  vm.runInContext(appCode, sandbox, { filename: 'prototype/v0.6/app.js' });
  return { data: sandbox.DIFFFOX_V06_DATA, app: sandbox.DIFFFOX_V06_APP };
}

test('deliverables exist: prototype, UX spec, README, and all 10 screenshots', () => {
  for (const rel of [
    path.join(PROTO_DIR, 'index.html'),
    path.join(PROTO_DIR, 'styles.css'),
    path.join(PROTO_DIR, 'data.js'),
    path.join(PROTO_DIR, 'app.js'),
    path.join(PROTO_DIR, 'README.vi.md'),
    path.join(DOC_DIR, 'ux-spec.vi.md'),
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
    path.join(DOC_DIR, 'ux-spec.vi.md'),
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

test('simulated dataset has >=100 files (108), 2 versions, repetitive group outlier, and coverage gaps', () => {
  const { data } = loadPrototypeRuntime();
  assert.equal(data.simulated, true);
  assert.equal(data.screens.length, 9);

  const pr482 = data.prs.find((p) => p.id === 'pr-482');
  assert.ok(pr482, 'PR #482 must exist');
  assert.ok(pr482.files.length >= 100, `Expected >= 100 files, got ${pr482.files.length}`);
  assert.equal(pr482.files.length, 108);
  assert.deepEqual(Object.keys(pr482.versions), ['v1', 'v2']);

  const repFiles = pr482.files.filter((f) => f.group === 'repetitive-adapters');
  assert.equal(repFiles.length, 92);
  const outliers = repFiles.filter((f) => f.isOutlier);
  assert.equal(outliers.length, 1);
  assert.equal(outliers[0].path, 'src/adapters/billing/adapter-47-enterprise.ts');

  const skipped = pr482.coverageGaps.filter((g) => g.kind === 'skipped_file');
  const dynamicCalls = pr482.coverageGaps.filter((g) => g.kind === 'dynamic_call');
  assert.equal(skipped.length, 4);
  assert.equal(dynamicCalls.length, 2);

  // Diagrams must distinguish evidence and inference explicitly.
  for (const kind of ['dataflow', 'sequence', 'lifecycle']) {
    const compareView = pr482.diagrams[kind].views.compare;
    assert.ok(compareView.nodes.some((n) => n.evidenceType === 'evidence'));
    assert.ok(compareView.nodes.some((n) => n.evidenceType === 'inference'));
    assert.ok(compareView.edges.some((e) => e.evidenceType === 'evidence'));
    assert.ok(compareView.edges.some((e) => e.evidenceType === 'inference'));
  }
});

test('9-screen workflow meets click budgets, outlier discovery, and back/scroll/filter restore', () => {
  const { data, app } = loadPrototypeRuntime();
  let s = app.createInitialState(data);
  assert.equal(s.screen, 'start');
  assert.equal(s.repExpanded, false);

  // Simulated connect -> queue -> overview (<= 3 steps after connect)
  s = app.reduceState(s, { type: 'CONNECT_SAMPLE' }, data);
  assert.equal(s.screen, 'queue');
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-482' }, data);
  assert.equal(s.screen, 'overview');
  const m1 = app.getActionMetrics(s);
  assert.ok(m1.connectToOverviewSteps <= 3, `Expected <= 3 steps to overview, got ${m1.connectToOverviewSteps}`);

  // Set filter and scrollY on overview, then jump directly to outlier alert trace (<= 2 steps)
  s = app.reduceState(s, { type: 'SET_OVERVIEW_FILTER', value: 'outlier' }, data);
  s = app.reduceState(
    s,
    { type: 'OPEN_ALERT_TRACE', alertId: 'ALERT-01', scrollY: 420, steps: 1 },
    data
  );
  assert.equal(s.screen, 'trace');
  assert.equal(s.activeAlertId, 'ALERT-01');
  const m2 = app.getActionMetrics(s);
  assert.ok(m2.alertToLineSteps <= 2, `Expected <= 2 steps alert->line, got ${m2.alertToLineSteps}`);

  // Change trace filter, then go back: must restore screen, scrollY, and overviewFilter
  s = app.reduceState(s, { type: 'SET_TRACE_FILTER', value: 'critical' }, data);
  s = app.reduceState(s, { type: 'GO_BACK' }, data);
  assert.equal(s.screen, 'overview');
  assert.equal(s.lastScrollY, 420);
  assert.equal(s.overviewFilter, 'outlier');
  assert.equal(s.repExpanded, false);

  // Check query param initialization helper is deterministic
  const qState = app.applyQueryParams(
    app.createInitialState(data),
    '?screen=diagram&diagram=sequence&diagramView=after&ver=v2',
    data
  );
  assert.equal(qState.screen, 'diagram');
  assert.equal(qState.diagramType, 'sequence');
  assert.equal(qState.diagramView, 'after');
  assert.equal(qState.version, 'v2');
});

test('all 4 edge cases, v1->v2 invalidation/preservation, 3-way decision, and no-auto-approve gate', () => {
  const { data, app } = loadPrototypeRuntime();
  let s = app.createInitialState(data);

  // Edge 1: missing permission
  s = app.reduceState(s, { type: 'TRIGGER_EDGE', edgeMode: 'missing_permission' }, data);
  assert.equal(s.edgeMode, 'missing_permission');
  assert.equal(s.connected, false);

  // Edge 2: load error + retry recovery
  s = app.reduceState(s, { type: 'TRIGGER_EDGE', edgeMode: 'load_error' }, data);
  assert.equal(s.edgeMode, 'load_error');
  s = app.reduceState(s, { type: 'RETRY_CONNECT' }, data);
  assert.equal(s.edgeMode, 'none');
  assert.equal(s.screen, 'queue');

  // Edge 3: missing Issue/CI (PR #489) locks readiness
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-489' }, data);
  const gate489 = app.computeSummaryGate(s, data);
  assert.equal(gate489.missingIssue, true);
  assert.equal(gate489.missingCi, true);
  assert.equal(gate489.canAutoApprove, false);
  assert.equal(gate489.canMarkReady, false);

  // Back to PR #482: save custom note on unchanged outlier ALERT-01 and record keep_current reason in screen 6
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-482' }, data);
  s = app.reduceState(
    s,
    { type: 'SAVE_ALERT_NOTE', alertId: 'ALERT-01', note: 'Ghi chú tùy chỉnh tại v1 — tệp #47 không đổi ở v2' },
    data
  );
  s = app.reduceState(
    s,
    {
      type: 'SET_CODE_DECISION',
      codeId: 'cmp-flags',
      choice: 'keep_current',
      reason: 'Chờ PM chốt cờ bật QA',
    },
    data
  );

  // Edge 4: HEAD changed (v1 -> v2)
  s = app.reduceState(s, { type: 'SWITCH_VERSION', version: 'v2' }, data);
  const pr482 = app.getActivePr(s, data);
  const byId = Object.fromEntries(pr482.alerts.map((a) => [a.id, a]));

  // Modified files in v2 must invalidate old conclusions
  assert.equal(app.getAlertStatusInVersion(s, byId['ALERT-02']).status, 'invalidated');
  assert.equal(app.getAlertStatusInVersion(s, byId['ALERT-04']).status, 'invalidated');

  // Unchanged files in v2 must preserve conclusions, custom notes, and viewed repetitive files
  const st01 = app.getAlertStatusInVersion(s, byId['ALERT-01']);
  assert.equal(st01.status, 'preserved');
  assert.equal(st01.note, 'Ghi chú tùy chỉnh tại v1 — tệp #47 không đổi ở v2');
  assert.equal(app.getAlertStatusInVersion(s, byId['ALERT-03']).status, 'preserved');

  const gateV2 = app.computeSummaryGate(s, data);
  assert.equal(gateV2.canAutoApprove, false);
  assert.equal(gateV2.canMarkReady, false);
  assert.equal(gateV2.invalidated.length, 2);
  assert.equal(gateV2.preserved.length, 2);

  // Summary Markdown reflects keep_current reason and SHA v2
  const md = app.generateSummaryMarkdown(s, data);
  assert.match(md, /e7b3f80/);
  assert.match(md, /Giữ nguyên hiện tại/);
  assert.match(md, /Chờ PM chốt cờ bật QA/);
  assert.match(md, /Không tự approve/);
});

test('saving a note on an invalidated v2 alert keeps invalidation across trace, rereview, and Markdown until explicitly reconfirmed', () => {
  const { data, app } = loadPrototypeRuntime();
  let s = app.createInitialState(data);
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-482' }, data);
  s = app.reduceState(s, { type: 'SWITCH_VERSION', version: 'v2' }, data);

  // Save new notes on both invalidated alerts without clicking reconfirm
  const note02 = 'Ghi chú mới ở v2 cho ALERT-02 — vẫn chưa kiểm chứng header cũ';
  const note04 = 'Ghi chú mới ở v2 cho ALERT-04 — chờ kết quả CI v2';
  s = app.reduceState(s, { type: 'SAVE_ALERT_NOTE', alertId: 'ALERT-02', note: note02 }, data);
  s = app.reduceState(s, { type: 'SAVE_ALERT_NOTE', alertId: 'ALERT-04', note: note04 }, data);

  const pr482 = app.getActivePr(s, data);
  const byId = Object.fromEntries(pr482.alerts.map((a) => [a.id, a]));
  const st02 = app.getAlertStatusInVersion(s, byId['ALERT-02'], data);
  const st04 = app.getAlertStatusInVersion(s, byId['ALERT-04'], data);

  assert.equal(st02.status, 'invalidated');
  assert.equal(st02.conclusionVersion, 'v1');
  assert.equal(st02.noteVersion, 'v2');
  assert.equal(st02.note, note02);

  assert.equal(st04.status, 'invalidated');
  assert.equal(st04.conclusionVersion, 'v1');
  assert.equal(st04.noteVersion, 'v2');
  assert.equal(st04.note, note04);

  // Screen 7 (trace) must keep invalid badge, reconfirm button, and new note
  s = app.reduceState(s, { type: 'OPEN_ALERT_TRACE', alertId: 'ALERT-02', scrollY: 0, steps: 1 }, data);
  const traceHtml = app.renderScreenHtml(s, data);
  assert.match(traceHtml, /MẤT HIỆU LỰC Ở v2/);
  assert.match(traceHtml, /Xác nhận đã kiểm tra lại trên v2/);
  assert.ok(traceHtml.includes(note02));

  // Screen 8 (rereview) must keep both ALERT-02 and ALERT-04 under invalidated section
  s = app.reduceState(s, { type: 'NAVIGATE', screen: 'rereview' }, data);
  const rereviewHtml = app.renderScreenHtml(s, data);
  assert.match(rereviewHtml, /ALERT-02[\s\S]*MẤT HIỆU LỰC DO HEAD ĐỔI/);
  assert.match(rereviewHtml, /ALERT-04[\s\S]*MẤT HIỆU LỰC DO HEAD ĐỔI/);
  assert.match(rereviewHtml, /Ghi chú mới ở v2 \(chưa xác nhận lại kết luận\)/);

  // Summary gate & Markdown must keep both invalidated
  const gateBefore = app.computeSummaryGate(s, data);
  assert.equal(gateBefore.canMarkReady, false);
  assert.equal(gateBefore.invalidated.length, 2);
  const mdBefore = app.generateSummaryMarkdown(s, data);
  assert.match(mdBefore, /ALERT-02[\s\S]*Mất hiệu lực do HEAD đổi/);
  assert.match(mdBefore, /ALERT-04[\s\S]*Mất hiệu lực do HEAD đổi/);

  // Explicit reconfirm on ALERT-02 clears ONLY ALERT-02; ALERT-04 remains invalidated
  s = app.reduceState(s, { type: 'RECONFIRM_ALERT', alertId: 'ALERT-02' }, data);
  const st02After = app.getAlertStatusInVersion(s, byId['ALERT-02'], data);
  const st04After = app.getAlertStatusInVersion(s, byId['ALERT-04'], data);
  assert.notEqual(st02After.status, 'invalidated');
  assert.equal(st02After.conclusionVersion, 'v2');
  assert.equal(st02After.note, note02);
  assert.equal(st04After.status, 'invalidated');
  assert.equal(st04After.conclusionVersion, 'v1');

  const gateAfter = app.computeSummaryGate(s, data);
  assert.equal(gateAfter.invalidated.length, 1);
  assert.equal(gateAfter.invalidated[0].alert.id, 'ALERT-04');
  const mdAfter = app.generateSummaryMarkdown(s, data);
  assert.match(mdAfter, /ALERT-02[\s\S]*Đã xác minh lại trên v2/);
  assert.match(mdAfter, /ALERT-04[\s\S]*Mất hiệu lực do HEAD đổi/);

  s = app.reduceState(s, { type: 'OPEN_ALERT_TRACE', alertId: 'ALERT-04', scrollY: 0, steps: 1 }, data);
  const trace04Html = app.renderScreenHtml(s, data);
  assert.match(trace04Html, /MẤT HIỆU LỰC Ở v2/);
  assert.match(trace04Html, /Xác nhận đã kiểm tra lại trên v2/);
});

test('switching PRs #482 -> #489 -> #482 isolates screens 5-8, summary drafts, decisions, and Markdown', () => {
  const { data, app } = loadPrototypeRuntime();
  let s = app.createInitialState(data);

  // Set custom state on PR #482
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-482' }, data);
  s = app.reduceState(s, { type: 'SET_SUMMARY_DECISION', value: 'needs_more_check' }, data);
  const comment482 = 'Nhận xét riêng cho PR 482: giữ yêu cầu sửa adapter Enterprise.';
  s = app.reduceState(s, { type: 'SET_SUMMARY_COMMENT', value: comment482 }, data);
  s = app.reduceState(
    s,
    { type: 'SET_CODE_DECISION', codeId: 'cmp-flags', choice: 'keep_current', reason: 'Lý do riêng 482' },
    data
  );

  // Switch to PR #489 and verify screens 5-8 show PR #489 empty state with zero #482 leakage
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-489' }, data);
  const forbidden482 = ['#482', 'adapter-47', 'reconcile-handler', 'feature-flags', 'Issue #410'];
  for (const screen of ['diagram', 'code3way', 'trace', 'rereview']) {
    s = app.reduceState(s, { type: 'NAVIGATE', screen }, data);
    const html = app.renderScreenHtml(s, data);
    assert.ok(html.includes('PR #489'), `Screen ${screen} must show PR #489`);
    assert.match(html, /chưa có dữ liệu|chỉ có 1 phiên bản/i, `Screen ${screen} must show empty state for PR #489`);
    for (const token of forbidden482) {
      assert.equal(html.includes(token), false, `Screen ${screen} leaked PR #482 token: ${token}`);
    }
  }

  // Screen 9 & Markdown for PR #489 must start clean and stay isolated from PR #482
  s = app.reduceState(s, { type: 'NAVIGATE', screen: 'summary' }, data);
  const md489Initial = app.generateSummaryMarkdown(s, data);
  assert.ok(md489Initial.includes('PR #489'));
  assert.ok(md489Initial.includes('4d12f0a'));
  assert.match(md489Initial, /Yêu cầu sửa trước khi merge/);
  assert.equal(md489Initial.includes(comment482), false);
  assert.equal(md489Initial.includes('Lý do riêng 482'), false);

  const comment489 = 'Nhận xét riêng cho PR 489: bổ sung Issue và CI.';
  s = app.reduceState(s, { type: 'SET_SUMMARY_DECISION', value: 'needs_more_check' }, data);
  s = app.reduceState(s, { type: 'SET_SUMMARY_COMMENT', value: comment489 }, data);
  const md489Edited = app.generateSummaryMarkdown(s, data);
  assert.ok(md489Edited.includes(comment489));
  assert.equal(md489Edited.includes(comment482), false);

  // Switch back to PR #482 and confirm all #482 state & screens remain intact without #489 leakage
  s = app.reduceState(s, { type: 'START_PR_REVIEW', prId: 'pr-482' }, data);
  for (const screen of ['diagram', 'code3way', 'trace', 'rereview']) {
    s = app.reduceState(s, { type: 'NAVIGATE', screen }, data);
    const html = app.renderScreenHtml(s, data);
    assert.ok(html.includes('PR #482'), `Screen ${screen} must restore PR #482`);
    assert.equal(html.includes('PR #489'), false, `Screen ${screen} leaked PR #489`);
  }

  const md482Restored = app.generateSummaryMarkdown(s, data);
  assert.ok(md482Restored.includes('PR #482'));
  assert.ok(md482Restored.includes(comment482));
  assert.ok(md482Restored.includes('Lý do riêng 482'));
  assert.match(md482Restored, /Cần kiểm chứng thêm/);
  assert.equal(md482Restored.includes(comment489), false);
  assert.equal(md482Restored.includes('4d12f0a'), false);
});
