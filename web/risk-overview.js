// Browser UI renderer for DF-701 risk-first PR overview (#risk-overview).
import { getOverviewTabItems } from '../src/risk-overview.mjs';
import { t } from '../src/i18n.mjs';
import { esc as h } from './ui.js';

function badgeHtml(item, lang) {
  if (item.stale) {
    return `<span class="ro-badge ro-badge-stale">${h(t(lang, 'overview.badge.stale'))}</span>`;
  }
  if (item.epistemic === 'evidence') {
    return `<span class="ro-badge ro-badge-evidence">${h(t(lang, 'overview.badge.evidence'))}</span>`;
  }
  if (item.epistemic === 'missing_data') {
    return `<span class="ro-badge ro-badge-missing">${h(t(lang, 'overview.badge.missing_data'))}</span>`;
  }
  return `<span class="ro-badge ro-badge-inference">${h(t(lang, 'overview.badge.inference'))}</span>`;
}

function actionButtonHtml(item, lang) {
  const tg = item.target;
  if (!tg) return '';
  if (tg.type === 'reload') {
    return `<button type="button" class="btn primary tiny" data-action="overview-reload">${h(t(lang, 'overview.action.reloadLatest'))}</button>`;
  }
  if (tg.type === 'scope') {
    return `<button type="button" class="btn outline tiny" data-action="overview-scope">${h(t(lang, 'overview.action.viewScope'))}</button>`;
  }
  if (tg.type === 'node' || tg.type === 'file') {
    const label = tg.oldSnapshot
      ? t(lang, 'overview.action.viewOldSnapshot')
      : t(lang, 'overview.action.viewCode');
    const cls = tg.oldSnapshot ? 'outline tiny' : 'primary tiny';
    return `<button type="button" class="btn ${cls}" data-action="overview-go" data-id="${h(item.id)}">${h(label)}</button>`;
  }
  return '';
}

function renderItem(item, lang) {
  const epClass = item.stale ? 'is-stale' : `ep-${item.epistemic}`;
  const pLabel = t(lang, `overview.priority.${item.priorityRank}`);
  const act = actionButtonHtml(item, lang);
  return `<article class="ro-item ${epClass}" data-overview-id="${h(item.id)}" data-epistemic="${h(item.stale ? 'stale' : item.epistemic)}">
    <div class="ro-item-main">
      <div class="ro-item-top">
        ${badgeHtml(item, lang)}
        <span class="ro-priority">${h(pLabel)}</span>
      </div>
      <h3 class="ro-item-title">${h(item.title)}</h3>
      <p class="ro-item-reason"><strong>${h(t(lang, 'overview.label.why'))}</strong> ${h(item.reason)}</p>
      <div class="ro-item-meta"><span><strong>${h(t(lang, 'overview.label.source'))}</strong> ${h(item.sourceLabel)}</span></div>
    </div>
    ${act ? `<div class="ro-item-actions">${act}</div>` : ''}
  </article>`;
}

export function renderOldSnapshotBanner(oldHeadSha, newHeadSha, lang = 'en') {
  return `<div class="ro-old-snap-banner" role="alert">${h(
    t(lang, 'overview.oldSnapshotBanner', {
      oldSha: oldHeadSha || 'old',
      newSha: newHeadSha || 'latest',
    }),
  )}</div>`;
}

export function renderRiskOverview(overview, { filter = 'priority', lang = 'en' } = {}) {
  if (!overview) return '';
  const c = overview.counts || {};
  const activeFilter = ['priority', 'blockers', 'risks', 'missing', 'remaining', 'all'].includes(filter)
    ? filter
    : 'priority';

  const tabs = [
    ['priority', t(lang, 'overview.tab.priority')],
    ['blockers', t(lang, 'overview.tab.blockers', { count: c.blockers || 0 })],
    ['risks', t(lang, 'overview.tab.risks', { count: c.risks || 0 })],
    ['missing', t(lang, 'overview.tab.missing', { count: c.missingData || 0 })],
    ['remaining', t(lang, 'overview.tab.remaining', { count: c.remaining || 0 })],
    ['all', t(lang, 'overview.tab.all', { count: c.all || 0 })],
  ];

  const visible = getOverviewTabItems(overview, activeFilter);
  const zeroRiskBanner = overview.zeroRisksButIncomplete
    ? `<div class="ro-banner is-missing" id="overview-zero-risk-banner" role="status">
        <div class="ro-banner-body">
          <strong>${h(t(lang, 'overview.zeroIncomplete.title'))}</strong>
          <span>${h(t(lang, 'overview.zeroIncomplete.sub'))}</span>
        </div>
      </div>`
    : overview.allClearInVerifiedScope
      ? `<div class="ro-banner is-clean" id="overview-clean-banner" role="status">
          <div class="ro-banner-body">
            <strong>${h(t(lang, 'overview.clean.title'))}</strong>
            <span>${h(t(lang, 'overview.clean.sub'))}</span>
          </div>
        </div>`
      : '';

  const neutralBanner =
    !overview.fullRevoked && overview.neutralRevokedBlockers > 0
      ? `<div class="ro-banner is-neutral" id="overview-neutral-revoked" role="status">
          <div class="ro-banner-body">
            <strong>${h(t(lang, 'overview.neutralHiddenBlockers', { count: overview.neutralRevokedBlockers }))}</strong>
          </div>
        </div>`
      : '';

  const overflowBanner =
    activeFilter === 'priority' && overview.overflowBlockersCount > 0
      ? `<div class="ro-banner is-overflow" id="overview-overflow-banner" role="alert">
          <div class="ro-banner-body">
            <strong>${h(t(lang, 'overview.overflow.title', { count: overview.overflowBlockersCount }))}</strong>
            <span>${h(
              t(lang, 'overview.overflow.sub', {
                shown: overview.shownBlockersInTop5,
                total: overview.totalBlockers,
              }),
            )}</span>
          </div>
          <button type="button" class="btn primary tiny" id="overview-all-blockers-btn" data-action="overview-all-blockers">${h(
            t(lang, 'overview.overflow.btn', { total: overview.totalBlockers }),
          )}</button>
        </div>`
      : '';

  const remainingFooter =
    activeFilter === 'priority' && (c.remaining || 0) > 0
      ? `<div class="ro-footer">
          <span>${h(t(lang, 'overview.remainingSummary', { count: c.remaining }))}</span>
          <button type="button" class="btn outline tiny" data-action="overview-filter" data-val="remaining">${h(
            t(lang, 'overview.action.viewRemaining', { count: c.remaining }),
          )}</button>
        </div>`
      : '';

  return `<div class="ro-head">
      <div class="ro-head-text">
        <h2>${h(t(lang, 'overview.title'))}</h2>
        <small>${h(t(lang, 'overview.subtitle'))}</small>
      </div>
      <div class="ro-counts" aria-label="Signal counts">
        <span class="ro-badge ro-badge-evidence">■ ${h(t(lang, 'overview.count.evidence', { count: c.evidence || 0 }))}</span>
        <span class="ro-badge ro-badge-missing">▲ ${h(t(lang, 'overview.count.missing', { count: c.missingData || 0 }))}</span>
        <span class="ro-badge ro-badge-inference">◆ ${h(t(lang, 'overview.count.inference', { count: c.inference || 0 }))}</span>
        ${c.stale > 0 ? `<span class="ro-badge ro-badge-stale">${h(t(lang, 'overview.count.stale', { count: c.stale }))}</span>` : ''}
      </div>
    </div>
    <div class="ro-tabs" role="tablist">
      ${tabs
        .map(
          ([key, label]) =>
            `<button type="button" class="ro-tab${activeFilter === key ? ' active' : ''}" data-action="overview-filter" data-val="${key}" aria-pressed="${activeFilter === key}">${h(label)}</button>`,
        )
        .join('')}
    </div>
    ${zeroRiskBanner}
    ${neutralBanner}
    <div class="ro-list">
      ${visible.length ? visible.map((it) => renderItem(it, lang)).join('') : `<p class="ro-empty">${h(t(lang, 'overview.emptyTab'))}</p>`}
    </div>
    ${overflowBanner}
    ${remainingFooter}`;
}
