import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { price, reviewed, attest, observations, meta } from '../fixtures/review.mjs';
import { CANARIES, leakAndExclusion, sameLineAccessors } from '../fixtures/context.mjs';
import { assess } from '../src/advice.mjs';
import {
  aiFindings,
  classifyPacketOutcomeState,
  packets,
  parseReview,
  combine,
  replaceAI,
} from '../src/ai.mjs';
import { runCli } from '../src/cli.mjs';
import { computeTaskVersion, planReview } from '../src/plan.mjs';
import { formatPromptForPacket, makeExecutionKey } from '../src/run-core.mjs';
import { checklist, markdown } from '../src/review.mjs';
import {
  SessionImportError,
  FORBIDDEN_AI_EXPORT_KEYS,
  FORBIDDEN_SESSION_KEYS,
  describeExportPayload,
  importSession,
  localReview,
  mergeRevokedScope,
  restoreIssues,
  sanitizeReportForOutput,
  sessionKeys,
  portable,
} from '../src/session.mjs';
import { recordProof, proofKey } from '../src/decisions.mjs';
import { attachEvidence } from '../src/evidence.mjs';
import { aiResult } from '../web/ai.js';
import { createAiSessionState, resolveCitationTarget } from '../web/ai-state.js';
const sample = JSON.parse(readFileSync('web/sample.json', 'utf8'));
test('A05 / A06 · remove executed tests, remove measured facts from the demo', () => {
  const { review, rows } = reviewed(sample);
  review.fixture = true;
  const a = assess(sample, rows, review);
  assert.equal(a.status, 'changes');
  assert.equal(a.cases.filter((t) => t.state === 'fail').length, 2);
  const bare = structuredClone(sample);
  delete bare.metadata.sampleCases;
  delete bare.metadata.examples;
  bare.metadata.checks = [];
  const result = assess(bare, rows, review);
  assert.equal(result.status, 'review');
  assert.ok(result.cases.every((c) => c.actual === undefined));
  assert.doesNotMatch(markdown(bare, rows, review, 'approve'), /21\.5892/);
});
test('A13 · legacy HEAD and old checkmarks are not comparable observations', () => {
  const m = price('0.80', [{ name: 'test', status: 'passed' }]),
    { review, rows } = reviewed(m);
  const keys = sessionKeys(m);
  review.notes.push({ location: 'x.ts', text: 'Keep me' });
  review.findings.old = { status: 'fail', note: 'Keep' };
  const old = JSON.stringify(review),
    saved = new Map([[keys.legacy[0], old]]);
  const restored = localReview(m, { evidence: null }, { getItem: (k) => saved.get(k) });
  assert.equal(saved.get(keys.legacy[0]), old);
  assert.equal(restored.notes[0].text, 'Keep me');
  assert.equal(restored.findings.old.status, 'fail');
  const result = assess(m, rows, restored);
  assert.equal(result.status, 'review');
  assert.equal(result.cases[0].before, undefined);
});
test('A15 · draft, browser and CLI core agree for equal reviewer state', () => {
  const m = price('0.90'),
    { review, rows } = reviewed(m);
  for (const status of ['review', 'ready', 'changes']) {
    if (status === 'ready') attest(m, rows, review);
    if (status === 'changes') review.testsFailed = true;
    const a = assess(m, rows, review);
    assert.equal(a.status, status);
    const doc = markdown(m, rows, review, 'approve');
    assert.ok(doc.includes(a.label));
    assert.ok(doc.includes(a.reason));
    assert.equal(doc.startsWith('## Đồng ý'), status === 'ready');
  }
});
test('Portable reports retain problems, omit private notes and never auto-attest', () => {
  const m = price(),
    { review, rows } = reviewed(m),
    r = rows[0];
  const s = attachEvidence(m, review, observations()).scenarios[0];
  review.proofs = {
    [proofKey(r, s)]: recordProof(m, r, s, {
      author: 'Reviewer',
      reference: 'run 4',
      expected: '90',
      mode: 'change',
    }),
  };
  review.notes.push({ location: 'x.ts', text: 'private only' });
  review.confirm = true;
  const advice = assess(m, rows, review);
  assert.equal(advice.status, 'changes');
  const report = JSON.parse(JSON.stringify(portable(m, review, advice)));
  assert.ok(!JSON.stringify(report).includes('private only'));
  assert.equal(portable(m, review, advice, true).sharedNotes[0].text, 'private only');
  assert.doesNotMatch(markdown(m, rows, review, 'comment'), /private only/);
  const review2 = { ...reviewed(report).review, ...restoreIssues(report.openIssues) };
  const again = assess(report, checklist(report, report.metadata.task), review2);
  assert.equal(again.status, 'changes');
  assert.equal(again.cases[0].state, 'unknown');
});

function makeTwoFileReport(task = 'Kiểm tra hàm A và hàm B.') {
  const base = new Map([
    ['a.ts', 'export function fnA(x: number) {\n  return x + 1;\n}\n'],
    ['b.ts', 'export function fnB(y: number) {\n  return y + 2;\n}\n'],
  ]);
  const head = new Map([
    ['a.ts', 'export function fnA(x: number) {\n  return x + 10;\n}\n'],
    ['b.ts', 'export function fnB(y: number) {\n  return y + 20;\n}\n'],
  ]);
  return analyze(base, head, { ...meta, task });
}

function makeTightTwoPacketLimits(report, task) {
  const single = planReview(report, task, { changedPaths: ['a.ts'] });
  const oneChars = JSON.stringify(single.packets[0]).length;
  return { maxPacketChars: oneChars + 30, maxPayloadBytes: oneChars + 200, maxRequests: 5 };
}

function makeReplyForPkt(pkt, extra = {}) {
  const file = pkt.files?.[0];
  const ctx = pkt.context?.[0];
  let finding = null;
  if (file?.current?.length) {
    const row = file.current.find(([, txt]) => txt.trim()) || file.current[0];
    finding = {
      severity: 'high',
      requirement: 1,
      path: file.path,
      side: 'current',
      line: row[0],
      quote: row[1].trim(),
      title: `Lỗi ở ${file.path} phần ${pkt.part}`,
      why: 'Cần kiểm tra logic thay đổi.',
      fix: 'Giữ kiểm tra biên.',
      test: 'Thêm test đơn vị.',
    };
  } else if (ctx?.lines?.length) {
    const row = ctx.lines[0];
    const side = ctx.side === 'both' ? 'current' : ctx.side;
    finding = {
      severity: 'medium',
      requirement: 1,
      path: ctx.path,
      side,
      line: row[0],
      quote: row[1].trim(),
      snippetId: ctx.sourceRefs?.find((r) => r.side === side)?.snippetId || ctx.id,
      nodeId: ctx.nodeId,
      title: `Kiểm tra ${ctx.symbol}`,
      why: 'Kiểm tra caller.',
      fix: 'Thêm assert.',
      test: 'Chạy regression.',
    };
  }
  return JSON.stringify({
    summary: `Tóm tắt phần ${pkt.part}/${pkt.total}`,
    impact: `Ảnh hưởng phần ${pkt.part}/${pkt.total}`,
    findings: finding ? [finding] : [],
    ...extra,
  });
}

function assertNoForbiddenKeysDeep(obj) {
  const forbidden = new Set([...FORBIDDEN_AI_EXPORT_KEYS, ...FORBIDDEN_SESSION_KEYS]);
  const visit = (val) => {
    if (!val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      assert.equal(forbidden.has(k), false, `Forbidden exported key: ${k}`);
      visit(v);
    }
  };
  visit(obj);
}

test('TC1 (B10-B15, A15) · export/import preserves status without elevation across full, partial, cancelled, blocked and missing-evidence sessions', async () => {
  const task = 'Kiểm tra hàm A và hàm B.';
  const report = makeTwoFileReport(task);
  const limits = makeTightTwoPacketLimits(report, task);

  // Full completed session + pass finding with note (must not become accepted when withNotes=false)
  const sessionFull = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini', limits });
  sessionFull.confirmCurrentPlan();
  const fullAi = await sessionFull.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: sessionFull.getState().plan.planId, part: pkt.part }),
  });
  assert.equal(fullAi.runStatus, 'completed');
  assert.equal(fullAi.complete, true);

  const { review, rows } = reviewed(report);
  replaceAI(review, fullAi, report);
  const firstAiFinding = aiFindings(report, fullAi)[0];
  review.findings[firstAiFinding.id] = { status: 'pass', note: 'Ghi chú riêng chứng minh hợp lệ' };
  review.confirm = true;
  const advice = assess(report, rows, review);

  // Export withNotes=false: pass finding loses note -> never elevated to accepted on import.
  const exportedNoNotes = JSON.parse(JSON.stringify(portable(report, review, advice, false)));
  const importedNoNotes = importSession(exportedNoNotes);
  assert.equal(importedNoNotes.mode, 'verified');
  assert.equal(importedNoNotes.review.confirm, false);
  assert.deepEqual(importedNoNotes.review.proofs, {});
  const reAdvice = assess(
    importedNoNotes.model,
    checklist(importedNoNotes.model, importedNoNotes.review.task),
    importedNoNotes.review,
  );
  const importedItem = reAdvice.items.find((x) => x.id === firstAiFinding.id);
  assert.equal(importedItem.tier, 'check');
  assert.notEqual(reAdvice.status, 'ready');
  const md = markdown(
    importedNoNotes.model,
    checklist(importedNoNotes.model, importedNoNotes.review.task),
    importedNoNotes.review,
    'approve',
  );
  assert.ok(md.includes(reAdvice.label));
  assert.ok(md.includes('completed\\_valid'));

  // Partial, cancelled, blocked sessions never get upgraded to completed
  for (const scenarioKind of ['partial', 'cancelled', 'blocked']) {
    const s = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini', limits });
    let aiRes;
    if (scenarioKind === 'blocked') {
      aiRes = await s.runApiReview({ transport: async () => '' });
      assert.equal(aiRes.runStatus, 'blocked');
    } else if (scenarioKind === 'cancelled') {
      const ac = new AbortController();
      s.confirmCurrentPlan();
      ac.abort();
      aiRes = await s.runApiReview({ signal: ac.signal, transport: async () => '' });
      assert.equal(aiRes.runStatus, 'cancelled');
    } else {
      s.confirmCurrentPlan();
      aiRes = await s.runApiReview({
        transport: async (_p, _m, pkt) => {
          if (pkt.part === 2) throw new Error('Provider 500 error');
          return makeReplyForPkt(pkt, { planId: s.getState().plan.planId, part: pkt.part });
        },
      });
      assert.equal(aiRes.runStatus, 'partial');
    }
    const r2 = reviewed(report);
    replaceAI(r2.review, aiRes, report);
    const adv2 = assess(report, r2.rows, r2.review);
    const exp2 = JSON.parse(JSON.stringify(portable(report, r2.review, adv2, false)));
    const imp2 = importSession(exp2);
    assert.equal(imp2.review.ai.runStatus, scenarioKind);
    assert.equal(imp2.review.ai.complete, false);
    assert.equal(imp2.review.confirm, false);
    const advAgain = assess(imp2.model, checklist(imp2.model, imp2.review.task), imp2.review);
    assert.notEqual(advAgain.status, 'ready');
    const md2 = markdown(imp2.model, checklist(imp2.model, imp2.review.task), imp2.review, 'approve');
    assert.ok(md2.includes(scenarioKind));
  }
});

test('TC2 (B11) · distinguishes called, not_called, unknown, reused (0 new sends) and manual states across export/import', async () => {
  const task = 'Kiểm tra 5 trạng thái gói.';
  const report = makeTwoFileReport(task);
  const limits = makeTightTwoPacketLimits(report, task);

  // Run 1: packet 1 valid (called), packet 2 local 403 reject (not_called)
  const s1 = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini', limits });
  s1.confirmCurrentPlan();
  const r1 = await s1.runApiReview({
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 2) {
        const err = new Error('Local server rejected 403');
        err.code = 'http_403';
        err.deliveryStatus = 'not_sent';
        err.providerState = 'not_called';
        err.providerCalled = false;
        err.localServerRejected = true;
        throw err;
      }
      return makeReplyForPkt(pkt, { planId: s1.getState().plan.planId, part: pkt.part });
    },
  });
  assert.equal(classifyPacketOutcomeState(r1.partOutcomes[0]), 'called');
  assert.equal(classifyPacketOutcomeState(r1.partOutcomes[1]), 'not_called');

  // Retry: packet 1 reused (0 network), packet 2 network timeout (unknown)
  let retryCalls = 0;
  s1.confirmCurrentPlan();
  const r2 = await s1.retryApiReview(r1, {
    transport: async (_p, _m, pkt) => {
      retryCalls++;
      assert.equal(pkt.part, 2);
      const err = new Error('Timeout');
      err.name = 'TimeoutError';
      err.deliveryStatus = 'transport_unknown';
      err.providerState = 'unknown';
      throw err;
    },
  });
  assert.equal(retryCalls, 1);
  assert.equal(r2.sentDisclosure.length, 1);
  assert.equal(r2.reusedDisclosures.length, 1);
  assert.equal(classifyPacketOutcomeState(r2.partOutcomes[0]), 'reused');
  assert.equal(classifyPacketOutcomeState(r2.partOutcomes[1]), 'unknown');

  const { review, rows } = reviewed(report);
  replaceAI(review, r2, report);
  const expRetry = JSON.parse(JSON.stringify(portable(report, review, assess(report, rows, review))));
  const impRetry = importSession(expRetry);
  assert.equal(classifyPacketOutcomeState(impRetry.review.ai.partOutcomes[0]), 'reused');
  assert.equal(classifyPacketOutcomeState(impRetry.review.ai.partOutcomes[1]), 'unknown');
  assert.equal(impRetry.review.ai.sentDisclosure.length, 1);
  assert.equal(impRetry.review.ai.reusedDisclosures.length, 1);
  const htmlRetry = aiResult(impRetry.review.ai, impRetry.model.files.length);
  assert.match(htmlRetry, /dùng lại|tái sử dụng/);
  assert.match(htmlRetry, /chưa rõ tới provider|Chưa xác định/);
  const htmlRetryCurrentSection = htmlRetry.split('<details class="ai-disclosure-history"')[0];
  assert.equal(htmlRetryCurrentSection.includes('Chắc chắn chưa gọi provider'), false);
  assert.equal(htmlRetryCurrentSection.includes('chưa gửi:'), false);
  const mdRetry = markdown(impRetry.model, checklist(impRetry.model, impRetry.review.task), impRetry.review, 'comment');
  assert.match(mdRetry, /chưa rõ tới provider: 1/);
  assert.equal(mdRetry.includes('chưa gửi:'), false);

  // DeliveryStatus always overrides contradictory providerState in classifier, and import rejects tampered unknown -> not_called
  assert.equal(
    classifyPacketOutcomeState({ deliveryStatus: 'transport_unknown', providerState: 'not_called', reused: false }),
    'unknown',
  );
  const tamperedUnknownPartOnly = structuredClone(expRetry);
  tamperedUnknownPartOnly.ai.partOutcomes[1].providerState = 'not_called';
  assert.throws(
    () => importSession(tamperedUnknownPartOnly),
    (err) => err instanceof SessionImportError && err.code === 'packet_state_mismatch',
  );
  const tamperedUnknownBoth = structuredClone(expRetry);
  tamperedUnknownBoth.ai.partOutcomes[1].providerState = 'not_called';
  tamperedUnknownBoth.ai.sentDisclosure[0].providerState = 'not_called';
  assert.throws(
    () => importSession(tamperedUnknownBoth),
    (err) => err instanceof SessionImportError,
  );

  // Redacted retry export retains reused & unknown states in readOnlyHistory while rejecting unknown -> not_called
  const redactedRetryExp = JSON.parse(
    JSON.stringify(
      portable(
        report,
        {
          ...review,
          revokedScope: { excludedPaths: ['a.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
        },
        assess(report, rows, review),
      ),
    ),
  );
  const impRedactedRetry = importSession(redactedRetryExp);
  assert.equal(impRedactedRetry.mode, 'readOnlyHistory');
  assert.equal(impRedactedRetry.retryReusable, false);
  assert.equal(classifyPacketOutcomeState(impRedactedRetry.review.ai.partOutcomes[0]), 'reused');
  assert.equal(classifyPacketOutcomeState(impRedactedRetry.review.ai.partOutcomes[1]), 'unknown');
  const tamperedRedactedUnknown = structuredClone(redactedRetryExp);
  tamperedRedactedUnknown.ai.partOutcomes[1].providerState = 'not_called';
  assert.throws(
    () => importSession(tamperedRedactedUnknown),
    (err) => err instanceof SessionImportError && err.code === 'packet_state_mismatch',
  );

  // Manual import preserves priorSessionDisclosures with 0 API calls in current run
  const sManual = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits,
    existing: r2,
  });
  const pkts = sManual.getSanitizedPackets();
  sManual.markManualCopied(0);
  assert.equal(sManual.getState().copiedParts.includes(1), true);
  for (let i = 0; i < pkts.length; i++) {
    sManual.importManualPart(
      i,
      makeReplyForPkt(pkts[i], { planId: sManual.getState().plan.planId, part: pkts[i].part }),
    );
  }
  const manualRes = sManual.finalizeManualReview();
  assert.equal(manualRes.sentDisclosure.length, 0);
  assert.equal(manualRes.priorSessionDisclosures.length, 3);
  assert.equal(classifyPacketOutcomeState(manualRes.partOutcomes[0]), 'imported_manual');
  assert.equal(
    classifyPacketOutcomeState({ deliveryStatus: 'copied_manual', reused: false }),
    'copied_manual',
  );
});

test('TC3 (B12) · describeExportPayload, 0/7 CANARIES + opaque secret redaction, 0 forbidden keys and 0 network calls', async () => {
  const fx = leakAndExclusion();
  const opaqueCodeLeak = 'z9qX_opaque_excluded_code_7712';
  const opaqueSecretErr = 'xK7m_raw_token_secret_5501';
  const opaqueNote = 'm8kL_revoked_note_4409';
  const pairingHex = '0123456789abcdef0123456789abcdef0123';

  // Inject opaque code in excluded file and private/caller.ts (also revoked)
  const report = structuredClone(fx.report);
  const secFile = report.files.find((f) => f.path === 'secrets/internal.ts');
  if (secFile) secFile.current += `\n// ${opaqueCodeLeak}`;
  const secNode = report.nodes.find((n) => n.path === 'secrets/internal.ts');
  if (secNode?.current) secNode.current.code += `\n// ${opaqueCodeLeak}`;

  const session = createAiSessionState({
    report,
    task: fx.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  for (const ex of fx.excludedPaths) session.toggleExcludedPath(ex, true);
  session.confirmCurrentPlan();
  const aiRes = await session.runApiReview({
    transport: async (_p, _m, pkt) =>
      makeReplyForPkt(pkt, { planId: session.getState().plan.planId, part: pkt.part }),
  });
  aiRes.partOutcomes[0].error = `Auth sk-live1234567890 Bearer tok_abc999 X-DiffFox: ${pairingHex} /Users/dev/secret/key.txt ${CANARIES.mockKey} ${CANARIES.pairingToken} ${opaqueSecretErr}`;

  const { review, rows } = reviewed(report);
  mergeRevokedScope(review, session.getRevokedScope());
  replaceAI(review, aiRes, report);
  review.notes.push({ location: 'secrets/internal.ts:1', text: `${CANARIES.privateNote} ${opaqueNote}` });
  review.notes.push({ location: 'Chung', text: CANARIES.privateNote });

  const advice = assess(report, rows, review);
  const descFalse = describeExportPayload(report, review, advice, false);
  const descTrue = describeExportPayload(report, review, advice, true);
  assert.equal(descFalse.hasRedactions, true);
  assert.ok(descFalse.included.length >= 3);
  assert.ok(descFalse.excluded.some((x) => x.includes('Ghi chú riêng')));
  assert.equal(descTrue.withNotes, true);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Network call forbidden during export/import');
  };
  try {
    const exportedNoNotes = portable(report, review, advice, false, {
      env: fx.mockCredentials,
      secrets: [fx.pairingToken, opaqueSecretErr],
    });
    const exportedWithNotes = portable(report, review, advice, true, {
      env: fx.mockCredentials,
      secrets: [fx.pairingToken, opaqueSecretErr],
    });
    assertNoForbiddenKeysDeep(exportedNoNotes);
    assertNoForbiddenKeysDeep(exportedWithNotes);

    const jsonNoNotes = JSON.stringify(exportedNoNotes);
    const jsonWithNotes = JSON.stringify(exportedWithNotes);
    const aiPayloadOnly = JSON.stringify({
      issues: exportedWithNotes.ai.issues,
      summaries: exportedWithNotes.ai.summaries,
      partOutcomes: exportedWithNotes.ai.partOutcomes,
      sentDisclosure: exportedWithNotes.ai.sentDisclosure,
      verificationScope: exportedWithNotes.ai.verificationScope,
    });

    // 1) Unapproved caller (private/caller.ts not excluded): AI outputs/disclosures/verificationScope have 0/7 CANARIES,
    //    and exported.ai as a whole has 0 unapproved caller body.
    for (const c of Object.values(CANARIES)) {
      assert.equal(aiPayloadOnly.includes(c), false, `CANARY leaked in ai payload: ${c}`);
    }
    assert.equal(JSON.stringify(exportedWithNotes.ai).includes(CANARIES.unapprovedCallerBody), false);

    // Zero leak of excluded/private/secret/untrusted-rule CANARIES across entire JSON (withNotes=false).
    for (const c of [
      CANARIES.excludedPath,
      CANARIES.privateNote,
      CANARIES.mockKey,
      CANARIES.headRule,
      CANARIES.pairingToken,
    ]) {
      assert.equal(jsonNoNotes.includes(c), false, `CANARY leaked (withNotes=false): ${c}`);
    }
    // Zero leak of excluded/secret/revoked-note markers even when withNotes=true.
    for (const secret of [
      CANARIES.excludedPath,
      CANARIES.mockKey,
      CANARIES.headRule,
      CANARIES.pairingToken,
      opaqueCodeLeak,
      opaqueSecretErr,
      opaqueNote,
      'sk-live1234567890',
      'tok_abc999',
      pairingHex,
      '/Users/dev/secret/key.txt',
    ]) {
      assert.equal(jsonWithNotes.includes(secret), false, `Secret leaked (withNotes=true): ${secret}`);
    }

    const imported = importSession(jsonWithNotes);
    assert.equal(imported.mode, 'readOnlyHistory');
    assert.equal(imported.retryReusable, false);

    // 2) Revoked/excluded caller (private/caller.ts also excluded): ENTIRE JSON has 0/7 CANARIES.
    const sessionAllRevoked = createAiSessionState({
      report,
      task: fx.task,
      provider: 'openai',
      model: 'gpt-5.4-mini',
    });
    for (const ex of [...fx.excludedPaths, 'private/caller.ts']) {
      sessionAllRevoked.toggleExcludedPath(ex, true);
    }
    sessionAllRevoked.confirmCurrentPlan();
    const aiAllRevoked = await sessionAllRevoked.runApiReview({
      transport: async (_p, _m, pkt) =>
        makeReplyForPkt(pkt, { planId: sessionAllRevoked.getState().plan.planId, part: pkt.part }),
    });
    aiAllRevoked.partOutcomes[0].error = `Leak ${CANARIES.mockKey} ${CANARIES.pairingToken} ${opaqueSecretErr}`;
    const revAll = reviewed(report);
    mergeRevokedScope(revAll.review, sessionAllRevoked.getRevokedScope());
    replaceAI(revAll.review, aiAllRevoked, report);
    revAll.review.notes.push({ location: 'private/caller.ts:2', text: `${CANARIES.privateNote} ${opaqueNote}` });

    const expAllNoNotes = JSON.stringify(
      portable(report, revAll.review, assess(report, revAll.rows, revAll.review), false, {
        env: fx.mockCredentials,
        secrets: [fx.pairingToken, opaqueSecretErr],
      }),
    );
    const expAllWithNotes = JSON.stringify(
      portable(report, revAll.review, assess(report, revAll.rows, revAll.review), true, {
        env: fx.mockCredentials,
        secrets: [fx.pairingToken, opaqueSecretErr],
      }),
    );
    for (const c of Object.values(CANARIES)) {
      assert.equal(expAllNoNotes.includes(c), false, `CANARY leaked in full revoked JSON (withNotes=false): ${c}`);
      assert.equal(expAllWithNotes.includes(c), false, `CANARY leaked in full revoked JSON (withNotes=true): ${c}`);
    }
    for (const secret of [opaqueCodeLeak, opaqueSecretErr, opaqueNote]) {
      assert.equal(expAllWithNotes.includes(secret), false, `Opaque secret leaked in full revoked JSON: ${secret}`);
    }
    const impAllRevoked = importSession(expAllWithNotes);
    assert.equal(impAllRevoked.mode, 'readOnlyHistory');
    assert.equal(impAllRevoked.retryReusable, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('TC4 (B13, A08, A13) · distinguishes verified vs readOnlyHistory vs fail-closed reject (including unredacted tampering alongside redactions)', async () => {
  const task = 'Kiểm tra 3 kết cục nhập.';
  const report = makeTwoFileReport(task);
  const s = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini' });
  s.confirmCurrentPlan();
  const aiRes = await s.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: s.getState().plan.planId, part: pkt.part }),
  });
  const { review, rows } = reviewed(report);
  replaceAI(review, aiRes, report);
  const verifiedExport = JSON.parse(JSON.stringify(portable(report, review, assess(report, rows, review))));

  // 1) verified
  const okImport = importSession(verifiedExport);
  assert.equal(okImport.mode, 'verified');
  assert.deepEqual(okImport.verificationLimits, []);
  assert.equal(okImport.retryReusable, true);

  // 2) readOnlyHistory: legacy v0.4 (A13), missing SHA, and valid redactions
  const legacyReport = price('0.80');
  const legacyAi = combine(
    [parseReview(makeReplyForPkt(packets(legacyReport, legacyReport.metadata.task)[0]), packets(legacyReport, legacyReport.metadata.task)[0])],
    'ollama',
    'qwen2.5-coder:7b',
    packets(legacyReport, legacyReport.metadata.task),
    legacyReport.metadata.task,
  );
  const legacyRes = importSession({ ...legacyReport, ai: legacyAi });
  assert.equal(legacyRes.mode, 'readOnlyHistory');
  assert.equal(legacyRes.retryReusable, false);
  assert.ok(legacyRes.verificationLimits.length >= 1);

  const noShaModel = structuredClone(report);
  delete noShaModel.metadata.baseSha;
  delete noShaModel.metadata.headSha;
  const sNoSha = createAiSessionState({ report: noShaModel, task, provider: 'openai', model: 'gpt-5.4-mini' });
  sNoSha.confirmCurrentPlan();
  const aiNoSha = await sNoSha.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: sNoSha.getState().plan.planId, part: pkt.part }),
  });
  const revNoSha = reviewed(noShaModel);
  replaceAI(revNoSha.review, aiNoSha, noShaModel);
  const noShaReport = JSON.parse(
    JSON.stringify(portable(noShaModel, revNoSha.review, assess(noShaModel, revNoSha.rows, revNoSha.review))),
  );
  const noShaRes = importSession(noShaReport);
  assert.equal(noShaRes.mode, 'readOnlyHistory');
  assert.equal(noShaRes.retryReusable, false);

  // 3) fail-closed reject cases (must leave currently open session & navigation untouched)
  const openUiState = { model: okImport.model, review: okImport.review, panel: { node: 'a.ts::fnA', view: 'diff' }, tab: 'files' };
  const snapshotBefore = JSON.stringify(openUiState);

  const invalidPayloads = [
    '{not-json',
    { ...verifiedExport, schema: 99 },
    { ...verifiedExport, session: { ...verifiedExport.session, sessionSchema: 99 } },
    (() => {
      const d = structuredClone(verifiedExport);
      d.metadata.headSha = 'c'.repeat(40);
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.planId = 'plan:sha256:0000000000000000';
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.partOutcomes[0].packetHash = 'sha256:0000000000000000';
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.partOutcomes[0].issues[0].quote = 'tampered_quote_A08';
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.partOutcomes[0].deliveryStatus = 'sent_no_valid_result';
      d.ai.complete = true;
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.executionKey = 'exec:sha256:1111111111111111';
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.session.confirm = true;
      return d;
    })(),
    (() => {
      const d = structuredClone(verifiedExport);
      d.ai.selection.trustedRulesSource = 'head';
      return d;
    })(),
  ];

  // Also test tampered quote on an unredacted file inside a report that HAS redactions!
  const sRed = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini' });
  sRed.toggleExcludedPath('b.ts', true);
  sRed.confirmCurrentPlan();
  const aiRed = await sRed.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: sRed.getState().plan.planId, part: pkt.part }),
  });
  const rRed = reviewed(report);
  mergeRevokedScope(rRed.review, sRed.getRevokedScope());
  replaceAI(rRed.review, aiRed, report);
  const redactedExport = JSON.parse(JSON.stringify(portable(report, rRed.review, assess(report, rRed.rows, rRed.review))));
  assert.ok(redactedExport.session.redactions.length > 0);
  const validRedactedImport = importSession(redactedExport);
  assert.equal(validRedactedImport.mode, 'readOnlyHistory');
  const tamperedUnredactedQuote = structuredClone(redactedExport);
  tamperedUnredactedQuote.ai.partOutcomes[0].issues[0].quote = 'forged_quote_on_unredacted_a_ts';
  invalidPayloads.push(tamperedUnredactedQuote);

  // Two-way checks: stripping ai.issues / ai.summaries while partOutcomes keeps findings/summaries must fail closed.
  for (const baseDoc of [verifiedExport, redactedExport]) {
    const strippedIssues = structuredClone(baseDoc);
    strippedIssues.ai.issues = [];
    invalidPayloads.push(strippedIssues);

    const strippedSummaries = structuredClone(baseDoc);
    strippedSummaries.ai.summaries = [];
    invalidPayloads.push(strippedSummaries);
  }

  // Tampering failedParts, unprocessedParts, incompleteReasons, hasPartialScope, or rejected on a partial run must fail closed.
  const tightLimits = makeTightTwoPacketLimits(report, task);
  const sPartial = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini', limits: tightLimits });
  const acPartial = new AbortController();
  sPartial.confirmCurrentPlan();
  const partialRes = await sPartial.runApiReview({
    signal: acPartial.signal,
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 1) {
        acPartial.abort();
        throw new Error('Packet 1 failed');
      }
      return makeReplyForPkt(pkt, { planId: sPartial.getState().plan.planId, part: pkt.part });
    },
  });
  assert.deepEqual(partialRes.failedParts, [1]);
  assert.deepEqual(partialRes.unprocessedParts, [2]);
  const rPart = reviewed(report);
  replaceAI(rPart.review, partialRes, report);
  const partialExport = JSON.parse(JSON.stringify(portable(report, rPart.review, assess(report, rPart.rows, rPart.review))));
  for (const fieldMut of [
    (d) => { d.ai.failedParts = []; },
    (d) => { d.ai.unprocessedParts = []; },
    (d) => { d.ai.incompleteReasons = []; },
  ]) {
    const mutated = structuredClone(partialExport);
    fieldMut(mutated);
    invalidPayloads.push(mutated);
  }
  const partialScopeMutated = structuredClone(redactedExport);
  partialScopeMutated.ai.hasPartialScope = false;
  invalidPayloads.push(partialScopeMutated);

  // Tampering ai.rejected downward when partOutcomes has rejected citations must fail closed.
  const sRej = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini' });
  sRej.confirmCurrentPlan();
  const rejAi = await sRej.runApiReview({
    transport: async (_p, _m, pkt) =>
      JSON.stringify({
        planId: sRej.getState().plan.planId,
        part: pkt.part,
        summary: 'Tóm tắt',
        impact: 'Ảnh hưởng',
        findings: [
          JSON.parse(makeReplyForPkt(pkt)).findings[0],
          {
            severity: 'low',
            requirement: 1,
            path: 'a.ts',
            side: 'current',
            line: 1,
            quote: 'fabricated_nonexistent_quote',
            title: 'Bị loại',
            why: 'Sai',
            fix: 'Bỏ',
            test: 'Test',
          },
        ],
      }),
  });
  assert.equal(rejAi.rejected, 1);
  const rRej = reviewed(report);
  replaceAI(rRej.review, rejAi, report);
  const rejExport = JSON.parse(JSON.stringify(portable(report, rRej.review, assess(report, rRej.rows, rRej.review))));
  rejExport.ai.rejected = 0;
  invalidPayloads.push(rejExport);

  // Tampering packetPart or planId on a 2-packet verified session (keeping quote and packetHash intact) must fail closed.
  const sTwo = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini', limits: tightLimits });
  sTwo.confirmCurrentPlan();
  const twoRes = await sTwo.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: sTwo.getState().plan.planId, part: pkt.part }),
  });
  assert.equal(twoRes.partOutcomes.length, 2);
  assert.equal(twoRes.issues.length, 2);
  const rTwo = reviewed(report);
  replaceAI(rTwo.review, twoRes, report);
  const twoExport = JSON.parse(JSON.stringify(portable(report, rTwo.review, assess(report, rTwo.rows, rTwo.review))));
  assert.equal(importSession(twoExport).mode, 'verified');

  const tamperedPacketPart = structuredClone(twoExport);
  tamperedPacketPart.ai.partOutcomes[0].issues[0].packetPart = 2;
  tamperedPacketPart.ai.issues[0].packetPart = 2;
  invalidPayloads.push(tamperedPacketPart);

  const tamperedIssuePlanId = structuredClone(twoExport);
  const forgedPlanId = 'plan:sha256:9999999999999999';
  tamperedIssuePlanId.ai.partOutcomes[0].issues[0].planId = forgedPlanId;
  tamperedIssuePlanId.ai.issues[0].planId = forgedPlanId;
  invalidPayloads.push(tamperedIssuePlanId);

  const tamperedRedactedPart = structuredClone(redactedExport);
  tamperedRedactedPart.ai.partOutcomes[0].issues[0].packetPart = 2;
  tamperedRedactedPart.ai.issues[0].packetPart = 2;
  invalidPayloads.push(tamperedRedactedPart);

  const tamperedRedactedPlanId = structuredClone(redactedExport);
  tamperedRedactedPlanId.ai.partOutcomes[0].issues[0].planId = forgedPlanId;
  tamperedRedactedPlanId.ai.issues[0].planId = forgedPlanId;
  invalidPayloads.push(tamperedRedactedPlanId);

  // Tampering providerState or reused on verified 2-packet API session & redacted session must fail closed (B11).
  const tamperedProviderNotCalled = structuredClone(twoExport);
  tamperedProviderNotCalled.ai.partOutcomes[0].providerState = 'not_called';
  invalidPayloads.push(tamperedProviderNotCalled);

  const tamperedReusedTrue = structuredClone(twoExport);
  tamperedReusedTrue.ai.partOutcomes[0].reused = true;
  invalidPayloads.push(tamperedReusedTrue);

  const tamperedDisclosureProviderState = structuredClone(twoExport);
  tamperedDisclosureProviderState.ai.sentDisclosure[0].providerState = 'not_called';
  invalidPayloads.push(tamperedDisclosureProviderState);

  const tamperedRedactedProviderState = structuredClone(redactedExport);
  tamperedRedactedProviderState.ai.partOutcomes[0].providerState = 'not_called';
  invalidPayloads.push(tamperedRedactedProviderState);

  const tamperedRedactedReused = structuredClone(redactedExport);
  tamperedRedactedReused.ai.partOutcomes[0].reused = true;
  invalidPayloads.push(tamperedRedactedReused);

  // Missing disclosure history degrades to readOnlyHistory with conservative unknown state and survives import -> export -> re-import,
  // never coercing missing lists to [] or asserting reused without reusedDisclosures, with 0 network calls / auto-approvals.
  const noDisclosurePartial = structuredClone(partialExport);
  delete noDisclosurePartial.ai.sentDisclosure;
  delete noDisclosurePartial.ai.reusedDisclosures;
  delete noDisclosurePartial.ai.priorSessionDisclosures;
  delete noDisclosurePartial.ai.allSentDisclosures;

  const noDisclosureCompleted = structuredClone(twoExport);
  noDisclosureCompleted.ai.partOutcomes[0].reused = true;
  delete noDisclosureCompleted.ai.sentDisclosure;
  delete noDisclosureCompleted.ai.reusedDisclosures;
  delete noDisclosureCompleted.ai.priorSessionDisclosures;
  delete noDisclosureCompleted.ai.allSentDisclosures;
  const firstTwoFinding = aiFindings(report, twoRes)[0];
  noDisclosureCompleted.session.decisions.findings[firstTwoFinding.id] = { status: 'fail', note: 'Lỗi chặn cần giữ' };

  let tc4NetworkCalls = 0;
  const tc4OrigFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    tc4NetworkCalls++;
    throw new Error('Network forbidden in import/export round-trip');
  };
  try {
    // Round-trip 1: noDisclosurePartial (failed/unknown packet without disclosure history)
    const impNoDisc1 = importSession(noDisclosurePartial);
    assert.equal(impNoDisc1.mode, 'readOnlyHistory');
    assert.equal(impNoDisc1.retryReusable, false);
    assert.equal(impNoDisc1.review.confirm, false);
    assert.equal(impNoDisc1.review.ai.sentDisclosure, undefined);
    assert.equal(impNoDisc1.review.ai.reusedDisclosures, undefined);
    assert.equal(impNoDisc1.review.ai.runStatus, 'failed');
    assert.equal(impNoDisc1.review.ai.partOutcomes[0].providerState, 'unknown');
    assert.equal(impNoDisc1.review.ai.partOutcomes[1].providerState, 'not_called');
    assert.ok(impNoDisc1.verificationLimits.some((l) => l.includes('sentDisclosure/reusedDisclosures')));

    const reExpNoDisc1 = JSON.parse(
      JSON.stringify(
        portable(
          impNoDisc1.model,
          impNoDisc1.review,
          assess(impNoDisc1.model, checklist(impNoDisc1.model, impNoDisc1.review.task), impNoDisc1.review),
          false,
        ),
      ),
    );
    assert.equal(reExpNoDisc1.ai.sentDisclosure, undefined);
    assert.equal(reExpNoDisc1.ai.reusedDisclosures, undefined);

    const impNoDisc1Again = importSession(reExpNoDisc1);
    assert.equal(impNoDisc1Again.mode, 'readOnlyHistory');
    assert.equal(impNoDisc1Again.retryReusable, false);
    assert.equal(impNoDisc1Again.review.confirm, false);
    assert.equal(impNoDisc1Again.review.ai.runStatus, 'failed');
    assert.equal(impNoDisc1Again.review.ai.partOutcomes[0].providerState, 'unknown');
    assert.equal(impNoDisc1Again.review.ai.partOutcomes[1].providerState, 'not_called');
    assert.ok(impNoDisc1Again.verificationLimits.length > 0);
    const freshAfterNoDisc1 = createAiSessionState({
      report: impNoDisc1Again.model,
      task: impNoDisc1Again.review.task,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      existing: impNoDisc1Again.review.ai,
    }).getState();
    assert.equal(freshAfterNoDisc1.approvedContexts.length, 0);
    assert.equal(freshAfterNoDisc1.confirmedPlanId, null);

    // Round-trip 2: completed_valid without disclosure history & with unverified reused:true flag
    const impNoDisc2 = importSession(noDisclosureCompleted);
    assert.equal(impNoDisc2.mode, 'readOnlyHistory');
    assert.equal(impNoDisc2.retryReusable, false);
    assert.equal(impNoDisc2.review.confirm, false);
    assert.ok(impNoDisc2.verificationLimits.some((l) => l.includes('sentDisclosure/reusedDisclosures')));
    assert.ok(impNoDisc2.verificationLimits.some((l) => l.includes('reused')));
    assert.equal(impNoDisc2.review.ai.partOutcomes[0].reused, false);
    assert.notEqual(classifyPacketOutcomeState(impNoDisc2.review.ai.partOutcomes[0]), 'reused');
    assert.equal(impNoDisc2.review.ai.sentDisclosure, undefined);
    assert.equal(impNoDisc2.review.ai.reusedDisclosures, undefined);
    assert.equal(impNoDisc2.review.ai.issues.length, 2);
    const advNoDisc2 = assess(impNoDisc2.model, checklist(impNoDisc2.model, impNoDisc2.review.task), impNoDisc2.review);
    assert.equal(advNoDisc2.status, 'changes');

    const reExpNoDisc2 = JSON.parse(JSON.stringify(portable(impNoDisc2.model, impNoDisc2.review, advNoDisc2, false)));
    assert.equal(reExpNoDisc2.ai.sentDisclosure, undefined);
    assert.equal(reExpNoDisc2.ai.reusedDisclosures, undefined);

    const impNoDisc2Again = importSession(reExpNoDisc2);
    assert.equal(impNoDisc2Again.mode, 'readOnlyHistory');
    assert.equal(impNoDisc2Again.retryReusable, false);
    assert.equal(impNoDisc2Again.review.confirm, false);
    assert.equal(impNoDisc2Again.review.ai.partOutcomes[0].reused, false);
    assert.equal(impNoDisc2Again.review.ai.issues.length, 2);
    assert.ok(impNoDisc2Again.verificationLimits.length > 0);
    const advNoDisc2Again = assess(
      impNoDisc2Again.model,
      checklist(impNoDisc2Again.model, impNoDisc2Again.review.task),
      impNoDisc2Again.review,
    );
    assert.equal(advNoDisc2Again.status, 'changes');
    const freshAfterNoDisc2 = createAiSessionState({
      report: impNoDisc2Again.model,
      task: impNoDisc2Again.review.task,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      existing: impNoDisc2Again.review.ai,
    }).getState();
    assert.equal(freshAfterNoDisc2.approvedContexts.length, 0);
    assert.equal(freshAfterNoDisc2.confirmedPlanId, null);
  } finally {
    globalThis.fetch = tc4OrigFetch;
  }
  assert.equal(tc4NetworkCalls, 0);

  // Known-empty disclosure arrays on an active session with aborted/completed packets must still fail closed.
  const knownEmptyPartial = structuredClone(partialExport);
  knownEmptyPartial.ai.sentDisclosure = [];
  knownEmptyPartial.ai.reusedDisclosures = [];
  invalidPayloads.push(knownEmptyPartial);

  const noDisclosureBadCompleted = structuredClone(twoExport);
  delete noDisclosureBadCompleted.ai.sentDisclosure;
  delete noDisclosureBadCompleted.ai.reusedDisclosures;
  noDisclosureBadCompleted.ai.partOutcomes[0].providerState = 'not_called';
  invalidPayloads.push(noDisclosureBadCompleted);

  for (const badPayload of invalidPayloads) {
    assert.throws(
      () => importSession(badPayload),
      (err) => err instanceof SessionImportError,
    );
  }
  assert.equal(JSON.stringify(openUiState), snapshotBefore);
});

test('TC5 (B14) · CLI --out JSON <-> UI importSession <-> --retry-from interoperability and browser-bundle isolation', async (t) => {
  // Check browser-bundle isolation of src/session.mjs
  const sessionSrc = readFileSync(resolve('src/session.mjs'), 'utf8');
  assert.equal(/node:crypto|node:fs|providers\.mjs|server\.mjs|from ['"]typescript['"]/.test(sessionSrc), false);
  assert.equal(/\bBuffer\.byteLength\b|\bprocess\.env\b/.test(sessionSrc), false);

  const cwd = mkdtempSync(join(tmpdir(), 'difffox-sess-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(cwd, 'a.ts'), `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 1; }\n`);
  writeFileSync(join(cwd, 'b.ts'), `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 2; }\n`);
  git('add', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  writeFileSync(join(cwd, 'a.ts'), `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 10; }\n`);
  writeFileSync(join(cwd, 'b.ts'), `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 20; }\n`);
  git('add', '.');
  git('commit', '-qm', 'feature');
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Kiểm tra fnA và fnB.\n');

  let prevOut = '';
  assert.equal(
    await runCli(
      ['--repo', cwd, '--task', taskFile, '--max-packet-chars', '420', '--preview-ai', '--format', 'json'],
      { cwd, stdout: (s) => (prevOut += s), stderr: () => {} },
    ),
    0,
  );
  const plan = JSON.parse(prevOut);
  assert.equal(plan.packets.length, 2);

  const outPartial = join(cwd, 'cli-partial.json');
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--max-packet-chars',
        '420',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        plan.planId,
        '--confirm-execution',
        makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outPartial,
      ],
      {
        cwd,
        env: { ...process.env, OPENAI_API_KEY: 'sk-test-cli-0000' },
        stdout: () => {},
        stderr: () => {},
        fetcher: async (_url, opts) => {
          const pkt = JSON.parse(JSON.parse(opts.body).input);
          if (pkt.part === 2) return new Response('err', { status: 500 });
          return Response.json({
            output: [{ content: [{ type: 'output_text', text: makeReplyForPkt(pkt, { planId: plan.planId, part: 1 }) }] }],
          });
        },
      },
    ),
    5,
  );

  // CLI --out JSON imports cleanly into UI via importSession and has 0 forbidden keys
  const cliDoc = JSON.parse(readFileSync(outPartial, 'utf8'));
  assertNoForbiddenKeysDeep(cliDoc);
  const uiImported = importSession(cliDoc);
  assert.equal(uiImported.mode, 'verified');
  assert.equal(uiImported.retryReusable, true);

  // Exporting from UI with redactions produces readOnlyHistory JSON rejected by CLI --retry-from (exit 2)
  const redactedForCli = portable(
    uiImported.model,
    { ...uiImported.review, revokedScope: { excludedPaths: ['b.ts'], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] } },
    assess(uiImported.model, checklist(uiImported.model, uiImported.review.task), uiImported.review),
  );
  const redactedPath = join(cwd, 'ui-redacted.json');
  writeFileSync(redactedPath, JSON.stringify(redactedForCli));
  let retryCalls = 0;
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--max-packet-chars',
        '420',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        plan.planId,
        '--confirm-execution',
        makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from',
        redactedPath,
        '--out',
        join(cwd, 'should-not-write.json'),
      ],
      {
        cwd,
        env: { ...process.env, OPENAI_API_KEY: 'sk-test-cli-0000' },
        stdout: () => {},
        stderr: () => {},
        fetcher: async () => {
          retryCalls++;
          return new Response('', { status: 500 });
        },
      },
    ),
    2,
  );
  assert.equal(retryCalls, 0);
});

test('TC6 · separates historical verificationScope from send permissions on sameLineAccessors and multiSpanNode', async () => {
  const sla = sameLineAccessors();

  // Case A: sameLineAccessors (approve getter on current, leave setter omitted)
  const sessionA = createAiSessionState({
    report: sla.report,
    task: sla.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  const getterRow = sessionA
    .getContextRows()
    .find((c) => c.nodeId === sla.getterId && c.side === 'current');
  assert.ok(getterRow);
  sessionA.toggleContextSnippet(getterRow.id, true);
  sessionA.confirmCurrentPlan();
  const aiA = await sessionA.runApiReview({
    transport: async (_p, _m, pkt) =>
      JSON.stringify({
        planId: sessionA.getState().plan.planId,
        part: pkt.part,
        summary: 'Kiểm tra getter.',
        impact: 'Chỉ getter.',
        findings: [
          {
            severity: 'medium',
            requirement: 1,
            path: 'billing.ts',
            side: 'current',
            line: 2,
            quote: 'get price() { return calc(12); }',
            snippetId: getterRow.id,
            nodeId: sla.getterId,
            title: 'Getter dùng calc cố định',
            why: 'Giá cố định 12.',
            fix: 'Truyền tham số.',
            test: 'Test giá mới.',
          },
        ],
      }),
  });
  const revA = reviewed(sla.report);
  replaceAI(revA.review, aiA, sla.report);
  const exportedA = JSON.parse(JSON.stringify(portable(sla.report, revA.review, assess(sla.report, revA.rows, revA.review))));
  assert.equal(exportedA.ai.verificationScope.readOnly, true);
  assert.equal(exportedA.ai.verificationScope.taskVersion, exportedA.ai.target.taskVersion);
  assert.equal(exportedA.ai.verificationScope.historicalSnippets.length, 1);
  assert.equal(exportedA.ai.verificationScope.historicalSnippets[0].nodeId, sla.getterId);

  // Tampering historicalSnippets to include the omitted setter must be rejected fail-closed!
  const tamperedA = structuredClone(exportedA);
  const omittedSetterItem = tamperedA.ai.manifest.items.find(
    (i) => i.nodeId === sla.setterId && i.side === 'current',
  );
  tamperedA.ai.verificationScope.historicalSnippets.push({
    id: omittedSetterItem.id,
    nodeId: omittedSetterItem.nodeId,
    path: omittedSetterItem.path,
    side: omittedSetterItem.side,
    span: omittedSetterItem.span,
    sourceVersion: omittedSetterItem.sourceVersion,
    contentHash: omittedSetterItem.contentHash,
    taskVersion: tamperedA.ai.target.taskVersion,
  });
  assert.throws(() => importSession(tamperedA), SessionImportError);

  const importedA = importSession(exportedA);
  assert.equal(importedA.mode, 'verified');
  const citedFindingA = aiFindings(importedA.model, importedA.review.ai).find((x) => Boolean(x.quote));
  assert.ok(citedFindingA);
  const navA = resolveCitationTarget(importedA.model, citedFindingA);
  assert.equal(navA.ok, true);
  assert.equal(navA.nodeId, sla.getterId);

  // New session after import must have approvedContexts=[] and NOT auto-resend old snippet
  const freshStateA = createAiSessionState({
    report: importedA.model,
    task: importedA.review.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    existing: importedA.review.ai,
  });
  assert.deepEqual(freshStateA.getState().approvedContexts, []);
  assert.equal(freshStateA.getState().confirmedPlanId, null);
  assert.deepEqual(freshStateA.getState().plan.packets[0].context, []);

  // Re-export after import keeps verificationScope intact
  const reExportedA = JSON.parse(
    JSON.stringify(
      portable(
        importedA.model,
        importedA.review,
        assess(importedA.model, checklist(importedA.model, importedA.review.task), importedA.review),
      ),
    ),
  );
  assert.equal(importSession(reExportedA).mode, 'verified');

  // Case B: multiSpanNode (approve 1 of 2 spans on the same node)
  const ms = sla.multiSpanNode;
  const tv = computeTaskVersion(sla.task);
  const fullPlan = planReview(ms.report, sla.task, {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: ms.nodeId, side: 'current', span: ms.approvedSpan },
      { nodeId: ms.nodeId, side: 'current', span: ms.omittedSpan },
    ],
  });
  const approvedItem = fullPlan.manifest.items.find(
    (i) => i.nodeId === ms.nodeId && i.side === 'current' && i.span?.startLine === ms.approvedSpan.startLine,
  );
  assert.ok(approvedItem);
  const msSessionPlan = planReview(ms.report, sla.task, {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: ms.nodeId, side: 'current', span: ms.approvedSpan },
      { nodeId: ms.nodeId, side: 'current', span: ms.omittedSpan },
    ],
    approvedContexts: [
      {
        id: approvedItem.id,
        nodeId: approvedItem.nodeId,
        path: approvedItem.path,
        side: approvedItem.side,
        span: approvedItem.span,
        sourceVersion: approvedItem.sourceVersion,
        contentHash: approvedItem.contentHash,
        taskVersion: tv,
      },
    ],
  });
  assert.equal(msSessionPlan.packets[0].context.length, 1);

  const msPkt = msSessionPlan.packets[0];
  const msVerifiedReply = makeReplyForPkt(msPkt, { planId: msSessionPlan.planId, part: 1 });
  const msRun = await (
    await import('../src/run-core.mjs')
  ).runPlannedReview({
    report: ms.report,
    task: sla.task,
    selection: {
      changedPaths: ['pricing.ts'],
      requestedSpans: [
        { nodeId: ms.nodeId, side: 'current', span: ms.approvedSpan },
        { nodeId: ms.nodeId, side: 'current', span: ms.omittedSpan },
      ],
      approvedContexts: [
        {
          id: approvedItem.id,
          nodeId: approvedItem.nodeId,
          path: approvedItem.path,
          side: approvedItem.side,
          span: approvedItem.span,
          sourceVersion: approvedItem.sourceVersion,
          contentHash: approvedItem.contentHash,
          taskVersion: tv,
        },
      ],
      taskVersion: tv,
    },
    expectedPlanId: msSessionPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async () => msVerifiedReply,
  });
  const revB = reviewed(ms.report);
  replaceAI(revB.review, msRun, ms.report);
  const exportedB = JSON.parse(
    JSON.stringify(portable(ms.report, revB.review, assess(ms.report, revB.rows, revB.review))),
  );
  assert.equal(exportedB.ai.verificationScope.historicalSnippets.length, 1);
  assert.equal(exportedB.ai.verificationScope.historicalRequestedSpans.length, 2);

  const importedB = importSession(exportedB);
  assert.equal(importedB.mode, 'verified');
  const freshStateB = createAiSessionState({
    report: importedB.model,
    task: importedB.review.task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    existing: importedB.review.ai,
  });
  assert.deepEqual(freshStateB.getState().approvedContexts, []);
  assert.deepEqual(freshStateB.getState().plan.packets[0].context, []);
});

test('TC7 · redacts revoked finding/notes (including non-CANARY strings) even after a newer run completes via replaceAI while keeping blocker open', async () => {
  const opaqueCode = 'q7wE_revoked_code_secret_83921';
  const opaqueFindingNote = 'r4tY_revoked_finding_note_11203';
  const opaqueLineNote = 'u8iO_revoked_line_note_55102';
  const task = 'Kiểm tra a.ts và b.ts.';
  const report = analyze(
    new Map([
      ['a.ts', 'export function fnA(x: number) { return x + 1; }\n'],
      ['b.ts', `export function fnB(y: number) {\n  const token = '${opaqueCode}';\n  return token.length + y;\n}\n`],
    ]),
    new Map([
      ['a.ts', 'export function fnA(x: number) { return x + 10; }\n'],
      ['b.ts', `export function fnB(y: number) {\n  const token = '${opaqueCode}';\n  return token.length + y + 1;\n}\n`],
    ]),
    { ...meta, task },
  );

  // Run 1 covers both files; reviewer confirms fail + note on b.ts finding and adds a line note on b.ts
  const s1 = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini' });
  s1.confirmCurrentPlan();
  const run1 = await s1.runApiReview({
    transport: async (_p, _m, pkt) =>
      JSON.stringify({
        planId: s1.getState().plan.planId,
        part: pkt.part,
        summary: 'Kiểm tra cả hai tệp.',
        impact: 'Có thay đổi ở b.ts.',
        findings: [
          {
            severity: 'high',
            requirement: 1,
            path: 'b.ts',
            side: 'current',
            line: 2,
            quote: `const token = '${opaqueCode}';`,
            title: `Rò mã ${opaqueCode}`,
            why: `Chứa ${opaqueCode}`,
            fix: 'Xóa chuỗi cứng.',
            test: 'Kiểm tra lại.',
          },
        ],
      }),
  });

  const { review, rows } = reviewed(report);
  replaceAI(review, run1, report);
  const bFinding = aiFindings(report, run1)[0];
  review.findings[bFinding.id] = { status: 'fail', note: `Ghi chú riêng: ${opaqueFindingNote}` };
  review.notes.push({ location: 'b.ts:2', text: `Nhận xét dòng: ${opaqueLineNote}` });

  // Reviewer revokes b.ts, then runs a NEW AI review on a.ts that completes cleanly (revokedMidRun = false)
  const s2 = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    existing: run1,
    revokedScope: review.revokedScope,
  });
  s2.toggleExcludedPath('b.ts', true);
  mergeRevokedScope(review, s2.getRevokedScope());
  s2.confirmCurrentPlan();
  const run2 = await s2.runApiReview({
    transport: async (_p, _m, pkt) =>
      makeReplyForPkt(pkt, { planId: s2.getState().plan.planId, part: pkt.part }),
  });
  assert.equal(run2.runStatus, 'completed');
  assert.equal(run2.revokedMidRun, false);
  replaceAI(review, run2, report);

  for (const withNotes of [false, true]) {
    const exported = JSON.parse(
      JSON.stringify(portable(report, review, assess(report, rows, review), withNotes)),
    );
    const jsonText = JSON.stringify(exported);
    for (const secret of [opaqueCode, opaqueFindingNote, opaqueLineNote]) {
      assert.equal(jsonText.includes(secret), false, `Revoked secret leaked (withNotes=${withNotes}): ${secret}`);
    }
    assert.ok(exported.session.redactions.length > 0);

    const imported = importSession(exported);
    assert.equal(imported.mode, 'readOnlyHistory');
    assert.equal(imported.retryReusable, false);
    assert.ok(imported.verificationLimits.length > 0);

    const importedAdvice = assess(
      imported.model,
      checklist(imported.model, imported.review.task),
      imported.review,
    );
    assert.equal(importedAdvice.status, 'changes');
    assert.ok(importedAdvice.counts.block >= 1);
    assert.ok(
      imported.review.carried.some((c) => c.id.startsWith('carry:revoked:') && c.redacted === true),
    );
    assert.ok(
      importedAdvice.items.some((it) => it.id.startsWith('carry:revoked:') && it.tier === 'block'),
    );
  }
});

test('TC8 · CLI redacts secrets in task/filenames/model across JSON and HTML (with and without --ai)', async (t) => {
  const taskSecret = 'sk-cli-task-secret-7788';
  const apiSecret = 'sk-cli-env-key-9911';
  const filenameSecret = 'sk-filename-secret-5566';
  const fileContentSecret = 'sk-filecontent-secret-7788';
  const cwd = mkdtempSync(join(tmpdir(), 'difffox-cli-redact-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'a.ts'), 'export function fnA(x: number) { return x + 1; }\n');
  writeFileSync(join(cwd, `src/${filenameSecret}.ts`), "export const cfg = 'old';\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  writeFileSync(join(cwd, 'a.ts'), 'export function fnA(x: number) { return x + 10; }\n');
  writeFileSync(join(cwd, `src/${filenameSecret}.ts`), `export const cfg = '${fileContentSecret}';\n`);
  git('add', '.');
  git('commit', '-qm', 'feature');

  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, `Kiểm tra fnA với token ${taskSecret}\n`);

  // 1) Without --ai: JSON and HTML must redact all secrets (including filename/content secrets in session.redactions & scope).
  const outNoAiJson = join(cwd, 'no-ai.json');
  const outNoAiHtml = join(cwd, 'no-ai.html');
  let outLog = '';
  let errLog = '';
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--out', outNoAiJson], {
      cwd,
      env: { ...process.env, OPENAI_API_KEY: apiSecret },
      stdout: (s) => (outLog += s),
      stderr: (s) => (errLog += s),
    }),
    0,
  );
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--out', outNoAiHtml], {
      cwd,
      env: { ...process.env, OPENAI_API_KEY: apiSecret },
      stdout: (s) => (outLog += s),
      stderr: (s) => (errLog += s),
    }),
    0,
  );
  const noAiJsonRaw = readFileSync(outNoAiJson, 'utf8');
  const noAiHtmlRaw = readFileSync(outNoAiHtml, 'utf8');
  for (const s of [taskSecret, apiSecret, filenameSecret, fileContentSecret]) {
    assert.equal(noAiJsonRaw.includes(s), false);
    assert.equal(noAiHtmlRaw.includes(s), false);
    assert.equal(outLog.includes(s), false);
    assert.equal(errLog.includes(s), false);
  }
  const noAiDoc = JSON.parse(noAiJsonRaw);
  assert.ok(noAiDoc.session.redactions.some((r) => r.kind === 'secret_redaction' && String(r.path || '').includes('[REDACTED]')));
  assert.equal(JSON.stringify(noAiDoc.session.redactions).includes(filenameSecret), false);
  assert.equal(JSON.stringify(noAiDoc.session.scope).includes(filenameSecret), false);
  const htmlMatch1 = noAiHtmlRaw.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(htmlMatch1);
  const embeddedModel1 = JSON.parse(htmlMatch1[1].replace(/\\u003c/g, '<'));
  assert.ok(embeddedModel1.metadata.task.includes('[REDACTED]'));
  assert.equal(JSON.stringify(embeddedModel1.session.redactions).includes(filenameSecret), false);
  assert.equal(JSON.stringify(embeddedModel1.session.scope).includes(filenameSecret), false);
  assert.equal(importSession(embeddedModel1).mode, 'readOnlyHistory');
  assert.equal(importSession(noAiDoc).mode, 'readOnlyHistory');

  // 2) With --ai: JSON and HTML redact task/filename/content/API secrets, including session.redactions & scope.
  let prevJson = '';
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--preview-ai', '--format', 'json'], {
      cwd,
      stdout: (s) => (prevJson += s),
      stderr: () => {},
    }),
    0,
  );
  const plan = JSON.parse(prevJson);
  const outAiJson = join(cwd, 'with-ai.json');
  const outAiHtml = join(cwd, 'with-ai.html');
  const mockFetcher = async (_url, opts) => {
    const pkt = JSON.parse(JSON.parse(opts.body).input);
    return Response.json({
      output: [{ content: [{ type: 'output_text', text: makeReplyForPkt(pkt, { planId: plan.planId, part: pkt.part }) }] }],
    });
  };
  for (const outFile of [outAiJson, outAiHtml]) {
    assert.equal(
      await runCli(
        [
          '--repo',
          cwd,
          '--task',
          taskFile,
          '--ai',
          'openai',
          '--model',
          'gpt-5.4-mini',
          '--confirm-plan',
          plan.planId,
          '--confirm-execution',
          makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
          '--out',
          outFile,
        ],
        {
          cwd,
          env: { ...process.env, OPENAI_API_KEY: apiSecret },
          stdout: () => {},
          stderr: () => {},
          fetcher: mockFetcher,
        },
      ),
      0,
    );
  }
  const aiJsonRaw = readFileSync(outAiJson, 'utf8');
  const aiHtmlRaw = readFileSync(outAiHtml, 'utf8');
  for (const s of [taskSecret, apiSecret, filenameSecret, fileContentSecret]) {
    assert.equal(aiJsonRaw.includes(s), false);
    assert.equal(aiHtmlRaw.includes(s), false);
  }
  const aiHtmlMatch = aiHtmlRaw.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(aiHtmlMatch);
  const embeddedAiModel = JSON.parse(aiHtmlMatch[1].replace(/\\u003c/g, '<'));
  assert.equal(JSON.stringify(embeddedAiModel.session.redactions).includes(filenameSecret), false);
  assert.equal(JSON.stringify(embeddedAiModel.session.scope).includes(filenameSecret), false);
  const importedCliAi = importSession(aiJsonRaw);
  assert.equal(importedCliAi.mode, 'readOnlyHistory');
  assert.equal(importedCliAi.retryReusable, false);
  assert.equal(importedCliAi.review.ai.issues.length, 1);
});

test('TC9 · UI session export with secret in task reimports cleanly as readOnlyHistory while rejecting tampering', async () => {
  const uiTaskSecret = 'sk-ui-task-secret-4321';
  const task = `Kiểm tra a.ts và b.ts với ${uiTaskSecret}`;
  const report = makeTwoFileReport(task);
  const s = createAiSessionState({ report, task, provider: 'openai', model: 'gpt-5.4-mini' });
  s.confirmCurrentPlan();
  const aiRes = await s.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: s.getState().plan.planId, part: pkt.part }),
  });
  const { review, rows } = reviewed(report);
  replaceAI(review, aiRes, report);
  const finding = aiFindings(report, aiRes)[0];
  review.findings[finding.id] = { status: 'fail', note: 'Lỗi thật ở a.ts' };

  const advice = assess(report, rows, review);
  const desc = describeExportPayload(report, review, advice, false);
  assert.equal(desc.hasRedactions, true);

  const exported = JSON.parse(JSON.stringify(portable(report, review, advice, false)));
  assert.equal(JSON.stringify(exported).includes(uiTaskSecret), false);
  assert.ok(exported.session.redactions.some((r) => r.kind === 'secret_redaction' && r.field === 'metadata.task'));

  const imported = importSession(exported);
  assert.equal(imported.mode, 'readOnlyHistory');
  assert.equal(imported.retryReusable, false);
  assert.ok(imported.verificationLimits.length > 0);
  const importedAdvice = assess(
    imported.model,
    checklist(imported.model, imported.review.task),
    imported.review,
  );
  assert.equal(importedAdvice.status, 'changes');
  assert.equal(imported.review.ai.issues.length, 1);

  // Tampering remaining quote or forging secret_redaction without [REDACTED] must still fail closed.
  const tamperedQuote = structuredClone(exported);
  tamperedQuote.ai.partOutcomes[0].issues[0].quote = 'tampered_quote_after_task_redaction';
  assert.throws(() => importSession(tamperedQuote), SessionImportError);

  const tamperedIssuesCleared = structuredClone(exported);
  tamperedIssuesCleared.ai.issues = [];
  assert.throws(() => importSession(tamperedIssuesCleared), SessionImportError);

  const forgedRedaction = structuredClone(exported);
  forgedRedaction.metadata.task = 'Task changed without redaction marker';
  forgedRedaction.ai.task = forgedRedaction.metadata.task;
  assert.throws(() => importSession(forgedRedaction), SessionImportError);
});

test('DF-509 · redacts excluded dir/file/symbol/barrel/skipped across contextMeta, manifest, metadata, session, partial runs, round-trip, and manual prompt', async () => {
  const exclDir = 'vaultdir_sess_509';
  const exclFile = 'hiddenfile_sess_509.ts';
  const exclBarrel = 'secretbarrel_sess_509.ts';
  const exclSymbol = 'hiddenSymbolSess509';
  const exclSkipped = 'skipped_sess_509.sql';
  const exclPath = `${exclDir}/${exclFile}`;
  const excludedTokens = [exclDir, exclFile, exclBarrel, exclSymbol, exclSkipped];
  const assertNoExcluded = (value, label) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const tok of excludedTokens) {
      assert.equal(text.includes(tok), false, `${label} leaked ${tok}`);
    }
  };

  const task = 'Kiểm tra calculateTotal và renewPlan.';
  const base = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) {\n  return Math.round(x * 100) / 100;\n}\n'],
    ['billing.ts', "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) {\n  return calculateTotal(x);\n}\n"],
    [`${exclDir}/${exclBarrel}`, "export { calculateTotal } from '../pricing';\n"],
    ['caller.ts', `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) {\n  return calculateTotal(x);\n}\n`],
    [exclPath, `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => {\n  return calculateTotal(10);\n};\n`],
  ]);
  const head = new Map([
    ['pricing.ts', 'export function calculateTotal(x: number) {\n  return x * 1.08;\n}\n'],
    ['billing.ts', "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) {\n  return calculateTotal(x);\n}\n"],
    [`${exclDir}/${exclBarrel}`, "export { calculateTotal } from '../pricing';\n"],
    ['caller.ts', `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) {\n  return calculateTotal(x);\n}\n`],
    [exclPath, `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => {\n  return calculateTotal(20);\n};\n`],
  ]);

  const report = analyze(base, head, {
    ...meta,
    task,
    skipped: [`${exclDir}/${exclSkipped}`, 'docs/allowed.md'],
    checks: [
      { name: `test:${exclSymbol}`, status: 'failed', path: exclPath, line: 2, symbol: `${exclPath}::${exclSymbol}`, detail: `fail ${exclSymbol}`, suggestion: `fix ${exclFile}` },
      { name: 'test:pricing', status: 'passed', path: 'pricing.ts', line: 1, symbol: 'pricing.ts::calculateTotal', detail: 'ok' },
    ],
    examples: {
      [exclPath]: { path: exclPath, line: 2, value: exclSymbol },
      'pricing.ts': { path: 'pricing.ts', line: 1, value: 'ok' },
    },
  });
  report.stats.diagnostics.push({ path: exclPath, line: 1, side: 'current', text: `syntax ${exclSymbol}` });
  report.stats.contracts.push({ path: exclPath, line: 1, owner: `${exclPath}::${exclSymbol}`, code: 2305, text: `contract ${exclSymbol}` });
  report.contextMeta.omittedRefs.current.push({
    from: 'pricing.ts::calculateTotal',
    to: `${exclPath}::${exclSymbol}`,
    kind: 'call',
    targetPath: exclPath,
    targetKind: 'function',
    line: 1,
  });

  // 1. Manual prompt (formatPromptForPacket) with --exclude contains zero excluded tokens
  const plan = planReview(report, task, {
    changedPaths: ['pricing.ts', exclPath],
    excludedPaths: [`${exclDir}/`],
  });
  for (const pkt of plan.packets) {
    assertNoExcluded(formatPromptForPacket(pkt, plan.limits, { planId: plan.planId }), 'manualPrompt');
  }

  // 2. Partial AI run with excluded file preserves partial state & manifest.files count across sanitize + importSession
  const sPartial = createAiSessionState({
    report,
    task,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 900, maxPayloadBytes: 2000, maxRequests: 5 },
  });
  sPartial.toggleExcludedPath(`${exclDir}/`, true);
  // Add a second changed file via custom two-file report with partial run
  const twoBase = new Map([
    ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`],
    [exclPath, `export function ${exclSymbol}() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`],
  ]);
  const twoHead = new Map([
    ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`],
    [exclPath, `export function ${exclSymbol}() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`],
  ]);
  const twoReport = analyze(twoBase, twoHead, { ...meta, task: 'Check fnA.' });
  const twoLimits = { maxPacketChars: 440, maxPayloadBytes: 1500, maxRequests: 5 };
  const sTwoPartial = createAiSessionState({
    report: twoReport,
    task: 'Check fnA.',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: twoLimits,
  });
  sTwoPartial.confirmCurrentPlan();
  const partialRes = await sTwoPartial.runApiReview({
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 2) throw new Error(`provider failed on ${exclPath}`);
      return makeReplyForPkt(pkt, { planId: sTwoPartial.getState().plan.planId, part: pkt.part });
    },
  });
  assert.equal(partialRes.runStatus, 'partial');
  const partialWithExcluded = structuredClone(twoReport);
  partialWithExcluded.ai = partialRes;
  const origManifestFileCount = partialRes.manifest.files.length;
  partialWithExcluded.ai.rejectedDetails.push({ path: exclPath, reason: 'invalid_field', line: 1 });
  partialWithExcluded.ai.partOutcomes[1].rejectedDetails.push({ path: exclPath, reason: 'invalid_field', line: 1 });
  const sanitizedPartial = sanitizeReportForOutput(partialWithExcluded, {
    revokedScope: { excludedPaths: [`${exclDir}/`] },
  });
  assertNoExcluded(sanitizedPartial, 'sanitizedPartial');
  assert.equal(sanitizedPartial.ai.manifest.files.length, origManifestFileCount);
  assert.equal(sanitizedPartial.ai.runStatus, 'partial');
  assert.deepEqual(sanitizedPartial.ai.completedParts, [1]);
  assert.deepEqual(sanitizedPartial.ai.failedParts, [2]);
  assert.equal(sanitizedPartial.ai.incompleteReasons.length > 0, true);
  assert.equal(sanitizedPartial.ai.hasPartialScope, false);
  const impPartial = importSession(sanitizedPartial);
  assert.equal(impPartial.mode, 'readOnlyHistory');
  assert.equal(impPartial.retryReusable, false);
  assert.equal(impPartial.review.ai.runStatus, 'partial');

  // 3. Full sanitizeReportForOutput on rich BB-4 report + round-trip import -> portable -> import (withNotes false & true)
  const sanitized = sanitizeReportForOutput(report, {
    revokedScope: { excludedPaths: [`${exclDir}/`] },
  });
  assertNoExcluded(sanitized, 'sanitizeReportForOutput');
  assert.deepEqual(sanitized.metadata.skipped, ['docs/allowed.md']);
  const barrelEntry = sanitized.contextMeta.edgeSiteViaPaths.current.find(
    (e) => e.from === 'caller.ts::callViaBarrel' && e.to === 'pricing.ts::calculateTotal',
  );
  assert.ok(barrelEntry);
  assert.equal(barrelEntry.sites[0].resolved, false);
  assert.deepEqual(barrelEntry.sites[0].viaPaths, []);
  assert.equal(sanitized.contextMeta.omittedRefs.current.length, 0);
  assert.ok(sanitized.session.redactions.some((r) => r.kind === 'scope' && r.reason === 'revoked_scope'));

  // Pre-export revocation with plaintext excludedPaths also strips private notes on excluded paths
  const preRevReview = reviewed(report).review;
  preRevReview.revokedScope = { excludedPaths: [`${exclDir}/`] };
  preRevReview.notes.push({ location: `${exclPath}:2`, text: `private ${exclSymbol}` });
  for (const withNotes of [false, true]) {
    const expPre = JSON.parse(
      JSON.stringify(
        portable(report, preRevReview, assess(report, checklist(report, task), preRevReview), withNotes),
      ),
    );
    assert.equal('contextMeta' in expPre, false);
    assertNoExcluded(expPre, `portablePre(withNotes=${withNotes})`);
  }

  const imp1 = importSession(sanitized);
  assert.equal(imp1.mode, 'readOnlyHistory');
  assert.equal(imp1.retryReusable, false);
  for (const withNotes of [false, true]) {
    const exp1 = JSON.parse(
      JSON.stringify(
        portable(imp1.model, imp1.review, assess(imp1.model, checklist(imp1.model, imp1.review.task), imp1.review), withNotes),
      ),
    );
    assert.equal('contextMeta' in exp1, false);
    assertNoExcluded(exp1, `portable(withNotes=${withNotes})`);
    const imp2 = importSession(exp1);
    assert.equal(imp2.mode, 'readOnlyHistory');
    assert.equal(imp2.retryReusable, false);
    const exp2 = JSON.parse(
      JSON.stringify(
        portable(imp2.model, imp2.review, assess(imp2.model, checklist(imp2.model, imp2.review.task), imp2.review), withNotes),
      ),
    );
    // Idempotency: scope/path/node tokens must NOT be double-hashed on re-export
    assert.deepEqual(exp2.session.scope.excludedPaths, exp1.session.scope.excludedPaths);
    assert.deepEqual(
      exp2.files.map((f) => f.path),
      exp1.files.map((f) => f.path),
    );
    assert.deepEqual(
      exp2.nodes.map((n) => n.id),
      exp1.nodes.map((n) => n.id),
    );
    assertNoExcluded(exp2, `reExport(withNotes=${withNotes})`);
  }

  // 4. Control without --exclude: contextMeta untouched, importSession returns verified & retryReusable: true
  const controlReport = makeTwoFileReport('Kiểm tra hàm A và hàm B.');
  const controlOrigMeta = structuredClone(controlReport.contextMeta);
  const controlSanitized = sanitizeReportForOutput(controlReport);
  assert.deepEqual(controlSanitized.contextMeta, controlOrigMeta);
  const sControl = createAiSessionState({
    report: controlReport,
    task: 'Kiểm tra hàm A và hàm B.',
    provider: 'openai',
    model: 'gpt-5.4-mini',
  });
  sControl.confirmCurrentPlan();
  const controlAi = await sControl.runApiReview({
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: sControl.getState().plan.planId, part: pkt.part }),
  });
  const revCtrl = reviewed(controlReport);
  replaceAI(revCtrl.review, controlAi, controlReport);
  const expCtrl = JSON.parse(
    JSON.stringify(portable(controlReport, revCtrl.review, assess(controlReport, revCtrl.rows, revCtrl.review))),
  );
  const impCtrl = importSession(expCtrl);
  assert.equal(impCtrl.mode, 'verified');
  assert.equal(impCtrl.retryReusable, true);
});

test('DF-509 review 1 & 3 · safe error policy on bare filename/symbol/nodeId and strict prefix-colliding filenames', async () => {
  // --- Review 1: bare filename, bare symbol, and full nodeId in partOutcomes[].error & liveStateError ---
  const exclDir = 'vaultdir_err_509';
  const exclFile = 'hiddenfile_err_509.ts';
  const exclSym = 'hiddenSymbolErr509';
  const exclPath = `${exclDir}/${exclFile}`;
  const exclNodeId = `${exclPath}::${exclSym}`;
  const errTokens = [exclDir, exclFile, exclSym, exclNodeId];
  const assertNoErrTokens = (text, label) => {
    const s = typeof text === 'string' ? text : JSON.stringify(text);
    for (const tok of errTokens) {
      assert.equal(s.includes(tok), false, `${label} leaked ${tok}`);
    }
  };

  const errReport = analyze(
    new Map([
      ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`],
      ['b.ts', `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`],
      [exclPath, `export function ${exclSym}() { return 1; }\n`],
    ]),
    new Map([
      ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`],
      ['b.ts', `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`],
      [exclPath, `export function ${exclSym}() { return 2; }\n`],
    ]),
    { ...meta, task: 'Check fnA and fnB.' },
  );
  const sErr = createAiSessionState({
    report: errReport,
    task: 'Check fnA and fnB.',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 440, maxPayloadBytes: 1500, maxRequests: 5 },
  });
  sErr.toggleExcludedPath(`${exclDir}/`, true);
  sErr.confirmCurrentPlan();
  const errAi = await sErr.runApiReview({
    transport: async (_p, _m, pkt) => {
      if (pkt.part === 2) {
        const e = new Error(`Failed reading ${exclFile} symbol ${exclSym} node ${exclNodeId}`);
        e.code = 'provider_500';
        throw e;
      }
      return makeReplyForPkt(pkt, { planId: sErr.getState().plan.planId, part: pkt.part });
    },
  });
  errAi.liveStateError = `Live error on ${exclFile} ${exclSym} ${exclNodeId}`;
  const fullErrReport = structuredClone(errReport);
  fullErrReport.ai = errAi;

  const sanitizedErr = sanitizeReportForOutput(fullErrReport, {
    revokedScope: { excludedPaths: [`${exclDir}/`] },
  });
  assertNoErrTokens(sanitizedErr, 'sanitizedErr.json');
  assert.equal(sanitizedErr.ai.runStatus, 'partial');
  assert.deepEqual(sanitizedErr.ai.completedParts, [1]);
  assert.deepEqual(sanitizedErr.ai.failedParts, [2]);
  assert.equal(sanitizedErr.ai.partOutcomes.length, 2);
  assert.equal(sanitizedErr.ai.partOutcomes[1].errorCode, 'provider_500');
  assert.match(sanitizedErr.ai.partOutcomes[1].error, /provider_500/);
  assert.match(sanitizedErr.ai.liveStateError, /live_state_unavailable/);

  // Simulated HTML <script id="model"> embed & decode
  const htmlTemplate = readFileSync(resolve('dist/index.html'), 'utf8');
  const htmlOut = htmlTemplate.replace(
    /<script id="model" type="application\/json">[\s\S]*?<\/script>/,
    () =>
      '<script id="model" type="application/json">' +
      JSON.stringify(sanitizedErr).replace(/</g, '\\u003c') +
      '</script>',
  );
  const m = htmlOut.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(m);
  const decoded = m[1].replace(/\\u003c/g, '<');
  assertNoErrTokens(htmlOut, 'sanitizedErr.htmlRaw');
  assertNoErrTokens(decoded, 'sanitizedErr.htmlDecoded');

  // Round-trip portable -> importSession -> portable
  const revErr = reviewed(errReport).review;
  revErr.revokedScope = { excludedPaths: [`${exclDir}/`] };
  replaceAI(revErr, errAi, errReport);
  const expErr = JSON.parse(
    JSON.stringify(portable(errReport, revErr, assess(errReport, checklist(errReport, 'Check fnA and fnB.'), revErr))),
  );
  assertNoErrTokens(expErr, 'portableErr');
  const impErr = importSession(expErr);
  assert.equal(impErr.mode, 'readOnlyHistory');
  assert.equal(impErr.retryReusable, false);
  const reExpErr = JSON.parse(
    JSON.stringify(
      portable(impErr.model, impErr.review, assess(impErr.model, checklist(impErr.model, impErr.review.task), impErr.review)),
    ),
  );
  assertNoErrTokens(reExpErr, 'reExportErr');
  assert.equal(reExpErr.ai.runStatus, 'partial');
  assert.equal(reExpErr.ai.partOutcomes.length, 2);

  // --- Review 3: real files starting with "redacted:path:" (including exact 16-hex shape) ---
  const pfxFile1 = 'redacted:path:secret_prefix_509.ts';
  const pfxDir = 'redacted:path:vault_509';
  const pfxFile2 = `${pfxDir}/nested_prefix_509.ts`;
  const pfxExactHex = 'redacted:path:0123456789abcdef';
  const pfxAllowed = 'redacted:path:allowed_509.ts';
  const pfxTokens = [
    pfxFile1,
    'prefixLeakSym509',
    'prefixSecretBody509',
    pfxFile2,
    'nestedPrefixSym509',
    'hexExactSym509',
  ];
  const assertNoPfxTokens = (text, label) => {
    const s = typeof text === 'string' ? text : JSON.stringify(text);
    for (const tok of pfxTokens) {
      assert.equal(s.includes(tok), false, `${label} leaked ${tok}`);
    }
  };

  const pfxReport = analyze(
    new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return x; }\n'],
      [pfxFile1, "export function prefixLeakSym509() { return 'prefixSecretBody509_old'; }\n"],
      [pfxFile2, 'export function nestedPrefixSym509() { return 1; }\n'],
      [pfxExactHex, 'export function hexExactSym509() { return 1; }\n'],
      [pfxAllowed, 'export function allowedPrefixSym509() { return 1; }\n'],
    ]),
    new Map([
      ['pricing.ts', 'export function calculateTotal(x: number) { return x * 2; }\n'],
      [pfxFile1, "export function prefixLeakSym509() { return 'prefixSecretBody509_new'; }\n"],
      [pfxFile2, 'export function nestedPrefixSym509() { return 2; }\n'],
      [pfxExactHex, 'export function hexExactSym509() { return 2; }\n'],
      [pfxAllowed, 'export function allowedPrefixSym509() { return 2; }\n'],
    ]),
    { ...meta, task: 'Check calculateTotal.' },
  );
  const pfxScope = { excludedPaths: [pfxFile1, `${pfxDir}/`, pfxExactHex] };
  const pfxSanitized = sanitizeReportForOutput(pfxReport, { revokedScope: pfxScope });
  assertNoPfxTokens(pfxSanitized.files, 'pfxSanitized.files');
  assertNoPfxTokens(pfxSanitized.nodes, 'pfxSanitized.nodes');
  assertNoPfxTokens(pfxSanitized, 'pfxSanitized.full');
  assert.ok(pfxSanitized.files.some((f) => f.path === pfxAllowed));
  assert.ok(pfxSanitized.nodes.some((n) => n.name === 'allowedPrefixSym509'));
  assert.ok(pfxSanitized.files.some((f) => f.path === 'pricing.ts'));

  // Round-trip stability: redacted tokens must NOT be double-hashed on re-export
  const impPfx1 = importSession(pfxSanitized);
  assert.equal(impPfx1.mode, 'readOnlyHistory');
  assert.equal(impPfx1.retryReusable, false);
  const expPfx1 = JSON.parse(
    JSON.stringify(portable(impPfx1.model, impPfx1.review, assess(impPfx1.model, checklist(impPfx1.model, impPfx1.review.task), impPfx1.review))),
  );
  assertNoPfxTokens(expPfx1, 'expPfx1');
  const impPfx2 = importSession(expPfx1);
  const expPfx2 = JSON.parse(
    JSON.stringify(portable(impPfx2.model, impPfx2.review, assess(impPfx2.model, checklist(impPfx2.model, impPfx2.review.task), impPfx2.review))),
  );
  assertNoPfxTokens(expPfx2, 'expPfx2');
  assert.deepEqual(expPfx2.session.scope.excludedPaths, expPfx1.session.scope.excludedPaths);
  assert.deepEqual(
    expPfx2.files.map((f) => f.path),
    expPfx1.files.map((f) => f.path),
  );
  assert.deepEqual(
    expPfx2.nodes.map((n) => n.id),
    expPfx1.nodes.map((n) => n.id),
  );
  assert.ok(expPfx2.files.some((f) => f.path === pfxAllowed));
  assert.ok(expPfx2.nodes.some((n) => n.name === 'allowedPrefixSym509'));
});

test('DF-509 allowlist · custom err.code holding excluded filename or symbol with benign message is replaced by provider_error', async () => {
  const exclDir = 'vaultdir_code_509';
  const exclFile = 'hiddenfile_code_509.ts';
  const exclSym = 'hiddenSymbolCode509';
  const exclPath = `${exclDir}/${exclFile}`;
  const assertNoCodeLeak = (value, label) => {
    const s = typeof value === 'string' ? value : JSON.stringify(value);
    for (const tok of [exclDir, exclFile, exclSym]) {
      assert.equal(s.includes(tok), false, `${label} leaked ${tok}`);
    }
  };
  const report = analyze(
    new Map([
      ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`],
      ['b.ts', `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`],
      [exclPath, `export function ${exclSym}() { return 1; }\n`],
    ]),
    new Map([
      ['a.ts', `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`],
      ['b.ts', `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`],
      [exclPath, `export function ${exclSym}() { return 2; }\n`],
    ]),
    { ...meta, task: 'Check fnA and fnB.' },
  );
  const htmlTemplate = readFileSync(resolve('dist/index.html'), 'utf8');

  for (const [label, badCode] of [
    ['filename', exclFile],
    ['symbol', exclSym],
  ]) {
    const s = createAiSessionState({
      report,
      task: 'Check fnA and fnB.',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      limits: { maxPacketChars: 440, maxPayloadBytes: 1500, maxRequests: 5 },
    });
    s.toggleExcludedPath(`${exclDir}/`, true);
    s.confirmCurrentPlan();
    const ai = await s.runApiReview({
      transport: async (_p, _m, pkt) => {
        if (pkt.part === 2) {
          const e = new Error('Request failed');
          e.code = badCode;
          e.deliveryStatus = 'sent_no_valid_result';
          throw e;
        }
        return makeReplyForPkt(pkt, { planId: s.getState().plan.planId, part: pkt.part });
      },
    });
    const full = structuredClone(report);
    full.ai = ai;
    const sanitized = sanitizeReportForOutput(full, { revokedScope: { excludedPaths: [`${exclDir}/`] } });
    assertNoCodeLeak(sanitized, `sanitized(${label})`);
    assert.equal(sanitized.ai.runStatus, 'partial');
    assert.equal(sanitized.ai.partOutcomes.length, 2);
    assert.equal(sanitized.ai.partOutcomes[1].errorCode, 'provider_error');
    assert.equal(sanitized.ai.sentDisclosure[1].errorCode, 'provider_error');
    assert.match(sanitized.ai.partOutcomes[1].error, /provider_error/);

    const html = htmlTemplate.replace(
      /<script id="model" type="application\/json">[\s\S]*?<\/script>/,
      () => '<script id="model" type="application/json">' + JSON.stringify(sanitized).replace(/</g, '\\u003c') + '</script>',
    );
    const m = html.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(m);
    assertNoCodeLeak(m[1].replace(/\\u003c/g, '<'), `htmlDecoded(${label})`);

    const rev = reviewed(report).review;
    rev.revokedScope = { excludedPaths: [`${exclDir}/`] };
    replaceAI(rev, ai, report);
    const exp = JSON.parse(JSON.stringify(portable(report, rev, assess(report, checklist(report, 'Check fnA and fnB.'), rev))));
    assertNoCodeLeak(exp, `portable(${label})`);
    const imp = importSession(exp);
    assert.equal(imp.mode, 'readOnlyHistory');
    assert.equal(imp.retryReusable, false);
    const reExp = JSON.parse(JSON.stringify(portable(imp.model, imp.review, assess(imp.model, checklist(imp.model, imp.review.task), imp.review))));
    assertNoCodeLeak(reExp, `reExport(${label})`);
    assert.equal(reExp.ai.partOutcomes[1].errorCode, 'provider_error');
    assert.equal(reExp.ai.sentDisclosure[1].errorCode, 'provider_error');
  }

  // Verify legitimate codes remain preserved
  const sValid = createAiSessionState({
    report,
    task: 'Check fnA and fnB.',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    limits: { maxPacketChars: 440, maxPayloadBytes: 1500, maxRequests: 5 },
  });
  sValid.toggleExcludedPath(`${exclDir}/`, true);
  sValid.confirmCurrentPlan();
  const validCodes = ['http_500', 'provider_502', 'timeout'];
  for (const vc of validCodes) {
    const aiValid = await sValid.runApiReview({
      transport: async (_p, _m, pkt) => {
        if (pkt.part === 2) {
          const e = new Error('Request failed');
          e.code = vc;
          e.deliveryStatus = vc === 'timeout' ? 'transport_unknown' : 'sent_no_valid_result';
          throw e;
        }
        return makeReplyForPkt(pkt, { planId: sValid.getState().plan.planId, part: pkt.part });
      },
    });
    const fullV = structuredClone(report);
    fullV.ai = aiValid;
    const sanitizedV = sanitizeReportForOutput(fullV, { revokedScope: { excludedPaths: [`${exclDir}/`] } });
    assert.equal(sanitizedV.ai.partOutcomes[1].errorCode, vc);
    assert.equal(sanitizedV.ai.sentDisclosure[1].errorCode, vc);
  }
});

test('DF-513 B08.b · portable/importSession round-trip preserves partial-scope planId, manifest, and mixed entry', async () => {
  const baseFiles = new Map([
    ['pricing.ts', 'export function calc(x: number) { return x * 1.08; }\n'],
    [
      'caller.ts',
      [
        "import { calc } from './pricing';",
        'export function run(x: number) {',
        '  const a = calc(x);',
        '  const b = a + 1;',
        '  const c = b + 2;',
        `  const pad = "${'p'.repeat(240)}";`,
        '  return pad ? c : 0;',
        '}',
      ].join('\n'),
    ],
  ]);
  const headFiles = new Map(baseFiles);
  headFiles.set('pricing.ts', 'export function calc(x: number) { return x * 1.10; }\n');
  const task = 'Kiểm tra round-trip B08.b.';
  const report = analyze(baseFiles, headFiles, { ...meta, task });
  const node = report.nodes.find((n) => n.id === 'caller.ts::run');
  const tv = computeTaskVersion(task);
  const { extractSpanSource } = await import('../src/context.mjs');
  const span1 = { startLine: 2, endLine: 4, startCol: null, endCol: null, excerptMode: 'span_lines' };
  const span2 = { startLine: 5, endLine: 8, startCol: null, endCol: null, excerptMode: 'span_lines' };
  const ext1 = extractSpanSource(node, 'current', span1);
  const ext2 = extractSpanSource(node, 'current', span2);
  const selection = {
    changedPaths: ['pricing.ts'],
    requestedSpans: [
      { nodeId: node.id, side: 'current', span: span1 },
      { nodeId: node.id, side: 'current', span: span2 },
    ],
    approvedContexts: [
      {
        id: `${node.id}#current:L2-L4`,
        nodeId: node.id,
        path: node.path,
        side: 'current',
        span: ext1.span,
        sourceVersion: meta.headSha,
        contentHash: ext1.contentHash,
        taskVersion: tv,
      },
      {
        id: `${node.id}#current:L5-L8`,
        nodeId: node.id,
        path: node.path,
        side: 'current',
        span: ext2.span,
        sourceVersion: meta.headSha,
        contentHash: ext2.contentHash,
        taskVersion: tv,
      },
    ],
  };
  const limits = { maxPacketChars: 900, maxPayloadBytes: 900, maxRequests: 1 };
  const plan = planReview(report, task, selection, limits);
  assert.equal(plan.planStatus, 'ready');
  assert.equal(plan.limits.plannedRequests, 1);
  assert.equal(plan.limits.requiredRequests, 2);
  assert.equal(plan.summary.snippets.planned, 1);
  assert.equal(plan.summary.snippets.blocked, 1);

  const { runPlannedReview } = await import('../src/run-core.mjs');
  const ai = await runPlannedReview({
    report,
    task,
    selection,
    limits,
    expectedPlanId: plan.planId,
    expectedExecutionKey: makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
    provider: 'openai',
    model: 'gpt-5.4-mini',
    transport: async (_p, _m, pkt) => makeReplyForPkt(pkt, { planId: plan.planId, part: pkt.part }),
  });
  assert.equal(ai.runStatus, 'completed');
  assert.equal(ai.hasPartialScope, true);
  assert.equal(ai.complete, false);

  const { review, rows } = reviewed(report);
  replaceAI(review, ai, report);
  const exported = JSON.parse(JSON.stringify(portable(report, review, assess(report, rows, review), false)));
  const imported = importSession(exported);
  assert.equal(imported.mode, 'verified');
  assert.equal(imported.review.confirm, false);
  assert.equal(imported.review.ai.planId, plan.planId);
  assert.equal(imported.review.ai.hasPartialScope, true);
  assert.equal(imported.review.ai.complete, false);
  assert.deepEqual(
    imported.review.ai.manifest.items.map((i) => [i.id, i.planStatus, i.reason ?? null]),
    plan.manifest.items.map((i) => [i.id, i.planStatus, i.reason ?? null]),
  );
});
