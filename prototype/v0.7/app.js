(function (root) {
  'use strict';

  var EPISTEMIC_RANK = {
    evidence: 0,
    missing_data: 1,
    inference: 2,
  };

  var VALID_TABS = {
    priority: true,
    blockers: true,
    risks: true,
    missing: true,
    remaining: true,
    all: true,
  };

  function getData() {
    return root.DIFFFOX_V07_DATA;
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

  // Runs BEFORE building any title, epistemic class, reason, sourceLabel, counts, or target.
  function filterPermittedSources(item, revokedSet) {
    var list = item.sources || [];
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

  function findFirstTarget(permittedSources, item, stale) {
    for (var i = 0; i < permittedSources.length; i++) {
      var s = permittedSources[i];
      if (s.actionKind === 'code' && s.path && item.snippets && item.snippets[s.path]) {
        return {
          kind: 'code',
          path: s.path,
          line: s.line || item.snippets[s.path].citedLine || 1,
          isOldSnapshot: Boolean(stale),
          oldHeadSha: item.oldHeadSha || '',
          newHeadSha: item.newHeadSha || '',
          snippet: item.snippets[s.path],
        };
      }
      if (s.actionKind === 'reload') {
        return { kind: 'reload' };
      }
      if (s.actionKind === 'scope') {
        return { kind: 'scope' };
      }
    }
    return null;
  }

  function rebuildItemFromPermittedSources(rawItem, permittedSources, ctx) {
    var lang = ctx.lang;
    var originalCount = (rawItem.sources || []).length;
    var sourceWasFiltered = permittedSources.length < originalCount;

    if (rawItem.onlyWhenPartialRevoke && !hasAnyRevoke(ctx.revokedSet)) {
      return null;
    }

    if (permittedSources.length === 0) {
      return {
        dropped: true,
        hiddenConfirmedBlocker: Boolean(rawItem.isHumanConfirmedBlocker),
      };
    }

    var title = localeText(rawItem.title, lang);
    var reason = localeText(rawItem.reason, lang);
    var epistemic = rawItem.epistemic;
    var priorityRank = rawItem.priorityRank;
    var categoryRank = rawItem.categoryRank;

    if (sourceWasFiltered) {
      if (rawItem.requiresBothSourcesForConflict && permittedSources.length < 2 && rawItem.downgradeOnSingleSource) {
        var dg = rawItem.downgradeOnSingleSource;
        title = localeText(dg.title, lang);
        reason = localeText(dg.reason, lang);
        epistemic = dg.epistemic;
        priorityRank = dg.priorityRank;
        categoryRank = dg.categoryRank;
      } else if (rawItem.rebuiltTitleOnSourceFilter) {
        title = localeText(rawItem.rebuiltTitleOnSourceFilter, lang);
        reason = localeText(rawItem.rebuiltReasonOnSourceFilter || rawItem.reason, lang);
      }
    }

    var sourceParts = [];
    for (var i = 0; i < permittedSources.length; i++) {
      sourceParts.push(localeText(permittedSources[i].label, lang));
    }

    var stale = Boolean(ctx.scenario.headChanged && rawItem.fromOldHead);
    var target = findFirstTarget(permittedSources, rawItem, stale);
    var primaryPath = target && target.path ? target.path : permittedSources[0].path || '';
    var primaryLine = target && target.line ? target.line : permittedSources[0].line || 0;
    var canonicalKey = primaryPath + '\u0000' + String(primaryLine) + '\u0000' + rawItem.id;

    return {
      dropped: false,
      item: {
        id: rawItem.id,
        title: title,
        reason: reason,
        epistemic: epistemic,
        priorityRank: priorityRank,
        epistemicRank: EPISTEMIC_RANK[epistemic] != null ? EPISTEMIC_RANK[epistemic] : 2,
        categoryRank: categoryRank,
        canonicalKey: canonicalKey,
        path: primaryPath,
        line: primaryLine,
        stale: stale,
        oldHeadSha: rawItem.oldHeadSha || '',
        newHeadSha: rawItem.newHeadSha || '',
        sourceLabel: sourceParts.join(' · '),
        sourcesCount: permittedSources.length,
        sourceWasFiltered: sourceWasFiltered,
        target: target,
        isHeadChangedCard: Boolean(rawItem.isHeadChangedCard),
      },
    };
  }

  // Strictly locale-independent ASCII/code-unit ordering.
  function compareStr(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  function compareOverviewItems(a, b) {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.epistemicRank !== b.epistemicRank) return a.epistemicRank - b.epistemicRank;
    if (a.categoryRank !== b.categoryRank) return a.categoryRank - b.categoryRank;
    return compareStr(a.canonicalKey, b.canonicalKey);
  }

  function computeOverview(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var scenario = d.scenarios[state.scenarioId] || d.scenarios['main-large-overflow'];

    // Full revoke / expired lease: render ONLY 1 neutral card, 0 source leakage.
    if (scenario.fullRevoke) {
      var neutralCount = scenario.hiddenConfirmedBlockers || 0;
      var neutralCard = {
        id: 'neutral-revoked',
        title: tr.neutralRevokedTitle,
        reason:
          tr.neutralRevokedSub +
          (neutralCount > 0 ? ' ' + fmt(tr.neutralRevokedBlockers, { n: neutralCount }) : ''),
        epistemic: 'missing_data',
        priorityRank: 0,
        epistemicRank: EPISTEMIC_RANK.missing_data,
        categoryRank: 0,
        canonicalKey: '\u00000\u0000neutral-revoked',
        path: '',
        line: 0,
        stale: false,
        sourceLabel: scenario.fullRevoke,
        sourcesCount: 0,
        sourceWasFiltered: true,
        target: null,
        isNeutralRevoked: true,
      };
      return {
        scenarioId: scenario.id,
        prLabel: scenario.prLabel,
        headSha: scenario.headSha,
        filesChanged: scenario.filesChanged,
        headChanged: false,
        fullRevoked: true,
        items: [neutralCard],
        top5: [neutralCard],
        blockers: [],
        risks: [],
        missingItems: [neutralCard],
        remainingItems: [],
        totalBlockers: 0,
        shownBlockersInTop5: 0,
        overflowBlockersCount: 0,
        neutralRevokedBlockers: neutralCount,
        counts: {
          evidence: 0,
          missingData: 1,
          inference: 0,
          stale: 0,
          blockers: 0,
          risks: 0,
          remaining: 0,
          all: 1,
        },
        zeroRisksButIncomplete: false,
        approveLocked: true,
        approveLockReason: tr.approveLockReasons.revoked,
      };
    }

    var revokedSet = buildRevokedSet(state, scenario);
    var built = [];
    var neutralRevokedBlockers = 0;

    for (var i = 0; i < scenario.items.length; i++) {
      var rawItem = scenario.items[i];
      var permitted = filterPermittedSources(rawItem, revokedSet);
      var rebuilt = rebuildItemFromPermittedSources(rawItem, permitted, {
        lang: lang,
        scenario: scenario,
        revokedSet: revokedSet,
      });
      if (!rebuilt) continue;
      if (rebuilt.dropped) {
        if (rebuilt.hiddenConfirmedBlocker) neutralRevokedBlockers += 1;
        continue;
      }
      built.push(rebuilt.item);
    }

    built.sort(compareOverviewItems);

    var counts = {
      evidence: 0,
      missingData: 0,
      inference: 0,
      stale: 0,
      blockers: 0,
      risks: 0,
      remaining: 0,
      all: built.length,
    };

    var blockers = [];
    var risks = [];
    var missingItems = [];
    var remainingItems = [];

    for (var j = 0; j < built.length; j++) {
      var it = built[j];
      if (it.stale) {
        counts.stale += 1;
      } else if (it.epistemic === 'evidence') {
        counts.evidence += 1;
      } else if (it.epistemic === 'missing_data') {
        counts.missingData += 1;
      } else if (it.epistemic === 'inference') {
        counts.inference += 1;
      }

      if (!it.stale && it.priorityRank === 0 && it.epistemic !== 'missing_data') {
        blockers.push(it);
      }
      if (!it.stale && it.priorityRank <= 1 && it.epistemic !== 'missing_data') {
        risks.push(it);
      }
      if (it.epistemic === 'missing_data') {
        missingItems.push(it);
      }
      if (it.priorityRank === 3) {
        remainingItems.push(it);
      }
    }

    counts.blockers = blockers.length;
    counts.risks = risks.length;
    counts.remaining = remainingItems.length;

    var top5 = built.slice(0, 5);
    var shownBlockersInTop5 = 0;
    for (var k = 0; k < top5.length; k++) {
      if (!top5[k].stale && top5[k].priorityRank === 0 && top5[k].epistemic !== 'missing_data') {
        shownBlockersInTop5 += 1;
      }
    }

    var overflowBlockersCount = Math.max(0, blockers.length - shownBlockersInTop5);
    var zeroRisksButIncomplete =
      !scenario.headChanged &&
      blockers.length === 0 &&
      risks.length === 0 &&
      (counts.missingData > 0 || scenario.adviceStatus !== 'ready');

    var approveLocked =
      blockers.length > 0 ||
      counts.missingData > 0 ||
      counts.stale > 0 ||
      scenario.headChanged ||
      hasAnyRevoke(revokedSet) ||
      scenario.adviceStatus !== 'ready';

    var approveLockReason = '';
    if (scenario.headChanged) {
      approveLockReason = tr.approveLockReasons.headChanged;
    } else if (hasAnyRevoke(revokedSet)) {
      approveLockReason = tr.approveLockReasons.revoked;
    } else if (blockers.length > 0) {
      approveLockReason = tr.approveLockReasons.blockers;
    } else if (counts.missingData > 0 || scenario.adviceStatus !== 'ready') {
      approveLockReason = tr.approveLockReasons.missing;
    }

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

  function createInitialState() {
    return {
      scenarioId: 'main-large-overflow',
      lang: 'en',
      tab: 'priority',
      grayscale: false,
      revokeOldPath: false,
      revokeIssue: true,
      revokeVault: true,
      activeCodeItemId: null,
      returnAnchor: null,
      toast: '',
      lastScrollY: 0,
    };
  }

  function reduce(state, action, data) {
    var d = data || getData();
    var next = clone(state || createInitialState());
    var type = action && action.type;

    if (type === 'SET_SCENARIO') {
      if (d.scenarios[action.value]) {
        next.scenarioId = action.value;
        next.tab = 'priority';
        next.activeCodeItemId = null;
        next.returnAnchor = null;
        next.toast = '';
      }
      return next;
    }

    if (type === 'SET_LANG') {
      next.lang = action.value === 'vi' ? 'vi' : 'en';
      return next;
    }

    if (type === 'TOGGLE_GRAYSCALE') {
      next.grayscale = !next.grayscale;
      return next;
    }

    if (type === 'SET_TAB') {
      next.tab = VALID_TABS[action.value] ? action.value : 'priority';
      return next;
    }

    if (type === 'SHOW_ALL_BLOCKERS') {
      next.tab = 'blockers';
      return next;
    }

    if (type === 'OPEN_CODE') {
      next.returnAnchor = {
        tab: next.tab,
        scrollY: typeof action.scrollY === 'number' ? action.scrollY : next.lastScrollY || 0,
      };
      next.activeCodeItemId = action.itemId || null;
      return next;
    }

    if (type === 'CLOSE_CODE') {
      next.activeCodeItemId = null;
      if (next.returnAnchor) {
        next.tab = next.returnAnchor.tab || next.tab;
        next.lastScrollY = next.returnAnchor.scrollY || 0;
      }
      return next;
    }

    if (type === 'TOGGLE_REVOKE_OLD_PATH') {
      next.revokeOldPath = !next.revokeOldPath;
      next.activeCodeItemId = null;
      return next;
    }

    if (type === 'TOGGLE_REVOKE_ISSUE') {
      next.revokeIssue = !next.revokeIssue;
      next.activeCodeItemId = null;
      return next;
    }

    if (type === 'TOGGLE_REVOKE_VAULT') {
      next.revokeVault = !next.revokeVault;
      next.activeCodeItemId = null;
      return next;
    }

    if (type === 'RELOAD_LATEST') {
      var lang = next.lang === 'vi' ? 'vi' : 'en';
      next.toast = d.i18n[lang].headChangedToast;
      return next;
    }

    if (type === 'CLEAR_TOAST') {
      next.toast = '';
      return next;
    }

    return next;
  }

  function applyQueryParams(state, searchString, data) {
    var d = data || getData();
    var next = clone(state || createInitialState());
    if (!searchString) return next;
    var q = searchString.charAt(0) === '?' ? searchString.slice(1) : searchString;
    if (!q) return next;
    var parts = q.split('&');
    var params = {};
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var kv = parts[i].split('=');
      params[decodeURIComponent(kv[0] || '')] = decodeURIComponent(kv.slice(1).join('=') || '');
    }
    if (params.scenario && d.scenarios[params.scenario]) next.scenarioId = params.scenario;
    if (params.lang === 'vi' || params.lang === 'en') next.lang = params.lang;
    if (params.tab && VALID_TABS[params.tab]) next.tab = params.tab;
    if (params.grayscale === '1') next.grayscale = true;
    if (params.grayscale === '0') next.grayscale = false;
    if (params.revokeIssue === '1') next.revokeIssue = true;
    if (params.revokeIssue === '0') next.revokeIssue = false;
    if (params.revokeVault === '1') next.revokeVault = true;
    if (params.revokeVault === '0') next.revokeVault = false;
    if (params.revokeOldPath === '1') next.revokeOldPath = true;
    if (params.revokeOldPath === '0') next.revokeOldPath = false;
    if (params.code) next.activeCodeItemId = params.code;
    return next;
  }

  function getVisibleItems(overview, tab) {
    if (tab === 'blockers') return overview.blockers;
    if (tab === 'risks') return overview.risks;
    if (tab === 'missing') return overview.missingItems;
    if (tab === 'remaining') return overview.remainingItems;
    if (tab === 'all') return overview.items;
    return overview.top5;
  }

  function epistemicBadgeHtml(item, tr) {
    if (item.stale) {
      return '<span class="badge badge-stale">' + esc(tr.epLabels.stale) + '</span>';
    }
    if (item.epistemic === 'evidence') {
      return '<span class="badge badge-evidence">' + esc(tr.epLabels.evidence) + '</span>';
    }
    if (item.epistemic === 'missing_data') {
      return '<span class="badge badge-missing">' + esc(tr.epLabels.missing_data) + '</span>';
    }
    return '<span class="badge badge-inference">' + esc(tr.epLabels.inference) + '</span>';
  }

  function renderItemCard(item, tr, activeCodeItemId) {
    var epClass = item.stale ? 'is-stale' : 'ep-' + item.epistemic;
    var activeClass = activeCodeItemId && activeCodeItemId === item.id ? ' is-active-code' : '';
    var pLabel = tr.priorityLabels[item.priorityRank] || 'P3';

    var actionHtml = '';
    if (item.target && item.target.kind === 'code') {
      var btnLabel = item.target.isOldSnapshot ? tr.viewOldSnapshot : tr.viewCode;
      actionHtml =
        '<button type="button" class="btn' +
        (item.target.isOldSnapshot ? '' : ' btn-strong') +
        '" data-action="open-code" data-id="' +
        esc(item.id) +
        '">' +
        esc(btnLabel) +
        '</button>';
    } else if (item.target && item.target.kind === 'reload') {
      actionHtml =
        '<button type="button" class="btn btn-primary" data-action="reload-latest">' +
        esc(tr.headChangedBtn) +
        '</button>';
    } else if (item.target && item.target.kind === 'scope') {
      actionHtml =
        '<button type="button" class="btn" data-action="set-tab" data-tab="missing">' +
        esc(tr.viewScope) +
        '</button>';
    }

    return (
      '<article class="risk-item ' +
      epClass +
      activeClass +
      '" data-item-id="' +
      esc(item.id) +
      '" data-epistemic="' +
      esc(item.stale ? 'stale' : item.epistemic) +
      '">' +
      '<div class="item-main">' +
      '<div class="item-top-row">' +
      epistemicBadgeHtml(item, tr) +
      '<span class="priority-tag">' +
      esc(pLabel) +
      '</span>' +
      '</div>' +
      '<h3 class="item-title">' +
      esc(item.title) +
      '</h3>' +
      '<p class="item-reason"><strong>' +
      esc(tr.whyPrefix) +
      '</strong> ' +
      esc(item.reason) +
      '</p>' +
      '<div class="item-meta-line">' +
      '<span><strong>' +
      esc(tr.sourcePrefix) +
      '</strong> ' +
      esc(item.sourceLabel) +
      '</span>' +
      '</div>' +
      '</div>' +
      (actionHtml ? '<div class="item-actions">' + actionHtml + '</div>' : '') +
      '</article>'
    );
  }

  function renderInspector(item, tr) {
    if (!item || !item.target || item.target.kind !== 'code' || !item.target.snippet) return '';
    var snip = item.target.snippet;
    var linesHtml = '';
    for (var i = 0; i < snip.lines.length; i++) {
      var ln = snip.lines[i][0];
      var code = snip.lines[i][1];
      var cited = ln === snip.citedLine;
      linesHtml +=
        '<div class="code-line' +
        (cited ? ' cited line' : '') +
        '">' +
        '<span class="ln">' +
        esc(ln) +
        '</span>' +
        '<span class="src">' +
        esc(code) +
        '</span>' +
        '</div>';
    }

    var oldBanner = '';
    if (item.target.isOldSnapshot) {
      oldBanner =
        '<div class="inspector-old-banner" role="alert">' +
        esc(
          fmt(tr.inspectorOldWarning, {
            sha: item.target.oldHeadSha,
            newSha: item.target.newHeadSha,
          }),
        ) +
        '</div>';
    }

    return (
      '<aside class="inspector-card" id="code-inspector" aria-label="Code Inspector">' +
      '<div class="inspector-head">' +
      '<span class="inspector-file">' +
      esc(snip.path) +
      ':' +
      esc(snip.citedLine) +
      '</span>' +
      '<button type="button" class="btn" data-action="close-code">' +
      esc(tr.backToOverview) +
      '</button>' +
      '</div>' +
      oldBanner +
      '<div class="code-view">' +
      linesHtml +
      '</div>' +
      '<div class="inspector-foot">' +
      '<span>' +
      esc(tr.sourcePrefix) +
      ' ' +
      esc(item.sourceLabel) +
      '</span>' +
      '<span>' +
      esc(item.target.isOldSnapshot ? tr.viewOldSnapshot : tr.viewCode) +
      '</span>' +
      '</div>' +
      '</aside>'
    );
  }

  function renderApp(state, data) {
    var d = data || getData();
    var lang = state.lang === 'vi' ? 'vi' : 'en';
    var tr = d.i18n[lang];
    var overview = computeOverview(state, d);
    var activeScenario = d.scenarios[overview.scenarioId];

    // Ensure inspector only renders if the item AND its code target still exist after filtering.
    var activeCodeItem = null;
    if (state.activeCodeItemId) {
      for (var i = 0; i < overview.items.length; i++) {
        if (
          overview.items[i].id === state.activeCodeItemId &&
          overview.items[i].target &&
          overview.items[i].target.kind === 'code'
        ) {
          activeCodeItem = overview.items[i];
          break;
        }
      }
    }

    var groupKeys = ['main', 'missing', 'edge'];
    var groupBtns = '';
    for (var g = 0; g < groupKeys.length; g++) {
      var gk = groupKeys[g];
      var isActiveGroup = activeScenario.group === gk;
      groupBtns +=
        '<button type="button" class="scenario-btn' +
        (isActiveGroup ? ' active' : '') +
        '" data-action="set-scenario" data-scenario="' +
        esc(d.groupDefaultScenario[gk]) +
        '">' +
        esc(tr.groups[gk]) +
        '</button>';
    }

    var subBtns = '';
    for (var s = 0; s < d.scenarioOrder.length; s++) {
      var sid = d.scenarioOrder[s];
      if (d.scenarios[sid].group !== activeScenario.group) continue;
      subBtns +=
        '<button type="button" class="sub-btn' +
        (overview.scenarioId === sid ? ' active' : '') +
        '" data-action="set-scenario" data-scenario="' +
        esc(sid) +
        '">' +
        esc(tr.subLabels[sid]) +
        '</button>';
    }

    var revokeToggles = '';
    if (overview.scenarioId === 'edge-head-changed') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="check-toggle' +
        (state.revokeOldPath ? ' on' : '') +
        '">' +
        '<input type="checkbox" data-action="toggle-revoke-old-path"' +
        (state.revokeOldPath ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeOldPath) +
        '</label>' +
        '</div>';
    } else if (overview.scenarioId === 'edge-partial-revoke') {
      revokeToggles =
        '<div class="revoke-toggles">' +
        '<label class="check-toggle' +
        (state.revokeIssue ? ' on' : '') +
        '">' +
        '<input type="checkbox" data-action="toggle-revoke-issue"' +
        (state.revokeIssue ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeIssue) +
        '</label>' +
        '<label class="check-toggle' +
        (state.revokeVault ? ' on' : '') +
        '">' +
        '<input type="checkbox" data-action="toggle-revoke-vault"' +
        (state.revokeVault ? ' checked' : '') +
        ' /> ' +
        esc(tr.toggles.revokeVault) +
        '</label>' +
        '</div>';
    }

    var tabDefs = [
      ['priority', tr.tabs.priority],
      ['blockers', tr.tabs.blockers + ' (' + overview.counts.blockers + ')'],
      ['risks', tr.tabs.risks + ' (' + overview.counts.risks + ')'],
      ['missing', tr.tabs.missing + ' (' + overview.counts.missingData + ')'],
      ['remaining', tr.tabs.remaining + ' (' + overview.counts.remaining + ')'],
      ['all', tr.tabs.all + ' (' + overview.counts.all + ')'],
    ];
    var tabsHtml = '';
    for (var t = 0; t < tabDefs.length; t++) {
      tabsHtml +=
        '<button type="button" class="tab-btn' +
        (state.tab === tabDefs[t][0] ? ' active' : '') +
        '" data-action="set-tab" data-tab="' +
        esc(tabDefs[t][0]) +
        '">' +
        esc(tabDefs[t][1]) +
        '</button>';
    }

    var zeroRiskBanner = '';
    if (overview.zeroRisksButIncomplete) {
      zeroRiskBanner =
        '<div class="status-banner missing-incomplete" id="zero-risk-incomplete-banner" role="status">' +
        '<div class="status-banner-body">' +
        '<div class="status-banner-title">' +
        esc(tr.zeroRiskBannerTitle) +
        '</div>' +
        '<div class="status-banner-sub">' +
        esc(tr.zeroRiskBannerSub) +
        '</div>' +
        '</div>' +
        '</div>';
    }

    var neutralBlockerNote = '';
    if (!overview.fullRevoked && overview.neutralRevokedBlockers > 0) {
      neutralBlockerNote =
        '<div class="status-banner neutral-revoked" id="neutral-revoked-blocker-banner" role="status">' +
        '<div class="status-banner-body">' +
        '<div class="status-banner-title">' +
        esc(fmt(tr.neutralRevokedBlockers, { n: overview.neutralRevokedBlockers })) +
        '</div>' +
        '</div>' +
        '</div>';
    }

    var visibleItems = getVisibleItems(overview, state.tab);
    var itemsHtml = '';
    if (visibleItems.length === 0) {
      itemsHtml = '<p style="color:#697287;font-size:0.86rem;">' + esc(tr.emptyTab) + '</p>';
    } else {
      for (var v = 0; v < visibleItems.length; v++) {
        itemsHtml += renderItemCard(visibleItems[v], tr, activeCodeItem ? activeCodeItem.id : null);
      }
    }

    var overflowBanner = '';
    if (state.tab === 'priority' && overview.overflowBlockersCount > 0) {
      overflowBanner =
        '<div class="status-banner overflow-blockers" id="risk-overflow-banner" role="alert">' +
        '<div class="status-banner-body">' +
        '<div class="status-banner-title">' +
        esc(fmt(tr.overflowTitle, { m: overview.overflowBlockersCount })) +
        '</div>' +
        '<div class="status-banner-sub">' +
        esc(
          fmt(tr.overflowSub, {
            shown: overview.shownBlockersInTop5,
            total: overview.totalBlockers,
          }),
        ) +
        '</div>' +
        '</div>' +
        '<button type="button" class="btn btn-strong" id="show-all-blockers-btn" data-action="show-all-blockers">' +
        esc(fmt(tr.showAllBlockers, { k: overview.totalBlockers })) +
        '</button>' +
        '</div>';
    }

    var remainingFooter = '';
    if (state.tab === 'priority' && overview.counts.remaining > 0) {
      remainingFooter =
        '<div class="remaining-footer">' +
        '<span>' +
        esc(fmt(tr.remainingSummary, { n: overview.counts.remaining })) +
        '</span>' +
        '<button type="button" class="btn" data-action="set-tab" data-tab="remaining">' +
        esc(fmt(tr.viewRemainingBtn, { n: overview.counts.remaining })) +
        '</button>' +
        '</div>';
    }

    var toastHtml = '';
    if (state.toast) {
      toastHtml =
        '<div class="toast" role="status">' +
        '<span>' +
        esc(state.toast) +
        '</span>' +
        '<button type="button" data-action="clear-toast">' +
        esc(tr.dismissToast) +
        '</button>' +
        '</div>';
    }

    var manualTabsHtml = '';
    for (var m = 0; m < tr.manualTabs.length; m++) {
      manualTabsHtml += '<span class="stub-pill">' + esc(tr.manualTabs[m]) + '</span>';
    }

    var inspectorHtml = activeCodeItem ? renderInspector(activeCodeItem, tr) : '';

    return (
      '<div class="app-shell' +
      (state.grayscale ? ' grayscale-mode' : '') +
      '" data-lang="' +
      esc(lang) +
      '" data-scenario="' +
      esc(overview.scenarioId) +
      '">' +
      '<div class="sim-banner">' +
      '<div><strong>' +
      esc(tr.simBadge) +
      '</strong><span>' +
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
      '</div>' +
      '</div>' +
      '<header class="topbar">' +
      '<div class="brand">' +
      '<div class="logo-mark" aria-hidden="true">DF</div>' +
      '<div>' +
      '<div class="brand-title">' +
      esc(tr.brandTitle) +
      '</div>' +
      '<div class="brand-sub">' +
      esc(tr.brandSub) +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="pr-meta">' +
      '<span class="meta-chip">' +
      esc(overview.prLabel) +
      '</span>' +
      '<span class="meta-chip">HEAD ' +
      esc(overview.headSha) +
      '</span>' +
      '<span class="meta-chip">' +
      esc(overview.filesChanged) +
      ' files</span>' +
      '</div>' +
      '</header>' +
      '<main class="workspace">' +
      '<section class="scenario-panel" aria-label="UX Scenarios">' +
      '<div class="scenario-groups"><span class="scenario-label">' +
      esc(tr.scenarioLabel) +
      '</span>' +
      groupBtns +
      '</div>' +
      '<div class="sub-bar">' +
      subBtns +
      revokeToggles +
      '</div>' +
      '</section>' +
      toastHtml +
      '<section class="verdict-bar" id="verdict">' +
      '<div class="verdict-info">' +
      '<div class="verdict-kicker">' +
      esc(tr.verdictKicker) +
      '</div>' +
      '<div class="verdict-title">' +
      esc(tr.verdictNeedsReview) +
      '</div>' +
      '<div class="verdict-reason">' +
      esc(overview.approveLockReason || tr.cleanReadySub) +
      '</div>' +
      '</div>' +
      '<div class="verdict-actions">' +
      '<button type="button" class="btn btn-approve-locked" id="approve-btn"' +
      (overview.approveLocked ? ' disabled aria-disabled="true"' : '') +
      '>' +
      esc(tr.approveBtn) +
      '</button>' +
      '</div>' +
      '</section>' +
      '<div class="content-grid' +
      (inspectorHtml ? ' with-inspector' : '') +
      '">' +
      '<section class="overview-card" id="risk-overview">' +
      '<div class="overview-header">' +
      '<div class="overview-title-block">' +
      '<h1>' +
      esc(tr.overviewTitle) +
      '</h1>' +
      '<div class="overview-sub">' +
      esc(tr.overviewSub) +
      '</div>' +
      '</div>' +
      '<div class="epistemic-counts" aria-label="Signal counts">' +
      '<span class="badge badge-evidence">■ ' +
      esc(tr.countLabels.evidence) +
      ': ' +
      overview.counts.evidence +
      '</span>' +
      '<span class="badge badge-missing">▲ ' +
      esc(tr.countLabels.missing) +
      ': ' +
      overview.counts.missingData +
      '</span>' +
      '<span class="badge badge-inference">◆ ' +
      esc(tr.countLabels.inference) +
      ': ' +
      overview.counts.inference +
      '</span>' +
      (overview.counts.stale > 0
        ? '<span class="badge badge-stale">' +
          esc(tr.countLabels.stale) +
          ': ' +
          overview.counts.stale +
          '</span>'
        : '') +
      '</div>' +
      '</div>' +
      '<div class="filter-tabs" role="tablist">' +
      tabsHtml +
      '</div>' +
      zeroRiskBanner +
      neutralBlockerNote +
      '<div class="item-list" id="risk-item-list">' +
      itemsHtml +
      '</div>' +
      overflowBanner +
      remainingFooter +
      '</section>' +
      inspectorHtml +
      '</div>' +
      '<section class="manual-strip">' +
      '<span>' +
      esc(tr.manualStripLabel) +
      '</span>' +
      '<div class="stub-tabs">' +
      manualTabsHtml +
      '</div>' +
      '</section>' +
      '</main>' +
      '</div>'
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
      } else if (action === 'set-tab') {
        state = reduce(state, { type: 'SET_TAB', value: target.getAttribute('data-tab') }, data);
        draw();
      } else if (action === 'show-all-blockers') {
        state = reduce(state, { type: 'SHOW_ALL_BLOCKERS' }, data);
        draw();
      } else if (action === 'open-code') {
        state = reduce(
          state,
          {
            type: 'OPEN_CODE',
            itemId: target.getAttribute('data-id'),
            scrollY: typeof root.scrollY === 'number' ? root.scrollY : 0,
          },
          data,
        );
        draw();
      } else if (action === 'close-code') {
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        if (typeof root.scrollTo === 'function' && state.returnAnchor) {
          root.scrollTo(0, state.returnAnchor.scrollY || 0);
        }
      } else if (action === 'reload-latest') {
        state = reduce(state, { type: 'RELOAD_LATEST' }, data);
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
      if (action === 'toggle-revoke-old-path') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_OLD_PATH' }, data);
        draw();
      } else if (action === 'toggle-revoke-issue') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_ISSUE' }, data);
        draw();
      } else if (action === 'toggle-revoke-vault') {
        state = reduce(state, { type: 'TOGGLE_REVOKE_VAULT' }, data);
        draw();
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && state.activeCodeItemId) {
        state = reduce(state, { type: 'CLOSE_CODE' }, data);
        draw();
        if (typeof root.scrollTo === 'function' && state.returnAnchor) {
          root.scrollTo(0, state.returnAnchor.scrollY || 0);
        }
      }
    });

    draw();
  }

  root.DIFFFOX_V07_APP = {
    createInitialState: createInitialState,
    reduce: reduce,
    applyQueryParams: applyQueryParams,
    filterPermittedSources: filterPermittedSources,
    rebuildItemFromPermittedSources: rebuildItemFromPermittedSources,
    compareOverviewItems: compareOverviewItems,
    computeOverview: computeOverview,
    getVisibleItems: getVisibleItems,
    renderApp: renderApp,
    mount: mount,
  };

  if (typeof document !== 'undefined') {
    var rootEl = document.getElementById('app');
    if (rootEl) mount(rootEl);
  }
})(typeof window !== 'undefined' ? window : globalThis);
