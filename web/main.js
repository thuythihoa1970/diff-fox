import {
  sessionKeys,
  portable,
  localReview,
  preserveIssues,
  restoreIssues,
  restoreNotes,
  describeExportPayload,
  importSession,
  mergeRevokedScope,
} from '../src/session.mjs';
import { dashboard, showEvidence, evidenceCode } from './evidence.js';
import { changeTask } from '../src/decisions.mjs';
import { validateEvidence, requirements, attachEvidence } from '../src/evidence.mjs';
import { configureAI, cancelAI, setAiLocked } from './ai.js';
import { createAgentUiController } from './agent-client.js';
import { openAgentModal } from './agent.js';
import { resolveCitationTarget } from './ai-state.js';
import { replaceAI, importReview } from '../src/ai.mjs';
import { banner, board } from './advice.js';
import { buildBusinessSummary } from '../src/business-summary.mjs';
import { renderBusinessSummary } from './business-summary.js';
import { buildFlowGroups } from '../src/flow-groups.mjs';
import { renderFlowGroups } from './flow-groups.js';
import { buildRiskOverview, createRevocationContext, isSourcePermitted } from '../src/risk-overview.mjs';
import { renderOldSnapshotBanner, renderRiskOverview } from './risk-overview.js';
import { assess, findings, commentFor } from '../src/advice.mjs';
import { coverage } from '../src/coverage.mjs';
import {
  GitHubPrError,
  describeGitHubPrFetchPlan,
  formatGitHubPrError,
  formatGitHubScopeLine,
  isGitHubScopeIncomplete,
  loadPublicGitHubPr,
  parseGitHubPrUrl,
} from '../src/github-pr.mjs';
import {
  captureConflictScope,
  formatConflictSourceLabel,
  getConflictDecisionOptions,
  reconcileConflictDecisions,
  recordConflictDecision,
  recordConflictNote,
} from '../src/github-context.mjs';
import {
  applyPrivateFullScrub,
  applyPrivatePartialRevocation,
  computeRepoHash,
  evaluatePrivateAuthLease,
  hydratePrivateProgress,
  isPrivateGitHubModel,
  privateProgressKey,
  purgePrivateStorage,
  serializePrivateProgress,
} from '../src/github-private-state.mjs';
import {
  PERIODIC_CHECK_INTERVAL_MS,
  PRIVATE_PAIR_COMMAND,
  createPrivateGitHubClient,
  createPrivateSyncBus,
  reconcilePrivateCheckOutcome,
  scrubPrivateOverlays,
} from './github-private-client.js';
import {
  formatLocalGitError,
  formatLocalGitScopeLine,
  formatLocationLabel,
  getLocalGitFreshness,
  isLocalGitFreshnessBlocked,
  isLocalGitScopeIncomplete,
  loadLocale,
  safeGetStorage,
  saveLocale,
  t,
} from '../src/i18n.mjs';
import {
  LOCAL_GIT_PAIR_COMMAND,
  LOCAL_GIT_SETUP_COMMAND,
  fetchLocalGitStatus,
  inspectLocalGitRepo,
  isSameOriginLoopback,
  loadLocalGitSession,
  verifyLocalGitSessionFreshness,
} from './local-git-client.js';
import { esc as h, $, ico, btn, ib, basename, getStates, logo } from './ui.js';
import { draw, bindStage, fit, zoom, getViewport } from './graph.js';
import { checklist, locationOf, markdown } from '../src/review.mjs';
import { fileDiff, sha256Hex16 } from '../src/shared.mjs';
import {
  MASKED_NAME,
  MASKED_NOTE,
  MASKED_PATH,
  REVOKED_LINE_SENTINEL,
  buildFlowContextIndex,
  captureReturnAnchor,
  clampScrollPosition,
  formatRowNoteState,
  isRectInsideContainer,
  renderFlowStatusHtml,
  resolveReturnTarget,
} from './flow-state.js';
import {
  CLI_COMMAND_SNIPPET,
  createStartFlowController,
  formatDocumentTitle,
  formatSessionIdentity,
  getAvailableSources,
  getDataGuarantees,
  getSourceCatalog,
  getStartGuideSteps,
  validateIncomingJsonPayload,
} from './start-state.js';

let currentLang = loadLocale(safeGetStorage);
document.documentElement.lang = currentLang;

let showAllCases = false,
  foldCases = false;
const initial = JSON.parse($('#model').textContent);
const smallReport = location.protocol === 'file:' && !$('#offline-engine');
const startFlow = createStartFlowController({ initialModel: initial, smallReport, lang: currentLang });
let model, meta, nodes, review, rows, key, mode, tab, panel, worker, toastTimer, temporary, observer;
let noteDraft = null,
  lastDialog = -1,
  returnAnchor = null,
  overviewFilter = 'priority',
  latestOverview = null,
  summaryTab = 'behavior',
  summaryExpanded = false,
  summaryCollapsed = false,
  latestSummary = null,
  flowGroupsTab = 'priority',
  flowGroupsExpanded = false,
  flowGroupsCollapsed = false,
  latestFlowGroups = null,
  fgReturnAnchor = null;
let activeFetchAbort = null;
let ghProgress = null;
let lastStageSize = '';
let lgConnected = false;
let lgRepos = [];
let lgInspect = null;
let lgPairingCode = '';
let lgCheckAbort = null;
let lgChecking = false;
let lgCheckSeq = 0;
let lgModalSync = null;
let ghPrivPairDraft = '';
let ghPrivChecking = false;
let ghPrivPeriodicTimer = null;
const ghPrivClient = createPrivateGitHubClient({});
const ghPrivSyncBus = createPrivateSyncBus({
  storage: safeGetStorage(),
  onSignal: (sig) => handlePrivateCrossTabSignal(sig),
});
// RAM-only DF-607 coding agent controller (never stored in review, localStorage, or portable exports).
const agentController = createAgentUiController({
  sameOrigin: location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname),
  initialLocale: currentLang,
  initialSource: 'fixture',
});

const L = (k, params) => t(currentLang, k, params);
const stateText = (s) => getStates(currentLang)[s] || s;

function abortActiveFetch() {
  if (activeFetchAbort) {
    activeFetchAbort.abort();
    activeFetchAbort = null;
  }
  ghProgress = null;
}

function terminateWorker() {
  worker?.terminate();
  worker = null;
}

function renderLangSwitch() {
  return `<div class="lang-switch" role="group" aria-label="${h(L('lang.aria'))}">
    <button type="button" class="lang-btn ${currentLang === 'en' ? 'active' : ''}" data-action="set-lang" data-val="en" aria-pressed="${currentLang === 'en'}">${h(L('lang.en'))}</button>
    <button type="button" class="lang-btn ${currentLang === 'vi' ? 'active' : ''}" data-action="set-lang" data-val="vi" aria-pressed="${currentLang === 'vi'}">${h(L('lang.vi'))}</button>
  </div>`;
}

const flowIndex = () => buildFlowContextIndex(model, review);
const safeNodeName = (n, idx = flowIndex()) => (!n ? '' : idx.isNodeExcluded(n) ? L('common.masked') : n.name);
const safeNodePath = (n, idx = flowIndex()) => (!n ? '' : idx.isNodeExcluded(n) ? L('common.maskedPath') : n.path);
const safeLocation = (n, idx = flowIndex()) => {
  if (!n) return '';
  if (idx.isNodeExcluded(n)) return L('common.maskedPath');
  const sideEnd = (v) => {
    const start = Number.isSafeInteger(v?.line) && v.line > 0 ? v.line : 1;
    if (typeof v?.code === 'string' && v.code.length > 0) {
      return start + v.code.replace(/\r\n/g, '\n').split('\n').length - 1;
    }
    return start;
  };
  const curRevoked =
    !n.current ||
    idx.isSideFullyRevoked(n.path, 'current', {
      startLine: Number.isSafeInteger(n.current.line) && n.current.line > 0 ? n.current.line : 1,
      endLine: sideEnd(n.current),
      nodeId: n.id,
      statementSpans: n.kind === 'module' ? n.current.statementSpans : null,
    });
  const oldRevoked =
    !n.old ||
    idx.isSideFullyRevoked(n.path, 'old', {
      startLine: Number.isSafeInteger(n.old.line) && n.old.line > 0 ? n.old.line : 1,
      endLine: sideEnd(n.old),
      nodeId: n.id,
      statementSpans: n.kind === 'module' ? n.old.statementSpans : null,
    });
  if (curRevoked && oldRevoked) return L('common.maskedPath');
  if (curRevoked && n.old) {
    return formatLocationLabel(`${n.path}:${n.old.line || 1} (trước PR)`, currentLang);
  }
  return formatLocationLabel(locationOf(n), currentLang);
};
const safeRowText = (r, idx = flowIndex()) =>
  r?.kind === 'impact' && idx.isNodeExcluded(r.impact?.id) ? L('common.masked') : r?.text || '';
const redactedBox = (msg = L('review.redactedDefault')) =>
  `<div class="flow-redacted" role="status"><strong>${h(MASKED_NAME)} · excluded_path</strong>${h(msg)}</div>`;
const at = (i) => 'data-i="' + i + '"';
const total = (field) => model.files.reduce((n, f) => n + f[field], 0);
const byId = (id) => nodes.get(id);
const indexOf = (id) => model.nodes.indexOf(byId(id));
const resolved = (r) => ['pass', 'fail'].includes(review.results[r.key]?.status);
const taskRows = () => rows.filter((r) => r.kind === 'task');
const colorCount = (f) => `<span class="counts"><b>+${f.added}</b><b>−${f.removed}</b></span>`;
const flags = () => model.stats.diagnostics.length + (meta.skipped || []).length;
const complete = () => rows.filter(resolved).length;
const stateLabel = (n) =>
  `<span class="badge ${n.state}">${h(n.rewired ? L('review.rewired') : stateText(n.state))}</span>`;
const buttons = (items, selected, action) =>
  `<div class="switch">${items.map(([k, v]) => btn(action, h(v), '', k === selected ? 'active' : '', `data-val="${k}" aria-pressed="${k === selected}"`)).join('')}</div>`;
function message(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 3400);
}
function save() {
  try {
    const store = safeGetStorage();
    if (!store) throw new Error('storage_blocked');
    if (isPrivateGitHubModel(model)) {
      const authState = review?.privateAuthState;
      if (
        authState?.status === 'repo_revoked' ||
        authState?.status === 'account_revoked' ||
        authState?.status === 'lease_expired'
      ) {
        return;
      }
      store.setItem(key, JSON.stringify(serializePrivateProgress(model, rows, review)));
      return;
    }
    store.setItem(key, JSON.stringify(review));
  } catch {
    if (!temporary) message(L('toast.storageBlocked'));
    temporary = true;
  }
}
function newReview() {
  return {
    findings: {},
    ai: model.ai || null,
    retainedAI: [],
    carried: [],
    evidence: model.evidence || null,
    proofs: {},
    testsFailed: false,
    outside: false,
    task: meta.task || '',
    results: {},
    links: {},
    notes: restoreNotes(model.sharedNotes),
    ...restoreIssues(model.openIssues),
    viewed: [],
    summary: '',
    confirm: false,
    conflictDecisions: {},
    conflictNotes: {},
    conflictNoteScopes: {},
    revokedScope: { excludedPaths: [], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
    importMeta: null,
  };
}
function updateTask(text) {
  if (review.task === text) return;
  agentController?.onContextChanged({});
  const blocked = recommendation()
    .items.filter((f) => f.tier === 'block' && f.row && f.row.startsWith('task:'))
    .map((f) => f.title);
  preserveIssues(review, blocked);
  changeTask(review, text, rows);
}
function refreshRows() {
  rows = checklist(model, review.task, review.links);
}
function load(input, fixture = input === initial && !!initial.metadata.demo, { token = null } = {}) {
  if (token !== null && !startFlow.isCurrentLoad(token)) return false;
  const imported = importSession(input);
  if (token !== null && !startFlow.isCurrentLoad(token)) return false;
  const nextModel = imported.model;
  const dict = new Map(nextModel.nodes.map((n) => [n.id, n]));
  const computed = findings(nextModel, { lang: currentLang });
  const keys = sessionKeys(nextModel);
  let nextReview = imported.review;
  let nextTemp = false;
  const store = safeGetStorage();
  const isPriv = isPrivateGitHubModel(nextModel);
  if (!store) {
    nextTemp = true;
  } else {
    try {
      if (isPriv) {
        const rawSaved = store.getItem(keys.active);
        const parsedSaved = rawSaved ? JSON.parse(rawSaved) : null;
        nextReview = hydratePrivateProgress(
          nextModel,
          checklist(nextModel, nextReview.task, nextReview.links),
          nextReview,
          parsedSaved,
        );
      } else {
        nextReview = localReview(nextModel, nextReview, store, keys);
      }
    } catch {
      message(L('toast.localReadError'));
      nextTemp = true;
    }
  }
  if (fixture) nextReview.importMeta = null;
  nextReview.fixture = fixture;
  if (token === null) startFlow.invalidatePendingLoad();
  const commit = startFlow.commitLoadedSession(token, nextModel, nextReview.importMeta);
  if (!commit.committed) return false;

  abortActiveFetch();
  stopPrivatePeriodicCheck();
  lgCheckSeq += 1;
  lgCheckAbort?.abort();
  lgCheckAbort = null;
  lgChecking = false;
  lgModalSync = null;
  terminateWorker();
  cancelAI();
  setAiLocked(isPriv);
  agentController?.onContextChanged({
    sourceKind: isPriv
      ? 'github_private'
      : nextModel.metadata?.demo
        ? 'fixture'
        : nextModel.metadata?.localGit
          ? 'local_git'
          : nextModel.metadata?.github
            ? 'github_public'
            : 'other',
    headRef: nextModel.metadata?.headSha || nextModel.metadata?.head || '',
    privateTainted: isPriv,
  });
  if (dialog.open) {
    dialog.onclick = null;
    dialog.close();
  }
  temporary = nextTemp;
  signals = computed;
  model = nextModel;
  meta = nextModel.metadata;
  nodes = dict;
  key = keys.active;
  review = nextReview;
  showAllCases = false;
  foldCases = false;
  refreshRows();
  mode = 'both';
  tab = 'checks';
  panel = null;
  returnAnchor = null;
  noteDraft = null;
  lastDialog = -1;
  activeAdvice = [];
  adviceFilter = 'all';
  overviewFilter = 'priority';
  latestOverview = null;
  summaryTab = 'behavior';
  summaryExpanded = false;
  summaryCollapsed = false;
  latestSummary = null;
  flowGroupsTab = 'priority';
  flowGroupsExpanded = false;
  flowGroupsCollapsed = false;
  latestFlowGroups = null;
  fgReturnAnchor = null;
  document.title = formatDocumentTitle('review', nextModel, nextReview.importMeta, currentLang);
  render();
  return true;
}

function renderIdentityStrip(report, importMeta = null) {
  const id = formatSessionIdentity(report, importMeta, currentLang);
  return `<div class="id-strip" aria-label="${h(L('review.identityAria'))}">
    <span class="id-pill id-source">${h(id.sourceTag)}</span>
    <span class="id-pill id-repo" title="${h(id.repoDisplay)}">${ico('Github', 14)}<span>${h(id.repoDisplay)}</span></span>
    <span class="id-pill id-pr">${ico('GitPullRequest', 14)}<span>${h(id.prLabel)}</span></span>
    <span class="id-pill id-branches">${ico('GitBranch', 14)}<code>${h(id.branchPair)}</code></span>
    <span class="id-pill id-sha" title="${h(id.shaTitle)}"><code>${h(id.shaDisplay)}</code></span>
  </div>`;
}

function renderGitHubTargetPreview(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { valid: false, html: `<div class="gh-target-line">${h(L('gh.idleHint'))}</div>` };
  }
  try {
    const parsed = parseGitHubPrUrl(trimmed);
    const plan = describeGitHubPrFetchPlan(parsed, currentLang);
    return {
      valid: true,
      parsed,
      html: `<div class="gh-target-line">${h(plan.summaryLine)}</div>`,
    };
  } catch (err) {
    return {
      valid: false,
      html: `<div class="gh-target-line is-error" role="alert">${h(formatGitHubPrError(err, currentLang))}</div>`,
    };
  }
}

function formatGhProgressText(info) {
  if (!info) return L('gh.loadingBtn');
  switch (info.stage) {
    case 'metadata':
      return L('gh.step.metadata');
    case 'merge_base':
      return L('gh.step.merge_base');
    case 'files':
      return L('gh.step.files', { loaded: info.loaded ?? 0, expected: info.expected ?? '?' });
    case 'sources':
      return L('gh.step.sources', { done: info.done ?? 0, total: info.total ?? 0 });
    case 'context':
      return L('gh.step.context');
    case 'ci':
      return L('gh.step.ci');
    case 'analyze':
      return L('gh.step.analyze');
    case 'reverify':
      return L('gh.step.reverify');
    default:
      return L('gh.loadingBtn');
  }
}

function updateGhProgressDom() {
  const slot = $('#gh-progress-slot');
  if (!slot) return;
  const pending = startFlow.getState().pendingLoad?.kind === 'github_pr';
  slot.innerHTML = pending
    ? `<span class="gh-progress" role="status" aria-label="${h(L('gh.progressAria'))}">${h(formatGhProgressText(ghProgress))}</span>`
    : '';
}

function lgClientOpts(signal) {
  return {
    signal,
    pairingCode: lgPairingCode,
  };
}

function renderPrivateGitHubForm(state, pending) {
  const snap = ghPrivClient.getSnapshot();
  const draft = state.drafts?.github_private || { profileId: '', repo: '', prNumber: '' };
  const repos = snap.activeProfile?.allowedRepos || [];
  const selectedRepo = repos.includes(draft.repo) ? draft.repo : repos[0] || '';
  const loadDisabled = pending || !snap.paired || !selectedRepo || !/^[1-9]\d*$/.test(String(draft.prNumber || '').trim());

  const profileRow =
    snap.paired && snap.allowedProfiles.length > 1
      ? `<label class="start-field">${h(L('ghPriv.profileLabel'))}
          <select id="ghpriv-profile-select">
            ${snap.allowedProfiles
              .map(
                (p) =>
                  `<option value="${h(p.id)}"${p.id === snap.activeProfile?.id ? ' selected' : ''}>${h(p.login || p.id)}${p.revoked ? ' [REVOKED]' : ''}</option>`,
              )
              .join('')}
          </select>
        </label>
        ${btn('ghpriv-switch', h(L('ghPriv.switchBtn')), 'RefreshCw', 'outline tiny', pending ? 'disabled' : '')}`
      : '';

  const repoSection = snap.paired
    ? `<label class="start-field">${h(L('ghPriv.repoLabel'))}
        <select id="ghpriv-repo-select">
          ${repos.map((r) => `<option value="${h(r)}"${r === selectedRepo ? ' selected' : ''}>${h(r)}</option>`).join('')}
        </select>
      </label>
      <label class="start-field">${h(L('ghPriv.prLabel'))}
        <input type="text" id="ghpriv-pr-number" inputmode="numeric" spellcheck="false" autocomplete="off" placeholder="${h(L('ghPriv.prPlaceholder'))}" value="${h(draft.prNumber || '')}">
      </label>`
    : '';

  return `<div class="lg-disclosure" role="note">
      <strong>${ico('ShieldCheck', 16)} ${h(L('ghPriv.disclosureTitle'))}</strong>
      <ul>
        <li>${h(L('ghPriv.disclosure1'))}</li>
        <li>${h(L('ghPriv.disclosure2'))}</li>
        <li>${h(L('ghPriv.disclosure3'))}</li>
        <li>${h(L('ghPriv.disclosure4'))}</li>
      </ul>
      <div class="lg-setup-cmd"><small>${h(L('lg.setupLabel'))}</small><code>${h(PRIVATE_PAIR_COMMAND)}</code></div>
    </div>
    <label class="start-field">${h(L('ghPriv.pairLabel'))}
      <input type="text" id="ghpriv-pair-code" spellcheck="false" autocomplete="off" placeholder="${h(L('ghPriv.pairPlaceholder'))}" value="${h(ghPrivPairDraft)}">
      <small>${h(L('ghPriv.pairHint'))}</small>
    </label>
    <div class="row wrap start-actions">
      <span class="start-badge">${h(snap.paired ? L('ghPriv.statusPaired', { profile: snap.activeProfile?.login || snap.activeProfile?.id || '', count: repos.length }) : L('ghPriv.statusUnpaired'))}</span>
      ${snap.tokenScopeBanner ? `<span class="start-badge">${h(snap.tokenScopeBanner)}</span>` : ''}
      ${btn('ghpriv-pair', h(pending && state.pendingLoad?.kind === 'ghpriv_pair' ? L('ghPriv.pairingBtn') : L('ghPriv.pairBtn')), 'PlugZap', snap.paired ? 'outline tiny' : 'primary', pending ? 'disabled' : '')}
    </div>
    ${profileRow}
    ${repoSection}
    <div class="row wrap start-actions">
      ${btn('start-analyze', h(pending && state.pendingLoad?.kind === 'github_private' ? L('ghPriv.loadingBtn') : L('ghPriv.loadBtn')), 'GitPullRequest', 'primary', `data-val="github_private"${loadDisabled ? ' disabled' : ''}`)}
      <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
    </div>`;
}

function renderPrivateGitHubScopeStrip() {
  if (!isPrivateGitHubModel(model)) return '';
  const gh = meta?.github || {};
  const priv = gh.privateBridge || {};
  const lease = evaluatePrivateAuthLease(model, review);
  const perms = Object.entries(priv.permissions || {})
    .map(([k, v]) => `<span class="lg-bucket-pill${v === 'granted' ? ' is-in' : v === 'missing' || v === 'revoked' ? ' is-warn' : ''}">${h(k)}: ${h(v)}</span>`)
    .join('');
  const expiringBanner =
    lease.status === 'expiring'
      ? `<div class="lg-stale-banner" role="alert">${h(L('ghPriv.leaseExpiringBanner', { reason: lease.reason || 'rate_limit_low', sec: Math.ceil((lease.remainingMs || 0) / 1000) }))}</div>`
      : '';
  const headBanner = review?.privateHeadChanged
    ? `<div class="lg-stale-banner" role="alert">${h(L('ghPriv.headChangedBanner'))}</div>`
    : '';
  const partialBanner =
    Array.isArray(priv.partialRevocations) && priv.partialRevocations.length > 0
      ? `<p class="gh-scope-warn">${h(L('md.githubPrivatePartialRevoked', { sources: priv.partialRevocations.join(', ') }))}</p>`
      : '';
  return `<section class="card gh-scope-bar ${lease.blocksReady || review?.privateHeadChanged ? 'is-incomplete' : ''}" id="ghpriv-scope-bar" aria-label="${h(L('md.githubPrivateTitle'))}">
    <div class="gh-scope-row">
      <span class="gh-scope-badge">[${h(priv.tokenScopeBanner || 'FIXTURE READ-ONLY · 0 NETWORK')}]</span>
      <span class="start-badge">${h(priv.displayLogin || priv.profileId || '')}</span>
      <div class="grow"></div>
      ${btn('ghpriv-check', h(ghPrivChecking ? L('ghPriv.checkingBtn') : L('ghPriv.verifyBtn')), 'RotateCcw', 'outline tiny', ghPrivChecking ? 'disabled' : '')}
      ${btn('ghpriv-revoke-repo', h(L('ghPriv.revokeRepoBtn')), 'ShieldOff', 'outline tiny')}
      ${btn('ghpriv-revoke-account', h(L('ghPriv.revokeAccountBtn')), 'LogOut', 'danger tiny')}
    </div>
    ${expiringBanner}
    ${headBanner}
    ${partialBanner}
    <div class="lg-bucket-pills">${perms}</div>
    <p class="gh-scope-warn">${h(L('ghPriv.ramNotesHint'))}</p>
  </section>`;
}

function renderPrivateRevokedView() {
  const authState = review?.privateAuthState || meta?.github?.privateBridge?.authState || {};
  const isLease = authState.status === 'lease_expired';
  const count = Number(authState.neutralBlockerCount || review?.privateNeutralBlockers || 0);
  if (typeof dialog !== 'undefined' && dialog?.open) {
    dialog.onclick = null;
    dialog.close();
    dialog.innerHTML = '';
  }
  const toastEl = $('#toast');
  if (toastEl) {
    toastEl.textContent = '';
    toastEl.hidden = true;
  }
  document.title = (isLease ? '[AUTH LEASE EXPIRED]' : '[ACCESS REVOKED]') + ' · DiffFox';
  $('#app').innerHTML = `<header class="start-header"><div class="brand">${logo}<strong>DiffFox</strong></div>
    <div class="grow"></div>${renderLangSwitch()}</header>
    <main class="start-main"><section class="card ghpriv-revoked-card" role="alert">
      <h1>${h(L(isLease ? 'ghPriv.leaseExpiredTitle' : 'ghPriv.revokedTitle'))}</h1>
      <p>${h(L(isLease ? 'ghPriv.leaseExpiredDesc' : 'ghPriv.revokedDesc'))}</p>
      ${count > 0 ? `<p><strong>${h(L('md.githubPrivateNeutralBlockers', { count }))}</strong></p>` : ''}
      <div class="row wrap start-actions">
        ${btn('ghpriv-export-redacted', h(L('ghPriv.exportRedactedBtn')), 'Download', 'outline')}
        ${btn('switch-source', h(L('ghPriv.backStartBtn')), 'ArrowLeft', 'primary')}
      </div>
    </section></main>`;
}

function stopPrivatePeriodicCheck() {
  if (ghPrivPeriodicTimer !== null) {
    clearInterval(ghPrivPeriodicTimer);
    ghPrivPeriodicTimer = null;
  }
}

function startPrivatePeriodicCheck() {
  stopPrivatePeriodicCheck();
  if (!isPrivateGitHubModel(model)) return;
  ghPrivPeriodicTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!isPrivateGitHubModel(model)) return;
    ensurePrivateGitHubFreshBeforeAction({ trigger: 'periodic' });
  }, PERIODIC_CHECK_INTERVAL_MS);
}

function privateOverlays() {
  return { dialog, toast: $('#toast'), cancelAi: cancelAI };
}

function handlePrivateCrossTabSignal(sig) {
  if (!isPrivateGitHubModel(model)) return;
  const priv = model?.metadata?.github?.privateBridge || {};
  if (sig.accountHash && priv.accountHash && sig.accountHash !== priv.accountHash) return;
  if (sig.type === 'revoke_account' || sig.type === 'switch_account') {
    purgePrivateStorage(safeGetStorage(), { accountHash: priv.accountHash });
    ghPrivClient.clearSessionLocal();
    applyPrivateFullScrub(model, review, { kind: 'account_revoked', reason: sig.type });
    stopPrivatePeriodicCheck();
    renderPrivateRevokedView();
    return;
  }
  if (sig.type === 'revoke_repo') {
    if (sig.repoHash && priv.repoHash && sig.repoHash === priv.repoHash) {
      purgePrivateStorage(safeGetStorage(), { accountHash: priv.accountHash, repoHash: priv.repoHash });
      applyPrivateFullScrub(model, review, { kind: 'repo_revoked', reason: 'access_revoked' });
      stopPrivatePeriodicCheck();
      renderPrivateRevokedView();
    }
    return;
  }
  if (sig.type === 'lease_expired') {
    if (!sig.repoHash || sig.repoHash === priv.repoHash) {
      applyPrivateFullScrub(model, review, { kind: 'lease_expired', reason: 'auth_lease_expired' });
      stopPrivatePeriodicCheck();
      renderPrivateRevokedView();
    }
    return;
  }
  if (sig.type === 'partial_revoke') {
    if (sig.repoHash && priv.repoHash && sig.repoHash !== priv.repoHash) return;
    const partial = {
      contents: sig.resource === 'contents',
      issues: sig.resource === 'issue' ? (sig.issueHashes?.length ? sig.issueHashes : sig.issueHash ? [sig.issueHash] : []) : [],
      ciChecks: sig.resource === 'ci_checks',
      ciStatuses: sig.resource === 'ci_statuses',
      ciActions: sig.resource === 'ci_actions',
    };
    applyPrivatePartialRevocation(model, review, partial);
    scrubPrivateOverlays(privateOverlays());
    refreshRows();
    render();
  }
}

async function pairPrivateGitHubBridge() {
  syncStartDraftFromDom();
  const code = ($('#ghpriv-pair-code')?.value || ghPrivPairDraft || '').trim();
  ghPrivPairDraft = code;
  const tok = startFlow.beginLoad('ghpriv_pair', 'private-github');
  renderStartScreen();
  try {
    const res = await ghPrivClient.pair({ pairCode: code });
    if (!startFlow.isCurrentLoad(tok)) return;
    const firstRepo = res.activeProfile?.allowedRepos?.[0] || '';
    const firstPr = res.activeProfile?.samplePrs?.[firstRepo]?.[0] || '';
    startFlow.setSourceDraft('github_private', {
      profileId: res.activeProfile?.id || '',
      repo: firstRepo,
      prNumber: firstPr ? String(firstPr) : '',
    });
    startFlow.invalidatePendingLoad();
    renderStartScreen();
  } catch (err) {
    if (!startFlow.isCurrentLoad(tok)) return;
    const c = err?.code || 'github_private_error';
    const msgKey = `ghPriv.err.${c}`;
    const txt = L(msgKey);
    startFlow.failLoad(tok, txt === msgKey ? L('ghPriv.err.github_private_error') : txt, 'ghpriv_' + c);
    renderStartScreen();
  }
}

async function switchPrivateGitHubProfile(targetProfileId) {
  if (!targetProfileId) return;
  try {
    const prevHash = ghPrivClient.getSnapshot().accountHash;
    const res = await ghPrivClient.switchAccount(targetProfileId);
    if (res.superseded) return;
    if (prevHash) {
      purgePrivateStorage(safeGetStorage(), { accountHash: prevHash });
      ghPrivSyncBus.broadcast({ type: 'switch_account', accountHash: prevHash, epoch: res.sessionEpoch });
    }
    const firstRepo = res.activeProfile?.allowedRepos?.[0] || '';
    const firstPr = res.activeProfile?.samplePrs?.[firstRepo]?.[0] || '';
    startFlow.setSourceDraft('github_private', {
      profileId: res.activeProfile?.id || '',
      repo: firstRepo,
      prNumber: firstPr ? String(firstPr) : '',
    });
    renderStartScreen();
  } catch (err) {
    const c = err?.code || 'github_private_error';
    message(L(`ghPriv.err.${c}`) || c);
  }
}

async function revokeActivePrivateRepo() {
  if (!isPrivateGitHubModel(model)) return;
  const repo = meta?.repo || '';
  const priv = meta?.github?.privateBridge || {};
  try {
    const res = await ghPrivClient.revokeRepo(repo);
    purgePrivateStorage(safeGetStorage(), { accountHash: priv.accountHash, repoHash: priv.repoHash });
    ghPrivSyncBus.broadcast({ type: 'revoke_repo', accountHash: priv.accountHash, repoHash: priv.repoHash, epoch: res.sessionEpoch });
  } catch {
    // Still scrub locally fail-closed.
  }
  applyPrivateFullScrub(model, review, { kind: 'repo_revoked', reason: 'access_revoked' });
  stopPrivatePeriodicCheck();
  renderPrivateRevokedView();
}

async function revokeActivePrivateAccount() {
  if (!isPrivateGitHubModel(model)) return;
  const priv = meta?.github?.privateBridge || {};
  try {
    const res = await ghPrivClient.revokeAccount();
    purgePrivateStorage(safeGetStorage(), { accountHash: priv.accountHash });
    ghPrivSyncBus.broadcast({ type: 'revoke_account', accountHash: priv.accountHash, epoch: res.sessionEpoch });
  } catch {
    ghPrivClient.clearSessionLocal();
  }
  applyPrivateFullScrub(model, review, { kind: 'account_revoked', reason: 'account_revoked' });
  stopPrivatePeriodicCheck();
  renderPrivateRevokedView();
}

async function ensurePrivateGitHubFreshBeforeAction({ trigger = 'action' } = {}) {
  if (!isPrivateGitHubModel(model)) return { allowFullExport: true, status: 'not_applicable' };
  const priv = model?.metadata?.github?.privateBridge || {};
  const existingLease = evaluatePrivateAuthLease(model, review);
  if (['repo_revoked', 'account_revoked', 'expired'].includes(existingLease.status)) {
    if (existingLease.status === 'expired') {
      applyPrivateFullScrub(model, review, { kind: 'lease_expired', reason: 'auth_lease_expired' });
      ghPrivSyncBus.broadcast({ type: 'lease_expired', accountHash: priv.accountHash, repoHash: priv.repoHash });
      stopPrivatePeriodicCheck();
      renderPrivateRevokedView();
    }
    return { allowFullExport: false, status: existingLease.status };
  }
  ghPrivChecking = true;
  const slot = $('#ghpriv-scope-slot');
  if (slot) slot.innerHTML = renderPrivateGitHubScopeStrip();
  try {
    const res = await ghPrivClient.checkPr({ model, trigger });
    const outcome = reconcilePrivateCheckOutcome({
      client: ghPrivClient,
      syncBus: ghPrivSyncBus,
      store: safeGetStorage(),
      model,
      review,
      result: res,
      overlays: privateOverlays(),
    });
    if (outcome.scrubbed) {
      stopPrivatePeriodicCheck();
      renderPrivateRevokedView();
      return outcome;
    }
    if (outcome.partialApplied.length > 0) {
      refreshRows();
      render();
      return outcome;
    }
    if (outcome.status !== 'superseded') {
      refreshAdvice();
      if ($('#ghpriv-scope-slot')) $('#ghpriv-scope-slot').innerHTML = renderPrivateGitHubScopeStrip();
    }
    return outcome;
  } catch (err) {
    const outcome = reconcilePrivateCheckOutcome({
      client: ghPrivClient,
      syncBus: ghPrivSyncBus,
      store: safeGetStorage(),
      model,
      review,
      err,
    });
    if (outcome.scrubbed) {
      stopPrivatePeriodicCheck();
      renderPrivateRevokedView();
    } else {
      refreshAdvice();
      if ($('#ghpriv-scope-slot')) $('#ghpriv-scope-slot').innerHTML = renderPrivateGitHubScopeStrip();
    }
    return outcome;
  } finally {
    ghPrivChecking = false;
  }
}

function renderLocalGitForm(state, pending) {
  const draft = state.drafts?.git_local || {
    repoId: '',
    scopeMode: 'commits',
    baseRef: 'main',
    headRef: 'HEAD',
    direct: false,
    dir: '',
    includeUntracked: false,
  };
  const sameOrigin = isSameOriginLoopback();
  const setupCmd = sameOrigin ? LOCAL_GIT_SETUP_COMMAND : LOCAL_GIT_PAIR_COMMAND;
  const validRepos = lgRepos.filter((r) => r.valid);
  const selectedRepo = validRepos.find((r) => r.repoId === draft.repoId) || null;
  const loadDisabled = pending || !lgConnected || !selectedRepo;

  const pairField = sameOrigin
    ? ''
    : `<label class="start-field">${h(L('lg.pairLabel'))}
        <input type="text" id="lg-pair-code" spellcheck="false" autocomplete="off" placeholder="${h(L('lg.pairPlaceholder'))}" value="${h(lgPairingCode)}">
        <small>${h(L('lg.pairHint'))}</small>
      </label>`;

  const repoSection = lgConnected
    ? validRepos.length
      ? `<label class="start-field">${h(L('lg.repoLabel'))}
          <select id="lg-repo-select">
            ${lgRepos
              .map((r) =>
                `<option value="${h(r.repoId)}"${r.repoId === draft.repoId ? ' selected' : ''}${r.valid ? '' : ' disabled'}>${h(r.name)}${r.valid ? '' : ' — ' + h(formatLocalGitError({ code: r.errorCode }, currentLang))}</option>`,
              )
              .join('')}
          </select>
        </label>
        ${
          lgInspect && lgInspect.repoId === draft.repoId
            ? `<div class="lg-buckets-line">${h(
                L('lg.bucketsSummary', {
                  staged: lgInspect.buckets?.staged ?? 0,
                  unstaged: lgInspect.buckets?.unstaged ?? 0,
                  untracked: lgInspect.buckets?.untracked ?? 0,
                  conflicts: lgInspect.buckets?.conflicts
                    ? L('lg.bucketsConflicts', { count: lgInspect.buckets.conflicts })
                    : '',
                }),
              )}</div>`
            : ''
        }
        <fieldset class="lg-scope-fieldset">
          <legend>${h(L('lg.scopeLabel'))}</legend>
          <div class="lg-scope-radios">
            ${['commits', 'staged', 'unstaged', 'working']
              .map(
                (sm) =>
                  `<label class="lg-radio"><input type="radio" name="lg-scope-mode" value="${sm}"${draft.scopeMode === sm ? ' checked' : ''}><span>${h(L(`lg.scope.${sm}`))}</span></label>`,
              )
              .join('')}
          </div>
        </fieldset>
        ${
          draft.scopeMode === 'commits'
            ? `<div class="pair">
                <label class="start-field">${h(L('lg.baseRefLabel'))}<input id="lg-base-ref" spellcheck="false" value="${h(draft.baseRef || 'main')}"></label>
                <label class="start-field">${h(L('lg.headRefLabel'))}<input id="lg-head-ref" spellcheck="false" value="${h(draft.headRef || 'HEAD')}"></label>
              </div>
              <label class="tick"><input type="checkbox" id="lg-direct"${draft.direct ? ' checked' : ''}>${h(L('lg.directCompare'))}</label>`
            : ''
        }
        <label class="start-field">${h(L('lg.dirLabel'))}<input id="lg-dir" spellcheck="false" placeholder="${h(L('lg.dirPlaceholder'))}" value="${h(draft.dir || '')}"></label>
        ${
          draft.scopeMode === 'working'
            ? `<label class="tick"><input type="checkbox" id="lg-include-untracked"${draft.includeUntracked ? ' checked' : ''}>${h(L('lg.includeUntracked'))}</label>`
            : ''
        }`
      : `<p class="gh-target-line is-error">${h(L('lg.noReposHint'))}</p>`
    : '';

  return `<div class="lg-disclosure" role="note">
      <strong>${ico('Info', 16)} ${h(L('lg.disclosureTitle'))}</strong>
      <ul>
        <li>${h(L('lg.disclosure1'))}</li>
        <li>${h(L('lg.disclosure2'))}</li>
        <li>${h(L('lg.disclosure3'))}</li>
        <li>${h(L('lg.disclosure4'))}</li>
      </ul>
      <div class="lg-setup-cmd"><small>${h(L('lg.setupLabel'))}</small><code>${h(setupCmd)}</code></div>
    </div>
    ${pairField}
    <div class="row wrap start-actions">
      <span class="start-badge">${h(lgConnected ? L('lg.statusConnected', { count: validRepos.length }) : L('lg.statusDisconnected'))}</span>
      ${btn('lg-connect', h(pending && state.pendingLoad?.kind === 'lg_connect' ? L('lg.connectingBtn') : lgConnected ? L('lg.refreshBtn') : L('lg.connectBtn')), 'PlugZap', lgConnected ? 'outline tiny' : 'primary', pending ? 'disabled' : '')}
    </div>
    ${repoSection}
    <div class="row wrap start-actions">
      ${btn('start-analyze', h(pending && state.pendingLoad?.kind === 'git_local' ? L('lg.loadingBtn') : L('lg.loadBtn')), 'FolderGit2', 'primary', `data-val="git_local"${loadDisabled ? ' disabled' : ''}`)}
      <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
    </div>`;
}

function startSourceForm(state) {
  const kind = state.sourceTab;
  const pending = Boolean(state.pendingLoad);
  const workerBlocked = smallReport && ['github_pr', 'paste', 'folders'].includes(kind);
  const tabs = [
    ['git_local', L('tab.local_git')],
    ['github_private', L('tab.github_private')],
    ['github_pr', L('tab.github_pr')],
    ['json', L('tab.json')],
    ['cli', L('tab.cli')],
    ['paste', L('tab.paste')],
    ['folders', L('tab.folders')],
  ];
  let body = '';
  if (kind === 'git_local') {
    body = renderLocalGitForm(state, pending);
  } else if (kind === 'github_private') {
    body = renderPrivateGitHubForm(state, pending);
  } else if (kind === 'github_pr' && !workerBlocked) {
    const urlDraft = state.drafts?.github_pr?.url || '';
    const preview = renderGitHubTargetPreview(urlDraft);
    const loadDisabled = pending || !preview.valid;
    body = `<label class="start-field">${h(L('gh.urlLabel'))}
        <input type="url" id="start-github-url" spellcheck="false" autocomplete="off" placeholder="${h(L('gh.urlPlaceholder'))}" value="${h(urlDraft)}">
      </label>
      <div id="gh-target-preview">${preview.html}</div>
      <div class="row wrap start-actions">
        ${btn('start-analyze', h(pending ? L('gh.loadingBtn') : L('gh.loadBtn')), 'GitPullRequest', 'primary', `data-val="github_pr"${loadDisabled ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
        <span id="gh-progress-slot">${pending ? `<span class="gh-progress" role="status" aria-label="${h(L('gh.progressAria'))}">${h(formatGhProgressText(ghProgress))}</span>` : ''}</span>
      </div>
      <details class="gh-tech-details" id="gh-tech-details">
        <summary>${h(L('gh.techSummary'))}</summary>
        <ul>
          <li>${h(L('gh.techItem1'))}</li>
          <li>${h(L('gh.techItem2'))}</li>
          <li>${h(L('gh.techItem3'))}</li>
          <li>${h(L('gh.techItem4'))}</li>
        </ul>
      </details>`;
  } else if (kind === 'json') {
    body = `<label class="start-field">${h(L('form.jsonLabel'))}
        <input type="file" accept=".json" id="start-json">
      </label>
      <p>${h(L('form.jsonHint'))}</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', h(pending ? L('form.jsonBusyBtn') : L('form.jsonOpenBtn')), 'FolderOpen', 'primary', `data-val="json"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
      </div>`;
  } else if (kind === 'cli') {
    body = `<p>${h(L('form.cliIntro'))}</p>
      <div class="start-cli-box">
        <pre id="cli-snippet">${h(CLI_COMMAND_SNIPPET)}</pre>
        ${btn('copy-cli', h(L('form.cliCopyBtn')), 'Copy', 'outline tiny')}
      </div>
      <p>${h(L('form.cliHint'))}</p>`;
  } else if (workerBlocked) {
    body = `<p>${h(L('form.noWorkerTabHint'))}</p>`;
  } else if (kind === 'paste') {
    const draft = state.drafts?.paste || { title: '', task: '', before: '', after: '' };
    body = `<label class="start-field">${h(L('form.prTitleLabel'))}<input id="start-title" placeholder="${h(L('form.prTitlePlaceholder'))}" maxlength="180" value="${h(draft.title)}"></label>
      <label class="start-field">${h(L('form.taskLabel'))}<textarea id="start-requirements" rows="3" placeholder="${h(L('form.taskPlaceholder'))}">${h(draft.task)}</textarea></label>
      <div class="pair">
        <label class="start-field">${h(L('common.beforePr'))}<textarea spellcheck="false" id="start-before" rows="7" placeholder="${h(L('form.codePlaceholder'))}">${h(draft.before)}</textarea></label>
        <label class="start-field">${h(L('common.afterPr'))}<textarea spellcheck="false" id="start-after" rows="7" placeholder="${h(L('form.codePlaceholder'))}">${h(draft.after)}</textarea></label>
      </div>
      <p>${h(L('form.pasteHint'))}</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', h(pending ? L('form.busyBtn') : L('form.pasteBtn')), 'Workflow', 'primary', `data-val="paste"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
      </div>`;
  } else {
    const draft = state.drafts?.folders || { title: '', task: '' };
    body = `<label class="start-field">${h(L('form.prTitleLabel'))}<input id="start-title" placeholder="${h(L('form.prTitlePlaceholder'))}" maxlength="180" value="${h(draft.title)}"></label>
      <label class="start-field">${h(L('form.taskLabel'))}<textarea id="start-requirements" rows="3" placeholder="${h(L('form.taskPlaceholder'))}">${h(draft.task)}</textarea></label>
      <div class="pair">
        <label class="start-field">${h(L('form.foldersBefore'))}<input type="file" webkitdirectory multiple id="start-before"></label>
        <label class="start-field">${h(L('form.foldersAfter'))}<input type="file" webkitdirectory multiple id="start-after"></label>
      </div>
      <p>${h(L('form.foldersHint'))}</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', h(pending ? L('form.busyBtn') : L('form.foldersBtn')), 'Workflow', 'primary', `data-val="folders"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : ''}</span>
      </div>`;
  }

  return `<div class="start-tabs" role="tablist" aria-label="${h(L('start.tabListAria'))}">
      ${tabs
        .map(([id, label]) =>
          btn(
            'start-tab',
            h(label) + (smallReport && ['github_pr', 'paste', 'folders'].includes(id) ? h(L('start.workerSuffix')) : ''),
            '',
            kind === id ? 'active' : 'outline',
            `role="tab" aria-selected="${kind === id}" data-val="${id}"`,
          ),
        )
        .join('')}
    </div>
    <div class="start-form-body">${body}</div>`;
}

function renderStartFeedbackHtml(state) {
  const active = state.hasActiveSession ? state.activeModel : null;
  const isDrift = state.error?.code === 'gh_snapshot_changed';
  const isLgDrift = state.error?.code === 'lg_source_changed';
  const isLgNoDiff = state.error?.code === 'lg_no_diff';
  const noDiffBuckets = isLgNoDiff ? state.error?.details?.buckets : null;
  const errorHeading = isDrift
    ? L('gh.snapshotChangedTitle')
    : isLgDrift
      ? L('lg.driftTitle')
      : isLgNoDiff
        ? L('lg.noDiffTitle')
        : L('start.errorHeading');
  const errorBox = state.error
    ? `<div class="start-alert" role="alert">
        <div class="start-alert-head">${ico('CircleAlert', 18)}<strong>${h(errorHeading)}</strong></div>
        <p>${h(state.error.message)}</p>
        ${
          noDiffBuckets
            ? `<p class="lg-buckets-line">${h(
                L('lg.bucketsSummary', {
                  staged: noDiffBuckets.staged ?? 0,
                  unstaged: noDiffBuckets.unstaged ?? 0,
                  untracked: noDiffBuckets.untracked ?? 0,
                  conflicts: noDiffBuckets.conflicts
                    ? L('lg.bucketsConflicts', { count: noDiffBuckets.conflicts })
                    : '',
                }),
              )}</p>`
            : ''
        }
        <div class="row wrap start-actions">
          ${
            isDrift
              ? btn('reload-github-pr', h(L('gh.reloadLatestBtn')), 'RotateCcw', 'primary tiny')
              : isLgDrift
                ? btn('reload-local-git', h(L('lg.reloadLatestBtn')), 'RotateCcw', 'primary tiny')
                : isLgNoDiff
                  ? btn('lg-switch-scope', h(L('lg.switchWorkingBtn')), 'FolderGit2', 'primary tiny', 'data-val="working"') +
                    btn('start-tab', h(L('start.openCliGuide')), 'Terminal', 'outline tiny', 'data-val="cli"')
                  : btn('retry-start', h(L('common.retry')), 'RotateCcw', 'outline tiny')
          }
          ${initial.metadata?.demo ? btn('start-sample', h(L('start.openSampleBtn')), 'FlaskConical', 'outline tiny') : ''}
          ${active ? btn('cancel-switch', h(L('start.backToActive')), 'Undo2', 'outline tiny') : ''}
        </div>
      </div>`
    : '';

  const noticeBox = state.unavailableNotice
    ? `<div class="start-notice" role="status">
        <div class="start-alert-head">${ico('Info', 18)}<span class="start-badge">${h(state.unavailableNotice.badge)}</span><strong>${h(state.unavailableNotice.title)}</strong></div>
        <p>${h(state.unavailableNotice.message)}</p>
        <div class="row wrap start-actions">
          ${btn('start-tab', h(state.unavailableNotice.fallbackTab === 'cli' ? L('start.openCliGuide') : L('start.openJsonTab')), 'ChevronRight', 'outline tiny', `data-val="${h(state.unavailableNotice.fallbackTab || 'cli')}"`)}
          ${btn('dismiss-notice', h(L('start.dismissNotice')), 'Check', 'link tiny')}
        </div>
      </div>`
    : '';

  return `${errorBox}${noticeBox}`;
}

function updateStartFeedback(pendingKind = null) {
  const state = startFlow.getState();
  const box = $('#start-feedback');
  if (box) box.innerHTML = renderStartFeedbackHtml(state);
  const kind = pendingKind || state.sourceTab;
  const pending = Boolean(state.pendingLoad);
  const submitBtn = $(`[data-action="start-analyze"][data-val="${kind}"]`);
  if (submitBtn) {
    if (kind === 'git_local') {
      const validRepo = lgRepos.some((r) => r.valid && r.repoId === state.drafts?.git_local?.repoId);
      submitBtn.disabled = pending || !lgConnected || !validRepo;
      submitBtn.innerHTML = ico('FolderGit2') + h(pending ? L('lg.loadingBtn') : L('lg.loadBtn'));
    } else if (kind === 'github_pr') {
      const valid = renderGitHubTargetPreview($('#start-github-url')?.value || '').valid;
      submitBtn.disabled = pending || !valid;
      submitBtn.innerHTML = ico('GitPullRequest') + h(pending ? L('gh.loadingBtn') : L('gh.loadBtn'));
    } else {
      submitBtn.disabled = pending;
      const idleLabel =
        kind === 'json' ? L('form.jsonOpenBtn') : kind === 'paste' ? L('form.pasteBtn') : L('form.foldersBtn');
      const busyLabel = kind === 'json' ? L('form.jsonBusyBtn') : L('form.busyBtn');
      const icon = kind === 'json' ? 'FolderOpen' : 'Workflow';
      submitBtn.innerHTML = ico(icon) + h(pending ? busyLabel : idleLabel);
    }
  }
  const cancelSlot = $('#start-cancel-slot');
  if (cancelSlot) {
    cancelSlot.innerHTML = pending ? btn('cancel-load', h(L('start.cancelLoad')), 'X', 'outline') : '';
  }
  updateGhProgressDom();
}

function syncStartDraftFromDom() {
  const state = startFlow.getState();
  if (state.sourceTab === 'git_local') {
    if ($('#lg-pair-code')) lgPairingCode = $('#lg-pair-code').value.trim();
    const checkedScope = document.querySelector('input[name="lg-scope-mode"]:checked')?.value;
    startFlow.setSourceDraft('git_local', {
      repoId: $('#lg-repo-select')?.value ?? state.drafts.git_local.repoId,
      scopeMode: checkedScope || state.drafts.git_local.scopeMode,
      baseRef: $('#lg-base-ref')?.value ?? state.drafts.git_local.baseRef,
      headRef: $('#lg-head-ref')?.value ?? state.drafts.git_local.headRef,
      direct: $('#lg-direct') ? $('#lg-direct').checked : state.drafts.git_local.direct,
      dir: $('#lg-dir')?.value ?? state.drafts.git_local.dir,
      includeUntracked: $('#lg-include-untracked')
        ? $('#lg-include-untracked').checked
        : state.drafts.git_local.includeUntracked,
    });
  } else if (state.sourceTab === 'github_private') {
    if ($('#ghpriv-pair-code')) ghPrivPairDraft = $('#ghpriv-pair-code').value.trim();
    startFlow.setSourceDraft('github_private', {
      profileId: $('#ghpriv-profile-select')?.value ?? state.drafts.github_private.profileId,
      repo: $('#ghpriv-repo-select')?.value ?? state.drafts.github_private.repo,
      prNumber: $('#ghpriv-pr-number')?.value ?? state.drafts.github_private.prNumber,
    });
  } else if (state.sourceTab === 'github_pr') {
    startFlow.setSourceDraft('github_pr', {
      url: $('#start-github-url')?.value || '',
    });
  } else if (state.sourceTab === 'paste') {
    startFlow.setSourceDraft('paste', {
      title: $('#start-title')?.value || '',
      task: $('#start-requirements')?.value || '',
      before: $('#start-before')?.value || '',
      after: $('#start-after')?.value || '',
    });
  } else if (state.sourceTab === 'folders') {
    startFlow.setSourceDraft('folders', {
      title: $('#start-title')?.value || '',
      task: $('#start-requirements')?.value || '',
    });
  }
}

function bindStartInputs() {
  if ($('#ghpriv-pair-code')) {
    $('#ghpriv-pair-code').oninput = (ev) => {
      ghPrivPairDraft = ev.target.value.trim();
    };
  }
  if ($('#ghpriv-repo-select')) {
    $('#ghpriv-repo-select').onchange = () => syncStartDraftFromDom();
  }
  if ($('#ghpriv-pr-number')) {
    $('#ghpriv-pr-number').oninput = () => {
      syncStartDraftFromDom();
      const snap = ghPrivClient.getSnapshot();
      const draft = startFlow.getState().drafts?.github_private || {};
      const submitBtn = $('[data-action="start-analyze"][data-val="github_private"]');
      if (submitBtn) {
        submitBtn.disabled =
          Boolean(startFlow.getState().pendingLoad) ||
          !snap.paired ||
          !draft.repo ||
          !/^[1-9]\d*$/.test(String(draft.prNumber || '').trim());
      }
    };
  }
  if ($('#lg-pair-code')) {
    $('#lg-pair-code').oninput = (ev) => {
      lgPairingCode = ev.target.value.trim();
    };
  }
  if ($('#lg-repo-select')) {
    $('#lg-repo-select').onchange = async (ev) => {
      const repoId = ev.target.value;
      startFlow.setSourceDraft('git_local', { repoId });
      await refreshLocalGitInspect(repoId);
    };
  }
  for (const radio of document.querySelectorAll('input[name="lg-scope-mode"]')) {
    radio.onchange = () => {
      syncStartDraftFromDom();
      renderStartScreen();
    };
  }
  for (const sel of ['#lg-base-ref', '#lg-head-ref', '#lg-dir', '#lg-direct', '#lg-include-untracked']) {
    const el = $(sel);
    if (!el) continue;
    el.oninput = () => syncStartDraftFromDom();
    el.onchange = () => syncStartDraftFromDom();
  }
  const urlInput = $('#start-github-url');
  if (urlInput) {
    urlInput.oninput = () => {
      const val = urlInput.value;
      startFlow.setSourceDraft('github_pr', { url: val });
      const preview = renderGitHubTargetPreview(val);
      const box = $('#gh-target-preview');
      if (box) box.innerHTML = preview.html;
      const submitBtn = $('[data-action="start-analyze"][data-val="github_pr"]');
      if (submitBtn) submitBtn.disabled = Boolean(startFlow.getState().pendingLoad) || !preview.valid;
    };
  }
  for (const id of ['#start-title', '#start-requirements', '#start-before', '#start-after']) {
    const el = $(id);
    if (!el || el.type === 'file') continue;
    el.oninput = () => syncStartDraftFromDom();
  }
}

function renderStartScreen() {
  observer?.disconnect();
  const state = startFlow.getState();
  const hasSample = initial.metadata?.demo === true;
  const active = state.hasActiveSession ? state.activeModel : null;
  document.title = formatDocumentTitle('start', active, state.activeImportMeta, currentLang);

  const readySources = getAvailableSources({ hasSample, smallReport, lang: currentLang });
  const unavailableSources = getSourceCatalog(currentLang, { hasSample }).filter((item) => item.group === 'unavailable');
  const guideSteps = getStartGuideSteps(currentLang, { hasSample, smallReport });
  const guarantees = getDataGuarantees(currentLang);
  const heroCopy = hasSample
    ? `<div class="row wrap"><span class="start-badge">${h(L('start.heroBadge'))}</span><span class="start-badge">${h(L('start.heroBadgeSample'))}</span></div>
          <h1>${h(L('start.heroTitleSample'))}</h1>
          <p>${h(L('start.heroDescSample'))}</p>
          <div class="row wrap start-actions">
            ${btn('start-sample', h(L('start.heroCtaSample')), 'FlaskConical', 'primary start-cta')}
            ${!smallReport ? btn('start-tab', h(L('start.heroCtaGithub')), 'GitPullRequest', 'outline', 'data-val="github_pr"') : ''}
            ${btn('start-tab', h(L('start.heroCtaJson')), 'FolderOpen', 'outline', 'data-val="json"')}
            ${btn('start-tab', h(L('start.heroCtaCli')), 'Terminal', 'outline', 'data-val="cli"')}
          </div>
          <small>${h(L('start.heroFootSample'))}</small>`
    : `<div class="row wrap"><span class="start-badge">${h(L('start.heroBadgeCli'))}</span></div>
          <h1>${h(L('start.heroTitleCli'))}</h1>
          <p>${h(L(smallReport ? 'start.heroDescCliNoWorker' : 'start.heroDescCliWorker'))}</p>
          <div class="row wrap start-actions">
            ${!smallReport ? btn('start-tab', h(L('start.heroCtaGithub')), 'GitPullRequest', 'primary start-cta', 'data-val="github_pr"') : ''}
            ${btn('start-tab', h(L('start.heroCtaJson')), 'FolderOpen', smallReport ? 'primary start-cta' : 'outline', 'data-val="json"')}
            ${btn('start-tab', h(L('start.heroCtaCli')), 'Terminal', 'outline', 'data-val="cli"')}
          </div>
          <small>${h(L(smallReport ? 'start.heroFootCliNoWorker' : 'start.heroFootCliWorker'))}</small>`;

  const activeBanner = active
    ? `<section class="card start-active-banner" aria-label="${h(L('start.activeBadge'))}">
        <div class="start-active-head">
          <span class="start-badge">${h(L('start.activeBadge'))}</span>
          <strong>${h(active.metadata?.title || L('start.activeFallbackTitle'))}</strong>
          <small>${h(L('start.activeStats', { done: complete(), total: rows.length, notes: review.notes.length }))}</small>
        </div>
        ${renderIdentityStrip(active, state.activeImportMeta)}
        <div class="row wrap start-actions">
          ${btn('cancel-switch', h(L('start.cancelEsc')), 'Undo2', 'primary')}
          <small>${h(L('start.activeNote'))}</small>
        </div>
      </section>`
    : '';

  $('#app').innerHTML = `<header><div class="top">
      <div class="brand">${logo}DiffFox</div><div class="sep"></div>
      <span class="start-badge">${h(L('start.headerBadge'))}</span>
      <div class="grow"></div>
      ${renderLangSwitch()}
      ${ib('help', L('start.helpTitle'), 'CircleHelp')}
      ${active ? btn('cancel-switch', h(L('start.backToActive')), 'Undo2', 'outline') : ''}
    </div></header>
    <main class="start-main">
      ${activeBanner}
      <section class="card start-hero">
        <div class="start-hero-copy">
          ${heroCopy}
        </div>
        <div class="start-guarantees" aria-label="${h(L('start.guaranteesTitle'))}">
          <h2>${ico('Info', 18)} ${h(L('start.guaranteesTitle'))}</h2>
          <ul>${guarantees.map((line) => `<li>${h(line)}</li>`).join('')}</ul>
        </div>
      </section>

      <section class="card start-steps" aria-label="${h(L('modal.helpStartSteps'))}">
        ${guideSteps
          .map(
            (item) => `<div class="start-step">
            <span class="start-step-num">${h(item.step)}</span>
            <div><strong>${h(item.title)}</strong><p>${h(item.detail)}</p></div>
          </div>`,
          )
          .join('')}
      </section>

      <div id="start-feedback">${renderStartFeedbackHtml(state)}</div>

      <div class="start-grid"${unavailableSources.length ? '' : ' style="grid-template-columns:1fr"'}>
        <section class="card start-card">
          <h2>${ico('ListChecks', 19)} ${h(L('start.readyTitle'))}</h2>
          <p>${h(L('start.readyDesc'))}</p>
          <div class="start-source-list">
            ${readySources
              .map(
                (src) => `<div class="start-source-item">
                  <div class="row wrap"><span class="start-badge">${h(src.badge)}</span><strong>${h(src.title)}</strong></div>
                  <small>${h(src.description)}</small>
                </div>`,
              )
              .join('')}
          </div>
          ${smallReport ? `<small>${h(L('start.smallReportNote'))}</small>` : ''}
          ${startSourceForm(state)}
        </section>
        ${
          unavailableSources.length
            ? `<section class="card start-card is-unavailable-panel">
                <h2>${ico('Unplug', 19)} ${h(L('start.unavailableTitle'))}</h2>
                <p>${h(L('start.unavailableDesc'))}</p>
                <div class="start-source-list">
                  ${unavailableSources
                    .map(
                      (src) => `<button type="button" class="start-card is-unavailable" data-action="unavailable-source" data-val="${h(src.id)}">
                        <span class="start-badge is-locked">${h(src.badge)}</span>
                        <strong>${h(src.title)}</strong>
                        <small>${h(src.description)}</small>
                        <span class="start-unavailable-cta">${h(L('start.unavailableCta'))}</span>
                      </button>`,
                    )
                    .join('')}
                </div>
              </section>`
            : ''
        }
      </div>
    </main>`;
  bindStartInputs();
}

function openStartScreen(sourceTab) {
  abortActiveFetch();
  terminateWorker();
  startFlow.openStartScreen({ sourceTab });
  renderStartScreen();
}

function cancelSwitchSource() {
  abortActiveFetch();
  terminateWorker();
  const next = startFlow.cancelToActiveSession();
  if (next.view === 'review' && model) {
    document.title = formatDocumentTitle('review', model, review?.importMeta, currentLang);
    render();
  } else {
    renderStartScreen();
  }
}

function switchLanguage(nextLang) {
  const normalized = saveLocale(nextLang, safeGetStorage);
  if (normalized === currentLang) return;
  currentLang = normalized;
  document.documentElement.lang = currentLang;
  startFlow.setLocale(currentLang);
  agentController?.onContextChanged({ locale: currentLang });

  // Zero network calls, zero PR reloads, zero Worker termination.
  if (startFlow.getState().view === 'start' || !model) {
    syncStartDraftFromDom();
    const techOpen = Boolean($('#gh-tech-details')?.open);
    renderStartScreen();
    if (techOpen && $('#gh-tech-details')) $('#gh-tech-details').open = true;
    return;
  }

  const vp = getViewport();
  const isExpanded = Boolean($('.workspace')?.classList.contains('expanded'));
  const sideScrollTop = $('#side > .scroll')?.scrollTop || 0;
  const winX = window.scrollX || 0;
  const winY = window.scrollY || 0;
  const fileQuery = $('#file-search')?.value || '';
  const scopeOpen = Boolean($('#gh-scope-details')?.open || $('#lg-scope-details')?.open);
  const openSideDetails = [...document.querySelectorAll('#side details[data-detail-id][open]')].map(
    (el) => el.dataset.detailId,
  );

  signals = findings(model, { lang: currentLang });
  document.title = formatDocumentTitle('review', model, review?.importMeta, currentLang);
  render({ viewport: vp, expanded: isExpanded, scopeOpen });

  for (const id of openSideDetails) {
    const det = document.querySelector(`#side details[data-detail-id="${id}"]`);
    if (det) det.open = true;
  }
  if ($('#file-search') && fileQuery) {
    $('#file-search').value = fileQuery;
    $('#file-list').innerHTML = fileList(fileQuery);
  }
  const scrollBox = $('#side > .scroll');
  if (scrollBox) scrollBox.scrollTop = sideScrollTop;
  window.scrollTo({ left: winX, top: winY, behavior: 'instant' });
}

function showStartHelp() {
  const hasSample = initial.metadata?.demo === true;
  const guideSteps = getStartGuideSteps(currentLang, { hasSample, smallReport });
  const guarantees = getDataGuarantees(currentLang);
  modal(
    h(L('modal.helpStartTitle')),
    `<h3>${h(L('modal.helpStartSteps'))}</h3>
    <ul>${guideSteps.map((s) => `<li><b>${h(s.step)}. ${h(s.title)}:</b> ${h(s.detail)}</li>`).join('')}</ul>
    <h3>${h(L('modal.helpStartTransparency'))}</h3>
    <ul>${guarantees.map((line) => `<li>${h(line)}</li>`).join('')}</ul>
    <p>${h(L(hasSample ? 'modal.helpStartFootSample' : 'modal.helpStartFootCli'))} ${h(L('modal.helpStartLocked'))}</p>`,
    btn('dismiss', h(L('common.gotIt')), 'Check', 'primary'),
  );
}

function renderLocalGitScopeStrip(scopeOpen = false) {
  const lg = meta?.localGit;
  if (!lg) return '';
  const idx = flowIndex();
  const incomplete = isLocalGitScopeIncomplete(model);
  const fresh = getLocalGitFreshness(model, review);
  const staleBlocked = isLocalGitFreshnessBlocked(model, review);
  const badgeKey =
    fresh?.status === 'source_changed'
      ? 'lg.scopeBadgeStale'
      : fresh?.status === 'unverified_cancelled'
        ? 'lg.scopeBadgeCancelled'
        : fresh?.status === 'unverified_offline'
          ? 'lg.scopeBadgeOffline'
          : incomplete
            ? 'lg.scopeBadgeIncomplete'
            : 'lg.scopeBadgeVerified';
  const line = formatLocalGitScopeLine(lg, currentLang);
  const safePath = (p) => (idx.isPathExcluded(p) ? L('common.maskedPath') : p);
  const b = lg.buckets || {};
  const inCommits = lg.scopeMode === 'commits';
  const inStaged = lg.scopeMode === 'staged' || lg.scopeMode === 'working';
  const inUnstaged = lg.scopeMode === 'unstaged' || lg.scopeMode === 'working';
  const inUntracked = lg.scopeMode === 'working' && Boolean(lg.includeUntracked);
  const hasReverted = (lg.coverage?.unverified || []).some((e) => e.reason === 'staged_reverted_in_working');
  const formatEntry = (entry, extra = '') => {
    const label = entry.previousPath
      ? `${safePath(entry.previousPath)} → ${safePath(entry.path)}`
      : safePath(entry.path);
    return `<li><code>${h(label)}</code>${extra ? ' · ' + h(extra) : ''}</li>`;
  };
  const cov = lg.coverage || { analyzed: [], skipped: [], unverified: [] };

  return `<section class="card gh-scope-bar ${incomplete || staleBlocked ? 'is-incomplete' : ''}" id="lg-scope-bar" aria-label="${h(L('md.localGitTitle'))}">
    <div class="gh-scope-row">
      <span class="gh-scope-badge ${incomplete || staleBlocked ? 'is-incomplete' : ''}">${h(L(badgeKey))}</span>
      <strong>${h(line)}</strong>
      <div class="grow"></div>
      ${btn('lg-check-reload', h(lgChecking ? L('lg.checkingBtn') : L('lg.checkReloadBtn')), 'RotateCcw', 'outline tiny', lgChecking ? 'disabled' : '')}
      ${staleBlocked ? btn('lg-reload-active', h(L('lg.reloadLatestBtn')), 'FolderGit2', 'primary tiny') : ''}
    </div>
    ${
      staleBlocked
        ? `<div class="lg-stale-banner" role="alert">
            <strong>${h(L('lg.staleBannerTitle'))}</strong>
            <span>${h(L(`lg.staleBannerDetail.${fresh.status}`, { parts: (fresh.changedParts || []).join(', ') || 'snapshot' }))}</span>
          </div>`
        : ''
    }
    <div class="lg-bucket-pills">
      <span class="lg-bucket-pill${inCommits ? ' is-in' : ''}">${h(L('lg.bucketCommitted', { count: b.committed ?? 0 }))} (${h(L(inCommits ? 'lg.inScope' : 'lg.outScope'))})</span>
      <span class="lg-bucket-pill${inStaged ? ' is-in' : ''}">${h(L('lg.bucketStaged', { count: b.staged ?? 0 }))} (${h(L(inStaged ? 'lg.inScope' : 'lg.outScope'))})</span>
      <span class="lg-bucket-pill${inUnstaged ? ' is-in' : ''}">${h(L('lg.bucketUnstaged', { count: b.unstaged ?? 0 }))} (${h(L(inUnstaged ? 'lg.inScope' : 'lg.outScope'))})</span>
      <span class="lg-bucket-pill${inUntracked ? ' is-in' : ''}">${h(L('lg.bucketUntracked', { count: b.untracked ?? 0 }))} (${h(L(inUntracked ? 'lg.inScope' : 'lg.outScope'))})</span>
      ${b.conflicts ? `<span class="lg-bucket-pill is-warn">${h(L('lg.bucketConflicts', { count: b.conflicts }))}</span>` : ''}
      ${
        hasReverted
          ? btn('lg-switch-active-scope', h(L('lg.switchStagedBtn')), 'GitBranch', 'outline tiny', 'data-val="staged"') +
            btn('lg-switch-active-scope', h(L('lg.switchUnstagedBtn')), 'GitBranch', 'outline tiny', 'data-val="unstaged"')
          : ''
      }
    </div>
    ${
      lg.rawByteComparison?.active
        ? `<p class="gh-scope-warn">${h(L('lg.rawByteWarn', { rules: (lg.rawByteComparison.rulesDetected || []).join(', ') }))}</p>`
        : ''
    }
    ${hasReverted ? `<p class="gh-scope-warn">${h(L('lg.revertedHint'))}</p>` : ''}
    <details class="gh-scope-details" id="lg-scope-details"${scopeOpen ? ' open' : ''}>
      <summary>${h(L('lg.detailsSummary', { scope: lg.scopeMode }))}</summary>
      <div class="gh-scope-body">
        <div class="gh-scope-shas">
          <span>${h(L('lg.shaRow', { base: lg.baseSha || lg.baseRef || 'index', head: lg.headSha || lg.headRef || 'working' }))}</span>
          ${lg.dir ? `<span>${h(L('lg.dirRow', { dir: lg.dir }))}</span>` : ''}
          <span>${h(L(lg.fileModeTracked ? 'lg.fileModeYes' : 'lg.fileModeNo'))}</span>
        </div>
        ${
          lg.modeChanges?.length
            ? `<div class="gh-scope-group"><b>${h(L('lg.groupModeChanges', { count: lg.modeChanges.length }))}</b><ul>${lg.modeChanges
                .map((mc) =>
                  `<li><code>${h(safePath(mc.path))}</code> · ${h(L('lg.modeUnchangedTag', { oldMode: mc.oldMode, newMode: mc.newMode, bucket: mc.bucket || lg.scopeMode }))}</li>`,
                )
                .join('')}</ul></div>`
            : ''
        }
        ${
          cov.unverified?.length
            ? `<div class="gh-scope-group"><b>${h(L('lg.groupUnverified', { count: cov.unverified.length }))}</b><ul>${cov.unverified
                .map((e) => {
                  const extra = [
                    L(`lg.reason.${e.reason}`),
                    Array.isArray(e.stages) && e.stages.length ? L('lg.stagesTag', { stages: e.stages.join('/') }) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return formatEntry(e, extra);
                })
                .join('')}</ul></div>`
            : ''
        }
        ${
          cov.skipped?.length
            ? `<div class="gh-scope-group"><b>${h(L('lg.groupSkipped', { count: cov.skipped.length }))}</b><ul>${cov.skipped
                .map((e) => formatEntry(e, L(`lg.reason.${e.reason}`)))
                .join('')}</ul></div>`
            : ''
        }
        ${
          cov.analyzed?.length
            ? `<div class="gh-scope-group"><b>${h(L('lg.groupAnalyzed', { count: cov.analyzed.length }))}</b><ul>${cov.analyzed
                .map((e) => formatEntry(e, [e.status, e.bucket].filter(Boolean).join(' · ')))
                .join('')}</ul></div>`
            : ''
        }
      </div>
    </details>
  </section>`;
}

function renderGitHubScopeStrip(scopeOpen = false) {
  const gh = meta?.github;
  if (!gh) return '';
  const idx = flowIndex();
  const incomplete = isGitHubScopeIncomplete(model);
  const badgeText = L(incomplete ? 'ghScope.badgeIncomplete' : 'ghScope.badgeVerified');
  const line = formatGitHubScopeLine(gh, currentLang);
  const metaParts = [
    L('ghScope.uniquePart', { unique: gh.uniqueFileCount ?? 0, expected: gh.expectedChangedFiles ?? 0 }),
    gh.duplicateFileCount > 0 ? L('ghScope.dupPart', { count: gh.duplicateFileCount }) : '',
    gh.baseAdvanced ? L('ghScope.baseAdvanced', { count: gh.behindBy || 0 }) : '',
  ].filter(Boolean);
  const safePath = (p) => (idx.isPathExcluded(p) ? L('common.maskedPath') : p);
  const formatEntry = (entry, extra = '') => {
    const label = entry.previousPath
      ? `${safePath(entry.previousPath)} → ${safePath(entry.path)}`
      : safePath(entry.path);
    return `<li><code>${h(label)}</code>${extra ? ' · ' + h(extra) : ''}</li>`;
  };
  const cov = gh.coverage || { analyzed: [], skipped: [], unverified: [] };
  const reasonLabel = (entry) =>
    L(`ghScope.reason.${entry.reason}`, { cap: entry.cap ?? gh.maxSourceFiles ?? 150, status: entry.httpStatus ?? 'error' });

  return `<section class="card gh-scope-bar ${incomplete ? 'is-incomplete' : ''}" id="gh-scope-bar" aria-label="${h(L('md.githubScopeTitle'))}">
    <div class="gh-scope-row">
      <span class="gh-scope-badge ${incomplete ? 'is-incomplete' : ''}">${h(badgeText)}</span>
      <strong>${h(line)}</strong>
    </div>
    <details class="gh-scope-details" id="gh-scope-details"${scopeOpen ? ' open' : ''}>
      <summary>${h(L('ghScope.detailsSummary', { meta: metaParts.join(' · ') }))}</summary>
      <div class="gh-scope-body">
        <div class="gh-scope-shas">
          <span>${h(L('ghScope.shaRow', { mergeBase: gh.mergeBaseSha || meta.baseSha || '', head: gh.headSha || meta.headSha || '' }))}</span>
          ${gh.baseAdvanced ? `<span>${h(L('ghScope.baseTipRow', { baseTip: gh.baseTipSha || '', count: gh.behindBy || 0 }))}</span>` : ''}
          ${gh.usedForkFallback ? `<span>${h(L('ghScope.forkFallbackNote'))}</span>` : ''}
          <span>${h(L('ghScope.contextNote'))}</span>
        </div>
        ${gh.duplicateFileCount > 0 ? `<p class="gh-scope-warn">${h(L('ghScope.duplicateWarn', { count: gh.duplicateFileCount, paths: (gh.duplicatePaths || []).map(safePath).join(', ') }))}</p>` : ''}
        ${gh.missingFileCount > 0 ? `<p class="gh-scope-warn">${h(L('ghScope.countMismatchMissing', { count: gh.missingFileCount, unique: gh.uniqueFileCount, expected: gh.expectedChangedFiles }))}</p>` : ''}
        ${gh.extraFileCount > 0 ? `<p class="gh-scope-warn">${h(L('ghScope.countMismatchExtra', { unique: gh.uniqueFileCount, expected: gh.expectedChangedFiles }))}</p>` : ''}
        ${cov.unverified?.length ? `<div class="gh-scope-group"><b>${h(L('ghScope.groupUnverified', { count: cov.unverified.length }))}</b><ul>${cov.unverified.map((e) => formatEntry(e, reasonLabel(e))).join('')}</ul></div>` : ''}
        ${cov.skipped?.length ? `<div class="gh-scope-group"><b>${h(L('ghScope.groupSkipped', { count: cov.skipped.length }))}</b><ul>${cov.skipped.map((e) => formatEntry(e, reasonLabel(e))).join('')}</ul></div>` : ''}
        ${cov.analyzed?.length ? `<div class="gh-scope-group"><b>${h(L('ghScope.groupAnalyzed', { count: cov.analyzed.length }))}</b><ul>${cov.analyzed.map((e) => {
          const tags = [
            e.previousPath ? L('ghScope.renamedTag') : '',
            e.patchTruncated ? L('ghScope.patchTruncatedTag') : '',
          ].filter(Boolean).join(', ');
          return formatEntry(e, tags);
        }).join('')}</ul></div>` : ''}
      </div>
    </details>
  </section>`;
}

function render(opts = {}) {
  observer?.disconnect();
  const isExpanded = Boolean(opts.expanded);
  $('#app').innerHTML = `<header><div class="top">
    <div class="brand">${logo}DiffFox</div><div class="sep"></div>
    <div class="repo">${ico('Github', 20)}<span>${h(meta.repo)}</span>
    ${meta.pr ? `<span class="pr">${ico('GitPullRequest', 14)} #${h(meta.pr)}</span>` : ''}</div>
    <div class="grow"></div>
    ${meta.demo ? `<span class="demo">${ico('FlaskConical', 15)} ${h(L('sourceTag.sample'))}</span>` : ''}
    ${renderLangSwitch()}
    ${ib('help', L('start.helpTitle'), 'CircleHelp')}
    ${isPrivateGitHubModel(model) ? '' : btn('agent-open', `<span>${h(L('agent.btn'))}</span>`, 'Terminal', 'outline', `aria-label="${h(L('agent.btn'))}" title="${h(L('agent.btn'))}"`)}
    ${isPrivateGitHubModel(model) ? '' : btn('ai-review', `<span>${h(L('review.aiReview'))}</span>`, 'Sparkles', 'ai-launch', `aria-label="${h(L('review.aiReview'))}" title="${h(L('review.aiReview'))}"`)}
    ${btn('switch-source', h(L('review.switchSource')), 'FolderOpen', 'outline openbtn')}</div>
    ${renderIdentityStrip(model, review?.importMeta)}</header>
    <main><section class="intro"><div class="intro-text"><h1>${h(meta.title)}</h1>
      <div class="meta"><span class="refs" title="${h((meta.baseSha || '') + ' / ' + (meta.headSha || ''))}">
        ${ico('GitBranch', 16)}<code>${h(meta.head)}</code> <span>${h(L('review.into'))}</span> <code>${h(meta.base)}</code></span>
        <i></i><button class="filecount" data-action="files">${ico('Files', 16)} ${h(L('review.filesChanged', { count: model.files.length }))}</button>
        ${colorCount({ added: total('added'), removed: total('removed') })}
        ${flags() ? btn('help', h(L('review.warnings', { count: flags() })), 'TriangleAlert', 'warning tiny') : ''}
      </div></div><div class="intro-actions"><div id="progress"></div>
      ${btn('export', h(L('review.exportSummary')), 'ClipboardCheck', 'primary')}</div></section>
    <div id="verdict" aria-live="polite"></div>
    <section class="card" id="business-summary" aria-label="${h(L('bsum.aria'))}"></section>
    <section class="card" id="risk-overview" aria-label="${h(L('overview.aria'))}"></section>
    <section class="card" id="flow-groups" aria-label="${h(L('fg.aria'))}"></section>
    <section class="card" id="cases" aria-label="${h(L('ev.title'))}"></section>
    <div id="lg-scope-slot">${renderLocalGitScopeStrip(Boolean(opts.scopeOpen))}</div>
    <div id="ghpriv-scope-slot">${renderPrivateGitHubScopeStrip()}</div>
    ${renderGitHubScopeStrip(Boolean(opts.scopeOpen))}
    <div class="workspace${isExpanded ? ' expanded' : ''}">
      <section class="canvas card"><div class="bar">
        <h2>${ico('Workflow', 20)} ${h(L('review.flowDiagram'))}</h2>
        <div id="modes"></div>
        <div class="actions">${ib('search', L('review.searchTitle'), 'Search')}${ib('expand', L(isExpanded ? 'review.collapseTitle' : 'review.expandTitle'), isExpanded ? 'Shrink' : 'Expand')}</div>
      </div>
      <div class="field"><div id="stage"></div><span id="scope"></span>
        <div class="zoom">${ib('minus', L('review.zoomOut'), 'Minus')}<button id="percent" data-action="fit" title="${h(L('review.fitTitle'))}">100%</button>${ib('plus', L('review.zoomIn'), 'Plus')}<div class="sep"></div>${ib('fit', L('review.fit'), 'Scan')}</div>
      </div>
      <footer>${['modified', 'added', 'removed', 'same'].map((state) => `<span class="${state}"><i></i>${h(stateText(state))}</span>`).join('')}
      <div class="grow"></div>${ib('help', L('review.howToRead'), 'Info')}</footer></section>
      <aside class="card" id="side"></aside></div>
    </main>`;
  bindStage();
  refresh({ viewport: opts.viewport || null });
  const stage = $('#stage');
  lastStageSize = stage ? `${stage.clientWidth}x${stage.clientHeight}` : '';
  observer = new ResizeObserver(() => {
    const s = $('#stage');
    if (!s) return;
    const size = `${s.clientWidth}x${s.clientHeight}`;
    if (size === lastStageSize) return;
    lastStageSize = size;
    fit();
  });
  if (stage) observer.observe(stage);
}
function refresh(opts = {}) {
  $('#modes').innerHTML = buttons(
    [
      ['old', L('common.beforePr')],
      ['current', L('common.afterPr')],
      ['both', L('common.compare')],
    ],
    mode,
    'mode',
  );
  const k = complete(),
    n = rows.length;
  const idx = flowIndex();
  $('#progress').innerHTML =
    `<span class="ring" style="--p:${n ? (360 * k) / n : 0}deg"></span><span>${h(L('review.checkedCount', { done: k, total: n }))}</span>`;
  draw(
    model,
    mode,
    panel?.node || '',
    panel?.row != null && rows[panel.row] ? rows[panel.row].ids : [],
    {
      isNodeExcluded: (node) => idx.isNodeExcluded(node),
      maskText: (text, path) => idx.maskLine(text, path),
    },
    { lang: currentLang, viewport: opts.viewport || null },
  );
  side();
}
function side() {
  refreshAdvice();
  const area = $('#side');
  if (panel) area.innerHTML = inspector();
  else {
    area.innerHTML = `<nav>${[
      ['checks', L('review.tabChecks'), 'ListChecks'],
      ['files', L('review.tabFiles'), 'Files'],
      ['notes', L('review.tabNotes'), 'MessageSquare'],
    ]
      .map(([id, title, icon]) =>
        btn(
          'tab',
          h(title) + (id === 'notes' && review.notes.length ? ' (' + review.notes.length + ')' : ''),
          icon,
          tab === id ? 'selected' : '',
          `data-val="${id}"`,
        ),
      )
      .join('')}</nav>
      <div class="scroll">${tab === 'checks' ? checks() : tab === 'files' ? files() : notes()}</div>`;
  }
  if ($('#result-note'))
    $('#result-note').oninput = (e) => {
      const r = rows[panel?.row];
      if (!r || flowIndex().isRowExcluded(r)) return;
      (review.results[r.key] ??= {}).note = e.target.value;
      save();
    };
  if ($('#file-search'))
    $('#file-search').oninput = (e) => ($('#file-list').innerHTML = fileList(e.target.value));
  for (const ta of area.querySelectorAll('textarea[data-conflict-key]')) {
    ta.oninput = (e) => {
      const ck = e.target.dataset.conflictKey;
      if (!ck) return;
      const conflict = (meta?.github?.context?.conflicts || []).find((c) => c.key === ck) || null;
      recordConflictNote(review, conflict, e.target.value, ck);
      save();
    };
  }
}
function rowButton(r) {
  const idx = flowIndex();
  const state = review.results[r.key]?.status;
  const lead = r.kind === 'impact' ? ico('Network', 17) : '<i class="empty-circle"></i>';
  const first = byId(r.ids[0]);
  const last = r.ids.length ? byId(r.ids.at(-1)) : null;
  const titleText = safeRowText(r, idx);
  const flowStatus = r.kind === 'impact' ? idx.getRowStatus(r) : null;
  const aria =
    r.kind === 'impact'
      ? `${titleText} · ${safeNodePath(first, idx)} · ${flowStatus?.summaryText || ''}`
      : titleText;
  return `<button data-action="row" ${at(rows.indexOf(r))} class="taskrow ${r.kind} ${state || ''}" aria-label="${h(aria)}">
    <span class="lead">${state === 'pass' ? ico('CircleCheck', 19) : state === 'fail' ? ico('CircleAlert', 19) : lead}</span>
    <span class="rbody">${r.kind === 'task' ? h(titleText) : `<strong>${h(titleText)}</strong>`}
    ${
      r.kind === 'impact'
        ? `<small>${h(safeNodePath(first, idx))} · ${h(safeNodeName(last, idx))}${idx.isNodeExcluded(last) ? '' : '()'}</small>${flowStatus ? `<span class="flow-status-tag">${h(flowStatus.summaryText)}</span>` : ''}`
        : `<small>${first ? `<code>${h(safeNodeName(first, idx))}${first.kind === 'function' && !idx.isNodeExcluded(first) ? '()' : ''}</code>${r.ids.length > 1 ? ' +' + (r.ids.length - 1) : ''}` : h(L('review.unlinkedCode'))}</small>`
    }
    </span>${ico('ChevronRight', 16)}</button>`;
}
function renderGitHubSideContext() {
  const gh = meta?.github;
  if (!gh || (!gh.ci && !gh.context)) return '';
  const idx = flowIndex();
  const safeUrl = (raw) => {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'https:' && (u.hostname === 'github.com' || u.hostname === 'api.github.com')
        ? u.toString()
        : '';
    } catch {
      return '';
    }
  };
  const parts = [];

  // 1. HEAD CI card (immediately visible beside the flow diagram)
  if (gh.ci) {
    const ci = gh.ci;
    const scopeCtx = createRevocationContext(model, review);
    const ciAllRevoked = Boolean(
      scopeCtx.ciChecksRevoked && scopeCtx.ciStatusesRevoked && scopeCtx.ciActionsRevoked,
    );
    const shaShort = String(ci.headSha || meta.headSha || '').slice(0, 8);
    if (ciAllRevoked) {
      parts.push(`<section class="gh-side-card gh-ci-card is-warn" id="gh-ci-card" data-ci-revoked="true" aria-label="${h(L('ci.title'))}">
        <div class="gh-card-head">
          <span class="gh-ci-badge is-warn">${h(L('fg.badge.missing_data'))}</span>
          <code>${h(shaShort)}</code>
          <div class="grow"></div>
        </div>
        <p class="gh-inline-warn">${h(L('fg.fullRevoked.reason'))}</p>
      </section>`);
    } else {
      const visibleCheckRuns = scopeCtx.ciChecksRevoked
        ? []
        : (ci.checkRuns || [])
            .map((cr, i) => ({
              cr,
              ciId: `pr-ci-cr:${Number.isSafeInteger(cr?.id) ? cr.id : sha256Hex16(String(cr?.id ?? i))}`,
            }))
            .filter(({ cr }) =>
              cr && isSourcePermitted({ kind: 'ci_check', checkName: cr.name, sha: shaShort }, scopeCtx),
            );
      const visibleStatuses = scopeCtx.ciStatusesRevoked
        ? []
        : (ci.statuses || [])
            .map((st, i) => ({
              st,
              ciId: `pr-ci-st:${sha256Hex16(String(st?.context || i))}`,
            }))
            .filter(({ st }) =>
              st && isSourcePermitted({ kind: 'ci_status', checkName: st.context, sha: shaShort }, scopeCtx),
            );
      const totalChecks = visibleCheckRuns.length + visibleStatuses.length;
      const badgeCls =
        ci.rollup === 'passed' ? 'is-pass' : ci.rollup === 'failed' || ci.rollup === 'sha_mismatch' ? 'is-fail' : 'is-warn';
      const anomalyList = (ci.incompleteReasons || []).map((r) => L(`ci.reason.${r}`) || r).join(', ');
      const anyCiPartialRevoked = Boolean(scopeCtx.ciChecksRevoked || scopeCtx.ciStatusesRevoked);
      parts.push(`<section class="gh-side-card gh-ci-card ${badgeCls}" id="gh-ci-card" aria-label="${h(L('ci.title'))}">
      <div class="gh-card-head">
        <span class="gh-ci-badge ${badgeCls}">${h(L(`ci.rollup.${ci.rollup}`))}</span>
        <code>${h(shaShort)}</code>
        <div class="grow"></div>
        ${btn('retry-github-pr', h(L('ci.retryBtn')), 'RotateCcw', 'outline tiny')}
      </div>
      <div class="gh-card-meta">${h(L('ci.countsLine', { passed: ci.counts?.passed ?? 0, failed: ci.counts?.failed ?? 0, pending: ci.counts?.pending ?? 0, skipped: ci.counts?.skipped ?? 0 }))}</div>
      ${anyCiPartialRevoked ? `<p class="gh-inline-warn">${h(L('overview.item.privatePermReason'))}</p>` : ''}
      ${ci.incompleteReasons?.length ? `<p class="gh-inline-warn">${h(L('ci.anomaliesLabel', { list: anomalyList }))}</p>` : ''}
      ${ci.rerunVerification?.budgetExhausted ? `<p class="gh-inline-warn">${h(L('ci.rerunBudgetWarn', { reason: L(`ci.reason.${ci.rerunVerification.budgetReason}`) || ci.rerunVerification.budgetReason }))}</p>` : ''}
      ${ci.shaMismatchItems?.length ? `<p class="gh-inline-warn">${h(L('ci.shaMismatchLabel', { count: ci.shaMismatchItems.length }))}</p>` : ''}
      ${
        totalChecks > 0
          ? `<details class="gh-side-details" data-detail-id="ci-list"><summary>${h(L('ci.detailsSummary', { total: totalChecks }))}</summary>
              <ul class="gh-ci-list">
                ${visibleCheckRuns
                  .map(({ cr, ciId }) => {
                    const tags = [
                      cr.checkSuiteId ? `suite #${cr.checkSuiteId}` : '',
                      cr.attemptCount > 1
                        ? L('ci.observedAttempts', { count: cr.attemptCount, plus: cr.attemptTruncated ? '+' : '' })
                        : '',
                      cr.rerunUnverified ? `${L('ci.badge.rerunUnverified')} (${L(`ci.reason.${cr.rerunUnverifiedReason}`) || cr.rerunUnverifiedReason})` : '',
                      cr.orderUncertain ? L('ci.badge.orderUncertain') : '',
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return `<li class="gh-ci-item is-${h(cr.state)}" data-ci-id="${h(ciId)}"><strong>${h(cr.name)}</strong> <span class="gh-ci-state">${h(cr.state)}</span>${tags ? `<small>${h(tags)}</small>` : ''}</li>`;
                  })
                  .join('')}
                ${visibleStatuses.length ? `<li class="gh-ci-note">${h(L('ci.latestPerContextOnly'))}</li>` : ''}
                ${visibleStatuses
                  .map(({ st, ciId }) => `<li class="gh-ci-item is-${h(st.state)}" data-ci-id="${h(ciId)}"><strong>${h(st.context)}</strong> <span class="gh-ci-state">${h(st.state)}</span>${st.description ? `<small>${h(st.description)}</small>` : ''}</li>`)
                  .join('')}
              </ul>
            </details>`
          : ''
      }
    </section>`);
    }
  }

  // 2. Conflicts & missing evidence card (uses unified reconcileConflictDecisions)
  if (gh.context) {
    const ctx = gh.context;
    const audit = reconcileConflictDecisions(model, review);
    const badIssues = (ctx.issues || []).filter((i) => i.status !== 'ok' && i.status !== 'pull_request_ref');
    const hasMissingOrConflicts =
      ctx.missingIssue || badIssues.length > 0 || (ctx.cappedRefs?.length || 0) > 0 || audit.entries.length > 0;

    if (hasMissingOrConflicts) {
      parts.push(`<section class="gh-side-card gh-conflict-card" aria-label="${h(L('ctx.conflictsTitle'))}">
        <div class="gh-card-head"><strong>${h(L('ctx.conflictsTitle'))}</strong></div>
        ${ctx.missingIssue ? `<p class="gh-inline-warn">${h(L('issue.missingLabel'))}</p>` : ''}
        ${badIssues.map((i) => `<p class="gh-inline-warn"><strong>${h(i.displayRef)}</strong> (${h(i.key)}): ${h(L(`issue.status.${i.status}`) || i.status)}</p>`).join('')}
        ${ctx.cappedRefs?.length ? `<p class="gh-inline-warn">${h(L('ctx.cappedHint', { count: ctx.cappedRefs.length, refs: ctx.cappedRefs.map((r) => r.displayRef).join(', ') }))}</p>` : ''}
        ${audit.entries
          .map((entry) => {
            const c = entry.conflict;
            const left = c?.left || entry.saved?.left;
            const right = c?.right || entry.saved?.right;
            const subject = c?.displaySubject || entry.saved?.displaySubject || entry.saved?.subject || entry.key;
            const firstNodeId = (c?.matchedNodeIds || []).find((nid) => nodes.has(nid) && !idx.isNodeExcluded(byId(nid)));
            const isStale = entry.status.startsWith('stale_');
            const leftHref = safeUrl(left?.url);
            const rightHref = safeUrl(right?.url);
            const noteVal = entry.note || '';
            return `<article class="gh-conflict-item status-${h(entry.status)}">
              <div class="gh-conflict-head">
                <span class="tag-conflict">${h(L('conflict.badge'))}</span>
                <span class="tag-status status-${h(entry.status)}">${h(L(`conflict.status.${entry.status}`))}</span>
                <code>${h(subject)}</code>
              </div>
              ${isStale ? `<p class="gh-inline-warn">${h(L('conflict.staleHint'))} ${entry.affectedRefs?.length ? `(${h(entry.affectedRefs.join(', '))})` : ''}</p>` : ''}
              <div class="gh-quote-pair">
                ${left ? `<div class="gh-quote-box"><b>${leftHref ? `<a href="${h(leftHref)}" target="_blank" rel="noopener noreferrer">${h(formatConflictSourceLabel(left))}</a>` : h(formatConflictSourceLabel(left))}</b><q>${h(left.quote)}</q></div>` : ''}
                ${right ? `<div class="gh-quote-box"><b>${rightHref ? `<a href="${h(rightHref)}" target="_blank" rel="noopener noreferrer">${h(formatConflictSourceLabel(right))}</a>` : h(formatConflictSourceLabel(right))}</b><q>${h(right.quote)}</q></div>` : ''}
              </div>
              <div class="row wrap gh-conflict-actions">
                ${firstNodeId ? btn('jump-context-code', h(L('ctx.viewCode')), 'CodeXml', 'outline tiny', `data-node-id="${h(firstNodeId)}"`) : ''}
                ${c
                  ? getConflictDecisionOptions(c)
                      .map((opt) => {
                        const label =
                          opt.decision === 'follow_source'
                            ? L('conflict.decision.follow_source', { source: opt.sourceLabel })
                            : L(`conflict.decision.${opt.decision}`);
                        const isActive =
                          entry.status === 'valid' &&
                          (opt.decision === 'follow_source'
                            ? entry.chosenRef === opt.chosenRef
                            : entry.saved?.decision === opt.decision);
                        const extra =
                          `data-conflict-key="${h(entry.key)}" data-val="${opt.decision}"` +
                          (opt.chosenRef ? ` data-chosen-ref="${h(opt.chosenRef)}"` : '');
                        return btn('conflict-decide', h(label), '', isActive ? 'active tiny' : 'outline tiny', extra);
                      })
                      .join('')
                  : btn('conflict-ack-obsolete', h(L('ctx.dismissObsolete')), 'Check', 'outline tiny', `data-conflict-key="${h(entry.key)}"`)}
              </div>
              <label class="gh-conflict-note">${h(L('ctx.decisionNoteLabel'))}
                <textarea rows="2" data-conflict-key="${h(entry.key)}" data-conflict-subject="${h(subject)}" placeholder="${h(L('ctx.decisionNotePlaceholder'))}">${h(noteVal)}</textarea>
              </label>
            </article>`;
          })
          .join('')}
      </section>`);
    }

    // 3. Requirements with verifiable provenance & unmentioned changed code
    const reqs = ctx.requirements || [];
    const unm = ctx.unmentionedChanges || [];
    if (reqs.length > 0 || unm.length > 0 || ctx.untrustedWarnings?.length) {
      parts.push(`<section class="gh-side-card gh-req-card" aria-label="${h(L('ctx.title'))}">
        <div class="gh-card-head"><strong>${h(L('ctx.title'))}</strong></div>
        ${ctx.untrustedWarnings?.length ? `<p class="gh-inline-warn">${h(L('ctx.untrustedWarn', { flags: ctx.untrustedWarnings.join(', ') }))}</p>` : ''}
        <ul class="gh-req-list">
          ${reqs
            .map((req) => {
              const isExplicit = req.origin === 'explicit';
              const srcHref = safeUrl(req.source?.url);
              const firstNodeId = (req.matchedNodeIds || []).find((nid) => nodes.has(nid) && !idx.isNodeExcluded(byId(nid)));
              const label = isExplicit ? L('req.explicit') : L('req.inferred');
              return `<li class="gh-req-item ${isExplicit ? 'is-explicit' : 'is-inferred'}">
                <div class="gh-req-top">
                  <span class="${isExplicit ? 'tag-explicit' : 'tag-inferred'}">${h(label)}</span>
                  <span>${h(req.text)}</span>
                </div>
                <div class="gh-req-meta">
                  ${srcHref ? `<a href="${h(srcHref)}" target="_blank" rel="noopener noreferrer">${h(req.source?.displayRef || req.source?.ref || '')}</a>` : h(req.source?.displayRef || '')}
                  ${req.checkedInSource ? `<small>(${h(L('ctx.checkedInfo'))})</small>` : ''}
                  ${firstNodeId ? btn('jump-context-code', h(L('ctx.viewCode')), 'CodeXml', 'link tiny', `data-node-id="${h(firstNodeId)}"`) : ''}
                </div>
                <details class="gh-side-details" data-detail-id="req-${h(req.id)}"><summary>${h(L('ctx.viewQuote'))}</summary><q>${h(req.quote)}</q></details>
              </li>`;
            })
            .join('')}
        </ul>
        ${
          unm.length
            ? `<div class="gh-unmentioned"><b>${h(L('ctx.unmentionedTitle'))} (${unm.length})</b><ul>
                ${unm
                  .map((item) => {
                    const excluded = idx.isNodeExcluded(item.nodeId) || idx.isPathExcluded(item.path);
                    const locLabel = excluded ? L('common.maskedPath') : formatLocationLabel(item.location, currentLang);
                    return `<li><span class="tag-inferred">${h(L('req.inferred'))}</span> ${excluded ? h(L('common.masked')) : btn('jump-context-code', h(`${item.name} · ${locLabel}`), 'CodeXml', 'link tiny', `data-node-id="${h(item.nodeId)}"`)}</li>`;
                  })
                  .join('')}
              </ul></div>`
            : ''
        }
      </section>`);
    }
  }

  return parts.length ? `<div class="gh-side-stack">${parts.join('')}</div>` : '';
}

function checks() {
  const idx = flowIndex();
  const tasks = taskRows(),
    risks = rows.filter((r) => r.kind === 'impact');
  const tests = model.impacts.filter((i) => i.test);
  return `${renderGitHubSideContext()}<section class="group"><div class="group-head"><span class="purple">${ico('Target', 19)}</span>
    <h3>${h(L('review.taskReqs'))}</h3><span class="num">${tasks.length}</span><div class="grow"></div>${ib('edit', L('review.editReqs'), 'Pencil')}</div>
    ${tasks.length ? tasks.map(rowButton).join('') : btn('edit', h(L('review.addTaskReqs')), 'Plus', 'outline wide')}</section>
    <section class="group"><div class="group-head"><span class="orange">${ico('Network', 19)}</span>
    <h3>${h(L('review.impactFlows'))}</h3><span class="num">${risks.length}</span></div>
    ${risks.length ? risks.map(rowButton).join('') : `<p>${h(L('review.noImpacts'))}</p>`}</section>
    ${tests.length ? `<section class="group"><h3>${h(L('review.testsWithPath'))}</h3>${tests.map((t) => btn('node', h(safeNodePath(byId(t.id), idx)), 'FlaskConical', 'link', at(indexOf(t.id)))).join('')}</section>` : ''}
    <button class="limits" data-action="help">${ico('Info', 16)}<span>${h(L('review.staticFoot', { count: model.stats.headFiles }))}</span>${ico('ChevronRight', 14)}</button>`;
}
function fileList(q = '') {
  const idx = flowIndex();
  const query = q.toLowerCase();
  const paths = model.files.filter((f) => {
    const excluded = idx.isPathExcluded(f.path);
    if (!query) return true;
    if (excluded) return false;
    return f.path.toLowerCase().includes(query);
  });
  return (
    paths
      .map((f) => {
        const excluded = idx.isPathExcluded(f.path);
        const label = excluded ? L('common.maskedPath') : f.path;
        return `<button data-action="file" ${at(model.files.indexOf(f))} class="file-row" aria-label="${h(label)}">
    ${ico(review.viewed.includes(f.path) ? 'CircleCheck' : 'FileDiff')}<span>${h(label)}</span>${excluded ? '<span class="flow-status-tag">excluded_path</span>' : colorCount(f)}</button>`;
      })
      .join('') || `<p>${h(L('review.noMatchingFiles'))}</p>`
  );
}
function extraChecks() {
  const idx = flowIndex();
  const { changed, unlinked, conditions, removed } = coverage(model, rows);
  const item = (n) =>
    btn(
      'node',
      h(safeNodeName(n, idx)) + ' · ' + h(safeLocation(n, idx)),
      'SquareFunction',
      'link tiny',
      at(indexOf(n.id)),
    );
  const edge = (e) =>
    btn(
      'edge',
      h(safeNodeName(byId(e.from), idx)) + ' → ' + h(safeNodeName(byId(e.to), idx)),
      'Route',
      'link tiny',
      at(indexOf(e.from)),
    );
  const group = (title, data, renderItem) =>
    data.length
      ? `<details><summary>${h(title)} (${data.length})</summary>
      ${data.map(renderItem).join('')}</details>`
      : '';
  return `<section class="group"><h3>${h(L('review.coverageCheck'))}</h3>
    <p>${h(L('review.coverageText', { linked: changed.length - unlinked.length, total: changed.length }))}</p>
    ${group(L('review.unlinkedToTask'), unlinked, item)}
    ${group(L('review.removedCalls'), removed, edge)}
    ${group(L('review.changedGuards'), conditions, edge)}</section>`;
}
function files() {
  return `<section class="group"><h3>${h(L('review.viewedFiles', { done: review.viewed.length, total: model.files.length }))}</h3>
    <input id="file-search" type="search" placeholder="${h(L('review.searchPath'))}" aria-label="${h(L('review.searchPath'))}">
    <div id="file-list">${fileList()}</div>
    <p>${h(L('review.testFilesChanged', { count: model.files.filter((f) => f.test).length }))}</p>
    ${btn('help', h(L('review.analysisScope')), 'Info', 'link')}</section>${extraChecks()}`;
}
function notes() {
  const idx = flowIndex();
  const inline = review.notes.map((n, i) => {
    const excluded = idx.isLocationExcluded(n.location);
    const displayLoc = excluded ? L('common.maskedPath') : formatLocationLabel(n.location, currentLang);
    return `<article><div class="row"><b>${h(displayLoc)}</b><div class="grow"></div>
    ${excluded ? '' : ib('edit-note', L('review.editNote'), 'Pencil', at(i))}${ib('remove-note', L('review.deleteNote'), 'Trash2', at(i))}</div><p>${h(excluded ? L('common.maskedNote') : n.text)}</p></article>`;
  });
  const feedback = rows
    .filter((r) => review.results[r.key]?.note)
    .map((r) => {
      const noteState = formatRowNoteState(r, review.results[r.key].note, idx);
      return `<article>
    ${btn('row', h(safeRowText(r, idx)), 'MessageSquare', 'link', at(rows.indexOf(r)))}<p>${h(noteState.displayText)}</p></article>`;
    });
  return `<section class="group"><h3>${h(L('review.yourNotes'))}</h3>${
    [...inline, ...feedback].join('') || `<p>${h(L('review.emptyNotes'))}</p>`
  }
    ${btn('note', h(L('review.addGeneralNote')), 'Plus', 'outline wide')}</section>`;
}

function sourceLines(
  before = '',
  after = '',
  a = 1,
  b = 1,
  path = '',
  full = false,
  citation = null,
  sidePresence = { hasOld: true, hasCurrent: true },
  opts = {},
) {
  const MAX_LINES = 2800;
  const HEAD_PREVIEW = 40;
  const CITE_PAD = 40;
  const revokedOldLines = opts?.revokedOldLines || null;
  const revokedCurLines = opts?.revokedCurLines || null;
  const { chunks } = fileDiff(before, after);
  const citeStart =
    citation && Number.isSafeInteger(citation.line) && citation.line > 0 ? citation.line : null;
  const citeEnd =
    citeStart !== null
      ? Number.isSafeInteger(citation?.endLine) && citation.endLine >= citeStart
        ? citation.endLine
        : citeStart
      : null;

  // Build visible diff entries with exact 1-based line numbers while stripping revoked lines/sentinels.
  const entries = [];
  let oa = a;
  let ob = b;
  let firstCitedIdx = -1;
  let lastCitedIdx = -1;

  for (const c of chunks) {
    const lines = c.value.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const start = citation?.side === 'old' ? oa : ob;
    const citedChunk =
      citeStart !== null && citeStart < start + lines.length && citeEnd >= start;
    const skip = full && !citedChunk && !c.added && !c.removed && lines.length > 16;
    for (let i = 0; i < lines.length; i++) {
      if (skip && i === 5) {
        const size = lines.length - 10;
        entries.push({ type: 'gap', size });
        oa += size;
        ob += size;
        i += size - 1;
        continue;
      }
      const old = c.added || !sidePresence.hasOld ? null : oa++;
      const current = c.removed || !sidePresence.hasCurrent ? null : ob++;
      const rawLine = lines[i];
      const oldRevoked = old !== null && revokedOldLines?.has(old);
      const curRevoked = current !== null && revokedCurLines?.has(current);
      // Fail-closed: never emit revoked lines or internal sentinel strings into DOM.
      if (typeof rawLine === 'string' && rawLine.startsWith(REVOKED_LINE_SENTINEL)) continue;
      if (c.removed && oldRevoked) continue;
      if (c.added && curRevoked) continue;
      if (!c.added && !c.removed && oldRevoked && curRevoked) continue;

      const highlighted =
        citeStart !== null &&
        ((citation.side === 'old' && old !== null && old >= citeStart && old <= citeEnd) ||
          (citation.side === 'current' &&
            current !== null &&
            current >= citeStart &&
            current <= citeEnd));
      const oldDisplay = oldRevoked ? null : old;
      const curDisplay = curRevoked ? null : current;
      const oldSide = c.removed || (highlighted && citation.side === 'old') || (curDisplay === null && oldDisplay !== null);
      const lineNo = oldSide ? oldDisplay : curDisplay;
      if (highlighted) {
        if (firstCitedIdx < 0) firstCitedIdx = entries.length;
        lastCitedIdx = entries.length;
      }
      entries.push({
        type: 'line',
        old: oldDisplay,
        current: curDisplay,
        oldSide,
        lineNo,
        added: c.added && !oldRevoked,
        removed: c.removed && !curRevoked,
        highlighted,
        text: rawLine,
      });
    }
  }

  const renderEntry = (en) => {
    if (en.type === 'gap') {
      return `<span class="gap">${h(L('review.unchangedGap', { count: en.size }))}</span>`;
    }
    const lineNo = en.lineNo;
    const oldSide = en.oldSide;
    const location = path + ':' + lineNo + (oldSide ? ' (trước PR)' : '');
    const displayLocation = formatLocationLabel(location, currentLang);
    return `<button class="line ${en.highlighted ? 'cited ' : ''}${en.added ? 'ins' : en.removed ? 'del' : ''}" data-action="line" data-loc="${h(location)}" title="${h(L('review.addNoteAt', { location: displayLocation }))}"><i>${en.old ?? ''}</i><i>${en.current ?? ''}</i><em>${en.added ? '+' : en.removed ? '−' : ' '}</em><code>${h(en.text) || ' '}</code></button>`;
  };

  // Preserve citation target even when >2,800 diff lines appear before the cited range.
  if (lastCitedIdx >= 0 && lastCitedIdx >= MAX_LINES - 1) {
    let text = '';
    const headEnd = Math.min(HEAD_PREVIEW, entries.length);
    const winStart = Math.max(headEnd, firstCitedIdx - CITE_PAD);
    const winEnd = Math.min(entries.length, lastCitedIdx + 1 + CITE_PAD);
    for (let i = 0; i < headEnd; i++) text += renderEntry(entries[i]);
    if (winStart > headEnd) {
      let omittedCount = 0;
      for (let i = headEnd; i < winStart; i++) {
        omittedCount += entries[i].type === 'gap' ? entries[i].size : 1;
      }
      text += `<span class="gap">${h(L('review.omittedDiffGap', { count: omittedCount }))}</span>`;
    }
    for (let i = winStart; i < winEnd; i++) text += renderEntry(entries[i]);
    if (winEnd < entries.length) {
      text += `<span class="gap">${h(L('review.truncatedDiff'))}</span>`;
    }
    return text;
  }

  let text = '';
  let count = 0;
  for (const en of entries) {
    if (en.type === 'gap') {
      text += renderEntry(en);
      continue;
    }
    if (++count > MAX_LINES) return text + `<span class="gap">${h(L('review.truncatedDiff'))}</span>`;
    text += renderEntry(en);
  }
  return text;
}
function citationHeader(f) {
  if (!f) return '';
  const idx = flowIndex();
  const masked = idx.isPathExcluded(f.file || f.path) || idx.isLocationExcluded(f.location);
  const loc = masked ? L('common.maskedPath') : formatLocationLabel(f.location, currentLang);
  const quote = masked ? L('common.maskedQuote') : f.quote;
  if (f.evidence)
    return `<div class="ai-citation"><b>${h(f.title)}</b><code>${h(loc)} · ${h(quote)}</code></div>`;
  return `<div class="ai-citation"><b>${ico('Sparkles', 15)} ${h(f.title)}</b>
    <code>${h(loc)} · ${h(quote)}</code>
    ${btn('filter-advice', h(L('review.backToAi')), 'ChevronRight', 'link tiny', 'data-val="ai"')}</div>`;
}
function diff(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  const a = n.old,
    b = n.current;
  if (n.kind === 'module') {
    const fileIdx = model.files.findIndex((f) => f.path === n.path);
    const f = fileIdx >= 0 ? model.files[fileIdx] : null;
    if (f && panel.citation?.line > 0) {
      const sanOld = idx.sanitizeSideCode(idx.maskCode(f.old, f.path), f.path, 'old', 1, n.id);
      const sanCur = idx.sanitizeSideCode(idx.maskCode(f.current, f.path), f.path, 'current', 1, n.id);
      if (!sanOld.hasSide && !sanCur.hasSide) return redactedBox();
      return `<div class="codebox">${sourceLines(sanOld.code, sanCur.code, 1, 1, f.path, false, panel.citation, { hasOld: sanOld.hasSide, hasCurrent: sanCur.hasSide }, { revokedOldLines: sanOld.revokedLines, revokedCurLines: sanCur.revokedLines })}</div>`;
    }
    return `<p>${h(L('ins.moduleHint'))}</p>${fileIdx >= 0 ? btn('file', h(L('ins.fullFileDiff')), 'FileDiff', 'link tiny', at(fileIdx)) : ''}`;
  }
  const sanOld = idx.sanitizeSideCode(idx.maskCode(a?.code, n.path), n.path, 'old', a?.line || 1, n.id);
  const sanCur = idx.sanitizeSideCode(idx.maskCode(b?.code, n.path), n.path, 'current', b?.line || 1, n.id);
  if (!sanOld.hasSide && !sanCur.hasSide) return redactedBox();
  return `<div class="codebox">${sourceLines(sanOld.code, sanCur.code, a?.line || 1, b?.line || 1, n.path, false, panel.citation, { hasOld: sanOld.hasSide, hasCurrent: sanCur.hasSide }, { revokedOldLines: sanOld.revokedLines, revokedCurLines: sanCur.revokedLines })}</div>`;
}
function isRangeRevoked(idx, filePath, side, startLine, endLine, nodeId) {
  const s = Number.isSafeInteger(startLine) && startLine > 0 ? startLine : 1;
  const e = Number.isSafeInteger(endLine) && endLine >= s ? endLine : s;
  for (let ln = s; ln <= e; ln++) {
    if (idx.isLineRevoked(filePath, side, ln, nodeId)) return true;
  }
  return false;
}
function isGuardRevoked(idx, filePath, side, entry, nodeId, san) {
  if (!entry?.guard) return false;
  if (Array.isArray(entry.guardSpans) && entry.guardSpans.length > 0) {
    return entry.guardSpans.some(
      (sp) => Array.isArray(sp) && sp.length >= 2 && isRangeRevoked(idx, filePath, side, sp[0], sp[1], nodeId),
    );
  }
  // Legacy models without guardSpans fail closed whenever any line on the side is revoked.
  return Boolean(san?.anyRevoked);
}
function isEntryRevoked(idx, filePath, side, entry, nodeId, san, textValue = '') {
  if (!san?.hasSide) return true;
  if (Number.isSafeInteger(entry?.endLine) && entry.endLine >= entry.line) {
    return isRangeRevoked(idx, filePath, side, entry.line, entry.endLine, nodeId);
  }
  if (idx.isLineRevoked(filePath, side, entry.line, nodeId)) return true;
  if (!san.anyRevoked) return false;
  // Legacy models without endLine: allow only if the entire text can be verified on the single permitted line.
  const normSingle = String(textValue || '').replace(/\s+/g, ' ').trim();
  if (!normSingle) return true;
  const lineStart = Number.isSafeInteger(san.startLine) && san.startLine > 0 ? san.startLine : 1;
  const rawLines = String(san.code || '').replace(/\r\n/g, '\n').split('\n');
  const lineIdx = Array.isArray(san.lineNumbers)
    ? san.lineNumbers.indexOf(entry.line)
    : entry.line - lineStart;
  const singleLine = lineIdx >= 0 ? rawLines[lineIdx] : undefined;
  if (typeof singleLine !== 'string' || singleLine.startsWith(REVOKED_LINE_SENTINEL)) return true;
  return !singleLine.replace(/\s+/g, ' ').includes(normSingle);
}
function logic(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  const blocks = ['old', 'current']
    .map((side) => {
      const v = n[side];
      if (!v) return null;
      const startLine = Number.isSafeInteger(v.line) && v.line > 0 ? v.line : 1;
      const san = idx.sanitizeSideCode(v.code, n.path, side, startLine, n.id, {
        statementSpans: v.statementSpans,
        isModule: n.kind === 'module',
      });
      if (!san.hasSide) return null;
      san.startLine = startLine;
      const safeSteps = (v.steps || []).filter(
        (s) => !isEntryRevoked(idx, n.path, side, s, n.id, san, s.text),
      );
      return `<h4>${h(L(side === 'old' ? 'common.beforePr' : 'common.afterPr'))}</h4><div class="steps">${safeSteps.map((s) => {
        const showGuard = s.guard && !isGuardRevoked(idx, n.path, side, s, n.id, san);
        return `<div><i>${ico(s.kind === 'branch' ? 'Split' : s.kind === 'return' ? 'Undo2' : 'CodeXml', 14)}</i><div><small>${h(L('ins.line', { line: s.line }))}${showGuard ? ' · ' + h(idx.maskLine(s.guard, n.path)) : ''}</small><code>${h(idx.maskLine(s.text, n.path))}</code></div></div>`;
      }).join('') || `<p>${h(L('ins.noSteps'))}</p>`}</div>`;
    })
    .filter(Boolean);
  if (blocks.length === 0) return redactedBox();
  return blocks.join('') + `<p>${h(L('ins.stepsHint'))}</p>`;
}
function pathView(p) {
  const idx = flowIndex();
  return ['old', 'current']
    .map(
      (side) =>
        `<div class="path"><small>${h(L(side === 'old' ? 'common.beforePr' : 'common.afterPr'))}</small>${p[side]?.map((id) => btn('related', h(safeNodeName(byId(id), idx)), '', 'chip', at(indexOf(id)))).join(ico('ChevronRight', 13)) || h(L('ins.noPath'))}</div>`,
    )
    .join('');
}
function connections(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  const edges = model.edges.filter((e) => e.from === n.id || e.to === n.id);
  const rendered = edges
    .map((e) => {
      const outgoing = e.from === n.id,
        target = outgoing ? e.to : e.from,
        targetNode = byId(target),
        fromNode = byId(e.from),
        fromExcluded = Boolean(fromNode && idx.isNodeExcluded(fromNode)),
        targetExcluded = idx.isNodeExcluded(targetNode || target);
      if (fromExcluded) return '';
      const renderSideRows = (side) => {
        if (!Array.isArray(e[side]) || e[side].length === 0) return '';
        const fromSideObj = fromNode?.[side];
        const fromStart = Number.isSafeInteger(fromSideObj?.line) && fromSideObj.line > 0 ? fromSideObj.line : 1;
        const fromSan = fromSideObj
          ? idx.sanitizeSideCode(fromSideObj.code, fromNode.path, side, fromStart, fromNode.id, {
              statementSpans: fromSideObj.statementSpans,
              isModule: fromNode.kind === 'module',
            })
          : { hasSide: false, anyRevoked: true, revokedLines: new Set(), code: '', lineNumbers: [] };
        fromSan.startLine = fromStart;
        const targetSideObj = targetNode?.[side];
        const targetStart = Number.isSafeInteger(targetSideObj?.line) && targetSideObj.line > 0 ? targetSideObj.line : 1;
        const targetEnd =
          typeof targetSideObj?.code === 'string' && targetSideObj.code.length > 0
            ? targetStart + targetSideObj.code.replace(/\r\n/g, '\n').split('\n').length - 1
            : targetStart;
        const targetSideRevoked = Boolean(
          targetExcluded ||
            (targetNode &&
              (!targetSideObj ||
                idx.isSideFullyRevoked(targetNode.path, side, {
                  startLine: targetStart,
                  endLine: targetEnd,
                  nodeId: targetNode.id,
                  statementSpans: targetNode.kind === 'module' ? targetSideObj.statementSpans : null,
                }))),
        );
        // Never emit masked rows or keep a target card alive for a revoked target side.
        if (!fromSan.hasSide || targetSideRevoked) return '';
        const viaEntries = model?.contextMeta?.edgeSiteViaPaths?.[side];
        const viaMatch = Array.isArray(viaEntries)
          ? viaEntries.find(
              (entry) =>
                entry &&
                entry.from === e.from &&
                entry.to === e.to &&
                (e.kind ? entry.kind === e.kind : entry.kind !== 'ref'),
            )
          : null;
        const viaSites = Array.isArray(viaMatch?.sites) ? viaMatch.sites : null;
        return e[side]
          .filter((s, siteIdx) => {
            if (!s || s.viaRevoked === true || s.invocation === '[REDACTED]') return false;
            if (viaSites && viaSites.length > 0) {
              const vs =
                viaSites.find((v) => v && v.siteIndex === siteIdx) ||
                (Number.isSafeInteger(s.line) && s.line > 0
                  ? viaSites.find((v) => v && v.line === s.line)
                  : null) ||
                viaSites[siteIdx] ||
                null;
              if (vs?.viaRevoked === true) return false;
              if (Array.isArray(vs?.viaPaths) && vs.viaPaths.some((vp) => idx.isLineRevoked(vp, side, 0))) {
                return false;
              }
            }
            return !isEntryRevoked(idx, fromNode?.path || '', side, s, fromNode?.id || null, fromSan, s.invocation);
          })
          .map((s) => {
            const sideName = L(side === 'old' ? 'common.before' : 'common.after');
            const showGuard =
              s.guard && !isGuardRevoked(idx, fromNode?.path || '', side, s, fromNode?.id || null, fromSan);
            const guard = showGuard ? L('ins.if', { guard: idx.maskLine(s.guard, fromNode?.path) }) : '';
            return `<code>${h(sideName)} L${h(s.line)} · ${h(guard)}${h(idx.maskLine(s.invocation, fromNode?.path))}</code>`;
          })
          .join('');
      };
      let sideRows = '';
      if (e.state !== 'same') {
        sideRows = ['old', 'current'].map(renderSideRows).join('');
      } else {
        sideRows = renderSideRows('current') || renderSideRows('old');
      }
      // Omit the entire connection card when no call site remains permitted.
      if (!sideRows) return '';
      const label = L(
        e.kind === 'ref' ? (outgoing ? 'ins.refOut' : 'ins.refIn') : outgoing ? 'ins.callOut' : 'ins.callIn',
      );
      return `<div class="connection"><small>${h(label)} · ${h(stateText(e.state))}</small>
      ${btn('related', h(safeNodeName(targetNode, idx)), 'Route', 'link', at(indexOf(target)))}
      ${sideRows}</div>`;
    })
    .filter(Boolean)
    .join('');
  return rendered || `<p>${h(L('ins.noLinks'))}</p>`;
}
function inspector() {
  const idx = flowIndex();
  const r = rows[panel.row],
    n = byId(panel.node),
    result = review.results[r?.key] || {};
  const nodeExcluded = Boolean(n && idx.isNodeExcluded(n));
  const file = n && !nodeExcluded ? model.files.findIndex((f) => f.path === n.path) : -1;
  const current = n?.current || n?.old;
  const proof = model === initial && meta.demo && r?.impact && meta.examples?.[r.text];
  const flowStatus = r ? idx.getRowStatus(r, panel.node) : n ? idx.getNodeStatus(n.id) : null;
  const noteState = r ? formatRowNoteState(r, result.note, idx) : null;
  return `<div class="ins-title">${ico(r ? (r.impact ? 'Network' : 'Target') : 'SquareFunction', 18)}
    <b>${h(L(r ? (r.impact ? 'ins.impactTitle' : 'ins.reqTitle') : 'ins.codeTitle'))}</b><div class="grow"></div>${ib('close-ins', L('ins.closeTitle'), 'X')}</div>
    <div class="scroll detail">${panel?.oldSnapshot ? renderOldSnapshotBanner(panel.oldHeadSha, panel.newHeadSha, currentLang) : ''}${citationHeader(panel.citation)}
    ${renderFlowStatusHtml(flowStatus, h)}
    ${
      r
        ? `<h3>${h(safeRowText(r, idx))}</h3>
      ${
        r.impact
          ? pathView(r.impact)
          : `<div class="row wrap">
        ${r.ids.map((id) => btn('related', h(safeNodeName(byId(id), idx)), '', 'chip ' + (panel.node === id ? 'chosen' : ''), at(indexOf(id)))).join('')}
        ${btn('link', h(L('ins.linkCode')), 'Plus', 'link tiny')}</div>
        <p>${h(L(r.manual ? 'ins.linkManual' : r.ids.length ? 'ins.linkAuto' : 'ins.linkNone'))}</p>`
      }
      ${proof ? `<div class="evidence"><b>${h(L('ins.sampleExample'))}</b><code>${h(proof.call)}</code>${h(L('common.before'))} ${h(proof.before)} · ${h(L('common.after'))} ${h(proof.after)}</div>` : ''}`
        : ''
    }
    ${
      n
        ? `<div class="detail-head"><h3>${h(safeNodeName(n, idx))}</h3>${stateLabel(n)}</div>
    <div class="row wrap"><small>${h(safeLocation(n, idx))}</small><div class="grow"></div>
    ${file >= 0 ? ib('file', L('ins.fullFileDiff'), 'FileDiff', at(file)) : ''}${nodeExcluded ? '' : ib('node-note', L('ins.nodeNote'), 'MessageSquarePlus')}</div>
    ${buttons(
      [
        ['diff', L('ins.viewDiff')],
        ['logic', L('ins.viewLogic')],
        ['calls', L('ins.viewCalls')],
      ],
      panel.view,
      'view',
    )}
    ${panel.view === 'diff' ? diff(n) : panel.view === 'logic' ? logic(n) : connections(n)}
    ${(() => {
      if (nodeExcluded) return '';
      const curStart = Number.isSafeInteger(n.current?.line) && n.current.line > 0 ? n.current.line : 1;
      const oldStart = Number.isSafeInteger(n.old?.line) && n.old.line > 0 ? n.old.line : 1;
      const sanCur = n.current
        ? idx.sanitizeSideCode(n.current.code, n.path, 'current', curStart, n.id, {
            statementSpans: n.current.statementSpans,
            isModule: n.kind === 'module',
          })
        : { hasSide: false, anyRevoked: true, revokedLines: new Set(), code: '', lineNumbers: [] };
      sanCur.startLine = curStart;
      const sanOld = n.old
        ? idx.sanitizeSideCode(n.old.code, n.path, 'old', oldStart, n.id, {
            statementSpans: n.old.statementSpans,
            isModule: n.kind === 'module',
          })
        : { hasSide: false, anyRevoked: true, revokedLines: new Set(), code: '', lineNumbers: [] };
      sanOld.startLine = oldStart;
      const activeSide = sanCur.hasSide ? 'current' : sanOld.hasSide ? 'old' : null;
      if (!activeSide) return '';
      const activeData = activeSide === 'current' ? n.current : n.old;
      const san = activeSide === 'current' ? sanCur : sanOld;
      if (!activeData?.unresolved) return '';
      const rawExamples = Array.isArray(activeData.examples) ? activeData.examples : [];
      const safeExamples = rawExamples.filter(
        (e) => !isEntryRevoked(idx, n.path, activeSide, e, n.id, san, e.name),
      );
      if (safeExamples.length === 0) return '';
      // Report exact unresolved total when no revocation affected the side; never leak revoked counts.
      const displayCount =
        !san.anyRevoked && safeExamples.length === rawExamples.length
          ? activeData.unresolved
          : safeExamples.length;
      return `<p>${h(L('ins.unresolved', { count: displayCount, examples: safeExamples.map((e) => idx.maskLine(e.name, n.path) + ' L' + e.line).join(', ') }))}</p>`;
    })()}
    ${
      !r
        ? `<h4>${h(L('ins.related'))}</h4>${
            rows
              .filter((row) => row.ids.includes(n.id))
              .map(rowButton)
              .join('') || `<p>${h(L('ins.notLinkedItem'))}</p>`
          }`
        : ''
    }`
        : ''
    }
    ${
      r
        ? noteState.readOnly
          ? `<label>${h(L('ins.commentLabel'))}<textarea id="result-note" rows="3" readonly disabled aria-label="${h(L('common.maskedNote'))}" placeholder="${h(MASKED_NOTE)}">${h(noteState.inputValue)}</textarea></label>`
          : `<label>${h(L('ins.commentLabel'))}<textarea id="result-note" rows="3" placeholder="${h(L('ins.commentPlaceholder'))}">${h(noteState.inputValue)}</textarea></label>`
        : ''
    }
    </div>${r ? `<div class="verify">${result.status ? ib('reset-row', L('ins.resetResult'), 'RotateCcw') : ''}${btn('fail', h(L('ins.markFail')), 'CircleAlert', 'danger ' + (result.status === 'fail' ? 'on' : ''))}${btn('pass', h(L('ins.markPass')), 'Check', 'primary')}</div>` : ''}`;
}

const dialog = $('#dialog');
function modal(title, body, actions = '', wide = false) {
  if (dialog.classList.contains('ai-dialog')) dialog.onclick = null;
  dialog.className = wide ? 'wide-dialog' : '';
  dialog.innerHTML = `<div class="modal-top"><h2 id="modal-title">${title}</h2>${ib('dismiss', L('common.close'), 'X')}</div>
    <div class="modal-body">${body}</div>${actions ? `<div class="modal-foot">${actions}</div>` : ''}`;
  if (!dialog.open) dialog.showModal();
  else if (!dialog.contains(document.activeElement)) dialog.querySelector('button')?.focus();
}
function close() {
  cancelAI();
  lgModalSync = null;
  lgCheckAbort?.abort();
  lgCheckAbort = null;
  lgChecking = false;
  dialog.onclick = null;
  dialog.close();
  terminateWorker();
  if (startFlow.getState().view === 'review') startFlow.invalidatePendingLoad();
  restoreFlowGroupsReturnAnchor();
}
dialog.oncancel = () => close();
const editTask = () =>
  modal(
    h(L('modal.taskTitle')),
    `<p>${h(L('modal.taskDesc'))}</p>
  <textarea rows="9" id="task" aria-label="${h(L('modal.taskTitle'))}">${h(review.task)}</textarea>`,
    btn('save-task', h(L('modal.saveTask')), 'Check', 'primary'),
  );
function openPR(kind = smallReport ? 'json' : 'paste') {
  const options = [
    ['paste', L('tab.paste')],
    ['folders', L('tab.folders')],
    ['json', L('tab.json')],
    ['cli', L('tab.cli')],
  ];
  const browser = kind === 'folders' || kind === 'paste';
  const content = browser
    ? `<label>${h(L('form.prTitleLabel'))}<input id="title" placeholder="${h(L('form.prTitlePlaceholder'))}" maxlength="180"></label>
    <label>${h(L('form.taskLabel'))}<textarea id="requirements" rows="3" placeholder="${h(L('form.taskPlaceholder'))}"></textarea></label>
    <div class="pair">${['before', 'after']
      .map(
        (id, i) =>
          `<label>${h(L(i ? 'common.afterPr' : 'common.beforePr'))}${
            kind === 'paste'
              ? `<textarea spellcheck="false" id="${id}" rows="9" placeholder="${h(L('form.codePlaceholder'))}"></textarea>`
              : `<input type="file" webkitdirectory multiple id="${id}">`
          }</label>`,
      )
      .join('')}</div>
    <p>${h(L(kind === 'paste' ? 'form.pasteHint' : 'form.foldersHint'))}</p>`
    : kind === 'json'
      ? `<label>${h(L('form.jsonLabel'))}<input type="file" accept=".json" id="json"></label>
      <p>${h(L('form.jsonHint'))}</p>`
      : `<p>${h(L('form.cliIntro'))}</p>
      <pre>${h(CLI_COMMAND_SNIPPET)}</pre>
      <p>${h(L('form.cliHint'))}</p>`;
  modal(
    h(L('review.switchSource')),
    buttons(
      options.filter(([k]) => !smallReport || ['json', 'cli'].includes(k)),
      kind,
      'open-mode',
    ) +
      content +
      '<div class="error" id="error" role="alert"></div>',
    (initial.metadata.demo ? btn('demo', h(L('sourceTag.sample')), 'FlaskConical', 'link') : '') +
      btn('json-out', h(L('modal.jsonOutSave')), 'Download', 'outline') +
      (kind !== 'cli'
        ? btn(
            'analyze',
            h(browser ? L('form.pasteBtn') : L('form.jsonOpenBtn')),
            'Workflow',
            'primary',
            'data-val="' + kind + '"',
          )
        : ''),
    kind === 'paste',
  );
}
async function run(kind, button) {
  const error = $('#error');
  error.textContent = '';
  let token = null;
  const fail = (text) => {
    if (token !== null && !startFlow.isCurrentLoad(token)) return;
    startFlow.failLoad(token, text);
    if (error.isConnected) error.textContent = text;
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = L('common.retry');
    }
    terminateWorker();
  };
  const finish = (result) => {
    if (token !== null && !startFlow.isCurrentLoad(token)) return;
    if (!result.files?.length && !result.metadata?.skipped?.length)
      throw new Error(L('jsonErr.noChanges'));
    const loaded = load(result, false, { token });
    if (loaded && dialog.open) close();
  };
  try {
    if (kind === 'json') {
      const file = $('#json').files[0];
      if (!file) throw new Error(L('jsonErr.pickFile'));
      token = startFlow.beginLoad('json', file.name || 'json');
      const rawText = await file.text();
      if (!startFlow.isCurrentLoad(token) || !dialog.open || !button.isConnected) return;
      const validated = validateIncomingJsonPayload(rawText, {
        activeModel: model,
        activeReview: review,
        hasActiveSession: startFlow.getState().hasActiveSession,
        hasSample: startFlow.getState().hasSample,
        lang: currentLang,
      });
      if (validated.kind === 'evidence') {
        const blocked = recommendation()
          .items.filter((f) => f.rule === 'behavior')
          .map((f) => f.title);
        attachEvidence(model, review, validated.raw);
        preserveIssues(review, blocked);
        save();
        startFlow.commitEvidenceAttached(token);
        close();
        refresh();
        message(L('toast.ciImported'));
        return;
      }
      if (dialog.open && button.isConnected) {
        finish(validated.raw);
        if (review.importMeta?.mode === 'readOnlyHistory') {
          message(L('toast.readOnlyImported'));
        }
      }
      return;
    }
    const paste = kind === 'paste';
    const get = (id) => (paste ? $(id).value : Array.from($(id).files));
    const before = get('#before'),
      after = get('#after');
    if (paste ? !(before.trim() || after.trim()) : !(before.length && after.length))
      throw new Error(L('jsonErr.provideCode'));
    if (before.length + after.length > 300000 && paste) throw new Error(L('jsonErr.tooLargePaste'));
    terminateWorker();
    token = startFlow.beginLoad(kind, $('#title').value.trim() || L('form.prTitlePlaceholder'));
    button.disabled = true;
    button.textContent = L('form.busyBtn');
    const embedded = $('#offline-engine');
    if (embedded) {
      const data = Uint8Array.from(atob(embedded.textContent), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([data], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
    } else worker = new Worker('./analyzer.js');
    worker.onerror = () => {
      if (!startFlow.isCurrentLoad(token)) return;
      fail(L('jsonErr.workerStart'));
    };
    worker.onmessage = ({ data }) => {
      if (!startFlow.isCurrentLoad(token)) return;
      try {
        if (data.error) fail(data.error);
        else finish(data.result);
      } catch (e) {
        fail(e.message);
      }
    };
    worker.postMessage({
      before,
      after,
      paste,
      metadata: {
        title: $('#title').value.trim() || L('form.prTitlePlaceholder'),
        base: 'base',
        head: 'head',
        repo: paste ? 'review.tsx' : after[0].webkitRelativePath.split('/')[0],
        task: $('#requirements').value,
        scope: paste ? 'paste' : 'folders',
      },
    });
  } catch (e) {
    fail(e.message);
  }
}

function createWorker() {
  const embedded = $('#offline-engine');
  if (embedded) {
    const data = Uint8Array.from(atob(embedded.textContent), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([data], { type: 'text/javascript' }));
    const w = new Worker(url);
    URL.revokeObjectURL(url);
    return w;
  }
  return new Worker('./analyzer.js');
}

function runWorkerWithEntries(prepared, token, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || !startFlow.isCurrentLoad(token)) {
      reject(new GitHubPrError('aborted'));
      return;
    }
    terminateWorker();
    const w = createWorker();
    worker = w;
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (worker === w) terminateWorker();
      reject(new GitHubPrError('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    w.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (worker === w) terminateWorker();
      reject(new GitHubPrError('worker_error', { reason: 'Worker failed to start' }));
    };
    w.onmessage = ({ data }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (worker === w) terminateWorker();
      if (signal?.aborted || !startFlow.isCurrentLoad(token)) {
        reject(new GitHubPrError('aborted'));
        return;
      }
      if (data.error) reject(new GitHubPrError('worker_error', { reason: data.error }));
      else resolve(data.result);
    };
    w.postMessage({
      entries: { before: prepared.beforeEntries, after: prepared.afterEntries },
      metadata: prepared.metadata,
    });
  });
}

async function refreshLocalGitInspect(repoId) {
  if (!lgConnected || !repoId) return;
  try {
    const info = await inspectLocalGitRepo(repoId, {
      ...lgClientOpts(),
      dir: startFlow.getState().drafts?.git_local?.dir || '',
    });
    lgInspect = info;
    const d = startFlow.getState().drafts?.git_local;
    if (d && info.defaultBase) {
      startFlow.setSourceDraft('git_local', {
        repoId,
        baseRef: info.defaultBase,
        headRef: info.defaultHead || 'HEAD',
      });
    }
    if (startFlow.getState().view === 'start' && startFlow.getState().sourceTab === 'git_local') {
      renderStartScreen();
    }
  } catch (err) {
    lgInspect = null;
    startFlow.failLoad(null, formatLocalGitError(err, currentLang), 'lg_' + (err?.code || 'git_error'));
    updateStartFeedback('git_local');
  }
}

async function connectLocalGitBridge() {
  syncStartDraftFromDom();
  abortActiveFetch();
  const controller = new AbortController();
  activeFetchAbort = controller;
  const tok = startFlow.beginLoad('lg_connect', '127.0.0.1');
  updateStartFeedback('git_local');
  try {
    const res = await fetchLocalGitStatus(lgClientOpts(controller.signal));
    if (!startFlow.isCurrentLoad(tok) || controller.signal.aborted) return;
    lgConnected = true;
    lgRepos = Array.isArray(res.repos) ? res.repos : [];
    const valid = lgRepos.filter((r) => r.valid);
    const curRepoId = startFlow.getState().drafts?.git_local?.repoId;
    const chosen = valid.find((r) => r.repoId === curRepoId) || (valid.length === 1 ? valid[0] : valid[0] || null);
    startFlow.invalidatePendingLoad();
    if (chosen) {
      startFlow.setSourceDraft('git_local', { repoId: chosen.repoId });
      await refreshLocalGitInspect(chosen.repoId);
    }
    renderStartScreen();
  } catch (err) {
    if (!startFlow.isCurrentLoad(tok) || controller.signal.aborted) return;
    lgConnected = false;
    lgRepos = [];
    lgInspect = null;
    startFlow.failLoad(tok, formatLocalGitError(err, currentLang), 'lg_' + (err?.code || 'bridge_offline'));
    renderStartScreen();
  } finally {
    if (activeFetchAbort === controller) activeFetchAbort = null;
  }
}

async function reloadActiveLocalGit(overrideScope = null) {
  const lg = meta?.localGit;
  if (!lg) return;
  abortActiveFetch();
  const controller = new AbortController();
  activeFetchAbort = controller;
  const tok = startFlow.beginLoad('git_local', lg.repoName || 'local-git');
  try {
    const nextScope = overrideScope || lg.scopeMode;
    const res = await loadLocalGitSession(
      {
        repoId: lg.repoId,
        scopeMode: nextScope,
        baseRef: nextScope === 'commits' ? lg.baseRef || 'main' : 'main',
        headRef: nextScope === 'commits' ? lg.headRef || 'HEAD' : 'HEAD',
        direct: nextScope === 'commits' ? Boolean(lg.direct) : false,
        dir: lg.dir || '',
        includeUntracked: nextScope === 'working' ? Boolean(lg.includeUntracked) : false,
        task: review?.task || '',
      },
      lgClientOpts(controller.signal),
    );
    if (!startFlow.isCurrentLoad(tok) || controller.signal.aborted) return;
    load(res.model, false, { token: tok });
  } catch (err) {
    if (!controller.signal.aborted && err?.code !== 'aborted') {
      startFlow.invalidatePendingLoad();
      message(formatLocalGitError(err, currentLang));
    }
  } finally {
    if (activeFetchAbort === controller) activeFetchAbort = null;
  }
}

async function runStartAnalysis(kind, button) {
  let token = null;
  const fail = (text, code = 'load_error', details = null) => {
    if (token !== null && !startFlow.isCurrentLoad(token)) return;
    abortActiveFetch();
    terminateWorker();
    startFlow.failLoad(token, text, code, details);
    if (startFlow.getState().view === 'start') updateStartFeedback(kind);
  };
  try {
    if (kind === 'git_local') {
      syncStartDraftFromDom();
      const draft = startFlow.getState().drafts?.git_local || {};
      if (!lgConnected || !draft.repoId) {
        throw new Error(L('lg.err.repo_not_allowed'));
      }
      abortActiveFetch();
      terminateWorker();
      const controller = new AbortController();
      activeFetchAbort = controller;
      token = startFlow.beginLoad('git_local', draft.repoId);
      updateStartFeedback('git_local');
      try {
        const res = await loadLocalGitSession(draft, lgClientOpts(controller.signal));
        if (!startFlow.isCurrentLoad(token) || controller.signal.aborted) return;
        load(res.model, false, { token });
      } catch (err) {
        if (!startFlow.isCurrentLoad(token) || controller.signal.aborted || err?.code === 'aborted') return;
        fail(formatLocalGitError(err, currentLang), 'lg_' + (err?.code || 'git_error'), err?.details || null);
      } finally {
        if (activeFetchAbort === controller) activeFetchAbort = null;
      }
      return;
    }
    if (kind === 'github_private') {
      syncStartDraftFromDom();
      const draft = startFlow.getState().drafts?.github_private || {};
      const snap = ghPrivClient.getSnapshot();
      if (!snap.paired || !draft.repo || !draft.prNumber) {
        fail(L('ghPriv.err.pairing_required'), 'ghpriv_pairing_required');
        return;
      }
      abortActiveFetch();
      terminateWorker();
      const controller = new AbortController();
      activeFetchAbort = controller;
      token = startFlow.beginLoad('github_private', `${draft.repo} #${draft.prNumber}`);
      updateStartFeedback('github_private');
      try {
        const res = await ghPrivClient.loadPr({
          repo: draft.repo,
          prNumber: Number(draft.prNumber),
          signal: controller.signal,
        });
        if (res.superseded || !startFlow.isCurrentLoad(token) || controller.signal.aborted) return;
        load(res.model, false, { token });
        startPrivatePeriodicCheck();
      } catch (err) {
        if (!startFlow.isCurrentLoad(token) || controller.signal.aborted || err?.code === 'aborted') return;
        const c = err?.code || 'github_private_error';
        const msgKey = `ghPriv.err.${c}`;
        const txt = L(msgKey);
        fail(txt === msgKey ? L('ghPriv.err.github_private_error') : txt, 'ghpriv_' + c);
      } finally {
        if (activeFetchAbort === controller) activeFetchAbort = null;
      }
      return;
    }
    if (kind === 'github_pr') {
      const url = ($('#start-github-url')?.value || startFlow.getState().drafts?.github_pr?.url || '').trim();
      startFlow.setSourceDraft('github_pr', { url });
      let parsed;
      try {
        parsed = parseGitHubPrUrl(url);
      } catch (err) {
        const msg = formatGitHubPrError(err, currentLang);
        startFlow.failLoad(null, msg, 'gh_' + err.code, err.details);
        updateStartFeedback('github_pr');
        return;
      }
      abortActiveFetch();
      terminateWorker();
      const controller = new AbortController();
      activeFetchAbort = controller;
      token = startFlow.beginLoad('github_pr', `${parsed.fullRepo} #${parsed.prNumber}`);
      ghProgress = { stage: 'metadata' };
      updateStartFeedback('github_pr');
      try {
        const result = await loadPublicGitHubPr(url, {
          fetcher: globalThis.fetch.bind(globalThis),
          signal: controller.signal,
          onProgress: (info) => {
            if (!startFlow.isCurrentLoad(token) || controller.signal.aborted) return;
            ghProgress = info;
            updateGhProgressDom();
          },
          runAnalyze: (prepared) => runWorkerWithEntries(prepared, token, controller.signal),
        });
        // Check loadToken & abort signal strictly AFTER T5 await before committing.
        if (!startFlow.isCurrentLoad(token) || controller.signal.aborted) return;
        load(result.model, false, { token });
      } catch (err) {
        if (!startFlow.isCurrentLoad(token)) return;
        if (err?.code === 'aborted' || controller.signal.aborted) return;
        if (err instanceof GitHubPrError) {
          fail(formatGitHubPrError(err, currentLang), 'gh_' + err.code, err.details);
        } else {
          fail(formatGitHubPrError({ code: 'unknown' }, currentLang), 'gh_unknown');
        }
      } finally {
        if (activeFetchAbort === controller) {
          activeFetchAbort = null;
          ghProgress = null;
        }
      }
      return;
    }

    if (kind === 'json') {
      const input = $('#start-json');
      const file = input?.files?.[0];
      if (!file) throw new Error(L('jsonErr.pickFile'));
      abortActiveFetch();
      terminateWorker();
      token = startFlow.beginLoad('json', file.name || 'json');
      updateStartFeedback('json');
      const rawText = await file.text();
      if (!startFlow.isCurrentLoad(token)) return;
      const state = startFlow.getState();
      const validated = validateIncomingJsonPayload(rawText, {
        activeModel: state.activeModel,
        activeReview: review,
        hasActiveSession: state.hasActiveSession,
        hasSample: state.hasSample,
        lang: currentLang,
      });
      if (validated.kind === 'evidence') {
        const blocked = recommendation()
          .items.filter((f) => f.rule === 'behavior')
          .map((f) => f.title);
        attachEvidence(model, review, validated.raw);
        preserveIssues(review, blocked);
        save();
        const committed = startFlow.commitEvidenceAttached(token);
        if (!committed.committed) return;
        document.title = formatDocumentTitle('review', model, review?.importMeta, currentLang);
        render();
        message(L('toast.ciImported'));
        return;
      }
      const loaded = load(validated.raw, false, { token });
      if (loaded && review.importMeta?.mode === 'readOnlyHistory') {
        message(L('toast.readOnlyImported'));
      }
      return;
    }

    const paste = kind === 'paste';
    const title = $('#start-title')?.value.trim() || L('form.prTitlePlaceholder');
    const task = $('#start-requirements')?.value || '';
    const before = paste ? $('#start-before')?.value || '' : Array.from($('#start-before')?.files || []);
    const after = paste ? $('#start-after')?.value || '' : Array.from($('#start-after')?.files || []);
    if (paste) {
      startFlow.setSourceDraft('paste', { title, task, before, after });
    } else {
      startFlow.setSourceDraft('folders', { title, task });
    }
    if (paste ? !(before.trim() || after.trim()) : !(before.length && after.length))
      throw new Error(L('jsonErr.provideCode'));
    if (paste && before.length + after.length > 300000) throw new Error(L('jsonErr.tooLargePaste'));

    abortActiveFetch();
    terminateWorker();
    token = startFlow.beginLoad(kind, title);
    if (button) button.disabled = true;
    updateStartFeedback(kind);
    worker = createWorker();
    worker.onerror = () => {
      if (!startFlow.isCurrentLoad(token)) return;
      fail(L('jsonErr.workerStart'));
    };
    worker.onmessage = ({ data }) => {
      if (!startFlow.isCurrentLoad(token)) return;
      try {
        if (data.error) fail(data.error);
        else {
          if (!data.result?.files?.length && !data.result?.metadata?.skipped?.length)
            throw new Error(L('jsonErr.noChanges'));
          load(data.result, false, { token });
        }
      } catch (e) {
        fail(e.message);
      }
    };
    worker.postMessage({
      before,
      after,
      paste,
      metadata: {
        title,
        base: 'base',
        head: 'head',
        repo: paste ? 'review.tsx' : after[0].webkitRelativePath.split('/')[0],
        task,
        scope: paste ? 'paste' : 'folders',
      },
    });
  } catch (e) {
    fail(e.message);
  }
}
function help() {
  const idx = flowIndex();
  const s = model.stats,
    skipped = (meta.skipped || []).map((p) => (idx.isPathExcluded(p) ? L('common.maskedPath') : p));
  const unresolvedCount = model.nodes.reduce((a, n) => a + Number(n.current?.unresolved || 0), 0);
  modal(
    h(L('modal.helpTitle')),
    `<h3>${h(L('modal.help1Title'))}</h3>
    <p>${h(L('modal.help1Text'))}</p>
    <h3>${h(L('modal.help2Title'))}</h3>
    <p>${h(L('modal.help2Text'))}</p>
    <p>${h(L('modal.help2Keys'))}</p>
    <h3>${h(L('modal.help3Title'))}</h3>
    <p>${h(L('modal.help3Text'))}</p>
    <h3>${h(L('modal.help4Title'))}</h3>
    <p>${h(L('modal.help4Text'))}</p>
    <h3>${h(L('modal.helpScopeTitle'))}</h3>
    <p>${h(L('modal.helpScopeStats', { target: meta.dir || meta.repo, before: s.baseFiles, after: s.headFiles, total: s.total, unresolved: unresolvedCount }))}</p>
    ${meta.baseSha ? `<p>Base · ${h(meta.baseSha)}<br>Head · ${h(meta.headSha)}</p>` : ''}
    ${meta.scope ? `<p>${h(L('modal.helpScopePartial'))}</p>` : ''}
    ${s.diagnostics.map((d) => `<p class="error">${h(L(d.side === 'old' ? 'common.before' : 'common.after'))} · ${h(idx.isPathExcluded(d.path) ? L('common.maskedPath') : d.path)}:${h(d.line)} · ${h(idx.isPathExcluded(d.path) ? L('common.masked') : d.text)}</p>`).join('')}
    ${skipped.length ? `<h4>${h(L('modal.helpSkippedTitle'))}</h4><pre>${h(skipped.join('\n'))}</pre>` : ''}
    <p>${h(L('modal.helpStorageNote'))}</p>`,
    btn('reset', h(L('modal.resetBtn')), 'Trash2', 'danger') +
      btn('dismiss', h(L('common.gotIt')), 'Check', 'primary'),
  );
}
function search(link = false) {
  const idx = flowIndex();
  modal(
    h(L(link ? 'modal.searchLinkTitle' : 'modal.searchTitle')),
    `<input type="search" id="query" placeholder="${h(L('modal.searchPlaceholder'))}" aria-label="${h(L('modal.searchTitle'))}"><div id="results"></div>`,
  );
  const update = () => {
    const query = $('#query').value.trim().toLowerCase();
    const list = model.nodes
      .map((n, i) => ({ n, i }))
      .filter(({ n }) => {
        if (idx.isNodeExcluded(n)) return !query;
        return (n.path + ' ' + n.name).toLowerCase().includes(query);
      });
    const ids = link ? rows[panel.row].ids : [];
    $('#results').innerHTML =
      `<p>${h(L('modal.searchResults', { count: list.length }))}${list.length > 80 ? h(L('modal.searchResultsCap')) : ''}</p>` +
      list
        .slice(0, 80)
        .map(
          ({ n, i }) => `<button class="file-row" data-action="${link ? 'toggle-link' : 'node'}" ${at(i)}>
        ${ico(link ? (ids.includes(n.id) ? 'Check' : 'Plus') : 'SquareFunction')}<span>${h(safeNodeName(n, idx))}<small>${h(safeLocation(n, idx))}</small></span>${stateLabel(n)}</button>`,
        )
        .join('');
  };
  $('#query').focus();
  $('#query').oninput = update;
  update();
}
function renderFlowGroupsSection() {
  const fgEl = $('#flow-groups');
  if (fgEl && latestFlowGroups) {
    fgEl.innerHTML = renderFlowGroups(latestFlowGroups, {
      tab: flowGroupsTab,
      expanded: flowGroupsExpanded,
      collapsed: flowGroupsCollapsed,
      lang: currentLang,
    });
  }
}
function restoreFlowGroupsReturnAnchor() {
  if (!fgReturnAnchor) return;
  const anchor = fgReturnAnchor;
  fgReturnAnchor = null;
  flowGroupsTab = anchor.tab;
  flowGroupsExpanded = anchor.expanded;
  flowGroupsCollapsed = anchor.collapsed;
  renderFlowGroupsSection();
  const wx = clampScrollPosition(
    anchor.scrollX,
    document.documentElement.scrollWidth,
    window.innerWidth,
  );
  const wy = clampScrollPosition(
    anchor.scrollY,
    document.documentElement.scrollHeight,
    window.innerHeight,
  );
  window.scrollTo({ left: wx, top: wy, behavior: 'instant' });
  const triggerEl = anchor.triggerKey
    ? document.querySelector(`[data-fg-trigger="${CSS.escape(anchor.triggerKey)}"]`)
    : null;
  if (triggerEl && !dialog.open) {
    triggerEl.focus({ preventScroll: true });
  }
}
function findFlowGroupsItemById(fgId) {
  if (!latestFlowGroups || !fgId) return null;
  for (const fl of latestFlowGroups.flows || []) {
    for (const m of fl.members || []) {
      if (m.id === fgId || m.unitId === fgId) return m;
    }
  }
  for (const sh of latestFlowGroups.sharedChanges || []) {
    if (sh.id === fgId) return sh;
  }
  for (const ua of latestFlowGroups.unassigned || []) {
    if (ua.id === fgId) return ua;
  }
  return null;
}
function openFlowGroupsSideSwitch(item, activeSide) {
  if (!item || (!item.curTarget && !item.oldTarget)) return '';
  if (!(item.curTarget && item.oldTarget)) return '';
  return `<div class="fg-side-switch">
    <button type="button" class="btn ${activeSide === 'current' ? 'primary' : 'outline'} tiny" data-action="fg-switch-side" data-id="${h(item.id)}" data-side="current">${h(L('fg.action.openCurrentSide', { span: item.curSpanText || item.spanText }))}</button>
    <button type="button" class="btn ${activeSide === 'old' ? 'primary' : 'outline'} tiny" data-action="fg-switch-side" data-id="${h(item.id)}" data-side="old">${h(L('fg.action.openOldSide', { span: item.oldSpanText || item.spanText }))}</button>
  </div>`;
}
function showFile(i, citation) {
  const idx = flowIndex();
  const f = model.files[i],
    viewed = review.viewed.includes(f.path);
  const pathExcluded = idx.isPathExcluded(f.path);
  const citeRevoked = Boolean(
    citation &&
      Number.isSafeInteger(citation.line) &&
      citation.line > 0 &&
      idx.isLineRevoked(f.path, citation.side || 'current', citation.line, citation.nodeId || null),
  );
  const sanOld = pathExcluded
    ? { code: '', hasSide: false, anyRevoked: true, revokedLines: new Set() }
    : idx.sanitizeSideCode(idx.maskCode(f.old, f.path), f.path, 'old', 1);
  const sanCur = pathExcluded
    ? { code: '', hasSide: false, anyRevoked: true, revokedLines: new Set() }
    : idx.sanitizeSideCode(idx.maskCode(f.current, f.path), f.path, 'current', 1);
  const excluded = pathExcluded || citeRevoked || (!sanOld.hasSide && !sanCur.hasSide);
  const anyRevoked = sanOld.anyRevoked || sanCur.anyRevoked;
  const code = excluded
    ? ''
    : sourceLines(
        sanOld.code,
        sanCur.code,
        1,
        1,
        f.path,
        true,
        citation,
        {
          hasOld: sanOld.hasSide,
          hasCurrent: sanCur.hasSide,
        },
        {
          revokedOldLines: sanOld.revokedLines,
          revokedCurLines: sanCur.revokedLines,
        },
      );
  const sideSwitchHtml = !excluded && !anyRevoked && citation?.fgSideSwitch ? citation.fgSideSwitch : '';
  modal(
    h(pathExcluded ? L('common.maskedPath') : f.path),
    excluded
      ? redactedBox()
      : `${citation?.oldSnapshot ? renderOldSnapshotBanner(citation.oldHeadSha, citation.newHeadSha, currentLang) : ''}${sideSwitchHtml}<div class="row">${anyRevoked ? '' : colorCount(f)}<small>${h(L('modal.clickLineToNote'))}</small></div>
    ${citationHeader(citation)}<div class="codebox full">${code}</div>`,
    (i > 0 ? btn('file', h(L('modal.prevFile')), '', 'outline', at(i - 1)) : '') +
      (i < model.files.length - 1 ? btn('file', h(L('modal.nextFile')), '', 'outline', at(i + 1)) : '') +
      (excluded
        ? ''
        : btn('viewed', h(L(viewed ? 'modal.unmarkViewed' : 'modal.markViewed')), viewed ? 'Undo2' : 'Check', 'primary', at(i))),
    true,
  );
  if (!excluded && citation) document.querySelector('#dialog .line.cited')?.scrollIntoView({ block: 'center' });
}
function note(location = L('modal.generalNote'), i = -1, prefillText = '') {
  const idx = flowIndex();
  const excluded = idx.isLocationExcluded(location);
  const existing = typeof review.notes[i]?.text === 'string' ? review.notes[i].text : prefillText;
  noteDraft = { location, i };
  modal(
    h(L('modal.noteTitle')),
    `<p>${h(excluded ? L('common.maskedPath') : formatLocationLabel(location, currentLang))}</p>${
      excluded
        ? `<textarea rows="5" id="note" readonly disabled aria-label="${h(L('common.maskedNote'))}" placeholder="${h(MASKED_NOTE)}">${h(existing ? MASKED_NOTE : '')}</textarea>`
        : `<textarea rows="5" id="note" aria-label="${h(L('modal.noteTitle'))}">${h(existing)}</textarea>`
    }`,
    excluded ? '' : btn('save-note', h(L('modal.saveNote')), 'Check', 'primary'),
  );
  if (!excluded) $('#note').focus();
}
function saveAs(content, name, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
let signals = [],
  activeAdvice = [],
  adviceFilter = 'all';
function recommendation() {
  return assess(model, rows, review, signals, { lang: currentLang });
}
function refreshAdvice() {
  const result = recommendation();
  $('#verdict').innerHTML = banner(result, false, currentLang);
  latestOverview = buildRiskOverview(model, rows, review, result, { lang: currentLang });
  const ovEl = $('#risk-overview');
  if (ovEl) ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
  latestSummary = buildBusinessSummary(model, rows, review, result, latestOverview, { lang: currentLang });
  const bsEl = $('#business-summary');
  if (bsEl) {
    bsEl.innerHTML = renderBusinessSummary(latestSummary, latestOverview, {
      tab: summaryTab,
      expanded: summaryExpanded,
      collapsed: summaryCollapsed,
      lang: currentLang,
    });
  }
  latestFlowGroups = buildFlowGroups(model, rows, review, result, latestOverview, { lang: currentLang });
  renderFlowGroupsSection();
  if (!$('#export-advice')) {
    const prevOffset = $('#cases .ev-grid')?.scrollTop;
    $('#cases').innerHTML = dashboard(result, model, review, showAllCases, foldCases, currentLang);
    if (prevOffset && $('#cases .ev-grid')) $('#cases .ev-grid').scrollTop = prevOffset;
  }
  if ($('#export-advice')) $('#export-advice').innerHTML = banner(result, true, currentLang);
}
function showAdvice(filter = 'all', page = 0) {
  const result = recommendation();
  activeAdvice = result.items;
  adviceFilter = activeAdvice.some((f) => f.tier === filter || (filter === 'ai' && f.rule === 'ai'))
    ? filter
    : 'all';
  modal(
    h(L('advice.modalTitle')),
    board(result, model, nodes, adviceFilter, page, review.ai, review.importMeta, currentLang),
    btn('dismiss', h(L('advice.backToReview')), '', 'outline') +
      btn('export', h(L('review.exportSummary')), 'ClipboardCheck', 'primary'),
  );
  dialog.classList.add('advice-dialog');
}
function rateAdvice(i) {
  const item = activeAdvice[i];
  modal(
    h(L('advice.rateTitle')),
    `<h3>${h(item.title)}</h3><p>${h(item.detail)}</p>
    <div class="suggestion">${h(item.action)}</div>
    <label>${h(L('advice.rateReasonLabel'))}<textarea id="basis" rows="4" placeholder="${h(L('advice.ratePlaceholder'))}">${h(item.note)}</textarea></label>
    <p>${h(L('advice.rateHint'))}</p>
    <div id="rate-error" class="error" role="alert"></div>`,
    btn('advice', h(L('common.back')), '', 'link') +
      (item.tier !== 'check'
        ? btn('resolve', h(L('advice.rateClear')), '', 'outline', at(i) + ' data-val="reset"')
        : '') +
      btn('resolve', h(L('advice.tier.block')), 'CircleAlert', 'danger', at(i) + ' data-val="fail"') +
      btn('resolve', h(L('advice.tier.accepted')), 'Check', 'primary', at(i) + ' data-val="pass"'),
  );
}

function refreshLocalGitScopeDom() {
  const slot = $('#lg-scope-slot');
  if (!slot) return;
  const open = Boolean($('#lg-scope-details')?.open);
  slot.innerHTML = renderLocalGitScopeStrip(open);
}

async function ensureLocalGitFreshBeforeAction({ updateExportModal = null } = {}) {
  if (!meta?.localGit) return { applicable: false, verified: true, status: 'not_applicable' };
  const seq = ++lgCheckSeq;
  lgCheckAbort?.abort();
  const controller = new AbortController();
  lgCheckAbort = controller;
  lgChecking = true;
  if (typeof updateExportModal === 'function') lgModalSync = updateExportModal;
  refreshLocalGitScopeDom();
  const earlySync = updateExportModal || lgModalSync;
  if (typeof earlySync === 'function') earlySync();
  const res = await verifyLocalGitSessionFreshness(model, review, {
    ...lgClientOpts(controller.signal),
    shouldCommit: () => seq === lgCheckSeq,
    onPersist: () => save(),
  });
  if (seq !== lgCheckSeq) return res;
  lgCheckAbort = null;
  lgChecking = false;
  refreshLocalGitScopeDom();
  refreshAdvice();
  const syncFn = updateExportModal || lgModalSync;
  if (typeof syncFn === 'function') syncFn();
  return res;
}

function exportReview() {
  const left = rows.length - complete();
  const hasOutsideItems = Boolean(meta.skipped?.length || meta.localGit?.modeChanges?.length);
  const outsideCount = (meta.skipped?.length || 0) + (meta.localGit?.modeChanges?.length || 0);
  const outsideLines = [
    ...(meta.skipped || []).map((p) => (flowIndex().isPathExcluded(p) ? L('common.maskedPath') : p)),
    ...(meta.localGit?.modeChanges || []).map(
      (mc) =>
        `${flowIndex().isPathExcluded(mc.path) ? L('common.maskedPath') : mc.path} (${mc.oldMode} → ${mc.newMode})`,
    ),
  ];
  modal(
    h(L('modal.exportTitle')),
    `<div id="lg-export-check-status"></div>
    <div id="export-advice"></div><div class="totals">${h(L('modal.exportTotals', { done: complete(), total: rows.length, blocks: '', viewed: review.viewed.length, files: model.files.length })).replace(' ·  ', ' · <span id="block-count"></span> ')}</div>
    <p>${!taskRows().length ? h(L('modal.exportNoTask')) : ''}${left ? h(L('modal.exportLeft', { count: left })) : ''}${flags() ? h(L('modal.exportFlags')) : ''}${h(L('modal.exportHint'))}</p>
    ${
      hasOutsideItems
        ? `<details><summary>${h(L('modal.exportSkippedSummary', { count: outsideCount }))}</summary><pre>${h(outsideLines.join('\n'))}</pre></details>
      <label class="tick"><input type="checkbox" id="outside" ${review.outside ? 'checked' : ''}>${h(L('modal.exportOutsideTick'))}</label>`
        : ''
    }
    <div class="ev-pending">${recommendation()
      .cases.filter((c) => c.state !== 'pass')
      .map((c) => '<p>' + h(c.row.requirementId) + ' · ' + h(c.reason) + '</p>')
      .join('')}</div>
    <label class="tick"><input type="checkbox" id="test-fail" ${review.testsFailed ? 'checked' : ''}>${h(L('modal.exportTestFailTick'))}</label>
    <label class="tick"><input type="checkbox" id="confirm" ${review.confirm ? 'checked' : ''}>${h(L('modal.exportConfirmTick'))}</label>
    <label>${h(L('modal.exportDecisionLabel'))}<select id="decision"><option value="comment">${h(L('modal.decision.comment'))}</option><option value="changes">${h(L('modal.decision.changes'))}</option><option id="approve" value="approve" disabled>${h(L('modal.decision.approve'))}</option></select></label>
    <label class="tick"><input type="checkbox" id="share-notes">${h(L('modal.exportShareNotes'))}</label>
    <label>${h(L('modal.exportSummaryLabel'))}<textarea id="summary" rows="3" placeholder="${h(L('modal.exportSummaryPlaceholder'))}">${h(review.summary)}</textarea></label>
    <details><summary>${h(L('modal.exportPreview'))}</summary><pre id="preview"></pre></details>
    <p>${h(L('modal.exportLocalOnly'))}</p>`,
    btn('download', h(L('modal.exportDownloadMd')), 'Download', 'outline') +
      btn('copy', h(L('modal.exportCopyMd')), 'Copy', 'primary'),
  );
  const renderExportFreshness = () => {
    const slot = $('#lg-export-check-status');
    if (!slot) return;
    if (!meta?.localGit) {
      slot.innerHTML = '';
      return;
    }
    if (lgChecking) {
      slot.innerHTML = `<div class="lg-stale-banner" role="status"><span>${h(L('lg.staleCheckStatus'))}</span>${btn('lg-cancel-check', h(L('lg.cancelCheckBtn')), 'X', 'outline tiny')}</div>`;
      return;
    }
    const fresh = getLocalGitFreshness(model, review);
    if (fresh && fresh.status !== 'verified') {
      slot.innerHTML = `<div class="lg-stale-banner" role="alert"><strong>${h(L('lg.staleBannerTitle'))}</strong><span>${h(L(`lg.staleBannerDetail.${fresh.status}`, { parts: (fresh.changedParts || []).join(', ') || 'snapshot' }))}</span>${btn('lg-reload-active', h(L('lg.reloadLatestBtn')), 'RotateCcw', 'primary tiny')}</div>`;
    } else {
      slot.innerHTML = '';
    }
  };
  const update = async (ev) => {
    if (ev?.target?.id === 'confirm' && ev.target.checked && isPrivateGitHubModel(model)) {
      const check = await ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' });
      if (check.status !== 'valid' && $('#confirm')) {
        $('#confirm').checked = false;
      }
    }
    if (ev?.target?.id === 'confirm' && ev.target.checked && meta?.localGit) {
      const check = await ensureLocalGitFreshBeforeAction({ updateExportModal: () => {
        renderExportFreshness();
        syncDom();
      }});
      if (!check.verified && $('#confirm')) {
        $('#confirm').checked = false;
      }
    }
    syncDom();
  };
  const syncDom = () => {
    if (!$('#test-fail') || !$('#confirm') || !$('#decision') || !$('#preview')) return;
    renderExportFreshness();
    review.testsFailed = $('#test-fail').checked;
    if (review.testsFailed) $('#confirm').checked = false;
    $('#confirm').disabled = review.testsFailed;
    review.outside = $('#outside')?.checked;
    if (meta?.localGit && isLocalGitFreshnessBlocked(model, review)) {
      review.confirm = false;
      $('#confirm').checked = false;
    } else {
      review.confirm = $('#confirm').checked;
    }
    review.summary = $('#summary').value;
    save();
    refreshAdvice();
    const result = recommendation();
    const bc = $('#block-count');
    if (bc) bc.textContent = result.counts.block;
    $('#approve').disabled = result.status !== 'ready';
    if ($('#approve').disabled && $('#decision').value === 'approve')
      $('#decision').value = result.status === 'changes' ? 'changes' : 'comment';
    $('#preview').textContent = markdown(
      model,
      rows,
      { ...review, shareNotes: $('#share-notes').checked },
      $('#decision').value,
      review.summary,
      signals,
      { lang: currentLang },
    );
  };
  if (recommendation().status === 'changes') $('#decision').value = 'changes';
  for (const el of dialog.querySelectorAll('input,textarea,select')) el.oninput = update;
  syncDom();
  if (meta?.localGit) {
    ensureLocalGitFreshBeforeAction({ updateExportModal: syncDom });
  }
  if (isPrivateGitHubModel(model)) {
    ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' }).then(() => syncDom());
  }
}
function inspect(data) {
  const wasClosed = panel === null;
  if (wasClosed) {
    const scrollBox = $('#side > .scroll');
    const rowIndex = Number.isSafeInteger(data.row) ? data.row : -1;
    returnAnchor = captureReturnAnchor({
      tab,
      row: rowIndex >= 0 ? rows[rowIndex] : null,
      rowIndex,
      sideScrollTop: scrollBox?.scrollTop || 0,
      windowScrollX: window.scrollX || 0,
      windowScrollY: window.scrollY || 0,
    });
  }
  panel = { view: 'diff', ...data };
  if (panel.node && !byId(panel.node)?.[mode] && mode !== 'both') mode = 'both';
  if ($('.workspace').classList.contains('expanded')) expand();
  refresh();
  if (matchMedia('(max-width: 930px)').matches) $('#side').scrollIntoView({ block: 'start' });
  if (panel.citation) document.querySelector('#side .line.cited')?.scrollIntoView({ block: 'nearest' });
  if (wasClosed && !dialog.open) {
    $('#side [data-action="close-ins"]')?.focus({ preventScroll: true });
  }
}
function closeInspector() {
  if (fgReturnAnchor) {
    panel = null;
    refresh();
    restoreFlowGroupsReturnAnchor();
    return;
  }
  const anchor = returnAnchor;
  returnAnchor = null;
  panel = null;
  if (anchor?.tab && ['checks', 'files', 'notes'].includes(anchor.tab)) {
    tab = anchor.tab;
  }
  refresh();
  const isMobile = matchMedia('(max-width: 930px)').matches;
  const scrollBox = $('#side > .scroll');
  if (anchor && scrollBox && !isMobile) {
    scrollBox.scrollTop = clampScrollPosition(
      anchor.sideScrollTop,
      scrollBox.scrollHeight,
      scrollBox.clientHeight,
    );
  }
  if (anchor) {
    const wx = clampScrollPosition(
      anchor.windowScrollX,
      document.documentElement.scrollWidth,
      window.innerWidth,
    );
    const wy = clampScrollPosition(
      anchor.windowScrollY,
      document.documentElement.scrollHeight,
      window.innerHeight,
    );
    window.scrollTo({ left: wx, top: wy, behavior: 'instant' });
  }
  const target = resolveReturnTarget(rows, anchor);
  let el = null;
  if (target.type === 'row' && target.rowIndex >= 0) {
    el = $(`#side [data-action="row"][data-i="${target.rowIndex}"]`);
  }
  if (!el) {
    el = $('#side nav .selected') || $('#side nav button');
  }
  if (el && !dialog.open) {
    el.focus({ preventScroll: true });
    if (isMobile) {
      if (!isRectInsideContainer(el.getBoundingClientRect(), { top: 0, bottom: window.innerHeight })) {
        el.scrollIntoView({ block: 'nearest' });
      }
    } else if (scrollBox) {
      if (!isRectInsideContainer(el.getBoundingClientRect(), scrollBox.getBoundingClientRect())) {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}
function expand() {
  const full = $('.workspace').classList.toggle('expanded');
  $('[data-action="expand"]').innerHTML = ico(full ? 'Shrink' : 'Expand');
  $('[data-action="expand"]').title = L(full ? 'review.collapseTitle' : 'review.expandTitle');
  requestAnimationFrame(fit);
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const { action, val, loc } = b.dataset,
    i = Number(b.dataset.i);
  const r = rows?.[panel?.row],
    n = model?.nodes?.[i];
  switch (action) {
    case 'set-lang':
      switchLanguage(val);
      break;
    case 'start-sample':
      abortActiveFetch();
      terminateWorker();
      startFlow.invalidatePendingLoad();
      load(initial, true);
      break;
    case 'switch-source':
      openStartScreen();
      break;
    case 'cancel-switch':
      cancelSwitchSource();
      break;
    case 'cancel-load':
      abortActiveFetch();
      terminateWorker();
      startFlow.cancelPendingLoad();
      renderStartScreen();
      message(L('start.cancelledToast'));
      break;
    case 'start-tab':
      abortActiveFetch();
      terminateWorker();
      startFlow.selectSourceTab(val);
      renderStartScreen();
      break;
    case 'start-analyze':
      await runStartAnalysis(val, b);
      break;
    case 'lg-connect':
      await connectLocalGitBridge();
      break;
    case 'ghpriv-pair':
      await pairPrivateGitHubBridge();
      break;
    case 'ghpriv-switch':
      await switchPrivateGitHubProfile(val || $('#ghpriv-profile-select')?.value || '');
      break;
    case 'ghpriv-check':
      await ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' });
      break;
    case 'ghpriv-revoke-repo':
      await revokeActivePrivateRepo();
      break;
    case 'ghpriv-revoke-account':
      await revokeActivePrivateAccount();
      break;
    case 'ghpriv-export-redacted':
      if (model && isPrivateGitHubModel(model)) {
        const mdText = markdown(model, rows, { ...review, shareNotes: false }, 'comment', '', signals, {
          lang: currentLang,
        });
        saveAs(mdText, 'difffox-private-redacted.md', 'text/markdown');
      }
      break;
    case 'reload-local-git':
      await runStartAnalysis('git_local', b);
      break;
    case 'lg-switch-scope':
      syncStartDraftFromDom();
      startFlow.setSourceDraft('git_local', { scopeMode: val || 'working' });
      startFlow.clearError();
      renderStartScreen();
      break;
    case 'lg-switch-active-scope':
      await reloadActiveLocalGit(val || 'staged');
      break;
    case 'lg-reload-active':
      await reloadActiveLocalGit(null);
      break;
    case 'lg-cancel-check':
      lgCheckAbort?.abort();
      break;
    case 'lg-check-reload': {
      const check = await ensureLocalGitFreshBeforeAction();
      if (check.applicable && !check.verified && check.status === 'source_changed') {
        message(L('lg.staleBannerTitle'));
      }
      break;
    }
    case 'reload-github-pr':
      await runStartAnalysis('github_pr', b);
      break;
    case 'retry-github-pr': {
      const prUrl = meta?.github?.url;
      if (!prUrl) break;
      abortActiveFetch();
      const controller = new AbortController();
      activeFetchAbort = controller;
      const tok = startFlow.beginLoad('github_pr', `${meta.repo} #${meta.pr}`);
      b.disabled = true;
      try {
        const res = await loadPublicGitHubPr(prUrl, {
          fetcher: globalThis.fetch.bind(globalThis),
          signal: controller.signal,
          runAnalyze: (prepared) => runWorkerWithEntries(prepared, tok, controller.signal),
        });
        if (!startFlow.isCurrentLoad(tok) || controller.signal.aborted) break;
        load(res.model, false, { token: tok });
      } catch (err) {
        if (!controller.signal.aborted && err?.code !== 'aborted') {
          startFlow.invalidatePendingLoad();
          message(formatGitHubPrError(err instanceof GitHubPrError ? err : { code: 'unknown' }, currentLang));
        }
      } finally {
        if (activeFetchAbort === controller) activeFetchAbort = null;
        if (b.isConnected) b.disabled = false;
      }
      break;
    }
    case 'conflict-decide': {
      const ck = b.dataset.conflictKey;
      const conflict = (meta?.github?.context?.conflicts || []).find((c) => c.key === ck);
      if (!conflict) break;
      review.conflictDecisions ??= {};
      review.conflictNotes ??= {};
      review.conflictNoteScopes ??= {};
      const prevDecision = review.conflictDecisions[ck] || null;
      const prevDraftScope = review.conflictNoteScopes[ck] || null;
      const existingNote = review.conflictNotes[ck] ?? prevDecision?.note ?? '';
      try {
        const saved = recordConflictDecision(model, conflict, val, existingNote, {
          chosenRef: b.dataset.chosenRef || null,
          priorScopes: [prevDecision, prevDraftScope],
          inheritedNote: Boolean(String(existingNote).trim()),
        });
        review.conflictDecisions[ck] = saved;
        review.conflictNotes[ck] = existingNote;
        review.conflictNoteScopes[ck] = captureConflictScope(saved);
      } catch (err) {
        message(err?.message || 'Invalid conflict decision');
        break;
      }
      review.confirm = false;
      save();
      const scrollBox = $('#side > .scroll');
      const prevScroll = scrollBox?.scrollTop || 0;
      side();
      if ($('#side > .scroll')) $('#side > .scroll').scrollTop = prevScroll;
      break;
    }
    case 'conflict-ack-obsolete': {
      const ck = b.dataset.conflictKey;
      if (ck && (review.conflictDecisions?.[ck] || review.conflictNotes?.[ck] || review.conflictNoteScopes?.[ck])) {
        if (review.conflictDecisions) delete review.conflictDecisions[ck];
        if (review.conflictNotes) delete review.conflictNotes[ck];
        if (review.conflictNoteScopes) delete review.conflictNoteScopes[ck];
        review.confirm = false;
        save();
        side();
      }
      break;
    }
    case 'jump-context-code': {
      const nodeId = b.dataset.nodeId;
      if (nodeId && nodes.has(nodeId)) {
        inspect({ node: nodeId, view: 'diff' });
      }
      break;
    }
    case 'unavailable-source':
      startFlow.inspectUnavailableSource(val);
      updateStartFeedback();
      break;
    case 'dismiss-notice':
      startFlow.clearNotice();
      updateStartFeedback();
      break;
    case 'retry-start':
      syncStartDraftFromDom();
      startFlow.clearError();
      updateStartFeedback();
      ($('#start-github-url') || $('#start-json') || $('#start-before') || $('#start-title'))?.focus();
      break;
    case 'copy-cli':
      try {
        await navigator.clipboard.writeText(CLI_COMMAND_SNIPPET);
        b.textContent = L('form.cliCopiedBtn');
      } catch {
        modal(
          h(L('form.cliCopyTitle')),
          `<textarea id="cli-copy-draft" aria-label="${h(L('form.cliCopyTitle'))}" rows="5" readonly>${h(CLI_COMMAND_SNIPPET)}</textarea><p>${h(L('form.cliCopyHint'))}</p>`,
          btn('dismiss', h(L('common.close')), '', 'outline'),
        );
        $('#cli-copy-draft')?.select();
      }
      break;
    case 'fold-proof':
      foldCases = !foldCases;
      refreshAdvice();
      $('[data-action="fold-proof"]').focus();
      break;
    case 'more-proof':
      showAllCases = !showAllCases;
      refreshAdvice();
      break;
    case 'sample-toggle': {
      if (!model.metadata.sampleCases) load(initial);
      else {
        const stripped = structuredClone(initial);
        delete stripped.metadata.sampleCases;
        delete stripped.metadata.examples;
        stripped.metadata.checks = [];
        load(stripped, true);
      }
      break;
    }
    case 'input-proof':
      openPR('json');
      break;
    case 'evidence': {
      const c = recommendation().cases[i];
      showEvidence(
        c,
        i,
        model,
        modal,
        (p) => {
          review.proofs[c.key] = p;
          review.confirm = false;
          const related = recommendation().cases.filter((item) => item.row === c.row);
          if (related.every((v) => v.state === 'pass') && review.results[c.row.key]?.status !== 'fail')
            (review.results[c.row.key] ??= {}).status = 'pass';
          save();
          close();
          refresh();
          message(L('toast.evidenceSaved', { req: c.row.requirementId }));
        },
        currentLang,
      );
      break;
    }
    case 'evidence-row': {
      const c = recommendation().cases[i];
      close();
      inspect({ row: rows.indexOf(c.row), node: c.row.ids[0] });
      $('#side').scrollIntoView({ block: 'nearest' });
      break;
    }
    case 'evidence-code': {
      const c = recommendation().cases[i],
        ref = evidenceCode(c, model);
      if (ref) showFile(ref.file, ref.tag);
      break;
    }
    case 'agent-open':
      if (isPrivateGitHubModel(model)) break;
      openAgentModal({
        controller: agentController,
        lang: currentLang,
        modal,
        onJumpToCode: ({ path, side, line, quote }) => {
          const idx = model.files.findIndex((f) => f.path === path);
          if (idx >= 0) {
            const loc = `${path}:${line}${side === 'old' ? ' (trước PR)' : ''}`;
            showFile(idx, {
              file: path,
              path,
              side,
              line,
              location: loc,
              quote: quote || '',
              title: L('agent.badge.verified'),
              evidence: true,
            });
          } else {
            close();
          }
        },
        onUseDraftNote: (draft) => {
          lastDialog = -1;
          note(L('modal.generalNote'), -1, draft);
        },
      });
      break;
    case 'ai-review':
      if (isPrivateGitHubModel(model)) break;
      configureAI({
        report: model,
        task: review.task,
        existing: review.ai,
        revokedScope: review.revokedScope,
        modal,
        onRevoke: (scope) => {
          mergeRevokedScope(review, scope);
          agentController?.onContextChanged({ excludedPaths: scope?.excludedPaths || [] });
          save();
          refresh();
        },
        apply: (ai) => {
          requirements(ai.task);
          updateTask(ai.task);
          replaceAI(review, ai, model);
          refreshRows();
          panel = null;
          returnAnchor = null;
          tab = 'checks';
          save();
          refresh();
          showAdvice('ai');
        },
      });
      break;
    case 'advice':
      showAdvice();
      break;
    case 'fg-tab': {
      flowGroupsTab = ['priority', 'risk', 'shared', 'unassigned'].includes(val) ? val : 'priority';
      flowGroupsExpanded = false;
      renderFlowGroupsSection();
      break;
    }
    case 'fg-expand': {
      flowGroupsExpanded = !flowGroupsExpanded;
      renderFlowGroupsSection();
      break;
    }
    case 'fg-collapse': {
      flowGroupsCollapsed = !flowGroupsCollapsed;
      renderFlowGroupsSection();
      break;
    }
    case 'fg-scope': {
      const scopeBar = $('#gh-scope-bar') || $('#lg-scope-bar') || $('#ghpriv-scope-bar');
      if (scopeBar) scopeBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    }
    case 'fg-ci-scope': {
      const ciId = b.dataset.fgCiId || '';
      if (meta?.github?.ci) {
        if (panel !== null || tab !== 'checks') {
          panel = null;
          tab = 'checks';
          side();
        }
        const ciCard = $('#side #gh-ci-card') || $('#side .gh-ci-card');
        if (ciCard) {
          for (const prev of document.querySelectorAll('#side .is-selected-ci')) {
            prev.classList.remove('is-selected-ci');
          }
          const details = ciCard.querySelector('details[data-detail-id="ci-list"]');
          if (details) details.open = true;
          const targetEl =
            (ciId ? ciCard.querySelector(`[data-ci-id="${CSS.escape(ciId)}"]`) : null) || ciCard;
          targetEl.classList.add('is-selected-ci');
          targetEl.setAttribute('tabindex', '-1');
          targetEl.scrollIntoView({ behavior: 'instant', block: 'center' });
          targetEl.focus({ preventScroll: true });
        }
        break;
      }
      overviewFilter = 'blockers';
      const ovEl = $('#risk-overview');
      if (ovEl && latestOverview) {
        ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
        ovEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      break;
    }
    case 'fg-switch-side': {
      const item = findFlowGroupsItemById(b.dataset.id);
      if (!item) break;
      const reqSide = b.dataset.side === 'old' ? 'old' : 'current';
      const tg = reqSide === 'old' ? item.oldTarget : item.curTarget;
      if (!tg || tg.type !== 'file' || !model.files[tg.fileIndex]) break;
      if (flowIndex().isLineRevoked(tg.path, tg.side, tg.line, tg.nodeId || null)) break;
      const rangeStr = tg.endLine && tg.endLine > tg.line ? `${tg.line}-${tg.endLine}` : `${tg.line}`;
      const oldMeta = tg.oldSnapshot
        ? { oldSnapshot: true, oldHeadSha: tg.oldHeadSha || '', newHeadSha: tg.newHeadSha || '' }
        : {};
      const citeObj = {
        evidence: true,
        title: item.title || item.symbol || tg.path,
        location: `${tg.path}:${rangeStr}${tg.side === 'old' ? ' (trước PR)' : ''}`,
        quote: item.reason || '',
        file: tg.path,
        path: tg.path,
        line: tg.line,
        endLine: tg.endLine || tg.line,
        side: tg.side,
        fgSideSwitch: openFlowGroupsSideSwitch(item, tg.side),
        ...oldMeta,
      };
      showFile(tg.fileIndex, citeObj);
      break;
    }
    case 'fg-go': {
      const item = findFlowGroupsItemById(b.dataset.id);
      if (!item) break;
      const reqSide = b.dataset.side === 'old' ? 'old' : b.dataset.side === 'current' ? 'current' : '';
      const tg =
        reqSide === 'old' && item.oldTarget
          ? item.oldTarget
          : reqSide === 'current' && item.curTarget
            ? item.curTarget
            : item.target || item.curTarget || item.oldTarget;
      if (!tg || (tg.type !== 'node' && tg.type !== 'file')) break;
      const fgIdx = flowIndex();
      if (
        fgIdx.isPathExcluded(tg.path) ||
        (tg.line > 0 && fgIdx.isLineRevoked(tg.path, tg.side || 'current', tg.line, tg.nodeId || null))
      ) {
        break;
      }
      fgReturnAnchor = {
        tab: flowGroupsTab,
        expanded: flowGroupsExpanded,
        collapsed: flowGroupsCollapsed,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
        triggerKey: b.dataset.fgTrigger || '',
      };
      const rangeStr = tg.endLine && tg.endLine > tg.line ? `${tg.line}-${tg.endLine}` : `${tg.line}`;
      const oldMeta = tg.oldSnapshot
        ? { oldSnapshot: true, oldHeadSha: tg.oldHeadSha || '', newHeadSha: tg.newHeadSha || '' }
        : {};
      const citeObj =
        tg.line > 0
          ? {
              evidence: true,
              title: item.title || item.symbol || tg.path,
              location: `${tg.path}:${rangeStr}${tg.side === 'old' ? ' (trước PR)' : ''}`,
              quote: item.membershipNote || item.reason || '',
              file: tg.path,
              path: tg.path,
              line: tg.line,
              endLine: tg.endLine || tg.line,
              side: tg.side || 'current',
              fgSideSwitch: tg.type === 'file' ? openFlowGroupsSideSwitch(item, tg.side || 'current') : '',
              ...oldMeta,
            }
          : null;
      if (tg.type === 'node' && nodes.has(tg.nodeId)) {
        inspect({ node: tg.nodeId, citation: citeObj, view: 'diff', ...oldMeta });
      } else if (tg.type === 'file' && Number.isInteger(tg.fileIndex) && model.files[tg.fileIndex]) {
        showFile(tg.fileIndex, citeObj || (tg.oldSnapshot ? oldMeta : null));
      } else {
        fgReturnAnchor = null;
      }
      break;
    }
    case 'bsum-tab': {
      summaryTab = ['behavior', 'flows', 'questions'].includes(val) ? val : 'behavior';
      summaryExpanded = false;
      const bsEl = $('#business-summary');
      if (bsEl && latestSummary) {
        bsEl.innerHTML = renderBusinessSummary(latestSummary, latestOverview, {
          tab: summaryTab,
          expanded: summaryExpanded,
          collapsed: summaryCollapsed,
          lang: currentLang,
        });
      }
      break;
    }
    case 'bsum-expand': {
      summaryExpanded = !summaryExpanded;
      const bsEl = $('#business-summary');
      if (bsEl && latestSummary) {
        bsEl.innerHTML = renderBusinessSummary(latestSummary, latestOverview, {
          tab: summaryTab,
          expanded: summaryExpanded,
          collapsed: summaryCollapsed,
          lang: currentLang,
        });
      }
      break;
    }
    case 'bsum-collapse': {
      summaryCollapsed = !summaryCollapsed;
      const bsEl = $('#business-summary');
      if (bsEl && latestSummary) {
        bsEl.innerHTML = renderBusinessSummary(latestSummary, latestOverview, {
          tab: summaryTab,
          expanded: summaryExpanded,
          collapsed: summaryCollapsed,
          lang: currentLang,
        });
      }
      break;
    }
    case 'bsum-jump-blockers': {
      overviewFilter = 'blockers';
      const ovEl = $('#risk-overview');
      if (ovEl && latestOverview) {
        ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
        ovEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      break;
    }
    case 'bsum-top-blocker': {
      const ovId = b.dataset.id;
      const item = latestOverview?.items?.find((it) => it.id === ovId) || latestOverview?.blockers?.[0];
      const tg = item?.target;
      if (!tg) break;
      const oldMeta = tg.oldSnapshot
        ? { oldSnapshot: true, oldHeadSha: tg.oldHeadSha || '', newHeadSha: tg.newHeadSha || '' }
        : {};
      const citeObj =
        tg.line > 0
          ? {
              evidence: true,
              title: item.title,
              location: `${tg.path}:${tg.line}`,
              quote: item.sourceLabel,
              file: tg.path,
              path: tg.path,
              line: tg.line,
              side: tg.side || 'current',
              ...oldMeta,
            }
          : null;
      if (tg.type === 'node' && nodes.has(tg.nodeId)) {
        const inspectPayload = { node: tg.nodeId, citation: citeObj, view: 'diff', ...oldMeta };
        if (Number.isSafeInteger(tg.rowIndex) && tg.rowIndex >= 0 && rows[tg.rowIndex]) {
          inspectPayload.row = tg.rowIndex;
        }
        inspect(inspectPayload);
      } else if (tg.type === 'file' && Number.isInteger(tg.fileIndex) && model.files[tg.fileIndex]) {
        showFile(tg.fileIndex, citeObj || (tg.oldSnapshot ? oldMeta : null));
      }
      break;
    }
    case 'bsum-scope': {
      const scopeBar = $('#gh-scope-bar') || $('#lg-scope-bar') || $('#ghpriv-scope-bar');
      if (scopeBar) scopeBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    }
    case 'bsum-reload': {
      if (isPrivateGitHubModel(model)) {
        await ensurePrivateGitHubFreshBeforeAction({ trigger: 'manual' });
      } else if (model?.metadata?.localGit) {
        await reloadActiveLocalGit(null);
      } else if (meta?.github?.url) {
        await runStartAnalysis('github_pr', b);
      } else {
        openSwitchSource();
      }
      break;
    }
    case 'bsum-go': {
      const bsId = b.dataset.id;
      const pool = [
        ...(latestSummary?.behaviors || []),
        ...(latestSummary?.flows || []),
        ...(latestSummary?.questions || []),
      ];
      const item = pool.find((it) => it.id === bsId);
      const tg = item?.target;
      if (!tg) break;
      const oldMeta = tg.oldSnapshot
        ? { oldSnapshot: true, oldHeadSha: tg.oldHeadSha || '', newHeadSha: tg.newHeadSha || '' }
        : {};
      const citeObj =
        tg.line > 0
          ? {
              evidence: true,
              title: item.title,
              location: `${tg.path}:${tg.line}`,
              quote: item.sourceLabel,
              file: tg.path,
              path: tg.path,
              line: tg.line,
              side: tg.side || 'current',
              ...oldMeta,
            }
          : null;
      if (tg.type === 'node' && nodes.has(tg.nodeId)) {
        const inspectPayload = { node: tg.nodeId, citation: citeObj, view: 'diff', ...oldMeta };
        if (Number.isSafeInteger(tg.rowIndex) && tg.rowIndex >= 0 && rows[tg.rowIndex]) {
          inspectPayload.row = tg.rowIndex;
        }
        inspect(inspectPayload);
      } else if (tg.type === 'file' && Number.isInteger(tg.fileIndex) && model.files[tg.fileIndex]) {
        showFile(tg.fileIndex, citeObj || (tg.oldSnapshot ? oldMeta : null));
      }
      break;
    }
    case 'overview-filter': {
      overviewFilter = val || 'priority';
      const ovEl = $('#risk-overview');
      if (ovEl && latestOverview) {
        ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
      }
      break;
    }
    case 'overview-all-blockers': {
      overviewFilter = 'blockers';
      const ovEl = $('#risk-overview');
      if (ovEl && latestOverview) {
        ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
      }
      break;
    }
    case 'overview-scope': {
      overviewFilter = 'missing';
      const ovEl = $('#risk-overview');
      if (ovEl && latestOverview) {
        ovEl.innerHTML = renderRiskOverview(latestOverview, { filter: overviewFilter, lang: currentLang });
      }
      const scopeBar = $('#gh-scope-bar') || $('#lg-scope-bar') || $('#ghpriv-scope-bar');
      if (scopeBar) scopeBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    }
    case 'overview-reload': {
      if (isPrivateGitHubModel(model)) {
        await ensurePrivateGitHubFreshBeforeAction({ trigger: 'manual' });
      } else if (model?.metadata?.localGit) {
        await reloadActiveLocalGit(null);
      } else if (meta?.github?.url) {
        await runStartAnalysis('github_pr', b);
      } else {
        openSwitchSource();
      }
      break;
    }
    case 'overview-go': {
      const ovId = b.dataset.id;
      const item = latestOverview?.items?.find((it) => it.id === ovId);
      const tg = item?.target;
      if (!tg) break;
      const oldMeta = tg.oldSnapshot
        ? { oldSnapshot: true, oldHeadSha: tg.oldHeadSha || '', newHeadSha: tg.newHeadSha || '' }
        : {};
      const citeObj =
        tg.line > 0
          ? {
              evidence: true,
              title: item.title,
              location: `${tg.path}:${tg.line}`,
              quote: item.sourceLabel,
              file: tg.path,
              path: tg.path,
              line: tg.line,
              side: tg.side || 'current',
              ...oldMeta,
            }
          : null;
      if (tg.type === 'node' && nodes.has(tg.nodeId)) {
        const inspectPayload = {
          node: tg.nodeId,
          citation: citeObj,
          view: 'diff',
          ...oldMeta,
        };
        if (Number.isSafeInteger(tg.rowIndex) && tg.rowIndex >= 0 && rows[tg.rowIndex]) {
          inspectPayload.row = tg.rowIndex;
        }
        inspect(inspectPayload);
      } else if (tg.type === 'file' && Number.isInteger(tg.fileIndex) && model.files[tg.fileIndex]) {
        showFile(tg.fileIndex, citeObj || (tg.oldSnapshot ? oldMeta : null));
      }
      break;
    }
    case 'page-advice':
      showAdvice(adviceFilter, i);
      break;
    case 'filter-advice':
      showAdvice(val);
      break;
    case 'rate-advice':
      rateAdvice(i);
      break;
    case 'inspect-advice': {
      const item = activeAdvice[i],
        row = rows.findIndex((r) => r.key === item.row);
      const citation = item.rule === 'ai' && item.quote ? item : null;
      if (citation) {
        const nav = resolveCitationTarget(model, item);
        if (!nav.ok) {
          message(L('toast.navFailed', { msg: nav.message }));
          break;
        }
        const targetCitation = { ...item, side: nav.side, line: nav.line };
        if (nav.targetType === 'node' && nodes.has(nav.nodeId)) {
          close();
          inspect({ node: nav.nodeId, citation: targetCitation, view: 'diff' });
        } else if (nav.fileIndex >= 0) {
          showFile(nav.fileIndex, targetCitation);
        } else {
          message(L('toast.noSourceForCitation'));
        }
        break;
      }
      const file = model.files.findIndex((f) => item.location?.startsWith(f.path + ':'));
      if (row >= 0) {
        close();
        inspect({ row, node: rows[row].ids[0] });
      } else if (nodes.has(item.node)) {
        close();
        inspect({
          node: item.node,
          citation: null,
          view:
            ['guard', 'await'].includes(item.rule) &&
            model.edges.some((e) => e.from === item.node && e.state === 'modified')
              ? 'calls'
              : 'diff',
        });
      } else if (file >= 0) showFile(file, null);
      break;
    }
    case 'resolve': {
      const item = activeAdvice[i],
        note = $('#basis').value.trim();
      if (val === 'pass' && !note) {
        $('#rate-error').textContent = L('advice.rateNeedBasis');
        $('#basis').focus();
        break;
      }
      if (val === 'reset') delete review.findings[item.id];
      else review.findings[item.id] = { status: val, note };
      review.confirm = false;
      save();
      refreshAdvice();
      showAdvice(adviceFilter);
      break;
    }
    case 'copy-advice': {
      const text = commentFor(activeAdvice[i], { lang: currentLang });
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = L('common.copied');
      } catch {
        modal(
          h(L('advice.copyComment')),
          `<textarea id="draft" aria-label="${h(L('advice.copyComment'))}" rows="7" readonly>${h(text)}</textarea><p>${h(L('form.cliCopyHint'))}</p>`,
          btn('advice', h(L('common.back')), '', 'outline'),
        );
        $('#draft').select();
      }
      break;
    }

    case 'open':
      openStartScreen();
      break;
    case 'open-mode':
      terminateWorker();
      openPR(val);
      break;
    case 'analyze':
      await run(val, b);
      break;
    case 'demo':
      abortActiveFetch();
      terminateWorker();
      startFlow.invalidatePendingLoad();
      if (dialog.open) close();
      load(initial, true);
      break;
    case 'json-out': {
      const renderExportDesc = (withNotes) => {
        const desc = describeExportPayload(model, review, recommendation(), withNotes);
        return `<p><b>${h(L('modal.jsonOutIncluded'))}</b></p><ul>${desc.included.map((x) => `<li>${h(x)}</li>`).join('')}</ul>
          <p><b>${h(L('modal.jsonOutExcluded'))}</b></p><ul>${desc.excluded.map((x) => `<li>${h(x)}</li>`).join('')}</ul>
          <small>${h(desc.redactedSummary)}</small>`;
      };
      modal(
        h(L('modal.jsonOutTitle')),
        `<div id="lg-json-check-status"></div>
        <p>${h(L('modal.jsonOutDesc'))}</p>
        <div id="json-export-summary">${renderExportDesc(false)}</div>
        <label class="tick"><input id="share-json" type="checkbox">${h(L('modal.jsonOutShareNotes'))}</label>`,
        btn('dismiss', h(L('common.cancel')), '', 'outline') +
          btn('download-json', h(L('modal.jsonOutSave')), 'Download', 'primary'),
      );
      if ($('#share-json')) {
        $('#share-json').onchange = (ev) => {
          const box = $('#json-export-summary');
          if (box) box.innerHTML = renderExportDesc(Boolean(ev.target.checked));
        };
      }
      if (meta?.localGit) {
        const renderJsonFresh = () => {
          const slot = $('#lg-json-check-status');
          if (!slot) return;
          if (lgChecking) {
            slot.innerHTML = `<div class="lg-stale-banner" role="status"><span>${h(L('lg.staleCheckStatus'))}</span>${btn('lg-cancel-check', h(L('lg.cancelCheckBtn')), 'X', 'outline tiny')}</div>`;
            return;
          }
          const fresh = getLocalGitFreshness(model, review);
          if (fresh && fresh.status !== 'verified') {
            slot.innerHTML = `<div class="lg-stale-banner" role="alert"><strong>${h(L('lg.staleBannerTitle'))}</strong><span>${h(L(`lg.staleBannerDetail.${fresh.status}`, { parts: (fresh.changedParts || []).join(', ') || 'snapshot' }))}</span></div>`;
          } else {
            slot.innerHTML = '';
          }
        };
        renderJsonFresh();
        ensureLocalGitFreshBeforeAction({ updateExportModal: () => {
          renderJsonFresh();
          const box = $('#json-export-summary');
          if (box) box.innerHTML = renderExportDesc(Boolean($('#share-json')?.checked));
        }});
      }
      break;
    }
    case 'download-json': {
      const shareNotes = Boolean($('#share-json')?.checked);
      if (meta?.localGit) {
        await ensureLocalGitFreshBeforeAction();
      }
      if (isPrivateGitHubModel(model)) {
        const resCheck = await ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' });
        if (!resCheck.allowFullExport && !resCheck.scrubbed) {
          message(L('ghPriv.leaseExpiringBanner', { reason: resCheck.status || 'expiring', sec: 0 }));
          break;
        }
      }
      if (!model) break;
      saveAs(
        JSON.stringify(portable(model, review, recommendation(), shareNotes)),
        'difffox-report.json',
        'application/json',
      );
      close();
      break;
    }
    case 'help':
      if (!model) showStartHelp();
      else help();
      break;
    case 'reset':
      modal(
        h(L('modal.resetTitle')),
        `<p>${h(L('modal.resetDesc'))}</p>`,
        btn('dismiss', h(L('common.cancel')), '', 'outline') +
          btn('clear', h(L('modal.resetBtn')), 'Trash2', 'danger'),
      );
      break;
    case 'clear': {
      const wasFixture = review.fixture;
      review = newReview();
      save();
      close();
      load(model, wasFixture);
      break;
    }
    case 'dismiss':
      close();
      break;
    case 'edit':
      editTask();
      break;
    case 'save-task':
      try {
        requirements($('#task').value);
      } catch (e) {
        $('#task').setCustomValidity(e.message);
        $('#task').reportValidity();
        $('#task').oninput = () => $('#task').setCustomValidity('');
        return;
      }
      if (review.ai && review.task !== $('#task').value) {
        replaceAI(review, null, model);
        message(L('toast.taskChangedAi'));
      }
      updateTask($('#task').value);
      review.confirm = false;
      refreshRows();
      save();
      close();
      refresh();
      break;
    case 'mode':
      mode = val;
      refresh();
      break;
    case 'tab':
    case 'files':
      tab = val || 'files';
      panel = null;
      returnAnchor = null;
      refresh();
      break;
    case 'search':
      search();
      break;
    case 'expand':
      expand();
      break;
    case 'fit':
      fit();
      break;
    case 'plus':
      zoom(1.16);
      break;
    case 'minus':
      zoom(1 / 1.16);
      break;
    case 'edge':
      inspect({ node: n.id, view: 'calls' });
      break;
    case 'node':
      close();
      inspect({ node: n.id });
      break;
    case 'row':
      inspect({ row: i, node: rows[i].ids[0] });
      break;
    case 'related':
      inspect({ row: panel.row, node: n.id });
      break;
    case 'view':
      panel.view = val;
      side();
      break;
    case 'close-ins':
      closeInspector();
      break;
    case 'link':
      search(true);
      break;
    case 'toggle-link': {
      const ids = new Set(r.ids);
      if (ids.has(n.id)) ids.delete(n.id);
      else ids.add(n.id);
      preserveIssues(
        review,
        recommendation()
          .items.filter((f) => f.rule === 'behavior' && f.row === r.key)
          .map((f) => f.title),
      );
      review.links[r.key] = [...ids];
      review.confirm = false;
      if (review.results[r.key]) delete review.results[r.key].status;
      refreshRows();
      save();
      close();
      inspect({ row: panel.row, node: ids.has(n.id) ? n.id : [...ids][0] });
      break;
    }
    case 'pass':
    case 'fail':
    case 'reset-row':
      (review.results[r.key] ??= {}).status = action === 'reset-row' ? '' : action;
      review.confirm = false;
      save();
      closeInspector();
      message(L(action === 'pass' ? 'toast.confirmed' : action === 'fail' ? 'toast.issueRecorded' : 'toast.resultCleared'));
      break;
    case 'file':
      showFile(i);
      break;
    case 'viewed': {
      const path = model.files[i].path;
      review.viewed = review.viewed.includes(path)
        ? review.viewed.filter((p) => p !== path)
        : [...review.viewed, path];
      review.confirm = false;
      save();
      close();
      side();
      break;
    }
    case 'line':
      lastDialog = dialog.open ? model.files.findIndex((f) => f.path === $('#modal-title').textContent) : -1;
      note(loc);
      break;
    case 'node-note':
      lastDialog = -1;
      note(locationOf(byId(panel.node)));
      break;
    case 'note':
      lastDialog = -1;
      note();
      break;
    case 'edit-note':
      lastDialog = -1;
      note(review.notes[i].location, i);
      break;
    case 'save-note': {
      if (flowIndex().isLocationExcluded(noteDraft?.location)) return;
      const text = $('#note').value.trim();
      if (!text) {
        $('#note').focus();
        return;
      }
      const entry = { location: noteDraft.location, text };
      if (noteDraft.i < 0) review.notes.push(entry);
      else review.notes[noteDraft.i] = entry;
      review.confirm = false;
      save();
      side();
      if (lastDialog >= 0) showFile(lastDialog);
      else close();
      message(L('modal.noteSaved'));
      break;
    }
    case 'remove-note':
      review.notes.splice(i, 1);
      save();
      side();
      break;
    case 'export':
      exportReview();
      break;
    case 'download': {
      const shareNotes = Boolean($('#share-notes')?.checked);
      if (meta?.localGit) {
        await ensureLocalGitFreshBeforeAction();
        if (!model) break;
        const res = recommendation();
        if ($('#confirm') && isLocalGitFreshnessBlocked(model, review)) $('#confirm').checked = false;
        if ($('#approve')) $('#approve').disabled = res.status !== 'ready';
        if ($('#approve')?.disabled && $('#decision')?.value === 'approve') {
          $('#decision').value = res.status === 'changes' ? 'changes' : 'comment';
        }
        const mdText = markdown(
          model,
          rows,
          { ...review, shareNotes },
          $('#decision')?.value || 'comment',
          review.summary,
          signals,
          { lang: currentLang },
        );
        if ($('#preview')) $('#preview').textContent = mdText;
        saveAs(mdText, 'difffox-review.md', 'text/markdown');
        break;
      }
      if (isPrivateGitHubModel(model)) {
        const resCheck = await ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' });
        if (!model) break;
        if (!resCheck.allowFullExport && !resCheck.scrubbed) {
          message(L('ghPriv.leaseExpiringBanner', { reason: resCheck.status || 'expiring', sec: 0 }));
          break;
        }
        const mdText = markdown(
          model,
          rows,
          { ...review, shareNotes: resCheck.allowFullExport ? shareNotes : false },
          $('#decision')?.value || 'comment',
          resCheck.allowFullExport ? review.summary : '',
          signals,
          { lang: currentLang },
        );
        if ($('#preview')) $('#preview').textContent = mdText;
        saveAs(mdText, resCheck.allowFullExport ? 'difffox-review.md' : 'difffox-private-redacted.md', 'text/markdown');
        break;
      }
      saveAs($('#preview').textContent, 'difffox-review.md', 'text/markdown');
      break;
    }
    case 'copy': {
      const shareNotes = Boolean($('#share-notes')?.checked);
      let copyText = $('#preview')?.textContent ?? '';
      if (meta?.localGit) {
        await ensureLocalGitFreshBeforeAction();
        if (!model) break;
        const res = recommendation();
        if ($('#confirm') && isLocalGitFreshnessBlocked(model, review)) $('#confirm').checked = false;
        if ($('#approve')) $('#approve').disabled = res.status !== 'ready';
        if ($('#approve')?.disabled && $('#decision')?.value === 'approve') {
          $('#decision').value = res.status === 'changes' ? 'changes' : 'comment';
        }
        copyText = markdown(
          model,
          rows,
          { ...review, shareNotes },
          $('#decision')?.value || 'comment',
          review.summary,
          signals,
          { lang: currentLang },
        );
        if ($('#preview')) $('#preview').textContent = copyText;
      } else if (isPrivateGitHubModel(model)) {
        const resCheck = await ensurePrivateGitHubFreshBeforeAction({ trigger: 'action' });
        if (!model) break;
        if (!resCheck.allowFullExport && !resCheck.scrubbed) {
          message(L('ghPriv.leaseExpiringBanner', { reason: resCheck.status || 'expiring', sec: 0 }));
          break;
        }
        copyText = markdown(
          model,
          rows,
          { ...review, shareNotes: resCheck.allowFullExport ? shareNotes : false },
          $('#decision')?.value || 'comment',
          resCheck.allowFullExport ? review.summary : '',
          signals,
          { lang: currentLang },
        );
        if ($('#preview')) $('#preview').textContent = copyText;
      }
      try {
        await navigator.clipboard.writeText(copyText);
        b.textContent = L('common.copied');
      } catch {
        if ($('#preview')) {
          $('#preview').closest('details').open = true;
          const range = document.createRange();
          range.selectNodeContents($('#preview'));
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          b.textContent = L('modal.exportPressCopy');
        }
      }
      break;
    }
  }
});
document.addEventListener('keydown', (e) => {
  if (dialog.open) return;
  if (startFlow.getState().view === 'start') {
    if (e.key === 'Escape' && startFlow.getState().hasActiveSession) {
      e.preventDefault();
      cancelSwitchSource();
    }
    return;
  }
  if (e.target.closest('input,textarea,select')) return;
  if (e.key === '/') {
    e.preventDefault();
    search();
  }
  if (e.key === 'Escape') {
    if ($('.expanded')) expand();
    else if (panel) {
      e.preventDefault();
      closeInspector();
    }
  }
});
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const onFocusCheck = () => {
    if (document.visibilityState !== 'visible') return;
    if (!isPrivateGitHubModel(model)) return;
    if (!ghPrivClient.shouldRunFocusCheck()) return;
    ensurePrivateGitHubFreshBeforeAction({ trigger: 'focus' });
  };
  window.addEventListener('focus', onFocusCheck);
  document.addEventListener('visibilitychange', onFocusCheck);
}
if (startFlow.getState().view === 'start') {
  renderStartScreen();
} else {
  load(initial);
}
