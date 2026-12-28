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
import { configureAI, cancelAI } from './ai.js';
import { resolveCitationTarget } from './ai-state.js';
import { replaceAI, importReview } from '../src/ai.mjs';
import { banner, board } from './advice.js';
import { assess, findings, commentFor } from '../src/advice.mjs';
import { coverage } from '../src/coverage.mjs';
import { esc as h, $, ico, btn, ib, basename, states, logo } from './ui.js';
import { draw, bindStage, fit, zoom } from './graph.js';
import { checklist, locationOf, markdown } from '../src/review.mjs';
import { fileDiff } from '../src/shared.mjs';
import {
  MASKED_NAME,
  MASKED_NOTE,
  MASKED_PATH,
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
  DATA_GUARANTEES,
  SOURCE_CATALOG,
  START_GUIDE_STEPS,
  createStartFlowController,
  formatDocumentTitle,
  formatSessionIdentity,
  getAvailableSources,
  validateIncomingJsonPayload,
} from './start-state.js';

let showAllCases = false,
  foldCases = false;
const initial = JSON.parse($('#model').textContent);
const smallReport = location.protocol === 'file:' && !$('#offline-engine');
const startFlow = createStartFlowController({ initialModel: initial, smallReport });
let model, meta, nodes, review, rows, key, mode, tab, panel, worker, toastTimer, temporary, observer;
let noteDraft = null,
  lastDialog = null,
  returnAnchor = null;
function terminateWorker() {
  worker?.terminate();
  worker = null;
}
const flowIndex = () => buildFlowContextIndex(model, review);
const safeNodeName = (n, idx = flowIndex()) => (!n ? '' : idx.isNodeExcluded(n) ? MASKED_NAME : n.name);
const safeNodePath = (n, idx = flowIndex()) => (!n ? '' : idx.isNodeExcluded(n) ? MASKED_PATH : n.path);
const safeLocation = (n, idx = flowIndex()) =>
  !n ? '' : idx.isNodeExcluded(n) ? MASKED_PATH : locationOf(n);
const safeRowText = (r, idx = flowIndex()) =>
  r?.kind === 'impact' && idx.isNodeExcluded(r.impact?.id) ? MASKED_NAME : r?.text || '';
const redactedBox = (msg = 'Mục này thuộc phạm vi đã loại trừ (excluded_path). Nội dung và đường dẫn đã được che.') =>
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
  `<span class="badge ${n.state}">${n.rewired ? 'Đổi liên kết' : states[n.state]}</span>`;
const buttons = (items, selected, action) =>
  `<div class="switch">${items.map(([k, v]) => btn(action, v, '', k === selected ? 'active' : '', `data-val="${k}" aria-pressed="${k === selected}"`)).join('')}</div>`;
function message(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 3400);
}
function save() {
  try {
    localStorage.setItem(key, JSON.stringify(review));
  } catch {
    if (!temporary) message('Trình duyệt chặn lưu. Hãy xuất review trước khi đóng.');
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
    revokedScope: { excludedPaths: [], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
    importMeta: null,
  };
}
function updateTask(text) {
  if (review.task === text) return;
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
  const computed = findings(nextModel);
  const keys = sessionKeys(nextModel);
  let nextReview = imported.review;
  let nextTemp = false;
  try {
    nextReview = localReview(nextModel, nextReview, localStorage, keys);
  } catch {
    message('Không thể đọc tiến độ cũ. Bản lưu trước chưa bị thay đổi.');
    nextTemp = true;
  }
  if (fixture) nextReview.importMeta = null;
  nextReview.fixture = fixture;
  if (token === null) startFlow.invalidatePendingLoad();
  const commit = startFlow.commitLoadedSession(token, nextModel, nextReview.importMeta);
  if (!commit.committed) return false;

  terminateWorker();
  cancelAI();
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
  document.title = formatDocumentTitle('review', nextModel, nextReview.importMeta);
  render();
  return true;
}

function renderIdentityStrip(report, importMeta = null) {
  const id = formatSessionIdentity(report, importMeta);
  return `<div class="id-strip" aria-label="Định danh phiên review">
    <span class="id-pill id-source">${h(id.sourceTag)}</span>
    <span class="id-pill id-repo" title="${h(id.repoDisplay)}">${ico('Github', 14)}<span>${h(id.repoDisplay)}</span></span>
    <span class="id-pill id-pr">${ico('GitPullRequest', 14)}<span>${h(id.prLabel)}</span></span>
    <span class="id-pill id-branches">${ico('GitBranch', 14)}<code>${h(id.branchPair)}</code></span>
    <span class="id-pill id-sha" title="${h(id.shaTitle)}"><code>${h(id.shaDisplay)}</code></span>
  </div>`;
}

function startSourceForm(state) {
  const kind = state.sourceTab;
  const pending = Boolean(state.pendingLoad);
  const workerBlocked = smallReport && (kind === 'paste' || kind === 'folders');
  const tabs = [
    ['json', 'JSON / CI'],
    ['cli', 'Git CLI'],
    ['paste', 'Dán code (v0.5)'],
    ['folders', 'Hai thư mục (v0.5)'],
  ];
  let body = '';
  if (kind === 'json') {
    body = `<label class="start-field">Chọn tệp báo cáo DiffFox hoặc kết quả CI (.json)
        <input type="file" accept=".json" id="start-json">
      </label>
      <p>Mở báo cáo JSON đã xuất từ CLI, hoặc nhập kết quả CI <code>schema: 2</code> khớp đúng repo, thư mục và đầy đủ hai SHA của phiên đang mở.</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', pending ? 'Đang mở…' : 'Mở báo cáo JSON', 'FolderOpen', 'primary', `data-val="json"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', 'Hủy đang tải', 'X', 'outline') : ''}</span>
      </div>`;
  } else if (kind === 'cli') {
    body = `<p>Từ thư mục DiffFox, chạy lệnh chỉ đọc commit bên dưới (không chạy mã của PR, không gửi dữ liệu ra mạng):</p>
      <div class="start-cli-box">
        <pre id="cli-snippet">${h(CLI_COMMAND_SNIPPET)}</pre>
        ${btn('copy-cli', 'Sao chép lệnh CLI', 'Copy', 'outline tiny')}
      </div>
      <p>Mở tệp <code>review.html</code> để vào thẳng màn review v0.5, hoặc đổi đuôi sang <code>.json</code> và mở ở thẻ <b>JSON / CI</b>. Thêm <code>--repository owner/repo --evidence evidence.json</code> để đính kèm kết quả CI.</p>`;
  } else if (workerBlocked) {
    body = `<p>Bản HTML rút gọn mở qua <code>file://</code> không nhúng Web Worker phân tích cục bộ. Hãy chuyển sang thẻ <b>JSON / CI</b>, <b>Git CLI</b>, hoặc mở bản đầy đủ <code>release/DiffFox.html</code>.</p>`;
  } else if (kind === 'paste') {
    const draft = state.drafts?.paste || { title: '', task: '', before: '', after: '' };
    body = `<label class="start-field">Tiêu đề PR<input id="start-title" placeholder="Review thay đổi" maxlength="180" value="${h(draft.title)}"></label>
      <label class="start-field">Yêu cầu task · mỗi dòng một tiêu chí<textarea id="start-requirements" rows="3" placeholder="Ví dụ: Giữ quy tắc làm tròn [calculateTotal]">${h(draft.task)}</textarea></label>
      <div class="pair">
        <label class="start-field">Trước PR<textarea spellcheck="false" id="start-before" rows="7" placeholder="JavaScript hoặc TypeScript">${h(draft.before)}</textarea></label>
        <label class="start-field">Sau PR<textarea spellcheck="false" id="start-after" rows="7" placeholder="JavaScript hoặc TypeScript">${h(draft.after)}</textarea></label>
      </div>
      <p>Dán hai phiên bản của cùng một tệp. Phân tích tĩnh bằng Web Worker cục bộ trên máy.</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', pending ? 'Đang phân tích…' : 'Phân tích mã', 'Workflow', 'primary', `data-val="paste"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', 'Hủy đang tải', 'X', 'outline') : ''}</span>
      </div>`;
  } else {
    const draft = state.drafts?.folders || { title: '', task: '' };
    body = `<label class="start-field">Tiêu đề PR<input id="start-title" placeholder="Review thay đổi" maxlength="180" value="${h(draft.title)}"></label>
      <label class="start-field">Yêu cầu task · mỗi dòng một tiêu chí<textarea id="start-requirements" rows="3" placeholder="Ví dụ: Giữ quy tắc làm tròn [calculateTotal]">${h(draft.task)}</textarea></label>
      <div class="pair">
        <label class="start-field">Thư mục trước PR<input type="file" webkitdirectory multiple id="start-before"></label>
        <label class="start-field">Thư mục sau PR<input type="file" webkitdirectory multiple id="start-after"></label>
      </div>
      <p>Chọn hai thư mục gốc tương ứng. Chỉ đọc JS, TS và tsconfig.json. Không đối chiếu tệp ngoài phạm vi như CSS, SQL hay tài nguyên.</p>
      <div class="row wrap start-actions">
        ${btn('start-analyze', pending ? 'Đang phân tích…' : 'Phân tích hai thư mục', 'Workflow', 'primary', `data-val="folders"${pending ? ' disabled' : ''}`)}
        <span id="start-cancel-slot">${pending ? btn('cancel-load', 'Hủy đang tải', 'X', 'outline') : ''}</span>
      </div>`;
  }

  return `<div class="start-tabs" role="tablist" aria-label="Chọn nguồn dữ liệu cục bộ">
      ${tabs
        .map(([id, label]) =>
          btn(
            'start-tab',
            h(label) + (smallReport && (id === 'paste' || id === 'folders') ? ' · thiếu Worker' : ''),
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
  const errorBox = state.error
    ? `<div class="start-alert" role="alert">
        <div class="start-alert-head">${ico('CircleAlert', 18)}<strong>Không thể mở nguồn đã chọn</strong></div>
        <p>${h(state.error.message)}</p>
        <div class="row wrap start-actions">
          ${btn('retry-start', 'Thử lại', 'RotateCcw', 'outline tiny')}
          ${initial.metadata?.demo ? btn('start-sample', 'Mở PR mẫu [MẪU]', 'FlaskConical', 'outline tiny') : ''}
          ${active ? btn('cancel-switch', 'Quay lại phiên đang mở', 'Undo2', 'primary tiny') : ''}
        </div>
      </div>`
    : '';

  const noticeBox = state.unavailableNotice
    ? `<div class="start-notice" role="status">
        <div class="start-alert-head">${ico('Info', 18)}<span class="start-badge">${h(state.unavailableNotice.badge)}</span><strong>${h(state.unavailableNotice.title)}</strong></div>
        <p>${h(state.unavailableNotice.message)}</p>
        <div class="row wrap start-actions">
          ${btn('start-tab', state.unavailableNotice.fallbackTab === 'cli' ? 'Mở hướng dẫn Git CLI' : 'Mở thẻ JSON / CI', 'ChevronRight', 'outline tiny', `data-val="${h(state.unavailableNotice.fallbackTab || 'cli')}"`)}
          ${btn('dismiss-notice', 'Đã hiểu', 'Check', 'link tiny')}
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
    submitBtn.disabled = pending;
    const idleLabel =
      kind === 'json' ? 'Mở báo cáo JSON' : kind === 'paste' ? 'Phân tích mã' : 'Phân tích hai thư mục';
    const busyLabel = kind === 'json' ? 'Đang mở…' : 'Đang phân tích…';
    const icon = kind === 'json' ? 'FolderOpen' : 'Workflow';
    submitBtn.innerHTML = ico(icon) + (pending ? busyLabel : idleLabel);
  }
  const cancelSlot = $('#start-cancel-slot');
  if (cancelSlot) {
    cancelSlot.innerHTML = pending ? btn('cancel-load', 'Hủy đang tải', 'X', 'outline') : '';
  }
}

function syncStartDraftFromDom() {
  const state = startFlow.getState();
  if (state.sourceTab === 'paste') {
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

function renderStartScreen() {
  observer?.disconnect();
  const state = startFlow.getState();
  const hasSample = initial.metadata?.demo === true;
  const active = state.hasActiveSession ? state.activeModel : null;
  document.title = formatDocumentTitle('start', active, state.activeImportMeta);

  const readySources = getAvailableSources({ hasSample, smallReport });
  const unavailableSources = SOURCE_CATALOG.filter((item) => item.group === 'unavailable');
  const guideSteps = hasSample
    ? START_GUIDE_STEPS
    : [
        {
          step: '1',
          title: 'Chọn nguồn cục bộ khả dụng',
          detail: smallReport
            ? 'Mở báo cáo JSON / kết quả CI schema 2, hoặc chạy lệnh Git CLI chỉ đọc commit để xuất báo cáo.'
            : 'Mở báo cáo JSON / kết quả CI schema 2, chạy Git CLI, hoặc dùng Dán code / Hai thư mục.',
        },
        ...START_GUIDE_STEPS.slice(1),
      ];
  const heroCopy = hasSample
    ? `<div class="row wrap"><span class="start-badge">[BẮT ĐẦU · DF-602]</span><span class="start-badge">[MẪU] northstar/storefront #248</span></div>
          <h1>Hiểu dữ liệu trước khi review, bắt đầu bản mẫu ngay</h1>
          <p>Mở PR mẫu <code>northstar/storefront #248</code> (lỗi làm tròn <code>21,59 → 21,5892</code> tại <code>pricing.ts:6</code>) chỉ với 1 chạm — không cần token, dán mã nguồn hay chỉnh HTML.</p>
          <div class="row wrap start-actions">
            ${btn('start-sample', 'Bắt đầu review mẫu ngay', 'FlaskConical', 'primary start-cta')}
            ${btn('start-tab', 'Mở báo cáo JSON / CI', 'FolderOpen', 'outline', 'data-val="json"')}
            ${btn('start-tab', 'Xem lệnh Git CLI', 'Terminal', 'outline', 'data-val="cli"')}
          </div>
          <small>Thiết lập ban đầu (mở file HTML hoặc chạy <code>npm ci &amp;&amp; npm start</code>) tách riêng khỏi số thao tác trong ứng dụng (vào mẫu: 1 thao tác).</small>`
    : `<div class="row wrap"><span class="start-badge">[ĐỔI NGUỒN · BÁO CÁO HTML]</span></div>
          <h1>Đổi nguồn review cục bộ trên bản báo cáo này</h1>
          <p>Bản HTML do CLI xuất không nhúng PR mẫu. Hãy chọn báo cáo JSON, nhập kết quả CI <code>schema: 2</code>${smallReport ? ' hoặc chạy lệnh Git CLI chỉ đọc commit.' : ', chạy lệnh Git CLI chỉ đọc commit, hoặc dùng Dán code / Hai thư mục.'}</p>
          <div class="row wrap start-actions">
            ${btn('start-tab', 'Mở báo cáo JSON / CI', 'FolderOpen', 'primary start-cta', 'data-val="json"')}
            ${btn('start-tab', 'Xem lệnh Git CLI', 'Terminal', 'outline', 'data-val="cli"')}
          </div>
          <small>${smallReport ? 'Chế độ Dán code và Hai thư mục cần Web Worker nên chỉ dùng được trên bản đầy đủ release/DiffFox.html hoặc khi chạy npm start.' : 'Phiên đang mở chỉ bị thay thế sau khi nguồn mới nạp thành công hoàn toàn.'}</small>`;

  const activeBanner = active
    ? `<section class="card start-active-banner" aria-label="Phiên đang mở">
        <div class="start-active-head">
          <span class="start-badge">[PHIÊN ĐANG MỞ]</span>
          <strong>${h(active.metadata?.title || 'Phiên review hiện tại')}</strong>
          <small>${complete()}/${rows.length} đã kiểm tra · ${review.notes.length} ghi chú</small>
        </div>
        ${renderIdentityStrip(active, state.activeImportMeta)}
        <div class="row wrap start-actions">
          ${btn('cancel-switch', 'Hủy & quay lại phiên đang mở (Esc)', 'Undo2', 'primary')}
          <small>Chưa đổi nguồn cho tới khi nguồn mới nạp thành công hoàn toàn.</small>
        </div>
      </section>`
    : '';

  $('#app').innerHTML = `<header><div class="top">
      <div class="brand">${logo}DiffFox</div><div class="sep"></div>
      <span class="start-badge">[CỤC BỘ · 0 MẠNG · 0 TOKEN]</span>
      <div class="grow"></div>
      ${ib('help', 'Hướng dẫn và phạm vi phân tích', 'CircleHelp')}
      ${active ? btn('cancel-switch', 'Quay lại phiên đang mở', 'Undo2', 'outline') : ''}
    </div></header>
    <main class="start-main">
      ${activeBanner}
      <section class="card start-hero">
        <div class="start-hero-copy">
          ${heroCopy}
        </div>
        <div class="start-guarantees" aria-label="Cam kết minh bạch dữ liệu">
          <h2>${ico('Info', 18)} Minh bạch dữ liệu &amp; giới hạn</h2>
          <ul>${DATA_GUARANTEES.map((line) => `<li>${h(line)}</li>`).join('')}</ul>
        </div>
      </section>

      <section class="card start-steps" aria-label="Hướng dẫn 3 bước">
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

      <div class="start-grid">
        <section class="card start-card">
          <h2>${ico('ListChecks', 19)} Nguồn dùng được ngay</h2>
          <p>Chọn nguồn cục bộ để bắt đầu hoặc đổi sang dự án khác. Phiên cũ chỉ thay thế khi nguồn mới nạp thành công.</p>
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
          ${smallReport ? '<small>Lưu ý: Dán code và Hai thư mục cần Web Worker nên không khả dụng trên bản HTML rút gọn mở qua file://.</small>' : ''}
          ${startSourceForm(state)}
        </section>

        <section class="card start-card is-unavailable-panel">
          <h2>${ico('Unplug', 19)} Nguồn chưa tích hợp</h2>
          <p>Các kết nối bên dưới bị khóa rõ trên bản này và <b>không thu token</b>. Bấm vào thẻ để xem hướng thay thế cục bộ.</p>
          <div class="start-source-list">
            ${unavailableSources
              .map(
                (src) => `<button type="button" class="start-card is-unavailable" data-action="unavailable-source" data-val="${h(src.id)}">
                  <span class="start-badge is-locked">${h(src.badge)}</span>
                  <strong>${h(src.title)}</strong>
                  <small>${h(src.description)}</small>
                  <span class="start-unavailable-cta">Xem lý do &amp; hướng thay thế</span>
                </button>`,
              )
              .join('')}
          </div>
        </section>
      </div>
    </main>`;
}

function openStartScreen(sourceTab) {
  startFlow.openStartScreen({ sourceTab });
  renderStartScreen();
}

function cancelSwitchSource() {
  terminateWorker();
  const next = startFlow.cancelToActiveSession();
  if (next.view === 'review' && model) {
    document.title = formatDocumentTitle('review', model, review?.importMeta);
    render();
  } else {
    renderStartScreen();
  }
}

function showStartHelp() {
  const hasSample = initial.metadata?.demo === true;
  const guideSteps = hasSample
    ? START_GUIDE_STEPS
    : [
        {
          step: '1',
          title: 'Chọn nguồn cục bộ khả dụng',
          detail: smallReport
            ? 'Mở báo cáo JSON / kết quả CI schema 2, hoặc chạy lệnh Git CLI chỉ đọc commit.'
            : 'Mở báo cáo JSON / kết quả CI schema 2, chạy Git CLI, hoặc dùng Dán code / Hai thư mục.',
        },
        ...START_GUIDE_STEPS.slice(1),
      ];
  modal(
    'Hướng dẫn bắt đầu nhanh',
    `<h3>3 bước ngắn</h3>
    <ul>${guideSteps.map((s) => `<li><b>${h(s.step)}. ${h(s.title)}:</b> ${h(s.detail)}</li>`).join('')}</ul>
    <h3>Minh bạch dữ liệu</h3>
    <ul>${DATA_GUARANTEES.map((line) => `<li>${h(line)}</li>`).join('')}</ul>
    <p>${hasSample ? 'Mở PR mẫu <code>[MẪU]</code> để trải nghiệm đầy đủ không cần token, hoặc dùng Git CLI / báo cáo JSON cho repo thật.' : 'Bản HTML do CLI xuất không nhúng PR mẫu. Hãy dùng báo cáo JSON / kết quả CI hoặc lệnh Git CLI chỉ đọc commit.'} Các nguồn GitHub PR live và Git local trực tiếp hiện ở trạng thái <code>[CHƯA TÍCH HỢP]</code>.</p>`,
    btn('dismiss', 'Đã hiểu', 'Check', 'primary'),
  );
}

function render() {
  observer?.disconnect();
  $('#app').innerHTML = `<header><div class="top">
    <div class="brand">${logo}DiffFox</div><div class="sep"></div>
    <div class="repo">${ico('Github', 20)}<span>${h(meta.repo)}</span>
    ${meta.pr ? `<span class="pr">${ico('GitPullRequest', 14)} #${h(meta.pr)}</span>` : ''}</div>
    <div class="grow"></div>
    ${meta.demo ? `<span class="demo">${ico('FlaskConical', 15)} [MẪU]</span>` : ''}
    ${ib('help', 'Hướng dẫn và phạm vi phân tích', 'CircleHelp')}
    ${btn('ai-review', '<span>AI review</span>', 'Sparkles', 'ai-launch', 'aria-label="AI review" title="AI review"')}
    ${btn('switch-source', 'Đổi nguồn', 'FolderOpen', 'outline openbtn')}</div>
    ${renderIdentityStrip(model, review?.importMeta)}</header>
    <main><section class="intro"><div class="intro-text"><h1>${h(meta.title)}</h1>
      <div class="meta"><span class="refs" title="${h((meta.baseSha || '') + ' / ' + (meta.headSha || ''))}">
        ${ico('GitBranch', 16)}<code>${h(meta.head)}</code> <span>vào</span> <code>${h(meta.base)}</code></span>
        <i></i><button class="filecount" data-action="files">${ico('Files', 16)} ${model.files.length} tệp thay đổi</button>
        ${colorCount({ added: total('added'), removed: total('removed') })}
        ${flags() ? btn('help', flags() + ' cảnh báo', 'TriangleAlert', 'warning tiny') : ''}
      </div></div><div class="intro-actions"><div id="progress"></div>
      ${btn('export', 'Tổng kết review', 'ClipboardCheck', 'primary')}</div></section>
    <div id="verdict" aria-live="polite"></div>
    <section class="card" id="cases" aria-label="Đối chiếu hành vi"></section>
    <div class="workspace">
      <section class="canvas card"><div class="bar">
        <h2>${ico('Workflow', 20)} Sơ đồ luồng</h2>
        <div id="modes"></div>
        <div class="actions">${ib('search', 'Tìm hàm hoặc tệp (/)', 'Search')}${ib('expand', 'Phóng to sơ đồ', 'Expand')}</div>
      </div>
      <div class="field"><div id="stage"></div><span id="scope"></span>
        <div class="zoom">${ib('minus', 'Thu nhỏ', 'Minus')}<button id="percent" data-action="fit" title="Thu gọn vừa khung">100%</button>${ib('plus', 'Phóng to', 'Plus')}<div class="sep"></div>${ib('fit', 'Vừa khung', 'Scan')}</div>
      </div>
      <footer>${['modified', 'added', 'removed', 'same'].map((state) => `<span class="${state}"><i></i>${states[state]}</span>`).join('')}
      <div class="grow"></div>${ib('help', 'Cách đọc sơ đồ', 'Info')}</footer></section>
      <aside class="card" id="side"></aside></div>
    </main>`;
  bindStage();
  refresh();
  observer = new ResizeObserver(fit);
  observer.observe($('#stage'));
}
function refresh() {
  $('#modes').innerHTML = buttons(
    [
      ['old', 'Trước PR'],
      ['current', 'Sau PR'],
      ['both', 'So sánh'],
    ],
    mode,
    'mode',
  );
  const k = complete(),
    n = rows.length;
  const idx = flowIndex();
  $('#progress').innerHTML =
    `<span class="ring" style="--p:${n ? (360 * k) / n : 0}deg"></span><span><b>${k}/${n}</b> đã kiểm tra</span>`;
  draw(model, mode, panel?.node || '', panel?.row != null && rows[panel.row] ? rows[panel.row].ids : [], {
    isNodeExcluded: (node) => idx.isNodeExcluded(node),
    maskText: (text, path) => idx.maskLine(text, path),
  });
  side();
}
function side() {
  refreshAdvice();
  const area = $('#side');
  if (panel) area.innerHTML = inspector();
  else {
    area.innerHTML = `<nav>${[
      ['checks', 'Kiểm tra', 'ListChecks'],
      ['files', 'Tệp', 'Files'],
      ['notes', 'Ghi chú', 'MessageSquare'],
    ]
      .map(([id, title, icon]) =>
        btn(
          'tab',
          title + (id === 'notes' && review.notes.length ? ' (' + review.notes.length + ')' : ''),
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
        : `<small>${first ? `<code>${h(safeNodeName(first, idx))}${first.kind === 'function' && !idx.isNodeExcluded(first) ? '()' : ''}</code>${r.ids.length > 1 ? ' +' + (r.ids.length - 1) : ''}` : 'Chưa liên kết mã'}</small>`
    }
    </span>${ico('ChevronRight', 16)}</button>`;
}
function checks() {
  const idx = flowIndex();
  const tasks = taskRows(),
    risks = rows.filter((r) => r.kind === 'impact');
  const tests = model.impacts.filter((i) => i.test);
  return `<section class="group"><div class="group-head"><span class="purple">${ico('Target', 19)}</span>
    <h3>Yêu cầu task</h3><span class="num">${tasks.length}</span><div class="grow"></div>${ib('edit', 'Sửa yêu cầu', 'Pencil')}</div>
    ${tasks.length ? tasks.map(rowButton).join('') : btn('edit', 'Nhập yêu cầu task', 'Plus', 'outline wide')}</section>
    <section class="group"><div class="group-head"><span class="orange">${ico('Network', 19)}</span>
    <h3>Luồng có thể bị ảnh hưởng</h3><span class="num">${risks.length}</span></div>
    ${risks.length ? risks.map(rowButton).join('') : '<p>Chưa tìm được luồng gọi từ điểm vào không đổi. Vẫn cần kiểm tra thủ công.</p>'}</section>
    ${tests.length ? `<section class="group"><h3>Kiểm thử có đường gọi</h3>${tests.map((t) => btn('node', h(safeNodePath(byId(t.id), idx)), 'FlaskConical', 'link', at(indexOf(t.id)))).join('')}</section>` : ''}
    <button class="limits" data-action="help">${ico('Info', 16)}<span>Phân tích tĩnh · ${h(model.stats.headFiles)} tệp JS/TS sau PR</span>${ico('ChevronRight', 14)}</button>`;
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
        const label = excluded ? MASKED_PATH : f.path;
        return `<button data-action="file" ${at(model.files.indexOf(f))} class="file-row" aria-label="${h(label)}">
    ${ico(review.viewed.includes(f.path) ? 'CircleCheck' : 'FileDiff')}<span>${h(label)}</span>${excluded ? '<span class="flow-status-tag">excluded_path</span>' : colorCount(f)}</button>`;
      })
      .join('') || '<p>Không có tệp phù hợp.</p>'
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
  const group = (title, data, render) =>
    data.length
      ? `<details><summary>${title} (${data.length})</summary>
      ${data.map(render).join('')}</details>`
      : '';
  return `<section class="group"><h3>Đối chiếu phạm vi</h3>
    <p>${changed.length - unlinked.length}/${changed.length} khai báo thay đổi đã được liên kết trực tiếp với yêu cầu. Kiểm tra phần còn lại để tìm thay đổi ngoài dự kiến.</p>
    ${group('Chưa liên kết với task', unlinked, item)}
    ${group('Lời gọi đã mất', removed, edge)}
    ${group('Thay đổi điều kiện gọi', conditions, edge)}</section>`;
}
function files() {
  return `<section class="group"><h3>Đã xem ${review.viewed.length}/${model.files.length} tệp</h3>
    <input id="file-search" type="search" placeholder="Tìm theo đường dẫn" aria-label="Tìm theo đường dẫn">
    <div id="file-list">${fileList()}</div>
    <p>${model.files.filter((f) => f.test).length} tệp kiểm thử thay đổi. Kiểm tra cả phần ngoài sơ đồ như cấu hình, import và biến toàn cục.</p>
    ${btn('help', 'Phạm vi phân tích', 'Info', 'link')}</section>${extraChecks()}`;
}
function notes() {
  const idx = flowIndex();
  const inline = review.notes.map((n, i) => {
    const excluded = idx.isLocationExcluded(n.location);
    return `<article><div class="row"><b>${h(excluded ? MASKED_PATH : n.location)}</b><div class="grow"></div>
    ${excluded ? '' : ib('edit-note', 'Sửa ghi chú', 'Pencil', at(i))}${ib('remove-note', 'Xoá ghi chú', 'Trash2', at(i))}</div><p>${h(excluded ? MASKED_NOTE : n.text)}</p></article>`;
  });
  const feedback = rows
    .filter((r) => review.results[r.key]?.note)
    .map((r) => {
      const noteState = formatRowNoteState(r, review.results[r.key].note, idx);
      return `<article>
    ${btn('row', h(safeRowText(r, idx)), 'MessageSquare', 'link', at(rows.indexOf(r)))}<p>${h(noteState.displayText)}</p></article>`;
    });
  return `<section class="group"><h3>Nhận xét của bạn</h3>${
    [...inline, ...feedback].join('') ||
    '<p>Mở một hàm hoặc tệp rồi chọn dòng code để ghi chú. Bạn có thể chọn kèm ghi chú khi xuất báo cáo.</p>'
  }
    ${btn('note', 'Thêm ghi chú chung', 'Plus', 'outline wide')}</section>`;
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
) {
  const { chunks } = fileDiff(before, after);
  let text = '',
    count = 0;
  for (const c of chunks) {
    const lines = c.value.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const start = citation?.side === 'old' ? a : b;
    const citedChunk = citation && citation.line >= start && citation.line < start + lines.length;
    const skip = full && !citedChunk && !c.added && !c.removed && lines.length > 16;
    for (let i = 0; i < lines.length; i++) {
      if (skip && i === 5) {
        const size = lines.length - 10;
        text += `<span class="gap">… ${size} dòng không đổi …</span>`;
        a += size;
        b += size;
        i += size - 1;
        continue;
      }
      if (++count > 2800) return text + '<span class="gap">Đã rút gọn. Xem tiếp trong IDE.</span>';
      const old = c.added || !sidePresence.hasOld ? null : a++,
        current = c.removed || !sidePresence.hasCurrent ? null : b++;
      const highlighted =
        citation &&
        ((citation.side === 'old' && old !== null && citation.line === old) ||
          (citation.side === 'current' && current !== null && citation.line === current));
      const oldSide = c.removed || (highlighted && citation.side === 'old');
      const lineNo = oldSide ? old : current;
      const location = path + ':' + lineNo + (oldSide ? ' (trước PR)' : '');
      text += `<button class="line ${highlighted ? 'cited ' : ''}${c.added ? 'ins' : c.removed ? 'del' : ''}" data-action="line" data-loc="${h(location)}" title="Thêm nhận xét tại ${h(location)}"><i>${old ?? ''}</i><i>${current ?? ''}</i><em>${c.added ? '+' : c.removed ? '−' : ' '}</em><code>${h(lines[i]) || ' '}</code></button>`;
    }
  }
  return text;
}
function citationHeader(f) {
  if (!f) return '';
  const idx = flowIndex();
  const masked =
    idx.isPathExcluded(f.file || f.path) || idx.isLocationExcluded(f.location);
  const loc = masked ? MASKED_PATH : f.location;
  const quote = masked ? '[Đã che trích dẫn]' : f.quote;
  if (f.evidence)
    return `<div class="ai-citation"><b>${h(f.title)}</b><code>${h(loc)} · ${h(quote)}</code></div>`;
  return `<div class="ai-citation"><b>${ico('Sparkles', 15)} ${h(f.title)}</b>
    <code>${h(loc)} · ${h(quote)}</code>
    ${btn('filter-advice', 'Trở lại nhận xét AI', 'ChevronRight', 'link tiny', 'data-val="ai"')}</div>`;
}
function diff(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  const a = n.old,
    b = n.current;
  if (n.kind === 'module') return '<p>Xem toàn tệp để xác định dòng thực thi ở cấp mô-đun.</p>';
  return `<div class="codebox">${sourceLines(idx.maskCode(a?.code, n.path), idx.maskCode(b?.code, n.path), a?.line, b?.line, n.path, false, panel.citation, { hasOld: Boolean(a), hasCurrent: Boolean(b) })}</div>`;
}
function logic(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  return (
    ['old', 'current']
      .filter((side) => n[side])
      .map((side) => {
        const v = n[side];
        return `<h4>${side === 'old' ? 'Trước PR' : 'Sau PR'}</h4><div class="steps">${v.steps.map((s) => `<div><i>${ico(s.kind === 'branch' ? 'Split' : s.kind === 'return' ? 'Undo2' : 'CodeXml', 14)}</i><div><small>Dòng ${h(s.line)}${s.guard ? ' · ' + h(idx.maskLine(s.guard, n.path)) : ''}</small><code>${h(idx.maskLine(s.text, n.path))}</code></div></div>`).join('') || '<p>Xem khai báo trong diff.</p>'}</div>`;
      })
      .join('') + '<p>Các câu lệnh theo vị trí trong mã. Nhánh điều kiện có thể bỏ qua các bước.</p>'
  );
}
function pathView(p) {
  const idx = flowIndex();
  return ['old', 'current']
    .map(
      (side) =>
        `<div class="path"><small>${side === 'old' ? 'Trước PR' : 'Sau PR'}</small>${p[side]?.map((id) => btn('related', h(safeNodeName(byId(id), idx)), '', 'chip', at(indexOf(id)))).join(ico('ChevronRight', 13)) || 'Không tìm thấy đường gọi'}</div>`,
    )
    .join('');
}
function connections(n) {
  const idx = flowIndex();
  if (idx.isNodeExcluded(n)) return redactedBox();
  const edges = model.edges.filter((e) => e.from === n.id || e.to === n.id);
  return (
    edges
      .map((e) => {
        const outgoing = e.from === n.id,
          target = outgoing ? e.to : e.from,
          targetNode = byId(target),
          fromNode = byId(e.from),
          targetExcluded = idx.isNodeExcluded(targetNode || target);
        const label =
          e.kind === 'ref' ? (outgoing ? 'Tham chiếu' : 'Được dùng bởi') : outgoing ? 'Gọi' : 'Được gọi bởi';
        return `<div class="connection"><small>${label} · ${states[e.state]}</small>
      ${btn('related', h(safeNodeName(targetNode, idx)), 'Route', 'link', at(indexOf(target)))}
      ${['old', 'current']
        .filter((side) => e[side] && (side === 'current' || e.state !== 'same'))
        .map((side) =>
          e[side]
            .map((s) => {
              if (targetExcluded) {
                return `<code>${side === 'old' ? 'Trước' : 'Sau'} · [Đã che liên kết]</code>`;
              }
              const guard = s.guard ? 'Nếu ' + idx.maskLine(s.guard, fromNode?.path) + ' · ' : '';
              return `<code>${side === 'old' ? 'Trước' : 'Sau'} L${h(s.line)} · ${h(guard)}${h(idx.maskLine(s.invocation, fromNode?.path))}</code>`;
            })
            .join(''),
        )
        .join('')}</div>`;
      })
      .join('') || '<p>Không có liên kết khác trong phạm vi.</p>'
  );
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
    <b>${r ? (r.impact ? 'Ảnh hưởng tiềm ẩn' : 'Kiểm tra yêu cầu') : 'Chi tiết mã'}</b><div class="grow"></div>${ib('close-ins', 'Đóng chi tiết', 'X')}</div>
    <div class="scroll detail">${citationHeader(panel.citation)}
    ${renderFlowStatusHtml(flowStatus, h)}
    ${
      r
        ? `<h3>${h(safeRowText(r, idx))}</h3>
      ${
        r.impact
          ? pathView(r.impact)
          : `<div class="row wrap">
        ${r.ids.map((id) => btn('related', h(safeNodeName(byId(id), idx)), '', 'chip ' + (panel.node === id ? 'chosen' : ''), at(indexOf(id)))).join('')}
        ${btn('link', 'Liên kết mã', 'Plus', 'link tiny')}</div>
        <p>${r.manual ? 'Liên kết do bạn chọn.' : r.ids.length ? 'Khớp tên trong task. Cần xác minh hành vi.' : 'Chưa khớp tên hàm. Chọn mã liên quan để đối chiếu.'}</p>`
      }
      ${proof ? `<div class="evidence"><b>Ví dụ đã chạy trên PR mẫu</b><code>${h(proof.call)}</code>Trước ${h(proof.before)} · Sau ${h(proof.after)}</div>` : ''}`
        : ''
    }
    ${
      n
        ? `<div class="detail-head"><h3>${h(safeNodeName(n, idx))}</h3>${stateLabel(n)}</div>
    <div class="row wrap"><small>${h(safeLocation(n, idx))}</small><div class="grow"></div>
    ${file >= 0 ? ib('file', 'Xem diff toàn tệp', 'FileDiff', at(file)) : ''}${nodeExcluded ? '' : ib('node-note', 'Ghi chú hàm', 'MessageSquarePlus')}</div>
    ${buttons(
      [
        ['diff', 'Diff'],
        ['logic', 'Logic'],
        ['calls', 'Liên kết'],
      ],
      panel.view,
      'view',
    )}
    ${panel.view === 'diff' ? diff(n) : panel.view === 'logic' ? logic(n) : connections(n)}
    ${!nodeExcluded && current?.unresolved ? `<p>${h(current.unresolved)} lời gọi chưa truy ra đích · ${current.examples.map((e) => h(idx.maskLine(e.name, n.path)) + ' L' + h(e.line)).join(', ')}</p>` : ''}
    ${
      !r
        ? `<h4>Liên quan</h4>${
            rows
              .filter((row) => row.ids.includes(n.id))
              .map(rowButton)
              .join('') || '<p>Chưa gắn với mục nào.</p>'
          }`
        : ''
    }`
        : ''
    }
    ${
      r
        ? noteState.readOnly
          ? `<label>Nhận xét<textarea id="result-note" rows="3" readonly disabled aria-label="Nhận xét đã che thuộc phạm vi bị loại" placeholder="${h(MASKED_NOTE)}">${h(noteState.inputValue)}</textarea></label>`
          : `<label>Nhận xét<textarea id="result-note" rows="3" placeholder="Bằng chứng, ca kiểm thử hoặc vấn đề cần sửa…">${h(noteState.inputValue)}</textarea></label>`
        : ''
    }
    </div>${r ? `<div class="verify">${result.status ? ib('reset-row', 'Bỏ kết quả', 'RotateCcw') : ''}${btn('fail', 'Có vấn đề', 'CircleAlert', 'danger ' + (result.status === 'fail' ? 'on' : ''))}${btn('pass', 'Đã xác nhận', 'Check', 'primary')}</div>` : ''}`;
}

const dialog = $('#dialog');
function modal(title, body, actions = '', wide = false) {
  if (dialog.classList.contains('ai-dialog')) dialog.onclick = null;
  dialog.className = wide ? 'wide-dialog' : '';
  dialog.innerHTML = `<div class="modal-top"><h2 id="modal-title">${title}</h2>${ib('dismiss', 'Đóng', 'X')}</div>
    <div class="modal-body">${body}</div>${actions ? `<div class="modal-foot">${actions}</div>` : ''}`;
  if (!dialog.open) dialog.showModal();
  else if (!dialog.contains(document.activeElement)) dialog.querySelector('button')?.focus();
}
function close() {
  cancelAI();
  dialog.onclick = null;
  dialog.close();
  terminateWorker();
  if (startFlow.getState().view === 'review') startFlow.invalidatePendingLoad();
}
dialog.oncancel = () => close();
const editTask = () =>
  modal(
    'Yêu cầu của task',
    `<p>Mỗi dòng là một tiêu chí bắt buộc. Có thể thêm mã ở đầu như [REQ-01], thêm [design] cho tiêu chí thiết kế và ghi tên hàm cuối dòng, ví dụ <code>[calculateTotal]</code>. Đổi task sẽ yêu cầu xác minh lại bằng chứng. Các ghi chú được giữ trong phiên.</p>
  <textarea rows="9" id="task" aria-label="Yêu cầu">${h(review.task)}</textarea>`,
    btn('save-task', 'Lưu yêu cầu', 'Check', 'primary'),
  );
function openPR(kind = smallReport ? 'json' : 'paste') {
  const options = [
    ['paste', 'Dán code'],
    ['folders', 'Hai thư mục'],
    ['json', 'JSON'],
    ['cli', 'Git CLI'],
  ];
  const browser = kind === 'folders' || kind === 'paste';
  const content = browser
    ? `<label>Tiêu đề PR<input id="title" placeholder="Review thay đổi" maxlength="180"></label>
    <label>Yêu cầu task · mỗi dòng một tiêu chí<textarea id="requirements" rows="3" placeholder="Ví dụ: Giữ quy tắc làm tròn [calculateTotal]"></textarea></label>
    <div class="pair">${['before', 'after']
      .map(
        (id, i) =>
          `<label>${i ? 'Sau PR' : 'Trước PR'}${
            kind === 'paste'
              ? `<textarea spellcheck="false" id="${id}" rows="9" placeholder="JavaScript hoặc TypeScript"></textarea>`
              : `<input type="file" webkitdirectory multiple id="${id}">`
          }</label>`,
      )
      .join('')}</div>
    <p>${kind === 'paste' ? 'Dán hai phiên bản của cùng một tệp. Với PR nhiều tệp, dùng hai thư mục hoặc CLI.' : 'Chọn hai thư mục gốc tương ứng. Chỉ đọc JS, TS và tsconfig.json. Không đối chiếu tệp ngoài phạm vi như CSS, SQL hay tài nguyên.'} Phân tích tĩnh trên máy. Chỉ gửi mã cho nhà cung cấp khi bạn chủ động chạy AI review.</p>`
    : kind === 'json'
      ? `<label>Báo cáo DiffFox hoặc bằng chứng CI (.json)<input type="file" accept=".json" id="json"></label>
      <p>Mở báo cáo hoặc nhập kết quả CI v2 cho đúng phiên bản đang xem. Kết quả review gắn với trình duyệt và phiên bản mã.</p>`
      : `<p>Từ thư mục DiffFox đã giải nén, chạy các lệnh sau. Thay đường dẫn repo, nhánh và tệp yêu cầu cho phù hợp.</p>
      <pre>npm ci
node bin/difffox.mjs --repo ../project \\
  --base main --head HEAD \\
  --task task.md --out review.html</pre>
      <p>Mở báo cáo HTML để review offline, hoặc đổi đuôi thành .json và mở ở thẻ JSON. Mặc định so sánh từ merge base. Thêm <code>--repository owner/repo --evidence evidence.json</code> để đối chiếu lần chạy CI theo từng tiêu chí. Chỉ đọc commit, không chạy code của PR.</p>`;
  modal(
    'Mở thay đổi',
    buttons(
      options.filter(([k]) => !smallReport || ['json', 'cli'].includes(k)),
      kind,
      'open-mode',
    ) +
      content +
      '<div class="error" id="error" role="alert"></div>',
    (initial.metadata.demo ? btn('demo', 'PR mẫu', 'FlaskConical', 'link') : '') +
      btn('json-out', 'Lưu JSON hiện tại', 'Download', 'outline') +
      (kind !== 'cli'
        ? btn(
            'analyze',
            browser ? 'Phân tích' : 'Mở báo cáo',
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
      button.textContent = 'Thử lại';
    }
    terminateWorker();
  };
  const finish = (result) => {
    if (token !== null && !startFlow.isCurrentLoad(token)) return;
    if (!result.files?.length && !result.metadata?.skipped?.length)
      throw new Error('Không tìm thấy thay đổi trong tệp hỗ trợ.');
    const loaded = load(result, false, { token });
    if (loaded && dialog.open) close();
  };
  try {
    if (kind === 'json') {
      const file = $('#json').files[0];
      if (!file) throw new Error('Chọn một báo cáo JSON.');
      token = startFlow.beginLoad('json', file.name || 'json');
      const rawText = await file.text();
      if (!startFlow.isCurrentLoad(token) || !dialog.open || !button.isConnected) return;
      const validated = validateIncomingJsonPayload(rawText, {
        activeModel: model,
        activeReview: review,
        hasActiveSession: startFlow.getState().hasActiveSession,
        hasSample: startFlow.getState().hasSample,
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
        message('Đã nhập kết quả. Hãy kiểm tra nguồn từng lượt chạy.');
        return;
      }
      if (dialog.open && button.isConnected) {
        finish(validated.raw);
        if (review.importMeta?.mode === 'readOnlyHistory') {
          message('Đã nhập ở chế độ lịch sử chỉ đọc. Hãy kiểm tra giới hạn xác minh.');
        }
      }
      return;
    }
    const paste = kind === 'paste';
    const get = (id) => (paste ? $(id).value : Array.from($(id).files));
    const before = get('#before'),
      after = get('#after');
    if (paste ? !(before.trim() || after.trim()) : !(before.length && after.length))
      throw new Error('Hãy cung cấp mã nguồn để so sánh.');
    if (before.length + after.length > 300000 && paste)
      throw new Error('Với tệp lớn hãy dùng CLI hoặc hai thư mục.');
    terminateWorker();
    token = startFlow.beginLoad(kind, $('#title').value.trim() || 'Review thay đổi');
    button.disabled = true;
    button.textContent = 'Đang phân tích…';
    const embedded = $('#offline-engine');
    if (embedded) {
      const data = Uint8Array.from(atob(embedded.textContent), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([data], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
    } else worker = new Worker('./analyzer.js');
    worker.onerror = () => {
      if (!startFlow.isCurrentLoad(token)) return;
      fail('Không khởi động được bộ phân tích. Hãy dùng Git CLI.');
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
        title: $('#title').value.trim() || 'Review thay đổi',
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

async function runStartAnalysis(kind, button) {
  let token = null;
  const fail = (text) => {
    if (token !== null && !startFlow.isCurrentLoad(token)) return;
    terminateWorker();
    startFlow.failLoad(token, text);
    if (startFlow.getState().view === 'start') updateStartFeedback(kind);
  };
  try {
    if (kind === 'json') {
      const input = $('#start-json');
      const file = input?.files?.[0];
      if (!file) throw new Error('Chọn một báo cáo DiffFox hoặc kết quả CI (.json) trước khi mở.');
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
        document.title = formatDocumentTitle('review', model, review?.importMeta);
        render();
        message('Đã nhập kết quả CI. Hãy kiểm tra nguồn từng lượt chạy.');
        return;
      }
      const loaded = load(validated.raw, false, { token });
      if (loaded && review.importMeta?.mode === 'readOnlyHistory') {
        message('Đã nhập ở chế độ lịch sử chỉ đọc. Hãy kiểm tra giới hạn xác minh.');
      }
      return;
    }

    const paste = kind === 'paste';
    const title = $('#start-title')?.value.trim() || 'Review thay đổi';
    const task = $('#start-requirements')?.value || '';
    const before = paste ? $('#start-before')?.value || '' : Array.from($('#start-before')?.files || []);
    const after = paste ? $('#start-after')?.value || '' : Array.from($('#start-after')?.files || []);
    if (paste) {
      startFlow.setSourceDraft('paste', { title, task, before, after });
    } else {
      startFlow.setSourceDraft('folders', { title, task });
    }
    if (paste ? !(before.trim() || after.trim()) : !(before.length && after.length))
      throw new Error('Hãy cung cấp đầy đủ mã nguồn hoặc hai thư mục trước/sau PR.');
    if (paste && before.length + after.length > 300000)
      throw new Error('Với tệp lớn hãy dùng lệnh Git CLI hoặc hai thư mục.');

    terminateWorker();
    token = startFlow.beginLoad(kind, title);
    if (button) button.disabled = true;
    updateStartFeedback(kind);
    const embedded = $('#offline-engine');
    if (embedded) {
      const data = Uint8Array.from(atob(embedded.textContent), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([data], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
    } else worker = new Worker('./analyzer.js');
    worker.onerror = () => {
      if (!startFlow.isCurrentLoad(token)) return;
      fail('Không khởi động được bộ phân tích cục bộ (Worker). Hãy dùng lệnh Git CLI.');
    };
    worker.onmessage = ({ data }) => {
      if (!startFlow.isCurrentLoad(token)) return;
      try {
        if (data.error) fail(data.error);
        else {
          if (!data.result?.files?.length && !data.result?.metadata?.skipped?.length)
            throw new Error('Không tìm thấy thay đổi trong tệp JS/TS hỗ trợ.');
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
    skipped = (meta.skipped || []).map((p) => (idx.isPathExcluded(p) ? MASKED_PATH : p));
  modal(
    'Cách đọc báo cáo',
    `<h3>1. Bắt đầu từ yêu cầu</h3>
    <p>Chọn một tiêu chí để đối chiếu với mã, xem điều kiện và thêm ghi chú. Chỉ xác nhận sau khi kiểm tra. Bấm vào hàm để xem các nơi sử dụng.</p>
    <h3>2. Theo đường gọi</h3>
    <p>Đường nối đi từ bên gọi đến nơi được gọi. Dấu cộng là liên kết mới, nét đứt có dấu trừ là liên kết đã mất. Nét chấm là tham chiếu, có thể không thực thi. Màu tím biểu thị thay đổi. Chế độ So sánh chồng hai phiên bản, hãy chọn từng phiên bản để theo luồng thực tế.</p>
    <p>Kéo nền để di chuyển, dùng Ctrl/⌘ và con lăn để thu phóng. Nhấn / để tìm hàm, Esc để quay lại. Với đồ thị lớn, chọn kết quả tìm kiếm để đổi vùng 35 nút.</p>
    <h3>3. Xem cả các luồng cũ</h3>
    <p>Đường ngắn nhất từ một điểm vào không đổi đến mã thay đổi là gợi ý cần xem lại. Đây là phân tích tĩnh, có thể bỏ sót callback, kiểu động, thư viện, dữ liệu, đường dẫn đặc biệt và tác động ngoài JS/TS. DiffFox không tự chạy kiểm thử hoặc thao tác GitHub.</p>
    <h3>4. Đối chiếu cùng AI nếu cần</h3>
    <p>Chọn AI review, chọn nhà cung cấp, model và tệp. Xem trước tiêu chí, mã trước và sau PR của tệp đã chọn và chỉ những đoạn ngữ cảnh bạn duyệt tường minh. Xác nhận kế hoạch rồi bấm chạy mới gửi dữ liệu. Bạn có thể sao chép prompt và nhập JSON thủ công. Mở từng trích dẫn để kiểm tra lập luận của model. Chỉ reviewer quyết định việc merge.</p>
    <h3>Phạm vi lần này</h3>
    <p>${h(meta.dir || meta.repo)} · ${h(s.baseFiles)} tệp trước, ${h(s.headFiles)} tệp sau · ${h(s.total)} khai báo sau PR. ${model.nodes.reduce((a, n) => a + Number(n.current?.unresolved || 0), 0)} lời gọi chưa phân giải trong các nút sau PR, gồm cả hàm thư viện.</p>
    ${meta.baseSha ? `<p>Base · ${h(meta.baseSha)}<br>Head · ${h(meta.headSha)}</p>` : ''}
    ${meta.scope ? '<p>Chỉ phân tích đầu vào JS/TS đã chọn. Không có thông tin đầy đủ về thay đổi ngoài phạm vi.</p>' : ''}
    ${s.diagnostics.map((d) => `<p class="error">${d.side === 'old' ? 'Trước' : 'Sau'} · ${h(idx.isPathExcluded(d.path) ? MASKED_PATH : d.path)}:${h(d.line)} · ${h(idx.isPathExcluded(d.path) ? 'Đã che chi tiết thuộc phạm vi bị loại.' : d.text)}</p>`).join('')}
    ${skipped.length ? `<h4>Tệp thay đổi ngoài phân tích</h4><pre>${h(skipped.join('\n'))}</pre>` : ''}
    <p>Nhận xét và tiến độ nằm trong bộ nhớ cục bộ của trình duyệt. Tệp HTML và JSON chứa mã nguồn. Chỉ chia sẻ với người có quyền xem mã.</p>`,
    btn('reset', 'Xoá tiến độ báo cáo này', 'Trash2', 'danger') +
      btn('dismiss', 'Đã hiểu', 'Check', 'primary'),
  );
}
function search(link = false) {
  const idx = flowIndex();
  modal(
    link ? 'Gắn mã với yêu cầu' : 'Tìm hàm hoặc đường dẫn',
    `<input type="search" id="query" placeholder="Tên hàm, lớp hoặc tệp…" aria-label="Tìm hàm"><div id="results"></div>`,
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
      `<p>${list.length} kết quả${list.length > 80 ? ' · Hiển thị 80 mục đầu' : ''}</p>` +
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
function showFile(i, citation) {
  const idx = flowIndex();
  const f = model.files[i],
    viewed = review.viewed.includes(f.path);
  const excluded = idx.isPathExcluded(f.path);
  const code = excluded
    ? ''
    : sourceLines(idx.maskCode(f.old, f.path), idx.maskCode(f.current, f.path), 1, 1, f.path, true, citation, {
        hasOld: Boolean(f.old),
        hasCurrent: Boolean(f.current),
      });
  modal(
    h(excluded ? MASKED_PATH : f.path),
    excluded
      ? redactedBox()
      : `<div class="row">${colorCount(f)}<small>Chọn dòng để ghi nhận xét</small></div>
    ${citationHeader(citation)}<div class="codebox full">${code}</div>`,
    (i > 0 ? btn('file', 'Tệp trước', '', 'outline', at(i - 1)) : '') +
      (i < model.files.length - 1 ? btn('file', 'Tệp tiếp', '', 'outline', at(i + 1)) : '') +
      (excluded
        ? ''
        : btn('viewed', viewed ? 'Bỏ đánh dấu' : 'Đã xem tệp', viewed ? 'Undo2' : 'Check', 'primary', at(i))),
    true,
  );
  if (!excluded && citation) document.querySelector('#dialog .line.cited')?.scrollIntoView({ block: 'nearest' });
}
function note(location = 'Chung', i = -1) {
  const idx = flowIndex();
  const excluded = idx.isLocationExcluded(location);
  const existing = typeof review.notes[i]?.text === 'string' ? review.notes[i].text : '';
  noteDraft = { location, i };
  modal(
    'Ghi chú review',
    `<p>${h(excluded ? MASKED_PATH : location)}</p>${
      excluded
        ? `<textarea rows="5" id="note" readonly disabled aria-label="Ghi chú đã che thuộc phạm vi bị loại" placeholder="${h(MASKED_NOTE)}">${h(existing ? MASKED_NOTE : '')}</textarea>`
        : `<textarea rows="5" id="note" aria-label="Ghi chú">${h(existing)}</textarea>`
    }`,
    excluded ? '' : btn('save-note', 'Lưu ghi chú', 'Check', 'primary'),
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
  return assess(model, rows, review, signals);
}
function refreshAdvice() {
  const result = recommendation();
  $('#verdict').innerHTML = banner(result);
  if (!$('#export-advice')) {
    const prevOffset = $('#cases .ev-grid')?.scrollTop;
    $('#cases').innerHTML = dashboard(result, model, review, showAllCases, foldCases);
    if (prevOffset && $('#cases .ev-grid')) $('#cases .ev-grid').scrollTop = prevOffset;
  }
  if ($('#export-advice')) $('#export-advice').innerHTML = banner(result, true);
}
function showAdvice(filter = 'all', page = 0) {
  const result = recommendation();
  activeAdvice = result.items;
  adviceFilter = activeAdvice.some((f) => f.tier === filter || (filter === 'ai' && f.rule === 'ai'))
    ? filter
    : 'all';
  modal(
    'Đề xuất trước khi merge',
    board(result, model, nodes, adviceFilter, page, review.ai, review.importMeta),
    btn('dismiss', 'Quay lại review', '', 'outline') +
      btn('export', 'Tổng kết review', 'ClipboardCheck', 'primary'),
  );
  dialog.classList.add('advice-dialog');
}
function rateAdvice(i) {
  const item = activeAdvice[i];
  modal(
    'Đánh giá phát hiện',
    `<h3>${h(item.title)}</h3><p>${h(item.detail)}</p>
    <div class="suggestion">${h(item.action)}</div>
    <label>Lý do hoặc bằng chứng<textarea id="basis" rows="4" placeholder="Ví dụ, đã thử dữ liệu ở cả hai phía ngưỡng…">${h(item.note)}</textarea></label>
    <p>Ghi lý do khi xác nhận thay đổi hợp lệ. Nếu phát hiện lỗi, chọn Cần sửa để đưa vào tổng kết.</p>
    <div id="rate-error" class="error" role="alert"></div>`,
    btn('advice', 'Trở lại', '', 'link') +
      (item.tier !== 'check'
        ? btn('resolve', 'Bỏ đánh giá', '', 'outline', at(i) + ' data-val="reset"')
        : '') +
      btn('resolve', 'Cần sửa', 'CircleAlert', 'danger', at(i) + ' data-val="fail"') +
      btn('resolve', 'Đã xác minh', 'Check', 'primary', at(i) + ' data-val="pass"'),
  );
}

function exportReview() {
  const left = rows.length - complete();
  modal(
    'Tổng kết review',
    `<div id="export-advice"></div><div class="totals">${complete()}/${rows.length} đã kiểm tra · <span id="block-count"></span> cần sửa · ${review.viewed.length}/${model.files.length} tệp đã xem</div>
    <p>${!taskRows().length ? 'Chưa nhập yêu cầu. ' : ''}${left ? 'Còn ' + left + ' mục chưa xác nhận. ' : ''}${flags() ? 'Có tệp ngoài phân tích hoặc lỗi cú pháp. ' : ''}Mỗi yêu cầu phải có bằng chứng đạt. Để đồng ý merge, cần xử lý các đề xuất bắt buộc, xác nhận mọi mục, xem các tệp và kiểm tra phạm vi.</p>
    ${
      meta.skipped?.length
        ? `<details><summary>${meta.skipped.length} tệp thay đổi ngoài phân tích</summary><pre>${h(meta.skipped.join('\n'))}</pre></details>
      <label class="tick"><input type="checkbox" id="outside" ${review.outside ? 'checked' : ''}>Tôi đã tự xem các tệp bị bỏ qua ở trên.</label>`
        : ''
    }
    <div class="ev-pending">${recommendation()
      .cases.filter((c) => c.state !== 'pass')
      .map((c) => '<p>' + h(c.row.requirementId) + ' · ' + h(c.reason) + '</p>')
      .join('')}</div>
    <label class="tick"><input type="checkbox" id="test-fail" ${review.testsFailed ? 'checked' : ''}>Tôi phát hiện test thất bại trên phiên bản này.</label>
    <label class="tick"><input type="checkbox" id="confirm" ${review.confirm ? 'checked' : ''}>Tôi đã kiểm tra kết quả test và các tác động ngoài sơ đồ.</label>
    <label>Kết luận của bạn<select id="decision"><option value="comment">Bình luận</option><option value="changes">Yêu cầu thay đổi</option><option id="approve" value="approve" disabled>Đồng ý merge</option></select></label>
    <label class="tick"><input type="checkbox" id="share-notes">Kèm ghi chú riêng và lý do của reviewer trong Markdown</label>
    <label>Nhận xét chung<textarea id="summary" rows="3" placeholder="Điều kiện cần đáp ứng trước khi merge…">${h(review.summary)}</textarea></label>
    <details><summary>Xem bản Markdown</summary><pre id="preview"></pre></details>
    <p>Bản nháp chỉ được sao chép hoặc tải về. Không gửi bình luận, duyệt hoặc merge trên GitHub.</p>`,
    btn('download', 'Tải .md', 'Download', 'outline') + btn('copy', 'Sao chép review', 'Copy', 'primary'),
  );
  const update = () => {
    review.testsFailed = $('#test-fail').checked;
    if (review.testsFailed) $('#confirm').checked = false;
    $('#confirm').disabled = review.testsFailed;
    review.outside = $('#outside')?.checked;
    review.confirm = $('#confirm').checked;
    review.summary = $('#summary').value;
    save();
    refreshAdvice();
    const result = recommendation();
    $('#block-count').textContent = result.counts.block;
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
    );
  };
  if (recommendation().status === 'changes') $('#decision').value = 'changes';
  for (const el of dialog.querySelectorAll('input,textarea,select')) el.oninput = update;
  update();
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
  $('[data-action="expand"]').title = full ? 'Thu gọn' : 'Phóng to sơ đồ';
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
    case 'start-sample':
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
      terminateWorker();
      startFlow.cancelPendingLoad();
      renderStartScreen();
      message('Đã hủy thao tác tải. Phiên hiện tại được giữ nguyên.');
      break;
    case 'start-tab':
      terminateWorker();
      startFlow.selectSourceTab(val);
      renderStartScreen();
      break;
    case 'start-analyze':
      await runStartAnalysis(val, b);
      break;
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
      ($('#start-json') || $('#start-before') || $('#start-title'))?.focus();
      break;
    case 'copy-cli':
      try {
        await navigator.clipboard.writeText(CLI_COMMAND_SNIPPET);
        b.textContent = 'Đã sao chép lệnh';
      } catch {
        modal(
          'Sao chép lệnh Git CLI',
          `<textarea id="cli-copy-draft" aria-label="Lệnh Git CLI" rows="5" readonly>${h(CLI_COMMAND_SNIPPET)}</textarea><p>Nhấn Ctrl hoặc Cmd + C để sao chép.</p>`,
          btn('dismiss', 'Đóng', '', 'outline'),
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
      showEvidence(c, i, model, modal, (p) => {
        review.proofs[c.key] = p;
        review.confirm = false;
        const related = recommendation().cases.filter((item) => item.row === c.row);
        if (related.every((v) => v.state === 'pass') && review.results[c.row.key]?.status !== 'fail')
          (review.results[c.row.key] ??= {}).status = 'pass';
        save();
        close();
        refresh();
        message('Đã ghi bằng chứng cho ' + c.row.requirementId + '.');
      });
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
    case 'ai-review':
      configureAI({
        report: model,
        task: review.task,
        existing: review.ai,
        revokedScope: review.revokedScope,
        modal,
        onRevoke: (scope) => {
          mergeRevokedScope(review, scope);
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
          message('Không thể điều hướng: ' + nav.message);
          break;
        }
        const targetCitation = { ...item, side: nav.side, line: nav.line };
        if (nav.targetType === 'node' && nodes.has(nav.nodeId)) {
          close();
          inspect({ node: nav.nodeId, citation: targetCitation, view: 'diff' });
        } else if (nav.fileIndex >= 0) {
          showFile(nav.fileIndex, targetCitation);
        } else {
          message('Không tìm thấy nguồn tệp cho trích dẫn.');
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
        $('#rate-error').textContent = 'Thêm bằng chứng trước khi xác nhận.';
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
      const text = commentFor(activeAdvice[i]);
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = 'Đã sao chép';
      } catch {
        modal(
          'Sao chép nhận xét',
          `<textarea id="draft" aria-label="Bản nháp" rows="7" readonly>${h(text)}</textarea><p>Nhấn Ctrl hoặc Cmd + C để sao chép.</p>`,
          btn('advice', 'Trở lại', '', 'outline'),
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
      terminateWorker();
      startFlow.invalidatePendingLoad();
      if (dialog.open) close();
      load(initial, true);
      break;
    case 'json-out': {
      const renderExportDesc = (withNotes) => {
        const desc = describeExportPayload(model, review, recommendation(), withNotes);
        return `<p><b>Dữ liệu đưa vào tệp:</b></p><ul>${desc.included.map((x) => `<li>${h(x)}</li>`).join('')}</ul>
          <p><b>Dữ liệu bị loại / khử tự động:</b></p><ul>${desc.excluded.map((x) => `<li>${h(x)}</li>`).join('')}</ul>
          <small>${h(desc.redactedSummary)}</small>`;
      };
      modal(
        'Xuất báo cáo JSON',
        `<p>Tệp chứa mã nguồn (trừ vùng đã thu hồi), task, dữ liệu CI, trạng thái gói và vấn đề chưa đóng. Người nhận cần tự xác minh lại; nhập tệp không tự cấp quyền hay gọi mạng.</p>
        <div id="json-export-summary">${renderExportDesc(false)}</div>
        <label class="tick"><input id="share-json" type="checkbox">Kèm ghi chú riêng và các bước tái hiện của reviewer (ngoài vùng đã thu hồi)</label>`,
        btn('dismiss', 'Huỷ', '', 'outline') + btn('download-json', 'Lưu JSON', 'Download', 'primary'),
      );
      if ($('#share-json')) {
        $('#share-json').onchange = (ev) => {
          const box = $('#json-export-summary');
          if (box) box.innerHTML = renderExportDesc(Boolean(ev.target.checked));
        };
      }
      break;
    }
    case 'download-json':
      saveAs(
        JSON.stringify(portable(model, review, recommendation(), $('#share-json').checked)),
        'difffox-report.json',
        'application/json',
      );
      close();
      break;
    case 'help':
      if (!model) showStartHelp();
      else help();
      break;
    case 'reset':
      modal(
        'Xoá tiến độ?',
        '<p>Xoá ghi chú, kết quả kiểm tra và liên kết bạn đã tạo cho báo cáo này.</p>',
        btn('dismiss', 'Huỷ', '', 'outline') + btn('clear', 'Xoá tiến độ', 'Trash2', 'danger'),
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
        message('Đã thay đổi task. Hãy chạy lại AI review. Các lỗi đã xác nhận được giữ lại.');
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
      message(action === 'pass' ? 'Đã xác nhận' : action === 'fail' ? 'Đã ghi nhận vấn đề' : 'Đã bỏ kết quả');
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
      message('Đã lưu ghi chú');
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
    case 'download':
      saveAs($('#preview').textContent, 'difffox-review.md', 'text/markdown');
      break;
    case 'copy':
      try {
        await navigator.clipboard.writeText($('#preview').textContent);
        b.textContent = 'Đã sao chép';
      } catch {
        $('#preview').closest('details').open = true;
        const range = document.createRange();
        range.selectNodeContents($('#preview'));
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        b.textContent = 'Nhấn Ctrl/Cmd + C';
      }
      break;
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
if (startFlow.getState().view === 'start') {
  renderStartScreen();
} else {
  load(initial);
}
