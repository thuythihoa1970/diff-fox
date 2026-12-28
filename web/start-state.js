import { validateEvidence } from '../src/evidence.mjs';
import { formatGitHubPrError } from '../src/github-pr.mjs';
import { DEFAULT_LOCALE, formatLocalGitError, normalizeLocale, t } from '../src/i18n.mjs';
import { importSession } from '../src/session.mjs';

export const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const CLI_COMMAND_SNIPPET = `npm ci
node bin/difffox.mjs --repo ../project \\
  --base main --head HEAD \\
  --task task.md --out review.html`;

export const DATA_GUARANTEES = Object.freeze([
  t('en', 'guarantee.1'),
  t('en', 'guarantee.2'),
  t('en', 'guarantee.3'),
  t('en', 'guarantee.4'),
]);

export function getDataGuarantees(lang = DEFAULT_LOCALE) {
  return [
    t(lang, 'guarantee.1'),
    t(lang, 'guarantee.2'),
    t(lang, 'guarantee.3'),
    t(lang, 'guarantee.4'),
  ];
}

export const START_GUIDE_STEPS = Object.freeze([
  { step: '1', title: t('en', 'guide.1.title'), detail: t('en', 'guide.1.detail') },
  { step: '2', title: t('en', 'guide.2.title'), detail: t('en', 'guide.2.detail') },
  { step: '3', title: t('en', 'guide.3.title'), detail: t('en', 'guide.3.detail') },
]);

export function getStartGuideSteps(lang = DEFAULT_LOCALE, { hasSample = true, smallReport = false } = {}) {
  const step1 = hasSample
    ? { step: '1', title: t(lang, 'guide.1.title'), detail: t(lang, 'guide.1.detail') }
    : {
        step: '1',
        title: t(lang, 'guide.1.titleCli'),
        detail: t(lang, smallReport ? 'guide.1.detailCliNoWorker' : 'guide.1.detailCliWorker'),
      };
  return [
    step1,
    { step: '2', title: t(lang, 'guide.2.title'), detail: t(lang, 'guide.2.detail') },
    { step: '3', title: t(lang, 'guide.3.title'), detail: t(lang, 'guide.3.detail') },
  ];
}

const SOURCE_DEFS = Object.freeze([
  Object.freeze({ id: 'git_local', available: true, group: 'ready' }),
  Object.freeze({ id: 'github_private', available: true, group: 'ready' }),
  Object.freeze({ id: 'github_pr', available: true, group: 'ready', requiresWorker: true }),
  Object.freeze({ id: 'sample', available: true, group: 'ready' }),
  Object.freeze({ id: 'json', available: true, group: 'ready' }),
  Object.freeze({ id: 'cli', available: true, group: 'ready' }),
  Object.freeze({ id: 'paste', available: true, group: 'ready', requiresWorker: true }),
  Object.freeze({ id: 'folders', available: true, group: 'ready', requiresWorker: true }),
]);

export function getSourceCatalog(lang = DEFAULT_LOCALE, { hasSample = true } = {}) {
  return SOURCE_DEFS.map((def) => ({
    ...def,
    badge: t(lang, `src.${def.id}.badge`),
    title: t(lang, `src.${def.id}.title`),
    description: t(lang, `src.${def.id}.desc`),
    ...(def.id === 'git_local'
      ? { reason: t(lang, hasSample ? 'src.git_local.reasonSample' : 'src.git_local.reasonNoSample') }
      : {}),
  }));
}

export const SOURCE_CATALOG = Object.freeze(getSourceCatalog(DEFAULT_LOCALE));

export function resolveInitialView(initialModel) {
  return initialModel?.metadata?.demo === true ? 'start' : 'review';
}

export function getAvailableSources({ hasSample = false, smallReport = false, lang = DEFAULT_LOCALE } = {}) {
  return getSourceCatalog(lang, { hasSample }).filter((item) => {
    if (!item.available) return false;
    if (item.id === 'sample' && !hasSample) return false;
    if (item.requiresWorker && smallReport) return false;
    return true;
  });
}

function resolveSourceTag(meta, importMeta, lang) {
  if (meta.demo) return t(lang, 'sourceTag.sample');
  if (meta.localGit?.provider === 'local_git' || meta.scope === 'local_git') {
    return t(lang, 'sourceTag.localGit');
  }
  if (meta.github?.provider === 'github_private' || meta.scope === 'github_private') {
    return t(lang, 'sourceTag.githubPrivate');
  }
  if (meta.github?.provider === 'github_public' || meta.scope === 'github_public') {
    return t(lang, 'sourceTag.githubPublic');
  }
  if (meta.scope === 'paste') return t(lang, 'sourceTag.paste');
  if (meta.scope === 'folders') return t(lang, 'sourceTag.folders');
  if (importMeta?.mode === 'readOnlyHistory') return t(lang, 'sourceTag.readOnlyHistory');
  if (SHA_RE.test(meta.baseSha || '') && SHA_RE.test(meta.headSha || '')) return t(lang, 'sourceTag.gitReport');
  return t(lang, 'sourceTag.localReport');
}

// Build a grayscale-safe 5-field session identity. Short SHAs are display-only.
export function formatSessionIdentity(report, importMeta = null, lang = DEFAULT_LOCALE) {
  const meta = report?.metadata || {};
  const gh = meta.github || null;
  const sourceTag = resolveSourceTag(meta, importMeta, lang);
  const repo = typeof meta.repo === 'string' && meta.repo.trim() ? meta.repo.trim() : t(lang, 'common.unknownRepo');
  const dir = typeof meta.dir === 'string' && meta.dir.trim() ? meta.dir.trim() : '';
  const prRaw = meta.pr != null ? String(meta.pr).trim().replace(/^#/, '') : '';
  const pr = prRaw ? `#${prRaw}` : '';
  const prLabel = pr || t(lang, 'common.noPrNumber');
  const head = typeof meta.head === 'string' && meta.head.trim() ? meta.head.trim() : 'head';
  const base = typeof meta.base === 'string' && meta.base.trim() ? meta.base.trim() : 'base';
  const forkPrefix = gh?.isFork ? `${t(lang, 'ghScope.forkTag')} ` : '';
  const branchPair = `${forkPrefix}${head} → ${base}`;
  const fullBaseSha = typeof (gh?.mergeBaseSha || meta.baseSha) === 'string'
    ? (gh?.mergeBaseSha || meta.baseSha).trim()
    : '';
  const fullHeadSha = typeof (gh?.headSha || meta.headSha) === 'string'
    ? (gh?.headSha || meta.headSha).trim()
    : '';
  const baseTipSha = typeof gh?.baseTipSha === 'string' ? gh.baseTipSha.trim() : '';
  const hasGitSha = SHA_RE.test(fullBaseSha) && SHA_RE.test(fullHeadSha);
  const baseShort = hasGitSha ? fullBaseSha.slice(0, 8) : '';
  const headShort = hasGitSha ? fullHeadSha.slice(0, 8) : '';
  const shaDisplay = hasGitSha ? `${baseShort}..${headShort}` : t(lang, 'common.noGitSha');
  let shaTitle;
  if (!hasGitSha) {
    shaTitle = t(lang, 'common.noGitShaTitle');
  } else if (gh) {
    shaTitle = `merge-base: ${fullBaseSha} / HEAD: ${fullHeadSha}`;
    if (gh.baseAdvanced && baseTipSha) {
      shaTitle += ` / base tip: ${baseTipSha} (+${gh.behindBy || 0})`;
    }
  } else {
    shaTitle = `base: ${fullBaseSha} / head: ${fullHeadSha}`;
  }
  const repoDisplay = dir ? `${repo} [${dir}]` : repo;
  const fields = [sourceTag, repoDisplay, prLabel, branchPair, shaDisplay];

  return {
    sourceTag,
    repo,
    dir,
    repoDisplay,
    pr,
    prLabel,
    head,
    base,
    branchPair,
    isFork: Boolean(gh?.isFork),
    hasGitSha,
    baseSha: fullBaseSha,
    headSha: fullHeadSha,
    baseTipSha,
    baseShort,
    headShort,
    shaDisplay,
    shaTitle,
    fields,
    summaryLine: fields.join(' · '),
  };
}

export function formatDocumentTitle(view, report, importMeta = null, lang = DEFAULT_LOCALE) {
  if (!report) return t(lang, 'title.start');
  const id = formatSessionIdentity(report, importMeta, lang);
  const isDemo = report.metadata?.demo === true;
  const shortContext = isDemo
    ? `${id.sourceTag} ${id.repo}${id.pr ? ' ' + id.pr : ''}`
    : `${id.repo}${id.pr ? ' ' + id.pr : ''}${id.dir ? ' [' + id.dir + ']' : ''} (${id.hasGitSha ? id.shaDisplay : t(lang, 'common.local')})`;

  if (view === 'start') {
    return t(lang, 'title.switchSource', { context: shortContext });
  }
  const title = typeof report.metadata?.title === 'string' && report.metadata.title.trim()
    ? report.metadata.title.trim()
    : 'DiffFox';
  return t(lang, 'title.review', { context: shortContext, title });
}

function buildEvidenceMismatchMessage(data, activeModel, lang) {
  const m = activeModel?.metadata || {};
  const reasons = [];
  if (data.repository !== m.repo) {
    reasons.push(`repo (${data.repository || 'empty'} ≠ ${m.repo || 'empty'})`);
  }
  if ((data.dir || '') !== (m.dir || '')) {
    reasons.push(`${lang === 'vi' ? 'thư mục' : 'dir'} (${data.dir || '.'} ≠ ${m.dir || '.'})`);
  }
  if (data.baseSha !== m.baseSha) {
    reasons.push(`base SHA (${String(data.baseSha || 'empty').slice(0, 8)} ≠ ${String(m.baseSha || 'empty').slice(0, 8)})`);
  }
  if (data.headSha !== m.headSha) {
    reasons.push(`head SHA (${String(data.headSha || 'empty').slice(0, 8)} ≠ ${String(m.headSha || 'empty').slice(0, 8)})`);
  }
  if (reasons.length) {
    return t(lang, 'jsonErr.ciMismatch', { reasons: reasons.join(', ') });
  }
  return null;
}

// Validate incoming JSON strictly without mutating the active session state.
export function validateIncomingJsonPayload(
  rawText,
  { activeModel = null, activeReview = null, hasActiveSession = false, hasSample = true, lang = DEFAULT_LOCALE } = {},
) {
  const recovery = t(lang, hasSample ? 'jsonErr.recoverySample' : 'jsonErr.recoveryCli');
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error(t(lang, 'jsonErr.emptyFile', { recovery }));
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(t(lang, 'jsonErr.invalidSyntax'));
  }

  if (parsed?.schema === 2 && parsed.scenarios) {
    if (!hasActiveSession || !activeModel) {
      throw new Error(t(lang, 'jsonErr.ciNoActive'));
    }
    const m = activeModel.metadata || {};
    if (!SHA_RE.test(m.baseSha || '') || !SHA_RE.test(m.headSha || '')) {
      throw new Error(t(lang, 'jsonErr.ciNoSha'));
    }
    const mismatch = buildEvidenceMismatchMessage(parsed, activeModel, lang);
    if (mismatch) {
      throw new Error(mismatch);
    }
    let validated;
    try {
      validated = validateEvidence(parsed, activeModel, activeReview?.task || m.task || '');
    } catch (err) {
      const detail = err?.message || 'Invalid CI data.';
      throw new Error(t(lang, 'jsonErr.ciInvalid', { detail }));
    }
    for (const old of activeReview?.evidence?.scenarios || []) {
      if (
        !validated.scenarios.some(
          (s) => s.id === old.id && s.requirementId === old.requirementId && s.testId === old.testId,
        )
      ) {
        throw new Error(t(lang, 'jsonErr.ciMissingScenario', { id: old.id }));
      }
    }
    return { kind: 'evidence', evidence: validated, raw: parsed };
  }

  let imported;
  try {
    imported = importSession(parsed);
  } catch (err) {
    const detail = err?.message || 'Invalid report JSON or forbidden fields.';
    throw new Error(t(lang, 'jsonErr.reportInvalid', { detail }));
  }
  const hasLocalGitContent = Boolean(
    imported.model.metadata?.localGit &&
      (imported.model.metadata.localGit.coverage?.unverified?.length ||
        imported.model.metadata.localGit.modeChanges?.length),
  );
  if (
    !imported.model.files?.length &&
    !imported.model.metadata?.skipped?.length &&
    !hasLocalGitContent
  ) {
    throw new Error(t(lang, 'jsonErr.emptyReport', { recovery }));
  }
  return { kind: 'report', raw: parsed, imported };
}

function emptyLocalGitDraft() {
  return {
    repoId: '',
    scopeMode: 'commits',
    baseRef: 'main',
    headRef: 'HEAD',
    direct: false,
    dir: '',
    includeUntracked: false,
  };
}

function emptyGithubPrivateDraft() {
  return { profileId: '', repo: '', prNumber: '' };
}

function emptyGithubDraft() {
  return { url: '' };
}

function emptyPasteDraft() {
  return { title: '', task: '', before: '', after: '' };
}

function emptyFoldersDraft() {
  return { title: '', task: '' };
}

const VALID_TABS = ['git_local', 'github_private', 'github_pr', 'json', 'cli', 'paste', 'folders'];
const WORKER_TABS = new Set(['github_pr', 'paste', 'folders']);

export function createStartFlowController({ initialModel = null, smallReport = false, lang = DEFAULT_LOCALE } = {}) {
  const initialView = resolveInitialView(initialModel);
  const hasSample = initialModel?.metadata?.demo === true;
  const state = {
    lang: normalizeLocale(lang),
    view: initialView,
    hasSample,
    hasActiveSession: false,
    activeModel: null,
    activeImportMeta: null,
    sourceTab: smallReport ? 'json' : 'git_local',
    drafts: {
      git_local: emptyLocalGitDraft(),
      github_private: emptyGithubPrivateDraft(),
      github_pr: emptyGithubDraft(),
      paste: emptyPasteDraft(),
      folders: emptyFoldersDraft(),
    },
    unavailableNotice: null,
    error: null,
    loadToken: 0,
    pendingLoad: null,
    smallReport: Boolean(smallReport),
  };

  const getUnavailableSource = (id) =>
    getSourceCatalog(state.lang, { hasSample: state.hasSample }).find(
      (item) => item.id === id && item.available === false,
    ) || null;

  const getWorkerNotice = (tab) => ({
    id: tab,
    kind: 'worker',
    badge: t(state.lang, 'src.workerNotice.badge'),
    title: t(state.lang, `src.workerNotice.title.${tab}`),
    message: t(state.lang, 'src.workerNotice.msg'),
    fallbackTab: 'json',
  });

  function resetDrafts() {
    state.drafts = {
      git_local: emptyLocalGitDraft(),
      github_private: emptyGithubPrivateDraft(),
      github_pr: emptyGithubDraft(),
      paste: emptyPasteDraft(),
      folders: emptyFoldersDraft(),
    };
  }

  function snapshot() {
    return {
      ...state,
      drafts: {
        git_local: { ...state.drafts.git_local },
        github_private: { ...state.drafts.github_private },
        github_pr: { ...state.drafts.github_pr },
        paste: { ...state.drafts.paste },
        folders: { ...state.drafts.folders },
      },
      pendingLoad: state.pendingLoad ? { ...state.pendingLoad } : null,
      unavailableNotice: state.unavailableNotice ? { ...state.unavailableNotice } : null,
      error: state.error ? { ...state.error } : null,
    };
  }

  function invalidatePendingLoad() {
    state.loadToken += 1;
    state.pendingLoad = null;
    return state.loadToken;
  }

  function isCurrentLoad(token) {
    return Boolean(state.pendingLoad && state.pendingLoad.token === token && token === state.loadToken);
  }

  // Switching locale preserves pending loads, drafts, and active session untouched.
  function setLocale(nextLang) {
    state.lang = normalizeLocale(nextLang);
    if (state.error?.code && state.error.code.startsWith('gh_')) {
      const ghCode = state.error.code.slice(3);
      state.error = {
        ...state.error,
        message: formatGitHubPrError({ code: ghCode, details: state.error.details || {} }, state.lang),
      };
    } else if (state.error?.code && state.error.code.startsWith('lg_')) {
      const lgCode = state.error.code.slice(3);
      state.error = {
        ...state.error,
        message: formatLocalGitError({ code: lgCode }, state.lang),
      };
    } else if (state.error?.code && state.error.code.startsWith('ghpriv_')) {
      const privCode = state.error.code.slice(7);
      const msgKey = `ghPriv.err.${privCode}`;
      const localized = t(state.lang, msgKey);
      state.error = {
        ...state.error,
        message: localized === msgKey ? t(state.lang, 'ghPriv.err.github_private_error') : localized,
      };
    }
    if (state.unavailableNotice) {
      if (state.unavailableNotice.kind === 'worker') {
        state.unavailableNotice = getWorkerNotice(state.unavailableNotice.id);
      } else {
        const refreshed = getUnavailableSource(state.unavailableNotice.id);
        if (refreshed) {
          state.unavailableNotice = {
            id: refreshed.id,
            badge: refreshed.badge,
            title: refreshed.title,
            message: refreshed.reason,
            fallbackTab: refreshed.fallbackTab || 'cli',
          };
        }
      }
    }
    return snapshot();
  }

  function setSourceDraft(kind, draft = {}) {
    if (kind === 'git_local') {
      const prev = state.drafts.git_local;
      state.drafts.git_local = {
        repoId: draft.repoId !== undefined ? String(draft.repoId || '') : prev.repoId,
        scopeMode: ['commits', 'staged', 'unstaged', 'working'].includes(draft.scopeMode)
          ? draft.scopeMode
          : prev.scopeMode,
        baseRef: draft.baseRef !== undefined ? String(draft.baseRef || '') : prev.baseRef,
        headRef: draft.headRef !== undefined ? String(draft.headRef || '') : prev.headRef,
        direct: draft.direct !== undefined ? Boolean(draft.direct) : prev.direct,
        dir: draft.dir !== undefined ? String(draft.dir || '') : prev.dir,
        includeUntracked:
          draft.includeUntracked !== undefined ? Boolean(draft.includeUntracked) : prev.includeUntracked,
      };
    } else if (kind === 'github_private') {
      const prev = state.drafts.github_private;
      state.drafts.github_private = {
        profileId: draft.profileId !== undefined ? String(draft.profileId || '') : prev.profileId,
        repo: draft.repo !== undefined ? String(draft.repo || '') : prev.repo,
        prNumber: draft.prNumber !== undefined ? String(draft.prNumber || '') : prev.prNumber,
      };
    } else if (kind === 'github_pr') {
      state.drafts.github_pr = { url: String(draft.url || '') };
    } else if (kind === 'paste') {
      state.drafts.paste = {
        title: String(draft.title || ''),
        task: String(draft.task || ''),
        before: String(draft.before || ''),
        after: String(draft.after || ''),
      };
    } else if (kind === 'folders') {
      state.drafts.folders = {
        title: String(draft.title || ''),
        task: String(draft.task || ''),
      };
    }
    return snapshot();
  }

  function clearError() {
    state.error = null;
    return snapshot();
  }

  function clearNotice() {
    state.unavailableNotice = null;
    return snapshot();
  }

  function cancelPendingLoad() {
    invalidatePendingLoad();
    state.error = null;
    resetDrafts();
    return snapshot();
  }

  function openStartScreen({ sourceTab } = {}) {
    state.view = 'start';
    state.error = null;
    state.unavailableNotice = null;
    resetDrafts();
    if (sourceTab && VALID_TABS.includes(sourceTab)) {
      if (state.smallReport && WORKER_TABS.has(sourceTab)) {
        state.sourceTab = 'json';
        state.unavailableNotice = getWorkerNotice(sourceTab);
      } else {
        state.sourceTab = sourceTab;
      }
    }
    return snapshot();
  }

  function selectSourceTab(tab) {
    invalidatePendingLoad();
    state.error = null;
    if (!VALID_TABS.includes(tab)) {
      return snapshot();
    }
    if (state.smallReport && WORKER_TABS.has(tab)) {
      resetDrafts();
      state.unavailableNotice = getWorkerNotice(tab);
      state.sourceTab = 'json';
      return snapshot();
    }
    if (tab !== state.sourceTab) {
      resetDrafts();
    }
    state.sourceTab = tab;
    state.unavailableNotice = null;
    return snapshot();
  }

  function inspectUnavailableSource(id) {
    const item = getUnavailableSource(id);
    if (!item) return snapshot();
    state.unavailableNotice = {
      id: item.id,
      badge: item.badge,
      title: item.title,
      message: item.reason,
      fallbackTab: item.fallbackTab || 'cli',
    };
    return snapshot();
  }

  function beginLoad(kind, label = '') {
    state.loadToken += 1;
    state.error = null;
    state.unavailableNotice = null;
    state.pendingLoad = {
      token: state.loadToken,
      kind,
      label,
    };
    return state.loadToken;
  }

  function commitLoadedSession(token, model, importMeta = null) {
    if (token !== null && !isCurrentLoad(token)) {
      return { committed: false, stale: true, state: snapshot() };
    }
    state.pendingLoad = null;
    state.activeModel = model;
    state.activeImportMeta = importMeta || null;
    state.hasActiveSession = true;
    state.view = 'review';
    state.error = null;
    state.unavailableNotice = null;
    resetDrafts();
    return { committed: true, stale: false, state: snapshot() };
  }

  function commitEvidenceAttached(token) {
    if (token !== null && !isCurrentLoad(token)) {
      return { committed: false, stale: true, state: snapshot() };
    }
    state.pendingLoad = null;
    state.view = 'review';
    state.error = null;
    state.unavailableNotice = null;
    resetDrafts();
    return { committed: true, stale: false, state: snapshot() };
  }

  function failLoad(token, message, code = 'load_error', details = null) {
    if (token !== null && !isCurrentLoad(token)) {
      return { applied: false, stale: true, state: snapshot() };
    }
    state.pendingLoad = null;
    state.error = {
      message: String(message || t(state.lang, 'ghErr.unknown')),
      code,
      ...(details ? { details } : {}),
    };
    return { applied: true, stale: false, state: snapshot() };
  }

  function cancelToActiveSession() {
    invalidatePendingLoad();
    state.error = null;
    state.unavailableNotice = null;
    resetDrafts();
    if (state.hasActiveSession) {
      state.view = 'review';
    }
    return snapshot();
  }

  function openSampleImmediately() {
    invalidatePendingLoad();
    if (!initialModel || !hasSample) {
      state.error = { message: t(state.lang, 'jsonErr.missingSample'), code: 'missing_sample' };
      return { committed: false, stale: false, state: snapshot() };
    }
    return commitLoadedSession(null, initialModel, null);
  }

  return {
    getState: snapshot,
    setLocale,
    openStartScreen,
    selectSourceTab,
    setSourceDraft,
    clearError,
    clearNotice,
    cancelPendingLoad,
    inspectUnavailableSource,
    beginLoad,
    isCurrentLoad,
    invalidatePendingLoad,
    commitLoadedSession,
    commitEvidenceAttached,
    failLoad,
    cancelToActiveSession,
    openSampleImmediately,
  };
}
