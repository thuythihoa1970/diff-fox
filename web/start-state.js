import { validateEvidence } from '../src/evidence.mjs';
import { importSession } from '../src/session.mjs';

export const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const CLI_COMMAND_SNIPPET = `npm ci
node bin/difffox.mjs --repo ../project \\
  --base main --head HEAD \\
  --task task.md --out review.html`;

export const DATA_GUARANTEES = Object.freeze([
  'Phân tích tĩnh JS/TS cục bộ trên máy; mặc định 0 gọi mạng, 0 token.',
  'Không tự gửi mã nguồn hay gọi AI (chỉ gửi phần reviewer duyệt tường minh khi chủ động mở AI review).',
  'Không tự cấp quyền, không đăng bình luận/approve/merge lên GitHub, không quyết định thay reviewer.',
  'Tiến độ & ghi chú chỉ lưu cục bộ trên localStorage của trình duyệt (chưa có lưu tiến độ đa commit v0.7 hay agent tự động).',
]);

export const START_GUIDE_STEPS = Object.freeze([
  {
    step: '1',
    title: 'Chọn nguồn hoặc mở [MẪU]',
    detail: 'Dùng ngay PR mẫu không cần token, hoặc nạp báo cáo JSON / chạy Git CLI cục bộ.',
  },
  {
    step: '2',
    title: 'Đối chiếu cảnh báo & dòng mã',
    detail: 'Kiểm tra bảng Đối chiếu hành vi, mở đúng dòng mã tô sáng và theo dõi sơ đồ luồng.',
  },
  {
    step: '3',
    title: 'Tự xác minh & xuất tổng kết',
    detail: 'Ghi nhận bằng chứng, quyết định thủ công và tải Markdown cục bộ (không đăng GitHub).',
  },
]);

export const SOURCE_CATALOG = Object.freeze([
  Object.freeze({
    id: 'sample',
    badge: '[MẪU]',
    title: 'PR mẫu có sẵn',
    description: 'northstar/storefront #248 · Lỗi làm tròn 21,59 → 21,5892 tại pricing.ts:6. Không cần token hay tệp.',
    available: true,
    group: 'ready',
  }),
  Object.freeze({
    id: 'json',
    badge: '[DÙNG NGAY]',
    title: 'Báo cáo JSON / kết quả CI (.json)',
    description: 'Mở báo cáo DiffFox (.json) hoặc nhập kết quả CI schema 2 cho đúng báo cáo đang mở.',
    available: true,
    group: 'ready',
  }),
  Object.freeze({
    id: 'cli',
    badge: '[DÙNG NGAY]',
    title: 'Lệnh Git CLI chỉ đọc commit',
    description: 'Chạy cục bộ để xuất review.html hoặc review.json. Chỉ đọc commit, không thực thi mã của PR.',
    available: true,
    group: 'ready',
  }),
  Object.freeze({
    id: 'paste',
    badge: '[NÂNG CAO v0.5]',
    title: 'Dán code trước / sau',
    description: 'So sánh nhanh một cặp tệp JS/TS trực tiếp trong trình duyệt khi môi trường hỗ trợ Worker.',
    available: true,
    group: 'ready',
    requiresWorker: true,
  }),
  Object.freeze({
    id: 'folders',
    badge: '[NÂNG CAO v0.5]',
    title: 'Hai thư mục JS/TS cục bộ',
    description: 'Chọn hai thư mục gốc tương ứng để phân tích tĩnh nhiều tệp khi môi trường hỗ trợ Worker.',
    available: true,
    group: 'ready',
    requiresWorker: true,
  }),
  Object.freeze({
    id: 'github_pr',
    badge: '[CHƯA TÍCH HỢP]',
    title: 'Kết nối GitHub PR trực tiếp',
    description: 'Chưa hỗ trợ đọc PR trực tiếp hoặc xác thực OAuth/token trên trình duyệt.',
    available: false,
    group: 'unavailable',
    reason:
      'Tính năng kết nối GitHub PR live đang ở trạng thái [CHƯA TÍCH HỢP]. DiffFox không thu token và không gọi mạng từ trang bắt đầu. Hãy dùng lệnh Git CLI chỉ đọc commit, mở báo cáo JSON cục bộ hoặc thử PR mẫu [MẪU].',
    fallbackTab: 'cli',
  }),
  Object.freeze({
    id: 'git_local',
    badge: '[CHƯA TÍCH HỢP]',
    title: 'Đọc kho Git local trực tiếp từ trình duyệt',
    description: 'Chưa hỗ trợ mở thư mục .git hoặc liệt kê commit trực tiếp trong trình duyệt.',
    available: false,
    group: 'unavailable',
    reason:
      'Tính năng đọc Git local trực tiếp đang ở trạng thái [CHƯA TÍCH HỢP] vì trình duyệt không cấp quyền đọc .git an toàn. Hãy chạy lệnh Git CLI để xuất review.html/review.json cục bộ hoặc thử PR mẫu [MẪU].',
    fallbackTab: 'cli',
  }),
]);

export function resolveInitialView(initialModel) {
  return initialModel?.metadata?.demo === true ? 'start' : 'review';
}

export function getAvailableSources({ hasSample = false, smallReport = false } = {}) {
  return SOURCE_CATALOG.filter((item) => {
    if (!item.available) return false;
    if (item.id === 'sample' && !hasSample) return false;
    if (item.requiresWorker && smallReport) return false;
    return true;
  });
}

function resolveSourceTag(meta, importMeta) {
  if (meta.demo) return '[MẪU]';
  if (meta.scope === 'paste') return '[DÁN CODE]';
  if (meta.scope === 'folders') return '[HAI THƯ MỤC]';
  if (importMeta?.mode === 'readOnlyHistory') return '[JSON · CHỈ ĐỌC]';
  if (SHA_RE.test(meta.baseSha || '') && SHA_RE.test(meta.headSha || '')) return '[BÁO CÁO GIT]';
  return '[BÁO CÁO CỤC BỘ]';
}

// Build a grayscale-safe 5-field session identity. Short SHAs are display-only.
export function formatSessionIdentity(report, importMeta = null) {
  const meta = report?.metadata || {};
  const sourceTag = resolveSourceTag(meta, importMeta);
  const repo = typeof meta.repo === 'string' && meta.repo.trim() ? meta.repo.trim() : 'Chưa rõ repo';
  const dir = typeof meta.dir === 'string' && meta.dir.trim() ? meta.dir.trim() : '';
  const prRaw = meta.pr != null ? String(meta.pr).trim().replace(/^#/, '') : '';
  const pr = prRaw ? `#${prRaw}` : '';
  const prLabel = pr || 'Không có số PR';
  const head = typeof meta.head === 'string' && meta.head.trim() ? meta.head.trim() : 'head';
  const base = typeof meta.base === 'string' && meta.base.trim() ? meta.base.trim() : 'base';
  const branchPair = `${head} → ${base}`;
  const fullBaseSha = typeof meta.baseSha === 'string' ? meta.baseSha.trim() : '';
  const fullHeadSha = typeof meta.headSha === 'string' ? meta.headSha.trim() : '';
  const hasGitSha = SHA_RE.test(fullBaseSha) && SHA_RE.test(fullHeadSha);
  const baseShort = hasGitSha ? fullBaseSha.slice(0, 8) : '';
  const headShort = hasGitSha ? fullHeadSha.slice(0, 8) : '';
  const shaDisplay = hasGitSha ? `${baseShort}..${headShort}` : 'Chưa có SHA Git';
  const shaTitle = hasGitSha
    ? `base: ${fullBaseSha} / head: ${fullHeadSha}`
    : 'Chưa có cặp SHA Git đầy đủ (40/64 ký tự hex)';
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
    hasGitSha,
    baseSha: fullBaseSha,
    headSha: fullHeadSha,
    baseShort,
    headShort,
    shaDisplay,
    shaTitle,
    fields,
    summaryLine: fields.join(' · '),
  };
}

export function formatDocumentTitle(view, report, importMeta = null) {
  if (!report) return 'Bắt đầu · DiffFox';
  const id = formatSessionIdentity(report, importMeta);
  const isDemo = report.metadata?.demo === true;
  const shortContext = isDemo
    ? `[MẪU] ${id.repo}${id.pr ? ' ' + id.pr : ''}`
    : `${id.repo}${id.pr ? ' ' + id.pr : ''}${id.dir ? ' [' + id.dir + ']' : ''} (${id.hasGitSha ? id.shaDisplay : 'cục bộ'})`;

  if (view === 'start') {
    return `Đổi nguồn · ${shortContext} · DiffFox`;
  }
  const title = typeof report.metadata?.title === 'string' && report.metadata.title.trim()
    ? report.metadata.title.trim()
    : 'DiffFox';
  return `${shortContext} · ${title} · DiffFox`;
}

function buildEvidenceMismatchMessage(data, activeModel) {
  const m = activeModel?.metadata || {};
  const reasons = [];
  if (data.repository !== m.repo) {
    reasons.push(`repo (${data.repository || 'trống'} ≠ ${m.repo || 'trống'})`);
  }
  if ((data.dir || '') !== (m.dir || '')) {
    reasons.push(`thư mục (${data.dir || '.'} ≠ ${m.dir || '.'})`);
  }
  if (data.baseSha !== m.baseSha) {
    reasons.push(`base SHA (${String(data.baseSha || 'trống').slice(0, 8)} ≠ ${String(m.baseSha || 'trống').slice(0, 8)})`);
  }
  if (data.headSha !== m.headSha) {
    reasons.push(`head SHA (${String(data.headSha || 'trống').slice(0, 8)} ≠ ${String(m.headSha || 'trống').slice(0, 8)})`);
  }
  if (reasons.length) {
    return `Từ chối nhập kết quả CI schema 2 do lệch ${reasons.join(', ')}. Hãy mở đúng báo cáo của PR đó trước. Phiên hiện tại được giữ nguyên.`;
  }
  return null;
}

// Validate incoming JSON strictly without mutating the active session state.
export function validateIncomingJsonPayload(
  rawText,
  { activeModel = null, activeReview = null, hasActiveSession = false, hasSample = true } = {},
) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    const recovery = hasSample ? 'mở PR mẫu [MẪU]' : 'dùng lệnh Git CLI cục bộ';
    throw new Error(
      `Tệp JSON trống. Hãy chọn báo cáo DiffFox (.json) hợp lệ hoặc ${recovery}. Phiên hiện tại được giữ nguyên.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(
      'Không đọc được tệp JSON (cú pháp không hợp lệ). Hãy kiểm tra tệp và thử lại. Phiên hiện tại được giữ nguyên.',
    );
  }

  if (parsed?.schema === 2 && parsed.scenarios) {
    if (!hasActiveSession || !activeModel) {
      throw new Error(
        'Đây là tệp kết quả CI (schema 2). Chưa có báo cáo PR đang mở để đối chiếu. Hãy mở đúng báo cáo JSON/HTML của PR trước khi nhập kết quả CI.',
      );
    }
    const m = activeModel.metadata || {};
    if (!SHA_RE.test(m.baseSha || '') || !SHA_RE.test(m.headSha || '')) {
      throw new Error(
        'Phiên đang mở chưa có cặp SHA Git đầy đủ (base/head), không thể nhập kết quả CI schema 2. Hãy mở báo cáo HTML/JSON xuất từ Git CLI trước. Phiên hiện tại được giữ nguyên.',
      );
    }
    const mismatch = buildEvidenceMismatchMessage(parsed, activeModel);
    if (mismatch) {
      throw new Error(mismatch);
    }
    let validated;
    try {
      validated = validateEvidence(parsed, activeModel, activeReview?.task || m.task || '');
    } catch (err) {
      const detail = err?.message || 'Dữ liệu CI không khớp phiên hiện tại.';
      throw new Error(`${detail} Phiên hiện tại được giữ nguyên.`);
    }
    for (const old of activeReview?.evidence?.scenarios || []) {
      if (
        !validated.scenarios.some(
          (s) => s.id === old.id && s.requirementId === old.requirementId && s.testId === old.testId,
        )
      ) {
        throw new Error(
          `Bộ CI mới thiếu kịch bản đang xét · ${old.id}. Nhập bộ đầy đủ hoặc mở báo cáo mới. Phiên hiện tại được giữ nguyên.`,
        );
      }
    }
    return { kind: 'evidence', evidence: validated, raw: parsed };
  }

  let imported;
  try {
    imported = importSession(parsed);
  } catch (err) {
    const detail = err?.message || 'Báo cáo JSON không hợp lệ hoặc chứa trường bị cấm.';
    throw new Error(`${detail} Phiên hiện tại được giữ nguyên.`);
  }
  if (!imported.model.files?.length && !imported.model.metadata?.skipped?.length) {
    const recovery = hasSample ? 'mở PR mẫu [MẪU]' : 'dùng lệnh Git CLI cục bộ';
    throw new Error(
      `Báo cáo trống: không tìm thấy thay đổi trong tệp hỗ trợ (hoặc tệp ngoài phạm vi). Hãy chọn báo cáo khác hoặc ${recovery}. Phiên hiện tại được giữ nguyên.`,
    );
  }
  return { kind: 'report', raw: parsed, imported };
}

function emptyPasteDraft() {
  return { title: '', task: '', before: '', after: '' };
}

function emptyFoldersDraft() {
  return { title: '', task: '' };
}

export function createStartFlowController({ initialModel = null, smallReport = false } = {}) {
  const initialView = resolveInitialView(initialModel);
  const hasSample = initialModel?.metadata?.demo === true;
  const state = {
    view: initialView,
    hasSample,
    hasActiveSession: false,
    activeModel: null,
    activeImportMeta: null,
    sourceTab: 'json',
    drafts: {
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
    SOURCE_CATALOG.find((item) => item.id === id && item.available === false) || null;

  const getWorkerNotice = (tab) => ({
    id: tab,
    badge: '[THIẾU WORKER]',
    title: tab === 'paste' ? 'Dán code cần Web Worker' : 'Hai thư mục cần Web Worker',
    message:
      'Bản báo cáo HTML rút gọn mở qua file:// không nhúng bộ phân tích cục bộ (Worker). Hãy dùng thẻ JSON / kết quả CI, lệnh Git CLI chỉ đọc commit, hoặc mở bản đầy đủ release/DiffFox.html.',
    fallbackTab: 'json',
  });

  function resetDrafts() {
    state.drafts = {
      paste: emptyPasteDraft(),
      folders: emptyFoldersDraft(),
    };
  }

  function snapshot() {
    return {
      ...state,
      drafts: {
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

  function setSourceDraft(kind, draft = {}) {
    if (kind === 'paste') {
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
    if (sourceTab && ['json', 'cli', 'paste', 'folders'].includes(sourceTab)) {
      state.sourceTab = sourceTab;
    }
    return snapshot();
  }

  function selectSourceTab(tab) {
    invalidatePendingLoad();
    state.error = null;
    if (!['json', 'cli', 'paste', 'folders'].includes(tab)) {
      return snapshot();
    }
    if (state.smallReport && (tab === 'paste' || tab === 'folders')) {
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
    const message =
      id === 'github_pr'
        ? state.hasSample
          ? 'Tính năng kết nối GitHub PR live đang ở trạng thái [CHƯA TÍCH HỢP]. DiffFox không thu token và không gọi mạng từ trang bắt đầu. Hãy dùng lệnh Git CLI chỉ đọc commit, mở báo cáo JSON cục bộ hoặc thử PR mẫu [MẪU].'
          : 'Tính năng kết nối GitHub PR live đang ở trạng thái [CHƯA TÍCH HỢP]. DiffFox không thu token và không gọi mạng từ trang đổi nguồn. Hãy dùng lệnh Git CLI chỉ đọc commit hoặc mở báo cáo JSON cục bộ.'
        : id === 'git_local'
          ? state.hasSample
            ? 'Tính năng đọc Git local trực tiếp đang ở trạng thái [CHƯA TÍCH HỢP] vì trình duyệt không cấp quyền đọc .git an toàn. Hãy chạy lệnh Git CLI để xuất review.html/review.json cục bộ hoặc thử PR mẫu [MẪU].'
            : 'Tính năng đọc Git local trực tiếp đang ở trạng thái [CHƯA TÍCH HỢP] vì trình duyệt không cấp quyền đọc .git an toàn. Hãy chạy lệnh Git CLI để xuất review.html/review.json cục bộ hoặc mở báo cáo JSON.'
          : item.reason;
    state.unavailableNotice = {
      id: item.id,
      badge: item.badge,
      title: item.title,
      message,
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

  function failLoad(token, message, code = 'load_error') {
    if (token !== null && !isCurrentLoad(token)) {
      return { applied: false, stale: true, state: snapshot() };
    }
    state.pendingLoad = null;
    state.error = { message: String(message || 'Không thể tải nguồn đã chọn.'), code };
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
      state.error = { message: 'Không có dữ liệu PR mẫu khả dụng.', code: 'missing_sample' };
      return { committed: false, stale: false, state: snapshot() };
    }
    return commitLoadedSession(null, initialModel, null);
  }

  return {
    getState: snapshot,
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
