(function (root) {
  'use strict';

  var EPISTEMIC_RANK = {
    stated_req: 0,
    evidenced: 1,
    evidence: 1,
    missing_data: 2,
    inference: 3,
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
    return root.DIFFFOX_V07_DF702_DATA;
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

  // Strictly locale-independent ASCII/code-unit ordering so EN <-> VI order never changes.
  function compareSummaryItems(a, b) {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
    if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
    return compareStr(a.canonicalKey, b.canonicalKey);
  }

  function createInitialState() {
    return {
      scenarioId: 'main-large-blocker',
      lang: 'en',
      sumTab: 'behavior',
      sumExpanded: false,
      sumCollapsed: false,
      riskTab: 'priority',
      grayscale: false,
      revokeIssue: true,
      revokeVault: true,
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
    var st = q.get('sumTab');
    if (st && VALID_SUM_TABS[st]) next.sumTab = st;
    if (q.has('sumExpanded')) next.sumExpanded = parseBool(q.get('sumExpanded'), next.sumExpanded);
    if (q.has('sumCollapsed')) next.sumCollapsed = parseBool(q.get('sumCollapsed'), next.sumCollapsed);
    var rt = q.get('riskTab');
    if (rt && VALID_RISK_TABS[rt]) next.riskTab = rt;
    if (q.has('grayscale')) next.grayscale = parseBool(q.get('grayscale'), next.grayscale);
    if (q.has('revokeIssue')) next.revokeIssue = parseBool(q.get('revokeIssue'), next.revokeIssue);
    if (q.has('revokeVault')) next.revokeVault = parseBool(q.get('revokeVault'), next.revokeVault);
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
          sumTab: action.value === 'missing-conflict-incomplete' ? 'questions' : 'behavior',
          sumExpanded: false,
          sumCollapsed: false,
          riskTab: 'priority',
          activeCodeRef: null,
          returnAnchor: null,
          toast: '',
          revokeIssue: action.value === 'edge-partial-revoke' ? true : state.revokeIssue,
          revokeVault: action.value === 'edge-partial-revoke' ? true : state.revokeVault,
          directEdgeAC: action.value === 'edge-partial-revoke' ? false : state.directEdgeAC,
        });
      }
      case 'SET_LANG':
        return Object.assign({}, state, { lang: action.value === 'vi' ? 'vi' : 'en' });
      case 'TOGGLE_GRAYSCALE':
        return Object.assign({}, state, { grayscale: !state.grayscale });
      case 'SET_SUM_TAB':
        if (!VALID_SUM_TABS[action.value]) return state;
        return Object.assign({}, state, { sumTab: action.value, sumExpanded: false });
      case 'TOGGLE_SUM_EXPAND':
        return Object.assign({}, state, { sumExpanded: !state.sumExpanded });
      case 'TOGGLE_SUM_COLLAPSE':
        return Object.assign({}, state, { sumCollapsed: !state.sumCollapsed });
      case 'SET_RISK_TAB':
        if (!VALID_RISK_TABS[action.value]) return state;
        return Object.assign({}, state, { riskTab: action.value });
      case 'SHOW_ALL_BLOCKERS':
        return Object.assign({}, state, { riskTab: 'blockers' });
      case 'OPEN_CODE':
        return Object.assign({}, state, {
          returnAnchor: {
            sumTab: state.sumTab,
            sumExpanded: state.sumExpanded,
            riskTab: state.riskTab,
            scrollY: typeof action.scrollY === 'number' ? action.scrollY : 0,
          },
          activeCodeRef: { itemId: action.itemId, source: action.source || 'item' },
        });
      case 'CLOSE_CODE': {
        var anchor = state.returnAnchor;
        return Object.assign({}, state, {
          activeCodeRef: null,
          sumTab: anchor && anchor.sumTab ? anchor.sumTab : state.sumTab,
          sumExpanded: anchor ? Boolean(anchor.sumExpanded) : state.sumExpanded,
          riskTab: anchor && anchor.riskTab ? anchor.riskTab : state.riskTab,
        });
      }
      case 'TOGGLE_REVOKE_ISSUE':
        return Object.assign({}, state, { revokeIssue: !state.revokeIssue, activeCodeRef: null });
      case 'TOGGLE_REVOKE_VAULT':
        return Object.assign({}, state, { revokeVault: !state.revokeVault, activeCodeRef: null });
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
      if (state.revokeIssue) revoked['issue:410'] = true;
      if (state.revokeVault) revoked['path:src/canary-vault.ts'] = true;
    }
    if (scenario.id === 'edge-head-changed' && state.revokeOldPath) {
      revoked['path:src/secret-billing.ts'] = true;
    }
    return revoked;
  }

  function hasAnyRevoke(revokedSet) {
    return Object.keys(revokedSet || {}).length > 0;
  }

  function filterPermittedSources(sources, revokedSet) {
    var list = sources || [];
    var permitted = [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s) continue;
      if (s.scopeKey && revokedSet[s.scopeKey]) continue;
      if (s.path && revokedSet['path:' + s.path]) continue;
      permitted.push(s);
    }
    return permitted;
  }

  function findFirstTarget(permittedSources, stale, data, oldHeadSha, newHeadSha) {
    for (var i = 0; i < permittedSources.length; i++) {
      var s = permittedSources[i];
      if (s.actionKind === 'code' && s.snippetKey && data.snippets[s.snippetKey]) {
        return {
          kind: 'code',
          path: s.path,
          line: s.line || data.snippets[s.snippetKey].citedLine,
          snippetKey: s.snippetKey,
          isOldSnapshot: Boolean(stale),
          oldHeadSha: oldHeadSha || '',
          newHeadSha: newHeadSha || '',
        };
      }
      if (s.actionKind === 'reload') return { kind: 'reload' };
      if (s.actionKind === 'scope') return { kind: 'scope' };
    }
    return null;
  }

  // Per-side epistemic rule (PLAN v2 Review Point 1 & AC6 fail-closed revocation):
  // - Only directBehaviorProof === true on the exact matching snapshot earns 'evidenced'.
  // - A green CI job ('ci_job_green') confirms job status ONLY and NEVER promotes a side to 'evidenced'.
  // - If all sources on a side are revoked, neutralize text/sourceLabel (0 canary leakage) and downgrade to 'missing_data'.
  // - If a side is partially revoked, rebuild text strictly from remaining permitted sources (never reuse raw side.text).
  function evaluateSideEpistemic(side, expectedSnapshot, revokedSet, lang, tr) {
    var rawSources = (side && side.sources) || [];
    var hadRawSources = rawSources.length > 0;
    var permitted = filterPermittedSources(rawSources, revokedSet);
    var fullyRevoked = hadRawSources && permitted.length === 0;
    var partiallyRevoked = hadRawSources && permitted.length > 0 && permitted.length < rawSources.length;
    var wasRevoked = fullyRevoked || partiallyRevoked;
    var sideKey = expectedSnapshot === 'base' ? 'before' : 'after';

    if (fullyRevoked) {
      return {
        text: tr && tr.revokedSideText ? tr.revokedSideText[sideKey] : '',
        epistemic: 'missing_data',
        sources: [],
        sourceLabel: tr && tr.revokedSideSourceLabel ? tr.revokedSideSourceLabel : '',
        wasRevoked: true,
        fullyRevoked: true,
        partiallyRevoked: false,
      };
    }

    var hasDirectProof = false;
    var hasStaticDiff = false;
    var labels = [];
    var rebuiltParts = [];

    for (var i = 0; i < permitted.length; i++) {
      var s = permitted[i];
      labels.push(localeText(s.label, lang));
      if (s.summaryText) {
        var st = localeText(s.summaryText, lang);
        if (st && rebuiltParts.indexOf(st) < 0) rebuiltParts.push(st);
      }
      if (s.directBehaviorProof === true && s.snapshot === expectedSnapshot) {
        hasDirectProof = true;
      } else if (s.kind === 'ast_diff') {
        hasStaticDiff = true;
      }
      // Note: kind === 'ci_job_green' intentionally does NOT set hasDirectProof.
    }

    var epistemic = 'missing_data';
    if (hasDirectProof) {
      epistemic = 'evidenced';
    } else if (hasStaticDiff) {
      epistemic = 'inference';
    }

    var text = localeText(side && side.text, lang);
    if (partiallyRevoked) {
      text =
        rebuiltParts.length > 0
          ? rebuiltParts.join(' · ')
          : tr && tr.rebuiltSideFromSources
            ? fmt(tr.rebuiltSideFromSources, { sources: labels.join(', ') })
            : labels.join(' · ');
    }

    return {
      text: text,
      epistemic: epistemic,
      sources: permitted,
      sourceLabel: labels.join(' · '),
      wasRevoked: wasRevoked,
      fullyRevoked: false,
      partiallyRevoked: partiallyRevoked,
    };
  }

  function buildRebuiltBehaviorTitle(allPermitted, target, tr, lang) {
    var segments = [];
    for (var i = 0; i < allPermitted.length; i++) {
      var s = allPermitted[i];
      if (s && s.titleSegment) {
        var seg = localeText(s.titleSegment, lang);
        if (seg && segments.indexOf(seg) < 0) segments.push(seg);
      }
    }
    if (segments.length > 0) return segments.join(' · ');
    if (target && target.path) {
      return fmt(tr.rebuiltBehaviorTitle, { ref: target.path + ':' + target.line });
    }
    return tr.rebuiltBehaviorTitleGeneric;
  }

  function computeBehaviorItem(raw, ctx) {
    var tr = ctx.data.i18n[ctx.lang];
    var stale = Boolean(ctx.scenario.headChanged && raw.fromOldHead);
    var before = evaluateSideEpistemic(raw.before, 'base', ctx.revokedSet, ctx.lang, tr);
    var after = evaluateSideEpistemic(raw.after, 'head', ctx.revokedSet, ctx.lang, tr);

    var statedReq = null;
    var reqWasFiltered = false;
    if (raw.statedReq) {
      var rawReqSources = raw.statedReq.sources || [];
      var reqPermitted = filterPermittedSources(rawReqSources, ctx.revokedSet);
      reqWasFiltered = rawReqSources.length > 0 && reqPermitted.length < rawReqSources.length;
      if (reqPermitted.length > 0) {
        var reqLabels = [];
        var reqParts = [];
        for (var r = 0; r < reqPermitted.length; r++) {
          reqLabels.push(localeText(reqPermitted[r].label, ctx.lang));
          if (reqPermitted[r].summaryText) {
            var rt = localeText(reqPermitted[r].summaryText, ctx.lang);
            if (rt && reqParts.indexOf(rt) < 0) reqParts.push(rt);
          }
        }
        var reqText = reqWasFiltered
          ? reqParts.length > 0
            ? reqParts.join(' · ')
            : fmt(tr.rebuiltSideFromSources, { sources: reqLabels.join(', ') })
          : localeText(raw.statedReq.text, ctx.lang);
        statedReq = {
          epistemic: 'stated_req',
          text: reqText,
          sources: reqPermitted,
          sourceLabel: reqLabels.join(' · '),
        };
      }
    }

    var hadAnyRawSources =
      (raw.before && raw.before.sources && raw.before.sources.length > 0) ||
      (raw.after && raw.after.sources && raw.after.sources.length > 0) ||
      (raw.statedReq && raw.statedReq.sources && raw.statedReq.sources.length > 0);

    var allPermitted = []
      .concat(before.sources)
      .concat(after.sources)
      .concat(statedReq ? statedReq.sources : []);

    // Drop completely if all sources were revoked (fail-closed, 0 canary leak).
    if (hadAnyRawSources && allPermitted.length === 0) {
      return { dropped: true, hiddenCountable: Boolean(raw.isHiddenCountable) };
    }

    // Overall epistemic: 'evidenced' ONLY when BOTH Before and After have direct snapshot proof.
    var overall = 'missing_data';
    if (before.epistemic === 'evidenced' && after.epistemic === 'evidenced') {
      overall = 'evidenced';
    } else if (before.epistemic === 'missing_data' || after.epistemic === 'missing_data') {
      overall = 'missing_data';
    } else {
      overall = 'inference';
    }

    var target = findFirstTarget(after.sources.concat(before.sources), stale, ctx.data, raw.oldHeadSha, raw.newHeadSha);
    var anySourceRevoked = before.wasRevoked || after.wasRevoked || reqWasFiltered;
    var title = anySourceRevoked
      ? buildRebuiltBehaviorTitle(allPermitted, target, tr, ctx.lang)
      : localeText(raw.title, ctx.lang);

    var hasPermittedCiJob = false;
    for (var ci = 0; ci < allPermitted.length; ci++) {
      if (allPermitted[ci].kind === 'ci_job_green') {
        hasPermittedCiJob = true;
        break;
      }
    }
    var ciJobNote = raw.ciJobNote && (!anySourceRevoked || hasPermittedCiJob) ? localeText(raw.ciJobNote, ctx.lang) : '';

    var canonicalKey = (target && target.path ? target.path : '') + '\u0000' + String(target && target.line ? target.line : 0) + '\u0000' + raw.id;

    return {
      dropped: false,
      item: {
        id: raw.id,
        kind: 'behavior',
        title: title,
        ciJobNote: ciJobNote,
        statedReq: statedReq,
        before: before,
        after: after,
        epistemic: overall,
        epistemicRank: EPISTEMIC_RANK[overall],
        priorityRank: raw.priorityRank,
        kindRank: raw.kindRank,
        canonicalKey: canonicalKey,
        stale: stale,
        oldHeadSha: raw.oldHeadSha || '',
        newHeadSha: raw.newHeadSha || '',
        sourcesCount: allPermitted.length,
        sourceWasFiltered: anySourceRevoked,
        sideRevoked: {
          before: before.fullyRevoked,
          after: after.fullyRevoked,
        },
        sourceLabel: allPermitted
          .map(function (s) {
            return localeText(s.label, ctx.lang);
          })
          .join(' · '),
        target: target,
      },
    };
  }

  // Flow chain preservation rule (PLAN v2 Review Point 2):
  // If A -> B -> C loses permission on B, NEVER fabricate A -> C unless (A, C) exists in permitted model.edges.
  function evaluateFlowChain(rawFlow, ctx) {
    var stale = Boolean(ctx.scenario.headChanged && rawFlow.fromOldHead);
    var permittedNodes = [];
    var permittedNodeMap = {};
    var origIndex = {};

    for (var i = 0; i < rawFlow.nodes.length; i++) {
      var n = rawFlow.nodes[i];
      origIndex[n.id] = i;
      if ((n.scopeKey && ctx.revokedSet[n.scopeKey]) || (n.path && ctx.revokedSet['path:' + n.path])) {
        continue;
      }
      permittedNodes.push(n);
      permittedNodeMap[n.id] = n;
    }

    if (permittedNodes.length === 0) {
      return { dropped: true, hiddenCountable: true };
    }

    var edgesOut = [];
    var adj = {};
    for (var e = 0; e < rawFlow.edges.length; e++) {
      var edge = rawFlow.edges[e];
      if (edge.onlyWhenControlDirectAC && !ctx.state.directEdgeAC) continue;
      if (edge.scopeKey && ctx.revokedSet[edge.scopeKey]) continue;
      if (!permittedNodeMap[edge.from] || !permittedNodeMap[edge.to]) continue;
      edgesOut.push({ from: edge.from, to: edge.to, label: edge.label });
      adj[edge.from + '->' + edge.to] = true;
    }

    // Build contiguous valid segments using permitted real edges only.
    var segments = [];
    var currentSeg = [permittedNodes[0]];
    for (var k = 1; k < permittedNodes.length; k++) {
      var prev = permittedNodes[k - 1];
      var curr = permittedNodes[k];
      if (adj[prev.id + '->' + curr.id]) {
        currentSeg.push(curr);
      } else {
        segments.push(currentSeg);
        currentSeg = [curr];
      }
    }
    segments.push(currentSeg);

    var chainInterrupted = segments.length > 1;
    var epistemic = chainInterrupted ? 'missing_data' : 'inference';
    var firstNode = permittedNodes[0];
    var target =
      firstNode && firstNode.snippetKey && ctx.data.snippets[firstNode.snippetKey]
        ? {
            kind: 'code',
            path: firstNode.path,
            line: firstNode.line,
            snippetKey: firstNode.snippetKey,
            isOldSnapshot: stale,
            oldHeadSha: rawFlow.oldHeadSha || '',
            newHeadSha: rawFlow.newHeadSha || '',
          }
        : null;

    var sourceLabels = permittedNodes.map(function (nd) {
      return nd.path + ':' + nd.line;
    });
    for (var m = 0; m < edgesOut.length; m++) sourceLabels.push(edgesOut[m].label);

    return {
      dropped: false,
      item: {
        id: rawFlow.id,
        kind: 'flow',
        title: localeText(rawFlow.title, ctx.lang),
        reason: localeText(rawFlow.reason, ctx.lang),
        epistemic: epistemic,
        epistemicRank: EPISTEMIC_RANK[epistemic],
        priorityRank: rawFlow.priorityRank,
        kindRank: rawFlow.kindRank,
        canonicalKey: (firstNode.path || '') + '\u0000' + String(firstNode.line || 0) + '\u0000' + rawFlow.id,
        stale: stale,
        nodes: permittedNodes.map(function (nd) {
          return { id: nd.id, label: nd.label, path: nd.path, line: nd.line };
        }),
        segments: segments.map(function (seg) {
          return seg.map(function (nd) {
            return { id: nd.id, label: nd.label, path: nd.path, line: nd.line };
          });
        }),
        edgesOut: edgesOut,
        chainInterrupted: chainInterrupted,
        sourcesCount: permittedNodes.length + edgesOut.length,
        sourceLabel: sourceLabels.join(' · '),
        target: target,
      },
    };
  }

  function computeQuestionItem(raw, ctx) {
    var permitted = filterPermittedSources(raw.sources, ctx.revokedSet);
    if (permitted.length === 0) {
      return { dropped: true, hiddenCountable: false };
    }

    var stale = Boolean(ctx.scenario.headChanged && raw.fromOldHead);
    var filtered = permitted.length < (raw.sources || []).length;
    var title = localeText(raw.title, ctx.lang);
    var verifyText = localeText(raw.verifyText, ctx.lang);
    var epistemic = raw.epistemic;
    var priorityRank = raw.priorityRank;
    var isConflict = Boolean(raw.isConflict);

    if (filtered && raw.requiresBothSourcesForConflict && permitted.length < 2) {
      isConflict = false;
      if (raw.downgradeOnSingleSource) {
        title = localeText(raw.downgradeOnSingleSource.title, ctx.lang);
        verifyText = localeText(raw.downgradeOnSingleSource.verifyText, ctx.lang);
        epistemic = raw.downgradeOnSingleSource.epistemic;
        priorityRank = raw.downgradeOnSingleSource.priorityRank;
      } else {
        epistemic = 'inference';
      }
    }

    var target = findFirstTarget(permitted, stale, ctx.data, raw.oldHeadSha, raw.newHeadSha);
    var labels = permitted.map(function (s) {
      return localeText(s.label, ctx.lang);
    });

    return {
      dropped: false,
      item: {
        id: raw.id,
        kind: 'question',
        title: title,
        verifyText: verifyText,
        isConflict: isConflict,
        epistemic: epistemic,
        epistemicRank: EPISTEMIC_RANK[epistemic],
        priorityRank: priorityRank,
        kindRank: raw.kindRank,
        canonicalKey: (target && target.path ? target.path : '') + '\u0000' + String(target && target.line ? target.line : 0) + '\u0000' + raw.id,
        stale: stale,
        sourcesCount: permitted.length,
        sourceLabel: labels.join(' · '),
        target: target,
      },
    };
  }

  function computeSummary(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-blocker'];

    if (scenario.fullRevoke) {
      var nHidden = scenario.hiddenConfirmedBlockers || 0;
      var neutral = {
        id: 'sum-neutral-revoked',
        kind: 'neutral',
        title: tr.neutralRevokedTitle,
        verifyText: tr.neutralRevokedSub + (nHidden > 0 ? ' ' + fmt(tr.neutralRevokedCount, { n: nHidden }) : ''),
        epistemic: 'missing_data',
        epistemicRank: EPISTEMIC_RANK.missing_data,
        priorityRank: 0,
        kindRank: 0,
        canonicalKey: '\u00000\u0000neutral',
        stale: false,
        sourcesCount: 0,
        sourceLabel: scenario.fullRevoke,
        target: null,
      };
      return {
        scenarioId: scenario.id,
        fullRevoked: true,
        neutralCard: neutral,
        behaviors: [],
        flows: [],
        questions: [],
        counts: { stated: 0, evidenced: 0, inference: 0, missing: 1, stale: 0, conflicts: 0 },
        zeroSignalsButIncomplete: false,
        neutralHiddenCount: nHidden,
      };
    }

    var revokedSet = buildRevokedSet(state, scenario);
    var ctx = { state: state, scenario: scenario, revokedSet: revokedSet, lang: lang, data: d };
    var behaviors = [];
    var flows = [];
    var questions = [];
    var neutralHiddenCount = 0;

    for (var i = 0; i < (scenario.behaviors || []).length; i++) {
      var br = computeBehaviorItem(scenario.behaviors[i], ctx);
      if (br.dropped) {
        if (br.hiddenCountable) neutralHiddenCount += 1;
        continue;
      }
      behaviors.push(br.item);
    }

    for (var f = 0; f < (scenario.flows || []).length; f++) {
      var fr = evaluateFlowChain(scenario.flows[f], ctx);
      if (fr.dropped) {
        if (fr.hiddenCountable) neutralHiddenCount += 1;
        continue;
      }
      flows.push(fr.item);
    }

    for (var q = 0; q < (scenario.questions || []).length; q++) {
      var qr = computeQuestionItem(scenario.questions[q], ctx);
      if (qr.dropped) continue;
      questions.push(qr.item);
    }

    behaviors.sort(compareSummaryItems);
    flows.sort(compareSummaryItems);
    questions.sort(compareSummaryItems);

    var counts = { stated: 0, evidenced: 0, inference: 0, missing: 0, stale: 0, conflicts: 0 };
    var all = behaviors.concat(flows).concat(questions);
    for (var c = 0; c < all.length; c++) {
      var it = all[c];
      if (it.kind === 'behavior' && it.statedReq) counts.stated += 1;
      if (it.kind === 'question' && it.isConflict) counts.conflicts += 1;
      if (it.stale) {
        counts.stale += 1;
      } else if (it.epistemic === 'evidenced') {
        counts.evidenced += 1;
      } else if (it.epistemic === 'missing_data') {
        counts.missing += 1;
      } else if (it.epistemic === 'inference') {
        counts.inference += 1;
      }
    }

    var zeroSignalsButIncomplete =
      !scenario.headChanged &&
      behaviors.length === 0 &&
      flows.length === 0 &&
      questions.length === 0 &&
      scenario.adviceStatus !== 'ready';

    return {
      scenarioId: scenario.id,
      fullRevoked: false,
      neutralCard: null,
      behaviors: behaviors,
      flows: flows,
      questions: questions,
      counts: counts,
      zeroSignalsButIncomplete: zeroSignalsButIncomplete,
      neutralHiddenCount: neutralHiddenCount,
    };
  }

  function computeOverview(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-blocker'];

    if (scenario.fullRevoke) {
      var nh = scenario.hiddenConfirmedBlockers || 0;
      var card = {
        id: 'ro-neutral-revoked',
        title: tr.neutralRevokedTitle,
        reason: tr.neutralRevokedSub + (nh > 0 ? ' ' + fmt(tr.neutralRevokedCount, { n: nh }) : ''),
        epistemic: 'missing_data',
        priorityRank: 0,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        kindRank: 0,
        canonicalKey: '\u00000\u0000ro-neutral',
        stale: false,
        sourceLabel: scenario.fullRevoke,
        target: null,
      };
      return {
        scenarioId: scenario.id,
        prLabel: scenario.prLabel,
        headSha: scenario.headSha,
        filesChanged: scenario.filesChanged,
        headChanged: false,
        fullRevoked: true,
        items: [card],
        top5: [card],
        blockers: [],
        risks: [],
        missingItems: [card],
        remainingItems: [],
        totalBlockers: 0,
        shownBlockersInTop5: 0,
        overflowBlockersCount: 0,
        neutralRevokedBlockers: nh,
        counts: { evidence: 0, missingData: 1, inference: 0, stale: 0, blockers: 0, risks: 0, remaining: 0, all: 1 },
        zeroRisksButIncomplete: false,
        approveLocked: true,
        approveLockReason: tr.approveLockReasons.revoked,
      };
    }

    var revokedSet = buildRevokedSet(state, scenario);
    var built = [];
    var neutralRevokedBlockers = 0;

    for (var i = 0; i < (scenario.riskItems || []).length; i++) {
      var raw = scenario.riskItems[i];
      var permitted = filterPermittedSources(raw.sources, revokedSet);
      if (permitted.length === 0) {
        if (raw.isHumanConfirmedBlocker) neutralRevokedBlockers += 1;
        continue;
      }
      var filtered = permitted.length < (raw.sources || []).length;
      var title = filtered && raw.rebuiltTitleOnSourceFilter ? localeText(raw.rebuiltTitleOnSourceFilter, lang) : localeText(raw.title, lang);
      var reason = filtered && raw.rebuiltReasonOnSourceFilter ? localeText(raw.rebuiltReasonOnSourceFilter, lang) : localeText(raw.reason, lang);
      var stale = Boolean(scenario.headChanged && raw.fromOldHead);
      var target = findFirstTarget(permitted, stale, d, raw.oldHeadSha, raw.newHeadSha);
      var labels = permitted.map(function (s) {
        return localeText(s.label, lang);
      });
      built.push({
        id: raw.id,
        title: title,
        reason: reason,
        epistemic: raw.epistemic,
        priorityRank: raw.priorityRank,
        epistemicRank: EPISTEMIC_RANK[raw.epistemic],
        kindRank: raw.categoryRank || 0,
        canonicalKey: (target && target.path ? target.path : '') + '\u0000' + String(target && target.line ? target.line : 0) + '\u0000' + raw.id,
        stale: stale,
        sourceLabel: labels.join(' · '),
        target: target,
      });
    }

    built.sort(compareSummaryItems);

    var counts = { evidence: 0, missingData: 0, inference: 0, stale: 0, blockers: 0, risks: 0, remaining: 0, all: built.length };
    var blockers = [];
    var risks = [];
    var missingItems = [];
    var remainingItems = [];

    for (var j = 0; j < built.length; j++) {
      var it = built[j];
      if (it.stale) counts.stale += 1;
      else if (it.epistemic === 'evidence') counts.evidence += 1;
      else if (it.epistemic === 'missing_data') counts.missingData += 1;
      else if (it.epistemic === 'inference') counts.inference += 1;

      if (!it.stale && it.priorityRank === 0 && it.epistemic !== 'missing_data') blockers.push(it);
      if (!it.stale && it.priorityRank <= 1 && it.epistemic !== 'missing_data') risks.push(it);
      if (it.epistemic === 'missing_data') missingItems.push(it);
      if (it.priorityRank === 3) remainingItems.push(it);
    }

    counts.blockers = blockers.length;
    counts.risks = risks.length;
    counts.remaining = remainingItems.length;

    var top5 = built.slice(0, 5);
    var shownBlockersInTop5 = 0;
    for (var t = 0; t < top5.length; t++) {
      if (!top5[t].stale && top5[t].priorityRank === 0 && top5[t].epistemic !== 'missing_data') shownBlockersInTop5 += 1;
    }

    var overflowBlockersCount = Math.max(0, blockers.length - shownBlockersInTop5);
    var zeroRisksButIncomplete =
      !scenario.headChanged && blockers.length === 0 && risks.length === 0 && (counts.missingData > 0 || scenario.adviceStatus !== 'ready');

    var approveLocked =
      blockers.length > 0 || counts.missingData > 0 || counts.stale > 0 || scenario.headChanged || hasAnyRevoke(revokedSet) || scenario.adviceStatus !== 'ready';

    var approveLockReason = '';
    if (scenario.headChanged) approveLockReason = tr.approveLockReasons.headChanged;
    else if (hasAnyRevoke(revokedSet)) approveLockReason = tr.approveLockReasons.revoked;
    else if (blockers.length > 0) approveLockReason = tr.approveLockReasons.blockers;
    else if (counts.missingData > 0 || scenario.adviceStatus !== 'ready') approveLockReason = tr.approveLockReasons.missing;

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
      neutralRevokedBlockers: neutralRevokedBlockers,
      counts: counts,
      zeroRisksButIncomplete: zeroRisksButIncomplete,
      approveLocked: approveLocked,
      approveLockReason: approveLockReason,
    };
  }

  function getVisibleSummaryItems(summary, tab, expanded) {
    if (!summary || summary.fullRevoked) return summary && summary.neutralCard ? [summary.neutralCard] : [];
    var list = tab === 'flows' ? summary.flows : tab === 'questions' ? summary.questions : summary.behaviors;
    return expanded ? list : list.slice(0, 2);
  }

  function getVisibleRiskItems(overview, tab) {
    if (!overview) return [];
    if (tab === 'blockers') return overview.blockers;
    if (tab === 'risks') return overview.risks;
    if (tab === 'missing') return overview.missingItems;
    if (tab === 'remaining') return overview.remainingItems;
    if (tab === 'all') return overview.items;
    return overview.top5;
  }

  function renderBadge(epistemic, stale, tr) {
    if (stale) return '<span class="badge badge-stale">' + esc(tr.badges.stale) + '</span>';
    if (epistemic === 'stated_req') return '<span class="badge badge-stated">' + esc(tr.badges.stated_req) + '</span>';
    if (epistemic === 'evidenced') return '<span class="badge badge-evidence">' + esc(tr.badges.evidenced) + '</span>';
    if (epistemic === 'evidence') return '<span class="badge badge-evidence">' + esc(tr.badges.evidence) + '</span>';
    if (epistemic === 'missing_data') return '<span class="badge badge-missing">' + esc(tr.badges.missing_data) + '</span>';
    return '<span class="badge badge-inference">' + esc(tr.badges.inference) + '</span>';
  }

  function renderActionBtn(item, tr, sourceTag) {
    var tg = item.target;
    if (!tg) return '';
    if (tg.kind === 'reload') {
      return '<button type="button" class="btn btn-strong btn-tiny" data-action="reload-latest">' + esc(tr.actions.reloadLatest) + '</button>';
    }
    if (tg.kind === 'scope') {
      return '<button type="button" class="btn btn-tiny" data-action="open-scope">' + esc(tr.actions.viewScope) + '</button>';
    }
    if (tg.kind === 'code') {
      var label = tg.isOldSnapshot ? tr.actions.viewOldSnapshot : tr.actions.viewCode;
      return (
        '<button type="button" class="btn ' +
        (tg.isOldSnapshot ? '' : 'btn-strong ') +
        'btn-tiny" data-action="open-code" data-id="' +
        esc(item.id) +
        '" data-source="' +
        esc(sourceTag || 'item') +
        '">' +
        esc(label) +
        '</button>'
      );
    }
    return '';
  }

  function renderBehaviorCard(item, tr, activeCodeId) {
    var epCls = item.stale ? 'is-stale' : 'ep-' + item.epistemic;
    var actCls = activeCodeId === item.id ? ' is-active-code' : '';
    var statedHtml = item.statedReq
      ? '<div class="stated-req-box">' +
        renderBadge('stated_req', false, tr) +
        '<span><strong>' +
        esc(tr.labels.statedReq) +
        ':</strong> ' +
        esc(item.statedReq.text) +
        ' (' +
        esc(item.statedReq.sourceLabel) +
        ')</span></div>'
      : '';
    var ciNoteHtml = item.ciJobNote ? '<div class="ci-note-box">' + esc(item.ciJobNote) + '</div>' : '';

    return (
      '<article class="risk-item ' +
      epCls +
      actCls +
      '" data-sum-id="' +
      esc(item.id) +
      '" data-epistemic="' +
      esc(item.stale ? 'stale' : item.epistemic) +
      '">' +
      '<div class="item-main">' +
      '<div class="item-top-row">' +
      renderBadge(item.epistemic, item.stale, tr) +
      '<span class="priority-tag">P' +
      item.priorityRank +
      '</span>' +
      '</div>' +
      '<h3 class="item-title">' +
      esc(item.title) +
      '</h3>' +
      statedHtml +
      ciNoteHtml +
      '<div class="ba-grid">' +
      '<div class="ba-box ' +
      (item.stale ? 'is-stale' : 'ep-' + item.before.epistemic) +
      '">' +
      '<div class="ba-head"><span class="ba-label">' +
      esc(tr.labels.before) +
      '</span>' +
      renderBadge(item.before.epistemic, item.stale, tr) +
      '</div>' +
      '<div class="ba-text">' +
      esc(item.before.text) +
      '</div>' +
      '<div class="ba-src">' +
      esc(item.before.sourceLabel || '—') +
      '</div>' +
      '</div>' +
      '<div class="ba-box ' +
      (item.stale ? 'is-stale' : 'ep-' + item.after.epistemic) +
      '">' +
      '<div class="ba-head"><span class="ba-label">' +
      esc(tr.labels.after) +
      '</span>' +
      renderBadge(item.after.epistemic, item.stale, tr) +
      '</div>' +
      '<div class="ba-text">' +
      esc(item.after.text) +
      '</div>' +
      '<div class="ba-src">' +
      esc(item.after.sourceLabel || '—') +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="item-actions">' +
      renderActionBtn(item, tr, 'summary') +
      '</div>' +
      '</article>'
    );
  }

  function renderFlowCard(item, tr, activeCodeId) {
    var epCls = item.stale ? 'is-stale' : 'ep-' + item.epistemic;
    var actCls = activeCodeId === item.id ? ' is-active-code' : '';
    var segHtml = [];
    for (var s = 0; s < item.segments.length; s++) {
      var seg = item.segments[s];
      var parts = [];
      for (var n = 0; n < seg.length; n++) {
        parts.push('<span class="flow-node">' + esc(seg[n].label) + '</span>');
      }
      segHtml.push(parts.join('<span class="flow-arrow" aria-hidden="true">→</span>'));
    }
    var chainHtml = segHtml.join('<span class="flow-gap">' + esc(tr.badges.interrupted) + '</span>');
    var edgeLabels = item.edgesOut.length
      ? item.edgesOut
          .map(function (e) {
            return e.from + '→' + e.to;
          })
          .join(', ')
      : '—';

    return (
      '<article class="risk-item ' +
      epCls +
      actCls +
      '" data-sum-id="' +
      esc(item.id) +
      '" data-epistemic="' +
      esc(item.stale ? 'stale' : item.epistemic) +
      '">' +
      '<div class="item-main">' +
      '<div class="item-top-row">' +
      renderBadge(item.epistemic, item.stale, tr) +
      (item.chainInterrupted ? '<span class="badge badge-interrupted">' + esc(tr.badges.interrupted) + '</span>' : '') +
      '<span class="priority-tag">P' +
      item.priorityRank +
      '</span>' +
      '</div>' +
      '<h3 class="item-title">' +
      esc(item.title) +
      '</h3>' +
      '<p class="item-reason">' +
      esc(item.reason) +
      '</p>' +
      '<div class="flow-chain" aria-label="' +
      esc(tr.labels.flowChain) +
      '">' +
      chainHtml +
      '</div>' +
      '<div class="item-meta-line"><span><strong>' +
      esc(tr.labels.edges) +
      '</strong> ' +
      esc(edgeLabels) +
      '</span><span><strong>' +
      esc(tr.labels.source) +
      '</strong> ' +
      esc(item.sourceLabel) +
      '</span></div>' +
      '</div>' +
      '<div class="item-actions">' +
      renderActionBtn(item, tr, 'summary') +
      '</div>' +
      '</article>'
    );
  }

  function renderQuestionCard(item, tr, activeCodeId) {
    var epCls = item.stale ? 'is-stale' : 'ep-' + item.epistemic;
    var actCls = activeCodeId === item.id ? ' is-active-code' : '';
    return (
      '<article class="risk-item ' +
      epCls +
      actCls +
      '" data-sum-id="' +
      esc(item.id) +
      '" data-epistemic="' +
      esc(item.stale ? 'stale' : item.epistemic) +
      '">' +
      '<div class="item-main">' +
      '<div class="item-top-row">' +
      renderBadge(item.epistemic, item.stale, tr) +
      '<span class="priority-tag">P' +
      item.priorityRank +
      '</span>' +
      '</div>' +
      '<h3 class="item-title">' +
      esc(item.title) +
      '</h3>' +
      '<p class="item-reason"><strong>' +
      esc(tr.labels.verify) +
      '</strong> ' +
      esc(item.verifyText) +
      '</p>' +
      '<div class="item-meta-line"><span><strong>' +
      esc(tr.labels.source) +
      '</strong> ' +
      esc(item.sourceLabel) +
      '</span></div>' +
      '</div>' +
      '<div class="item-actions">' +
      renderActionBtn(item, tr, 'summary') +
      '</div>' +
      '</article>'
    );
  }

  function renderRiskCard(item, tr, activeCodeId) {
    var epCls = item.stale ? 'is-stale' : 'ep-' + item.epistemic;
    var actCls = activeCodeId === item.id ? ' is-active-code' : '';
    return (
      '<article class="risk-item ' +
      epCls +
      actCls +
      '" data-item-id="' +
      esc(item.id) +
      '" data-epistemic="' +
      esc(item.stale ? 'stale' : item.epistemic) +
      '">' +
      '<div class="item-main">' +
      '<div class="item-top-row">' +
      renderBadge(item.epistemic, item.stale, tr) +
      '<span class="priority-tag">P' +
      item.priorityRank +
      '</span>' +
      '</div>' +
      '<h3 class="item-title">' +
      esc(item.title) +
      '</h3>' +
      '<p class="item-reason"><strong>' +
      esc(tr.labels.why) +
      '</strong> ' +
      esc(item.reason) +
      '</p>' +
      '<div class="item-meta-line"><span><strong>' +
      esc(tr.labels.source) +
      '</strong> ' +
      esc(item.sourceLabel) +
      '</span></div>' +
      '</div>' +
      '<div class="item-actions">' +
      renderActionBtn(item, tr, 'risk') +
      '</div>' +
      '</article>'
    );
  }

  function findActiveCodeItem(summary, overview, activeCodeRef) {
    if (!activeCodeRef || !activeCodeRef.itemId) return null;
    var id = activeCodeRef.itemId;
    var pools = []
      .concat(overview.items || [])
      .concat(summary.behaviors || [])
      .concat(summary.flows || [])
      .concat(summary.questions || []);
    for (var i = 0; i < pools.length; i++) {
      if (pools[i].id === id && pools[i].target && pools[i].target.kind === 'code') return pools[i];
    }
    return null;
  }

  function renderInspector(item, tr, data) {
    var tg = item.target;
    var snip = data.snippets[tg.snippetKey];
    if (!snip) return '';
    var oldBanner = tg.isOldSnapshot
      ? '<div class="inspector-old-banner" role="alert">' +
        esc(fmt(tr.oldSnapshotBanner, { oldSha: tg.oldHeadSha || 'old', newSha: tg.newHeadSha || 'latest' })) +
        '</div>'
      : '';
    var linesHtml = [];
    for (var i = 0; i < snip.lines.length; i++) {
      var ln = snip.startLine + i;
      var cited = ln === tg.line;
      linesHtml.push(
        '<div class="code-line' +
          (cited ? ' cited' : '') +
          ' line"><span class="ln">' +
          ln +
          '</span><span class="src">' +
          esc(snip.lines[i]) +
          '</span></div>',
      );
    }
    return (
      '<aside class="inspector-card" id="code-inspector" aria-label="Code inspector">' +
      '<div class="inspector-head">' +
      '<div class="inspector-file">' +
      esc(tg.path + ':' + tg.line) +
      '</div>' +
      '<button type="button" class="btn btn-tiny" id="close-code-btn" data-action="close-code">' +
      esc(tr.actions.backEsc) +
      '</button>' +
      '</div>' +
      oldBanner +
      '<div class="code-view">' +
      linesHtml.join('') +
      '</div>' +
      '<div class="inspector-foot"><span>' +
      esc(item.title) +
      '</span><span>' +
      esc(tr.inspectorFooter) +
      '</span></div>' +
      '</aside>'
    );
  }

  function renderApp(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-blocker'];
    var summary = computeSummary(state, d);
    var overview = computeOverview(state, d);
    var activeCodeItem = findActiveCodeItem(summary, overview, state.activeCodeRef);
    var activeCodeId = activeCodeItem ? activeCodeItem.id : null;

    var groupBtns = '';
    var currentGroup = d.scenarioGroups[0];
    for (var g = 0; g < d.scenarioGroups.length; g++) {
      if (d.scenarioGroups[g].items.indexOf(scenario.id) >= 0) currentGroup = d.scenarioGroups[g];
    }
    for (var g2 = 0; g2 < d.scenarioGroups.length; g2++) {
      var grp = d.scenarioGroups[g2];
      var isAct = grp.id === currentGroup.id;
      groupBtns +=
        '<button type="button" class="scenario-btn' +
        (isAct ? ' active' : '') +
        '" data-action="set-scenario" data-scenario="' +
        esc(grp.items[0]) +
        '">' +
        esc(localeText(grp.label, lang)) +
        '</button>';
    }

    var subBtns = '';
    for (var sb = 0; sb < currentGroup.items.length; sb++) {
      var sid = currentGroup.items[sb];
      subBtns +=
        '<button type="button" class="sub-btn' +
        (sid === scenario.id ? ' active' : '') +
        '" data-action="set-scenario" data-scenario="' +
        esc(sid) +
        '">' +
        esc(tr.scenarioButtons[sid]) +
        '</button>';
    }

    var revokeToggles = '';
    if (scenario.id === 'edge-partial-revoke') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-issue"' +
        (state.revokeIssue ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeIssue) +
        '</label>' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-vault"' +
        (state.revokeVault ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeVault) +
        '</label>' +
        '<label class="revoke-check is-control"><input type="checkbox" data-action="toggle-direct-edge-ac"' +
        (state.directEdgeAC ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.directEdgeAC) +
        '</label>' +
        '</div>';
    } else if (scenario.id === 'edge-head-changed') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="revoke-check"><input type="checkbox" data-action="toggle-revoke-old-path"' +
        (state.revokeOldPath ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeOldPath) +
        '</label>' +
        '</div>';
    }

    // Blocker pinned bar inside #business-summary (visible above fold on 375x812!)
    var topBlocker = overview.blockers.length > 0 ? overview.blockers[0] : null;
    var blockerBarHtml = '';
    if (overview.totalBlockers > 0 && topBlocker) {
      blockerBarHtml =
        '<div class="bsum-blocker-bar" id="bsum-blocker-bar" role="alert">' +
        '<div class="bsum-blocker-bar-main">' +
        '<div class="bsum-blocker-bar-title">' +
        esc(fmt(tr.blockerBarTitle, { k: overview.totalBlockers })) +
        '</div>' +
        '<div class="bsum-blocker-bar-sub">' +
        esc(tr.blockerBarSub) +
        '</div>' +
        '</div>' +
        '<div class="bsum-blocker-bar-actions">' +
        '<button type="button" class="btn btn-strong btn-tiny" id="bsum-view-top-blocker" data-action="open-code" data-id="' +
        esc(topBlocker.id) +
        '" data-source="blocker-bar">' +
        esc(tr.viewTopBlocker) +
        '</button>' +
        '<button type="button" class="btn btn-tiny" id="bsum-jump-blockers" data-action="show-all-blockers">' +
        esc(fmt(tr.jumpToBlockers, { k: overview.totalBlockers })) +
        '</button>' +
        '</div>' +
        '</div>';
    }

    var sumBodyHtml = '';
    if (!state.sumCollapsed) {
      if (summary.fullRevoked) {
        sumBodyHtml = '<div class="item-list" id="bsum-item-list">' + renderQuestionCard(summary.neutralCard, tr, null) + '</div>';
      } else {
        var oneLine =
          '<div class="bsum-oneline" id="bsum-oneline">' +
          esc(
            fmt(tr.oneLineSummary, {
              b: summary.behaviors.length,
              f: summary.flows.length,
              q: summary.questions.length,
              cf: summary.counts.conflicts,
            }),
          ) +
          '</div>';
        var sumTabDefs = [
          ['behavior', fmt(tr.sumTabs.behavior, { n: summary.behaviors.length })],
          ['flows', fmt(tr.sumTabs.flows, { n: summary.flows.length })],
          ['questions', fmt(tr.sumTabs.questions, { n: summary.questions.length })],
        ];
        var sumTabsHtml = '';
        for (var st = 0; st < sumTabDefs.length; st++) {
          sumTabsHtml +=
            '<button type="button" role="tab" aria-selected="' +
            (state.sumTab === sumTabDefs[st][0] ? 'true' : 'false') +
            '" class="tab-btn' +
            (state.sumTab === sumTabDefs[st][0] ? ' active' : '') +
            '" data-action="set-sum-tab" data-tab="' +
            sumTabDefs[st][0] +
            '">' +
            esc(sumTabDefs[st][1]) +
            '</button>';
        }

        var sumZeroBanner = summary.zeroSignalsButIncomplete
          ? '<div class="status-banner missing-not-safe" id="bsum-zero-incomplete-banner" role="status">' +
            '<div class="status-banner-body"><div class="status-banner-title">' +
            esc(tr.zeroIncompleteTitle) +
            '</div><div class="status-banner-sub">' +
            esc(tr.zeroIncompleteSub) +
            '</div></div></div>'
          : '';

        var sumNeutralBanner =
          summary.neutralHiddenCount > 0
            ? '<div class="status-banner neutral-revoked" id="bsum-neutral-hidden" role="status">' +
              '<div class="status-banner-body"><div class="status-banner-title">' +
              esc(fmt(tr.neutralRevokedCount, { n: summary.neutralHiddenCount })) +
              '</div></div></div>'
            : '';

        var activeGroupList =
          state.sumTab === 'flows' ? summary.flows : state.sumTab === 'questions' ? summary.questions : summary.behaviors;
        var visSumItems = getVisibleSummaryItems(summary, state.sumTab, state.sumExpanded);
        var sumListHtml = '';
        if (visSumItems.length === 0) {
          sumListHtml = '<p style="color:#5e667b;font-size:0.8rem;">' + esc(tr.emptyTab) + '</p>';
        } else {
          for (var vi = 0; vi < visSumItems.length; vi++) {
            var sit = visSumItems[vi];
            if (sit.kind === 'behavior') sumListHtml += renderBehaviorCard(sit, tr, activeCodeId);
            else if (sit.kind === 'flow') sumListHtml += renderFlowCard(sit, tr, activeCodeId);
            else sumListHtml += renderQuestionCard(sit, tr, activeCodeId);
          }
        }

        var sumExpandBtn =
          activeGroupList.length > 2
            ? '<div class="remaining-footer"><span>' +
              visSumItems.length +
              '/' +
              activeGroupList.length +
              '</span><button type="button" class="btn btn-tiny" id="bsum-expand-btn" data-action="toggle-sum-expand">' +
              esc(state.sumExpanded ? tr.actions.showTop2 : fmt(tr.actions.showAll, { n: activeGroupList.length })) +
              '</button></div>'
            : '';

        sumBodyHtml =
          oneLine +
          '<div class="filter-tabs" role="tablist" id="bsum-tabs">' +
          sumTabsHtml +
          '</div>' +
          sumZeroBanner +
          sumNeutralBanner +
          '<div class="item-list" id="bsum-item-list">' +
          sumListHtml +
          '</div>' +
          sumExpandBtn;
      }
    }

    var sumCountsHtml =
      '<div class="epistemic-counts" aria-label="Business summary counts">' +
      '<span class="badge badge-stated">' +
      esc(tr.countLabels.stated) +
      ': ' +
      summary.counts.stated +
      '</span>' +
      '<span class="badge badge-evidence">' +
      esc(tr.countLabels.evidenced) +
      ': ' +
      summary.counts.evidenced +
      '</span>' +
      '<span class="badge badge-inference">' +
      esc(tr.countLabels.inference) +
      ': ' +
      summary.counts.inference +
      '</span>' +
      '<span class="badge badge-missing">' +
      esc(tr.countLabels.missing) +
      ': ' +
      summary.counts.missing +
      '</span>' +
      (summary.counts.stale > 0
        ? '<span class="badge badge-stale">' + esc(tr.countLabels.stale) + ': ' + summary.counts.stale + '</span>'
        : '') +
      '</div>';

    var bsumSection =
      '<section class="card bsum-card" id="business-summary">' +
      '<div class="overview-header">' +
      '<div class="overview-title-block"><h1>' +
      esc(tr.summaryTitle) +
      '</h1><div class="overview-sub">' +
      esc(tr.summarySub) +
      '</div></div>' +
      '<div class="header-right">' +
      sumCountsHtml +
      '<button type="button" class="btn btn-tiny" id="bsum-collapse-btn" data-action="toggle-sum-collapse">' +
      esc(state.sumCollapsed ? tr.expandBtn : tr.collapseBtn) +
      '</button>' +
      '</div>' +
      '</div>' +
      blockerBarHtml +
      sumBodyHtml +
      '</section>';

    // DF-701 #risk-overview preserved below #business-summary
    var riskTabDefs = [
      ['priority', tr.riskTabs.priority],
      ['blockers', fmt(tr.riskTabs.blockers, { n: overview.counts.blockers })],
      ['risks', fmt(tr.riskTabs.risks, { n: overview.counts.risks })],
      ['missing', fmt(tr.riskTabs.missing, { n: overview.counts.missingData })],
      ['remaining', fmt(tr.riskTabs.remaining, { n: overview.counts.remaining })],
      ['all', fmt(tr.riskTabs.all, { n: overview.counts.all })],
    ];
    var riskTabsHtml = '';
    for (var rt = 0; rt < riskTabDefs.length; rt++) {
      riskTabsHtml +=
        '<button type="button" role="tab" aria-selected="' +
        (state.riskTab === riskTabDefs[rt][0] ? 'true' : 'false') +
        '" class="tab-btn' +
        (state.riskTab === riskTabDefs[rt][0] ? ' active' : '') +
        '" data-action="set-risk-tab" data-tab="' +
        riskTabDefs[rt][0] +
        '">' +
        esc(riskTabDefs[rt][1]) +
        '</button>';
    }

    var roZeroBanner = overview.zeroRisksButIncomplete
      ? '<div class="status-banner missing-not-safe" id="ro-zero-incomplete-banner" role="status">' +
        '<div class="status-banner-body"><div class="status-banner-title">' +
        esc(tr.zeroIncompleteTitle) +
        '</div><div class="status-banner-sub">' +
        esc(tr.zeroIncompleteSub) +
        '</div></div></div>'
      : '';

    var roNeutralBanner =
      !overview.fullRevoked && overview.neutralRevokedBlockers > 0
        ? '<div class="status-banner neutral-revoked" id="ro-neutral-revoked" role="status">' +
          '<div class="status-banner-body"><div class="status-banner-title">' +
          esc(fmt(tr.neutralRevokedCount, { n: overview.neutralRevokedBlockers })) +
          '</div></div></div>'
        : '';

    var visRiskItems = getVisibleRiskItems(overview, state.riskTab);
    var riskListHtml = '';
    for (var ri = 0; ri < visRiskItems.length; ri++) riskListHtml += renderRiskCard(visRiskItems[ri], tr, activeCodeId);

    var overflowBanner =
      state.riskTab === 'priority' && overview.overflowBlockersCount > 0
        ? '<div class="status-banner overflow-blockers" id="risk-overflow-banner" role="alert">' +
          '<div class="status-banner-body"><div class="status-banner-title">' +
          esc(fmt(tr.overflowTitle, { m: overview.overflowBlockersCount })) +
          '</div><div class="status-banner-sub">' +
          esc(fmt(tr.overflowSub, { shown: overview.shownBlockersInTop5, total: overview.totalBlockers })) +
          '</div></div>' +
          '<button type="button" class="btn btn-strong btn-tiny" id="show-all-blockers-btn" data-action="show-all-blockers">' +
          esc(fmt(tr.actions.showAllBlockers, { k: overview.totalBlockers })) +
          '</button></div>'
        : '';

    var remainingFooter =
      state.riskTab === 'priority' && overview.counts.remaining > 0
        ? '<div class="remaining-footer"><span>' +
          esc(fmt(tr.remainingSummary, { n: overview.counts.remaining })) +
          '</span><button type="button" class="btn btn-tiny" data-action="set-risk-tab" data-tab="remaining">' +
          esc(fmt(tr.actions.viewRemaining, { n: overview.counts.remaining })) +
          '</button></div>'
        : '';

    var roSection =
      '<section class="card" id="risk-overview">' +
      '<div class="overview-header">' +
      '<div class="overview-title-block"><h2>' +
      esc(tr.overviewTitle) +
      '</h2><div class="overview-sub">' +
      esc(tr.overviewSub) +
      '</div></div>' +
      '<div class="epistemic-counts">' +
      '<span class="badge badge-evidence">' +
      esc(tr.countLabels.evidenced) +
      ': ' +
      overview.counts.evidence +
      '</span>' +
      '<span class="badge badge-missing">' +
      esc(tr.countLabels.missing) +
      ': ' +
      overview.counts.missingData +
      '</span>' +
      '<span class="badge badge-inference">' +
      esc(tr.countLabels.inference) +
      ': ' +
      overview.counts.inference +
      '</span>' +
      (overview.counts.stale > 0
        ? '<span class="badge badge-stale">' + esc(tr.countLabels.stale) + ': ' + overview.counts.stale + '</span>'
        : '') +
      '</div></div>' +
      '<div class="filter-tabs" role="tablist">' +
      riskTabsHtml +
      '</div>' +
      roZeroBanner +
      roNeutralBanner +
      '<div class="item-list" id="risk-item-list">' +
      riskListHtml +
      '</div>' +
      overflowBanner +
      remainingFooter +
      '</section>';

    var toastHtml = state.toast
      ? '<div class="toast" role="status"><span>' +
        esc(state.toast) +
        '</span><button type="button" data-action="clear-toast">' +
        esc(tr.dismissToast) +
        '</button></div>'
      : '';

    var manualTabsHtml = tr.manualTabs
      .map(function (lb) {
        return '<span class="stub-pill">' + esc(lb) + '</span>';
      })
      .join('');

    var inspectorHtml = activeCodeItem ? renderInspector(activeCodeItem, tr, d) : '';

    return (
      '<div class="app-shell' +
      (state.grayscale ? ' grayscale-mode' : '') +
      '" data-lang="' +
      esc(lang) +
      '" data-scenario="' +
      esc(scenario.id) +
      '">' +
      '<div class="sim-banner">' +
      '<div><strong>' +
      esc(tr.simBadge) +
      '</strong><span class="sim-note-text">' +
      esc(tr.simNote) +
      '</span></div>' +
      '<div class="sim-controls">' +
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
      '</button>' +
      '</div></div>' +
      '<header class="topbar">' +
      '<div class="brand"><div class="logo-mark" aria-hidden="true">DF</div><div><div class="brand-title">' +
      esc(tr.brandTitle) +
      '</div><div class="brand-sub">' +
      esc(tr.brandSub) +
      '</div></div></div>' +
      '<div class="pr-meta"><span class="meta-chip">' +
      esc(overview.prLabel) +
      '</span><span class="meta-chip">HEAD ' +
      esc(overview.headSha) +
      '</span><span class="meta-chip">' +
      esc(overview.filesChanged) +
      ' files</span></div></header>' +
      '<main class="workspace">' +
      '<section class="scenario-panel" aria-label="UX Scenarios">' +
      '<div class="scenario-groups"><span class="scenario-label">' +
      esc(tr.scenarioLabel) +
      '</span>' +
      groupBtns +
      '</div><div class="sub-bar">' +
      subBtns +
      revokeToggles +
      '</div></section>' +
      toastHtml +
      '<section class="verdict-bar" id="verdict">' +
      '<div class="verdict-info"><div class="verdict-kicker">' +
      esc(tr.verdictKicker) +
      '</div><div class="verdict-title">' +
      esc(tr.verdictNeedsReview) +
      '</div><div class="verdict-reason">' +
      esc(overview.approveLockReason) +
      '</div></div>' +
      '<div class="verdict-actions"><button type="button" class="btn btn-approve-locked" id="approve-btn"' +
      (overview.approveLocked ? ' disabled aria-disabled="true"' : '') +
      '>' +
      esc(tr.approveBtn) +
      '</button></div></section>' +
      '<div class="content-grid' +
      (inspectorHtml ? ' with-inspector' : '') +
      '">' +
      '<div class="main-column">' +
      bsumSection +
      roSection +
      '</div>' +
      inspectorHtml +
      '</div>' +
      '<section class="manual-strip"><span>' +
      esc(tr.manualStripLabel) +
      '</span><div class="stub-tabs">' +
      manualTabsHtml +
      '</div></section>' +
      '</main></div>'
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
      } else if (action === 'set-sum-tab') {
        state = reduce(state, { type: 'SET_SUM_TAB', value: target.getAttribute('data-tab') }, data);
        draw();
      } else if (action === 'toggle-sum-expand') {
        state = reduce(state, { type: 'TOGGLE_SUM_EXPAND' }, data);
        draw();
      } else if (action === 'toggle-sum-collapse') {
        state = reduce(state, { type: 'TOGGLE_SUM_COLLAPSE' }, data);
        draw();
      } else if (action === 'set-risk-tab') {
        state = reduce(state, { type: 'SET_RISK_TAB', value: target.getAttribute('data-tab') }, data);
        draw();
      } else if (action === 'show-all-blockers') {
        state = reduce(state, { type: 'SHOW_ALL_BLOCKERS' }, data);
        draw();
        var roEl = document.getElementById('risk-overview');
        if (roEl && roEl.scrollIntoView) roEl.scrollIntoView({ behavior: 'auto', block: 'start' });
      } else if (action === 'open-code') {
        state = reduce(
          state,
          {
            type: 'OPEN_CODE',
            itemId: target.getAttribute('data-id'),
            source: target.getAttribute('data-source') || 'item',
            scrollY: typeof root.scrollY === 'number' ? root.scrollY : 0,
          },
          data,
        );
        draw();
      } else if (action === 'close-code') {
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        if (typeof root.scrollTo === 'function' && state.returnAnchor) root.scrollTo(0, state.returnAnchor.scrollY || 0);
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
      if (action === 'toggle-revoke-issue') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_ISSUE' }, data);
        draw();
      } else if (action === 'toggle-revoke-vault') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_VAULT' }, data);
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
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        if (typeof root.scrollTo === 'function' && state.returnAnchor) root.scrollTo(0, state.returnAnchor.scrollY || 0);
      }
    });

    draw();
  }

  root.DIFFFOX_V07_DF702_APP = {
    createInitialState: createInitialState,
    applyQueryParams: applyQueryParams,
    reduce: reduce,
    filterPermittedSources: filterPermittedSources,
    evaluateSideEpistemic: evaluateSideEpistemic,
    computeBehaviorItem: computeBehaviorItem,
    evaluateFlowChain: evaluateFlowChain,
    computeQuestionItem: computeQuestionItem,
    compareSummaryItems: compareSummaryItems,
    computeSummary: computeSummary,
    computeOverview: computeOverview,
    getVisibleSummaryItems: getVisibleSummaryItems,
    getVisibleRiskItems: getVisibleRiskItems,
    renderApp: renderApp,
    mount: mount,
  };

  if (typeof document !== 'undefined') {
    var rootEl = document.getElementById('app');
    if (rootEl) mount(rootEl);
  }
})(typeof window !== 'undefined' ? window : globalThis);
