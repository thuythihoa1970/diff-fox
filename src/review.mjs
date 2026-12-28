import { assess, getTiers } from './advice.mjs';
import { classifyPacketOutcomeState } from './ai.mjs';
import { revisionOf, requirements } from './evidence.mjs';
import { formatConflictSourceLabel } from './github-context.mjs';
import {
  evaluatePrivateAuthLease,
  isPrivateGitHubModel,
  PRIVATE_REVOKED_BLOCKER_TITLE,
} from './github-private-state.mjs';
import {
  formatGitHubScopeLine,
  formatLocalGitScopeLine,
  formatLocationLabel,
  getLocalGitFreshness,
  isGitHubScopeIncomplete,
  isLocalGitFreshnessBlocked,
  isLocalGitScopeIncomplete,
  t,
} from './i18n.mjs';
import {
  collectEffectiveRevokedScope,
  isConflictInRevokedScope,
  isPathInRevokedScope,
} from './session.mjs';

export const locationOf = (node) =>
  node.path + ':' + (node.current || node.old).line + (node.current ? '' : ' (trước PR)');
export function checklist(model, task, links = {}) {
  const rows = requirements(task).map(({ id, raw, text }, i) => {
    const design = /^\[design\]\s+/i.test(text);
    text = text.replace(/^\[design\]\s+/i, '');
    const key = 'task:' + i + ':' + raw;
    const hint = text.match(/\[([^\]]+)\]\s*$/)?.[1];
    const words = new Set(text.match(/[\w$.]+/g) || []);
    const candidates = model.nodes.filter((n) =>
      hint ? n.name === hint || n.id === hint : n.name.length >= 4 && words.has(n.name),
    );
    const ids = links[key] ?? candidates.map((n) => n.id);
    return {
      key,
      kind: 'task',
      requirementId: id,
      design,
      text: hint && candidates.length ? text.slice(0, text.lastIndexOf('[')).trim() : text,
      ids,
      manual: links[key] !== undefined,
    };
  });
  const lookup = new Map(model.nodes.map((n) => [n.id, n]));
  for (const impact of model.impacts) {
    if (impact.test) continue;
    rows.push({
      key: 'impact:' + impact.id,
      kind: 'impact',
      text: lookup.get(impact.id).name,
      ids: [...new Set([...(impact.current || []), ...(impact.old || [])])],
      impact,
    });
  }
  return rows;
}

export function canApprove(model, rows, review) {
  return assess(model, rows, review).status === 'ready';
}

const clean = (s) =>
  String(s ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|~]/g, '\\$&');
export function markdown(model, rows, review, decision, summary = '', signals, { lang = 'vi' } = {}) {
  // DF-606: Full revocation or expired auth lease emits strictly neutral redacted Markdown only.
  if (isPrivateGitHubModel(model)) {
    const authState = review?.privateAuthState || model?.metadata?.github?.privateBridge?.authState;
    if (
      authState?.status === 'repo_revoked' ||
      authState?.status === 'account_revoked' ||
      authState?.status === 'lease_expired'
    ) {
      const isLease = authState.status === 'lease_expired';
      const head = t(lang, isLease ? 'md.githubPrivateLeaseExpiredTitle' : 'md.githubPrivateRevokedTitle');
      const lines = [
        '## ' + head,
        '',
        isLease ? '`leaseExpiredRedacted: true`' : '`revocationRedacted: true`',
        '',
        t(lang, 'md.githubPrivateRedactedBody'),
        '',
      ];
      const count = Number(authState.neutralBlockerCount || review?.privateNeutralBlockers || 0);
      if (count > 0) {
        lines.push('- **' + clean(PRIVATE_REVOKED_BLOCKER_TITLE) + '**');
        lines.push('- ' + t(lang, 'md.githubPrivateNeutralBlockers', { count }));
        lines.push('');
      }
      lines.push(t(lang, 'md.footer'));
      return lines.join('\n').replace(/\n{3,}/g, '\n');
    }
  }
  const m = model.metadata;
  const nodes = new Map(model.nodes.map((n) => [n.id, n]));
  const tierLabels = getTiers(lang);
  const advice = assess(model, rows, review, signals, { lang });
  if (decision === 'approve' && advice.status !== 'ready') decision = 'comment';
  const label = {
    comment: t(lang, 'modal.decision.comment'),
    changes: t(lang, 'modal.decision.changes'),
    approve: t(lang, 'modal.decision.approve'),
  }[decision];
  const out = [
    '## ' + label + ' · ' + clean(m.title),
    '',
    clean(m.repo) + (m.pr ? ' #' + clean(m.pr) : '') + ' · ' + clean(m.base) + ' → ' + clean(m.head),
    m.baseSha && m.headSha ? clean(m.baseSha) + ' → ' + clean(m.headSha) : '',
    '',
  ];
  if (summary.trim()) out.push(summary.trim(), '');
  out.push('### ' + t(lang, 'md.verdictTitle') + ' · ' + advice.label, '');
  out.push(clean(advice.reason), '');
  if (m.localGit) {
    const lg = m.localGit;
    const effectiveScope = collectEffectiveRevokedScope(review);
    const maskPath = (p) =>
      typeof p === 'string' && isPathInRevokedScope(p, effectiveScope) ? t(lang, 'common.maskedPath') : p;
    out.push('### ' + t(lang, 'md.localGitTitle'), '');
    if (isLocalGitFreshnessBlocked(model, review)) {
      const fresh = getLocalGitFreshness(model, review);
      out.push(
        '- **' + t(lang, 'md.localGitStaleWarn', { status: clean(fresh?.status || 'unverified') }) + '**',
      );
      if (fresh?.status === 'source_changed' && Array.isArray(fresh.changedParts) && fresh.changedParts.length) {
        out.push('  - changedParts: ' + fresh.changedParts.map(clean).join(', '));
      }
    }
    out.push('- ' + t(lang, 'md.localGitRepo') + ': `' + clean(lg.repoName || m.repo || '') + '`');
    out.push('- ' + t(lang, 'md.localGitScope') + ': `' + clean(lg.scopeMode || '') + '` · ' + clean(formatLocalGitScopeLine(lg, lang)));
    if (lg.baseSha || lg.headSha) {
      out.push(
        '- ' +
          t(lang, 'lg.shaRow', {
            base: clean(lg.baseSha || lg.baseRef || 'index'),
            head: clean(lg.headSha || lg.headRef || 'working'),
          }),
      );
    }
    if (lg.dir) out.push('- ' + t(lang, 'md.dirScope', { dir: clean(lg.dir) }));
    out.push('- ' + t(lang, lg.fileModeTracked ? 'lg.fileModeYes' : 'lg.fileModeNo'));
    if (lg.buckets) {
      const b = lg.buckets;
      out.push(
        '- ' +
          t(lang, 'md.localGitBuckets') +
          ': ' +
          t(lang, 'lg.bucketCommitted', { count: b.committed ?? 0 }) +
          ' | ' +
          t(lang, 'lg.bucketStaged', { count: b.staged ?? 0 }) +
          ' | ' +
          t(lang, 'lg.bucketUnstaged', { count: b.unstaged ?? 0 }) +
          ' | ' +
          t(lang, 'lg.bucketUntracked', { count: b.untracked ?? 0 }) +
          (b.conflicts ? ' | ' + t(lang, 'lg.bucketConflicts', { count: b.conflicts }) : ''),
      );
    }
    if (lg.rawByteComparison?.active) {
      out.push(
        '- **' +
          t(lang, 'md.localGitRawBytes') +
          '**: ' +
          clean(
            t(lang, 'lg.rawByteWarn', {
              rules: (lg.rawByteComparison.rulesDetected || []).join(', '),
            }),
          ),
      );
    }
    if (Array.isArray(lg.modeChanges) && lg.modeChanges.length) {
      out.push('- ' + t(lang, 'md.localGitModeChanges') + ':');
      for (const mc of lg.modeChanges) {
        out.push(
          '  - `' +
            clean(maskPath(mc.path)) +
            '` · ' +
            clean(
              t(lang, 'lg.modeUnchangedTag', {
                oldMode: mc.oldMode,
                newMode: mc.newMode,
                bucket: mc.bucket || lg.scopeMode,
              }),
            ),
        );
      }
    }
    if (Array.isArray(lg.coverage?.unverified) && lg.coverage.unverified.length) {
      out.push('- ' + t(lang, 'md.localGitUnverified') + ':');
      for (const item of lg.coverage.unverified) {
        const display = item.previousPath
          ? `${maskPath(item.previousPath)} → ${maskPath(item.path)}`
          : maskPath(item.path);
        const stages = Array.isArray(item.stages) && item.stages.length
          ? ' · ' + t(lang, 'lg.stagesTag', { stages: item.stages.join('/') })
          : '';
        out.push('  - `' + clean(display) + '` · ' + clean(t(lang, `lg.reason.${item.reason}`)) + clean(stages));
      }
    }
    if (Array.isArray(lg.coverage?.skipped) && lg.coverage.skipped.length) {
      out.push('- ' + t(lang, 'md.localGitSkipped') + ':');
      for (const item of lg.coverage.skipped) {
        const display = item.previousPath
          ? `${maskPath(item.previousPath)} → ${maskPath(item.path)}`
          : maskPath(item.path);
        out.push('  - `' + clean(display) + '` · ' + clean(t(lang, `lg.reason.${item.reason}`)));
      }
    }
    if (isLocalGitScopeIncomplete(model)) {
      out.push('- **' + t(lang, 'md.localGitIncompleteWarn') + '**');
    }
    out.push('');
  }
  if (m.github) {
    const gh = m.github;
    if (gh.privateBridge) {
      const priv = gh.privateBridge;
      const lease = evaluatePrivateAuthLease(model, review);
      out.push('### ' + t(lang, 'md.githubPrivateTitle'), '');
      out.push('- ' + clean(t(lang, 'md.githubPrivateScopeBanner', { banner: priv.tokenScopeBanner || '' })));
      if (priv.permissions && typeof priv.permissions === 'object') {
        const permsSummary = Object.entries(priv.permissions)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ');
        out.push('- ' + clean(t(lang, 'md.githubPrivatePerms', { perms: permsSummary })));
      }
      if (Array.isArray(priv.partialRevocations) && priv.partialRevocations.length > 0) {
        out.push(
          '- **' +
            clean(t(lang, 'md.githubPrivatePartialRevoked', { sources: priv.partialRevocations.join(', ') })) +
            '**',
        );
      }
      if (lease.status === 'expiring') {
        out.push(
          '- **' + clean(t(lang, 'md.githubPrivateExpiringWarn', { reason: lease.reason || 'rate_limit_low' })) + '**',
        );
      }
      out.push('');
    }
    out.push('### ' + t(lang, 'md.githubScopeTitle'), '');
    out.push('- ' + clean(formatGitHubScopeLine(gh, lang)));
    out.push(
      '- ' +
        t(lang, 'md.githubBaseline') +
        ': ' +
        t(lang, 'ghScope.shaRow', {
          mergeBase: clean(gh.mergeBaseSha || m.baseSha || ''),
          head: clean(gh.headSha || m.headSha || ''),
        }),
    );
    if (gh.baseAdvanced) {
      out.push(
        '- ' +
          t(lang, 'md.githubBaseAdvanced', {
            count: gh.behindBy || 0,
            sha: clean(gh.baseTipSha || ''),
          }),
      );
    }
    if (gh.isFork) out.push('- ' + t(lang, 'md.githubFork'));
    if (gh.usedForkFallback) out.push('- ' + t(lang, 'md.githubForkFallback'));
    out.push('- ' + t(lang, gh.reverified ? 'md.githubReverifiedYes' : 'md.githubReverifiedNo'));
    if (gh.duplicateFileCount > 0) {
      out.push(
        '- ' +
          t(lang, 'ghScope.duplicateWarn', {
            count: gh.duplicateFileCount,
            paths: (gh.duplicatePaths || []).map(clean).join(', '),
          }),
      );
    }
    if (gh.missingFileCount > 0) {
      out.push(
        '- ' +
          t(lang, 'ghScope.countMismatchMissing', {
            count: gh.missingFileCount,
            unique: gh.uniqueFileCount,
            expected: gh.expectedChangedFiles,
          }),
      );
    } else if (gh.extraFileCount > 0) {
      out.push(
        '- ' +
          t(lang, 'ghScope.countMismatchExtra', {
            unique: gh.uniqueFileCount,
            expected: gh.expectedChangedFiles,
          }),
      );
    }
    if (gh.coverage?.unverified?.length) {
      out.push('- ' + t(lang, 'md.githubUnverifiedList') + ':');
      for (const item of gh.coverage.unverified) {
        const reason = t(lang, `ghScope.reason.${item.reason}`, {
          cap: item.cap ?? gh.maxSourceFiles ?? 150,
          status: item.httpStatus ?? 'error',
        });
        out.push(
          '  - `' +
            clean(item.previousPath ? `${item.previousPath} → ${item.path}` : item.path) +
            '` · ' +
            clean(reason),
        );
      }
    }
    if (isGitHubScopeIncomplete(model)) {
      out.push('- **' + t(lang, 'md.githubIncompleteWarn') + '**');
    }
    out.push('- ' + t(lang, 'ghScope.contextNote'), '');

    // DF-604: HEAD CI section.
    if (gh.ci) {
      const ci = gh.ci;
      out.push('### ' + t(lang, 'md.ciTitle'), '');
      out.push(
        '- **' +
          clean(t(lang, `ci.rollup.${ci.rollup}`)) +
          '** · HEAD `' +
          clean(String(ci.headSha || '').slice(0, 8)) +
          '` · ' +
          t(lang, 'ci.countsLine', {
            passed: ci.counts?.passed ?? 0,
            failed: ci.counts?.failed ?? 0,
            pending: ci.counts?.pending ?? 0,
            skipped: ci.counts?.skipped ?? 0,
          }),
      );
      if (ci.incompleteReasons?.length) {
        out.push('- ' + t(lang, 'md.ciAnomalies') + ': ' + ci.incompleteReasons.map(clean).join(', '));
      }
      if (ci.unverifiedReruns?.length) {
        out.push(
          '- ' +
            t(lang, 'md.ciRerunUnverified') +
            ': ' +
            ci.unverifiedReruns.map((u) => clean(`${u.name} (${u.reason})`)).join(', '),
        );
      }
      if (ci.rerunVerification?.budgetExhausted) {
        out.push(
          '- ' +
            t(lang, 'md.ciRerunBudget', {
              reason: clean(ci.rerunVerification.budgetReason || 'budget_exhausted'),
            }),
        );
      }
      for (const cr of ci.checkRuns || []) {
        const metaTags = [
          cr.checkSuiteId ? `suite #${cr.checkSuiteId}` : '',
          cr.attemptCount > 1 ? `${cr.attemptCount}${cr.attemptTruncated ? '+' : ''} observed attempts` : '',
          cr.rerunUnverified ? `[RE-RUN UNVERIFIED: ${cr.rerunUnverifiedReason}]` : '',
        ]
          .filter(Boolean)
          .join(', ');
        out.push(
          '  - `' +
            clean(cr.name) +
            '` · **' +
            clean(cr.state) +
            '**' +
            (metaTags ? ' · ' + clean(metaTags) : ''),
        );
      }
      if ((ci.statuses || []).length > 0) {
        out.push('  - *' + t(lang, 'ci.latestPerContextOnly') + '*');
        for (const st of ci.statuses) {
          out.push('  - `' + clean(st.context) + '` · **' + clean(st.state) + '**');
        }
      }
      if ((ci.shaMismatchItems || []).length > 0) {
        out.push(
          '- **' +
            t(lang, 'ci.shaMismatchLabel', { count: ci.shaMismatchItems.length }) +
            '**',
        );
      }
      out.push('');
    }

    // DF-604: Linked Issues, requirements provenance, and reconciled conflicts.
    if (gh.context) {
      const ctx = gh.context;
      out.push('### ' + t(lang, 'md.contextTitle'), '');
      if (ctx.missingIssue) {
        out.push('- **' + t(lang, 'issue.missingLabel') + '**');
      }
      for (const iss of ctx.issues || []) {
        out.push(
          '- ' +
            clean(iss.displayRef) +
            ' (`' +
            clean(iss.key) +
            '`) · ' +
            clean(iss.status) +
            (iss.httpStatus ? ` (HTTP ${iss.httpStatus})` : '') +
            (iss.title ? ' · ' + clean(iss.title) : ''),
        );
      }
      if ((ctx.cappedRefs || []).length > 0) {
        out.push(
          '- ' +
            t(lang, 'md.cappedIssues', {
              count: ctx.cappedRefs.length,
              refs: ctx.cappedRefs.map((r) => clean(r.displayRef)).join(', '),
            }),
        );
      }
      for (const req of ctx.requirements || []) {
        const badge = req.origin === 'explicit' ? t(lang, 'req.explicit') : t(lang, 'req.inferred');
        out.push(
          '- ' +
            clean(badge) +
            ' ' +
            clean(req.text) +
            ' · ' +
            clean(req.source?.displayRef || '') +
            (req.location ? ' · `' + clean(formatLocationLabel(req.location, lang)) + '`' : ''),
        );
      }
      if (advice.conflictAudit?.entries?.length) {
        const effectiveScope = collectEffectiveRevokedScope(review);
        out.push('', '#### ' + t(lang, 'md.conflictsTitle'), '');
        for (const entry of advice.conflictAudit.entries) {
          const statusLabel = t(lang, `conflict.status.${entry.status}`);
          const left = entry.conflict?.left || entry.saved?.left;
          const right = entry.conflict?.right || entry.saved?.right;
          const subject = entry.conflict?.displaySubject || entry.saved?.displaySubject || entry.saved?.subject || entry.key;
          const chosenLabel = entry.saved?.decision
            ? entry.saved.decision === 'follow_source'
              ? t(lang, 'conflict.decision.follow_source', {
                  source: entry.chosenDisplayRef || entry.saved.chosenDisplayRef || entry.saved.chosenRef || '?',
                })
              : entry.chosenDisplayRef && (entry.saved.decision === 'follow_issue' || entry.saved.decision === 'follow_pr')
                ? t(lang, 'conflict.decision.follow_source', { source: entry.chosenDisplayRef })
                : t(lang, `conflict.decision.${entry.saved.decision}`)
            : '';
          out.push(
            '- **' +
              clean(statusLabel) +
              '** · `' +
              clean(subject) +
              '`' +
              (chosenLabel ? ' · ' + clean(chosenLabel) : '') +
              (entry.affectedRefs?.length ? ' · ' + entry.affectedRefs.map(clean).join(', ') : ''),
          );
          if (left) {
            out.push('  - ' + clean(formatConflictSourceLabel(left)) + ': "' + clean(left.quote) + '"');
          }
          if (right) {
            out.push('  - ' + clean(formatConflictSourceLabel(right)) + ': "' + clean(right.quote) + '"');
          }
          if (
            review.shareNotes &&
            entry.note?.trim() &&
            !isConflictInRevokedScope(entry.key, model, review, effectiveScope)
          ) {
            out.push('  - ' + t(lang, 'md.reviewer') + ' · ' + clean(entry.note));
          }
        }
      }
      out.push('');
    }
  }
  out.push('### ' + t(lang, 'md.behaviorTitle'), '', clean(revisionOf(model)), '');
  for (const c of advice.cases) {
    const status = t(lang, `md.status.${c.state}`);
    out.push(
      '- **' + status + '** · ' + clean(c.row.requirementId) + ' · ' + clean(c.row.text),
      '  - ' +
        t(lang, 'md.before') +
        ' ' +
        clean(c.before ?? '—') +
        ' · ' +
        t(lang, 'md.after') +
        ' ' +
        clean(c.actual ?? '—') +
        ' · ' +
        t(lang, 'md.expected') +
        ' ' +
        clean(c.expected ?? '—'),
      '  - ' + clean(c.reason),
    );
    if (c.scenario)
      out.push(
        '  - ' +
          clean(c.scenario.testId) +
          ' · ' +
          clean(c.scenario.base?.runId ?? '—') +
          ' / ' +
          clean(c.scenario.head?.runId ?? '—') +
          (c.scenario.path ? ' · ' + clean(c.scenario.path) + ':' + c.scenario.line : ''),
      );
    if (c.proof)
      out.push(
        '  - ' +
          c.source +
          ' · ' +
          clean(c.proof.author) +
          ' · ' +
          clean(c.proof.reference) +
          ' · ' +
          clean(c.proof.date || ''),
      );
    else out.push('  - ' + t(lang, 'md.needCheckSource'));
  }
  out.push('');
  if (review.ai) {
    const ai = review.ai;
    const isV05 = ai.runStatus !== undefined;
    const totalParts = Array.isArray(ai.partOutcomes) ? ai.partOutcomes.length : ai.summaries.length;
    const completedCount = Array.isArray(ai.completedParts) ? ai.completedParts.length : ai.summaries.length;
    const packetsText = isV05
      ? t(lang, 'md.aiPackets', {
          done: completedCount,
          total: totalParts,
          runStatus: clean(ai.runStatus),
          deliveryStatus: clean(ai.deliveryStatus),
        })
      : t(lang, 'md.aiTurns', { count: ai.summaries.length });
    out.push(
      '**' +
        t(lang, ai.manual ? 'md.aiManual' : 'md.aiTitle') +
        ' · ' +
        clean(ai.provider) +
        ' · ' +
        clean(ai.model) +
        '**',
      '',
      t(lang, 'md.aiStats', {
        files: ai.files.length,
        packets: packetsText,
        rejected: ai.rejected,
      }),
      '',
    );
    if (isV05 && Array.isArray(ai.partOutcomes) && ai.partOutcomes.length) {
      const counts = { called: 0, not_called: 0, unknown: 0, reused: 0, imported_manual: 0, copied_manual: 0 };
      for (const o of ai.partOutcomes) {
        const st = classifyPacketOutcomeState(o);
        counts[st] = (counts[st] || 0) + 1;
      }
      const partsSummary = [
        counts.called && 'đã gửi provider: ' + counts.called,
        counts.not_called && 'chưa gửi: ' + counts.not_called,
        counts.unknown && 'chưa rõ tới provider: ' + counts.unknown,
        counts.reused && 'dùng lại: ' + counts.reused,
        counts.imported_manual && 'nhập thủ công: ' + counts.imported_manual,
        counts.copied_manual && 'đã chép prompt: ' + counts.copied_manual,
      ]
        .filter(Boolean)
        .join(' · ');
      if (partsSummary) out.push('- ' + t(lang, 'md.packetStatus') + ': ' + clean(partsSummary));
      if (Array.isArray(ai.incompleteReasons) && ai.incompleteReasons.length) {
        out.push('- ' + t(lang, 'md.incomplete') + ': ' + clean(ai.incompleteReasons.join(', ')));
      }
      out.push('');
    }
    for (const part of ai.summaries) out.push('- ' + clean(part.summary), '  - ' + clean(part.impact));
    out.push('', t(lang, 'md.aiCheckHint'), '');
  }
  const vLimits = review.ai?.verificationLimits?.length
    ? review.ai.verificationLimits
    : review.importMeta?.verificationLimits || [];
  if (vLimits.length) {
    out.push('**' + t(lang, 'md.vLimits') + '**', '');
    for (const lim of vLimits) out.push('- ' + clean(lim));
    out.push('');
  }
  for (const item of advice.items) {
    if (item.row) continue;
    out.push(
      '- **' +
        tierLabels[item.tier] +
        '** · ' +
        clean(item.title) +
        (item.location ? ' · ' + clean(item.location) : ''),
    );
    if (item.prior) out.push('  - ' + t(lang, 'md.prior'));
    if (item.quote)
      out.push(
        '  - ' +
          t(lang, 'md.quote') +
          ' · ' +
          clean(item.quote) +
          ' · ' +
          t(lang, item.reasoning === 'unverified' ? 'advice.reasoning.unverified' : 'advice.reasoning.dismissed'),
      );
    out.push('  - ' + clean(item.detail));
    if (item.tier !== 'accepted') out.push('  - ' + clean(item.action));
    if (review.shareNotes && item.note) out.push('  - ' + t(lang, 'md.reviewer') + ' · ' + clean(item.note));
  }
  if (advice.pending.length) out.push('', advice.pending.join(' '));
  if (model.metadata.checks?.length)
    out.push(
      '',
      t(lang, 'md.testSource', {
        src: t(lang, model.metadata.demo ? 'md.testSourceDemo' : 'md.testSourceAttached'),
      }),
    );
  out.push('');
  for (const kind of ['task', 'impact']) {
    const list = rows.filter((r) => r.kind === kind);
    if (!list.length) continue;
    out.push('### ' + t(lang, kind === 'task' ? 'md.reqHeading' : 'md.impactHeading'), '');
    for (const r of list) {
      const result = review.results[r.key] || {};
      const state =
        result.status === 'pass'
          ? t(lang, 'md.checkPass')
          : result.status === 'fail'
            ? t(lang, 'md.checkFail')
            : t(lang, 'md.checkPending');
      out.push('- [' + (result.status === 'pass' ? 'x' : ' ') + '] **' + state + '** · ' + clean(r.text));
      if (r.impact) {
        for (const [side, name] of [
          ['old', t(lang, 'md.before')],
          ['current', t(lang, 'md.after')],
        ])
          if (r.impact[side])
            out.push(
              '  - ' + name + ' · ' + r.impact[side].map((id) => clean(nodes.get(id).name)).join(' → '),
            );
      }
      if (r.ids.length) {
        out.push(
          '  - ' +
            r.ids.map((id) => clean(formatLocationLabel(locationOf(nodes.get(id)), lang))).join(', '),
        );
      }
      if (review.shareNotes && result.note?.trim()) out.push('  - ' + clean(result.note));
    }
    out.push('');
  }
  if (review.shareNotes && review.notes.length) {
    out.push('### ' + t(lang, 'md.notesHeading'), '');
    for (const note of review.notes) {
      out.push('- **' + clean(formatLocationLabel(note.location, lang)) + '** · ' + clean(note.text));
    }
    out.push('');
  }
  out.push(
    t(lang, 'md.viewedLine', {
      viewed: review.viewed.filter((p) => model.files.some((f) => f.path === p)).length,
      total: model.files.length,
    }),
  );
  if (m.dir) out.push(t(lang, 'md.dirScope', { dir: clean(m.dir) }));
  if (m.skipped?.length) {
    const effectiveScope = collectEffectiveRevokedScope(review);
    const maskedSkipped = m.skipped.map((p) =>
      isPathInRevokedScope(p, effectiveScope) ? t(lang, 'common.maskedPath') : p,
    );
    out.push(
      t(lang, review.outside ? 'md.outsideChecked' : 'md.outsidePending', {
        files: maskedSkipped.map(clean).join(', '),
      }),
    );
  }
  if (model.stats.diagnostics.length)
    out.push(t(lang, 'md.diagnostics', { count: model.stats.diagnostics.length }));
  out.push(t(lang, 'md.footer'));
  return out.join('\n').replace(/\n{3,}/g, '\n');
}
