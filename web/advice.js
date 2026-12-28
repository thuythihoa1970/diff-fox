import { esc as h, ico, btn } from './ui.js';
import { aiResult } from './ai.js';
import { resolveCitationTarget } from './ai-state.js';
import { getTiers } from '../src/advice.mjs';
import { t } from '../src/i18n.mjs';

const verdictIcon = { changes: 'CircleAlert', review: 'TriangleAlert', ready: 'CircleCheck' };
const counts = (c, lang) =>
  [
    c.block && t(lang, 'advice.count.block', { count: c.block }),
    c.check && t(lang, 'advice.count.check', { count: c.check }),
    c.tip && t(lang, 'advice.count.tip', { count: c.tip }),
    c.accepted && t(lang, 'advice.count.accepted', { count: c.accepted }),
  ]
    .filter(Boolean)
    .join(' · ');

export function banner(result, compact = false, lang = 'en') {
  const { status, reason, items, label } = result;
  const detail = items[0]?.rule === 'test' ? items[0].detail : reason;
  const cta = items.length ? t(lang, 'advice.seeSuggestions', { count: items.length }) : t(lang, 'advice.seeReason');
  return `<button type="button" data-action="advice" class="verdict ${status} ${compact ? 'compact' : ''}">
    <span class="verdict-icon">${ico(verdictIcon[status], 22)}</span>
    <span class="verdict-text"><strong>${h(label)}</strong>
      <span title="${h(detail)}">${h(detail)}</span></span>
    <span class="see-suggestions">${h(cta)}${ico('ChevronRight', 16)}</span></button>`;
}

function card(item, i, nodes, model, lang) {
  const tierLabels = getTiers(lang);
  const files = model.files;
  const n = nodes.get(item.node);
  const file = files.findIndex((f) => item.location?.startsWith(f.path + ':'));
  const isAiCitation = item.rule === 'ai' && Boolean(item.quote);
  const nav = isAiCitation ? resolveCitationTarget(model, item) : null;
  const canInspect = isAiCitation ? nav.ok : Boolean(item.row || n || file >= 0);
  const attribute = 'data-i="' + i + '"';
  const canReview = (item.kind === 'check' || item.rule === 'ai') && item.rule !== 'test';
  const reasonText = item.reasoning ? t(lang, `advice.reasoning.${item.reasoning}`) : '';
  const originText = item.origin === 'manual' ? t(lang, 'advice.originManual') : t(lang, 'advice.originApi');
  const sideText = nav?.ok ? t(lang, nav.side === 'old' ? 'common.beforePr' : 'common.afterPr') : '';
  return `<article class="proposal tier-${item.tier}">
    <div class="proposal-label"><span>${h(tierLabels[item.tier])}</span>
      <code>${h(item.location)}</code></div>
    <h3>${h(item.title)}</h3>
    ${item.prior ? `<small>${h(t(lang, 'advice.priorConfirmed'))}</small>` : ''}
    ${item.quote ? `<p class="ai-trust">${h(t(lang, 'advice.matchedLine'))} · ${h(reasonText)}<br>${h(originText)} · ${h(item.provider)} · ${h(item.model)}${nav?.ok ? ` · ${h(t(lang, 'advice.target', { path: nav.path, side: sideText, line: nav.line }))}` : ''}</p>` : ''}
    ${item.quote ? '<pre class="ai-quote">' + h(item.quote) + '</pre>' : ''}
    ${isAiCitation && !nav.ok ? `<p class="citation-invalid" role="status">${h(t(lang, 'advice.citationInvalid', { reason: nav.reason, message: nav.message }))}</p>` : ''}
    <p>${h(item.detail)}</p>
    ${(item.relatedCases || []).map((c) => `<p class="ai-compare">${h(t(lang, 'advice.compare', { test: c.test, actual: c.actual ?? t(lang, 'advice.notAvailable'), expected: c.expected ?? t(lang, 'advice.notAvailable'), state: t(lang, c.state === 'unknown' ? 'advice.caseUnknown' : c.state === 'pass' ? 'advice.casePass' : 'advice.caseFail') }))}</p>`).join('')}
    <div class="suggestion">${ico('ListChecks', 19)}<span>${h(item.action)}</span></div>
    ${item.note ? `<p><strong>${h(t(lang, 'advice.reviewerLabel'))}</strong> · ${h(item.note)}</p>` : ''}
    <div class="row wrap">
      ${canInspect ? btn('inspect-advice', h(t(lang, item.row ? 'advice.viewItem' : 'advice.viewCode')), item.row ? 'Target' : 'CodeXml', 'outline', attribute) : ''}
      ${btn('copy-advice', h(t(lang, 'advice.copyComment')), 'Copy', 'outline', attribute)}
      ${canReview ? btn('rate-advice', h(t(lang, item.tier === 'check' ? 'advice.rate' : 'advice.changeRate')), 'ClipboardCheck', 'link', attribute) : ''}
    </div>
  </article>`;
}

export function board(result, model, nodes, filter = 'all', page = 0, ai, importMeta = null, lang = 'en') {
  const tierLabels = getTiers(lang);
  const { counts: c, items, pending } = result;
  const groups = [
    ['all', t(lang, 'advice.filterAll'), items.length],
    ['ai', t(lang, 'advice.filterAi'), items.filter((f) => f.rule === 'ai').length],
    ...Object.keys(tierLabels).map((k) => [k, tierLabels[k], c[k]]),
  ].filter((g) => g[2]);
  const filtered = items
    .map((item, i) => ({ item, i }))
    .filter(
      ({ item }) => filter === 'all' || filter === item.tier || (filter === 'ai' && item.rule === 'ai'),
    );
  const size = 20;
  const visible = filtered.slice(page * size, (page + 1) * size);
  const controls =
    filtered.length <= size
      ? ''
      : `<div class="row wrap">
  ${page ? btn('page-advice', h(t(lang, 'advice.prevPage')), '', 'outline', 'data-i="' + (page - 1) + '"') : ''}
  <small>${h(t(lang, 'advice.pageOf', { page: page + 1, total: Math.ceil(filtered.length / size) }))}</small>
  ${(page + 1) * size < filtered.length ? btn('page-advice', h(t(lang, 'advice.nextPage')), '', 'outline', 'data-i="' + (page + 1) + '"') : ''}</div>`;
  const checks = model.metadata.checks || [];
  const scope = checks.length
    ? t(lang, 'advice.checksScope', {
        passed: checks.filter((ck) => ck.status === 'passed').length,
        total: checks.length,
        source: t(lang, model.metadata.demo ? 'advice.checksDemo' : 'advice.checksAttached'),
      })
    : t(lang, 'advice.checksNone');
  const historyNotice =
    !ai && importMeta?.mode === 'readOnlyHistory' && importMeta?.verificationLimits?.length
      ? `<div class="ai-block-banner" role="status"><b>${h(t(lang, 'advice.readOnlyHistory'))}</b><ul>${importMeta.verificationLimits.map((lim) => `<li>${h(lim)}</li>`).join('')}</ul></div>`
      : '';
  return `<div class="board">
      <div class="row heading-${result.status}">${ico(verdictIcon[result.status], 22)}<strong>${h(result.label)}</strong></div>
      <p>${h(counts(c, lang)) || h(result.reason)}</p>
      <small>${h(scope)}</small>${historyNotice}${aiResult(ai, model.files.length)}
      ${items.length ? `<div class="filter-bar">${groups.map(([v, label, k]) => btn('filter-advice', h(label) + ' ' + k, '', filter === v ? 'selected' : '', `data-val="${v}" aria-pressed="${filter === v}"`)).join('')}</div>` : ''}
      <div class="proposals">${visible.map(({ item, i }) => card(item, i, nodes, model, lang)).join('')}</div>${controls}
      ${pending.length ? `<div class="remaining"><h3>${h(t(lang, 'advice.pendingHeading'))}</h3><ul>${pending.map((p) => '<li>' + h(p) + '</li>').join('')}</ul></div>` : ''}
      <p class="hint">${h(t(lang, 'advice.footerHint'))}</p>
  </div>`;
}
