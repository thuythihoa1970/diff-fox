import { esc as h, btn, ico, $ } from './ui.js';
import { revisionOf } from '../src/evidence.mjs';
import { recordProof } from '../src/decisions.mjs';
import { modes } from '../src/behavior.mjs';
import { t, normalizeLocale } from '../src/i18n.mjs';
const icons = { fail: 'CircleAlert', unknown: 'CircleDot', pass: 'CircleCheck' };
const state = (c, lang) => `<span class="ev-tag ev-${c.state}">${ico(icons[c.state], 15)}${h(t(lang, `ev.state.${c.state}`))}</span>`;
const act = (a, label, i, icon = '', cls = 'link tiny') => btn(a, h(label), icon, cls, 'data-i="' + i + '"');
const money = (c, v, lang) =>
  v == null || v === ''
    ? '—'
    : c.scenario && ('observedUSD' in (c.scenario.head || {}) || 'observedUSD' in (c.scenario.base || {}))
      ? h(normalizeLocale(lang) === 'vi' ? String(v).replace('.', ',') : String(v)) + ' USD'
      : h(v);
const version = (m) =>
  m.metadata.headSha
    ? m.metadata.baseSha?.slice(0, 8) + ' / ' + m.metadata.headSha.slice(0, 8)
    : revisionOf(m);
const locationFor = (m, c) => {
  const s = c.scenario;
  if (s?.path)
    return {
      path: s.path,
      line: s.line,
      side: m.files.find((f) => f.path === s.path)?.current ? 'current' : 'old',
    };
  const n = m.nodes.find((n) => c.row.ids.includes(n.id) && m.files.some((f) => f.path === n.path));
  if (n) return { path: n.path, line: (n.current || n.old).line, side: n.current ? 'current' : 'old' };
};
function display(c, i, m, lang) {
  const loc = locationFor(m, c);
  const test = c.scenario?.testId;
  const action = t(
    lang,
    c.demo ? 'ev.actViewTest' : c.proof ? 'ev.actReview' : c.scenario ? 'ev.actVerify' : 'ev.actRecord',
  );
  const sourceLabel = t(
    lang,
    c.demo
      ? 'ev.sampleTest'
      : c.scenario
        ? c.proof
          ? 'ev.ciChecked'
          : 'ev.ciUnverified'
        : c.proof
          ? 'ev.manualRecord'
          : 'ev.missingData',
  );
  return `<div class="ev-row">
  <div class="ev-question"><strong>${h(c.row.text)}</strong><small>${h(c.row.requirementId)} · ${h(test || t(lang, 'ev.manualCheck'))}</small></div>
  ${[
    [t(lang, 'common.beforePr'), c.before],
    [t(lang, 'common.afterPr'), c.actual],
    [t(lang, 'common.expected'), c.expected],
  ]
    .map(
      ([title, v], n) =>
        `<div class="ev-value ${n === 1 ? 'ev-current' : ''}" data-label="${h(title)}" title="${h(v)}">${money(c, v, lang)}</div>`,
    )
    .join('')}
  <div class="ev-state" title="${h(c.reason)}">${state(c, lang)} <small>${h(sourceLabel)}</small></div>
  <div class="ev-buttons">${act('evidence', action, i, '', 'outline tiny')}${loc ? act('evidence-code', t(lang, 'advice.viewCode'), i) : act('evidence-row', t(lang, 'ev.actLinkCode'), i)}</div>
 </div>`;
}
export function dashboard(result, model, review, expanded, fold, lang = 'en') {
  const order = { fail: 0, unknown: 1, pass: 2 };
  const list = result.cases.map((c, i) => ({ c, i })).sort((a, b) => order[a.c.state] - order[b.c.state]);
  const count = (k) => list.filter((x) => x.c.state === k).length;
  const summary = ['fail', 'unknown', 'pass']
    .filter((k) => count(k))
    .map((k) => count(k) + ' ' + t(lang, `ev.count.${k}`))
    .join(' · ');
  const imported = review.evidence?.scenarios?.length || 0;
  return `<div class="ev-top"><h2>${ico('ListChecks', 20)} ${h(t(lang, 'ev.title'))}</h2><span class="ev-count">${h(summary)}</span><div class="grow"></div>
 <code title="${h(revisionOf(model))}">${h(version(model))}</code>
 ${review.fixture ? btn('sample-toggle', h(t(lang, model.metadata.sampleCases ? 'ev.sampleToggleOff' : 'ev.sampleToggleOn')), 'FlaskConical', 'link tiny') : model.metadata.headSha ? btn('input-proof', h(t(lang, imported ? 'ev.updateCi' : 'ev.importCi')), 'Upload', 'link tiny') : ''}
 ${list.length ? btn('fold-proof', h(t(lang, fold ? 'ev.showTable' : 'ev.collapseTable')), '', 'link tiny') : ''}</div>
 ${
   !list.length
     ? `<div class="ev-none">${h(t(lang, 'ev.emptyHint'))} ${btn('edit', h(t(lang, 'ev.addReq')), 'Plus', 'outline tiny')}</div>`
     : fold
       ? ''
       : `
 <div class="ev-grid"><div class="ev-row ev-labels"><span>${h(t(lang, 'ev.colReq'))}</span><span>${h(t(lang, 'common.beforePr'))}</span><span>${h(t(lang, 'common.afterPr'))}</span><span>${h(t(lang, 'common.expected'))}</span><span>${h(t(lang, 'ev.colCheck'))}</span><span>${h(t(lang, 'common.compare'))}</span></div>
 ${(expanded ? list : list.slice(0, 5)).map(({ c, i }) => display(c, i, model, lang)).join('')}</div>
 ${list.length > 5 ? btn('more-proof', h(expanded ? t(lang, 'ev.showLess') : t(lang, 'ev.showAll', { count: list.length })), '', 'link ev-more') : ''}`
 }
 ${review.outdated ? `<div class="ev-note">${h(t(lang, 'ev.outdatedNote'))}</div>` : ''}
 ${!review.fixture && !imported ? `<div class="ev-note">${h(t(lang, model.metadata.checks?.length ? 'ev.headOnlyNote' : 'ev.noCiNote'))}${h(t(lang, 'ev.noProofSuffix'))}</div>` : ''}`;
}

export function evidenceCode(c, model) {
  const loc = locationFor(model, c);
  if (!loc) return null;
  const file = model.files.findIndex((f) => f.path === loc.path);
  return file < 0
    ? null
    : {
        file,
        tag: {
          ...loc,
          side: loc.side || 'current',
          location: loc.path + ':' + loc.line,
          title: c.row.text,
          quote: c.scenario?.testId || c.row.requirementId,
          evidence: true,
        },
      };
}

export function showEvidence(c, i, model, modal, apply, lang = 'en') {
  const imported = model.observations?.find(
    (o) => o.key === c.key && o.criterion === c.row.text && o.requirementId === c.row.requirementId,
  );
  const s = c.scenario,
    p = c.proof || (imported ? { ...imported, author: '', reference: '' } : {}),
    design = c.row.design;
  const field = (id, label, placeholder = '', type = 'input') =>
    `<label>${h(label)}${type === 'input' ? `<input name="${id}" maxlength="2000" value="${h(p[id])}" placeholder="${h(placeholder)}">` : `<textarea rows="2" name="${id}" maxlength="2000" placeholder="${h(placeholder)}">${h(p[id])}</textarea>`}</label>`;
  const source = s
    ? `<div class="ev-meta"><strong>${h(s.testId)} · ${h(s.testRevision)}</strong><div>${h(s.environment)} · ${h(JSON.stringify(s.input))}</div>
 ${[
   [t(lang, 'common.before'), s.base],
   [t(lang, 'common.after'), s.head],
 ]
   .map(([n, r]) => `<div>${h(n)} · ${r ? h(r.runId) + ' · ' + h(r.status) : h(t(lang, 'ev.noRunYet'))}</div>`)
   .join('')}
 ${['base', 'head'].some((k) => s[k] && ['testId', 'environment', 'input', 'testRevision'].some((f) => f in s[k])) ? `<details><summary>${h(t(lang, 'ev.runSpecific'))}</summary><pre>` + h(JSON.stringify({ base: s.base, head: s.head }, null, 2)) + '</pre></details>' : ''}</div>`
    : '';
  const fields = `<form id="observation-form" class="ev-form" autocomplete="off">
 ${s ? `<p>${h(t(lang, 'ev.ciPrompt'))}</p>` : ''}
 <div class="ev-pair">${field('author', t(lang, 'ev.author'), t(lang, 'ev.authorPlaceholder'))}${field('reference', t(lang, s ? 'ev.reference' : 'ev.referenceManual'), t(lang, 'ev.refPlaceholder'))}</div>
 ${
   design
     ? '<input name="mode" type="hidden" value="design">'
     : `<label>${h(t(lang, 'ev.modeLabel'))}<select name="mode">${Object.entries(modes)
         .filter(([k]) => k !== 'design')
         .map(
           ([k, v]) => `<option value="${k}" ${k === (p.mode || 'change') ? 'selected' : ''}>${h(v)}</option>`,
         )
         .join('')}</select></label>`
 }
 ${!s ? field('steps', t(lang, design ? 'ev.stepsDesign' : 'ev.stepsRepro'), t(lang, 'ev.stepsPlaceholder'), 'area') : ''}
 <div class="ev-pair">${field('expected', t(lang, 'ev.expectedLabel'), s?.head?.observedUSD ? 'e.g. 21.59' : t(lang, 'ev.actualPlaceholder'))}
 ${!s ? field('actual', t(lang, design ? 'ev.actualDesign' : 'ev.actualLabel'), t(lang, 'ev.actualPlaceholder')) : ''}</div>
 ${!s && !design ? field('before', t(lang, 'ev.beforeRequired')) : ''}
 ${design ? `<label>${h(t(lang, 'ev.designOutcome'))}<select name="outcome"><option value="">${h(t(lang, 'ev.selectOutcome'))}</option><option value="pass" ${p.outcome === 'pass' ? 'selected' : ''}>${h(t(lang, 'ev.state.pass'))}</option><option value="fail" ${p.outcome === 'fail' ? 'selected' : ''}>${h(t(lang, 'ev.state.fail'))}</option></select></label>` : ''}
 <label class="tick"><input name="attested" type="checkbox">${h(t(lang, 'ev.attestCheck'))}</label>
 <div class="error" role="alert" id="proof-error"></div></form>`;
  const dateLocale = normalizeLocale(lang) === 'vi' ? 'vi-VN' : 'en-US';
  modal(
    c.row.requirementId +
      ' · ' +
      h(t(lang, c.demo ? 'ev.modalSample' : s ? 'ev.modalCi' : 'ev.modalManual')),
    `<div class="ev-sheet"><h3>${h(c.row.text)}</h3><p>${state(c, lang)} ${h(c.reason)}</p>
 <div class="ev-triplet">${[
   [t(lang, 'common.beforePr'), c.before],
   [t(lang, 'common.afterPr'), c.actual],
   [t(lang, 'common.expected'), c.expected],
 ]
   .map(([k, v]) => `<div><small>${h(k)}</small><b>${money(c, v, lang)}</b></div>`)
   .join('')}</div>
 ${source}${imported && !c.proof ? '<p>' + h(t(lang, 'ev.importedPrefix')) + h(imported.author) + ' · ' + h(imported.reference) + ' · ' + h(imported.date) + h(t(lang, 'ev.importedSuffix')) + '</p>' : ''}<small>${h(t(lang, 'ev.version'))} · ${h(revisionOf(model))}</small>
 ${p.author ? `<p>${h(p.author)} · ${h(p.reference)} ${p.date ? ' · ' + h(new Date(p.date).toLocaleString(dateLocale)) : ''}</p>` : ''}
 ${c.demo ? `<p>${h(t(lang, 'ev.sampleNoExec'))}</p>` : fields}</div>`,
    (locationFor(model, c) ? act('evidence-code', t(lang, 'advice.viewCode'), i, 'CodeXml') : '') +
      btn('dismiss', h(t(lang, 'common.close')), '', 'outline') +
      (c.demo ? '' : `<button form="observation-form" class="btn primary">${h(t(lang, 'ev.saveBtn'))}</button>`),
  );
  if (!c.demo)
    $('#observation-form').onsubmit = (e) => {
      e.preventDefault();
      try {
        const values = Object.fromEntries(new FormData(e.currentTarget));
        if (!values.attested) throw new Error(t(lang, 'ev.attestError'));
        apply(recordProof(model, c.row, s, values));
      } catch (err) {
        $('#proof-error').textContent = err.message;
      }
    };
}
