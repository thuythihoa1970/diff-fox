// Browser UI modal for DF-607 local coding agent trial (RAM-only state, EN/VI i18n).
import { FIXTURE_QUESTIONS } from '../src/agent-core.mjs';
import { t } from '../src/i18n.mjs';
import { btn, esc as h, ico, $ } from './ui.js';

function statusBadgeHtml(snap, lang) {
  const mode = snap.status?.mode || snap.previewData?.mode || 'live_locked';
  if (mode === 'fake') {
    return `<span class="agent-pill is-sim">${ico('FlaskConical', 14)} ${h(t(lang, 'agent.modeFake'))}</span>`;
  }
  if (mode === 'live_demo_once') {
    return `<span class="agent-pill is-warn">${ico('TriangleAlert', 14)} ${h(t(lang, 'agent.modeLiveOnce'))}</span>`;
  }
  return `<span class="agent-pill is-locked">${ico('ShieldOff', 14)} ${h(t(lang, 'agent.modeLiveLocked'))}</span>`;
}

function claimBadgeHtml(status, lang) {
  const key =
    status === 'verified'
      ? 'agent.badge.verified'
      : status === 'partial'
        ? 'agent.badge.partial'
        : 'agent.badge.unverified';
  const cls = status === 'verified' ? 'is-ok' : status === 'partial' ? 'is-partial' : 'is-unverified';
  return `<span class="agent-claim-badge ${cls}">${h(t(lang, key))}</span>`;
}

function formatErr(code, lang) {
  if (!code) return '';
  if (code === 'user_cancelled') return t(lang, 'agent.cancelledMsg');
  const key = `agent.err.${code}`;
  const localized = t(lang, key);
  return localized === key ? t(lang, 'agent.err.agent_runtime_error') : localized;
}

export function renderAgentBodyHtml(snap, lang) {
  const L = (k, p) => t(lang, k, p);
  const questions = snap.status?.questions || FIXTURE_QUESTIONS;
  const fixturePaths = snap.status?.fixture?.paths || snap.selectedPaths || [];
  const fixtureContexts = snap.status?.fixture?.contexts || [];
  const isFixture = snap.sourceKind === 'fixture' && !snap.privateTainted;
  const mode = snap.status?.mode || snap.previewData?.mode || 'live_locked';
  const versionText = snap.status?.version ? snap.status.version : L('agent.versionUnknown');
  const destText = snap.status?.effectiveDestination || snap.previewData?.effectiveDestination || L('agent.destUnverified');

  const noticeHtml = snap.privateTainted
    ? `<div class="agent-alert is-locked" role="alert">${ico('ShieldOff', 16)} ${h(L('agent.privateBlocked'))}</div>`
    : !isFixture
      ? `<div class="agent-alert is-warn" role="status">${ico('Info', 16)} ${h(L('agent.unsupportedSource'))}</div>`
      : mode !== 'fake' && mode !== 'live_demo_once'
        ? `<div class="agent-alert is-locked" role="status">${ico('ShieldOff', 16)} ${h(L('agent.destUnverified'))}</div>`
        : '';

  const errorHtml = snap.errorCode
    ? `<div class="agent-alert is-error" role="alert">${ico('TriangleAlert', 16)} ${h(formatErr(snap.errorCode, lang))}</div>`
    : '';

  const selectorsHtml = isFixture
    ? `<div class="agent-grid">
        <label class="agent-field">${h(L('agent.questionLabel'))}
          <select id="agent-question">
            ${questions
              .map(
                (q) =>
                  `<option value="${h(q.id)}"${q.id === snap.presetQuestionId ? ' selected' : ''}>${h(q.title[lang] || q.title.en)}</option>`,
              )
              .join('')}
          </select>
        </label>
        <div class="agent-field">
          <b>${h(L('agent.filesLabel'))}</b>
          <div class="agent-list">
            ${fixturePaths
              .map((p) => {
                const isExcluded = snap.excludedPaths.includes(p);
                const isSelected = snap.selectedPaths.includes(p) && !isExcluded;
                return `<div class="agent-file-row">
                  <label class="tick"><input type="checkbox" data-agent-file="${h(p)}"${isSelected ? ' checked' : ''}${isExcluded ? ' disabled' : ''}><span>${h(p)}</span></label>
                  <label class="tick tiny-tick"><input type="checkbox" data-agent-exclude="${h(p)}"${isExcluded ? ' checked' : ''}>${h(L('agent.excludeLabel'))}</label>
                </div>`;
              })
              .join('')}
          </div>
        </div>
        ${
          fixtureContexts.length
            ? `<div class="agent-field">
                <b>${h(L('agent.contextLabel'))}</b>
                <div class="agent-list">
                  ${fixtureContexts
                    .map((c) => {
                      const excluded = snap.excludedPaths.includes(c.path);
                      const checked = snap.approvedContextIds.includes(c.snippetId) && !excluded;
                      return `<label class="tick"><input type="checkbox" data-agent-ctx="${h(c.snippetId)}"${checked ? ' checked' : ''}${excluded ? ' disabled' : ''}><span>${h(c.symbol)} · <code>${h(c.path)}</code> (${h(c.side)} L${c.span.startLine}-L${c.span.endLine})</span></label>`;
                    })
                    .join('')}
                </div>
              </div>`
            : ''
        }
      </div>`
    : '';

  const previewHtml = snap.previewData
    ? `<section class="agent-preview">
        <h3>${ico('Eye', 16)} ${h(L('agent.previewTitle'))}</h3>
        <small>${h(
          L('agent.previewMeta', {
            files: snap.previewData.packetStats.filesCount,
            contexts: snap.previewData.packetStats.contextCount,
            reqs: snap.previewData.packetStats.requirementsCount,
            chars: snap.previewData.packetStats.chars,
          }),
        )}</small>
        <textarea id="agent-stdin-preview" rows="8" readonly aria-label="${h(L('agent.previewTitle'))}">${h(snap.previewData.stdinPayload)}</textarea>
        <label class="tick agent-confirm-row">
          <input type="checkbox" id="agent-confirm-run"${snap.confirmed ? ' checked' : ''}${snap.previewData.canRun ? '' : ' disabled'}>
          <span>${h(L('agent.confirmLabel'))}</span>
        </label>
      </section>`
    : '';

  let resultHtml = '';
  if (snap.lastResult?.verified?.ok) {
    const v = snap.lastResult.verified;
    const stats = v.stats || {};
    resultHtml = `<section class="agent-result${snap.lastResult.stale ? ' is-stale' : ''}">
      <div class="row wrap">
        <h3>${ico('Terminal', 16)} ${h(L('agent.resultTitle'))}</h3>
        <div class="grow"></div>
        <small>${h(
          L('agent.countsLine', {
            matched: stats.citationsVerified || 0,
            total: stats.citationsTotal || 0,
            unsourced: stats.unsourcedCount || 0,
          }),
        )}</small>
      </div>
      ${snap.lastResult.stale ? `<div class="agent-stale-banner" role="alert">${h(L('agent.staleBanner'))}</div>` : ''}
      <small class="agent-footnote">${h(L('agent.citationFootnote'))}</small>
      <ul class="agent-claims">
        ${v.claims
          .map(
            (claim) => `<li class="agent-claim-item">
              <div class="row wrap">${claimBadgeHtml(claim.status, lang)}<span>${h(claim.text)}</span></div>
              ${
                claim.citations.length
                  ? `<ul class="agent-cites">${claim.citations
                      .map(
                        (c) => `<li>
                          ${claimBadgeHtml(c.status, lang)}
                          <code>${h(c.path || '?')}${c.line ? ':' + c.line : ''}${c.side ? ' (' + h(c.side) + ')' : ''}</code>
                          ${c.quote ? `<span>"${h(c.quote)}"</span>` : ''}
                          ${
                            c.status === 'verified' && !snap.lastResult.stale
                              ? `<button type="button" class="btn link tiny" data-agent-jump="${h(c.path)}" data-agent-side="${h(c.side)}" data-agent-line="${h(String(c.line || 1))}" data-agent-quote="${h(c.quote || '')}">${ico('FileCode2', 14)}${h(L('agent.jumpCode'))}</button>`
                              : ''
                          }
                        </li>`,
                      )
                      .join('')}</ul>`
                  : ''
              }
            </li>`,
          )
          .join('')}
      </ul>
      ${
        v.unsourced.length
          ? `<div class="agent-unsourced">
              <h4>${h(L('agent.unsourcedTitle'))}</h4>
              <small>${h(L('agent.unsourcedNote'))}</small>
              <ul>${v.unsourced.map((item) => `<li>${h(item)}</li>`).join('')}</ul>
            </div>`
          : ''
      }
      <small>${h(L('agent.draftNoteHint'))}</small>
      <div class="row wrap agent-result-actions">
        ${btn('agent-use-draft', h(L('agent.useDraftBtn')), 'NotebookPen', 'outline', snap.canUseDraft ? '' : 'disabled')}
        ${btn('agent-dismiss', h(L('agent.dismissBtn')), 'X', 'link tiny')}
      </div>
    </section>`;
  }

  return `<div class="agent-modal">
    <div class="row wrap">${statusBadgeHtml(snap, lang)}</div>
    <p class="agent-disclosure">${h(L('agent.disclosure'))}</p>
    <div class="agent-meta-row">
      <small><b>${h(L('agent.versionLabel'))}:</b> ${h(versionText)}</small>
      <small><b>${h(L('agent.destLabel'))}:</b> ${h(destText)}</small>
    </div>
    ${snap.status?.versionMismatch ? `<div class="agent-alert is-warn">${h(L('agent.versionMismatch', { expected: snap.status.expectedVersion }))}</div>` : ''}
    ${noticeHtml}
    ${errorHtml}
    ${selectorsHtml}
    ${previewHtml}
    ${resultHtml}
    <small>${h(L('agent.ramOnlyNote'))} ${h(L('agent.manualFallback'))}</small>
  </div>`;
}

export function renderAgentActionsHtml(snap, lang) {
  const L = (k) => t(lang, k);
  const isFixture = snap.sourceKind === 'fixture' && !snap.privateTainted;
  return (
    btn('agent-check', h(snap.checking ? L('agent.checking') : L('agent.checkBtn')), 'RotateCcw', 'outline', snap.checking ? 'disabled' : '') +
    (isFixture
      ? btn('agent-preview', h(L('agent.previewBtn')), 'Eye', 'outline', snap.previewing || snap.running ? 'disabled' : '')
      : '') +
    (snap.running
      ? btn('agent-cancel', h(L('agent.cancelBtn')), 'X', 'danger')
      : btn('agent-run', h(L('agent.runBtn')), 'Terminal', 'primary', snap.canRunNow ? '' : 'disabled'))
  );
}

export function openAgentModal({
  controller,
  lang,
  modal,
  onJumpToCode,
  onUseDraftNote,
}) {
  const dialog = $('#dialog');

  function rerender() {
    if (!dialog.open && dialog.dataset.agentOpen !== '1') return;
    const snap = controller.getSnapshot();
    modal(
      h(t(lang, 'agent.modalTitle')),
      renderAgentBodyHtml(snap, lang),
      renderAgentActionsHtml(snap, lang),
      true,
    );
    dialog.classList.add('ai-dialog');
    dialog.dataset.agentOpen = '1';
    bindHandlers();
  }

  function bindHandlers() {
    const qSel = $('#agent-question');
    if (qSel) {
      qSel.onchange = () => {
        controller.onContextChanged({ presetQuestionId: qSel.value });
        rerender();
      };
    }
    for (const el of dialog.querySelectorAll('[data-agent-file]')) {
      el.onchange = () => {
        const snap = controller.getSnapshot();
        const next = new Set(snap.selectedPaths);
        if (el.checked) next.add(el.dataset.agentFile);
        else next.delete(el.dataset.agentFile);
        controller.onContextChanged({ selectedPaths: [...next] });
        rerender();
      };
    }
    for (const el of dialog.querySelectorAll('[data-agent-exclude]')) {
      el.onchange = () => {
        const snap = controller.getSnapshot();
        const ex = new Set(snap.excludedPaths);
        const sel = new Set(snap.selectedPaths);
        const ctx = new Set(snap.approvedContextIds);
        const path = el.dataset.agentExclude;
        if (el.checked) {
          ex.add(path);
          sel.delete(path);
          for (const c of snap.status?.fixture?.contexts || []) {
            if (c.path === path) ctx.delete(c.snippetId);
          }
        } else {
          ex.delete(path);
        }
        controller.onContextChanged({
          excludedPaths: [...ex],
          selectedPaths: [...sel],
          approvedContextIds: [...ctx],
        });
        rerender();
      };
    }
    for (const el of dialog.querySelectorAll('[data-agent-ctx]')) {
      el.onchange = () => {
        const snap = controller.getSnapshot();
        const ctx = new Set(snap.approvedContextIds);
        if (el.checked) ctx.add(el.dataset.agentCtx);
        else ctx.delete(el.dataset.agentCtx);
        controller.onContextChanged({ approvedContextIds: [...ctx] });
        rerender();
      };
    }
    const confirmBox = $('#agent-confirm-run');
    if (confirmBox) {
      confirmBox.onchange = () => {
        controller.setConfirmed(confirmBox.checked);
        rerender();
      };
    }
    dialog.onclick = async (e) => {
      const jumpBtn = e.target.closest('[data-agent-jump]');
      if (jumpBtn) {
        dialog.dataset.agentOpen = '0';
        dialog.onclick = null;
        onJumpToCode?.({
          path: jumpBtn.dataset.agentJump,
          side: jumpBtn.dataset.agentSide,
          line: Number(jumpBtn.dataset.agentLine || 1),
          quote: jumpBtn.dataset.agentQuote || '',
        });
        return;
      }
      const actionBtn = e.target.closest('[data-action]');
      if (!actionBtn) return;
      const action = actionBtn.dataset.action;
      if (action === 'agent-check') {
        await controller.checkAgent(true);
        rerender();
      } else if (action === 'agent-preview') {
        await controller.preview();
        rerender();
      } else if (action === 'agent-run') {
        await controller.run();
        rerender();
      } else if (action === 'agent-cancel') {
        await controller.cancel();
        rerender();
      } else if (action === 'agent-dismiss') {
        controller.dismissResult();
        rerender();
      } else if (action === 'agent-use-draft') {
        const draft = controller.buildDraftNote(lang);
        if (draft) {
          dialog.dataset.agentOpen = '0';
          dialog.onclick = null;
          onUseDraftNote?.(draft);
        }
      }
    };
  }

  dialog.dataset.agentOpen = '1';
  rerender();
  controller.checkAgent(false).then(() => rerender());
}
