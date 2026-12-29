import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { loadLocalGitReview, createLocalRepoRegistry, inspectLocalRepo } from '../src/git-local.mjs';
import { loadPublicGitHubPr } from '../src/github-pr.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
} from '../src/github-private-state.mjs';
import { createDefaultPrivateFixtureState } from '../fixtures/github-private.mjs';
import { buildRiskOverview, getOverviewTabItems } from '../src/risk-overview.mjs';
import { checklist } from '../src/review.mjs';
import { renderOldSnapshotBanner, renderRiskOverview } from '../web/risk-overview.js';

const BASE_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function makeSampleModelAndReview() {
  const model = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
  const rows = checklist(model, model.metadata?.task || '');
  const review = {
    results: {},
    findings: {},
    notes: [],
    viewed: [],
    confirm: false,
    testsFailed: false,
  };
  return { model, rows, review };
}

function makeLargeModel() {
  const before = new Map();
  const after = new Map();
  for (let i = 1; i <= 25; i++) {
    const idx = String(i).padStart(2, '0');
    before.set(`src/utils/util-${idx}.ts`, `export function util${idx}(x: number) { return x + ${i}; }\n`);
    after.set(`src/utils/util-${idx}.ts`, `export function util${idx}(x: number) { return x + ${i}; }\n// tiny comment\n`);
  }
  before.set('src/core/syntax.ts', 'export function broken(x: number) { return x * 2; }\n');
  after.set('src/core/syntax.ts', 'export function broken(x: number) { return (x * 2; }\n');

  const model = analyze(before, after, {
    repo: 'acme/large-app',
    pr: '512',
    base: 'main',
    head: 'feat/large',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Large PR with blockers and 25 low-risk files',
    skipped: ['db/migration.sql', 'infra/main.tf'],
    checks: [
      { name: 'unit-1', status: 'failed', path: 'src/utils/util-01.ts', line: 1, detail: 'Assertion failed 1' },
      { name: 'unit-2', status: 'failed', path: 'src/utils/util-02.ts', line: 1, detail: 'Assertion failed 2' },
      { name: 'unit-3', status: 'failed', path: 'src/utils/util-03.ts', line: 1, detail: 'Assertion failed 3' },
      { name: 'unit-4', status: 'failed', path: 'src/utils/util-04.ts', line: 1, detail: 'Assertion failed 4' },
      { name: 'unit-5', status: 'failed', path: 'src/utils/util-05.ts', line: 1, detail: 'Assertion failed 5' },
      { name: 'unit-6', status: 'failed', path: 'src/utils/util-06.ts', line: 1, detail: 'Assertion failed 6' },
    ],
  });
  return model;
}

function makeCleanZeroRiskIncompleteModel() {
  const before = new Map([['src/ok.ts', 'export const ok = 1;\n']]);
  const after = new Map([['src/ok.ts', 'export const ok = 2;\n']]);
  return analyze(before, after, {
    repo: 'acme/incomplete',
    pr: '521',
    base: 'main',
    head: 'feat/pending-ci',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'No risk signals yet, CI pending',
    skipped: ['infra/rules.tf'],
    checks: [{ name: 'ci-pending', status: 'pending' }],
  });
}

function jsonResp(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return structuredClone(body);
    },
    async text() {
      return JSON.stringify(body);
    },
    clone() {
      return jsonResp(body, status);
    },
  };
}

function rawResp(text, status = 200) {
  const bytes = new TextEncoder().encode(String(text));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    clone() {
      return rawResp(text, status);
    },
  };
}

test('AC1/AC3/AC5: bundled sample overview is deterministic EN<->VI, excludes DF-705 clustering, and preserves assess() verdict', () => {
  const { model, rows, review } = makeSampleModelAndReview();
  const sigEn = findings(model, { lang: 'en' });
  const advEn = assess(model, rows, review, sigEn, { lang: 'en' });
  const verdictBefore = JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending });

  const ovEn = buildRiskOverview(model, rows, review, advEn, { lang: 'en' });
  const sigVi = findings(model, { lang: 'vi' });
  const advVi = assess(model, rows, review, sigVi, { lang: 'vi' });
  const ovVi = buildRiskOverview(model, rows, review, advVi, { lang: 'vi' });

  const verdictAfter = JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending });
  assert.equal(verdictAfter, verdictBefore, 'buildRiskOverview must never mutate assess() verdict');

  for (const tab of ['priority', 'blockers', 'risks', 'missing', 'remaining', 'all']) {
    assert.deepEqual(
      getOverviewTabItems(ovVi, tab).map((x) => x.id),
      getOverviewTabItems(ovEn, tab).map((x) => x.id),
      `EN/VI order mismatch for tab ${tab}`,
    );
  }

  const html = renderRiskOverview(ovEn, { filter: 'priority', lang: 'en' });
  assert.doesNotMatch(html, /Outlier in repetitive group/i);
  assert.doesNotMatch(html, /cluster/i);
  assert.ok(html.includes('■ [EVIDENCE]') || html.includes('▲ [MISSING DATA]') || html.includes('◆ [INFERENCE]'));
});

test('AC1/AC3: large PR with >5 blockers shows overflow banner, 1-click expands all blockers, and exposes all remaining low-risk files', () => {
  const model = makeLargeModel();
  const rows = checklist(model, model.metadata?.task || '');
  const review = { results: {}, findings: {}, viewed: [], confirm: false };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });

  // 6 failed checks + 1 syntax error = 7 blockers
  assert.equal(ov.totalBlockers, 7);
  assert.equal(ov.top5.length, 5);
  assert.equal(ov.shownBlockersInTop5, 5);
  assert.equal(ov.overflowBlockersCount, 2);
  assert.ok(ov.counts.remaining >= 18, `Expected >=18 remaining low-risk files, got ${ov.counts.remaining}`);

  const htmlTop = renderRiskOverview(ov, { filter: 'priority', lang: 'en' });
  assert.match(htmlTop, /id="overview-overflow-banner"/);
  assert.match(htmlTop, /\+2 more blockers outside Top 5/);
  assert.match(htmlTop, /Show all blockers \(7\)/);

  const htmlBlockers = renderRiskOverview(ov, { filter: 'blockers', lang: 'en' });
  assert.equal((htmlBlockers.match(/data-overview-id=/g) || []).length, 7);

  const htmlRem = renderRiskOverview(ov, { filter: 'remaining', lang: 'en' });
  assert.equal((htmlRem.match(/data-overview-id=/g) || []).length, ov.counts.remaining);
});

test('AC2: zero risk signals with incomplete data displays NOT verified safe banner (never implies safe)', () => {
  const model = makeCleanZeroRiskIncompleteModel();
  const rows = checklist(model, model.metadata?.task || '');
  const review = { results: {}, findings: {}, viewed: [], confirm: false };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });

  assert.equal(ov.totalBlockers, 0);
  assert.equal(ov.risks.length, 0);
  assert.ok(ov.counts.missingData > 0);
  assert.equal(ov.zeroRisksButIncomplete, true);
  assert.equal(adv.status, 'review');

  const html = renderRiskOverview(ov, { filter: 'priority', lang: 'en' });
  assert.match(html, /id="overview-zero-risk-banner"/);
  assert.match(html, /PR is NOT verified safe/);
  assert.doesNotMatch(html, /All clear|Safe to merge|Ready to approve/i);
});

test('AC2/AC6: HEAD changed marks evidence stale, separates stale count, labels View old snapshot, and filters revoked old-snapshot path', () => {
  const before = new Map([
    ['src/billing.ts', 'export function bill(x: number) { return x; }\n'],
    ['src/secret-old.ts', 'export function secretOld() { return "CANARY_OLD_PROD_703"; }\n'],
  ]);
  const after = new Map([
    ['src/billing.ts', 'export function bill(x: number) { return (x; }\n'],
    ['src/secret-old.ts', 'export function secretOld() { return ("CANARY_OLD_PROD_703"; }\n'],
  ]);
  const model = analyze(before, after, {
    repo: 'acme/drift',
    pr: '530',
    base: 'main',
    head: 'feat/drift',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Stale HEAD test',
  });
  const rows = checklist(model, model.metadata?.task || '');
  const review = {
    results: {},
    findings: {},
    viewed: [],
    confirm: false,
    outdated: true,
    latestHeadSha: 'deadbeef12345678',
    revokedScope: { revokedPaths: ['src/secret-old.ts'] },
  };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });

  assert.equal(ov.headChanged, true);
  assert.equal(ov.counts.evidence, 0, 'Stale evidence must NOT count as valid evidence');
  assert.ok(ov.counts.stale >= 1);

  const html = renderRiskOverview(ov, { filter: 'all', lang: 'en' });
  assert.match(html, /\[STALE · OLD HEAD\]/);
  assert.match(html, /View old snapshot/);
  assert.match(html, /Reload latest/);
  assert.ok(!JSON.stringify(ov).includes('src/secret-old.ts'));
  assert.ok(!JSON.stringify(ov).includes('CANARY_OLD_PROD_703'));
  assert.ok(!html.includes('src/secret-old.ts'));
  assert.ok(!html.includes('CANARY_OLD_PROD_703'));

  const bannerHtml = renderOldSnapshotBanner(ov.oldHeadSha, ov.newHeadSha, 'en');
  assert.match(bannerHtml, /OLD SNAPSHOT/);
});

test('AC6 (real product data, no fixture strings): partial revoke dynamically rebuilds 2-source conflict downgrade, multi-source row/check targets, and hides single-source blocker with 0 canary', () => {
  const before = new Map([
    ['src/pricing.ts', 'export function calcPrice(x: number) { return x; }\n'],
    ['src/canary-vault.ts', 'export function calculateVaultFee(x: number) { return x; }\n'],
  ]);
  const after = new Map([
    ['src/pricing.ts', 'export function calcPrice(x: number) { return x * 0.9; }\n'],
    ['src/canary-vault.ts', 'export function calculateVaultFee(x: number) { return x * 0.5; }\n'],
  ]);
  const model = analyze(before, after, {
    repo: 'acme/prod-priv',
    pr: '604',
    base: 'main',
    head: 'feat/priv',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Real product partial revoke test',
    checks: [
      {
        name: 'suite-CANARY_CHECK_NAME_913',
        status: 'failed',
        detail: 'Check failed involving CANARY_FILE_PROD_802 in src/canary-vault.ts and src/pricing.ts',
        sources: [
          {
            kind: 'code',
            path: 'src/canary-vault.ts',
            line: 1,
            symbol: 'calculateVaultFee',
            checkName: 'vault-CANARY_FILE_PROD_802',
          },
          {
            kind: 'code',
            path: 'src/pricing.ts',
            line: 1,
            symbol: 'calcPrice',
          },
        ],
      },
    ],
    github: {
      provider: 'github_private',
      headSha: HEAD_SHA,
      context: {
        issues: [
          {
            key: 'issue-410',
            ref: 'issue:410',
            displayRef: 'Issue #410 (CANARY_ISSUE_PROD_901)',
            status: 'revoked',
            httpStatus: 403,
            title: 'CANARY_ISSUE_PROD_901',
            body: 'CANARY_ISSUE_PROD_901',
          },
        ],
        conflicts: [
          {
            key: 'cf-410-pr',
            id: 'cf-1',
            left: {
              ref: 'issue:410',
              key: 'issue-410',
              displayRef: 'Issue #410 (CANARY_ISSUE_PROD_901)',
              excerpt: 'CANARY_ISSUE_PROD_901',
            },
            right: {
              ref: 'pr:604',
              displayRef: 'PR #604',
              path: 'src/pricing.ts',
              line: 1,
              excerpt: 'return x * 0.9;',
            },
          },
        ],
      },
    },
  });

  const pricingNode = model.nodes.find((n) => n.path === 'src/pricing.ts');
  const vaultNode = model.nodes.find((n) => n.path === 'src/canary-vault.ts');
  assert.ok(pricingNode && vaultNode);

  const rows = [
    {
      key: 'row-multi',
      kind: 'task',
      requirementId: 'REQ-MULTI',
      text: 'Update calculateVaultFee CANARY_FILE_PROD_802 and calcPrice',
      ids: [vaultNode.id, pricingNode.id],
    },
    {
      key: 'row-vault-only',
      kind: 'task',
      requirementId: 'REQ-VAULT',
      text: 'Check calculateVaultFee CANARY_FILE_PROD_802',
      ids: [vaultNode.id],
    },
    {
      key: 'task:unlinked:CANARY_UNLINKED_TITLE_911',
      kind: 'task',
      requirementId: 'REQ-UNLINKED',
      text: 'CANARY_UNLINKED_TITLE_911',
      ids: [],
    },
    {
      key: 'task:stale-only:CANARY_STALE_TITLE_920',
      kind: 'task',
      requirementId: 'REQ-STALE-ONLY',
      text: 'CANARY_STALE_TITLE_920',
      ids: ['src/canary-vault.ts::deletedVaultFn', 'stale-opaque-CANARY_STALE_NODE_921'],
    },
    {
      key: 'task:stale-mixed:CANARY_STALE_MIXED_922',
      kind: 'task',
      requirementId: 'REQ-STALE-MIXED',
      text: 'CANARY_STALE_MIXED_922',
      ids: ['src/canary-vault.ts::deletedVaultFn', pricingNode.id],
    },
  ];
  const review = {
    results: {
      'row-multi': { status: 'fail', note: 'Mentions CANARY_FILE_PROD_802 in src/canary-vault.ts' },
      'row-vault-only': { status: 'fail', note: 'Only vault CANARY_FILE_PROD_802' },
      'task:unlinked:CANARY_UNLINKED_TITLE_911': {
        status: 'fail',
        note: 'CANARY_UNLINKED_NOTE_912',
      },
      'task:stale-only:CANARY_STALE_TITLE_920': {
        status: 'fail',
        note: 'CANARY_STALE_NOTE_923',
      },
      'task:stale-mixed:CANARY_STALE_MIXED_922': {
        status: 'fail',
        note: 'CANARY_STALE_MIXED_NOTE_924',
      },
    },
    findings: {},
    viewed: [],
    confirm: false,
    revokedScope: { revokedPaths: ['src/canary-vault.ts'] },
  };

  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
  const ovVi = buildRiskOverview(model, rows, review, adv, { lang: 'vi' });

  // 1. 2-source conflict downgraded from evidence P1 -> inference P2, rebuilt from PR #604 / src/pricing.ts only
  const cfItem = ov.items.find((x) => x.id.startsWith('conflict:'));
  assert.ok(cfItem, 'Conflict downgraded item must remain using permitted PR side');
  assert.equal(cfItem.epistemic, 'inference');
  assert.equal(cfItem.priorityRank, 2);
  assert.equal(cfItem.downgraded, true);
  assert.equal(cfItem.target?.path, 'src/pricing.ts');

  // 2. Multi-source check rebuilt strictly from src/pricing.ts with neutral title (no original c.name leak)
  const chkItem = ov.items.find((x) => x.id === 'test:0');
  assert.ok(chkItem, 'Multi-source check must remain via permitted src/pricing.ts');
  assert.equal(chkItem.target?.path, 'src/pricing.ts');
  assert.equal(chkItem.target?.line, 1);
  assert.equal(chkItem.sourceWasFiltered, true);
  assert.match(chkItem.title, /Check \(permitted source\)/);
  assert.ok(ov.blockers.some((x) => x.id === 'test:0'), 'Multi-source check blocker must be preserved');

  // 3. Multi-source reviewer-failed row & mixed stale+permitted row rebuilt strictly from permitted pricingNode
  const pricingRowItems = ov.items.filter((x) => x.id.startsWith('review-fail:') && x.target?.path === 'src/pricing.ts');
  assert.equal(pricingRowItems.length, 2, 'Expected multi-source + stale-mixed rows targeting src/pricing.ts');
  for (const it of pricingRowItems) {
    assert.equal(it.target?.nodeId, pricingNode.id);
    assert.equal(it.priorityRank, 0);
  }

  // 4. Single-source reviewer-failed row dropped & counted neutrally; unlinked + stale-only kept neutrally
  const reviewFailItems = ov.items.filter((x) => x.id.startsWith('review-fail:'));
  assert.equal(reviewFailItems.length, 4, 'Expected multi-source, stale-mixed, unlinked, and stale-only rows');
  assert.ok(ov.neutralRevokedBlockers >= 1);

  // 5. Unlinked + stale-only reviewer-fail rows stay P0 blockers with neutral text, manual review untouched
  const neutralRows = ov.blockers.filter((x) => x.id.startsWith('review-fail:') && !x.target);
  assert.equal(neutralRows.length, 2, 'Both unlinked and stale-only reviewer-fail blockers must stay neutral');
  for (const nr of neutralRows) {
    assert.equal(nr.epistemic, 'evidence');
    assert.equal(nr.priorityRank, 0);
    assert.match(nr.title, /unlinked item/i);
  }
  assert.equal(review.results['task:unlinked:CANARY_UNLINKED_TITLE_911'].status, 'fail');
  assert.equal(review.results['task:unlinked:CANARY_UNLINKED_TITLE_911'].note, 'CANARY_UNLINKED_NOTE_912');
  assert.equal(review.results['task:stale-only:CANARY_STALE_TITLE_920'].status, 'fail');
  assert.equal(review.results['task:stale-only:CANARY_STALE_TITLE_920'].note, 'CANARY_STALE_NOTE_923');

  // 6. ZERO canary leakage anywhere in overview JSON or rendered HTML (EN & VI)
  const jsonEn = JSON.stringify(ov);
  const htmlEn = renderRiskOverview(ov, { filter: 'all', lang: 'en' });
  const jsonVi = JSON.stringify(ovVi);
  const htmlVi = renderRiskOverview(ovVi, { filter: 'all', lang: 'vi' });
  const chkVi = ovVi.items.find((x) => x.id === 'test:0');
  assert.match(chkVi.title, /Kiểm thử \(nguồn còn quyền\)/);
  for (const canary of [
    'CANARY_ISSUE_PROD_901',
    'CANARY_FILE_PROD_802',
    'CANARY_CHECK_NAME_913',
    'CANARY_UNLINKED_TITLE_911',
    'CANARY_UNLINKED_NOTE_912',
    'CANARY_STALE_TITLE_920',
    'CANARY_STALE_NODE_921',
    'CANARY_STALE_MIXED_922',
    'CANARY_STALE_NOTE_923',
    'CANARY_STALE_MIXED_NOTE_924',
    'deletedVaultFn',
    'src/canary-vault.ts',
    'calculateVaultFee',
    'Issue #410',
  ]) {
    assert.ok(!jsonEn.includes(canary), `Canary leaked in EN overview JSON: ${canary}`);
    assert.ok(!htmlEn.includes(canary), `Canary leaked in EN overview HTML: ${canary}`);
    assert.ok(!jsonVi.includes(canary), `Canary leaked in VI overview JSON: ${canary}`);
    assert.ok(!htmlVi.includes(canary), `Canary leaked in VI overview HTML: ${canary}`);
  }
});

test('AC7: regression across Public PR (mock), Local Git (standalone temp repo), and Private GitHub (fixture partial + full revoke)', async () => {
  // 1. Public PR (mock fetcher)
  const baseRepo = 'acme/pub-reg';
  const pubRes = await loadPublicGitHubPr(`https://github.com/${baseRepo}/pull/12`, {
    fetcher: async (url) => {
      const u = String(url);
      if (u.endsWith(`/repos/${baseRepo}/pulls/12`)) {
        return jsonResp({
          title: 'Public PR regression',
          body: 'Closes #10\n- [REQ-01] Keep positive total.\n',
          changed_files: 1,
          base: { sha: BASE_SHA, ref: 'main', repo: { full_name: baseRepo, owner: { login: 'acme' } } },
          head: { sha: HEAD_SHA, ref: 'feat/pub', repo: { full_name: baseRepo, owner: { login: 'acme' } } },
        });
      }
      if (u.includes(`/repos/${baseRepo}/compare/`)) {
        return jsonResp({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 0 });
      }
      if (u.includes(`/repos/${baseRepo}/pulls/12/files`)) {
        return jsonResp([{ filename: 'src/total.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' }]);
      }
      if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${MERGE_BASE_SHA}/`)) {
        return rawResp('export const total = (x: number) => x;\n');
      }
      if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${HEAD_SHA}/`)) {
        return rawResp('export const total = (x: number) => x * 2;\n');
      }
      if (u.endsWith(`/repos/${baseRepo}/issues/10`)) {
        return jsonResp({ number: 10, title: 'Total rule', state: 'open', body: '- [REQ-01] Keep positive total.\n' });
      }
      if (u.includes('/check-runs')) return jsonResp({ total_count: 0, check_runs: [] });
      if (u.includes('/statuses')) return jsonResp([]);
      if (u.includes('/comments')) return jsonResp([]);
      return jsonResp({}, 404);
    },
    runAnalyze: (prep) => analyze(new Map(prep.beforeEntries), new Map(prep.afterEntries), prep.metadata),
  });
  const pubRows = checklist(pubRes.model, pubRes.model.metadata?.task || '');
  const pubReview = { results: {}, findings: {}, viewed: [], confirm: false };
  const pubOv = buildRiskOverview(pubRes.model, pubRows, pubReview, null, { lang: 'en' });
  assert.ok(pubOv.items.length > 0);
  assert.equal(pubOv.fullRevoked, false);

  // 2. Local Git (standalone temp repo)
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'difffox-df701-lg-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(tmpRepo, 'app.js'), 'export function calc(x) { return x + 1; }\n');
    git('add', 'app.js');
    git('commit', '-m', 'init');
    fs.writeFileSync(path.join(tmpRepo, 'app.js'), 'export function calc(x) { return x + 2; }\n');

    const reg = createLocalRepoRegistry([tmpRepo]);
    const repoEntry = reg.get(reg.listPublic()[0].repoId);
    const repoInfo = await inspectLocalRepo(repoEntry);
    const lgModel = await loadLocalGitReview(repoEntry, {
      scopeMode: 'working',
      baseRef: repoInfo.defaultBranch || 'main',
    });
    const lgRows = checklist(lgModel, lgModel.metadata?.task || '');
    const lgOv = buildRiskOverview(lgModel, lgRows, { results: {}, findings: {}, viewed: [] }, null, {
      lang: 'en',
    });
    assert.ok(lgOv.items.length > 0);
    assert.equal(lgOv.headChanged, false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 3. Private GitHub fixture (partial revoke + full revoke)
  const privState = createDefaultPrivateFixtureState();
  assert.ok(privState);
  const privBefore = new Map([['src/priv.ts', 'export function secretFn() { return 1; }\n']]);
  const privAfter = new Map([['src/priv.ts', 'export function secretFn() { return 2; }\n']]);
  const privModel = analyze(privBefore, privAfter, {
    repo: 'acme/private-reg',
    pr: '77',
    base: 'main',
    head: 'feat/priv',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Private fixture PR CANARY_PRIV_TITLE_501',
    scope: 'github_private',
    github: {
      provider: 'github_private',
      headSha: HEAD_SHA,
      incompleteScope: false,
      incompleteReasons: [],
      privateBridge: {
        mode: 'fixture',
        permissions: { contents: 'granted', issues: 'granted', checks: 'granted', statuses: 'granted', actions: 'granted' },
        partialRevocations: [],
        authState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
      },
      context: {
        issues: [{ key: '88', ref: 'issue:88', displayRef: '#88', status: 'ok', title: 'CANARY_PRIV_ISSUE_502', body: 'ok' }],
        conflicts: [],
        requirements: [],
      },
      ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
    },
  });
  const privReview = {
    results: { 'r-1': { status: 'fail', note: 'CANARY_PRIV_NOTE_503' } },
    findings: {},
    viewed: [],
    confirm: false,
    privateAuthState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
  };
  applyPrivatePartialRevocation(privModel, privReview, {
    issueKeys: ['88'],
    issueBodyHashes: [],
    ciChecks: true,
  });
  const ovPartial = buildRiskOverview(privModel, [{ key: 'r-1', kind: 'task', requirementId: 'REQ-1', text: 'x', ids: [] }], privReview, null, {
    lang: 'en',
  });
  assert.equal(ovPartial.fullRevoked, false);
  assert.ok(ovPartial.items.some((x) => x.id === 'access:private-permissions'));
  assert.ok(ovPartial.blockers.some((x) => x.id.startsWith('review-fail:')), 'Unlinked blocker must stay recorded after partial revoke');
  assert.ok(!JSON.stringify(ovPartial).includes('CANARY_PRIV_NOTE_503'), 'Unlinked note canary must not leak in partial revoke JSON');
  assert.ok(!renderRiskOverview(ovPartial, { filter: 'all', lang: 'en' }).includes('CANARY_PRIV_NOTE_503'), 'Unlinked note canary must not leak in partial revoke HTML');

  applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  const ovFull = buildRiskOverview(privModel, [{ key: 'r-1', kind: 'task', requirementId: 'REQ-1', text: 'x', ids: [] }], privReview, null, {
    lang: 'en',
  });
  assert.equal(ovFull.fullRevoked, true);
  assert.equal(ovFull.items.length, 1);
  assert.equal(ovFull.items[0].epistemic, 'missing_data');
  assert.ok(ovFull.neutralRevokedBlockers >= 1);
  const fullJson = JSON.stringify(ovFull);
  const fullHtml = renderRiskOverview(ovFull, { filter: 'all', lang: 'en' });
  for (const c of ['CANARY_PRIV_TITLE_501', 'CANARY_PRIV_ISSUE_502', 'CANARY_PRIV_NOTE_503', 'src/priv.ts', 'secretFn']) {
    assert.ok(!fullJson.includes(c), `Canary leaked in private full-revoke JSON: ${c}`);
    assert.ok(!fullHtml.includes(c), `Canary leaked in private full-revoke HTML: ${c}`);
  }
});
