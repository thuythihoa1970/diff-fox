import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assess, findings } from '../src/advice.mjs';
import { proofKey, recordProof } from '../src/decisions.mjs';
import { analyze } from '../src/analyze.mjs';
import { buildBusinessSummary, evaluateImpactFlow, evaluateSideEvidence, getSummaryTabItems } from '../src/business-summary.mjs';
import { createLocalRepoRegistry, inspectLocalRepo, loadLocalGitReview } from '../src/git-local.mjs';
import { loadPublicGitHubPr } from '../src/github-pr.mjs';
import { applyPrivateFullScrub, applyPrivatePartialRevocation } from '../src/github-private-state.mjs';
import { createDefaultPrivateFixtureState } from '../fixtures/github-private.mjs';
import { buildRiskOverview, createRevocationContext } from '../src/risk-overview.mjs';
import { checklist } from '../src/review.mjs';
import { t } from '../src/i18n.mjs';
import { renderBusinessSummary } from '../web/business-summary.js';

const BASE_SHA = '1'.repeat(40);
const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

function makeSample() {
  const model = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web', 'sample.json'), 'utf8'));
  const rows = checklist(model, model.metadata?.task || '');
  const review = {
    results: {},
    findings: {},
    notes: [],
    viewed: [],
    confirm: false,
    testsFailed: false,
    fixture: true,
    task: model.metadata.task,
  };
  return { model, rows, review };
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

test('AC1/AC3/AC5: pure browser-safe engine, i18n EN/VI parity, sample EN<->VI order stability, 0 DF-705 clustering, assess() unmutated', () => {
  const engineSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'business-summary.mjs'), 'utf8');
  assert.doesNotMatch(engineSrc, /from\s+['"]node:/, 'src/business-summary.mjs must be browser-safe (0 node:* imports)');
  assert.doesNotMatch(engineSrc, /\bfetch\s*\(/, 'src/business-summary.mjs must make 0 network calls');

  const i18nSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'i18n.mjs'), 'utf8');
  const bsumKeys = [...new Set([...i18nSrc.matchAll(/'(bsum\.[^']+)':/g)].map((m) => m[1]))];
  assert.ok(bsumKeys.length >= 40, `Expected >=40 bsum.* keys, got ${bsumKeys.length}`);
  for (const k of bsumKeys) {
    assert.notEqual(t('en', k), k, `Missing EN key: ${k}`);
    assert.notEqual(t('vi', k), k, `Missing VI key: ${k}`);
  }

  const { model, rows, review } = makeSample();
  const advEn = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const verdictBefore = JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending });
  const ovEn = buildRiskOverview(model, rows, review, advEn, { lang: 'en' });
  const bsEn = buildBusinessSummary(model, rows, review, advEn, ovEn, { lang: 'en' });

  const advVi = assess(model, rows, review, findings(model, { lang: 'vi' }), { lang: 'vi' });
  const ovVi = buildRiskOverview(model, rows, review, advVi, { lang: 'vi' });
  const bsVi = buildBusinessSummary(model, rows, review, advVi, ovVi, { lang: 'vi' });

  const verdictAfter = JSON.stringify({ status: advEn.status, counts: advEn.counts, pending: advEn.pending });
  assert.equal(verdictAfter, verdictBefore, 'buildBusinessSummary must never mutate assess() verdict');

  for (const tab of ['behavior', 'flows', 'questions']) {
    assert.deepEqual(
      getSummaryTabItems(bsVi, tab, true).map((x) => x.id),
      getSummaryTabItems(bsEn, tab, true).map((x) => x.id),
      `EN/VI order mismatch for tab ${tab}`,
    );
  }

  assert.ok(bsEn.behaviors.length > 0 && bsEn.flows.length > 0);
  const html = renderBusinessSummary(bsEn, ovEn, { tab: 'behavior', expanded: true, lang: 'en' });
  assert.match(html, /● \[STATED REQ\]/);
  assert.match(html, /■ \[EVIDENCED CHANGE\]/);
  assert.match(html, /id="bsum-blocker-bar"/);
  assert.doesNotMatch(html, /Outlier in repetitive group/i);
  assert.doesNotMatch(html, /cluster/i);
});

test('Review Point 1 (AC1/AC7): green HEAD CI job never promotes unmeasured Before side or overall item to evidenced', () => {
  const model = analyze(
    new Map([['src/pricing.ts', 'export function price(x: number) { return x; }\n']]),
    new Map([['src/pricing.ts', 'export function price(x: number) { return x * 0.95; }\n']]),
    {
      repo: 'acme/ci-green',
      pr: '724',
      base: 'main',
      head: 'feat/ci-green',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Discount tier update',
      task: '- Apply 5% discount for standard tier. [price]',
      github: {
        provider: 'github_public',
        headSha: HEAD_SHA,
        incompleteReasons: [],
        ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
        context: { issues: [], conflicts: [], requirements: [], unmentionedChanges: [] },
      },
    },
  );
  model.evidence = {
    repository: model.metadata.repo,
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    scenarios: [
      {
        id: 'sc-ci-green-no-before',
        requirementId: 'REQ-01',
        testId: 'price-test',
        input: { x: 100 },
        testRevision: 'ci-1',
        environment: 'Node',
        base: null,
        head: { runId: 'head-1', observed: '95', status: 'passed' },
        mode: 'change',
        expected: '95',
        path: 'src/pricing.ts',
        line: 1,
      },
    ],
  };
  const rows = checklist(model, model.metadata.task);
  const review = { results: {}, findings: {}, viewed: [], confirm: false, proofs: {} };
  // Give a valid manual proof binding so advice.cases marks head scenario directly proven.
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  // Directly verify evaluateSideEvidence enforces ci_job_green rule.
  const scopeCtx = createRevocationContext(model, review);
  const beforeEval = evaluateSideEvidence(
    {
      text: 'No base proof',
      sources: [{ kind: 'ci_job_green', snapshot: 'head', directBehaviorProof: false, checkName: 'billing-ci', sha: 'aaaaaaaa' }],
    },
    'base',
    scopeCtx,
    'en',
  );
  assert.equal(beforeEval.epistemic, 'missing_data');

  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
  const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang: 'en' });
  const beh = bs.behaviors.find((b) => b.id.startsWith('beh-case:'));
  assert.ok(beh);
  assert.equal(beh.statedReq.epistemic, 'stated_req');
  assert.equal(beh.before.epistemic, 'missing_data', 'Green HEAD CI must NOT prove Before side');
  assert.equal(beh.after.epistemic, 'evidenced', 'HEAD measurement proves After side');
  assert.notEqual(beh.epistemic, 'evidenced', 'Overall item must NOT be promoted when Before lacks proof');
  assert.match(beh.ciJobNote, /confirms job status only/);
});

test('AC1/AC6 (via assess()): mismatched evidence snapshot (repo/baseSha/headSha/dir) never marks Before/After as evidenced, while exact matching SHA does', () => {
  const makeBaseModel = () => {
    const model = analyze(
      new Map([['src/pricing.ts', 'export function calc(x: number) { return x; }\n']]),
      new Map([['src/pricing.ts', 'export function calc(x: number) { return x * 0.9; }\n']]),
      {
        repo: 'acme/scope-check',
        pr: '750',
        base: 'main',
        head: 'feat/scope',
        baseSha: MERGE_BASE_SHA,
        headSha: HEAD_SHA,
        dir: 'packages/app',
        title: 'Scope mismatch check',
        task: '- Apply 10% discount [calc]',
      },
    );
    return model;
  };
  const makeScenario = () => [
    {
      id: 'sc-both-sides',
      requirementId: 'REQ-01',
      testId: 'calc-test',
      input: { x: 100 },
      testRevision: 'rev-1',
      environment: 'Node',
      base: { runId: 'run-base', observed: '100', status: 'passed' },
      head: { runId: 'run-head', observed: '90', status: 'passed' },
      mode: 'change',
      expected: '90',
      path: 'src/pricing.ts',
      line: 1,
    },
  ];
  const validEvidence = {
    repository: 'acme/scope-check',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    dir: 'packages/app',
    scenarios: makeScenario(),
  };

  // 4 mismatch mutations through real assess() -> buildBusinessSummary() -> renderBusinessSummary()
  const mutations = [
    ['wrong_repository', { ...validEvidence, repository: 'acme/other-repo' }],
    ['wrong_baseSha', { ...validEvidence, baseSha: '9'.repeat(40) }],
    ['wrong_headSha', { ...validEvidence, headSha: '8'.repeat(40) }],
    ['wrong_dir', { ...validEvidence, dir: 'packages/other' }],
  ];

  for (const [label, badEv] of mutations) {
    const model = makeBaseModel();
    model.evidence = badEv;
    const rows = checklist(model, model.metadata.task);
    const review = { results: {}, findings: {}, viewed: [], confirm: false, proofs: {} };
    const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
    assert.equal(adv.cases[0].state, 'unknown', `[${label}] assess() must return unknown on mismatch`);

    const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
    const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang: 'en' });
    const beh = bs.behaviors.find((b) => b.id.startsWith('beh-case:'));
    assert.ok(beh, `[${label}] missing case behavior`);
    assert.equal(beh.scopeMismatch, true, `[${label}] scopeMismatch must be true`);
    assert.equal(beh.before.epistemic, 'missing_data', `[${label}] Before must NOT be evidenced`);
    assert.equal(beh.after.epistemic, 'missing_data', `[${label}] After must NOT be evidenced`);
    assert.equal(beh.epistemic, 'missing_data', `[${label}] Overall must NOT be evidenced`);
    assert.equal(bs.counts.evidenced, 0, `[${label}] valid evidenced count must be 0`);
    assert.ok(bs.questions.some((q) => q.id === 'q:evidence-scope-mismatch'), `[${label}] must surface mismatch question`);
    const html = renderBusinessSummary(bs, ov, { tab: 'behavior', expanded: true, lang: 'en' });
    assert.doesNotMatch(html, /■ \[EVIDENCED CHANGE\]/, `[${label}] HTML must NOT render EVIDENCED CHANGE`);
  }

  // Side-by-side exact matching snapshot control through real assess()
  const okModel = makeBaseModel();
  okModel.evidence = validEvidence;
  const okRows = checklist(okModel, okModel.metadata.task);
  const okReview = { results: {}, findings: {}, viewed: [], confirm: false, proofs: {} };
  const okAdv = assess(okModel, okRows, okReview, findings(okModel, { lang: 'en' }), { lang: 'en' });
  const okOv = buildRiskOverview(okModel, okRows, okReview, okAdv, { lang: 'en' });
  const okBs = buildBusinessSummary(okModel, okRows, okReview, okAdv, okOv, { lang: 'en' });
  const okBeh = okBs.behaviors.find((b) => b.id.startsWith('beh-case:'));
  assert.ok(okBeh);
  assert.equal(okBeh.scopeMismatch, false);
  assert.equal(okBeh.before.epistemic, 'evidenced');
  assert.equal(okBeh.after.epistemic, 'evidenced');
  assert.equal(okBeh.epistemic, 'evidenced');
  assert.ok(!okBs.questions.some((q) => q.id === 'q:evidence-scope-mismatch'));
});

test('AC6 (via assess()): matching-snapshot manual proofs under partial revocation redact unprovenanced free text (0 canary EN/VI) while preserving evidenced status and targets', () => {
  const model = analyze(
    new Map([
      ['src/pricing.ts', 'export function calc(x: number) { return x; }\n'],
      ['src/canary-vault.ts', 'export function vaultFee(x: number) { return x; }\n'],
    ]),
    new Map([
      ['src/pricing.ts', 'export function calc(x: number) { return x * 0.9; }\n'],
      ['src/canary-vault.ts', 'export function vaultFee(x: number) { return x * 0.5; }\n'],
    ]),
    {
      repo: 'acme/manual-priv',
      pr: '760',
      base: 'main',
      head: 'feat/manual-priv',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Manual proof partial revocation',
    },
  );
  const pricingNode = model.nodes.find((n) => n.path === 'src/pricing.ts');
  const vaultNode = model.nodes.find((n) => n.path === 'src/canary-vault.ts');
  assert.ok(pricingNode && vaultNode);

  const rows = [
    {
      key: 'row-unlinked',
      kind: 'task',
      requirementId: 'REQ-UNLINKED',
      text: 'CANARY_MAN_UNLINKED_ROW',
      ids: [],
    },
    {
      key: 'row-vault-only',
      kind: 'task',
      requirementId: 'REQ-VAULT',
      text: 'CANARY_MAN_VAULT_ROW',
      ids: [vaultNode.id],
    },
    {
      key: 'row-mixed',
      kind: 'task',
      requirementId: 'REQ-MIXED',
      text: 'CANARY_MAN_MIXED_ROW',
      ids: [vaultNode.id, pricingNode.id],
    },
    {
      key: 'row-permitted',
      kind: 'task',
      requirementId: 'REQ-OK',
      text: 'CANARY_PERM_ROW_TEXT',
      ids: [pricingNode.id],
    },
  ];

  const proofs = {
    [proofKey(rows[0], null)]: recordProof(model, rows[0], null, {
      mode: 'change',
      author: 'Reviewer',
      reference: 'CANARY_MAN_UNLINKED_REF',
      steps: 'run manual check',
      before: 'CANARY_MAN_UNLINKED_BEFORE',
      actual: 'CANARY_MAN_UNLINKED_AFTER',
      expected: 'CANARY_MAN_UNLINKED_AFTER',
    }),
    [proofKey(rows[1], null)]: recordProof(model, rows[1], null, {
      mode: 'change',
      author: 'Reviewer',
      reference: 'CANARY_MAN_VAULT_REF',
      steps: 'run vault check',
      before: 'CANARY_MAN_VAULT_BEFORE',
      actual: 'CANARY_MAN_VAULT_AFTER',
      expected: 'CANARY_MAN_VAULT_AFTER',
    }),
    [proofKey(rows[2], null)]: recordProof(model, rows[2], null, {
      mode: 'change',
      author: 'Reviewer',
      reference: 'CANARY_MAN_MIXED_REF',
      steps: 'run mixed check',
      before: 'CANARY_MAN_MIXED_BEFORE',
      actual: 'CANARY_MAN_MIXED_AFTER',
      expected: 'CANARY_MAN_MIXED_AFTER',
    }),
    [proofKey(rows[3], null)]: recordProof(model, rows[3], null, {
      mode: 'change',
      author: 'Reviewer',
      reference: 'QA-pricing-1',
      steps: 'run pricing check',
      before: 'CANARY_PERM_BEFORE_OBS',
      actual: 'CANARY_PERM_AFTER_OBS',
      expected: 'CANARY_PERM_AFTER_OBS',
    }),
  };

  const review = {
    results: {},
    findings: {},
    viewed: [],
    confirm: false,
    proofs,
    revokedScope: { revokedPaths: ['src/canary-vault.ts'] },
  };

  const canaries = [
    'CANARY_MAN_UNLINKED_ROW',
    'CANARY_MAN_UNLINKED_REF',
    'CANARY_MAN_UNLINKED_BEFORE',
    'CANARY_MAN_UNLINKED_AFTER',
    'CANARY_MAN_VAULT_ROW',
    'CANARY_MAN_VAULT_REF',
    'CANARY_MAN_VAULT_BEFORE',
    'CANARY_MAN_VAULT_AFTER',
    'CANARY_MAN_MIXED_ROW',
    'CANARY_MAN_MIXED_REF',
    'CANARY_MAN_MIXED_BEFORE',
    'CANARY_MAN_MIXED_AFTER',
    'CANARY_PERM_ROW_TEXT',
    'CANARY_PERM_BEFORE_OBS',
    'CANARY_PERM_AFTER_OBS',
    'QA-pricing-1',
    'src/canary-vault.ts',
    'vaultFee',
  ];

  for (const lang of ['en', 'vi']) {
    const adv = assess(model, rows, review, findings(model, { lang }), { lang });
    // Manual review outcomes remain intact in assess().
    assert.equal(adv.cases.length, 4);
    assert.ok(adv.cases.every((c) => c.state === 'pass'));

    const ov = buildRiskOverview(model, rows, review, adv, { lang });
    const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang });
    const html = renderBusinessSummary(bs, ov, { tab: 'behavior', expanded: true, lang });
    const json = JSON.stringify(bs);

    for (const c of canaries) {
      assert.ok(!json.includes(c), `[${lang}] Canary leaked in JSON: ${c}`);
      assert.ok(!html.includes(c), `[${lang}] Canary leaked in HTML: ${c}`);
    }

    // Revoked-only row dropped fail-closed & counted neutrally.
    assert.ok(bs.neutralHiddenCount >= 1, `[${lang}] Expected neutralHiddenCount >= 1`);

    // Unlinked + mixed rows rendered neutrally with missing_data on both sides and no statedReq.
    const caseItems = bs.behaviors.filter((b) => b.id.startsWith('beh-case:'));
    assert.equal(caseItems.length, 3, `[${lang}] Expected 3 surviving manual proof rows (unlinked, mixed, permitted)`);
    assert.ok(caseItems.every((b) => b.statedReq === null), `[${lang}] All manual proof rows under active revocation must omit unprovenanced statedReq`);

    const missingItems = caseItems.filter((b) => b.epistemic === 'missing_data');
    assert.equal(missingItems.length, 2, `[${lang}] Expected 2 neutralized manual proofs (unlinked + mixed)`);
    for (const ni of missingItems) {
      assert.equal(ni.before.epistemic, 'missing_data');
      assert.equal(ni.after.epistemic, 'missing_data');
    }
    assert.ok(
      missingItems.some((ni) => ni.target && ni.target.path === 'src/pricing.ts'),
      `[${lang}] Mixed row should preserve safe surviving target src/pricing.ts`,
    );

    // Permitted-node proof under active revocation keeps evidenced status and safe target, with free text redacted.
    const okItem = caseItems.find((b) => b.epistemic === 'evidenced');
    assert.ok(okItem, `[${lang}] Permitted-node proof must retain evidenced status under partial revocation`);
    assert.equal(okItem.before.epistemic, 'evidenced');
    assert.equal(okItem.after.epistemic, 'evidenced');
    assert.equal(okItem.target.path, 'src/pricing.ts');
    assert.equal(okItem.target.line, 1);
    assert.match(okItem.sourceLabel, /src\/pricing\.ts:1/);
    assert.ok(!okItem.title.includes('CANARY_PERM_ROW_TEXT'));
    assert.ok(!okItem.sourceLabel.includes('QA-pricing-1'));
  }

  // Non-revoked control: full verbatim manual proof rendering remains intact when no revocation is active.
  const controlRow = {
    key: 'row-permitted',
    kind: 'task',
    requirementId: 'REQ-OK',
    text: 'Pricing discount preserved',
    ids: [pricingNode.id],
  };
  const controlProofs = {
    [proofKey(controlRow, null)]: recordProof(model, controlRow, null, {
      mode: 'change',
      author: 'Reviewer',
      reference: 'QA-pricing-1',
      steps: 'run pricing check',
      before: '100',
      actual: '90',
      expected: '90',
    }),
  };
  const controlReview = { results: {}, findings: {}, viewed: [], confirm: false, proofs: controlProofs };
  const controlAdv = assess(model, [controlRow], controlReview, findings(model, { lang: 'en' }), { lang: 'en' });
  const controlOv = buildRiskOverview(model, [controlRow], controlReview, controlAdv, { lang: 'en' });
  const controlBs = buildBusinessSummary(model, [controlRow], controlReview, controlAdv, controlOv, { lang: 'en' });
  const controlItem = controlBs.behaviors.find((b) => b.statedReq?.text === 'Pricing discount preserved');
  assert.ok(controlItem, 'Non-revoked control proof must preserve statedReq verbatim');
  assert.equal(controlItem.before.epistemic, 'evidenced');
  assert.equal(controlItem.after.epistemic, 'evidenced');
  assert.equal(controlItem.epistemic, 'evidenced');
  assert.match(controlItem.before.text, /100/);
  assert.match(controlItem.after.text, /90/);
  assert.match(controlItem.sourceLabel, /QA-pricing-1/);
  assert.equal(controlItem.target.path, 'src/pricing.ts');
  assert.equal(controlItem.target.line, 1);
});

test('AC3/AC4: large PR with 7 blockers and all 3 summary groups keeps pinned blocker bar and Top 2 default + 1-click expand', () => {
  const before = new Map();
  const after = new Map();
  for (let i = 1; i <= 22; i++) {
    const k = `src/m/mod-${String(i).padStart(2, '0')}.ts`;
    before.set(k, `export function fn${i}(x: number) { return x; }\n`);
    after.set(k, `export function fn${i}(x: number) { return x > 0 ? x : 0; }\n`);
  }
  before.set('src/core/entry.ts', 'import { fn01 } from "../m/mod-01";\nexport function run(x: number) { return fn01(x); }\n');
  after.set('src/core/entry.ts', 'import { fn01 } from "../m/mod-01";\nexport function run(x: number) { return (fn01(x); }\n');

  const model = analyze(before, after, {
    repo: 'acme/large-702',
    pr: '712',
    base: 'main',
    head: 'feat/large',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Large PR',
    skipped: ['infra/main.tf'],
    checks: Array.from({ length: 6 }, (_, i) => ({
      name: `suite-${i + 1}`,
      status: 'failed',
      path: `src/m/mod-0${i + 1}.ts`,
      line: 1,
    })),
    github: {
      provider: 'github_public',
      headSha: HEAD_SHA,
      incompleteReasons: [],
      ci: { headSha: HEAD_SHA, rollup: 'failed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
      context: {
        missingIssue: false,
        issues: [],
        conflicts: [],
        cappedRefs: ['#901', '#902'],
        requirements: [
          {
            id: 'REQ-10',
            origin: 'explicit',
            text: 'Keep fallback non-negative',
            source: { kind: 'pr', ref: 'pr:712', displayRef: 'PR #712' },
          },
        ],
        unmentionedChanges: [{ nodeId: 'src/m/mod-01.ts::fn1', name: 'fn1', path: 'src/m/mod-01.ts', line: 1, side: 'current' }],
      },
    },
  });
  const rows = checklist(model, '');
  const review = { results: {}, findings: {}, viewed: [], confirm: false };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
  const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang: 'en' });

  assert.equal(ov.totalBlockers, 7);
  assert.ok(bs.behaviors.length >= 3);
  assert.ok(bs.questions.length >= 2);
  assert.equal(getSummaryTabItems(bs, 'behavior', false).length, 2);
  assert.equal(getSummaryTabItems(bs, 'behavior', true).length, bs.behaviors.length);

  const html = renderBusinessSummary(bs, ov, { tab: 'behavior', expanded: false, lang: 'en' });
  assert.match(html, /id="bsum-blocker-bar"/);
  assert.match(html, /id="bsum-view-top-blocker"/);
  assert.match(html, /id="bsum-jump-blockers"/);
  assert.match(html, /Show all \(/);
});

test('AC2/AC5: missing/conflict/cappedRefs and zero-signals-but-incomplete never imply safe', () => {
  const model = analyze(
    new Map([['src/ok.ts', 'export const ok = 1;\n']]),
    new Map([['src/ok.ts', 'export const ok = 2;\n']]),
    {
      repo: 'acme/zero-inc',
      pr: '721',
      base: 'main',
      head: 'feat/inc',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Zero signals incomplete',
      skipped: ['db/schema.sql'],
      github: {
        provider: 'github_public',
        headSha: HEAD_SHA,
        incompleteReasons: [],
        ci: { headSha: HEAD_SHA, rollup: 'pending', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
        context: { missingIssue: true, issues: [], conflicts: [], cappedRefs: ['#55'], requirements: [], unmentionedChanges: [] },
      },
    },
  );
  const rows = checklist(model, '');
  const review = { results: {}, findings: {}, viewed: [], confirm: false };
  const adv = assess(model, rows, review, findings(model, { lang: 'en' }), { lang: 'en' });
  const ov = buildRiskOverview(model, rows, review, adv, { lang: 'en' });
  const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang: 'en' });

  assert.equal(bs.zeroSignalsButIncomplete, true);
  const html = renderBusinessSummary(bs, ov, { tab: 'questions', expanded: true, lang: 'en' });
  assert.match(html, /PR is NOT verified safe/);
  assert.match(html, /cappedRefs/);
  assert.doesNotMatch(html, /All clear|Safe to merge|Ready to approve/i);
});

test('AC6: HEAD changed marks old-HEAD items stale, separates Stale: N, labels View old snapshot, and filters revoked old path', () => {
  const model = analyze(
    new Map([
      ['src/billing.ts', 'export function bill(x: number) { return x; }\n'],
      ['src/secret-old.ts', 'export function oldSecret() { return "CANARY_OLD_BSUM_702"; }\n'],
    ]),
    new Map([
      ['src/billing.ts', 'export function bill(x: number) { return (x; }\n'],
      ['src/secret-old.ts', 'export function oldSecret() { return ("CANARY_OLD_BSUM_702"; }\n'],
    ]),
    {
      repo: 'acme/drift-702',
      pr: '730',
      base: 'main',
      head: 'feat/drift',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'HEAD drift',
    },
  );
  const rows = checklist(model, '');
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
  const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang: 'en' });

  assert.equal(bs.headChanged, true);
  assert.equal(bs.counts.evidenced, 0);
  assert.ok(bs.counts.stale >= 1);
  const html = renderBusinessSummary(bs, ov, { tab: 'behavior', expanded: true, lang: 'en' });
  assert.match(html, /\[STALE · OLD HEAD\]/);
  assert.match(html, /View old snapshot/);
  assert.ok(!JSON.stringify(bs).includes('CANARY_OLD_BSUM_702'));
  assert.ok(!JSON.stringify(bs).includes('src/secret-old.ts'));
  assert.ok(!html.includes('CANARY_OLD_BSUM_702'));
});

test('AC6 one-sided revocation (Before revoked / After kept & After revoked / Before kept) in EN and VI: 0 canary & valid surviving target', () => {
  const canaries = [
    'CANARY_BEFORE_TITLE_911',
    'CANARY_BEFORE_BODY_912',
    'CANARY_AFTER_TITLE_913',
    'CANARY_AFTER_BODY_914',
    'src/canary-vault.ts',
    'vaultFee',
  ];
  const model = analyze(
    new Map([
      ['src/pricing.ts', 'export function calc(x: number) { return x; }\n'],
      ['src/canary-vault.ts', 'export function vaultFee(x: number) { return x; }\n'],
    ]),
    new Map([
      ['src/pricing.ts', 'export function calc(x: number) { return x * 0.95; }\n'],
      ['src/canary-vault.ts', 'export function vaultFee(x: number) { return x * 0.5; }\n'],
    ]),
    {
      repo: 'acme/one-sided',
      pr: '740',
      base: 'main',
      head: 'feat/one-side',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'One sided revocation test',
      demo: true,
      task: '- CANARY_BEFORE_TITLE_911 vaultFee [calc]\n- CANARY_AFTER_TITLE_913 vaultFee [calc]',
      sampleCases: [
        {
          id: 'c-before-rev',
          requirementId: 'REQ-01',
          testId: 't-1',
          input: '1',
          mode: 'change',
          expected: '95',
          path: 'src/pricing.ts',
          line: 1,
          base: { runId: 'b1', observed: 'CANARY_BEFORE_BODY_912' },
          head: { runId: 'h1', observed: '95' },
          baseSources: [{ kind: 'test_case', snapshot: 'base', directBehaviorProof: true, path: 'src/canary-vault.ts', line: 1, displayRef: 'vaultFee' }],
          headSources: [{ kind: 'test_case', snapshot: 'head', directBehaviorProof: true, path: 'src/pricing.ts', line: 1, displayRef: 'src/pricing.ts:1', titleSegment: 'Pricing HEAD proof' }],
        },
        {
          id: 'c-after-rev',
          requirementId: 'REQ-02',
          testId: 't-2',
          input: '2',
          mode: 'change',
          expected: '100',
          path: 'src/pricing.ts',
          line: 1,
          base: { runId: 'b2', observed: '100' },
          head: { runId: 'h2', observed: 'CANARY_AFTER_BODY_914' },
          baseSources: [{ kind: 'test_case', snapshot: 'base', directBehaviorProof: true, path: 'src/pricing.ts', line: 1, displayRef: 'src/pricing.ts:1', titleSegment: 'Pricing base proof' }],
          headSources: [{ kind: 'test_case', snapshot: 'head', directBehaviorProof: true, path: 'src/canary-vault.ts', line: 1, displayRef: 'vaultFee' }],
        },
      ],
    },
  );
  const rows = checklist(model, model.metadata.task);
  const review = {
    results: {},
    findings: {},
    viewed: [],
    confirm: false,
    fixture: true,
    task: model.metadata.task,
    revokedScope: { revokedPaths: ['src/canary-vault.ts'] },
  };

  for (const lang of ['en', 'vi']) {
    const adv = assess(model, rows, review, findings(model, { lang }), { lang });
    const ov = buildRiskOverview(model, rows, review, adv, { lang });
    const bs = buildBusinessSummary(model, rows, review, adv, ov, { lang });
    const caseBehs = bs.behaviors.filter((b) => b.id.startsWith('beh-case:'));
    assert.equal(caseBehs.length, 2);

    const beforeRev = caseBehs.find((b) => b.sideRevoked.before && !b.sideRevoked.after);
    const afterRev = caseBehs.find((b) => !b.sideRevoked.before && b.sideRevoked.after);
    assert.ok(beforeRev && afterRev, `[${lang}] Expected both before-revoked and after-revoked items`);

    assert.equal(beforeRev.before.epistemic, 'missing_data');
    assert.equal(beforeRev.after.epistemic, 'evidenced');
    assert.equal(beforeRev.epistemic, 'missing_data');
    assert.equal(beforeRev.target.path, 'src/pricing.ts');

    assert.equal(afterRev.before.epistemic, 'evidenced');
    assert.equal(afterRev.after.epistemic, 'missing_data');
    assert.equal(afterRev.epistemic, 'missing_data');
    assert.equal(afterRev.target.path, 'src/pricing.ts');

    const json = JSON.stringify(bs);
    const html = renderBusinessSummary(bs, ov, { tab: 'behavior', expanded: true, lang });
    for (const c of canaries) {
      assert.ok(!json.includes(c), `[${lang}] Canary leaked in JSON: ${c}`);
      assert.ok(!html.includes(c), `[${lang}] Canary leaked in HTML: ${c}`);
    }
  }
});

test('AC2/AC6: flow A->B->C losing B creates NO A->C edge; control case with real direct edge A->C preserves A->C with 0 canary', () => {
  const nodeA = { id: 'src/a.ts::fnA', name: 'fnA', path: 'src/a.ts', current: { line: 1 } };
  const nodeB = { id: 'src/canary-vault.ts::fnB', name: 'CANARY_NODE_B_554', path: 'src/canary-vault.ts', current: { line: 1 } };
  const nodeC = { id: 'src/c.ts::fnC', name: 'fnC', path: 'src/c.ts', current: { line: 1 } };
  const nodesById = new Map([
    [nodeA.id, nodeA],
    [nodeB.id, nodeB],
    [nodeC.id, nodeC],
  ]);
  const fileIndexByPath = new Map([
    ['src/a.ts', 0],
    ['src/canary-vault.ts', 1],
    ['src/c.ts', 2],
  ]);
  const imp = { id: nodeA.id, test: false, current: [nodeA.id, nodeB.id, nodeC.id] };

  // Without direct edge (A, C)
  const modelNoDirect = {
    edges: [
      { from: nodeA.id, to: nodeB.id, kind: 'call', state: 'same', current: [{ line: 1 }] },
      { from: nodeB.id, to: nodeC.id, kind: 'call', state: 'same', current: [{ line: 1 }] },
    ],
    contextMeta: { edgeSiteViaPaths: { current: [] } },
  };
  const scopeCtx = createRevocationContext(modelNoDirect, { revokedScope: { revokedPaths: ['src/canary-vault.ts'] } });
  const resNoDirect = evaluateImpactFlow(imp, modelNoDirect, nodesById, fileIndexByPath, scopeCtx, { lang: 'en' });
  assert.equal(resNoDirect.dropped, false);
  assert.equal(resNoDirect.item.chainInterrupted, true);
  assert.equal(resNoDirect.item.edgesOut.length, 0, 'Must NOT fabricate direct edge A -> C');
  assert.equal(resNoDirect.item.segments.length, 2);
  assert.equal(resNoDirect.item.epistemic, 'missing_data');
  assert.ok(!JSON.stringify(resNoDirect.item).includes('CANARY_NODE_B_554'));
  assert.ok(!JSON.stringify(resNoDirect.item).includes('src/canary-vault.ts'));

  // Control case: real permitted direct edge (A, C) exists in model.edges
  const modelWithDirect = {
    edges: [
      { from: nodeA.id, to: nodeB.id, kind: 'call', state: 'same', current: [{ line: 1 }] },
      { from: nodeB.id, to: nodeC.id, kind: 'call', state: 'same', current: [{ line: 1 }] },
      { from: nodeA.id, to: nodeC.id, kind: 'call', state: 'same', current: [{ line: 2 }] },
    ],
    contextMeta: { edgeSiteViaPaths: { current: [] } },
  };
  const resDirect = evaluateImpactFlow(imp, modelWithDirect, nodesById, fileIndexByPath, scopeCtx, { lang: 'en' });
  assert.equal(resDirect.item.chainInterrupted, false);
  assert.deepEqual(resDirect.item.edgesOut.map((e) => `${e.from}->${e.to}`), [`${nodeA.id}->${nodeC.id}`]);
  assert.ok(!JSON.stringify(resDirect.item).includes('CANARY_NODE_B_554'));
  assert.ok(!JSON.stringify(resDirect.item).includes('src/canary-vault.ts'));
});

test('AC6/AC7: partial revoke conflict downgrade, full revoke neutral card, and 3-source regression (Public PR, Local Git, Private GitHub)', async () => {
  // 1. Public GitHub PR (mocked fetcher)
  const baseRepo = 'acme/pub';
  const pubRes = await loadPublicGitHubPr(`https://github.com/${baseRepo}/pull/10`, {
    fetcher: async (url) => {
      const u = String(url);
      if (u.endsWith(`/repos/${baseRepo}/pulls/10`)) {
        return jsonResp({
          number: 10,
          title: 'Public PR DF-702',
          body: '## Requirements\n- Keep public contract stable',
          state: 'open',
          html_url: `https://github.com/${baseRepo}/pull/10`,
          base: { ref: 'main', sha: BASE_SHA, repo: { full_name: baseRepo, owner: { login: 'acme' } } },
          head: { ref: 'feat', sha: HEAD_SHA, repo: { full_name: baseRepo, owner: { login: 'acme' } } },
          changed_files: 1,
        });
      }
      if (u.includes(`/repos/${baseRepo}/compare/`)) {
        return jsonResp({ merge_base_commit: { sha: MERGE_BASE_SHA }, behind_by: 0 });
      }
      if (u.includes(`/repos/${baseRepo}/pulls/10/files`)) {
        return jsonResp([{ filename: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }]);
      }
      if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${MERGE_BASE_SHA}/`)) {
        return rawResp('export const a = 1;\n');
      }
      if (u.startsWith(`https://raw.githubusercontent.com/${baseRepo}/${HEAD_SHA}/`)) {
        return rawResp('export const a = 2;\n');
      }
      if (u.includes('/check-runs')) return jsonResp({ total_count: 0, check_runs: [] });
      if (u.includes('/statuses')) return jsonResp([]);
      if (u.includes('/comments')) return jsonResp([]);
      return jsonResp({}, 404);
    },
    runAnalyze: (prep) => analyze(new Map(prep.beforeEntries), new Map(prep.afterEntries), prep.metadata),
  });
  const pubBs = buildBusinessSummary(pubRes.model, checklist(pubRes.model, pubRes.model.metadata?.task || ''), { results: {}, findings: {} }, null, null, { lang: 'en' });
  assert.ok(pubBs.behaviors.length > 0 || pubBs.questions.length > 0);

  // 2. Local Git (standalone temp repo)
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'difffox-df702-lg-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test User');
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src/calc.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
    git('add', '.');
    git('commit', '-m', 'init');
    fs.writeFileSync(path.join(tmpRepo, 'src/calc.ts'), 'export function add(a: number, b: number) { return a + b + 1; }\n');

    const reg = createLocalRepoRegistry([tmpRepo]);
    const repoEntry = reg.get(reg.listPublic()[0].repoId);
    const repoInfo = await inspectLocalRepo(repoEntry);
    const lgModel = await loadLocalGitReview(repoEntry, {
      scopeMode: 'working',
      baseRef: repoInfo.defaultBranch || 'main',
    });
    const lgBs = buildBusinessSummary(lgModel, checklist(lgModel, lgModel.metadata?.task || ''), { results: {}, findings: {} }, null, null, { lang: 'en' });
    assert.ok(Array.isArray(lgBs.behaviors) && Array.isArray(lgBs.questions));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 3. Private GitHub fixture (partial conflict downgrade + full revoke 0 canary)
  const fx = createDefaultPrivateFixtureState();
  const privModel = analyze(
    new Map([['src/priv.ts', 'export const x = 1;\n']]),
    new Map([['src/priv.ts', 'export const x = 2;\n']]),
    {
      repo: fx.repo || 'acme/priv',
      pr: '604',
      base: 'main',
      head: 'feat/priv',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'CANARY_PRIV_FULL_702',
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
        context: {
          issues: [{ key: '410', ref: 'issue:410', displayRef: 'Issue #410 (CANARY_ISS_702)', status: 'ok', title: 'CANARY_ISS_702', body: '' }],
          conflicts: [
            {
              key: 'cf-1',
              id: 'cf-1',
              left: { ref: 'issue:410', key: '410', displayRef: 'Issue #410 (CANARY_ISS_702)', excerpt: 'CANARY_ISS_702' },
              right: { ref: 'pr:604', displayRef: 'PR #604', path: 'src/priv.ts', line: 1, excerpt: 'x = 2' },
            },
          ],
          requirements: [],
          unmentionedChanges: [],
        },
        ci: { headSha: HEAD_SHA, rollup: 'passed', checkRuns: [], statuses: [], incompleteReasons: [], unverifiedReruns: [] },
      },
    },
  );
  const privReview = {
    results: { 'r-1': { status: 'fail', note: 'CANARY_NOTE_702' } },
    privateAuthState: { status: 'active', verifiedAt: Date.now(), authLeaseTtlMs: 300_000 },
  };
  // 3a. Conflict downgrade when one source in conflictAudit is revoked (0 canary)
  const cfPrivModel = structuredClone(privModel);
  cfPrivModel.metadata.github.context.issues[0].status = 'revoked';
  cfPrivModel.metadata.github.context.issues[0].httpStatus = 403;
  const cfDowngradedBs = buildBusinessSummary(cfPrivModel, [{ key: 'r-1', kind: 'task', requirementId: 'R1', text: 'Check', ids: [] }], privReview, null, null, { lang: 'en' });
  const cfQ = cfDowngradedBs.questions.find((q) => q.id.startsWith('q-conflict:'));
  assert.ok(cfQ, 'Expected surviving single-source downgraded conflict note');
  assert.equal(cfQ.isConflict, false);
  assert.equal(cfQ.epistemic, 'inference', '2-source conflict must downgrade when Issue #410 is revoked');
  assert.ok(!JSON.stringify(cfDowngradedBs).includes('CANARY_ISS_702'));

  // 3b. applyPrivatePartialRevocation strips revoked issue completely (0 canary)
  applyPrivatePartialRevocation(privModel, privReview, { issues: ['410'], ciChecks: true });
  const privRows = [{ key: 'r-1', kind: 'task', requirementId: 'R1', text: 'Check', ids: [] }];
  const privPartialBs = buildBusinessSummary(privModel, privRows, privReview, null, null, { lang: 'en' });
  assert.ok(!JSON.stringify(privPartialBs).includes('CANARY_ISS_702'));

  applyPrivateFullScrub(privModel, privReview, { kind: 'lease_expired', reason: 'auth_lease_expired' });
  const privFullBs = buildBusinessSummary(privModel, privRows, privReview, null, null, { lang: 'en' });
  assert.equal(privFullBs.fullRevoked, true);
  assert.equal(privFullBs.behaviors.length, 0);
  assert.equal(privFullBs.flows.length, 0);
  assert.equal(privFullBs.questions.length, 0);
  const fullHtml = renderBusinessSummary(privFullBs, null, { tab: 'behavior', lang: 'en' });
  for (const c of ['CANARY_PRIV_FULL_702', 'CANARY_ISS_702', 'CANARY_NOTE_702']) {
    assert.ok(!JSON.stringify(privFullBs).includes(c), `Full revoke JSON leaked ${c}`);
    assert.ok(!fullHtml.includes(c), `Full revoke HTML leaked ${c}`);
  }
});
