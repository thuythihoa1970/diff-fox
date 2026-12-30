import { evaluate } from './decisions.mjs';
import { reviewSignals } from './ai.mjs';
import { reconcileConflictDecisions } from './github-context.mjs';
import {
  evaluatePrivateAuthLease,
  isPrivateGitHubModel,
} from './github-private-state.mjs';
import {
  getLocalGitFreshness,
  isGitHubScopeIncomplete,
  isLocalGitFreshnessBlocked,
  isLocalGitScopeIncomplete,
  t,
} from './i18n.mjs';
// Advice is a pure function of report evidence and explicit reviewer decisions.
// A heuristic never becomes a blocking finding without human confirmation.
export const labels = {
  changes: 'Nên yêu cầu sửa',
  review: 'Cần kiểm tra thêm',
  ready: 'Đủ bằng chứng để reviewer cân nhắc merge',
};
export const tiers = {
  block: 'Cần sửa',
  check: 'Cần xác minh',
  tip: 'Nên cải thiện',
  accepted: 'Đã xác minh',
};

export function getLabels(lang = 'vi') {
  return {
    changes: t(lang, 'advice.status.changes'),
    review: t(lang, 'advice.status.review'),
    ready: t(lang, 'advice.status.ready'),
  };
}

export function getTiers(lang = 'vi') {
  return {
    block: t(lang, 'advice.tier.block'),
    check: t(lang, 'advice.tier.check'),
    tip: t(lang, 'advice.tier.tip'),
    accepted: t(lang, 'advice.tier.accepted'),
  };
}

export function validateChecks(data, headSha) {
  if (!headSha || data?.headSha !== headSha)
    throw new Error('Kết quả kiểm thử không khớp commit HEAD của PR.');
  if (
    !Array.isArray(data.checks) ||
    !data.checks.length ||
    data.checks.some(
      (c) =>
        typeof c?.name !== 'string' ||
        !c.name.trim() ||
        !['passed', 'failed', 'pending'].includes(c.status) ||
        ['detail', 'suggestion', 'path', 'symbol'].some((k) => c[k] != null && typeof c[k] !== 'string') ||
        (c.line != null && (!Number.isInteger(c.line) || c.line < 1)),
    )
  )
    throw new Error('Kết quả kiểm thử không đúng định dạng.');
  return data.checks;
}

export function difference(before, after) {
  const counts = new Map();
  const id = (d) => JSON.stringify([d.path, d.code, d.text]);
  for (const d of before) counts.set(id(d), (counts.get(id(d)) || 0) + 1);
  return after.filter((d) => {
    const k = id(d);
    if (!counts.get(k)) return true;
    counts.set(k, counts.get(k) - 1);
    return false;
  });
}
function thresholdTests(before, after, lang = 'vi') {
  const limits = [
    ...new Set(
      [
        ...String(before).matchAll(/(?:<=?|>=?|===?)\s*(-?\d+(?:\.\d+)?)\b/g),
        ...String(after).matchAll(/(?:<=?|>=?|===?)\s*(-?\d+(?:\.\d+)?)\b/g),
      ].map((m) => m[1]),
    ),
  ];
  if (!limits.length) return t(lang, 'advice.finding.guardActionDefault');
  const examples = limits.slice(0, 2).flatMap((value) => {
    const step = 10 ** -(value.split('.')[1]?.length || 0);
    return [-1, 0, 1].map((i) => Number((Number(value) + step * i).toFixed(8)));
  });
  return t(lang, 'advice.finding.guardActionRange', {
    values: [...new Set(examples)].join(', '),
  });
}
function condition(text, lang = 'vi') {
  return text || t(lang, 'advice.finding.noCondition');
}
const short = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
const changed = (a, b) => short(a) !== short(b);
function isProductionNode(n) {
  return n && !n.test && n.current;
}
const marker = (path, line) => (path ? path + (line ? ':' + line : '') : '');

export function findings(model, { lang = 'vi' } = {}) {
  const out = [],
    nodes = new Map(model.nodes.map((n) => [n.id, n]));
  const add = (kind, id, title, detail, action, location = '', node = '', rule = '') => {
    out.push({ kind, id, title, detail, action, location, node, rule });
  };
  const checks = model.metadata.checks || [];
  for (const [i, c] of checks.entries()) {
    if (c.status === 'passed') continue;
    const failed = c.status === 'failed';
    add(
      failed ? 'block' : 'check',
      'test:' + i,
      t(lang, failed ? 'advice.finding.testFailed' : 'advice.finding.testPending', { name: c.name }),
      c.detail || t(lang, failed ? 'advice.finding.testFailedDetail' : 'advice.finding.testPendingDetail'),
      c.suggestion || t(lang, failed ? 'advice.finding.testFailedAction' : 'advice.finding.testPendingAction'),
      marker(c.path, c.line),
      c.symbol,
      'test',
    );
  }
  // DF-604: public HEAD CI failures are non-dismissable blocking findings (respect partial CI revocations).
  const ghCi = model.metadata.github?.ci;
  const ghPriv = model.metadata.github?.privateBridge;
  const ghPerms = ghPriv?.permissions && typeof ghPriv.permissions === 'object' ? ghPriv.permissions : {};
  const ghPartials = new Set(Array.isArray(ghPriv?.partialRevocations) ? ghPriv.partialRevocations : []);
  const ciChecksRevoked = ghPerms.checks === 'revoked' || ghPartials.has('ci_checks_revoked');
  const ciStatusesRevoked = ghPerms.statuses === 'revoked' || ghPartials.has('ci_statuses_revoked');
  if (ghCi) {
    for (const [i, cr] of (ghCi.checkRuns || []).entries()) {
      if (ciChecksRevoked || cr.state !== 'failed') continue;
      const label = cr.checkSuiteId ? `${cr.name} (suite #${cr.checkSuiteId})` : cr.name;
      add(
        'block',
        `gh-ci-cr:${cr.id ?? i}`,
        t(lang, 'advice.finding.ghCiFailed', { name: label }),
        t(lang, 'advice.finding.ghCiDetail', {
          sha: String(ghCi.headSha || '').slice(0, 8),
          conclusion: cr.conclusion || cr.state,
          extra: cr.rerunUnverified ? t(lang, 'ci.badge.rerunUnverified') : '',
        }),
        t(lang, 'advice.finding.ghCiAction'),
        '',
        '',
        'github_ci',
      );
    }
    for (const [i, st] of (ghCi.statuses || []).entries()) {
      if (ciStatusesRevoked || st.state !== 'failed') continue;
      add(
        'block',
        `gh-ci-st:${st.context || i}`,
        t(lang, 'advice.finding.ghCiFailed', { name: st.context }),
        t(lang, 'advice.finding.ghCiDetail', {
          sha: String(ghCi.headSha || '').slice(0, 8),
          conclusion: st.rawState || st.state,
          extra: st.description || '',
        }),
        t(lang, 'advice.finding.ghCiAction'),
        '',
        '',
        'github_ci',
      );
    }
  }
  const diag = model.stats.diagnostics;
  const current = diag.filter((d) => d.side === 'current');
  const fresh = difference(
    diag.filter((d) => d.side === 'old'),
    current,
  );
  for (const d of fresh)
    add(
      'block',
      'syntax:' + out.length,
      t(lang, 'advice.finding.syntaxTitle'),
      d.text,
      t(lang, 'advice.finding.syntaxAction'),
      marker(d.path, d.line),
      '',
      'syntax',
    );
  if (current.length > fresh.length)
    add(
      'check',
      'baseline',
      t(lang, 'advice.finding.baselineTitle'),
      t(lang, 'advice.finding.baselineDetail', { count: current.length - fresh.length }),
      t(lang, 'advice.finding.baselineAction'),
      '',
      '',
      'baseline',
    );
  for (const d of model.stats.contracts || []) {
    const args = [2554, 2555, 2556].includes(d.code);
    add(
      'check',
      'contract:' + out.length,
      t(lang, args ? 'advice.finding.contractArity' : 'advice.finding.contractRef'),
      'TS' + d.code + ' · ' + d.text,
      t(lang, args ? 'advice.finding.contractArityAction' : 'advice.finding.contractRefAction'),
      marker(d.path, d.line),
      d.owner,
      'contract',
    );
  }

  const covered = new Set();
  for (const edge of model.edges) {
    const n = nodes.get(edge.from),
      to = nodes.get(edge.to);
    if (!isProductionNode(n) || !to || edge.kind === 'ref') continue;
    const k = JSON.stringify([edge.from, edge.to, edge.kind]);
    if (edge.state === 'removed') {
      const site = edge.old[0];
      const still = n.current.examples?.find((x) => x.name === site.expr);
      add(
        'check',
        'lost:' + k,
        t(lang, still ? 'advice.finding.lostStill' : 'advice.finding.lostGone', { name: to.name }),
        still
          ? t(lang, 'advice.finding.lostStillDetail', { from: n.name, call: still.name, line: still.line })
          : t(lang, 'advice.finding.lostGoneDetail', { from: n.name, invocation: site.invocation }),
        still
          ? t(lang, 'advice.finding.lostStillAction')
          : t(lang, 'advice.finding.lostGoneAction', { name: to.name }),
        marker(n.path, still?.line || site.line) + (still ? '' : t(lang, 'common.beforePrSuffix')),
        n.id,
        'removed',
      );
      continue;
    }
    if (edge.state !== 'modified' || !edge.old?.length || !edge.current?.length) continue;
    const prev = edge.old,
      post = edge.current;
    if (prev.length !== post.length) {
      add(
        'check',
        'frequency:' + k,
        t(lang, 'advice.finding.freqTitle', { name: to.name }),
        t(lang, 'advice.finding.freqDetail', { from: n.name, before: prev.length, after: post.length }),
        t(lang, 'advice.finding.freqAction'),
        marker(n.path, post[0].line),
        n.id,
        'frequency',
      );
      continue;
    }
    for (let i = 0; i < post.length; i++) {
      const a = prev[i],
        b = post[i];
      if (a.awaited === true && b.awaited === false)
        add(
          'check',
          'await:' + k + i,
          t(lang, 'advice.finding.awaitTitle', { name: to.name }),
          t(lang, 'advice.finding.awaitDetail', { from: n.name, invocation: b.invocation }),
          t(lang, 'advice.finding.awaitAction'),
          marker(n.path, b.line),
          n.id,
          'await',
        );
      if (!changed(a.guard, b.guard)) continue;
      covered.add(n.id);
      add(
        'check',
        'guard:' + k + i,
        t(lang, 'advice.finding.guardTitle', { name: to.name }),
        `${condition(a.guard, lang)} → ${condition(b.guard, lang)}`,
        thresholdTests(a.guard, b.guard, lang),
        marker(n.path, b.line),
        n.id,
        'guard',
      );
    }
  }

  const impacted = new Map();
  for (const p of model.impacts.filter((p) => !p.test)) {
    const id = (p.current || p.old)?.at(-1);
    if (!impacted.has(id)) impacted.set(id, []);
    impacted.get(id).push(nodes.get(p.id)?.name);
  }
  for (const n of model.nodes) {
    if (!isProductionNode(n) || !n.old || n.state !== 'modified') continue;
    const before = n.old.steps.filter((s) => s.kind === 'branch'),
      after = n.current.steps.filter((s) => s.kind === 'branch');
    if (!covered.has(n.id)) {
      const i = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => i).find((i) =>
        changed(before[i]?.text || '', after[i]?.text || ''),
      );
      if (i !== undefined) {
        const a = before[i]?.text,
          b = after[i]?.text;
        add(
          'check',
          'branch:' + n.id,
          t(lang, 'advice.finding.branchTitle', { name: n.name }),
          `${a || t(lang, 'advice.finding.branchNoneBefore')} → ${b || t(lang, 'advice.finding.branchNoneAfter')}`,
          thresholdTests(a, b, lang),
          marker(n.path, after[i]?.line || n.current.line),
          n.id,
          'guard',
        );
      }
    }
    const affected = impacted.get(n.id);
    const returns = (v) =>
      v.steps
        .filter((s) => s.kind === 'return')
        .map((s) => s.text)
        .join(' | ');
    const a = returns(n.old),
      b = returns(n.current);
    if (affected?.length && changed(a, b)) {
      add(
        'tip',
        'return:' + n.id,
        t(lang, 'advice.finding.returnTitle', { name: n.name }),
        t(lang, 'advice.finding.returnDetail', {
          count: affected.length,
          before: short(a) || t(lang, 'advice.finding.returnNone'),
          after: short(b) || t(lang, 'advice.finding.returnNone'),
        }),
        t(lang, 'advice.finding.returnAction', { targets: affected.slice(0, 3).join(', ') }),
        marker(n.path, n.current.steps.find((s) => s.kind === 'return')?.line || n.current.line),
        n.id,
        'returns',
      );
    }
  }
  if (
    model.files.some((f) => f.source && !f.test) &&
    !model.files.some((f) => f.test) &&
    !out.some((x) => x.rule === 'returns')
  ) {
    const n = model.nodes.find((n) => n.state !== 'same' && isProductionNode(n));
    add(
      'tip',
      'tests',
      t(lang, 'advice.finding.noTestsTitle'),
      t(lang, 'advice.finding.noTestsDetail'),
      t(lang, 'advice.finding.noTestsAction', {
        target: n ? (lang === 'en' ? ' for ' : ' cho ') + n.name : '',
      }),
      n ? marker(n.path, n.current.line) : '',
      n?.id,
      'coverage',
    );
  }
  return out;
}

export function assess(model, rows, review, signals = findings(model, { lang: 'vi' }), { lang = 'vi' } = {}) {
  const localizedLabels = getLabels(lang);
  const cases = evaluate(model, rows, review),
    tasks = rows.filter((r) => r.kind === 'task');
  const previous = (review.carried || []).map((f) => ({
    ...f,
    rule: 'carried',
    kind: 'check',
    detail: t(lang, 'advice.finding.carriedDetail'),
    action: t(lang, 'advice.finding.carriedAction'),
  }));
  const items = [...signals, ...reviewSignals(model, review), ...previous].map((f) => {
    const choice = review.findings?.[f.id];
    const status = (f.kind === 'check' || f.rule === 'ai') && f.rule !== 'test' && f.rule !== 'github_ci' ? choice?.status : '';
    const tier = status === 'pass' && choice.note?.trim() ? 'accepted' : status === 'fail' ? 'block' : f.kind;
    const result = { ...f, tier, note: choice?.note || '' };
    if (f.rule === 'ai' && f.quote) {
      result.reasoning = tier === 'accepted' ? 'dismissed' : tier === 'block' ? 'confirmed' : 'unverified';
      result.relatedCases = cases
        .filter((c) => c.row === tasks[f.requirement - 1] || (!f.requirement && c.scenario?.path === f.file))
        .map((c) => ({
          test: c.scenario?.testId || c.row.requirementId,
          state: c.state,
          actual: c.actual,
          expected: c.expected,
        }));
    }
    return result;
  });

  for (const c of cases.filter(
    (c) =>
      c.state === 'fail' &&
      !(
        c.demo &&
        c.row.requirementId === 'REQ-03' &&
        signals.some((f) => f.rule === 'test' && f.kind === 'block')
      ),
  ))
    items.push({
      id: 'evidence:' + c.key,
      rule: 'behavior',
      kind: 'block',
      tier: 'block',
      row: c.row.key,
      title: c.row.requirementId + ' · ' + c.reason,
      detail: c.row.text,
      action: t(lang, 'advice.finding.behaviorAction', {
        test: c.scenario?.testId || (lang === 'en' ? 'record' : 'biên bản'),
      }),
      location: c.scenario?.path ? c.scenario.path + ':' + c.scenario.line : '',
    });
  const failed = rows.filter((r) => review.results[r.key]?.status === 'fail');
  for (const row of failed)
    items.push({
      tier: 'block',
      kind: 'block',
      id: row.key,
      title: t(lang, 'advice.finding.reviewerIssue', { text: row.text }),
      detail: review.results[row.key].note || t(lang, 'advice.finding.reviewerIssueDefault'),
      action: t(lang, 'advice.finding.reviewerIssueAction'),
      row: row.key,
      node: row.ids[0],
    });
  if (review.testsFailed)
    items.push({
      tier: 'block',
      kind: 'block',
      id: 'reviewer-tests',
      title: t(lang, 'advice.finding.reviewerTests'),
      detail: t(lang, 'advice.finding.reviewerTestsDetail'),
      action: t(lang, 'advice.finding.reviewerTestsAction'),
    });
  const levels = ['block', 'check', 'tip', 'accepted'];
  items.sort((a, b) => levels.indexOf(a.tier) - levels.indexOf(b.tier));
  const counts = Object.fromEntries(levels.map((t) => [t, items.filter((x) => x.tier === t).length]));
  const pending = [];
  // DF-606: Private GitHub auth lease, revocation, HEAD drift, and source permissions block `ready`.
  if (isPrivateGitHubModel(model)) {
    const priv = model.metadata?.github?.privateBridge || {};
    const lease = evaluatePrivateAuthLease(model, review);
    if (lease.status === 'repo_revoked' || lease.status === 'account_revoked') {
      pending.push(t(lang, 'advice.pending.githubPrivateRevoked', { reason: lease.reason }));
    } else if (lease.status === 'expired') {
      pending.push(t(lang, 'advice.pending.githubPrivateLeaseExpired', { reason: lease.reason }));
    } else if (lease.status === 'expiring') {
      pending.push(t(lang, 'advice.pending.githubPrivateLeaseExpiring', { reason: lease.reason }));
    }
    if (review?.privateHeadChanged) {
      pending.push(t(lang, 'advice.pending.githubPrivateHeadChanged'));
    }
    const badPerms = Object.entries(priv.permissions || {})
      .filter(([, v]) => ['missing', 'revoked', 'rate_limited'].includes(v))
      .map(([k, v]) => `${k}:${v}`);
    if (badPerms.length > 0) {
      pending.push(t(lang, 'advice.pending.githubPrivatePermission', { perms: badPerms.join(', ') }));
    }
  }
  // Incomplete or unverified GitHub PR scope ALWAYS blocks `ready`, even if review.outside === true.
  if (isGitHubScopeIncomplete(model)) {
    const gh = model.metadata.github;
    const reasonList = Array.isArray(gh?.incompleteReasons) && gh.incompleteReasons.length
      ? gh.incompleteReasons.join(', ')
      : 'incomplete_scope';
    pending.push(t(lang, 'advice.pending.githubIncomplete', { reasons: reasonList }));
  }
  // DF-605: Incomplete or stale/unverified Local Git scope ALWAYS blocks `ready`.
  if (isLocalGitScopeIncomplete(model)) {
    const lg = model.metadata.localGit;
    const reasonList = Array.isArray(lg?.incompleteReasons) && lg.incompleteReasons.length
      ? lg.incompleteReasons.join(', ')
      : 'incomplete_scope';
    pending.push(t(lang, 'advice.pending.localGitIncomplete', { reasons: reasonList }));
  }
  if (isLocalGitFreshnessBlocked(model, review)) {
    const fresh = getLocalGitFreshness(model, review);
    if (fresh.status === 'source_changed') {
      const parts = Array.isArray(fresh.changedParts) && fresh.changedParts.length
        ? fresh.changedParts.join(', ')
        : 'snapshot';
      pending.push(t(lang, 'advice.pending.localGitStale', { parts }));
    } else if (fresh.status === 'unverified_cancelled') {
      pending.push(t(lang, 'advice.pending.localGitCancelled'));
    } else {
      pending.push(t(lang, 'advice.pending.localGitOffline'));
    }
  }
  // DF-604: HEAD CI rollup !== 'passed' ALWAYS blocks `ready`.
  const ghCi = model.metadata.github?.ci;
  if (ghCi && ghCi.rollup !== 'passed') {
    const details = [
      ...(Array.isArray(ghCi.incompleteReasons) ? ghCi.incompleteReasons : []),
      ...(Array.isArray(ghCi.unverifiedReruns) && ghCi.unverifiedReruns.length ? ['rerun_unverified'] : []),
    ].join(', ');
    pending.push(
      t(lang, 'advice.pending.githubCi', {
        rollup: t(lang, `ci.rollup.${ghCi.rollup}`),
        sha: String(ghCi.headSha || '').slice(0, 8),
        details: details ? ` (${details})` : '',
      }),
    );
  }
  // DF-604: Missing/inaccessible/capped Issues & unresolved/stale conflicts ALWAYS block `ready`.
  const ghCtx = model.metadata.github?.context;
  const conflictAudit = reconcileConflictDecisions(model, review);
  if (ghCtx) {
    if (ghCtx.missingIssue) {
      pending.push(t(lang, 'advice.pending.githubIssueMissing'));
    }
    const badIssues = (ghCtx.issues || []).filter((i) => i.status !== 'ok' && i.status !== 'pull_request_ref');
    if (badIssues.length) {
      pending.push(
        t(lang, 'advice.pending.githubIssueError', {
          refs: badIssues.map((i) => (i.httpStatus ? `${i.displayRef} (${i.httpStatus})` : `${i.displayRef} (${i.status})`)).join(', '),
        }),
      );
    }
    if (Array.isArray(ghCtx.cappedRefs) && ghCtx.cappedRefs.length) {
      pending.push(t(lang, 'advice.pending.githubIssueCapped', { count: ghCtx.cappedRefs.length }));
    }
    if (ghCtx.requirementsCapped) {
      pending.push(t(lang, 'advice.pending.githubReqCapped'));
    }
  }
  if (conflictAudit.hasBlocking) {
    pending.push(
      t(lang, 'advice.pending.githubConflicts', {
        count: conflictAudit.blockingCount,
        stale: conflictAudit.staleCount,
        unresolved: conflictAudit.unresolvedCount,
      }),
    );
  }
  const missing = cases.filter((c) => c.state === 'unknown');
  if (missing.length)
    pending.push(
      t(lang, 'advice.pending.unknownCases', {
        count: missing.length,
        req: missing[0].row.requirementId,
        reason: missing[0].reason,
      }),
    );
  if (review.outdated) pending.push(t(lang, 'advice.pending.outdated'));
  if (!model.files.length) pending.push(t(lang, 'advice.pending.noFiles'));
  if (!rows.some((r) => r.kind === 'task')) pending.push(t(lang, 'advice.pending.noTask'));
  const remaining = rows.filter((r) => !['pass', 'fail'].includes(review.results[r.key]?.status)).length;
  if (remaining) pending.push(t(lang, 'advice.pending.checklist', { count: remaining }));
  const viewed = new Set(review.viewed);
  const unread = model.files.filter((f) => !viewed.has(f.path)).length;
  if (unread) pending.push(t(lang, 'advice.pending.unread', { count: unread }));
  if ((model.metadata.skipped?.length || model.metadata.localGit?.modeChanges?.length) && !review.outside) {
    pending.push(t(lang, 'advice.pending.outside'));
  }
  if (!review.confirm && !review.testsFailed) pending.push(t(lang, 'advice.pending.confirm'));
  const status = counts.block ? 'changes' : counts.check || pending.length ? 'review' : 'ready';
  const lead = items[0];
  const reason =
    counts.block || counts.check
      ? lead.title
      : status === 'ready'
        ? t(lang, 'advice.readyReason')
        : t(lang, 'advice.reviewLead', { pending: pending[0] });
  return { status, label: localizedLabels[status], reason, pending, counts, items, cases, conflictAudit };
}

export function commentFor(item, { lang = 'vi' } = {}) {
  return [
    (item.location ? item.location + ' · ' : '') + item.title,
    item.quote
      ? t(lang, 'advice.matchedLine') +
        ' · ' +
        t(lang, item.reasoning === 'unverified' ? 'advice.reasoning.unverified' : 'advice.reasoning.dismissed')
      : '',
    item.detail,
    item.action,
    item.note,
  ]
    .filter(Boolean)
    .join('\n');
}
