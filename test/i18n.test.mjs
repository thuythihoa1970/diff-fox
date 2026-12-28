import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { assess, findings } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { formatGitHubPrError, formatGitHubScopeLine } from '../src/github-pr.mjs';
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  loadLocale,
  normalizeLocale,
  saveLocale,
  t,
} from '../src/i18n.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { sessionKeys } from '../src/session.mjs';
import {
  createStartFlowController,
  formatDocumentTitle,
  formatSessionIdentity,
} from '../web/start-state.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    keys: () => [...map.keys()],
  };
}

const MERGE_BASE_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);

test('AC-8: fresh open defaults to English, html lang=en, zero network calls', () => {
  const emptyStore = createMemoryStorage();
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.equal(loadLocale(emptyStore), 'en');
  assert.equal(normalizeLocale('fr'), 'en');
  assert.equal(normalizeLocale(''), 'en');
  assert.equal(normalizeLocale('vi'), 'vi');

  // Built HTML defaults to <html lang="en">.
  const buildScript = readFileSync('scripts/build.mjs', 'utf8');
  assert.match(buildScript, /<html lang="en">/);
  if (existsSync('dist/index.html')) {
    assert.match(readFileSync('dist/index.html', 'utf8'), /^<!doctype html>\s*<html lang="en">/i);
  }

  assert.equal(formatDocumentTitle('start', null), 'Start · DiffFox');
  assert.equal(t('en', 'tab.github_pr'), 'Public GitHub PR');
  assert.equal(t('vi', 'tab.github_pr'), 'PR GitHub công khai');
});

test('AC-8: locale persistence is isolated from sessionKeys and falls back safely on corrupt/blocked storage', () => {
  const store = createMemoryStorage();
  saveLocale('vi', store);
  assert.equal(store.getItem(LOCALE_STORAGE_KEY), 'vi');
  assert.equal(loadLocale(store), 'vi');

  saveLocale('en', store);
  assert.equal(store.getItem(LOCALE_STORAGE_KEY), 'en');
  assert.equal(loadLocale(store), 'en');

  // Corrupt value falls back safely to 'en'.
  store.setItem(LOCALE_STORAGE_KEY, 'corrupt-value');
  assert.equal(loadLocale(store), 'en');

  // Throwing storage falls back safely to 'en' without crashing.
  const brokenStore = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(loadLocale(brokenStore), 'en');
  assert.equal(saveLocale('vi', brokenStore), 'vi');

  // Separate from per-PR sessionKeys.
  const model = analyze(new Map([['a.ts', 'export const a = 1;']]), new Map([['a.ts', 'export const a = 2;']]), {
    repo: 'org/app',
    pr: '1',
    base: 'main',
    head: 'feat',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Original Title',
  });
  const keys = sessionKeys(model);
  assert.notEqual(LOCALE_STORAGE_KEY, keys.active);
  assert.equal(keys.legacy.includes(LOCALE_STORAGE_KEY), false);
});

test('AC-8: mid-session EN<->VI switch preserves draft, pending load, identity, original content, and markdown translation', () => {
  const flow = createStartFlowController({ initialModel: null, lang: 'en' });
  flow.selectSourceTab('github_pr');
  flow.setSourceDraft('github_pr', { url: 'https://github.com/org/app/pull/482' });
  const tok = flow.beginLoad('github_pr', 'org/app #482');
  flow.failLoad(tok, formatGitHubPrError({ code: 'rate_limited', details: { status: 403 } }, 'en'), 'gh_rate_limited', {
    status: 403,
  });

  // Switch EN -> VI preserves tab, URL draft, and re-localizes error without refetch.
  const viState = flow.setLocale('vi');
  assert.equal(viState.lang, 'vi');
  assert.equal(viState.sourceTab, 'github_pr');
  assert.equal(viState.drafts.github_pr.url, 'https://github.com/org/app/pull/482');
  assert.match(viState.error.message, /giới hạn GitHub API/);

  // Starting a new load and switching locale must NOT cancel pendingLoad.
  const tok2 = flow.beginLoad('github_pr', 'org/app #482');
  const enAgain = flow.setLocale('en');
  assert.equal(flow.isCurrentLoad(tok2), true);
  assert.equal(enAgain.pendingLoad?.token, tok2);

  // Original PR title, repo, branches, SHAs, code, and reviewer notes remain verbatim in EN and VI.
  const model = analyze(
    new Map([['src/pricing.ts', 'export function total(x: number) { return x; }']]),
    new Map([['src/pricing.ts', 'export function total(x: number) { return x * 1.1; }']]),
    {
      repo: 'org-x/billing',
      pr: '482',
      base: 'main',
      head: 'feat/tax-calc',
      baseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Fix GST rounding for checkout',
      scope: 'github_public',
      github: {
        provider: 'github_public',
        isFork: true,
        mergeBaseSha: MERGE_BASE_SHA,
        baseTipSha: BASE_TIP_SHA_MOCK(),
        headSha: HEAD_SHA,
        baseAdvanced: true,
        behindBy: 3,
        expectedChangedFiles: 101,
        uniqueFileCount: 100,
        duplicateFileCount: 1,
        duplicatePaths: ['src/dup.ts'],
        missingFileCount: 1,
        extraFileCount: 0,
        fileCountMismatch: true,
        analyzedCount: 89,
        skippedCount: 10,
        unverifiedCount: 1,
        reverified: true,
        incompleteScope: true,
        incompleteReasons: ['duplicate_page_entries', 'file_count_mismatch', 'unverified_files'],
        coverage: {
          analyzed: [],
          skipped: [],
          unverified: [{ path: 'src/huge.ts', status: 'modified', reason: 'file_too_large' }],
        },
      },
    },
  );
  const rows = checklist(model, '[REQ-01] Keep total consistent [total]');
  const review = {
    task: '[REQ-01] Keep total consistent [total]',
    viewed: [],
    results: {},
    findings: {},
    notes: [{ location: 'src/pricing.ts:1', text: 'Reviewer note stays verbatim!' }],
    proofs: {},
    shareNotes: true,
  };

  assert.equal(formatSessionIdentity(model, null, 'en').sourceTag, '[PUBLIC GITHUB PR]');
  assert.equal(formatSessionIdentity(model, null, 'vi').sourceTag, '[PR GITHUB CÔNG KHAI]');
  assert.equal(formatGitHubScopeLine(model.metadata.github, 'en'), '101 files · 89 analyzed · 10 skipped · 1 unverified · 1 missing');
  assert.equal(formatGitHubScopeLine(model.metadata.github, 'vi'), '101 tệp · 89 đã phân tích · 10 bỏ qua · 1 chưa xác minh · thiếu 1 tệp');

  const mdEn = markdown(model, rows, review, 'comment', '', findings(model, { lang: 'en' }), { lang: 'en' });
  const mdVi = markdown(model, rows, review, 'comment', '', findings(model, { lang: 'vi' }), { lang: 'vi' });
  assert.match(mdEn, /## Comment · Fix GST rounding for checkout/);
  assert.match(mdEn, /org-x\/billing #482/);
  assert.match(mdEn, /Reviewer note stays verbatim!/);
  assert.match(mdEn, /1 unverified · 1 missing/);
  assert.match(mdVi, /## Bình luận · Fix GST rounding for checkout/);
  assert.match(mdVi, /org-x\/billing #482/);
  assert.match(mdVi, /Reviewer note stays verbatim!/);
  assert.match(mdVi, /1 chưa xác minh · thiếu 1 tệp/);
});

function BASE_TIP_SHA_MOCK() {
  return '5'.repeat(40);
}

test('AC-8: graph viewport preservation and zero-network language switch wiring', () => {
  const graphJs = readFileSync('web/graph.js', 'utf8');
  assert.match(graphJs, /export function getViewport\(\)/);
  assert.match(graphJs, /export function setViewport\(/);
  assert.match(graphJs, /setViewport\(opts\?\.viewport\)/);

  const mainJs = readFileSync('web/main.js', 'utf8');
  const switchFnMatch = mainJs.match(/function switchLanguage\(nextLang\)[\s\S]*?\nfunction showStartHelp/);
  assert.ok(switchFnMatch, 'switchLanguage function must exist');
  const body = switchFnMatch[0];
  assert.match(body, /const vp = getViewport\(\)/);
  assert.match(body, /render\(\{ viewport: vp, expanded: isExpanded, scopeOpen \}\)/);
  assert.equal(body.includes('fetch('), false, 'switchLanguage must make zero network calls');
  assert.equal(body.includes('loadPublicGitHubPr'), false, 'switchLanguage must not reload PR');
  assert.equal(body.includes('terminateWorker'), false, 'switchLanguage must not kill Worker');
});

test('AC-5: core advice and markdown default to VI when lang is omitted for v0.5 backward compatibility', () => {
  const model = analyze(new Map([['a.ts', 'export const a = 1;']]), new Map([['a.ts', 'export const a = 2;']]), {
    repo: 'org/legacy',
    base: 'main',
    head: 'feat',
    baseSha: MERGE_BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Legacy check',
  });
  const rows = checklist(model, 'Check [a]');
  const review = { task: 'Check [a]', viewed: [], results: {}, findings: {}, notes: [], proofs: {} };
  const verdictDefault = assess(model, rows, review);
  assert.equal(verdictDefault.label, 'Cần kiểm tra thêm');
  const mdDefault = markdown(model, rows, review, 'comment');
  assert.match(mdDefault, /### Khuyến nghị của DiffFox/);
});
