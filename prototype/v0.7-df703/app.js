(function (root) {
  'use strict';

  var EPISTEMIC_RANK = {
    stated_req: 0,
    evidenced: 1,
    evidence: 1,
    missing_data: 2,
    inference: 3,
    none: 4,
  };

  var VALID_FLOW_TABS = {
    priority: true,
    risk: true,
    shared: true,
    unassigned: true,
  };

  var VALID_SUM_TABS = {
    behavior: true,
    flows: true,
    questions: true,
  };

  var VALID_RISK_TABS = {
    priority: true,
    blockers: true,
    risks: true,
    missing: true,
    remaining: true,
    all: true,
  };

  function getData() {
    return root.DIFFFOX_V07_DF703_DATA;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmt(template, vars) {
    var out = String(template || '');
    var keys = Object.keys(vars || {});
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      out = out.split('{' + k + '}').join(String(vars[k]));
    }
    return out;
  }

  function localeText(val, lang) {
    if (val == null) return '';
    if (typeof val === 'string') return val;
    return val[lang] != null ? val[lang] : val.en || '';
  }

  function compareStr(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  // Deterministic 64-bit FNV-style digest formatted as 16 lowercase hex chars (browser + Node safe).
  function hashHex16(text) {
    var str = String(text || '');
    var h1 = 0x811c9dc5 >>> 0;
    var h2 = 0x9e3779b1 >>> 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= c + i;
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    h2 ^= h1 >>> 13;
    h2 = Math.imul(h2, 0xc2b2ae35) >>> 0;
    h1 ^= h2 >>> 16;
    h1 = Math.imul(h1, 0x27d4eb2d) >>> 0;
    return ('00000000' + (h1 >>> 0).toString(16)).slice(-8) + ('00000000' + (h2 >>> 0).toString(16)).slice(-8);
  }

  // Subtract covered 1-based inclusive spans from a target span.
  // Returns sorted, non-overlapping remaining spans.
  function subtractCoveredSpans(span, coveredSpans) {
    if (!span || span.length < 2) return [];
    var start = span[0];
    var end = span[1];
    if (start > end) return [];
    var cov = [];
    for (var i = 0; i < (coveredSpans || []).length; i++) {
      var s = coveredSpans[i];
      if (!s || s.length < 2) continue;
      if (s[1] < start || s[0] > end) continue;
      cov.push([Math.max(start, s[0]), Math.min(end, s[1])]);
    }
    if (cov.length === 0) return [[start, end]];
    cov.sort(function (a, b) {
      return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
    });
    var merged = [cov[0].slice()];
    for (var j = 1; j < cov.length; j++) {
      var last = merged[merged.length - 1];
      if (cov[j][0] <= last[1] + 1) {
        if (cov[j][1] > last[1]) last[1] = cov[j][1];
      } else {
        merged.push(cov[j].slice());
      }
    }
    var out = [];
    var cursor = start;
    for (var m = 0; m < merged.length; m++) {
      if (cursor < merged[m][0]) out.push([cursor, merged[m][0] - 1]);
      cursor = merged[m][1] + 1;
    }
    if (cursor <= end) out.push([cursor, end]);
    return out;
  }

  function compareFlows(a, b) {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.blockerCount !== b.blockerCount) return b.blockerCount - a.blockerCount;
    if (a.riskCount !== b.riskCount) return b.riskCount - a.riskCount;
    if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
    return compareStr(a.canonicalKey, b.canonicalKey);
  }

  function compareMembers(a, b) {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.hopOrder !== b.hopOrder) return a.hopOrder - b.hopOrder;
    if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
    return compareStr(a.canonicalKey, b.canonicalKey);
  }

  function compareFlatItems(a, b) {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
    if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
    return compareStr(a.canonicalKey, b.canonicalKey);
  }

  function createInitialState() {
    return {
      scenarioId: 'main-large-flows',
      lang: 'en',
      flowTab: 'priority',
      flowExpanded: false,
      flowCollapsed: false,
      sumTab: 'behavior',
      riskTab: 'priority',
      grayscale: false,
      revokeVault: true,
      revokeFlowA: true,
      directEdgeAC: false,
      revokeOldPath: false,
      activeCodeRef: null,
      returnAnchor: null,
      toast: '',
    };
  }

  function parseBool(v, fallback) {
    if (v === '1' || v === 'true') return true;
    if (v === '0' || v === 'false') return false;
    return fallback;
  }

  function applyQueryParams(state, search, data) {
    var d = data || getData();
    var next = Object.assign({}, state);
    if (!search || typeof URLSearchParams === 'undefined') return next;
    var raw = String(search).replace(/^\?/, '');
    if (!raw) return next;
    var q = new URLSearchParams(raw);

    var sc = q.get('scenario');
    if (sc && d.scenarios[sc]) next.scenarioId = sc;
    var lang = q.get('lang');
    if (lang === 'en' || lang === 'vi') next.lang = lang;
    var ft = q.get('flowTab');
    if (ft && VALID_FLOW_TABS[ft]) next.flowTab = ft;
    if (q.has('flowExpanded')) next.flowExpanded = parseBool(q.get('flowExpanded'), next.flowExpanded);
    if (q.has('flowCollapsed')) next.flowCollapsed = parseBool(q.get('flowCollapsed'), next.flowCollapsed);
    var st = q.get('sumTab');
    if (st && VALID_SUM_TABS[st]) next.sumTab = st;
    var rt = q.get('riskTab');
    if (rt && VALID_RISK_TABS[rt]) next.riskTab = rt;
    if (q.has('grayscale')) next.grayscale = parseBool(q.get('grayscale'), next.grayscale);
    if (q.has('revokeVault')) next.revokeVault = parseBool(q.get('revokeVault'), next.revokeVault);
    if (q.has('revokeFlowA')) next.revokeFlowA = parseBool(q.get('revokeFlowA'), next.revokeFlowA);
    if (q.has('directEdgeAC')) next.directEdgeAC = parseBool(q.get('directEdgeAC'), next.directEdgeAC);
    if (q.has('revokeOldPath')) next.revokeOldPath = parseBool(q.get('revokeOldPath'), next.revokeOldPath);
    var code = q.get('code');
    if (code) next.activeCodeRef = { itemId: code, source: 'query' };
    return next;
  }

  function reduce(state, action, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    switch (action.type) {
      case 'SET_SCENARIO': {
        if (!d.scenarios[action.value]) return state;
        return Object.assign({}, state, {
          scenarioId: action.value,
          flowTab: 'priority',
          flowExpanded: false,
          flowCollapsed: false,
          sumTab: 'behavior',
          riskTab: 'priority',
          activeCodeRef: null,
          returnAnchor: null,
          toast: '',
          revokeVault: action.value === 'edge-partial-revoke' ? true : state.revokeVault,
          revokeFlowA: action.value === 'edge-partial-revoke' ? true : state.revokeFlowA,
          directEdgeAC: action.value === 'edge-partial-revoke' ? false : state.directEdgeAC,
        });
      }
      case 'SET_LANG':
        return Object.assign({}, state, { lang: action.value === 'vi' ? 'vi' : 'en' });
      case 'TOGGLE_GRAYSCALE':
        return Object.assign({}, state, { grayscale: !state.grayscale });
      case 'SET_FLOW_TAB':
        if (!VALID_FLOW_TABS[action.value]) return state;
        return Object.assign({}, state, { flowTab: action.value, flowExpanded: false });
      case 'TOGGLE_FLOW_EXPAND':
        return Object.assign({}, state, { flowExpanded: !state.flowExpanded });
      case 'TOGGLE_FLOW_COLLAPSE':
        return Object.assign({}, state, { flowCollapsed: !state.flowCollapsed });
      case 'SET_SUM_TAB':
        if (!VALID_SUM_TABS[action.value]) return state;
        return Object.assign({}, state, { sumTab: action.value });
      case 'SET_RISK_TAB':
        if (!VALID_RISK_TABS[action.value]) return state;
        return Object.assign({}, state, { riskTab: action.value });
      case 'OPEN_CODE':
        return Object.assign({}, state, {
          returnAnchor: {
            flowTab: state.flowTab,
            flowExpanded: state.flowExpanded,
            sumTab: state.sumTab,
            riskTab: state.riskTab,
            scrollY: typeof action.scrollY === 'number' ? action.scrollY : 0,
            triggerKey: {
              itemId: action.itemId,
              source: action.source || 'item',
              side: action.side || '',
            },
          },
          activeCodeRef: {
            itemId: action.itemId,
            source: action.source || 'item',
            side: action.side || '',
          },
        });
      case 'SWITCH_CODE_SIDE':
        if (!state.activeCodeRef) return state;
        return Object.assign({}, state, {
          activeCodeRef: Object.assign({}, state.activeCodeRef, {
            side: action.side === 'old' ? 'old' : 'current',
          }),
        });
      case 'CLOSE_CODE': {
        var anchor = state.returnAnchor;
        return Object.assign({}, state, {
          activeCodeRef: null,
          flowTab: anchor && anchor.flowTab ? anchor.flowTab : state.flowTab,
          flowExpanded: anchor ? Boolean(anchor.flowExpanded) : state.flowExpanded,
          sumTab: anchor && anchor.sumTab ? anchor.sumTab : state.sumTab,
          riskTab: anchor && anchor.riskTab ? anchor.riskTab : state.riskTab,
        });
      }
      case 'TOGGLE_REVOKE_VAULT':
        return Object.assign({}, state, { revokeVault: !state.revokeVault, activeCodeRef: null });
      case 'TOGGLE_REVOKE_FLOW_A':
        return Object.assign({}, state, { revokeFlowA: !state.revokeFlowA, activeCodeRef: null });
      case 'TOGGLE_DIRECT_EDGE_AC':
        return Object.assign({}, state, { directEdgeAC: !state.directEdgeAC, activeCodeRef: null });
      case 'TOGGLE_REVOKE_OLD_PATH':
        return Object.assign({}, state, { revokeOldPath: !state.revokeOldPath, activeCodeRef: null });
      case 'RELOAD_LATEST':
        return Object.assign({}, state, { toast: tr.toastReload });
      case 'OPEN_SCOPE':
        return Object.assign({}, state, { toast: tr.toastScope });
      case 'CLEAR_TOAST':
        return Object.assign({}, state, { toast: '' });
      default:
        return state;
    }
  }

  function buildRevokedSet(state, scenario) {
    var revoked = {};
    if (scenario.id === 'edge-partial-revoke') {
      if (state.revokeVault) {
        revoked['path:src/canary-vault.ts'] = true;
        revoked['span:revoked-hunk'] = true;
        revoked['path:assets/canary-secret.bin'] = true;
      }
      if (state.revokeFlowA) {
        revoked['flow:prv-flow-a'] = true;
      }
    }
    if (scenario.id === 'edge-head-changed' && state.revokeOldPath) {
      revoked['path:src/secret-billing.ts'] = true;
    }
    return revoked;
  }

  function hasAnyRevoke(revokedSet) {
    return Object.keys(revokedSet || {}).length > 0;
  }

  function isPermitted(scopeKey, revokedSet) {
    if (!scopeKey) return true;
    return !revokedSet[scopeKey];
  }

  function computeFileUnits(scenario, revokedSet, lang, tr) {
    var astById = {};
    var astUnits = [];
    var coveredByPathCurrent = {};
    var coveredByPathOld = {};

    var rawAst = scenario.astNodes || [];
    for (var i = 0; i < rawAst.length; i++) {
      var node = rawAst[i];
      if (!node || !isPermitted(node.scopeKey, revokedSet)) continue;
      if (!isPermitted('path:' + node.path, revokedSet)) continue;
      var stale = Boolean(scenario.headChanged && node.fromOldHead);
      var unit = {
        id: node.id,
        kind: 'ast',
        symbol: node.symbol,
        path: node.path,
        line: node.line,
        currentSpan: node.currentSpan || null,
        oldSpan: node.oldSpan || null,
        snippetKey: node.snippetKey || null,
        reason: localeText(node.reason, lang),
        unitSignal: node.unitSignal || null,
        stale: stale,
        canonicalKey: node.path + '\u0000' + String(node.line || 0) + '\u0000' + node.id,
      };
      astById[node.id] = unit;
      astUnits.push(unit);
      if (node.currentSpan) {
        if (!coveredByPathCurrent[node.path]) coveredByPathCurrent[node.path] = [];
        coveredByPathCurrent[node.path].push(node.currentSpan);
      }
      if (node.oldSpan) {
        if (!coveredByPathOld[node.path]) coveredByPathOld[node.path] = [];
        coveredByPathOld[node.path].push(node.oldSpan);
      }
    }

    var uncoveredHunks = [];
    var fileLevelUnits = [];
    var rawFiles = scenario.files || [];

    for (var f = 0; f < rawFiles.length; f++) {
      var file = rawFiles[f];
      if (!file || !isPermitted(file.scopeKey, revokedSet)) continue;
      if (!isPermitted('path:' + file.path, revokedSet)) continue;
      var fileStale = Boolean(scenario.headChanged && file.fromOldHead);

      if (file.isBinaryOrTruncated) {
        var fKind = file.fileKind === 'truncated' ? 'truncated' : 'binary';
        var fId = 'file:' + hashHex16(file.path + ':' + fKind);
        fileLevelUnits.push({
          id: fId,
          kind: 'file',
          isBinaryOrTruncated: true,
          fileKind: fKind,
          path: file.path,
          title: file.path,
          reason: fKind === 'truncated' ? tr.fgUnassignedTruncatedReason : tr.fgUnassignedBinaryReason,
          epistemic: 'missing_data',
          epistemicRank: EPISTEMIC_RANK.missing_data,
          priorityRank: 2,
          kindRank: 2,
          stale: fileStale,
          canonicalKey: file.path + '\u00000\u0000' + fId,
          target: null,
        });
        continue;
      }

      var hunks = file.hunks || [];
      for (var h = 0; h < hunks.length; h++) {
        var hk = hunks[h];
        if (!hk) continue;
        // Fail-closed span permission filter before subtracting AST spans or building IDs/labels.
        if (!isPermitted(hk.scopeKey, revokedSet)) continue;
        var curAllowed = hk.currentSpan && isPermitted(hk.currentScopeKey || hk.scopeKey, revokedSet);
        var oldAllowed = hk.oldSpan && isPermitted(hk.oldScopeKey || hk.scopeKey, revokedSet);
        if (!curAllowed && !oldAllowed) continue;

        var remCur = curAllowed ? subtractCoveredSpans(hk.currentSpan, coveredByPathCurrent[file.path] || []) : [];
        var remOld = oldAllowed ? subtractCoveredSpans(hk.oldSpan, coveredByPathOld[file.path] || []) : [];

        // If every permitted line is covered by changed AST units, skip to avoid double-counting.
        if (remCur.length === 0 && remOld.length === 0) continue;

        var isStaleHunk = Boolean(fileStale || (scenario.headChanged && hk.fromOldHead));
        var pairCount = Math.max(remCur.length, remOld.length);
        for (var s = 0; s < pairCount; s++) {
          var curSp = s < remCur.length ? remCur[s] : null;
          var oldSp = s < remOld.length ? remOld[s] : null;
          var curSpanText = curSp ? (curSp[0] === curSp[1] ? 'L' + curSp[0] : 'L' + curSp[0] + '–L' + curSp[1]) : '';
          var oldSpanText = oldSp ? (oldSp[0] === oldSp[1] ? 'L' + oldSp[0] : 'L' + oldSp[0] + '–L' + oldSp[1]) : '';

          var chosenSide = curSp ? 'current' : 'old';
          var primarySp = curSp || oldSp;
          var spanText = chosenSide === 'current' ? curSpanText : oldSpanText;
          var sideSummary =
            curSp && oldSp
              ? tr.inspector.sideCurrent + ' ' + curSpanText + ' · ' + tr.inspector.sideOld + ' ' + oldSpanText
              : chosenSide === 'old'
                ? tr.inspector.sideOld + ' ' + oldSpanText
                : tr.inspector.sideCurrent + ' ' + curSpanText;

          // Hash strictly from permitted fields only (1 unit even when both sides remain).
          var hId =
            'hunk:' +
            hashHex16(
              file.path +
                '|' +
                (curSp ? curSp[0] + '-' + curSp[1] : 'none') +
                '|' +
                (oldSp ? oldSp[0] + '-' + oldSp[1] : 'none'),
            );
          var reasonTpl =
            hk.reasonKind === 'config'
              ? tr.fgUnassignedConfigReason
              : hk.reasonKind === 'deleted_outside_ast' || (oldSp && !curSp)
                ? tr.fgUnassignedDeletedReason
                : tr.fgUnassignedHunkReason;

          var curTarget =
            curSp && hk.snippetKey
              ? {
                  kind: 'code',
                  path: file.path,
                  line: curSp[0],
                  endLine: curSp[1],
                  side: 'current',
                  snippetKey: hk.snippetKey,
                  isOldSnapshot: isStaleHunk,
                  oldHeadSha: scenario.oldHeadSha || null,
                  newHeadSha: scenario.headSha || null,
                }
              : null;
          var oldTarget =
            oldSp && hk.oldSnippetKey
              ? {
                  kind: 'code',
                  path: file.path,
                  line: oldSp[0],
                  endLine: oldSp[1],
                  side: 'old',
                  snippetKey: hk.oldSnippetKey,
                  isOldSnapshot: isStaleHunk,
                  oldHeadSha: scenario.oldHeadSha || null,
                  newHeadSha: scenario.headSha || null,
                }
              : null;

          var missingSides = [];
          if (curSp && !curTarget) {
            missingSides.push({
              side: 'current',
              span: curSpanText,
              reason: localeText(hk.missingCurrentReason, lang) || tr.fgMissingSideDefault,
            });
          }
          if (oldSp && !oldTarget) {
            missingSides.push({
              side: 'old',
              span: oldSpanText,
              reason: localeText(hk.missingOldReason, lang) || tr.fgMissingSideDefault,
            });
          }

          var primaryTarget = curTarget || oldTarget || null;
          var altTarget = curTarget && oldTarget ? oldTarget : null;
          var titleRange = curSp && oldSp ? curSpanText + ' / ' + tr.inspector.sideOld + ' ' + oldSpanText : chosenSide === 'old' ? tr.inspector.sideOld + ' ' + oldSpanText : curSpanText;

          uncoveredHunks.push({
            id: hId,
            kind: 'hunk',
            isBinaryOrTruncated: false,
            path: file.path,
            side: chosenSide,
            line: primarySp[0],
            endLine: primarySp[1],
            oldLine: oldSp ? oldSp[0] : null,
            oldEndLine: oldSp ? oldSp[1] : null,
            spanText: spanText,
            curSpanText: curSpanText,
            oldSpanText: oldSpanText,
            sideSummary: sideSummary,
            title: file.path + ' (' + titleRange + ')',
            reason: fmt(reasonTpl, { span: sideSummary }),
            epistemic: 'missing_data',
            epistemicRank: EPISTEMIC_RANK.missing_data,
            priorityRank: 2,
            kindRank: 1,
            stale: isStaleHunk,
            canonicalKey: file.path + '\u0000' + String(primarySp[0]) + '\u0000' + hId,
            target: primaryTarget,
            altTarget: altTarget,
            curTarget: curTarget,
            oldTarget: oldTarget,
            missingSides: missingSides,
          });
        }
      }
    }

    return {
      astById: astById,
      astUnits: astUnits,
      uncoveredHunks: uncoveredHunks,
      fileLevelUnits: fileLevelUnits,
    };
  }

  function computeFlowGroups(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-flows'];

    if (scenario.fullRevoke) {
      var neutral = {
        id: 'fg-neutral-revoked',
        canonicalKey: '\u00000\u0000fg-neutral',
        name: tr.neutralRevokedTitle,
        reason: tr.neutralRevokedSub,
        epistemic: 'missing_data',
        priorityRank: 0,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        blockerCount: 0,
        riskCount: 0,
        stale: false,
        target: null,
        members: [],
        chain: [],
      };
      return {
        scenarioId: scenario.id,
        fullRevoked: true,
        neutralCard: neutral,
        flows: [],
        riskFlows: [],
        sharedChanges: [],
        unassigned: [],
        prLevelSignals: [],
        zeroFlowsIncomplete: false,
        counts: {
          astUnits: 0,
          uncoveredHunks: 0,
          fileLevelUnits: 0,
          unique: 0,
          assignedUnique: 0,
          shared: 0,
          unassigned: 0,
          flows: 0,
          stale: 0,
        },
      };
    }

    var revokedSet = buildRevokedSet(state, scenario);
    var fileUnits = computeFileUnits(scenario, revokedSet, lang, tr);

    // Filter PR-level CI/test signals strictly before rendering; never add to any flow's blockerCount.
    var prLevelSignals = [];
    var rawPrSigs = scenario.prLevelSignals || [];
    for (var p = 0; p < rawPrSigs.length; p++) {
      var sig = rawPrSigs[p];
      if (!sig || !isPermitted(sig.scopeKey, revokedSet)) continue;
      prLevelSignals.push({
        id: sig.id,
        label: localeText(sig.label, lang),
        epistemic: sig.epistemic || 'missing_data',
        signalScope: 'pr_level',
        stale: Boolean(scenario.headChanged && sig.fromOldHead),
      });
    }

    // Build permitted flows first (filtering nodes, edges, and flow-level scope BEFORE labels/shared counts).
    var permittedFlows = [];
    var nodeToFlows = {};
    var nodeHasFlowBlocker = {};
    var rawFlows = scenario.flows || [];

    for (var f = 0; f < rawFlows.length; f++) {
      var rf = rawFlows[f];
      if (!rf || !isPermitted(rf.scopeKey, revokedSet)) continue;

      var rawChain = rf.chain || [];
      var keptChain = [];
      var removedNodeInChain = false;
      for (var c = 0; c < rawChain.length; c++) {
        var cn = rawChain[c];
        if (!cn || !isPermitted(cn.scopeKey, revokedSet)) {
          removedNodeInChain = true;
          continue;
        }
        keptChain.push({ id: cn.id, label: cn.label });
      }

      var hasDirectEdgeAC = Boolean(rf.hasIntermediateRevokePossible && state.directEdgeAC);
      var chainInterrupted = Boolean(rf.hasIntermediateRevokePossible && removedNodeInChain && !hasDirectEdgeAC);

      var keptMembers = [];
      var unitRiskCount = 0;
      var rawMembers = rf.members || [];
      for (var m = 0; m < rawMembers.length; m++) {
        var rm = rawMembers[m];
        var unit = rm ? fileUnits.astById[rm.nodeId] : null;
        if (!unit) continue;
        var memberEp = chainInterrupted ? 'missing_data' : rm.membershipEpistemic || 'inference';
        var memberSig = unit.unitSignal && isPermitted(unit.scopeKey, revokedSet) ? unit.unitSignal : null;
        if (memberSig) unitRiskCount += memberSig.riskCount || 0;
        keptMembers.push({
          unitId: unit.id,
          id: rf.id + '::' + unit.id,
          symbol: unit.symbol,
          path: unit.path,
          line: unit.line,
          hopOrder: rm.hopOrder || 0,
          priorityRank: memberSig && memberSig.riskCount > 0 ? 1 : rf.priorityRank,
          membershipEpistemic: memberEp,
          epistemicRank: EPISTEMIC_RANK[memberEp] != null ? EPISTEMIC_RANK[memberEp] : 3,
          membershipNote: localeText(rm.membershipNote, lang),
          reason: unit.reason,
          unitSignal: memberSig
            ? {
                epistemic: memberSig.epistemic,
                label: localeText(memberSig.label, lang),
                riskCount: memberSig.riskCount || 0,
                blockerCount: memberSig.blockerCount || 0,
              }
            : null,
          stale: unit.stale,
          canonicalKey: unit.canonicalKey,
          target: unit.snippetKey
            ? {
                kind: 'code',
                path: unit.path,
                line: unit.line,
                endLine: unit.line,
                side: 'current',
                snippetKey: unit.snippetKey,
                isOldSnapshot: unit.stale,
                oldHeadSha: scenario.oldHeadSha || null,
                newHeadSha: scenario.headSha || null,
              }
            : null,
        });
      }

      if (keptMembers.length === 0) continue;
      keptMembers.sort(compareMembers);

      var flowStale = Boolean(scenario.headChanged && rf.fromOldHead);
      var flowBlockerCount = !flowStale && rf.flowSignal ? rf.flowSignal.blockerCount || 0 : 0;
      var flowSignalRisk = !flowStale && rf.flowSignal ? rf.flowSignal.riskCount || 0 : 0;
      var totalRiskCount = flowStale ? 0 : flowSignalRisk + unitRiskCount;

      var signalEp = 'none';
      var signalLabel = tr.fgNoFlowSignal;
      if (flowStale) {
        signalEp = 'missing_data';
        signalLabel = tr.badges.stale;
      } else if (rf.flowSignal) {
        signalEp = rf.flowSignal.epistemic || 'evidenced';
        signalLabel = localeText(rf.flowSignal.label, lang);
      } else if (unitRiskCount > 0) {
        signalEp = 'evidenced';
        signalLabel = lang === 'vi' ? 'Có tín hiệu rủi ro cấp đơn vị' : 'Contains unit-scoped risk signal';
      }

      var allDirectMembership =
        keptMembers.length > 0 &&
        keptMembers.every(function (x) {
          return x.membershipEpistemic === 'evidenced';
        });
      var hasDirectMembership = keptMembers.some(function (x) {
        return x.membershipEpistemic === 'evidenced';
      });
      var hasInferredMembership = keptMembers.some(function (x) {
        return x.membershipEpistemic === 'inference';
      });
      var membershipMixed = !chainInterrupted && hasDirectMembership && hasInferredMembership;
      var flowMembershipEp = chainInterrupted
        ? 'missing_data'
        : allDirectMembership
          ? 'evidenced'
          : 'inference';

      var overallPriority = flowStale ? 2 : flowBlockerCount > 0 ? 0 : totalRiskCount > 0 ? 1 : rf.priorityRank;

      var flowObj = {
        id: rf.id,
        canonicalKey: rf.canonicalKey || rf.id,
        name: localeText(rf.name, lang),
        priorityRank: overallPriority,
        blockerCount: flowBlockerCount,
        riskCount: totalRiskCount,
        membershipEpistemic: flowMembershipEp,
        membershipMixed: membershipMixed,
        signalEpistemic: signalEp,
        signalLabel: signalLabel,
        epistemicRank: EPISTEMIC_RANK[chainInterrupted ? 'missing_data' : flowMembershipEp] || 3,
        stale: flowStale,
        chain: keptChain,
        chainInterrupted: chainInterrupted,
        directEdgeControl: hasDirectEdgeAC && removedNodeInChain,
        members: keptMembers,
      };
      permittedFlows.push(flowObj);

      for (var km = 0; km < keptMembers.length; km++) {
        var uid = keptMembers[km].unitId;
        if (!nodeToFlows[uid]) nodeToFlows[uid] = [];
        nodeToFlows[uid].push({ id: flowObj.id, name: flowObj.name, hasBlocker: flowBlockerCount > 0 });
        if (flowBlockerCount > 0) {
          if (!nodeHasFlowBlocker[uid]) nodeHasFlowBlocker[uid] = [];
          nodeHasFlowBlocker[uid].push(flowObj.name);
        }
      }
    }

    // Annotate shared membership strictly from permitted flows only (zero leak of revoked flows).
    var assignedIds = {};
    var sharedChangesMap = {};
    for (var pf = 0; pf < permittedFlows.length; pf++) {
      var fl = permittedFlows[pf];
      for (var mi = 0; mi < fl.members.length; mi++) {
        var mem = fl.members[mi];
        assignedIds[mem.unitId] = true;
        var peers = nodeToFlows[mem.unitId] || [];
        mem.sharedCount = peers.length;
        if (peers.length > 1) {
          var otherFlows = peers
            .filter(function (x) {
              return x.id !== fl.id;
            })
            .map(function (x) {
              return x.name;
            });
          var otherFailed = peers
            .filter(function (x) {
              return x.id !== fl.id && x.hasBlocker;
            })
            .map(function (x) {
              return x.name;
            });
          mem.sharedTag = fmt(tr.fgSharedTag, { n: peers.length });
          mem.sharedNote =
            otherFailed.length > 0
              ? fmt(tr.fgSharedNote, { flows: otherFlows.join(', '), failedFlows: otherFailed.join(', ') })
              : fmt(tr.fgSharedListOnly, { n: peers.length, flows: peers.map(function (x) { return x.name; }).join(', ') });

          if (!sharedChangesMap[mem.unitId]) {
            sharedChangesMap[mem.unitId] = {
              id: 'shared::' + mem.unitId,
              unitId: mem.unitId,
              symbol: mem.symbol,
              path: mem.path,
              line: mem.line,
              title: mem.symbol + ' · ' + mem.path + ':' + mem.line,
              reason: fmt(tr.fgSharedListOnly, { n: peers.length, flows: peers.map(function (x) { return x.name; }).join(', ') }),
              membershipEpistemic: 'inference',
              epistemicRank: EPISTEMIC_RANK.inference,
              priorityRank: otherFailed.length > 0 ? 0 : 1,
              kindRank: 0,
              sharedCount: peers.length,
              stale: mem.stale,
              canonicalKey: mem.canonicalKey,
              target: mem.target,
            };
          }
        } else {
          mem.sharedTag = '';
          mem.sharedNote = '';
        }
      }
    }

    // Any permitted AST node not assigned to a flow joins Unassigned so no change is ever dropped.
    var unassigned = [];
    for (var au = 0; au < fileUnits.astUnits.length; au++) {
      var uNode = fileUnits.astUnits[au];
      if (!assignedIds[uNode.id]) {
        unassigned.push({
          id: 'unassigned::' + uNode.id,
          kind: 'ast',
          isBinaryOrTruncated: false,
          path: uNode.path,
          line: uNode.line,
          title: uNode.symbol + ' · ' + uNode.path + ':' + uNode.line,
          reason: uNode.reason,
          epistemic: 'missing_data',
          epistemicRank: EPISTEMIC_RANK.missing_data,
          priorityRank: 2,
          kindRank: 0,
          stale: uNode.stale,
          canonicalKey: uNode.canonicalKey,
          target: uNode.snippetKey
            ? {
                kind: 'code',
                path: uNode.path,
                line: uNode.line,
                endLine: uNode.line,
                side: 'current',
                snippetKey: uNode.snippetKey,
                isOldSnapshot: uNode.stale,
                oldHeadSha: scenario.oldHeadSha || null,
                newHeadSha: scenario.headSha || null,
              }
            : null,
        });
      }
    }
    for (var uh = 0; uh < fileUnits.uncoveredHunks.length; uh++) unassigned.push(fileUnits.uncoveredHunks[uh]);
    for (var uf = 0; uf < fileUnits.fileLevelUnits.length; uf++) unassigned.push(fileUnits.fileLevelUnits[uf]);

    permittedFlows.sort(compareFlows);
    var sharedChanges = Object.keys(sharedChangesMap).map(function (k) {
      return sharedChangesMap[k];
    });
    sharedChanges.sort(compareFlatItems);
    unassigned.sort(compareFlatItems);

    var validFlows = permittedFlows.filter(function (x) {
      return !x.stale;
    });
    var staleFlows = permittedFlows.filter(function (x) {
      return x.stale;
    });
    var riskFlows = validFlows.filter(function (x) {
      return x.blockerCount > 0 || x.riskCount > 0 || x.chainInterrupted;
    });

    var astCount = fileUnits.astUnits.length;
    var hunkCount = fileUnits.uncoveredHunks.length;
    var fileCount = fileUnits.fileLevelUnits.length;
    var assignedUniqueCount = Object.keys(assignedIds).length;
    var uniqueCount = astCount + hunkCount + fileCount;
    var staleCount = staleFlows.length;

    var zeroFlowsIncomplete = !scenario.headChanged && permittedFlows.length === 0 && scenario.adviceStatus !== 'ready';

    return {
      scenarioId: scenario.id,
      fullRevoked: false,
      neutralCard: null,
      flows: permittedFlows,
      validFlows: validFlows,
      riskFlows: riskFlows,
      sharedChanges: sharedChanges,
      unassigned: unassigned,
      prLevelSignals: prLevelSignals,
      zeroFlowsIncomplete: zeroFlowsIncomplete,
      counts: {
        astUnits: astCount,
        uncoveredHunks: hunkCount,
        fileLevelUnits: fileCount,
        unique: uniqueCount,
        assignedUnique: assignedUniqueCount,
        shared: sharedChanges.length,
        unassigned: unassigned.length,
        flows: validFlows.length,
        stale: staleCount,
      },
    };
  }

  function computeSummary(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-flows'];
    if (scenario.fullRevoke) {
      return {
        fullRevoked: true,
        neutralTitle: tr.neutralRevokedTitle,
        neutralSub: tr.neutralRevokedSub,
        behaviors: 0,
        flows: 0,
        questions: 0,
        conflicts: 0,
      };
    }
    return Object.assign({ fullRevoked: false }, scenario.summaryCounts || { behaviors: 0, flows: 0, questions: 0, conflicts: 0 });
  }

  function computeOverview(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-flows'];
    if (scenario.fullRevoke) {
      return {
        scenarioId: scenario.id,
        prLabel: scenario.prLabel,
        headSha: scenario.headSha,
        filesChanged: scenario.filesChanged,
        headChanged: false,
        fullRevoked: true,
        items: [],
        top5: [],
        blockers: [],
        risks: [],
        missingItems: [],
        remainingItems: [],
        totalBlockers: 0,
        shownBlockersInTop5: 0,
        overflowBlockersCount: 0,
        approveLocked: true,
        approveLockReason: tr.approveLockReasons.revoked,
      };
    }

    var revokedSet = buildRevokedSet(state, scenario);
    var built = [];
    var rawItems = scenario.riskItems || [];
    for (var i = 0; i < rawItems.length; i++) {
      var raw = rawItems[i];
      if (!isPermitted(raw.scopeKey, revokedSet)) continue;
      var stale = Boolean(scenario.headChanged && raw.fromOldHead);
      built.push({
        id: raw.id,
        title: localeText(raw.title, lang),
        reason: localeText(raw.reason, lang),
        epistemic: raw.epistemic,
        priorityRank: raw.priorityRank,
        epistemicRank: EPISTEMIC_RANK[raw.epistemic] != null ? EPISTEMIC_RANK[raw.epistemic] : 3,
        kindRank: raw.categoryRank || 0,
        canonicalKey: (raw.path || '') + '\u0000' + String(raw.line || 0) + '\u0000' + raw.id,
        stale: stale,
        signalScope: raw.signalScope || 'unit',
        target:
          raw.signalScope === 'pr_level' || !raw.snippetKey
            ? raw.actionKind === 'scope' || raw.signalScope === 'pr_level'
              ? { kind: 'scope', signalScope: raw.signalScope || 'pr_level' }
              : null
            : {
                kind: 'code',
                path: raw.path,
                line: raw.line || 1,
                endLine: raw.line || 1,
                side: 'current',
                snippetKey: raw.snippetKey,
                isOldSnapshot: stale,
                oldHeadSha: scenario.oldHeadSha || null,
                newHeadSha: scenario.headSha || null,
              },
      });
    }
    built.sort(compareFlatItems);

    var blockers = built.filter(function (x) {
      return !x.stale && x.priorityRank === 0 && x.epistemic !== 'missing_data';
    });
    var risks = built.filter(function (x) {
      return !x.stale && x.priorityRank <= 1 && x.epistemic !== 'missing_data';
    });
    var missingItems = built.filter(function (x) {
      return x.epistemic === 'missing_data';
    });
    var remainingItems = built.filter(function (x) {
      return x.priorityRank === 3;
    });

    var top5 = built.slice(0, 5);
    var shownBlockersInTop5 = top5.filter(function (x) {
      return !x.stale && x.priorityRank === 0 && x.epistemic !== 'missing_data';
    }).length;
    var overflowBlockersCount = Math.max(0, blockers.length - shownBlockersInTop5);

    var approveLocked =
      blockers.length > 0 || missingItems.length > 0 || scenario.headChanged || hasAnyRevoke(revokedSet) || scenario.adviceStatus !== 'ready';
    var approveLockReason = '';
    if (scenario.headChanged) approveLockReason = tr.approveLockReasons.headChanged;
    else if (hasAnyRevoke(revokedSet)) approveLockReason = tr.approveLockReasons.revoked;
    else if (blockers.length > 0) approveLockReason = tr.approveLockReasons.blockers;
    else if (missingItems.length > 0 || scenario.adviceStatus !== 'ready') approveLockReason = tr.approveLockReasons.missing;

    return {
      scenarioId: scenario.id,
      prLabel: scenario.prLabel,
      headSha: scenario.headSha,
      filesChanged: scenario.filesChanged,
      headChanged: Boolean(scenario.headChanged),
      fullRevoked: false,
      items: built,
      top5: top5,
      blockers: blockers,
      risks: risks,
      missingItems: missingItems,
      remainingItems: remainingItems,
      totalBlockers: blockers.length,
      shownBlockersInTop5: shownBlockersInTop5,
      overflowBlockersCount: overflowBlockersCount,
      approveLocked: approveLocked,
      approveLockReason: approveLockReason,
    };
  }

  function getVisibleFlows(flowGroups, tab, expanded) {
    if (!flowGroups || flowGroups.fullRevoked) return flowGroups && flowGroups.neutralCard ? [flowGroups.neutralCard] : [];
    var list = tab === 'risk' ? flowGroups.riskFlows : flowGroups.flows;
    return expanded ? list : list.slice(0, 3);
  }

  function findCodeTargetById(itemId, flowGroups, overview) {
    if (!itemId) return null;
    var i;
    var m;
    for (i = 0; i < (overview.items || []).length; i++) {
      if (overview.items[i].id === itemId && overview.items[i].target && overview.items[i].target.kind === 'code') {
        return { title: overview.items[i].title, target: overview.items[i].target, altTarget: null, curTarget: overview.items[i].target, oldTarget: null };
      }
    }
    for (i = 0; i < (flowGroups.flows || []).length; i++) {
      var fl = flowGroups.flows[i];
      for (m = 0; m < (fl.members || []).length; m++) {
        if ((fl.members[m].id === itemId || fl.members[m].unitId === itemId) && fl.members[m].target && fl.members[m].target.kind === 'code') {
          return { title: fl.members[m].symbol + ' · ' + fl.name, target: fl.members[m].target, altTarget: null, curTarget: fl.members[m].target, oldTarget: null };
        }
      }
    }
    for (i = 0; i < (flowGroups.sharedChanges || []).length; i++) {
      if (flowGroups.sharedChanges[i].id === itemId && flowGroups.sharedChanges[i].target && flowGroups.sharedChanges[i].target.kind === 'code') {
        return { title: flowGroups.sharedChanges[i].title, target: flowGroups.sharedChanges[i].target, altTarget: null, curTarget: flowGroups.sharedChanges[i].target, oldTarget: null };
      }
    }
    for (i = 0; i < (flowGroups.unassigned || []).length; i++) {
      var uaItem = flowGroups.unassigned[i];
      if (uaItem.id === itemId && (uaItem.curTarget || uaItem.oldTarget || (uaItem.target && uaItem.target.kind === 'code'))) {
        return {
          title: uaItem.title,
          target: uaItem.target,
          altTarget: uaItem.altTarget || null,
          curTarget: uaItem.curTarget || (uaItem.target && (uaItem.target.side || 'current') === 'current' ? uaItem.target : null),
          oldTarget: uaItem.oldTarget || (uaItem.altTarget && uaItem.altTarget.side === 'old' ? uaItem.altTarget : uaItem.target && uaItem.target.side === 'old' ? uaItem.target : null),
        };
      }
    }
    return null;
  }

  // Strictly validate snippet target binding: path, diff side, and full requested line range.
  function resolveValidatedSnippet(target, data) {
    if (!target || !target.snippetKey || !data || !data.snippets) {
      return { ok: false, reason: 'missing_snippet' };
    }
    var snip = data.snippets[target.snippetKey];
    if (!snip || !Array.isArray(snip.lines) || snip.lines.length === 0) {
      return { ok: false, reason: 'missing_snippet' };
    }
    if (snip.path !== target.path) {
      return { ok: false, reason: 'path_mismatch' };
    }
    var targetSide = target.side || 'current';
    var snipSide = snip.side || 'current';
    if (snipSide !== targetSide) {
      return { ok: false, reason: 'side_mismatch' };
    }
    var reqStart = target.line != null ? target.line : snip.citedStart != null ? snip.citedStart : snip.citedLine;
    var reqEnd = target.endLine != null ? target.endLine : target.line != null ? target.line : snip.citedEnd != null ? snip.citedEnd : snip.citedLine;
    var snipStart = snip.startLine;
    var snipEnd = snip.startLine + snip.lines.length - 1;
    if (reqStart == null || reqEnd == null || reqStart > reqEnd || reqStart < snipStart || reqEnd > snipEnd) {
      return { ok: false, reason: 'range_out_of_bounds' };
    }
    return {
      ok: true,
      snip: snip,
      side: targetSide,
      citeStart: reqStart,
      citeEnd: reqEnd,
    };
  }

  function renderBadge(epistemic, stale, tr) {
    if (stale) return '<span class="badge badge-stale">' + esc(tr.badges.stale) + '</span>';
    if (epistemic === 'stated_req') return '<span class="badge badge-stated">' + esc(tr.badges.stated_req) + '</span>';
    if (epistemic === 'evidenced' || epistemic === 'evidence') return '<span class="badge badge-evidence">' + esc(tr.badges.evidenced) + '</span>';
    if (epistemic === 'missing_data') return '<span class="badge badge-missing">' + esc(tr.badges.missing_data) + '</span>';
    if (epistemic === 'none') return '<span class="badge badge-none">' + esc(tr.badges.none) + '</span>';
    return '<span class="badge badge-inference">' + esc(tr.badges.inference) + '</span>';
  }

  function renderMembershipBadge(epistemic, stale, tr, isMixed) {
    if (stale) return '<span class="badge badge-stale">' + esc(tr.badges.stale) + '</span>';
    if (isMixed) return '<span class="badge badge-inference">' + esc(tr.badges.membershipMixed) + '</span>';
    if (epistemic === 'evidenced') return '<span class="badge badge-evidence">' + esc(tr.badges.membershipEv) + '</span>';
    if (epistemic === 'missing_data') return '<span class="badge badge-missing">' + esc(tr.badges.membershipMiss) + '</span>';
    return '<span class="badge badge-inference">' + esc(tr.badges.membershipInf) + '</span>';
  }

  function renderOpenBtn(itemId, target, tr, labelOverride, sourceTag, sideOverride) {
    if (!target || target.kind !== 'code') return '';
    var label = target.isOldSnapshot ? tr.actions.viewOldSnapshot : labelOverride || tr.actions.openDiff;
    var sideVal = sideOverride || target.side || '';
    return (
      '<button type="button" class="btn ' +
      (target.isOldSnapshot ? '' : 'btn-strong ') +
      'btn-tiny" data-action="open-code" data-id="' +
      esc(itemId) +
      '" data-source="' +
      esc(sourceTag || 'item') +
      '"' +
      (sideVal ? ' data-side="' + esc(sideVal) + '"' : '') +
      '>' +
      esc(label) +
      '</button>'
    );
  }

  function renderInspector(state, flowGroups, overview, data, tr) {
    if (!state.activeCodeRef) return '';
    var found = findCodeTargetById(state.activeCodeRef.itemId, flowGroups, overview);
    if (!found) return '';

    var requestedSide = state.activeCodeRef.side || '';
    var curTarget = found.curTarget || (found.target && (found.target.side || 'current') === 'current' ? found.target : null);
    var oldTarget = found.oldTarget || (found.altTarget && found.altTarget.side === 'old' ? found.altTarget : found.target && found.target.side === 'old' ? found.target : null);
    var activeTarget =
      requestedSide === 'old'
        ? oldTarget || curTarget
        : requestedSide === 'current'
          ? curTarget || oldTarget
          : found.target || found.altTarget;
    if (!activeTarget) return '';

    var sideTabsHtml = '';
    if (curTarget && oldTarget) {
      var curRange = curTarget.line === curTarget.endLine ? 'L' + curTarget.line : 'L' + curTarget.line + '–L' + curTarget.endLine;
      var oldRange = oldTarget.line === oldTarget.endLine ? 'L' + oldTarget.line : 'L' + oldTarget.line + '–L' + oldTarget.endLine;
      var isOldActive = (activeTarget.side || 'current') === 'old';
      sideTabsHtml =
        '<div class="inspector-side-tabs">' +
        '<button type="button" class="sub-btn' +
        (!isOldActive ? ' active' : '') +
        '" data-action="switch-code-side" data-side="current">' +
        esc(tr.inspector.sideCurrent + ' ' + curRange) +
        '</button>' +
        '<button type="button" class="sub-btn' +
        (isOldActive ? ' active' : '') +
        '" data-action="switch-code-side" data-side="old">' +
        esc(tr.inspector.sideOld + ' ' + oldRange) +
        '</button></div>';
    }

    var res = resolveValidatedSnippet(activeTarget, data);
    var headFile =
      activeTarget.path +
      ':' +
      (activeTarget.side === 'old' ? tr.inspector.sideOld + ' ' : '') +
      (activeTarget.line === activeTarget.endLine ? 'L' + activeTarget.line : 'L' + activeTarget.line + '–L' + activeTarget.endLine);

    if (!res.ok) {
      return (
        '<div class="inspector-backdrop" data-action="close-code" aria-hidden="true"></div>' +
        '<aside class="inspector-card inspector-mismatch" id="code-inspector" tabindex="-1" aria-label="Code Inspector">' +
        '<div class="inspector-head"><div class="inspector-file">' +
        esc(headFile) +
        '</div><button type="button" class="btn btn-tiny" data-action="close-code">' +
        esc(tr.actions.closeInspector) +
        '</button></div>' +
        sideTabsHtml +
        '<div class="inspector-mismatch-body"><div class="item-top-row">' +
        renderBadge('missing_data', false, tr) +
        '</div><div class="item-title">' +
        esc(tr.inspector.mismatchTitle) +
        '</div><div class="item-reason">' +
        esc(tr.inspector.mismatchSub) +
        ' (' +
        esc(res.reason) +
        ')</div></div><div class="inspector-foot"><span>' +
        esc(tr.inspector.footerMode) +
        '</span></div></aside>'
      );
    }

    var snip = res.snip;
    var cStart = res.citeStart;
    var cEnd = res.citeEnd;
    var linesHtml = '';
    for (var i = 0; i < snip.lines.length; i++) {
      var lineNo = snip.startLine + i;
      var isCited = lineNo >= cStart && lineNo <= cEnd;
      linesHtml +=
        '<div class="code-line' +
        (isCited ? ' cited line' : '') +
        '"><span class="ln">' +
        esc(lineNo) +
        '</span><span class="src">' +
        esc(snip.lines[i]) +
        '</span></div>';
    }
    var rangeStr = cStart === cEnd ? 'L' + cStart : 'L' + cStart + '–L' + cEnd;
    var sideLabel = res.side === 'old' ? tr.inspector.sideOld : tr.inspector.sideCurrent;
    var oldBanner = activeTarget.isOldSnapshot
      ? '<div class="inspector-old-banner">' +
        esc(fmt(tr.inspector.oldBanner, { oldSha: activeTarget.oldHeadSha || '', newSha: activeTarget.newHeadSha || '' })) +
        '</div>'
      : '';

    return (
      '<div class="inspector-backdrop" data-action="close-code" aria-hidden="true"></div>' +
      '<aside class="inspector-card" id="code-inspector" tabindex="-1" aria-label="Code Inspector">' +
      '<div class="inspector-head"><div class="inspector-file">' +
      esc(snip.path + ':' + rangeStr + ' (' + sideLabel + ')') +
      '</div><button type="button" class="btn btn-tiny" data-action="close-code">' +
      esc(tr.actions.closeInspector) +
      '</button></div>' +
      sideTabsHtml +
      oldBanner +
      '<div class="code-view">' +
      linesHtml +
      '</div><div class="inspector-foot"><span>' +
      esc(fmt(tr.inspector.linesLabel, { range: rangeStr })) +
      '</span><span>' +
      esc(tr.inspector.footerMode) +
      '</span></div></aside>'
    );
  }

  function renderBusinessSummary(summary, overview, flowGroups, tr) {
    if (summary.fullRevoked) {
      return (
        '<section class="card bsum-card" id="business-summary">' +
        '<div class="overview-header"><div class="overview-title-block"><h2>' +
        esc(tr.bsumTitle) +
        '</h2></div></div>' +
        '<div class="status-banner neutral-revoked"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.missing_data) +
        ' · ' +
        esc(summary.neutralTitle) +
        '</div><div class="status-banner-sub">' +
        esc(summary.neutralSub) +
        '</div></div></div></section>'
      );
    }

    var topBlk = overview.blockers[0] || null;
    var blockerBar = '';
    if (topBlk) {
      blockerBar =
        '<div class="bsum-blocker-bar" id="bsum-blocker-bar">' +
        '<div class="bsum-blocker-bar-main"><div class="bsum-blocker-bar-title">■ ' +
        esc(fmt(tr.bsumBlockerTitle, { n: overview.totalBlockers })) +
        '</div><div class="bsum-blocker-bar-sub">' +
        esc(fmt(tr.bsumBlockerSub, { title: topBlk.title })) +
        '</div></div><div class="bsum-blocker-bar-actions">' +
        renderOpenBtn(topBlk.id, topBlk.target, tr, tr.bsumBlockerBtnTop, 'blocker-bar') +
        '<button type="button" class="btn btn-tiny" data-action="set-risk-tab" data-tab="blockers">' +
        esc(fmt(tr.bsumBlockerBtnAll, { n: overview.totalBlockers })) +
        '</button></div></div>';
    } else if (overview.headChanged) {
      blockerBar =
        '<div class="status-banner missing-not-safe" id="bsum-blocker-bar"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.stale) +
        ' · ' +
        esc(tr.approveLockReasons.headChanged) +
        '</div></div><button type="button" class="btn btn-strong btn-tiny" data-action="reload-latest">' +
        esc(tr.actions.reloadLatest) +
        '</button></div>';
    } else {
      var nonBlkMsg = flowGroups.counts.flows === 0 && !overview.approveLockReason ? tr.fgNotSafeTitle : overview.approveLockReason;
      blockerBar =
        '<div class="status-banner missing-not-safe" id="bsum-blocker-bar"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.missing_data) +
        ' · ' +
        esc(nonBlkMsg) +
        '</div></div></div>';
    }

    return (
      '<section class="card bsum-card" id="business-summary">' +
      '<div class="overview-header"><div class="overview-title-block"><h1>' +
      esc(tr.bsumTitle) +
      '</h1><p class="overview-sub">' +
      esc(tr.bsumSub) +
      '</p></div></div>' +
      blockerBar +
      '<div class="bsum-oneline">' +
      esc(fmt(tr.bsumOneLine, { b: summary.behaviors, f: flowGroups.counts.flows, q: summary.questions, c: summary.conflicts })) +
      '</div></section>'
    );
  }

  function renderRiskOverview(state, overview, tr) {
    if (overview.fullRevoked) {
      return (
        '<section class="card" id="risk-overview">' +
        '<div class="overview-header"><div class="overview-title-block"><h2>' +
        esc(tr.roTitle) +
        '</h2></div></div>' +
        '<div class="status-banner neutral-revoked"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.missing_data) +
        ' · ' +
        esc(tr.neutralRevokedTitle) +
        '</div></div></div></section>'
      );
    }

    var overflowBanner =
      overview.overflowBlockersCount > 0
        ? '<div class="status-banner overflow-blockers"><div class="status-banner-body"><div class="status-banner-title">■ ' +
          esc(fmt(tr.roOverflowTitle, { n: overview.overflowBlockersCount })) +
          '</div><div class="status-banner-sub">' +
          esc(fmt(tr.roOverflowSub, { total: overview.totalBlockers, shown: overview.shownBlockersInTop5 })) +
          '</div></div><button type="button" class="btn btn-strong btn-tiny" data-action="set-risk-tab" data-tab="blockers">' +
          esc(fmt(tr.roShowAllBlockers, { n: overview.totalBlockers })) +
          '</button></div>'
        : '';

    var list =
      state.riskTab === 'blockers'
        ? overview.blockers
        : state.riskTab === 'risks'
          ? overview.risks
          : state.riskTab === 'missing'
            ? overview.missingItems
            : state.riskTab === 'remaining'
              ? overview.remainingItems
              : state.riskTab === 'all'
                ? overview.items
                : overview.top5;

    var tabsHtml = [
      { id: 'priority', label: tr.roTabs.priority },
      { id: 'blockers', label: fmt(tr.roTabs.blockers, { n: overview.blockers.length }) },
      { id: 'risks', label: fmt(tr.roTabs.risks, { n: overview.risks.length }) },
      { id: 'missing', label: fmt(tr.roTabs.missing, { n: overview.missingItems.length }) },
      { id: 'remaining', label: fmt(tr.roTabs.remaining, { n: overview.remainingItems.length }) },
      { id: 'all', label: fmt(tr.roTabs.all, { n: overview.items.length }) },
    ]
      .map(function (t) {
        return (
          '<button type="button" class="tab-btn' +
          (state.riskTab === t.id ? ' active' : '') +
          '" data-action="set-risk-tab" data-tab="' +
          esc(t.id) +
          '">' +
          esc(t.label) +
          '</button>'
        );
      })
      .join('');

    var rowsHtml = list
      .slice(0, state.riskTab === 'priority' ? 3 : list.length)
      .map(function (it) {
        var epClass = it.stale ? 'is-stale' : 'ep-' + it.epistemic;
        return (
          '<div class="risk-item ' +
          epClass +
          '"><div class="item-main"><div class="item-top-row"><span class="priority-tag' +
          (it.priorityRank === 0 ? ' p0' : '') +
          '">P' +
          esc(it.priorityRank) +
          '</span>' +
          renderBadge(it.epistemic, it.stale, tr) +
          '</div><div class="item-title">' +
          esc(it.title) +
          '</div><div class="item-reason">' +
          esc(it.reason) +
          '</div></div><div class="item-actions">' +
          (it.target && it.target.kind === 'code'
            ? renderOpenBtn(it.id, it.target, tr, tr.actions.viewCode, 'risk-overview')
            : it.target && it.target.kind === 'scope'
              ? '<button type="button" class="btn btn-tiny" data-action="open-scope">' +
                esc(it.target.signalScope === 'pr_level' ? tr.actions.viewCiScope : tr.actions.viewScope) +
                '</button>'
              : '') +
          '</div></div>'
        );
      })
      .join('');

    return (
      '<section class="card" id="risk-overview">' +
      '<div class="overview-header"><div class="overview-title-block"><h2>' +
      esc(tr.roTitle) +
      '</h2><p class="overview-sub">' +
      esc(tr.roSub) +
      '</p></div></div>' +
      overflowBanner +
      '<div class="filter-tabs">' +
      tabsHtml +
      '</div><div class="item-list">' +
      rowsHtml +
      '</div></section>'
    );
  }

  function renderFlowCard(fl, state, tr) {
    var activeId = state.activeCodeRef ? state.activeCodeRef.itemId : null;
    var chainHtml = '';
    if ((fl.chain || []).length > 0) {
      var parts = [];
      for (var c = 0; c < fl.chain.length; c++) {
        if (c > 0) {
          if (fl.chainInterrupted) {
            parts.push('<span class="fg-interrupted">' + esc(tr.fgInterruptedLabel) + '</span>');
          } else {
            parts.push('<span class="flow-arrow" aria-hidden="true">→</span>');
          }
        }
        parts.push('<span class="flow-node">' + esc(fl.chain[c].label) + '</span>');
      }
      var chainNote = fl.chainInterrupted
        ? '<div class="item-reason">' + esc(tr.fgInterruptedDesc) + '</div>'
        : fl.directEdgeControl
          ? '<div class="item-reason">' + esc(tr.fgDirectControlDesc) + '</div>'
          : '';
      chainHtml =
        '<div class="fg-chain"><span class="fg-axis-label">' +
        esc(tr.fgChainLabel) +
        ':</span>' +
        parts.join('') +
        '</div>' +
        chainNote;
    }

    var membersHtml = (fl.members || [])
      .map(function (mem) {
        var mEpClass = mem.stale ? 'is-stale' : 'ep-' + mem.membershipEpistemic;
        var unitBadge = mem.unitSignal
          ? renderBadge(mem.unitSignal.epistemic, mem.stale, tr) +
            ' <span class="priority-tag">' +
            esc(fmt(tr.fgMemberRisk, { n: mem.unitSignal.riskCount })) +
            '</span>'
          : '';
        var sharedHtml = mem.sharedTag
          ? '<span class="badge badge-shared">' +
            esc(mem.sharedTag) +
            '</span>'
          : '';
        var sharedNoteHtml = mem.sharedNote
          ? '<div class="fg-shared-note">' + esc(mem.sharedNote) + '</div>'
          : '';
        return (
          '<div class="fg-member ' +
          mEpClass +
          (activeId === mem.id ? ' is-active-code' : '') +
          '"><div class="fg-member-main"><div class="item-top-row"><span class="fg-ast-badge badge">' +
          esc(tr.fgAstBadge) +
          '</span>' +
          renderMembershipBadge(mem.membershipEpistemic, mem.stale, tr) +
          sharedHtml +
          unitBadge +
          '</div><div class="fg-member-title">' +
          esc(mem.symbol + ' · ' + mem.path + ':' + mem.line) +
          '</div><div class="fg-member-note">' +
          esc(mem.membershipNote) +
          '</div>' +
          (mem.unitSignal ? '<div class="fg-member-note">' + esc(mem.unitSignal.label) + '</div>' : '') +
          sharedNoteHtml +
          '</div><div class="item-actions">' +
          renderOpenBtn(mem.id, mem.target, tr, tr.actions.openDiff, 'flow-member') +
          '</div></div>'
        );
      })
      .join('');

    var cardEpClass = fl.stale ? 'is-stale' : fl.blockerCount > 0 ? 'ep-evidenced' : fl.chainInterrupted ? 'ep-missing_data' : 'ep-' + fl.membershipEpistemic;

    return (
      '<article class="fg-card ' +
      cardEpClass +
      '" data-flow-id="' +
      esc(fl.id) +
      '"><div class="fg-card-head"><div class="fg-card-title-wrap"><div class="item-top-row"><span class="priority-tag' +
      (fl.priorityRank === 0 ? ' p0' : '') +
      '">P' +
      esc(fl.priorityRank) +
      '</span>' +
      (fl.stale ? renderBadge('missing_data', true, tr) : '') +
      (fl.chainInterrupted ? '<span class="badge badge-interrupted">' + esc(tr.fgInterruptedLabel) + '</span>' : '') +
      '</div><div class="fg-card-title">' +
      esc(fl.name) +
      '</div><div class="fg-metric-row">' +
      esc(fmt(tr.fgFlowStats, { m: fl.members.length, b: fl.blockerCount, r: fl.riskCount })) +
      '</div></div></div>' +
      '<div class="fg-axes-grid"><div class="fg-axis-box ep-' +
      esc(fl.stale ? 'missing_data' : fl.membershipEpistemic) +
      '"><span class="fg-axis-label">' +
      esc(tr.fgAxisMembership) +
      '</span><div>' +
      renderMembershipBadge(fl.membershipEpistemic, fl.stale, tr, fl.membershipMixed) +
      '</div></div><div class="fg-axis-box ep-' +
      esc(fl.signalEpistemic) +
      '"><span class="fg-axis-label">' +
      esc(tr.fgAxisSignal) +
      '</span><div>' +
      renderBadge(fl.signalEpistemic, fl.stale, tr) +
      '</div><div class="fg-axis-text">' +
      esc(fl.signalLabel) +
      '</div></div></div>' +
      chainHtml +
      '<div class="fg-members">' +
      membersHtml +
      '</div></article>'
    );
  }

  function renderFlowGroups(state, flowGroups, tr) {
    if (flowGroups.fullRevoked) {
      return (
        '<section class="card fg-card-section" id="flow-groups">' +
        '<div class="overview-header"><div class="overview-title-block"><h2>' +
        esc(tr.fgTitle) +
        '</h2></div></div>' +
        '<div class="status-banner neutral-revoked"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.missing_data) +
        ' · ' +
        esc(tr.neutralRevokedTitle) +
        '</div><div class="status-banner-sub">' +
        esc(tr.neutralRevokedSub) +
        '</div></div></div></section>'
      );
    }

    var ct = flowGroups.counts;
    var countsBar =
      '<div class="fg-counts-bar" id="fg-counts-bar">' +
      '<span class="fg-count-pill">' +
      esc(fmt(tr.fgCounts.unique, { n: ct.unique })) +
      '</span><span class="fg-count-pill is-eq">' +
      esc(fmt(tr.fgCounts.breakdown, { ast: ct.astUnits, hunk: ct.uncoveredHunks, file: ct.fileLevelUnits })) +
      '</span><span class="fg-count-pill">' +
      esc(fmt(tr.fgCounts.assigned, { n: ct.assignedUnique })) +
      '</span><span class="fg-count-pill">' +
      esc(fmt(tr.fgCounts.shared, { n: ct.shared })) +
      '</span><span class="fg-count-pill">' +
      esc(fmt(tr.fgCounts.unassigned, { n: ct.unassigned })) +
      '</span><span class="fg-count-pill">' +
      esc(fmt(tr.fgCounts.flows, { n: ct.flows })) +
      '</span>' +
      (ct.stale > 0 ? '<span class="fg-count-pill is-stale">' + esc(fmt(tr.fgCounts.stale, { n: ct.stale })) + '</span>' : '') +
      '<div class="fg-invariant-note">' +
      esc(
        fmt(tr.fgCounts.invariant, {
          u: ct.unique,
          ast: ct.astUnits,
          hunk: ct.uncoveredHunks,
          file: ct.fileLevelUnits,
          assigned: ct.assignedUnique,
          unassigned: ct.unassigned,
          shared: ct.shared,
        }),
      ) +
      '</div></div>';

    var prSigHtml = '';
    if (flowGroups.prLevelSignals.length > 0) {
      var sigEp = flowGroups.prLevelSignals[0].epistemic;
      var sigRows = flowGroups.prLevelSignals
        .map(function (sig) {
          return (
            '<div class="fg-pr-level-row"><div class="fg-pr-level-main">' +
            renderBadge(sig.epistemic, sig.stale, tr) +
            '<span>' +
            esc(sig.label) +
            '</span></div><button type="button" class="btn btn-tiny" data-action="open-scope">' +
            esc(tr.actions.viewScope) +
            '</button></div>'
          );
        })
        .join('');
      prSigHtml =
        '<div class="fg-pr-level-strip ep-' +
        esc(sigEp) +
        '" id="fg-pr-level-strip"><div class="fg-pr-level-head"><span class="fg-pr-level-title">' +
        esc(tr.fgPrLevelTitle) +
        '</span><span class="badge badge-stated">' +
        esc(tr.fgPrLevelBadge) +
        '</span></div>' +
        sigRows +
        '</div>';
    }

    var notSafeBanner = flowGroups.zeroFlowsIncomplete
      ? '<div class="status-banner missing-not-safe"><div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.badges.missing_data) +
        ' · ' +
        esc(tr.fgNotSafeTitle) +
        '</div><div class="status-banner-sub">' +
        esc(tr.fgNotSafeSub) +
        '</div></div></div>'
      : '';

    var tabsHtml = [
      { id: 'priority', label: fmt(tr.fgTabs.priority, { n: flowGroups.flows.length }) },
      { id: 'risk', label: fmt(tr.fgTabs.risk, { n: flowGroups.riskFlows.length }) },
      { id: 'shared', label: fmt(tr.fgTabs.shared, { n: flowGroups.sharedChanges.length }) },
      { id: 'unassigned', label: fmt(tr.fgTabs.unassigned, { n: flowGroups.unassigned.length }) },
    ]
      .map(function (t) {
        return (
          '<button type="button" class="tab-btn' +
          (state.flowTab === t.id ? ' active' : '') +
          '" data-action="set-flow-tab" data-tab="' +
          esc(t.id) +
          '">' +
          esc(t.label) +
          '</button>'
        );
      })
      .join('');

    var bodyHtml = '';
    if (state.flowCollapsed) {
      bodyHtml = '';
    } else if (state.flowTab === 'priority' || state.flowTab === 'risk') {
      var allList = state.flowTab === 'risk' ? flowGroups.riskFlows : flowGroups.flows;
      var shown = getVisibleFlows(flowGroups, state.flowTab, state.flowExpanded);
      if (shown.length === 0) {
        bodyHtml = '<div class="status-banner neutral-revoked"><div class="status-banner-body">' + esc(tr.fgEmptyTab) + '</div></div>';
      } else {
        bodyHtml =
          '<div class="item-list">' +
          shown
            .map(function (fl) {
              return renderFlowCard(fl, state, tr);
            })
            .join('') +
          '</div>' +
          (allList.length > 3
            ? '<div class="remaining-footer"><span>' +
              esc(shown.length + ' / ' + allList.length) +
              '</span><button type="button" class="btn btn-tiny" data-action="toggle-flow-expand">' +
              esc(state.flowExpanded ? tr.fgShowTop3 : fmt(tr.fgShowAll, { n: allList.length })) +
              '</button></div>'
            : '');
      }
    } else if (state.flowTab === 'shared') {
      if (flowGroups.sharedChanges.length === 0) {
        bodyHtml = '<div class="status-banner neutral-revoked"><div class="status-banner-body">' + esc(tr.fgEmptyTab) + '</div></div>';
      } else {
        bodyHtml =
          '<div class="item-list">' +
          flowGroups.sharedChanges
            .map(function (sh) {
              return (
                '<div class="risk-item ' +
                (sh.stale ? 'is-stale' : 'ep-inference') +
                '"><div class="item-main"><div class="item-top-row"><span class="priority-tag' +
                (sh.priorityRank === 0 ? ' p0' : '') +
                '">P' +
                esc(sh.priorityRank) +
                '</span><span class="badge badge-shared">' +
                esc(fmt(tr.fgSharedTag, { n: sh.sharedCount })) +
                '</span>' +
                renderMembershipBadge(sh.membershipEpistemic, sh.stale, tr) +
                '</div><div class="item-title">' +
                esc(sh.title) +
                '</div><div class="item-reason">' +
                esc(sh.reason) +
                '</div></div><div class="item-actions">' +
                renderOpenBtn(sh.id, sh.target, tr, tr.actions.openDiff, 'shared') +
                '</div></div>'
              );
            })
            .join('') +
          '</div>';
      }
    } else if (state.flowTab === 'unassigned') {
      if (flowGroups.unassigned.length === 0) {
        bodyHtml = '<div class="status-banner neutral-revoked"><div class="status-banner-body">' + esc(tr.fgEmptyTab) + '</div></div>';
      } else {
        bodyHtml =
          '<div class="item-list">' +
          flowGroups.unassigned
            .map(function (ua) {
              var kindBadge = ua.isBinaryOrTruncated
                ? '<span class="badge fg-binary-badge">' +
                  esc(ua.fileKind === 'truncated' ? tr.fgTruncatedBadge : tr.fgBinaryBadge) +
                  '</span>'
                : ua.kind === 'hunk'
                  ? '<span class="badge fg-hunk-badge">' + esc(tr.fgHunkBadge) + '</span>'
                  : '<span class="badge fg-ast-badge">' + esc(tr.fgAstBadge) + '</span>';
              var missingSideHtml =
                (ua.missingSides || [])
                  .map(function (ms) {
                    var sideTxt = ms.side === 'old' ? tr.inspector.sideOld : tr.inspector.sideCurrent;
                    return (
                      '<div class="fg-missing-side-note">▲ ' +
                      esc(fmt(tr.fgMissingSideLabel, { side: sideTxt, span: ms.span, reason: ms.reason })) +
                      '</div>'
                    );
                  })
                  .join('');
              var actionBtns = '';
              if (ua.curTarget || ua.oldTarget) {
                if (ua.curTarget) {
                  var curLabel = ua.oldTarget || (ua.missingSides || []).length > 0 ? fmt(tr.actions.openCurrentSide, { span: ua.curSpanText || ua.spanText }) : tr.actions.openDiff;
                  actionBtns += renderOpenBtn(ua.id, ua.curTarget, tr, curLabel, 'unassigned', 'current');
                }
                if (ua.oldTarget) {
                  var oldLabel = fmt(tr.actions.openOldSide, { span: ua.oldSpanText || ua.spanText });
                  actionBtns += renderOpenBtn(ua.id, ua.oldTarget, tr, oldLabel, 'unassigned', 'old');
                }
              } else if (ua.target) {
                actionBtns = renderOpenBtn(ua.id, ua.target, tr, tr.actions.openDiff, 'unassigned', ua.side);
              } else {
                actionBtns = '<button type="button" class="btn btn-tiny" data-action="open-scope">' + esc(tr.actions.viewScope) + '</button>';
              }
              var activeCls = state.activeCodeRef && state.activeCodeRef.itemId === ua.id ? ' is-active-code' : '';
              return (
                '<div class="risk-item ' +
                (ua.stale ? 'is-stale' : 'ep-missing_data') +
                activeCls +
                '"><div class="item-main"><div class="item-top-row">' +
                kindBadge +
                renderBadge(ua.epistemic, ua.stale, tr) +
                '</div><div class="item-title">' +
                esc(ua.title) +
                '</div><div class="item-reason">' +
                esc(ua.reason) +
                '</div>' +
                missingSideHtml +
                '</div><div class="item-actions">' +
                actionBtns +
                '</div></div>'
              );
            })
            .join('') +
          '</div>';
      }
    }

    return (
      '<section class="card fg-card-section" id="flow-groups">' +
      '<div class="overview-header"><div class="overview-title-block"><h2>' +
      esc(tr.fgTitle) +
      '</h2><p class="overview-sub">' +
      esc(tr.fgSub) +
      '</p></div><div class="header-right"><button type="button" class="btn btn-tiny" data-action="toggle-flow-collapse">' +
      esc(state.flowCollapsed ? tr.fgExpand : tr.fgCollapse) +
      '</button></div></div>' +
      countsBar +
      prSigHtml +
      notSafeBanner +
      '<div class="fg-tabs">' +
      tabsHtml +
      '</div>' +
      bodyHtml +
      '</section>'
    );
  }

  function renderApp(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-flows'];

    var summary = computeSummary(state, d);
    var overview = computeOverview(state, d);
    var flowGroups = computeFlowGroups(state, d);

    var groupBtns = d.scenarioGroups
      .map(function (grp) {
        var isActive = grp.key === scenario.group;
        return (
          '<button type="button" class="scenario-btn' +
          (isActive ? ' active' : '') +
          '" data-action="set-scenario" data-scenario="' +
          esc(grp.scenarios[0]) +
          '">' +
          esc(tr.groups[grp.key]) +
          '</button>'
        );
      })
      .join('');

    var activeGroup = d.scenarioGroups.find(function (g) {
      return g.key === scenario.group;
    });
    var subBtns = (activeGroup ? activeGroup.scenarios : [])
      .map(function (scId) {
        return (
          '<button type="button" class="sub-btn' +
          (scId === scenario.id ? ' active' : '') +
          '" data-action="set-scenario" data-scenario="' +
          esc(scId) +
          '">' +
          esc(tr.scenarios[scId]) +
          '</button>'
        );
      })
      .join('');

    var revokeToggles = '';
    if (scenario.id === 'edge-partial-revoke') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-vault"' +
        (state.revokeVault ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeVault) +
        '</label>' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-flow-a"' +
        (state.revokeFlowA ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeFlowA) +
        '</label>' +
        '<label class="revoke-check is-control"><input type="checkbox" data-action="toggle-direct-edge-ac"' +
        (state.directEdgeAC ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.directEdgeAC) +
        '</label></div>';
    } else if (scenario.id === 'edge-head-changed') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-old-path"' +
        (state.revokeOldPath ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeOldPath) +
        '</label></div>';
    }

    var toastHtml = state.toast
      ? '<div class="toast" role="status"><span>' +
        esc(state.toast) +
        '</span><button type="button" data-action="clear-toast">' +
        esc(tr.dismiss) +
        '</button></div>'
      : '';

    var inspectorHtml = renderInspector(state, flowGroups, overview, d, tr);
    var bsumHtml = renderBusinessSummary(summary, overview, flowGroups, tr);
    var roHtml = renderRiskOverview(state, overview, tr);
    var fgHtml = renderFlowGroups(state, flowGroups, tr);

    var manualTabsHtml = tr.manualTabs
      .map(function (t) {
        return '<span class="stub-pill">' + esc(t) + '</span>';
      })
      .join('');

    return (
      '<div class="app-shell' +
      (state.grayscale ? ' grayscale-mode' : '') +
      '" data-lang="' +
      esc(lang) +
      '" data-scenario="' +
      esc(scenario.id) +
      '">' +
      '<div class="sim-banner"><div><strong>' +
      esc(tr.simBadge) +
      '</strong><span class="sim-note-text">' +
      esc(tr.simNote) +
      '</span></div><div class="sim-controls">' +
      '<button type="button" class="toggle-pill' +
      (lang === 'en' ? ' active' : '') +
      '" data-action="set-lang" data-lang="en">EN</button>' +
      '<button type="button" class="toggle-pill' +
      (lang === 'vi' ? ' active' : '') +
      '" data-action="set-lang" data-lang="vi">VI</button>' +
      '<button type="button" class="toggle-pill' +
      (state.grayscale ? ' active' : '') +
      '" data-action="toggle-grayscale">' +
      esc(state.grayscale ? tr.grayscaleOn : tr.grayscaleOff) +
      '</button></div></div>' +
      '<header class="topbar"><div class="brand"><div class="logo-mark" aria-hidden="true">DF</div><div><div class="brand-title">' +
      esc(tr.brandTitle) +
      '</div><div class="brand-sub">' +
      esc(tr.brandSub) +
      '</div></div></div><div class="pr-meta"><span class="meta-chip">' +
      esc(overview.prLabel) +
      '</span><span class="meta-chip">HEAD ' +
      esc(overview.headSha) +
      '</span><span class="meta-chip">' +
      esc(overview.filesChanged) +
      ' files</span></div></header>' +
      '<main class="workspace"><section class="scenario-panel" aria-label="UX Scenarios"><div class="scenario-groups"><span class="scenario-label">' +
      esc(tr.scenarioLabel) +
      '</span>' +
      groupBtns +
      '</div><div class="sub-bar">' +
      subBtns +
      revokeToggles +
      '</div></section>' +
      toastHtml +
      '<section class="verdict-bar" id="verdict"><div class="verdict-info"><div class="verdict-kicker">' +
      esc(tr.verdictKicker) +
      '</div><div class="verdict-title">' +
      esc(tr.verdictNeedsReview) +
      '</div><div class="verdict-reason">' +
      esc(overview.approveLockReason) +
      '</div></div><div class="verdict-actions"><button type="button" class="btn btn-approve-locked" id="approve-btn"' +
      (overview.approveLocked ? ' disabled aria-disabled="true"' : '') +
      '>' +
      esc(tr.approveBtn) +
      '</button></div></section>' +
      '<div class="content-grid' +
      (inspectorHtml ? ' with-inspector' : '') +
      '"><div class="main-column">' +
      bsumHtml +
      roHtml +
      fgHtml +
      '</div>' +
      inspectorHtml +
      '</div><section class="manual-strip"><span>' +
      esc(tr.manualStripLabel) +
      '</span><div class="stub-tabs">' +
      manualTabsHtml +
      '</div></section></main></div>'
    );
  }

  function mount(container) {
    if (!container || typeof document === 'undefined') return;
    var data = getData();
    var state = applyQueryParams(createInitialState(), root.location ? root.location.search : '', data);

    function draw() {
      document.documentElement.lang = state.lang;
      container.innerHTML = renderApp(state, data);
    }

    function focusAndRevealInspector() {
      var inspector = document.getElementById('code-inspector');
      if (!inspector) return;
      var cited = inspector.querySelector ? inspector.querySelector('.code-line.cited') : null;
      if (cited && cited.scrollIntoView) {
        cited.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
      } else if (inspector.scrollIntoView) {
        inspector.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
      }
      var closeBtn = inspector.querySelector ? inspector.querySelector('[data-action="close-code"]') : null;
      var focusTarget = closeBtn || inspector;
      if (focusTarget && focusTarget.focus) {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch (err) {
          focusTarget.focus();
        }
      }
    }

    function restoreAnchorFocusAndScroll(anchor) {
      if (!anchor) return;
      if (typeof root.scrollTo === 'function') {
        root.scrollTo(0, anchor.scrollY || 0);
      }
      var tk = anchor.triggerKey;
      if (!tk || !container.querySelectorAll) return;
      var buttons = container.querySelectorAll('[data-action="open-code"]');
      var match = null;
      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        if (b.getAttribute('data-id') !== tk.itemId) continue;
        if (tk.source && b.getAttribute('data-source') !== tk.source) continue;
        if (tk.side && (b.getAttribute('data-side') || '') !== tk.side) continue;
        match = b;
        break;
      }
      if (!match) {
        for (var j = 0; j < buttons.length; j++) {
          if (buttons[j].getAttribute('data-id') === tk.itemId) {
            match = buttons[j];
            break;
          }
        }
      }
      if (match && match.focus) {
        try {
          match.focus({ preventScroll: true });
        } catch (err) {
          match.focus();
        }
      }
    }

    container.addEventListener('click', function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!target) return;
      var action = target.getAttribute('data-action');
      if (action === 'set-scenario') {
        state = reduce(state, { type: 'SET_SCENARIO', value: target.getAttribute('data-scenario') }, data);
        draw();
      } else if (action === 'set-lang') {
        state = reduce(state, { type: 'SET_LANG', value: target.getAttribute('data-lang') }, data);
        draw();
      } else if (action === 'toggle-grayscale') {
        state = reduce(state, { type: 'TOGGLE_GRAYSCALE' }, data);
        draw();
      } else if (action === 'set-flow-tab') {
        state = reduce(state, { type: 'SET_FLOW_TAB', value: target.getAttribute('data-tab') }, data);
        draw();
      } else if (action === 'toggle-flow-expand') {
        state = reduce(state, { type: 'TOGGLE_FLOW_EXPAND' }, data);
        draw();
      } else if (action === 'toggle-flow-collapse') {
        state = reduce(state, { type: 'TOGGLE_FLOW_COLLAPSE' }, data);
        draw();
      } else if (action === 'set-risk-tab') {
        state = reduce(state, { type: 'SET_RISK_TAB', value: target.getAttribute('data-tab') }, data);
        draw();
      } else if (action === 'open-code') {
        state = reduce(
          state,
          {
            type: 'OPEN_CODE',
            itemId: target.getAttribute('data-id'),
            source: target.getAttribute('data-source') || 'item',
            side: target.getAttribute('data-side') || '',
            scrollY: typeof root.scrollY === 'number' ? root.scrollY : 0,
          },
          data,
        );
        draw();
        focusAndRevealInspector();
      } else if (action === 'switch-code-side') {
        state = reduce(state, { type: 'SWITCH_CODE_SIDE', side: target.getAttribute('data-side') }, data);
        draw();
        focusAndRevealInspector();
      } else if (action === 'close-code') {
        var anchorBtn = state.returnAnchor;
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        restoreAnchorFocusAndScroll(anchorBtn);
      } else if (action === 'reload-latest') {
        state = reduce(state, { type: 'RELOAD_LATEST' }, data);
        draw();
      } else if (action === 'open-scope') {
        state = reduce(state, { type: 'OPEN_SCOPE' }, data);
        draw();
      } else if (action === 'clear-toast') {
        state = reduce(state, { type: 'CLEAR_TOAST' }, data);
        draw();
      }
    });

    container.addEventListener('change', function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!target) return;
      var action = target.getAttribute('data-action');
      if (action === 'toggle-revoke-vault') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_VAULT' }, data);
        draw();
      } else if (action === 'toggle-revoke-flow-a') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_FLOW_A' }, data);
        draw();
      } else if (action === 'toggle-direct-edge-ac') {
        state = reduce(state, { type: 'TOGGLE_DIRECT_EDGE_AC' }, data);
        draw();
      } else if (action === 'toggle-revoke-old-path') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_OLD_PATH' }, data);
        draw();
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && state.activeCodeRef) {
        var anchorEsc = state.returnAnchor;
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        restoreAnchorFocusAndScroll(anchorEsc);
      }
    });

    draw();
  }

  root.DIFFFOX_V07_DF703_APP = {
    createInitialState: createInitialState,
    applyQueryParams: applyQueryParams,
    reduce: reduce,
    subtractCoveredSpans: subtractCoveredSpans,
    hashHex16: hashHex16,
    computeFileUnits: computeFileUnits,
    computeFlowGroups: computeFlowGroups,
    computeSummary: computeSummary,
    computeOverview: computeOverview,
    resolveValidatedSnippet: resolveValidatedSnippet,
    getVisibleFlows: getVisibleFlows,
    compareFlows: compareFlows,
    compareMembers: compareMembers,
    compareFlatItems: compareFlatItems,
    renderApp: renderApp,
    mount: mount,
  };

  if (typeof document !== 'undefined') {
    var rootEl = document.getElementById('app');
    if (rootEl) mount(rootEl);
  }
})(typeof window !== 'undefined' ? window : globalThis);
