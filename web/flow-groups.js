// Browser UI renderer for DF-703 flow-based change groups (#flow-groups).
// Grayscale-safe borders + symbols, EN default, deterministic EN<->VI parity.
import { getFlowGroupsTabItems } from '../src/flow-groups.mjs';
import { t } from '../src/i18n.mjs';
import { esc as h } from './ui.js';

function signalBadgeHtml(epistemic, stale, lang) {
  if (stale) {
    return `<span class="fg-badge fg-badge-stale">${h(t(lang, 'fg.badge.stale'))}</span>`;
  }
  if (epistemic === 'evidenced' || epistemic === 'evidence') {
    return `<span class="fg-badge fg-badge-evidence">${h(t(lang, 'fg.badge.evidenced'))}</span>`;
  }
  if (epistemic === 'missing_data') {
    return `<span class="fg-badge fg-badge-missing">${h(t(lang, 'fg.badge.missing_data'))}</span>`;
  }
  if (epistemic === 'none') {
    return `<span class="fg-badge fg-badge-none">${h(t(lang, 'fg.badge.none'))}</span>`;
  }
  return `<span class="fg-badge fg-badge-inference">${h(t(lang, 'fg.badge.inference'))}</span>`;
}

function membershipBadgeHtml(epistemic, stale, lang, isMixed = false) {
  if (stale) {
    return `<span class="fg-badge fg-badge-stale">${h(t(lang, 'fg.badge.stale'))}</span>`;
  }
  if (isMixed) {
    return `<span class="fg-badge fg-badge-inference">${h(t(lang, 'fg.badge.membershipMixed'))}</span>`;
  }
  if (epistemic === 'evidenced') {
    return `<span class="fg-badge fg-badge-evidence">${h(t(lang, 'fg.badge.membershipEv'))}</span>`;
  }
  if (epistemic === 'missing_data') {
    return `<span class="fg-badge fg-badge-missing">${h(t(lang, 'fg.badge.membershipMiss'))}</span>`;
  }
  return `<span class="fg-badge fg-badge-inference">${h(t(lang, 'fg.badge.membershipInf'))}</span>`;
}

function openBtnHtml(itemId, target, lang, labelOverride, sideOverride = '', triggerKey = '') {
  if (!target || (target.type !== 'node' && target.type !== 'file')) return '';
  const label = target.oldSnapshot
    ? t(lang, 'fg.action.viewOldSnapshot')
    : labelOverride || t(lang, 'fg.action.openDiff');
  const cls = target.oldSnapshot ? 'outline tiny' : 'primary tiny';
  const sideAttr = sideOverride || target.side || '';
  const trig = triggerKey || `${itemId}:${sideAttr || 'default'}`;
  return `<button type="button" class="btn ${cls}" data-action="fg-go" data-id="${h(itemId)}"${sideAttr ? ` data-side="${h(sideAttr)}"` : ''} data-fg-trigger="${h(trig)}">${h(label)}</button>`;
}

function renderFlowCard(fl, lang) {
  const cardCls = fl.stale
    ? 'is-stale'
    : fl.blockerCount > 0
      ? 'ep-evidenced'
      : fl.chainInterrupted
        ? 'ep-missing_data'
        : `ep-${fl.membershipEpistemic}`;

  let chainHtml = '';
  if (Array.isArray(fl.chain) && fl.chain.length > 0) {
    const parts = [];
    for (let i = 0; i < fl.chain.length; i++) {
      if (i > 0) {
        parts.push(
          fl.chainInterrupted
            ? `<span class="fg-interrupted">${h(t(lang, 'fg.badge.interrupted'))}</span>`
            : `<span class="fg-arrow" aria-hidden="true">→</span>`,
        );
      }
      parts.push(`<span class="fg-node">${h(fl.chain[i].label)}</span>`);
    }
    const chainNote = fl.chainInterrupted
      ? `<p class="fg-note">${h(t(lang, 'fg.flow.interruptedDesc'))}</p>`
      : fl.directEdgeControl
        ? `<p class="fg-note">${h(t(lang, 'fg.flow.directControlDesc'))}</p>`
        : '';
    chainHtml = `<div class="fg-chain"><span class="fg-axis-label">${h(t(lang, 'fg.flow.chainLabel'))}:</span>${parts.join('')}</div>${chainNote}`;
  }

  const membersHtml = (fl.members || [])
    .map((mem) => {
      const mCls = mem.stale ? 'is-stale' : `ep-${mem.membershipEpistemic}`;
      const unitSigHtml = mem.unitSignal
        ? `${signalBadgeHtml(mem.unitSignal.epistemic, mem.stale, lang)}<span class="fg-priority">${h(t(lang, 'fg.member.riskCount', { count: mem.unitSignal.riskCount || 0 }))}</span>`
        : '';
      const sharedBadge = mem.sharedTag
        ? `<span class="fg-badge fg-badge-shared">${h(mem.sharedTag)}</span>`
        : '';
      const sharedNote = mem.sharedNote
        ? `<div class="fg-shared-note">${h(mem.sharedNote)}</div>`
        : '';
      const loc = `${mem.symbol} · ${mem.path}:${mem.line}`;
      return `<div class="fg-member ${mCls}" data-fg-member-id="${h(mem.id)}">
        <div class="fg-member-main">
          <div class="fg-top-row">
            <span class="fg-badge fg-badge-ast">${h(t(lang, 'fg.badge.ast'))}</span>
            ${membershipBadgeHtml(mem.membershipEpistemic, mem.stale, lang)}
            ${sharedBadge}
            ${unitSigHtml}
          </div>
          <div class="fg-member-title">${h(loc)}</div>
          <div class="fg-member-note">${h(mem.membershipNote)}</div>
          ${mem.unitSignal ? `<div class="fg-member-note">${h(mem.unitSignal.label)}</div>` : ''}
          ${sharedNote}
        </div>
        <div class="fg-actions">${openBtnHtml(mem.id, mem.target, lang, t(lang, 'fg.action.openDiff'), mem.side, mem.id)}</div>
      </div>`;
    })
    .join('');

  return `<article class="fg-card ${cardCls}" data-fg-flow-id="${h(fl.id)}">
    <div class="fg-card-head">
      <div class="fg-top-row">
        <span class="fg-priority${fl.priorityRank === 0 ? ' is-p0' : ''}">P${h(String(fl.priorityRank))}</span>
        ${fl.stale ? signalBadgeHtml('missing_data', true, lang) : ''}
        ${fl.chainInterrupted ? `<span class="fg-badge fg-badge-interrupted">${h(t(lang, 'fg.badge.interrupted'))}</span>` : ''}
      </div>
      <h3 class="fg-card-title">${h(fl.name)}</h3>
      <div class="fg-metric">${h(t(lang, 'fg.flow.stats', { m: fl.members.length, b: fl.blockerCount, r: fl.riskCount }))}</div>
    </div>
    <div class="fg-axes-grid">
      <div class="fg-axis-box ${fl.stale ? 'is-stale' : `ep-${fl.membershipEpistemic}`}">
        <span class="fg-axis-label">${h(t(lang, 'fg.axis.membership'))}</span>
        <div>${membershipBadgeHtml(fl.membershipEpistemic, fl.stale, lang, fl.membershipMixed)}</div>
      </div>
      <div class="fg-axis-box ${fl.stale ? 'is-stale' : `ep-${fl.signalEpistemic}`}">
        <span class="fg-axis-label">${h(t(lang, 'fg.axis.signal'))}</span>
        <div>${signalBadgeHtml(fl.signalEpistemic, fl.stale, lang)}</div>
        <div class="fg-axis-text">${h(fl.signalLabel)}</div>
      </div>
    </div>
    ${chainHtml}
    <div class="fg-members">${membersHtml}</div>
  </article>`;
}

function renderSharedItem(sh, lang) {
  const cls = sh.stale ? 'is-stale' : 'ep-inference';
  return `<article class="fg-flat-item ${cls}" data-fg-item-id="${h(sh.id)}">
    <div class="fg-flat-main">
      <div class="fg-top-row">
        <span class="fg-priority${sh.priorityRank === 0 ? ' is-p0' : ''}">P${h(String(sh.priorityRank))}</span>
        <span class="fg-badge fg-badge-shared">${h(t(lang, 'fg.shared.tag', { count: sh.sharedCount }))}</span>
        ${membershipBadgeHtml(sh.membershipEpistemic, sh.stale, lang)}
      </div>
      <h3 class="fg-flat-title">${h(sh.title)}</h3>
      <p class="fg-note">${h(sh.reason)}</p>
    </div>
    <div class="fg-actions">${openBtnHtml(sh.id, sh.target, lang, t(lang, 'fg.action.openDiff'), sh.side, sh.id)}</div>
  </article>`;
}

function renderUnassignedItem(ua, lang) {
  const cls = ua.stale ? 'is-stale' : 'ep-missing_data';
  const kindBadge = ua.isBinaryOrTruncated
    ? `<span class="fg-badge fg-badge-binary">${h(
        ua.fileKind === 'truncated'
          ? t(lang, 'fg.badge.truncated')
          : ua.fileKind === 'binary'
            ? t(lang, 'fg.badge.binary')
            : t(lang, 'fg.badge.unverifiedFile'),
      )}</span>`
    : ua.kind === 'hunk'
      ? `<span class="fg-badge fg-badge-hunk">${h(t(lang, 'fg.badge.hunk'))}</span>`
      : `<span class="fg-badge fg-badge-ast">${h(t(lang, 'fg.badge.ast'))}</span>`;

  const missingSideHtml = (ua.missingSides || [])
    .map((ms) => {
      const sideLabel = ms.side === 'old' ? t(lang, 'fg.side.old') : t(lang, 'fg.side.current');
      return `<div class="fg-missing-side">▲ ${h(
        t(lang, 'fg.missingSide.label', { side: sideLabel, span: ms.span, reason: ms.reason }),
      )}</div>`;
    })
    .join('');

  let actionsHtml = '';
  if (ua.curTarget || ua.oldTarget) {
    if (ua.curTarget) {
      const hasBothOrMissing = Boolean(ua.oldTarget || (ua.missingSides || []).length > 0);
      const curLabel = hasBothOrMissing
        ? t(lang, 'fg.action.openCurrentSide', { span: ua.curSpanText || ua.spanText })
        : t(lang, 'fg.action.openDiff');
      actionsHtml += openBtnHtml(ua.id, ua.curTarget, lang, curLabel, 'current', `${ua.id}:current`);
    }
    if (ua.oldTarget) {
      const oldLabel = t(lang, 'fg.action.openOldSide', { span: ua.oldSpanText || ua.spanText });
      actionsHtml += openBtnHtml(ua.id, ua.oldTarget, lang, oldLabel, 'old', `${ua.id}:old`);
    }
  } else if (ua.target && (ua.target.type === 'node' || ua.target.type === 'file')) {
    actionsHtml = openBtnHtml(ua.id, ua.target, lang, t(lang, 'fg.action.openDiff'), ua.side, ua.id);
  } else {
    actionsHtml = `<button type="button" class="btn outline tiny" data-action="fg-scope">${h(t(lang, 'fg.action.viewScope'))}</button>`;
  }

  return `<article class="fg-flat-item ${cls}" data-fg-item-id="${h(ua.id)}">
    <div class="fg-flat-main">
      <div class="fg-top-row">
        ${kindBadge}
        ${signalBadgeHtml(ua.epistemic, ua.stale, lang)}
      </div>
      <h3 class="fg-flat-title">${h(ua.title)}</h3>
      <p class="fg-note">${h(ua.reason)}</p>
      ${missingSideHtml}
    </div>
    <div class="fg-actions">${actionsHtml}</div>
  </article>`;
}

export function renderFlowGroups(
  flowGroups,
  { tab = 'priority', expanded = false, collapsed = false, lang = 'en' } = {},
) {
  if (!flowGroups) return '';
  const activeTab = ['priority', 'risk', 'shared', 'unassigned'].includes(tab) ? tab : 'priority';
  const c = flowGroups.counts || {};

  if (flowGroups.fullRevoked) {
    const nc = flowGroups.neutralCard;
    return `<div class="fg-head">
        <div class="fg-head-text">
          <h2>${h(t(lang, 'fg.title'))}</h2>
          <small>${h(t(lang, 'fg.subtitle'))}</small>
        </div>
      </div>
      <div class="fg-banner is-neutral" id="fg-neutral-revoked" role="status">
        <strong>${h(nc?.name || t(lang, 'fg.fullRevoked.title'))}</strong>
        <span>${h(nc?.reason || t(lang, 'fg.fullRevoked.reason'))}</span>
      </div>`;
  }

  const countsBar = `<div class="fg-counts-bar" id="fg-counts-bar">
    <span class="fg-pill">${h(t(lang, 'fg.count.unique', { count: c.unique || 0 }))}</span>
    <span class="fg-pill is-eq">${h(t(lang, 'fg.count.breakdown', { ast: c.astUnits || 0, hunk: c.uncoveredHunks || 0, file: c.fileLevelUnits || 0 }))}</span>
    <span class="fg-pill">${h(t(lang, 'fg.count.assigned', { count: c.assignedUnique || 0 }))}</span>
    <span class="fg-pill">${h(t(lang, 'fg.count.shared', { count: c.shared || 0 }))}</span>
    <span class="fg-pill">${h(t(lang, 'fg.count.unassigned', { count: c.unassigned || 0 }))}</span>
    <span class="fg-pill">${h(t(lang, 'fg.count.flows', { count: c.flows || 0 }))}</span>
    ${(c.stale || 0) > 0 ? `<span class="fg-pill is-stale">${h(t(lang, 'fg.count.stale', { count: c.stale }))}</span>` : ''}
    <div class="fg-invariant">${h(
      t(lang, 'fg.count.invariant', {
        u: c.unique || 0,
        ast: c.astUnits || 0,
        hunk: c.uncoveredHunks || 0,
        file: c.fileLevelUnits || 0,
        assigned: c.assignedUnique || 0,
        unassigned: c.unassigned || 0,
        shared: c.shared || 0,
      }),
    )}</div>
  </div>`;

  const prSigs = Array.isArray(flowGroups.prLevelSignals) ? flowGroups.prLevelSignals : [];
  const prStrip = prSigs.length
    ? `<div class="fg-pr-level-strip ${prSigs[0].epistemic === 'evidenced' ? 'ep-evidenced' : 'ep-missing_data'}" id="fg-pr-level-strip">
        <div class="fg-pr-level-head">
          <span class="fg-pr-level-title">${h(t(lang, 'fg.prLevel.title'))}</span>
          <span class="fg-badge fg-badge-pr">${h(t(lang, 'fg.prLevel.badge'))}</span>
        </div>
        ${prSigs
          .map(
            (sig) => `<div class="fg-pr-level-row">
              <div class="fg-pr-level-main">${signalBadgeHtml(sig.epistemic, sig.stale, lang)}<span>${h(sig.label)}</span></div>
              <button type="button" class="btn outline tiny" data-action="fg-ci-scope" data-fg-ci-id="${h(sig.id)}">${h(t(lang, 'fg.action.inspectCiScope'))}</button>
            </div>`,
          )
          .join('')}
      </div>`
    : '';

  const notSafeBanner = flowGroups.zeroFlowsIncomplete
    ? `<div class="fg-banner is-missing" id="fg-not-safe-banner" role="alert">
        <strong>${h(t(lang, 'fg.zeroIncomplete.title'))}</strong>
        <span>${h(t(lang, 'fg.zeroIncomplete.sub'))}</span>
      </div>`
    : '';

  let bodyHtml = '';
  if (!collapsed) {
    const tabs = [
      ['priority', t(lang, 'fg.tab.priority', { count: (flowGroups.flows || []).length })],
      ['risk', t(lang, 'fg.tab.risk', { count: (flowGroups.riskFlows || []).length })],
      ['shared', t(lang, 'fg.tab.shared', { count: (flowGroups.sharedChanges || []).length })],
      ['unassigned', t(lang, 'fg.tab.unassigned', { count: (flowGroups.unassigned || []).length })],
    ];
    const tabsHtml = `<div class="fg-tabs" role="tablist">
      ${tabs
        .map(
          ([k, label]) =>
            `<button type="button" role="tab" aria-selected="${activeTab === k ? 'true' : 'false'}" class="fg-tab${activeTab === k ? ' active' : ''}" data-action="fg-tab" data-val="${h(k)}">${h(label)}</button>`,
        )
        .join('')}
    </div>`;

    const visible = getFlowGroupsTabItems(flowGroups, activeTab, expanded);
    let listHtml = '';
    let footerHtml = '';

    if (activeTab === 'priority' || activeTab === 'risk') {
      const fullList = activeTab === 'risk' ? flowGroups.riskFlows || [] : flowGroups.flows || [];
      listHtml = visible.length
        ? visible.map((fl) => renderFlowCard(fl, lang)).join('')
        : `<p class="fg-empty">${h(t(lang, 'fg.emptyTab'))}</p>`;
      if (fullList.length > 3) {
        footerHtml = `<div class="fg-footer">
          <span>${visible.length}/${fullList.length}</span>
          <button type="button" class="btn outline tiny" id="fg-expand-btn" data-action="fg-expand">${h(
            expanded ? t(lang, 'fg.action.showTop3') : t(lang, 'fg.action.showAll', { count: fullList.length }),
          )}</button>
        </div>`;
      }
    } else if (activeTab === 'shared') {
      listHtml = visible.length
        ? visible.map((sh) => renderSharedItem(sh, lang)).join('')
        : `<p class="fg-empty">${h(t(lang, 'fg.emptyTab'))}</p>`;
    } else {
      listHtml = visible.length
        ? visible.map((ua) => renderUnassignedItem(ua, lang)).join('')
        : `<p class="fg-empty">${h(t(lang, 'fg.emptyTab'))}</p>`;
    }

    bodyHtml = `${tabsHtml}<div class="fg-list" id="fg-item-list">${listHtml}</div>${footerHtml}`;
  }

  return `<div class="fg-head">
      <div class="fg-head-text">
        <h2>${h(t(lang, 'fg.title'))}</h2>
        <small>${h(t(lang, 'fg.subtitle'))}</small>
      </div>
      <div class="fg-head-right">
        <button type="button" class="btn outline tiny" id="fg-collapse-btn" data-action="fg-collapse">${h(
          collapsed ? t(lang, 'fg.expand') : t(lang, 'fg.collapse'),
        )}</button>
      </div>
    </div>
    ${countsBar}
    ${prStrip}
    ${notSafeBanner}
    ${bodyHtml}`;
}
