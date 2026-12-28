(function (root) {
  'use strict';

  function getData() {
    return root.DIFFFOX_V06_DATA;
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getPrById(data, prId) {
    var list = data.prs || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === prId) return list[i];
    }
    return list[0];
  }

  function getActivePr(state, data) {
    return getPrById(data || getData(), state.activePrId);
  }

  function getActiveVersionObj(pr, versionId) {
    if (!pr || !pr.versions) return null;
    return pr.versions[versionId] || pr.versions.v1;
  }

  function buildInitialAlertStates(data) {
    var pr = getPrById(data, 'pr-482');
    var map = {};
    for (var i = 0; i < pr.alerts.length; i++) {
      var a = pr.alerts[i];
      map[a.id] = {
        conclusion: a.defaultConclusionV1,
        conclusionLabel: a.defaultConclusionLabelV1,
        note: a.defaultNoteV1,
        savedAtVersion: 'v1',
        status: 'active',
        invalidReason: null,
      };
    }
    return map;
  }

  function buildInitialViewedFiles(data) {
    var pr = getPrById(data, 'pr-482');
    var viewed = {};
    for (var i = 0; i < pr.files.length; i++) {
      var f = pr.files[i];
      if (f.defaultViewedV1) {
        viewed[f.id] = true;
      }
    }
    return viewed;
  }

  function createInitialState(data) {
    var d = data || getData();
    return {
      screen: 'start',
      connectionId: 'url-pr-482',
      connected: false,
      edgeMode: 'none', // none | missing_permission | load_error
      activePrId: 'pr-482',
      version: 'v1',
      queueFilter: 'all',
      overviewFilter: 'all',
      repExpanded: false,
      repSearch: '',
      simulateMissingIssueCi: false,
      diagramType: 'dataflow', // dataflow | sequence | lifecycle
      diagramView: 'compare', // before | after | compare
      selectedDiagramNodeId: null,
      activeCodeId: 'cmp-adapter-47',
      codeDecisions: {
        'cmp-adapter-47': { choice: 'pending', reason: '' },
        'cmp-reconcile': { choice: 'pending', reason: '' },
        'cmp-flags': { choice: 'pending', reason: '' },
      },
      activeAlertId: 'ALERT-01',
      traceFilter: 'all',
      alertStates: buildInitialAlertStates(d),
      viewedFiles: buildInitialViewedFiles(d),
      summaryDecision: 'request_changes', // request_changes | needs_more_check
      summaryComment: '',
      returnStack: [],
      metrics: {
        connectActions: 0,
        lastConnectToOverviewSteps: null,
        lastAlertToLineSteps: null,
        pendingAlertClickAt: false,
      },
      lastScrollY: 0,
      toast: '',
    };
  }

  function getAlertStatusInVersion(state, alert) {
    if (!alert) return { status: 'missing', label: 'Không tìm thấy' };
    var entry = state.alertStates[alert.id] || {
      conclusion: 'open',
      conclusionLabel: 'Chưa kết luận',
      note: '',
      savedAtVersion: state.version,
      status: 'active',
      invalidReason: null,
    };
    if (state.version === 'v2' && alert.changedInV2 && entry.savedAtVersion === 'v1') {
      return {
        status: 'invalidated',
        label: 'Mất hiệu lực do HEAD đổi (v1 → v2)',
        reason:
          'Tệp ' +
          alert.file +
          ' đã thay đổi ở commit v2 (e7b3f80). Kết luận và ghi chú cũ của v1 không còn hiệu lực tự động.',
        note: entry.note,
        savedAtVersion: entry.savedAtVersion,
        conclusionLabel: entry.conclusionLabel,
      };
    }
    if (state.version === 'v2' && !alert.changedInV2) {
      return {
        status: 'preserved',
        label: 'Còn hiệu lực (tệp không đổi ở v2)',
        reason: 'Mã nguồn của tệp này giống hệt giữa v1 và v2 — tiến độ và ghi chú được giữ nguyên.',
        note: entry.note,
        savedAtVersion: entry.savedAtVersion,
        conclusionLabel: entry.conclusionLabel,
      };
    }
    return {
      status: entry.status || 'active',
      label: entry.conclusionLabel || 'Đang mở',
      reason: entry.invalidReason,
      note: entry.note,
      savedAtVersion: entry.savedAtVersion,
      conclusionLabel: entry.conclusionLabel,
    };
  }

  function computeSummaryGate(state, data) {
    var d = data || getData();
    var pr = getActivePr(state, d);
    var version = getActiveVersionObj(pr, state.version);
    var blockers = [];
    var invalidated = [];
    var preserved = [];
    var missingIssue = pr.missingIssue || state.simulateMissingIssueCi;
    var missingCi = pr.missingCi || state.simulateMissingIssueCi || version.ciStatus === 'pending' || version.ciStatus === 'missing';

    if (missingIssue) {
      blockers.push('Thiếu Issue/nguồn yêu cầu nghiệp vụ.');
    }
    if (missingCi) {
      blockers.push('Thiếu kết quả CI hợp lệ cho phiên bản ' + state.version + ' (' + version.sha + ').');
    }
    if (version.ciStatus === 'failed') {
      blockers.push('CI thất bại ở ' + state.version + ' (' + version.sha + ').');
    }

    for (var i = 0; i < (pr.alerts || []).length; i++) {
      var a = pr.alerts[i];
      var st = getAlertStatusInVersion(state, a);
      if (st.status === 'invalidated') {
        invalidated.push({ alert: a, state: st });
        blockers.push(a.id + ' (' + a.file + '): kết luận cũ mất hiệu lực do HEAD đổi sang v2.');
      } else if (st.status === 'preserved') {
        preserved.push({ alert: a, state: st });
      }
      if (a.severity === 'critical' && st.status !== 'resolved_verified') {
        blockers.push(a.id + ': cảnh báo mức chặn chưa có bằng chứng sửa xong.');
      }
    }

    if ((pr.coverageGaps || []).length > 0) {
      blockers.push('Còn ' + pr.coverageGaps.length + ' mục ngoài phạm vi phân tích tĩnh cần kiểm tra.');
    }

    return {
      canAutoApprove: false,
      canMarkReady: blockers.length === 0,
      recommendedStatus: blockers.length > 0 ? 'request_changes_or_verify' : 'human_review_required',
      blockers: blockers,
      invalidated: invalidated,
      preserved: preserved,
      missingIssue: missingIssue,
      missingCi: missingCi,
      sha: version.sha,
      versionId: state.version,
    };
  }

  function generateSummaryMarkdown(state, data) {
    var d = data || getData();
    var pr = getActivePr(state, d);
    var ver = getActiveVersionObj(pr, state.version);
    var gate = computeSummaryGate(state, d);
    var decisionText =
      state.summaryDecision === 'request_changes'
        ? 'Yêu cầu sửa trước khi merge'
        : 'Cần kiểm chứng thêm (chưa đủ bằng chứng)';

    var lines = [];
    lines.push('## Tổng kết review PR #' + pr.number + ' — ' + pr.title);
    lines.push('');
    lines.push('> **[DỮ LIỆU MÔ PHỎNG — DiffFox v0.6 Prototype]** Không tự approve, không đăng lên GitHub.');
    lines.push('- **Repo:** `' + pr.repo + '` · **Phiên bản:** `' + state.version + '` (`' + ver.sha + '` trên base `' + pr.baseSha + '`)');
    lines.push('- **Quyết định của reviewer:** **' + decisionText + '**');
    lines.push('- **Tự động approve:** Tắt tuyệt đối (con người quyết định cuối cùng)');
    lines.push('');
    lines.push('### Lý do chặn / chưa đủ điều kiện sẵn sàng');
    if (gate.blockers.length) {
      for (var b = 0; b < gate.blockers.length; b++) {
        lines.push('- [ ] ' + gate.blockers[b]);
      }
    } else {
      lines.push('- Không có cảnh báo chặn tự động; vẫn cần người review xác nhận cuối cùng.');
    }

    if (pr.codeComparisons && pr.codeComparisons.length) {
      lines.push('');
      lines.push('### Quyết định so sánh 3 tầng (Gốc / Hiện tại / Đề xuất)');
      for (var c = 0; c < pr.codeComparisons.length; c++) {
        var cmp = pr.codeComparisons[c];
        var dec = state.codeDecisions[cmp.id] || { choice: 'pending', reason: '' };
        var label =
          dec.choice === 'accept_suggestion'
            ? 'Áp dụng đề xuất'
            : dec.choice === 'keep_current'
              ? 'Giữ nguyên hiện tại'
              : dec.choice === 'needs_verification'
                ? 'Cần kiểm chứng thêm'
                : 'Chưa chọn';
        lines.push('- `' + cmp.file + '`: **' + label + '**' + (dec.reason ? ' — Lý do: ' + dec.reason : ''));
      }
    }

    if (pr.alerts && pr.alerts.length) {
      lines.push('');
      lines.push('### Trạng thái cảnh báo theo phiên bản `' + state.version + '`');
      for (var i = 0; i < pr.alerts.length; i++) {
        var a = pr.alerts[i];
        var st = getAlertStatusInVersion(state, a);
        lines.push(
          '- **' +
            a.id +
            '** (`' +
            a.file +
            ':' +
            a.highlightLineNumber +
            '`): ' +
            st.label +
            (st.note ? ' — Ghi chú: ' + st.note : '')
        );
      }
    }

    if (state.summaryComment && state.summaryComment.trim()) {
      lines.push('');
      lines.push('### Nhận xét bổ sung của reviewer');
      lines.push(state.summaryComment.trim());
    }

    lines.push('');
    lines.push('---');
    lines.push('_Phạm vi bỏ sót: ' + (pr.coverageGaps || []).length + ' mục (tệp ngoài JS/TS, gọi động, hoặc thiếu Issue/CI)._');
    return lines.join('\n');
  }

  function getActionMetrics(state) {
    return {
      connectToOverviewSteps: state.metrics.lastConnectToOverviewSteps,
      alertToLineSteps: state.metrics.lastAlertToLineSteps,
      connectToOverviewLimit: 3,
      alertToLineLimit: 2,
      connectToOverviewPass:
        state.metrics.lastConnectToOverviewSteps == null
          ? null
          : state.metrics.lastConnectToOverviewSteps <= 3,
      alertToLinePass:
        state.metrics.lastAlertToLineSteps == null
          ? null
          : state.metrics.lastAlertToLineSteps <= 2,
    };
  }

  function pushReturnPoint(state, scrollY) {
    state.returnStack.push({
      screen: state.screen,
      scrollY: typeof scrollY === 'number' ? scrollY : state.lastScrollY || 0,
      overviewFilter: state.overviewFilter,
      traceFilter: state.traceFilter,
      queueFilter: state.queueFilter,
      repExpanded: state.repExpanded,
      diagramType: state.diagramType,
      diagramView: state.diagramView,
    });
  }

  function reduceState(prevState, action, data) {
    var d = data || getData();
    var state = clone(prevState);
    var type = action && action.type;

    if (type === 'SELECT_CONNECTION') {
      state.connectionId = action.connectionId;
      state.edgeMode = 'none';
      return state;
    }

    if (type === 'CONNECT_SAMPLE') {
      state.connected = true;
      state.edgeMode = 'none';
      state.screen = 'queue';
      state.metrics.connectActions = 1;
      state.toast = 'Đã kết nối dữ liệu giả lập (0 gọi mạng, 0 token).';
      return state;
    }

    if (type === 'TRIGGER_EDGE') {
      state.edgeMode = action.edgeMode;
      state.connected = action.edgeMode === 'none';
      if (action.edgeMode === 'missing_permission') {
        state.screen = 'start';
        state.toast = 'Mô phỏng ca biên: Thiếu quyền truy cập kho mã.';
      } else if (action.edgeMode === 'load_error') {
        state.screen = 'start';
        state.toast = 'Mô phỏng ca biên: Tải dữ liệu PR bị lỗi.';
      }
      return state;
    }

    if (type === 'RETRY_CONNECT') {
      state.edgeMode = 'none';
      state.connected = true;
      state.screen = 'queue';
      state.metrics.connectActions = 1;
      state.toast = 'Thử lại thành công — đã tải lại hàng đợi PR giả lập.';
      return state;
    }

    if (type === 'START_PR_REVIEW') {
      var targetPr = getPrById(d, action.prId || state.activePrId);
      state.activePrId = targetPr.id;
      if (!targetPr.versions[state.version]) {
        state.version = 'v1';
      }
      state.screen = 'overview';
      state.edgeMode = 'none';
      state.connected = true;
      // Count actions after simulated connect (1 click on "Bắt đầu review" from queue).
      state.metrics.lastConnectToOverviewSteps = state.metrics.connectActions ? 1 : 2;
      state.toast = 'Đã mở tổng quan PR #' + targetPr.number + ' (' + targetPr.files.length + ' tệp).';
      return state;
    }

    if (type === 'NAVIGATE') {
      if (action.screen === state.screen) return state;
      if (action.saveReturn) {
        pushReturnPoint(state, action.scrollY);
      }
      state.screen = action.screen;
      return state;
    }

    if (type === 'OPEN_ALERT_TRACE') {
      pushReturnPoint(state, action.scrollY);
      state.activePrId = 'pr-482';
      if (action.alertId) state.activeAlertId = action.alertId;
      state.screen = 'trace';
      state.metrics.lastAlertToLineSteps = action.steps || 1;
      state.toast = 'Đã nhảy thẳng tới dòng code tô sáng & test của ' + state.activeAlertId + '.';
      return state;
    }

    if (type === 'OPEN_CODE_3WAY') {
      pushReturnPoint(state, action.scrollY);
      state.activePrId = 'pr-482';
      if (action.codeId) state.activeCodeId = action.codeId;
      state.screen = 'code3way';
      return state;
    }

    if (type === 'GO_BACK') {
      if (!state.returnStack.length) {
        state.toast = 'Không có vị trí trước đó để quay lại.';
        return state;
      }
      var back = state.returnStack.pop();
      state.screen = back.screen;
      state.lastScrollY = back.scrollY;
      state.overviewFilter = back.overviewFilter;
      state.traceFilter = back.traceFilter;
      state.queueFilter = back.queueFilter;
      state.repExpanded = back.repExpanded;
      state.diagramType = back.diagramType;
      state.diagramView = back.diagramView;
      state.toast =
        'Đã quay lại màn "' +
        back.screen +
        '" · giữ vị trí cuộn (' +
        Math.round(back.scrollY) +
        'px) & bộ lọc.';
      return state;
    }

    if (type === 'SET_QUEUE_FILTER') {
      state.queueFilter = action.value;
      return state;
    }

    if (type === 'SET_OVERVIEW_FILTER') {
      state.overviewFilter = action.value;
      return state;
    }

    if (type === 'TOGGLE_REP_GROUP') {
      state.repExpanded = !state.repExpanded;
      return state;
    }

    if (type === 'SET_REP_SEARCH') {
      state.repSearch = action.value || '';
      return state;
    }

    if (type === 'TOGGLE_MISSING_ISSUE_CI') {
      state.simulateMissingIssueCi = !state.simulateMissingIssueCi;
      state.toast = state.simulateMissingIssueCi
        ? 'Đã bật mô phỏng ca biên: Thiếu Issue & CI.'
        : 'Đã tắt mô phỏng thiếu Issue & CI.';
      return state;
    }

    if (type === 'SET_DIAGRAM_TYPE') {
      state.diagramType = action.value;
      state.selectedDiagramNodeId = null;
      return state;
    }

    if (type === 'SET_DIAGRAM_VIEW') {
      state.diagramView = action.value;
      state.selectedDiagramNodeId = null;
      return state;
    }

    if (type === 'SELECT_DIAGRAM_NODE') {
      state.selectedDiagramNodeId = action.nodeId;
      return state;
    }

    if (type === 'SELECT_CODE_ITEM') {
      state.activeCodeId = action.codeId;
      return state;
    }

    if (type === 'SET_CODE_DECISION') {
      var prevDec = state.codeDecisions[action.codeId] || { choice: 'pending', reason: '' };
      state.codeDecisions[action.codeId] = {
        choice: action.choice != null ? action.choice : prevDec.choice,
        reason: action.reason != null ? action.reason : prevDec.reason,
      };
      if (action.choice === 'keep_current') {
        state.toast = 'Đã lưu lựa chọn "Giữ nguyên hiện tại" kèm lý do vào bản tổng kết.';
      } else if (action.choice === 'accept_suggestion') {
        state.toast = 'Đã lưu lựa chọn "Áp dụng đề xuất" vào bản tổng kết.';
      } else if (action.choice === 'needs_verification') {
        state.toast = 'Đã đánh dấu "Cần kiểm chứng thêm".';
      }
      return state;
    }

    if (type === 'SET_TRACE_FILTER') {
      state.traceFilter = action.value;
      return state;
    }

    if (type === 'SELECT_ALERT') {
      state.activeAlertId = action.alertId;
      return state;
    }

    if (type === 'SAVE_ALERT_NOTE') {
      var entry = state.alertStates[action.alertId] || {
        conclusion: 'open',
        conclusionLabel: 'Đã ghi chú',
        note: '',
        savedAtVersion: state.version,
        status: 'active',
        invalidReason: null,
      };
      entry.note = action.note;
      entry.savedAtVersion = state.version;
      entry.status = 'active';
      entry.invalidReason = null;
      state.alertStates[action.alertId] = entry;
      state.toast = 'Đã lưu ghi chú cho ' + action.alertId + ' tại phiên bản ' + state.version + '.';
      return state;
    }

    if (type === 'RECONFIRM_ALERT') {
      var prevEntry = state.alertStates[action.alertId] || { note: '' };
      state.alertStates[action.alertId] = {
        conclusion: action.conclusion || 'reverified',
        conclusionLabel: action.conclusionLabel || 'Đã xác minh lại trên v2',
        note: prevEntry.note,
        savedAtVersion: state.version,
        status: 'active',
        invalidReason: null,
      };
      state.toast = 'Đã xác nhận lại ' + action.alertId + ' cho HEAD ' + state.version + '.';
      return state;
    }

    if (type === 'SWITCH_VERSION') {
      var nextVer = action.version === 'v2' ? 'v2' : 'v1';
      state.version = nextVer;
      state.activePrId = 'pr-482';
      if (nextVer === 'v2') {
        state.toast =
          'HEAD đổi sang v2 (e7b3f80): mất hiệu lực 2 cảnh báo đã sửa & CI v1; giữ nguyên tiến độ 91 tệp lặp & ghi chú ở tệp không đổi.';
      } else {
        state.toast = 'Đã chuyển về đối chiếu phiên bản v1 (9a4c1d2).';
      }
      return state;
    }

    if (type === 'SET_SUMMARY_DECISION') {
      state.summaryDecision = action.value === 'needs_more_check' ? 'needs_more_check' : 'request_changes';
      return state;
    }

    if (type === 'SET_SUMMARY_COMMENT') {
      state.summaryComment = action.value || '';
      return state;
    }

    if (type === 'CLEAR_TOAST') {
      state.toast = '';
      return state;
    }

    return state;
  }

  function applyQueryParams(state, searchString, data) {
    if (!searchString) return state;
    var q = searchString.charAt(0) === '?' ? searchString.slice(1) : searchString;
    if (!q) return state;
    var params = {};
    var parts = q.split('&');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var kv = parts[i].split('=');
      var k = decodeURIComponent(kv[0] || '');
      var v = decodeURIComponent(kv.slice(1).join('=') || '');
      params[k] = v;
    }
    var next = clone(state);
    var d = data || getData();
    var validScreens = {};
    for (var s = 0; s < d.screens.length; s++) validScreens[d.screens[s].id] = true;

    if (params.pr) {
      next.activePrId = getPrById(d, params.pr).id;
    }
    if (params.ver === 'v1' || params.ver === 'v2') {
      next.version = params.ver;
    }
    if (params.edge === 'missing_permission' || params.edge === 'load_error') {
      next.edgeMode = params.edge;
    }
    if (params.diagram === 'dataflow' || params.diagram === 'sequence' || params.diagram === 'lifecycle') {
      next.diagramType = params.diagram;
    }
    if (params.diagramView === 'before' || params.diagramView === 'after' || params.diagramView === 'compare') {
      next.diagramView = params.diagramView;
    }
    if (params.alert) {
      next.activeAlertId = params.alert;
    }
    if (params.code) {
      next.activeCodeId = params.code;
    }
    if (params.missing === '1') {
      next.simulateMissingIssueCi = true;
    }
    if (params.rep === '1') {
      next.repExpanded = true;
    }
    if (params.screen && validScreens[params.screen]) {
      next.screen = params.screen;
      if (params.screen !== 'start' && next.edgeMode === 'none') {
        next.connected = true;
      }
      if (params.screen === 'overview') {
        next.metrics.lastConnectToOverviewSteps = 1;
      }
      if (params.screen === 'trace') {
        next.metrics.lastAlertToLineSteps = 1;
      }
    }
    return next;
  }

  var API = {
    createInitialState: createInitialState,
    reduceState: reduceState,
    getActivePr: getActivePr,
    getActiveVersionObj: getActiveVersionObj,
    getAlertStatusInVersion: getAlertStatusInVersion,
    computeSummaryGate: computeSummaryGate,
    generateSummaryMarkdown: generateSummaryMarkdown,
    getActionMetrics: getActionMetrics,
    applyQueryParams: applyQueryParams,
  };

  root.DIFFFOX_V06_APP = API;

  if (typeof document === 'undefined' || !document.getElementById) {
    return;
  }

  // ---------- Browser UI Layer ----------
  var DATA = getData();
  var state = applyQueryParams(createInitialState(DATA), window.location ? window.location.search : '', DATA);
  var pendingRestoreScroll = null;

  function brandSvg() {
    return (
      '<svg class="brand-mark" viewBox="0 0 40 40" aria-hidden="true">' +
      '<path fill="#5b45e0" d="M2 2L14 10H26L38 2L35 24L20 38L5 24Z"/></svg>'
    );
  }

  function riskBadge(level, text) {
    var cls =
      level === 'critical'
        ? 'badge-critical'
        : level === 'high'
          ? 'badge-high'
          : level === 'medium'
            ? 'badge-medium'
            : 'badge-low';
    var prefix =
      level === 'critical' ? '■ ' : level === 'high' ? '▲ ' : level === 'medium' ? '◆ ' : '● ';
    return '<span class="badge ' + cls + '">' + prefix + esc(text) + '</span>';
  }

  function renderHeader() {
    var pr = getActivePr(state, DATA);
    var ver = getActiveVersionObj(pr, state.version);
    var metrics = getActionMetrics(state);
    var m1 =
      metrics.connectToOverviewSteps == null
        ? 'chưa đo'
        : metrics.connectToOverviewSteps + ' thao tác (≤3)';
    var m2 =
      metrics.alertToLineSteps == null
        ? 'chưa đo'
        : metrics.alertToLineSteps + ' thao tác (≤2)';

    var navHtml = '';
    for (var i = 0; i < DATA.screens.length; i++) {
      var s = DATA.screens[i];
      var active = state.screen === s.id ? ' active' : '';
      navHtml +=
        '<button type="button" class="step-btn' +
        active +
        '" data-nav="' +
        esc(s.id) +
        '" aria-current="' +
        (state.screen === s.id ? 'page' : 'false') +
        '"><span class="step-num">' +
        s.step +
        '</span><span>' +
        esc(s.label) +
        '</span></button>';
    }

    var backBtn =
      state.returnStack.length > 0
        ? '<button type="button" class="btn btn-sm" data-action="go-back">← Quay lại (Esc)</button>'
        : '';

    return (
      '<div class="sim-banner" role="region" aria-label="Thông báo dữ liệu mô phỏng">' +
      '<div><span class="sim-pill">[' +
      esc(DATA.simulationShort) +
      ']</span> ' +
      esc(DATA.simulationLabel) +
      '</div>' +
      '<div class="metrics-strip">' +
      '<span>Chọn PR → Tổng quan: <strong>' +
      esc(m1) +
      '</strong></span>' +
      '<span>Cảnh báo → Dòng code: <strong>' +
      esc(m2) +
      '</strong></span>' +
      '</div></div>' +
      '<header class="topbar">' +
      '<div class="topbar-inner">' +
      '<div class="brand">' +
      brandSvg() +
      '<span>DiffFox</span><span class="brand-ver">v0.6 Prototype</span></div>' +
      '<div class="context-chip"><strong>' +
      esc(pr.repo) +
      '</strong> · PR #' +
      pr.number +
      ' · <code>' +
      esc(state.version) +
      ' (' +
      esc(ver.sha) +
      ')</code> · ' +
      pr.files.length +
      ' tệp</div>' +
      '<div class="grow"></div>' +
      '<div class="header-actions">' +
      backBtn +
      (pr.id === 'pr-482'
        ? '<button type="button" class="btn btn-sm' +
          (state.version === 'v2' ? ' btn-warn' : '') +
          '" data-action="switch-version" data-ver="' +
          (state.version === 'v1' ? 'v2' : 'v1') +
          '">' +
          (state.version === 'v1' ? 'Mô phỏng push v2 (HEAD đổi)' : 'Quay lại v1 (9a4c1d2)') +
          '</button>'
        : '') +
      '</div></div>' +
      '<nav class="step-nav" aria-label="Kịch bản 9 màn hình">' +
      navHtml +
      '</nav></header>'
    );
  }

  function renderStartScreen() {
    var optionsHtml = '';
    for (var i = 0; i < DATA.sampleConnections.length; i++) {
      var c = DATA.sampleConnections[i];
      var selected = state.connectionId === c.id;
      optionsHtml +=
        '<button type="button" class="pr-option' +
        (selected ? ' selected' : '') +
        '" data-action="select-conn" data-conn="' +
        esc(c.id) +
        '" aria-pressed="' +
        (selected ? 'true' : 'false') +
        '">' +
        '<div class="item-top"><strong>' +
        esc(c.label) +
        '</strong><span class="badge ' +
        (selected ? 'badge-low' : '') +
        '">' +
        (selected ? 'ĐÃ CHỌN' : 'Chọn') +
        '</span></div>' +
        '<p>' +
        esc(c.description) +
        '</p>' +
        '<code>' +
        esc(c.value) +
        '</code></button>';
    }

    var edgeBox = '';
    if (state.edgeMode === 'missing_permission') {
      edgeBox =
        '<div class="callout callout-critical" role="alert">' +
        '<strong>■ Ca biên: Thiếu quyền truy cập kho mã (mô phỏng)</strong>' +
        '<p>Token hoặc tài khoản giả lập chưa có quyền đọc PR #482 và trạng thái CI. Prototype không yêu cầu dán token thật và không gửi mạng.</p>' +
        '<div class="btn-row">' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="retry-connect">Cấp quyền giả lập &amp; thử lại</button>' +
        '<button type="button" class="btn btn-sm" data-action="clear-edge">Về màn kết nối</button>' +
        '</div></div>';
    } else if (state.edgeMode === 'load_error') {
      edgeBox =
        '<div class="callout callout-warn" role="alert">' +
        '<strong>▲ Ca biên: Tải dữ liệu PR bị lỗi (mô phỏng)</strong>' +
        '<p>Giả lập lỗi tạm thời khi đọc git blob / metadata PR. Không làm mất ghi chú đã lưu trong phiên.</p>' +
        '<div class="btn-row">' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="retry-connect">Thử lại</button>' +
        '<button type="button" class="btn btn-sm" data-action="clear-edge">Về màn kết nối</button>' +
        '</div></div>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>1. Bắt đầu review từ URL PR hoặc repo cục bộ</h1>' +
      '<p class="page-sub">Không cần dán code, không chọn hai thư mục thủ công, không tự cấu hình tệp HTML. Mọi dữ liệu bên dưới đều là mô phỏng ngoại tuyến.</p>' +
      '</div></section>' +
      edgeBox +
      '<section class="card">' +
      '<div class="card-header"><h2 class="card-title">Chọn nguồn giả lập</h2><span class="badge badge-low">0 token · 0 mạng</span></div>' +
      '<div class="grid-2">' +
      optionsHtml +
      '</div>' +
      '<div class="btn-row" style="margin-top:16px">' +
      '<button type="button" class="btn btn-primary" data-action="connect-sample">Kết nối giả lập &amp; mở danh sách PR →</button>' +
      '<button type="button" class="btn btn-danger" data-action="edge" data-edge="missing_permission">Thử ca biên: Thiếu quyền</button>' +
      '<button type="button" class="btn btn-warn" data-action="edge" data-edge="load_error">Thử ca biên: Tải lỗi</button>' +
      '</div></section>' +
      '<section class="grid-3">' +
      '<div class="stat-box"><div class="stat-num">108</div><div class="stat-label">Tệp trong PR mẫu #482 (≥100 tệp)</div></div>' +
      '<div class="stat-box"><div class="stat-num">92 (1 ngoại lệ)</div><div class="stat-label">Adapter lặp + adapter-47 rủi ro cao</div></div>' +
      '<div class="stat-box"><div class="stat-num">2 phiên bản</div><div class="stat-label">v1 (9a4c1d2) → v2 (e7b3f80)</div></div>' +
      '</section>'
    );
  }

  function renderQueueScreen() {
    var filters = [
      ['all', 'Tất cả PR'],
      ['critical', 'Nghiêm trọng'],
      ['missing', 'Thiếu Issue/CI'],
    ];
    var fHtml = '';
    for (var fi = 0; fi < filters.length; fi++) {
      var fv = filters[fi];
      fHtml +=
        '<button type="button" class="btn btn-sm' +
        (state.queueFilter === fv[0] ? ' btn-active' : '') +
        '" data-action="queue-filter" data-val="' +
        fv[0] +
        '">' +
        fv[1] +
        '</button>';
    }

    var cards = '';
    for (var i = 0; i < DATA.prs.length; i++) {
      var pr = DATA.prs[i];
      if (state.queueFilter === 'critical' && pr.riskLevel !== 'critical') continue;
      if (state.queueFilter === 'missing' && !(pr.missingIssue || pr.missingCi)) continue;
      var ver = getActiveVersionObj(pr, pr.id === state.activePrId ? state.version : 'v1');
      cards +=
        '<article class="item-card' +
        (pr.id === state.activePrId ? ' outlier-card' : '') +
        '">' +
        '<div class="item-top">' +
        '<div class="btn-row">' +
        '<span class="badge">Ưu tiên #' +
        pr.priorityRank +
        '</span>' +
        riskBadge(pr.riskLevel, pr.riskLabel) +
        (pr.missingIssue ? '<span class="badge badge-invalid">THIẾU ISSUE</span>' : '') +
        (pr.missingCi ? '<span class="badge badge-invalid">THIẾU CI</span>' : '') +
        '</div>' +
        '<code>' +
        pr.files.length +
        ' tệp · ' +
        esc(ver.sha) +
        '</code></div>' +
        '<h3>PR #' +
        pr.number +
        ': ' +
        esc(pr.title) +
        '</h3>' +
        '<p>' +
        esc(pr.priorityReason) +
        '</p>' +
        '<div class="item-top">' +
        '<small>Còn <strong>' +
        pr.remainingCount +
        '</strong> việc · <strong>' +
        pr.blockingCount +
        '</strong> lỗi chặn · ' +
        esc(ver.ciLabel) +
        '</small>' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="start-pr" data-pr="' +
        esc(pr.id) +
        '">Bắt đầu review →</button>' +
        '</div></article>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>2. Danh sách PR ưu tiên theo rủi ro &amp; việc còn lại</h1>' +
      '<p class="page-sub">PR lớn có lỗi chặn và ngoại lệ được xếp lên đầu; bấm <strong>Bắt đầu review</strong> để vào tổng quan chỉ với 1 thao tác sau kết nối (≤3 thao tác).</p>' +
      '</div><div class="btn-row">' +
      fHtml +
      '</div></section>' +
      '<section class="item-list">' +
      (cards || '<div class="empty-state">Không có PR khớp bộ lọc.</div>') +
      '</section>'
    );
  }

  function renderOverviewScreen() {
    var pr = getActivePr(state, DATA);
    var ver = getActiveVersionObj(pr, state.version);
    var rep = pr.repetitiveSummary;
    var viewedCount = 0;
    for (var vi = 0; vi < pr.files.length; vi++) {
      if (state.viewedFiles[pr.files[vi].id]) viewedCount++;
    }

    var filterBtns = [
      ['all', 'Tất cả (' + pr.files.length + ')'],
      ['outlier', 'Ngoại lệ trong nhóm lặp (1)'],
      ['gaps', 'Phạm vi bỏ sót (' + (pr.coverageGaps || []).length + ')'],
    ];
    var fHtml = '';
    for (var fi = 0; fi < filterBtns.length; fi++) {
      var fb = filterBtns[fi];
      fHtml +=
        '<button type="button" class="btn btn-sm' +
        (state.overviewFilter === fb[0] ? ' btn-active' : '') +
        '" data-action="overview-filter" data-val="' +
        fb[0] +
        '">' +
        fb[1] +
        '</button>';
    }

    var outlierCard = '';
    if (rep && state.overviewFilter !== 'gaps') {
      outlierCard =
        '<article class="item-card outlier-card">' +
        '<div class="item-top">' +
        '<div class="btn-row">' +
        riskBadge('critical', 'NGOẠI LỆ TRONG 92 TỆP LẶP') +
        '<code>' +
        esc(rep.outlierPath) +
        '</code></div>' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="open-alert" data-alert="ALERT-01">Xem đúng dòng code (1 chạm) →</button>' +
        '</div>' +
        '<p>AI sửa hàng loạt 92 adapter nhưng riêng tệp #47 đã <strong>bỏ <code>idempotencyKey</code></strong> và <strong>đổi <code>roundMoney</code> sang <code>Math.floor</code></strong>. Vẫn hiện nổi dù nhóm 92 tệp đang thu gọn.</p>' +
        '</article>';
    }

    var repSection = '';
    if (rep && state.overviewFilter === 'all') {
      var listHtml = '';
      if (state.repExpanded) {
        var q = (state.repSearch || '').toLowerCase();
        var repFiles = pr.files.filter(function (f) {
          if (f.group !== 'repetitive-adapters') return false;
          if (!q) return true;
          return f.path.toLowerCase().indexOf(q) >= 0 || (f.isOutlier && 'ngoại lệ'.indexOf(q) >= 0);
        });
        var rows = '';
        for (var r = 0; r < repFiles.length; r++) {
          var rf = repFiles[r];
          rows +=
            '<div class="rep-file-row' +
            (rf.isOutlier ? ' is-outlier' : '') +
            '">' +
            '<span>' +
            (rf.isOutlier ? '■ [NGOẠI LỆ] ' : '✓ [Lặp] ') +
            '<code>' +
            esc(rf.path) +
            '</code></span>' +
            '<span>' +
            (rf.isOutlier
              ? '<button type="button" class="btn btn-danger btn-sm" data-action="open-alert" data-alert="ALERT-01">Mở ALERT-01</button>'
              : '<span>+' + rf.added + '/−' + rf.removed + ' · Đã gom mẫu</span>') +
            '</span></div>';
        }
        listHtml =
          '<div style="margin-top:10px">' +
          '<input id="rep-search" class="text-input" type="search" placeholder="Lọc trong 92 tệp lặp (vd: adapter-47)..." value="' +
          esc(state.repSearch) +
          '" style="margin-bottom:8px" />' +
          '<div class="rep-file-list">' +
          (rows || '<div class="rep-file-row">Không có tệp khớp.</div>') +
          '</div></div>';
      }
      repSection =
        '<section class="card">' +
        '<div class="card-header"><div>' +
        '<h2 class="card-title">' +
        esc(rep.title) +
        '</h2>' +
        '<p>' +
        esc(rep.patternSummary) +
        '</p></div>' +
        '<button type="button" class="btn btn-sm" data-action="toggle-rep">' +
        (state.repExpanded ? 'Thu gọn 92 tệp' : 'Mở rộng 92 tệp') +
        '</button></div>' +
        '<div class="btn-row">' +
        '<span class="badge badge-low">91 tệp đồng nhất (thu gọn mặc định)</span>' +
        '<span class="badge badge-critical">1 ngoại lệ rủi ro cao đã tách nổi</span>' +
        '</div>' +
        listHtml +
        '</section>';
    }

    var alertsHtml = '';
    if (state.overviewFilter !== 'gaps' && pr.alerts && pr.alerts.length) {
      for (var ai = 0; ai < pr.alerts.length; ai++) {
        var a = pr.alerts[ai];
        var st = getAlertStatusInVersion(state, a);
        alertsHtml +=
          '<article class="item-card' +
          (st.status === 'invalidated' ? ' invalid-card' : a.isOutlier ? ' outlier-card' : '') +
          '">' +
          '<div class="item-top">' +
          '<div class="btn-row">' +
          riskBadge(a.severity, a.severityLabel) +
          (st.status === 'invalidated'
            ? '<span class="badge badge-invalid">MẤT HIỆU LỰC Ở v2</span>'
            : st.status === 'preserved'
              ? '<span class="badge badge-ok">CÒN HIỆU LỰC</span>'
              : '') +
          '</div><code>' +
          esc(a.file) +
          ':' +
          a.highlightLineNumber +
          '</code></div>' +
          '<h3>' +
          esc(a.title) +
          '</h3>' +
          '<p>' +
          esc(a.evidence) +
          '</p>' +
          '<div class="btn-row">' +
          '<button type="button" class="btn btn-primary btn-sm" data-action="open-alert" data-alert="' +
          esc(a.id) +
          '">Đi tới dòng code &amp; test (1 chạm)</button>' +
          (a.id === 'ALERT-01' || a.id === 'ALERT-02' || a.id === 'ALERT-03'
            ? '<button type="button" class="btn btn-sm" data-action="open-code" data-code="' +
              (a.id === 'ALERT-01' ? 'cmp-adapter-47' : a.id === 'ALERT-02' ? 'cmp-reconcile' : 'cmp-flags') +
              '">So sánh 3 tầng</button>'
            : '') +
          '</div></article>';
      }
    }

    var gapsHtml = '';
    if (pr.coverageGaps && pr.coverageGaps.length) {
      for (var gi = 0; gi < pr.coverageGaps.length; gi++) {
        var g = pr.coverageGaps[gi];
        gapsHtml +=
          '<div class="item-card">' +
          '<div class="item-top"><strong><code>' +
          esc(g.target) +
          '</code></strong><span class="badge badge-inference">' +
          (g.kind === 'dynamic_call' ? 'GỌI ĐỘNG' : g.kind === 'missing_metadata' ? 'THIẾU DỮ LIỆU' : 'NGOÀI JS/TS') +
          '</span></div>' +
          '<p>' +
          esc(g.reason) +
          ' — ' +
          esc(g.impact) +
          '</p></div>';
      }
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>3. Tổng quan PR #' +
      pr.number +
      ': ' +
      esc(pr.title) +
      '</h1>' +
      '<p class="page-sub">' +
      esc(pr.priorityReason) +
      '</p>' +
      '</div><div class="btn-row">' +
      fHtml +
      '</div></section>' +
      '<section class="stat-grid">' +
      '<div class="stat-box"><div class="stat-num">' +
      pr.files.length +
      '</div><div class="stat-label">Tổng số tệp thay đổi</div></div>' +
      '<div class="stat-box"><div class="stat-num">' +
      viewedCount +
      '/' +
      pr.files.length +
      '</div><div class="stat-label">Tiến độ đã xem (giữ qua v1→v2)</div></div>' +
      '<div class="stat-box"><div class="stat-num">' +
      (pr.alerts ? pr.alerts.length : 0) +
      '</div><div class="stat-label">Cảnh báo trọng yếu cần đọc</div></div>' +
      '<div class="stat-box"><div class="stat-num">' +
      (pr.coverageGaps ? pr.coverageGaps.length : 0) +
      '</div><div class="stat-label">Phạm vi bỏ sót / ngoài AST</div></div>' +
      '</section>' +
      '<div class="callout callout-purple"><strong>Phiên bản hiện tại: ' +
      esc(ver.label) +
      '</strong><span>' +
      esc(ver.ciLabel) +
      '</span></div>' +
      outlierCard +
      repSection +
      (alertsHtml
        ? '<section class="card"><div class="card-header"><h2 class="card-title">Lý do ưu tiên đọc (Cảnh báo dẫn thẳng tới dòng code)</h2></div><div class="item-list">' +
          alertsHtml +
          '</div></section>'
        : '') +
      '<section class="card"><div class="card-header"><h2 class="card-title">Phạm vi bỏ sót (Tệp ngoài JS/TS &amp; gọi động)</h2></div><div class="item-list">' +
      (gapsHtml || '<p>Không có mục bỏ sót trong PR mô phỏng này.</p>') +
      '</div></section>'
    );
  }

  function renderRequirementsScreen() {
    var pr = getActivePr(state, DATA);
    var missingBanner = '';
    if (pr.missingIssue || pr.missingCi || state.simulateMissingIssueCi) {
      missingBanner =
        '<div class="callout callout-critical" role="alert">' +
        '<strong>■ Ca biên: Thiếu Issue hoặc kết quả CI</strong>' +
        '<p>Không đủ nguồn đối chiếu yêu cầu bắt buộc hoặc thiếu biên bản CI cho HEAD hiện tại. Gợi ý chấp thuận tại màn Tổng kết bị khóa tự động.</p>' +
        '</div>';
    }

    var reqs = pr.requirements || [];
    var reqHtml = '';
    for (var i = 0; i < reqs.length; i++) {
      var r = reqs[i];
      var isConflict = r.status === 'conflict';
      var statusLabel = state.version === 'v2' && r.statusLabelV2 ? r.statusLabelV2 : r.statusLabel;
      var badgeCls =
        r.status === 'verified'
          ? 'badge-low'
          : r.status === 'conflict'
            ? 'badge-high'
            : r.status === 'missing'
              ? 'badge-invalid'
              : 'badge-critical';
      reqHtml +=
        '<article class="item-card' +
        (isConflict ? ' conflict-card' : '') +
        '">' +
        '<div class="item-top">' +
        '<div class="btn-row"><strong>' +
        esc(r.id) +
        '</strong><span class="badge ' +
        badgeCls +
        '">' +
        esc(statusLabel) +
        '</span></div>' +
        '<code>' +
        esc(r.source) +
        '</code></div>' +
        '<h3>' +
        esc(r.title) +
        '</h3>' +
        (r.conflictSource
          ? '<p><strong>Nguồn mâu thuẫn:</strong> ' + esc(r.conflictSource) + '</p>'
          : '') +
        '<p>' +
        esc(r.evidence) +
        '</p>' +
        (r.alertId
          ? '<div><button type="button" class="btn btn-primary btn-sm" data-action="open-alert" data-alert="' +
            esc(r.alertId) +
            '">Xem bằng chứng &amp; dòng code →</button></div>'
          : '') +
        '</article>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>4. Yêu cầu từ Issue/PR có nguồn &amp; phát hiện mâu thuẫn</h1>' +
      '<p class="page-sub">Mỗi tiêu chí gắn nguồn gốc rõ ràng; hiển thị nổi bật khi Issue mâu thuẫn mô tả PR hoặc thiếu Issue/CI.</p>' +
      '</div><div class="btn-row">' +
      '<button type="button" class="btn btn-sm' +
      (state.simulateMissingIssueCi ? ' btn-danger' : '') +
      '" data-action="toggle-missing">' +
      (state.simulateMissingIssueCi ? 'Tắt mô phỏng thiếu Issue/CI' : 'Mô phỏng thiếu Issue/CI') +
      '</button>' +
      '<button type="button" class="btn btn-sm" data-action="start-pr" data-pr="pr-489">Mở PR #489 (thiếu Issue/CI)</button>' +
      '</div></section>' +
      missingBanner +
      '<section class="item-list">' +
      reqHtml +
      '</section>'
    );
  }

  function renderDiagramScreen() {
    var pr = getPrById(DATA, 'pr-482');
    var diagGroup = pr.diagrams[state.diagramType];
    var viewObj = diagGroup.views[state.diagramView];
    var nodeMap = {};
    for (var i = 0; i < viewObj.nodes.length; i++) {
      nodeMap[viewObj.nodes[i].id] = viewObj.nodes[i];
    }

    var edgesSvg = '';
    var edgeLabelsSvg = '';
    for (var e = 0; e < viewObj.edges.length; e++) {
      var ed = viewObj.edges[e];
      var from = nodeMap[ed.from];
      var to = nodeMap[ed.to];
      if (!from || !to) continue;
      var x1 = from.x + from.w;
      var y1 = from.y + from.h / 2;
      var x2 = to.x;
      var y2 = to.y + to.h / 2;
      var midX = (x1 + x2) / 2;
      var midY = (y1 + y2) / 2;
      var isInf = ed.evidenceType === 'inference';
      var lblText = isInf ? '[SL] ' + ed.label : ed.label;
      var lblW = Math.max(66, lblText.length * 6.4 + 14);
      edgesSvg +=
        '<line x1="' +
        x1 +
        '" y1="' +
        y1 +
        '" x2="' +
        (x2 - 4) +
        '" y2="' +
        y2 +
        '" stroke="' +
        (isInf ? '#586075' : '#202336') +
        '" stroke-width="' +
        (isInf ? '2' : '2.5') +
        '"' +
        (isInf ? ' stroke-dasharray="6 4"' : '') +
        ' marker-end="url(#arrow-head)" />';
      edgeLabelsSvg +=
        '<g>' +
        '<rect x="' +
        (midX - lblW / 2) +
        '" y="' +
        (midY - 11) +
        '" width="' +
        lblW +
        '" height="20" rx="5" fill="#ffffff" stroke="' +
        (isInf ? '#586075' : '#cbd2e1') +
        '" stroke-width="1"' +
        (isInf ? ' stroke-dasharray="4 2"' : '') +
        ' />' +
        '<text x="' +
        midX +
        '" y="' +
        (midY + 3) +
        '" text-anchor="middle" font-size="10.2" fill="#202336" font-weight="600">' +
        esc(lblText) +
        '</text></g>';
    }

    var nodesSvg = '';
    for (var n = 0; n < viewObj.nodes.length; n++) {
      var nd = viewObj.nodes[n];
      var isInfNode = nd.evidenceType === 'inference';
      var isSel = state.selectedDiagramNodeId === nd.id;
      nodesSvg +=
        '<g class="diagram-node" data-action="diagram-node" data-node="' +
        esc(nd.id) +
        '" role="button" tabindex="0" aria-label="' +
        esc(nd.title + ' - ' + (isInfNode ? 'Suy luận' : 'Bằng chứng')) +
        '">' +
        '<rect x="' +
        nd.x +
        '" y="' +
        nd.y +
        '" width="' +
        nd.w +
        '" height="' +
        nd.h +
        '" rx="9" fill="' +
        (isSel ? '#efecff' : '#ffffff') +
        '" stroke="' +
        (isSel ? '#5b45e0' : '#202336') +
        '" stroke-width="' +
        (isSel ? '3' : '2') +
        '"' +
        (isInfNode ? ' stroke-dasharray="6 4"' : '') +
        ' />' +
        '<text x="' +
        (nd.x + 10) +
        '" y="' +
        (nd.y + 18) +
        '" font-size="10" font-weight="700" fill="' +
        (isInfNode ? '#586075' : '#146c37') +
        '">' +
        (isInfNode ? '[SUY LUẬN]' : '[BẰNG CHỨNG]') +
        '</text>' +
        '<text x="' +
        (nd.x + 10) +
        '" y="' +
        (nd.y + 36) +
        '" font-size="12.5" font-weight="700" fill="#202336">' +
        esc(nd.title) +
        '</text>' +
        '<text x="' +
        (nd.x + 10) +
        '" y="' +
        (nd.y + 52) +
        '" font-size="10.8" fill="#586075">' +
        esc(nd.sub) +
        '</text></g>';
    }

    var selectedNode = state.selectedDiagramNodeId ? nodeMap[state.selectedDiagramNodeId] : null;
    var detailBox = selectedNode
      ? '<div class="callout callout-purple">' +
        '<div class="item-top"><strong>' +
        esc(selectedNode.title) +
        ' — ' +
        esc(selectedNode.sub) +
        '</strong>' +
        '<span class="badge ' +
        (selectedNode.evidenceType === 'inference' ? 'badge-inference' : 'badge-evidence') +
        '">' +
        (selectedNode.evidenceType === 'inference' ? 'SUY LUẬN (Cần kiểm tra tay)' : 'BẰNG CHỨNG (Tĩnh/Diff)') +
        '</span></div>' +
        (selectedNode.alertId
          ? '<div><button type="button" class="btn btn-primary btn-sm" data-action="open-alert" data-alert="' +
            esc(selectedNode.alertId) +
            '">Truy vết cảnh báo ' +
            esc(selectedNode.alertId) +
            ' →</button></div>'
          : '<p>Nút này chưa gắn cảnh báo chặn trực tiếp.</p>') +
        '</div>'
      : '<p>Bấm vào bất kỳ nút nào trên sơ đồ để xem phân loại Bằng chứng/Suy luận và nhảy tới dòng code liên quan.</p>';

    var typeBtns = '';
    var dTypes = [
      ['dataflow', 'Luồng dữ liệu'],
      ['sequence', 'Sequence'],
      ['lifecycle', 'Lifecycle'],
    ];
    for (var ti = 0; ti < dTypes.length; ti++) {
      typeBtns +=
        '<button type="button" class="btn btn-sm' +
        (state.diagramType === dTypes[ti][0] ? ' btn-active' : '') +
        '" data-action="diagram-type" data-val="' +
        dTypes[ti][0] +
        '">' +
        dTypes[ti][1] +
        '</button>';
    }

    var viewBtns = '';
    var dViews = [
      ['before', 'Trước PR'],
      ['after', 'Sau PR'],
      ['compare', 'So sánh'],
    ];
    for (var vi = 0; vi < dViews.length; vi++) {
      viewBtns +=
        '<button type="button" class="btn btn-sm' +
        (state.diagramView === dViews[vi][0] ? ' btn-active' : '') +
        '" data-action="diagram-view" data-val="' +
        dViews[vi][0] +
        '">' +
        dViews[vi][1] +
        '</button>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>5. Sơ đồ Trước / Sau / So sánh (Bằng chứng vs Suy luận)</h1>' +
      '<p class="page-sub">Minh họa PR #482 theo 3 góc nhìn. Nét liền và nhãn [BẰNG CHỨNG] tách bạch với nét đứt và nhãn [SUY LUẬN] (an toàn cả khi bỏ màu).</p>' +
      '</div><div class="btn-row">' +
      typeBtns +
      '</div></section>' +
      '<section class="card">' +
      '<div class="card-header"><div><h2 class="card-title">' +
      esc(diagGroup.label) +
      '</h2><p>' +
      esc(viewObj.caption) +
      '</p></div><div class="btn-row">' +
      viewBtns +
      '</div></div>' +
      '<div class="diagram-wrap">' +
      '<svg class="diagram-svg" viewBox="0 0 900 285" role="img" aria-label="Sơ đồ ' +
      esc(diagGroup.label) +
      '">' +
      '<defs><marker id="arrow-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">' +
      '<path d="M 0 0 L 10 5 L 0 10 z" fill="#202336" /></marker></defs>' +
      edgesSvg +
      nodesSvg +
      edgeLabelsSvg +
      '</svg></div>' +
      '<div class="legend-row">' +
      '<span><span class="legend-line"></span><strong>[BẰNG CHỨNG]</strong> Nét liền: xác nhận từ AST/diff/test</span>' +
      '<span><span class="legend-line dashed"></span><strong>[SUY LUẬN] / [SL]</strong> Nét đứt: gọi động hoặc tệp ngoài JS/TS</span>' +
      '</div>' +
      '<div style="margin-top:12px">' +
      detailBox +
      '</div></section>'
    );
  }

  function renderCode3WayScreen() {
    var pr = getPrById(DATA, 'pr-482');
    var list = pr.codeComparisons || [];
    var active = list[0];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === state.activeCodeId) {
        active = list[i];
        break;
      }
    }
    var dec = state.codeDecisions[active.id] || { choice: 'pending', reason: '' };
    var headCode = state.version === 'v2' && active.headCodeV2 ? active.headCodeV2 : active.headCode;

    var tabs = '';
    for (var t = 0; t < list.length; t++) {
      tabs +=
        '<button type="button" class="btn btn-sm' +
        (list[t].id === active.id ? ' btn-active' : '') +
        '" data-action="select-code" data-code="' +
        esc(list[t].id) +
        '">' +
        esc(list[t].file.split('/').pop()) +
        '</button>';
    }

    var tradeoffs = '';
    for (var j = 0; j < active.tradeoffs.length; j++) {
      var tr = active.tradeoffs[j];
      tradeoffs +=
        '<tr><td><strong>' +
        esc(tr.aspect) +
        '</strong></td><td>' +
        esc(tr.keep) +
        '</td><td>' +
        esc(tr.suggest) +
        '</td></tr>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>6. So sánh khối code 3 tầng: Gốc / Hiện tại / Đề xuất</h1>' +
      '<p class="page-sub">Giải thích rõ đánh đổi kỹ thuật và cho phép người review <strong>giữ nguyên</strong> kèm lý do (tự động đưa vào Tổng kết).</p>' +
      '</div><div class="btn-row">' +
      tabs +
      '</div></section>' +
      '<section class="card">' +
      '<div class="card-header"><div><h2 class="card-title">' +
      esc(active.title) +
      '</h2><p><code>' +
      esc(active.file) +
      '</code> — ' +
      esc(active.summary) +
      '</p></div>' +
      '<button type="button" class="btn btn-sm" data-action="open-alert" data-alert="' +
      esc(active.alertId) +
      '">Xem dòng gốc &amp; test →</button></div>' +
      '<div class="grid-3">' +
      '<div class="code-pane"><div class="code-pane-head"><span>1. Gốc (base 3c8a910)</span><span class="badge">BASE</span></div><pre class="code-pre">' +
      esc(active.baseCode) +
      '</pre></div>' +
      '<div class="code-pane"><div class="code-pane-head"><span>2. Hiện tại (' +
      esc(state.version) +
      ')</span><span class="badge badge-critical">HEAD</span></div><pre class="code-pre">' +
      esc(headCode) +
      '</pre></div>' +
      '<div class="code-pane"><div class="code-pane-head"><span>3. Đề xuất minh họa</span><span class="badge badge-low">GỢI Ý</span></div><pre class="code-pre">' +
      esc(active.suggestedCode) +
      '</pre></div>' +
      '</div>' +
      '<div class="table-scroll" style="margin-top:14px">' +
      '<table class="tradeoff-table"><thead><tr><th>Tiêu chí đánh đổi</th><th>Nếu giữ nguyên hiện tại</th><th>Nếu áp dụng đề xuất</th></tr></thead><tbody>' +
      tradeoffs +
      '</tbody></table></div>' +
      '<div style="margin-top:14px">' +
      '<label class="field-label" for="code-reason">Lý do quyết định của reviewer (lưu trực tiếp vào Màn 9 Tổng kết)</label>' +
      '<textarea id="code-reason" class="text-area" placeholder="Ví dụ: Giữ nguyên hiện tại vì đối tác enterprise đã tắt retry tự động...">' +
      esc(dec.reason) +
      '</textarea>' +
      '<div class="btn-row" style="margin-top:10px">' +
      '<button type="button" class="btn btn-sm' +
      (dec.choice === 'accept_suggestion' ? ' btn-primary' : '') +
      '" data-action="code-decision" data-choice="accept_suggestion">✓ Chấp nhận hướng sửa đề xuất</button>' +
      '<button type="button" class="btn btn-sm' +
      (dec.choice === 'keep_current' ? ' btn-active' : '') +
      '" data-action="code-decision" data-choice="keep_current">Giữ nguyên hiện tại (kèm lý do)</button>' +
      '<button type="button" class="btn btn-sm' +
      (dec.choice === 'needs_verification' ? ' btn-warn' : '') +
      '" data-action="code-decision" data-choice="needs_verification">Cần kiểm chứng thêm</button>' +
      '</div></div></section>'
    );
  }

  function renderTraceScreen() {
    var pr = getPrById(DATA, 'pr-482');
    var alerts = pr.alerts || [];
    var filtered = alerts.filter(function (a) {
      if (state.traceFilter === 'critical') return a.severity === 'critical';
      if (state.traceFilter === 'outlier') return a.isOutlier;
      return true;
    });
    var active = filtered[0] || alerts[0];
    for (var i = 0; i < alerts.length; i++) {
      if (alerts[i].id === state.activeAlertId) {
        active = alerts[i];
        break;
      }
    }
    var statusObj = getAlertStatusInVersion(state, active);
    var lines = state.version === 'v2' && active.codeLinesV2 ? active.codeLinesV2 : active.codeLines;

    var diffHtml = '';
    for (var l = 0; l < lines.length; l++) {
      var ln = lines[l];
      var isHi = ln.cur === active.highlightLineNumber || ln.old === active.highlightLineNumber;
      diffHtml +=
        '<div class="diff-line kind-' +
        ln.kind +
        (isHi ? ' is-highlight' : '') +
        '">' +
        '<span class="diff-ln">' +
        (ln.old == null ? '' : ln.old) +
        '</span>' +
        '<span class="diff-ln">' +
        (ln.cur == null ? '' : ln.cur) +
        '</span>' +
        '<span class="diff-sign">' +
        (ln.kind === 'add' ? '+' : ln.kind === 'del' ? '−' : ' ') +
        '</span>' +
        '<span><code>' +
        esc(ln.text) +
        '</code></span></div>';
    }

    var filterBtns = [
      ['all', 'Tất cả'],
      ['critical', 'Mức chặn'],
      ['outlier', 'Ngoại lệ lặp'],
    ];
    var fHtml = '';
    for (var fi = 0; fi < filterBtns.length; fi++) {
      fHtml +=
        '<button type="button" class="btn btn-sm' +
        (state.traceFilter === filterBtns[fi][0] ? ' btn-active' : '') +
        '" data-action="trace-filter" data-val="' +
        filterBtns[fi][0] +
        '">' +
        filterBtns[fi][1] +
        '</button>';
    }

    var selector = '';
    for (var ai = 0; ai < filtered.length; ai++) {
      var item = filtered[ai];
      var stItem = getAlertStatusInVersion(state, item);
      selector +=
        '<button type="button" class="pr-option' +
        (item.id === active.id ? ' selected' : '') +
        '" data-action="select-alert" data-alert="' +
        esc(item.id) +
        '">' +
        '<div class="item-top"><strong>' +
        esc(item.id) +
        '</strong>' +
        (stItem.status === 'invalidated'
          ? '<span class="badge badge-invalid">MẤT HIỆU LỰC</span>'
          : item.isOutlier
            ? '<span class="badge badge-critical">NGOẠI LỆ</span>'
            : '<span class="badge">' + esc(item.severityLabel) + '</span>') +
        '</div>' +
        '<small>' +
        esc(item.file) +
        ':' +
        item.highlightLineNumber +
        '</small></button>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>7. Truy vết: Cảnh báo → Bằng chứng → Đúng dòng code &amp; Test</h1>' +
      '<p class="page-sub">Bấm <strong>Quay lại</strong> hoặc phím <strong>Esc</strong> để trở về đúng màn hình trước, giữ nguyên vị trí cuộn và bộ lọc.</p>' +
      '</div><div class="btn-row">' +
      fHtml +
      (state.returnStack.length
        ? '<button type="button" class="btn btn-primary btn-sm" data-action="go-back">← Quay lại &amp; giữ bộ lọc</button>'
        : '') +
      '</div></section>' +
      '<section class="grid-2" style="grid-template-columns: minmax(230px, 0.9fr) minmax(0, 2.1fr)">' +
      '<div class="item-list">' +
      selector +
      '</div>' +
      '<div class="card">' +
      '<div class="item-top">' +
      '<div class="btn-row">' +
      riskBadge(active.severity, active.severityLabel) +
      (statusObj.status === 'invalidated'
        ? '<span class="badge badge-invalid">MẤT HIỆU LỰC Ở v2</span>'
        : statusObj.status === 'preserved'
          ? '<span class="badge badge-ok">CÒN HIỆU LỰC Ở v2</span>'
          : '') +
      '</div><code>' +
      esc(active.file) +
      ':' +
      active.highlightLineNumber +
      '</code></div>' +
      '<h2 class="card-title" style="margin-top:8px">' +
      esc(active.title) +
      '</h2>' +
      '<div class="callout" style="margin:10px 0"><strong>Bằng chứng:</strong><span>' +
      esc(active.evidence) +
      '</span><p>' +
      esc(active.explanation) +
      '</p></div>' +
      '<div class="diff-table">' +
      diffHtml +
      '</div>' +
      '<div class="callout callout-warn" style="margin-top:12px">' +
      '<strong>Test liên quan: <code>' +
      esc(active.relatedTest.path) +
      ':' +
      active.relatedTest.line +
      '</code></strong>' +
      '<span class="badge">' +
      esc(active.relatedTest.statusLabel) +
      '</span>' +
      '<code>' +
      esc(active.relatedTest.snippet) +
      '</code></div>' +
      '<div style="margin-top:12px">' +
      '<label class="field-label" for="alert-note">Ghi chú tại dòng code (được giữ nếu tệp không đổi khi push v2)</label>' +
      '<textarea id="alert-note" class="text-area">' +
      esc(statusObj.note || '') +
      '</textarea>' +
      '<div class="btn-row" style="margin-top:8px">' +
      '<button type="button" class="btn btn-primary btn-sm" data-action="save-alert-note" data-alert="' +
      esc(active.id) +
      '">Lưu ghi chú</button>' +
      (statusObj.status === 'invalidated'
        ? '<button type="button" class="btn btn-warn btn-sm" data-action="reconfirm-alert" data-alert="' +
          esc(active.id) +
          '">Xác nhận đã kiểm tra lại trên v2</button>'
        : '') +
      '</div></div></div></section>'
    );
  }

  function renderRereviewScreen() {
    var pr = getPrById(DATA, 'pr-482');
    var isV2 = state.version === 'v2';

    var changesHtml = '';
    for (var i = 0; i < pr.v2Changes.length; i++) {
      var ch = pr.v2Changes[i];
      changesHtml +=
        '<div class="item-card">' +
        '<div class="item-top"><code>' +
        esc(ch.file) +
        '</code><span class="badge badge-medium">MỚI Ở v2 (e7b3f80)</span></div>' +
        '<p><strong>Thay đổi:</strong> ' +
        esc(ch.summary) +
        '</p>' +
        '<p><strong>Tác động:</strong> ' +
        esc(ch.impact) +
        '</p></div>';
    }

    var invalidatedHtml = '';
    var preservedHtml = '';
    for (var a = 0; a < pr.alerts.length; a++) {
      var al = pr.alerts[a];
      var st = getAlertStatusInVersion(state, al);
      if (isV2 && al.changedInV2 && st.status === 'invalidated') {
        invalidatedHtml +=
          '<div class="item-card invalid-card">' +
          '<div class="item-top"><strong>' +
          esc(al.id) +
          ' · <code>' +
          esc(al.file) +
          '</code></strong><span class="badge badge-invalid">MẤT HIỆU LỰC DO HEAD ĐỔI</span></div>' +
          '<p>' +
          esc(st.reason) +
          '</p>' +
          '<p><small>Ghi chú v1 cũ (lưu lịch sử): ' +
          esc(st.note || 'Không có') +
          '</small></p>' +
          '<div class="btn-row">' +
          '<button type="button" class="btn btn-primary btn-sm" data-action="open-alert" data-alert="' +
          esc(al.id) +
          '">Kiểm tra lại code v2</button>' +
          '<button type="button" class="btn btn-sm" data-action="reconfirm-alert" data-alert="' +
          esc(al.id) +
          '">Đánh dấu đã xem lại v2</button>' +
          '</div></div>';
      } else if (isV2 && !al.changedInV2) {
        preservedHtml +=
          '<div class="item-card preserved-card">' +
          '<div class="item-top"><strong>' +
          esc(al.id) +
          ' · <code>' +
          esc(al.file) +
          '</code></strong><span class="badge badge-ok">GIỮ NGUYÊN · CÒN HIỆU LỰC</span></div>' +
          '<p>' +
          esc(st.reason) +
          '</p>' +
          '<p><strong>Ghi chú được giữ:</strong> ' +
          esc(st.note || 'Không có') +
          '</p>' +
          '<button type="button" class="btn btn-sm" data-action="open-alert" data-alert="' +
          esc(al.id) +
          '">Mở lại ghi chú</button></div>';
      }
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>8. Tái review sau khi push (<code>v1: 9a4c1d2</code> → <code>v2: e7b3f80</code>)</h1>' +
      '<p class="page-sub">Chỉ rõ thay đổi mới, vô hiệu hóa kết luận cũ &amp; CI v1 trên tệp đã đổi, nhưng giữ nguyên tiến độ và ghi chú của phần không đổi.</p>' +
      '</div><div class="btn-row">' +
      '<button type="button" class="btn btn-sm' +
      (!isV2 ? ' btn-active' : '') +
      '" data-action="switch-version" data-ver="v1">Xem v1 (9a4c1d2)</button>' +
      '<button type="button" class="btn btn-sm' +
      (isV2 ? ' btn-primary' : '') +
      '" data-action="switch-version" data-ver="v2">Mô phỏng HEAD đổi → v2 (e7b3f80)</button>' +
      '</div></section>' +
      '<section class="callout ' +
      (isV2 ? 'callout-warn' : 'callout-purple') +
      '">' +
      '<strong>' +
      (isV2
        ? '▲ HEAD đã đổi sang v2 (e7b3f80) — Kết quả CI v1 đã bị vô hiệu hóa'
        : 'Đang ở bản v1 (9a4c1d2) — Bấm "Mô phỏng HEAD đổi → v2" để kiểm tra quy tắc vô hiệu hóa và giữ ghi chú') +
      '</strong>' +
      '<span>91/92 tệp lặp không đổi tiếp tục giữ trạng thái đã xem ở cả v1 và v2.</span>' +
      '</section>' +
      (isV2
        ? '<section class="grid-2">' +
          '<div class="card"><h2 class="card-title" style="margin-bottom:10px">Kết luận cũ mất hiệu lực</h2><div class="item-list">' +
          (invalidatedHtml || '<div class="callout callout-ok">Tất cả mục đã thay đổi ở v2 đều đã được kiểm tra lại.</div>') +
          '</div></div>' +
          '<div class="card"><h2 class="card-title" style="margin-bottom:10px">Tiến độ &amp; ghi chú còn hiệu lực</h2><div class="item-list">' +
          preservedHtml +
          '<div class="item-card preserved-card"><div class="item-top"><strong>91 adapter lặp đồng nhất</strong><span class="badge badge-ok">GIỮ ĐÃ XEM</span></div><p>Không thay đổi giữa v1 và v2 — reviewer không cần đọc lại từ đầu.</p></div>' +
          '</div></div></section>'
        : '') +
      '<section class="card"><div class="card-header"><h2 class="card-title">Thay đổi mới trong commit v2 (e7b3f80)</h2></div><div class="item-list">' +
      changesHtml +
      '</div></section>'
    );
  }

  function renderSummaryScreen() {
    var gate = computeSummaryGate(state, DATA);
    var md = generateSummaryMarkdown(state, DATA);

    var blockerHtml = '';
    for (var i = 0; i < gate.blockers.length; i++) {
      blockerHtml += '<li>' + esc(gate.blockers[i]) + '</li>';
    }

    return (
      '<section class="page-head"><div>' +
      '<h1>9. Tổng kết &amp; soạn nhận xét (không tự approve)</h1>' +
      '<p class="page-sub">Bản nháp chỉ nằm trên máy để reviewer kiểm tra và sao chép; prototype không đăng GitHub và không tự approve.</p>' +
      '</div></section>' +
      '<section class="callout ' +
      (gate.blockers.length ? 'callout-critical' : 'callout-ok') +
      '">' +
      '<strong>' +
      (gate.blockers.length
        ? '■ Chặn gợi ý chấp thuận — Còn ' + gate.blockers.length + ' điều kiện chưa đạt'
        : 'Đủ bằng chứng cơ bản — Vẫn cần người review tự quyết định') +
      '</strong>' +
      (blockerHtml ? '<ul style="margin:4px 0 0 18px;padding:0">' + blockerHtml + '</ul>' : '') +
      '</section>' +
      '<section class="grid-2">' +
      '<div class="card">' +
      '<h2 class="card-title" style="margin-bottom:10px">Quyết định của reviewer</h2>' +
      '<div class="btn-row" style="margin-bottom:12px">' +
      '<button type="button" class="btn btn-sm' +
      (state.summaryDecision === 'request_changes' ? ' btn-danger' : '') +
      '" data-action="summary-decision" data-val="request_changes">Yêu cầu sửa</button>' +
      '<button type="button" class="btn btn-sm' +
      (state.summaryDecision === 'needs_more_check' ? ' btn-warn' : '') +
      '" data-action="summary-decision" data-val="needs_more_check">Cần kiểm chứng thêm</button>' +
      '<button type="button" class="btn btn-sm" disabled title="Prototype không tự approve và đang có mục chặn">Approve (bị khóa — không tự approve)</button>' +
      '</div>' +
      '<label class="field-label" for="summary-comment">Nhận xét bổ sung</label>' +
      '<textarea id="summary-comment" class="text-area" placeholder="Ghi yêu cầu kiểm chứng bổ sung hoặc câu hỏi cho tác giả PR...">' +
      esc(state.summaryComment) +
      '</textarea>' +
      '<div class="btn-row" style="margin-top:10px">' +
      '<button type="button" class="btn btn-primary btn-sm" data-action="copy-md">Sao chép Markdown</button>' +
      '<button type="button" class="btn btn-sm" data-action="download-md">Tải tệp .md</button>' +
      '</div></div>' +
      '<div class="card">' +
      '<div class="card-header"><h2 class="card-title">Xem trước Markdown</h2><span class="badge">SHA ' +
      esc(gate.sha) +
      '</span></div>' +
      '<textarea id="summary-md-output" class="summary-md" readonly aria-label="Bản nháp Markdown">' +
      esc(md) +
      '</textarea></div></section>'
    );
  }

  function render() {
    var rootEl = document.getElementById('app');
    if (!rootEl) return;

    var bodyHtml = '';
    if (state.screen === 'start') bodyHtml = renderStartScreen();
    else if (state.screen === 'queue') bodyHtml = renderQueueScreen();
    else if (state.screen === 'overview') bodyHtml = renderOverviewScreen();
    else if (state.screen === 'requirements') bodyHtml = renderRequirementsScreen();
    else if (state.screen === 'diagram') bodyHtml = renderDiagramScreen();
    else if (state.screen === 'code3way') bodyHtml = renderCode3WayScreen();
    else if (state.screen === 'trace') bodyHtml = renderTraceScreen();
    else if (state.screen === 'rereview') bodyHtml = renderRereviewScreen();
    else if (state.screen === 'summary') bodyHtml = renderSummaryScreen();

    var toastHtml = state.toast
      ? '<div class="toast" role="status" aria-live="polite">' + esc(state.toast) + '</div>'
      : '';

    rootEl.innerHTML =
      '<div class="app-shell">' +
      renderHeader() +
      '<main class="main" id="main-content">' +
      bodyHtml +
      '</main></div>' +
      toastHtml;

    if (pendingRestoreScroll != null && window.scrollTo) {
      var targetY = pendingRestoreScroll;
      pendingRestoreScroll = null;
      window.scrollTo(0, targetY);
    }

    bindInputs();
  }

  function syncTextareasIntoState() {
    var reasonEl = document.getElementById('code-reason');
    if (reasonEl && state.screen === 'code3way') {
      state.codeDecisions[state.activeCodeId] = state.codeDecisions[state.activeCodeId] || {
        choice: 'pending',
        reason: '',
      };
      state.codeDecisions[state.activeCodeId].reason = reasonEl.value;
    }
    var alertNoteEl = document.getElementById('alert-note');
    if (alertNoteEl && state.screen === 'trace') {
      if (state.alertStates[state.activeAlertId]) {
        state.alertStates[state.activeAlertId].note = alertNoteEl.value;
      }
    }
    var sumEl = document.getElementById('summary-comment');
    if (sumEl && state.screen === 'summary') {
      state.summaryComment = sumEl.value;
    }
  }

  function bindInputs() {
    var repSearch = document.getElementById('rep-search');
    if (repSearch) {
      repSearch.oninput = function (e) {
        var pos = e.target.selectionStart;
        state = reduceState(state, { type: 'SET_REP_SEARCH', value: e.target.value }, DATA);
        render();
        var nextEl = document.getElementById('rep-search');
        if (nextEl) {
          nextEl.focus();
          try {
            nextEl.setSelectionRange(pos, pos);
          } catch (_err) {
            // ignore
          }
        }
      };
    }

    var sumComment = document.getElementById('summary-comment');
    if (sumComment) {
      sumComment.oninput = function (e) {
        state.summaryComment = e.target.value;
        var out = document.getElementById('summary-md-output');
        if (out) out.value = generateSummaryMarkdown(state, DATA);
      };
    }

    var codeReason = document.getElementById('code-reason');
    if (codeReason) {
      codeReason.oninput = function (e) {
        state.codeDecisions[state.activeCodeId] = state.codeDecisions[state.activeCodeId] || {
          choice: 'pending',
          reason: '',
        };
        state.codeDecisions[state.activeCodeId].reason = e.target.value;
      };
    }
  }

  function copyMarkdownFallback() {
    var md = generateSummaryMarkdown(state, DATA);
    var out = document.getElementById('summary-md-output');
    if (out) {
      out.value = md;
      out.focus();
      out.select();
    }
    var copied = false;
    try {
      if (document.execCommand) {
        copied = document.execCommand('copy');
      }
    } catch (_err) {
      copied = false;
    }
    state.toast = copied
      ? 'Đã sao chép bản nháp Markdown (0 gọi mạng).'
      : 'Đã chọn sẵn nội dung Markdown — nhấn Ctrl/Cmd+C để sao chép.';
    render();
  }

  function downloadMarkdown() {
    var md = generateSummaryMarkdown(state, DATA);
    var blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'difffox-v06-summary-' + state.version + '.md';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 2000);
    state.toast = 'Đã xuất tệp Markdown mô phỏng về máy.';
    render();
  }

  function dispatch(action) {
    syncTextareasIntoState();
    var prevScroll = typeof window.scrollY === 'number' ? window.scrollY : 0;
    if (action.type === 'GO_BACK' && state.returnStack.length) {
      pendingRestoreScroll = state.returnStack[state.returnStack.length - 1].scrollY;
    } else if (
      action.type === 'OPEN_ALERT_TRACE' ||
      action.type === 'OPEN_CODE_3WAY' ||
      action.type === 'NAVIGATE'
    ) {
      action.scrollY = prevScroll;
    }
    state = reduceState(state, action, DATA);
    render();
    if (
      action.type === 'OPEN_ALERT_TRACE' ||
      action.type === 'START_PR_REVIEW' ||
      action.type === 'NAVIGATE'
    ) {
      if (window.scrollTo) window.scrollTo(0, 0);
    }
  }

  document.addEventListener('click', function (e) {
    var navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      dispatch({ type: 'NAVIGATE', screen: navBtn.getAttribute('data-nav'), saveReturn: false });
      return;
    }
    var el = e.target.closest('[data-action]');
    if (!el) return;
    var act = el.getAttribute('data-action');
    if (act === 'select-conn') dispatch({ type: 'SELECT_CONNECTION', connectionId: el.getAttribute('data-conn') });
    else if (act === 'connect-sample') dispatch({ type: 'CONNECT_SAMPLE' });
    else if (act === 'edge') dispatch({ type: 'TRIGGER_EDGE', edgeMode: el.getAttribute('data-edge') });
    else if (act === 'retry-connect') dispatch({ type: 'RETRY_CONNECT' });
    else if (act === 'clear-edge') dispatch({ type: 'TRIGGER_EDGE', edgeMode: 'none' });
    else if (act === 'queue-filter') dispatch({ type: 'SET_QUEUE_FILTER', value: el.getAttribute('data-val') });
    else if (act === 'start-pr') dispatch({ type: 'START_PR_REVIEW', prId: el.getAttribute('data-pr') });
    else if (act === 'overview-filter') dispatch({ type: 'SET_OVERVIEW_FILTER', value: el.getAttribute('data-val') });
    else if (act === 'toggle-rep') dispatch({ type: 'TOGGLE_REP_GROUP' });
    else if (act === 'open-alert') dispatch({ type: 'OPEN_ALERT_TRACE', alertId: el.getAttribute('data-alert'), steps: 1 });
    else if (act === 'open-code') dispatch({ type: 'OPEN_CODE_3WAY', codeId: el.getAttribute('data-code') });
    else if (act === 'go-back') dispatch({ type: 'GO_BACK' });
    else if (act === 'toggle-missing') dispatch({ type: 'TOGGLE_MISSING_ISSUE_CI' });
    else if (act === 'diagram-type') dispatch({ type: 'SET_DIAGRAM_TYPE', value: el.getAttribute('data-val') });
    else if (act === 'diagram-view') dispatch({ type: 'SET_DIAGRAM_VIEW', value: el.getAttribute('data-val') });
    else if (act === 'diagram-node') dispatch({ type: 'SELECT_DIAGRAM_NODE', nodeId: el.getAttribute('data-node') });
    else if (act === 'select-code') dispatch({ type: 'SELECT_CODE_ITEM', codeId: el.getAttribute('data-code') });
    else if (act === 'code-decision') {
      var reasonEl = document.getElementById('code-reason');
      dispatch({
        type: 'SET_CODE_DECISION',
        codeId: state.activeCodeId,
        choice: el.getAttribute('data-choice'),
        reason: reasonEl ? reasonEl.value : '',
      });
    } else if (act === 'trace-filter') dispatch({ type: 'SET_TRACE_FILTER', value: el.getAttribute('data-val') });
    else if (act === 'select-alert') dispatch({ type: 'SELECT_ALERT', alertId: el.getAttribute('data-alert') });
    else if (act === 'save-alert-note') {
      var noteEl = document.getElementById('alert-note');
      dispatch({
        type: 'SAVE_ALERT_NOTE',
        alertId: el.getAttribute('data-alert'),
        note: noteEl ? noteEl.value : '',
      });
    } else if (act === 'reconfirm-alert') {
      dispatch({ type: 'RECONFIRM_ALERT', alertId: el.getAttribute('data-alert') });
    } else if (act === 'switch-version') {
      dispatch({ type: 'SWITCH_VERSION', version: el.getAttribute('data-ver') });
    } else if (act === 'summary-decision') {
      dispatch({ type: 'SET_SUMMARY_DECISION', value: el.getAttribute('data-val') });
    } else if (act === 'copy-md') {
      copyMarkdownFallback();
    } else if (act === 'download-md') {
      downloadMarkdown();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.returnStack.length > 0) {
      e.preventDefault();
      dispatch({ type: 'GO_BACK' });
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.getAttribute('data-action') === 'diagram-node') {
      e.preventDefault();
      dispatch({ type: 'SELECT_DIAGRAM_NODE', nodeId: e.target.getAttribute('data-node') });
    }
  });

  render();
})(typeof globalThis !== 'undefined' ? globalThis : window);
