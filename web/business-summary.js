// Browser UI renderer for DF-702 PR business summary (#business-summary).
import { getSummaryTabItems } from '../src/business-summary.mjs';
import { t } from '../src/i18n.mjs';
import { esc as h } from './ui.js';

function badgeHtml(epistemic, stale, lang) {
  if (stale) {
    return `<span class="bsum-badge bsum-badge-stale">${h(t(lang, 'bsum.badge.stale'))}</span>`;
  }
  if (epistemic === 'stated_req') {
    return `<span class="bsum-badge bsum-badge-stated">${h(t(lang, 'bsum.badge.stated_req'))}</span>`;
  }
  if (epistemic === 'evidenced' || epistemic === 'evidence') {
    return `<span class="bsum-badge bsum-badge-evidence">${h(t(lang, 'bsum.badge.evidenced'))}</span>`;
  }
  if (epistemic === 'missing_data') {
    return `<span class="bsum-badge bsum-badge-missing">${h(t(lang, 'bsum.badge.missing_data'))}</span>`;
  }
  return `<span class="bsum-badge bsum-badge-inference">${h(t(lang, 'bsum.badge.inference'))}</span>`;
}

function actionBtnHtml(item, lang) {
  const tg = item.target;
  if (!tg) return '';
  if (tg.type === 'reload') {
    return `<button type="button" class="btn primary tiny" data-action="bsum-reload">${h(t(lang, 'bsum.action.reloadLatest'))}</button>`;
  }
  if (tg.type === 'scope') {
    return `<button type="button" class="btn outline tiny" data-action="bsum-scope">${h(t(lang, 'bsum.action.viewScope'))}</button>`;
  }
  if (tg.type === 'node' || tg.type === 'file') {
    const label = tg.oldSnapshot
      ? t(lang, 'bsum.action.viewOldSnapshot')
      : t(lang, 'bsum.action.viewCode');
    const cls = tg.oldSnapshot ? 'outline tiny' : 'primary tiny';
    return `<button type="button" class="btn ${cls}" data-action="bsum-go" data-id="${h(item.id)}" data-kind="${h(item.kind)}">${h(label)}</button>`;
  }
  return '';
}

function renderBehaviorItem(item, lang) {
  const epCls = item.stale ? 'is-stale' : `ep-${item.epistemic}`;
  const statedHtml = item.statedReq
    ? `<div class="bsum-stated-req">${badgeHtml('stated_req', false, lang)}<span><strong>${h(t(lang, 'bsum.label.statedReq'))}:</strong> ${h(item.statedReq.text)} (${h(item.statedReq.sourceLabel)})</span></div>`
    : '';
  const ciNoteHtml = item.ciJobNote
    ? `<div class="bsum-ci-note">${h(item.ciJobNote)}</div>`
    : '';
  const act = actionBtnHtml(item, lang);
  return `<article class="bsum-item ${epCls}" data-bsum-id="${h(item.id)}" data-bsum-kind="behavior" data-epistemic="${h(item.stale ? 'stale' : item.epistemic)}">
    <div class="bsum-item-main">
      <div class="bsum-item-top">
        ${badgeHtml(item.epistemic, item.stale, lang)}
        <span class="bsum-priority">P${h(String(item.priorityRank))}</span>
      </div>
      <h3 class="bsum-item-title">${h(item.title)}</h3>
      ${statedHtml}
      ${ciNoteHtml}
      <div class="bsum-ba-grid">
        <div class="bsum-ba-box ${item.stale ? 'is-stale' : `ep-${item.before.epistemic}`}">
          <div class="bsum-ba-head"><span class="bsum-ba-label">${h(t(lang, 'bsum.label.before'))}</span>${badgeHtml(item.before.epistemic, item.stale, lang)}</div>
          <div class="bsum-ba-text">${h(item.before.text)}</div>
          <div class="bsum-ba-src">${h(item.before.sourceLabel || '—')}</div>
        </div>
        <div class="bsum-ba-box ${item.stale ? 'is-stale' : `ep-${item.after.epistemic}`}">
          <div class="bsum-ba-head"><span class="bsum-ba-label">${h(t(lang, 'bsum.label.after'))}</span>${badgeHtml(item.after.epistemic, item.stale, lang)}</div>
          <div class="bsum-ba-text">${h(item.after.text)}</div>
          <div class="bsum-ba-src">${h(item.after.sourceLabel || '—')}</div>
        </div>
      </div>
    </div>
    ${act ? `<div class="bsum-item-actions">${act}</div>` : ''}
  </article>`;
}

function renderFlowItem(item, lang) {
  const epCls = item.stale ? 'is-stale' : `ep-${item.epistemic}`;
  const segParts = (item.segments || []).map((seg) =>
    seg.map((n) => `<span class="bsum-flow-node">${h(n.label)}</span>`).join('<span class="bsum-flow-arrow" aria-hidden="true">→</span>'),
  );
  const chainHtml = segParts.join(`<span class="bsum-flow-gap">${h(t(lang, 'bsum.badge.interrupted'))}</span>`);
  const edgeLabels = (item.edgesOut || []).length
    ? item.edgesOut.map((e) => `${e.from}→${e.to}`).join(', ')
    : '—';
  const act = actionBtnHtml(item, lang);
  return `<article class="bsum-item ${epCls}" data-bsum-id="${h(item.id)}" data-bsum-kind="flow" data-epistemic="${h(item.stale ? 'stale' : item.epistemic)}">
    <div class="bsum-item-main">
      <div class="bsum-item-top">
        ${badgeHtml(item.epistemic, item.stale, lang)}
        ${item.chainInterrupted ? `<span class="bsum-badge bsum-badge-interrupted">${h(t(lang, 'bsum.badge.interrupted'))}</span>` : ''}
        <span class="bsum-priority">P${h(String(item.priorityRank))}</span>
      </div>
      <h3 class="bsum-item-title">${h(item.title)}</h3>
      <p class="bsum-item-reason">${h(item.reason)}</p>
      <div class="bsum-flow-chain">${chainHtml}</div>
      <div class="bsum-item-meta"><span><strong>${h(t(lang, 'bsum.label.edges'))}</strong> ${h(edgeLabels)}</span><span><strong>${h(t(lang, 'bsum.label.source'))}</strong> ${h(item.sourceLabel)}</span></div>
    </div>
    ${act ? `<div class="bsum-item-actions">${act}</div>` : ''}
  </article>`;
}

function renderQuestionItem(item, lang) {
  const epCls = item.stale ? 'is-stale' : `ep-${item.epistemic}`;
  const act = actionBtnHtml(item, lang);
  return `<article class="bsum-item ${epCls}" data-bsum-id="${h(item.id)}" data-bsum-kind="${h(item.kind)}" data-epistemic="${h(item.stale ? 'stale' : item.epistemic)}">
    <div class="bsum-item-main">
      <div class="bsum-item-top">
        ${badgeHtml(item.epistemic, item.stale, lang)}
        <span class="bsum-priority">P${h(String(item.priorityRank))}</span>
      </div>
      <h3 class="bsum-item-title">${h(item.title)}</h3>
      <p class="bsum-item-reason"><strong>${h(t(lang, 'bsum.label.verify'))}</strong> ${h(item.verifyText || '')}</p>
      <div class="bsum-item-meta"><span><strong>${h(t(lang, 'bsum.label.source'))}</strong> ${h(item.sourceLabel)}</span></div>
    </div>
    ${act ? `<div class="bsum-item-actions">${act}</div>` : ''}
  </article>`;
}

export function renderBusinessSummary(
  summary,
  overview = null,
  { tab = 'behavior', expanded = false, collapsed = false, lang = 'en' } = {},
) {
  if (!summary) return '';
  const c = summary.counts || {};
  const activeTab = ['behavior', 'flows', 'questions'].includes(tab) ? tab : 'behavior';
  const totalBlockers = Number.isSafeInteger(overview?.totalBlockers)
    ? overview.totalBlockers
    : Number.isSafeInteger(summary.totalBlockers)
      ? summary.totalBlockers
      : 0;
  const topBlocker = overview?.blockers?.[0] || summary.topBlocker || null;

  const countsHtml = `<div class="bsum-counts" aria-label="Business summary counts">
    <span class="bsum-badge bsum-badge-stated">${h(t(lang, 'bsum.count.stated', { count: c.stated || 0 }))}</span>
    <span class="bsum-badge bsum-badge-evidence">${h(t(lang, 'bsum.count.evidenced', { count: c.evidenced || 0 }))}</span>
    <span class="bsum-badge bsum-badge-inference">${h(t(lang, 'bsum.count.inference', { count: c.inference || 0 }))}</span>
    <span class="bsum-badge bsum-badge-missing">${h(t(lang, 'bsum.count.missing', { count: c.missing || 0 }))}</span>
    ${(c.stale || 0) > 0 ? `<span class="bsum-badge bsum-badge-stale">${h(t(lang, 'bsum.count.stale', { count: c.stale }))}</span>` : ''}
  </div>`;

  const blockerBarHtml =
    !summary.fullRevoked && totalBlockers > 0 && topBlocker
      ? `<div class="bsum-blocker-bar" id="bsum-blocker-bar" role="alert">
          <div class="bsum-blocker-bar-main">
            <strong>${h(t(lang, 'bsum.blockerBar.title', { count: totalBlockers }))}</strong>
            <span>${h(t(lang, 'bsum.blockerBar.sub'))}</span>
          </div>
          <div class="bsum-blocker-bar-actions">
            <button type="button" class="btn primary tiny" id="bsum-view-top-blocker" data-action="bsum-top-blocker" data-id="${h(topBlocker.id)}">${h(t(lang, 'bsum.blockerBar.viewTop'))}</button>
            <button type="button" class="btn outline tiny" id="bsum-jump-blockers" data-action="bsum-jump-blockers">${h(t(lang, 'bsum.blockerBar.jump', { count: totalBlockers }))}</button>
          </div>
        </div>`
      : '';

  let bodyHtml = '';
  if (!collapsed) {
    if (summary.fullRevoked) {
      bodyHtml = `<div class="bsum-list" id="bsum-item-list">${renderQuestionItem(summary.neutralCard, lang)}</div>`;
    } else {
      const behaviors = summary.behaviors || [];
      const flows = summary.flows || [];
      const questions = summary.questions || [];
      const activeList = activeTab === 'flows' ? flows : activeTab === 'questions' ? questions : behaviors;
      const visible = getSummaryTabItems(summary, activeTab, expanded);

      const oneLine = `<div class="bsum-oneline" id="bsum-oneline">${h(
        t(lang, 'bsum.oneline', {
          b: behaviors.length,
          f: flows.length,
          q: questions.length,
          cf: c.conflicts || 0,
        }),
      )}</div>`;

      const tabsHtml = [
        ['behavior', t(lang, 'bsum.tab.behavior', { count: behaviors.length })],
        ['flows', t(lang, 'bsum.tab.flows', { count: flows.length })],
        ['questions', t(lang, 'bsum.tab.questions', { count: questions.length })],
      ]
        .map(
          ([k, label]) =>
            `<button type="button" role="tab" aria-selected="${activeTab === k ? 'true' : 'false'}" class="bsum-tab${activeTab === k ? ' active' : ''}" data-action="bsum-tab" data-value="${h(k)}">${h(label)}</button>`,
        )
        .join('');

      const zeroBanner = summary.zeroSignalsButIncomplete
        ? `<div class="bsum-banner is-missing" id="bsum-zero-incomplete-banner" role="status">
            <strong>${h(t(lang, 'bsum.zeroIncomplete.title'))}</strong>
            <span>${h(t(lang, 'bsum.zeroIncomplete.sub'))}</span>
          </div>`
        : '';

      const neutralBanner =
        summary.neutralHiddenCount > 0
          ? `<div class="bsum-banner is-neutral" id="bsum-neutral-hidden" role="status">
              <strong>${h(t(lang, 'bsum.neutralHidden', { count: summary.neutralHiddenCount }))}</strong>
            </div>`
          : '';

      const itemsHtml = visible.length
        ? visible
            .map((it) => {
              if (it.kind === 'behavior') return renderBehaviorItem(it, lang);
              if (it.kind === 'flow') return renderFlowItem(it, lang);
              return renderQuestionItem(it, lang);
            })
            .join('')
        : `<p class="bsum-empty">${h(t(lang, 'bsum.emptyTab'))}</p>`;

      const footerHtml =
        activeList.length > 2
          ? `<div class="bsum-footer">
              <span>${visible.length}/${activeList.length}</span>
              <button type="button" class="btn outline tiny" id="bsum-expand-btn" data-action="bsum-expand">${h(
                expanded ? t(lang, 'bsum.action.showTop2') : t(lang, 'bsum.action.showAll', { count: activeList.length }),
              )}</button>
            </div>`
          : '';

      bodyHtml = `${oneLine}
        <div class="bsum-tabs" id="bsum-tabs" role="tablist">${tabsHtml}</div>
        ${zeroBanner}
        ${neutralBanner}
        <div class="bsum-list" id="bsum-item-list">${itemsHtml}</div>
        ${footerHtml}`;
    }
  }

  return `<div class="bsum-head">
      <div class="bsum-head-text">
        <h2>${h(t(lang, 'bsum.title'))}</h2>
        <small>${h(t(lang, 'bsum.subtitle'))}</small>
      </div>
      <div class="bsum-head-right">
        ${countsHtml}
        <button type="button" class="btn outline tiny" id="bsum-collapse-btn" data-action="bsum-collapse">${h(
          collapsed ? t(lang, 'bsum.expand') : t(lang, 'bsum.collapse'),
        )}</button>
      </div>
    </div>
    ${blockerBarHtml}
    ${bodyHtml}`;
}
