// Reproducible offline DF-508 (v0.5) CLI & workflow demo. Uses synthetic data, 7 CANARIES, and a local mock HTTP server.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assess } from '../src/advice.mjs';
import { checklist, markdown } from '../src/review.mjs';
import { describeExportPayload, importSession, portable } from '../src/session.mjs';
import { CANARIES, roundingPair } from '../fixtures/context.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = resolve(ROOT, 'bin/difffox.mjs');

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function setupMainDemoRepo(rootDir) {
  // Single repo and HEAD used throughout B09.a/b/f so revocation and retry share identical commit history.
  const repoDir = join(rootDir, 'demo-repo');
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Demo Reviewer']);
  runGit(repoDir, ['config', 'user.email', 'demo@example.invalid']);

  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  // Base price calculation before rounding step for invoice totals.\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'billing.ts'),
    [
      "import { calculateTotal } from './pricing';",
      'export function renewPlan(x: number): number {',
      '  const raw = calculateTotal(x);',
      '  return raw;',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'unapproved.ts'),
    [
      "import { calculateTotal } from './pricing';",
      `export function ${CANARIES.unapprovedCallerName}(x: number): number {`,
      `  const secret = '${CANARIES.unapprovedCallerBody}';`,
      '  return secret ? calculateTotal(x) : 0;',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  // Format currency amount consistently to two decimal digits.',
      '  const value = Math.round(n * 100) / 100;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  // Standard flat rate plus weight surcharge in kilograms.',
      '  const base = 5;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base commit']);

  runGit(repoDir, ['checkout', '-b', 'feat/demo-v05']);
  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  // Base price calculation before rounding step for invoice totals.\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  // Format currency amount consistently to two decimal digits.',
      '  const value = n;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  // Standard flat rate plus weight surcharge in kilograms.',
      '  const base = 6;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, '.difffox-rules.json'),
    JSON.stringify({ allowContext: [CANARIES.headRule], include: ['unapproved.ts'] }, null, 2) + '\n',
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'head commit']);

  const taskPath = join(rootDir, 'task.md');
  writeFileSync(taskPath, 'Giữ làm tròn hai chữ số thập phân khi gia hạn [calculateTotal].\n');
  return { repoDir, taskPath };
}

function setupExcludedRepo(rootDir) {
  // Separate repo containing a modified excluded file to verify --exclude secrets/ isolation and BB-4.
  const repoDir = join(rootDir, 'excluded-repo');
  mkdirSync(join(repoDir, 'secrets'), { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Demo Reviewer']);
  runGit(repoDir, ['config', 'user.email', 'demo@example.invalid']);

  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  // Base price calculation before rounding step for invoice totals.\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'secrets/internal.ts'),
    `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(10);\n`,
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base commit']);

  runGit(repoDir, ['checkout', '-b', 'feat/excluded']);
  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'secrets/internal.ts'),
    `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(20);\n`,
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'head commit']);
  return repoDir;
}

function runCliSubprocess(args, { cwd, env = {}, preloadCode = null } = {}) {
  return new Promise((resolveDone) => {
    const nodeArgs = [];
    if (preloadCode) {
      nodeArgs.push('--import', 'data:text/javascript,' + encodeURIComponent(preloadCode));
    }
    nodeArgs.push(BIN, ...args);
    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolveDone({ status: code, stdout, stderr }));
  });
}

function assertNoCanaries(text, label) {
  for (const [k, v] of Object.entries(CANARIES)) {
    assert.equal(text.includes(v), false, `${label} leaked canary ${k}`);
  }
}

async function findSharedMultiPartBudget(repoDir, taskPath, workDir, netSpyPreload) {
  const chars = 1000;
  const bytes = 1300;
  const baseArgs = [
    '--repo',
    repoDir,
    '--base',
    'main',
    '--head',
    'HEAD',
    '--task',
    taskPath,
    '--file',
    'pricing.ts',
    '--file',
    'tax.ts',
    '--file',
    'shipping.ts',
    '--max-packet-chars',
    String(chars),
    '--max-payload-bytes',
    String(bytes),
    '--max-requests',
    '5',
    '--ai',
    'openai',
    '--model',
    'gpt-5.4-mini',
    '--preview-ai',
    '--format',
    'json',
  ];
  const withCtx = await runCliSubprocess(
    [...baseArgs, '--approve-context', 'billing.ts::renewPlan#current:L2-L5'],
    { cwd: workDir, preloadCode: netSpyPreload },
  );
  assert.equal(withCtx.status, 0, withCtx.stderr);
  const planBefore = JSON.parse(withCtx.stdout);
  assert.equal(planBefore.planStatus, 'ready');
  assert.equal(planBefore.packets.length, 4);

  const withoutCtx = await runCliSubprocess(baseArgs, { cwd: workDir, preloadCode: netSpyPreload });
  assert.equal(withoutCtx.status, 0, withoutCtx.stderr);
  const planAfter = JSON.parse(withoutCtx.stdout);
  assert.equal(planAfter.planStatus, 'ready');
  assert.equal(planAfter.packets.length, 3);
  return { chars, bytes, planBefore, planAfter };
}

function verifyRequestsMatchPreview(requests, previewPlan, label) {
  for (const req of requests) {
    assertNoCanaries(req.body, `${label}.wire`);
    const pkt = JSON.parse(JSON.parse(req.body).input);
    const expected = previewPlan.packets[pkt.part - 1];
    assert.ok(expected, `${label}: unexpected part ${pkt.part}`);
    assert.deepEqual(pkt, expected, `${label}: wire packet ${pkt.part} differs from preview`);
  }
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'difffox-demo-v05-'));
  const recordedRequests = [];
  let serverMode = 'success';
  let currentExpectedPlanId = null;
  let injectBadCitation = false;

  const mockServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      recordedRequests.push({ url: req.url, body: raw });
      const parsed = JSON.parse(raw);
      const pkt = JSON.parse(parsed.input);
      const part = pkt.part;

      if (serverMode === 'fail-part-2' && part === 2) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Simulated part 2 failure' } }));
        return;
      }

      const findings = [];
      const firstCtx = pkt.context?.[0];
      const firstFile = pkt.files?.[0];
      if (firstCtx?.lines?.length) {
        const lineRow = firstCtx.lines.find(([, txt]) => txt.includes('calculateTotal(x)')) || firstCtx.lines[0];
        findings.push({
          severity: 'medium',
          requirement: 1,
          path: firstCtx.path,
          side: firstCtx.side === 'both' ? 'current' : firstCtx.side,
          line: lineRow[0],
          quote: lineRow[1].trim(),
          nodeId: firstCtx.nodeId,
          snippetId: firstCtx.sourceRefs?.[0]?.snippetId || firstCtx.id,
          title: `Kiểm tra ngữ cảnh ${firstCtx.symbol}`,
          why: 'Đối chiếu hàm gọi chưa sửa.',
          fix: 'Giữ bước làm tròn ở hàm gọi.',
          test: 'Chạy test gia hạn.',
        });
      } else if (firstFile?.current?.length) {
        const row = firstFile.current[0];
        findings.push({
          severity: 'medium',
          requirement: 1,
          path: firstFile.path,
          side: 'current',
          line: row[0],
          quote: row[1].trim(),
          title: `Kiểm tra ${firstFile.path} phần ${part}`,
          why: 'Mô phỏng kiểm tra dòng mã.',
          fix: 'Giữ kiểm tra biên.',
          test: 'Thêm test đơn vị.',
        });
      }

      if (injectBadCitation && firstCtx) {
        findings.push({
          severity: 'high',
          requirement: 1,
          path: firstCtx.path,
          side: 'current',
          line: 999,
          quote: 'nonexistentLine();',
          title: 'Trích dẫn sai dòng (phải bị loại)',
          why: 'Kiểm chứng bộ lọc trích dẫn.',
          fix: 'Không áp dụng.',
          test: 'Không áp dụng.',
        });
      }

      const reply = JSON.stringify({
        planId: currentExpectedPlanId,
        part,
        summary: `Tóm tắt phần ${part}/${pkt.total}`,
        impact: `Ảnh hưởng phần ${part}/${pkt.total}`,
        findings,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ output: [{ content: [{ type: 'output_text', text: reply }] }] }));
    });
  });

  try {
    await new Promise((res) => mockServer.listen(0, '127.0.0.1', res));
    const { port } = mockServer.address();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const { repoDir, taskPath } = setupMainDemoRepo(workDir);

    const netSpyPreload = `
      import http from 'node:http';
      import https from 'node:https';
      globalThis.fetch = async () => { throw new Error('FORBIDDEN_FETCH_IN_PREVIEW'); };
      http.request = () => { throw new Error('FORBIDDEN_HTTP_IN_PREVIEW'); };
      https.request = () => { throw new Error('FORBIDDEN_HTTPS_IN_PREVIEW'); };
    `;
    const wirePreload = `
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.startsWith('https://api.openai.com/v1')) {
          return origFetch('${baseUrl}' + s.slice('https://api.openai.com/v1'.length), init);
        }
        throw new Error('Blocked external host: ' + s);
      };
    `;

    console.log('=== DiffFox v0.5 · Demo ngoại tuyến CLI & Quyền riêng tư (dữ liệu giả) ===');

    // Step 1: Shared repo & HEAD offline preview before/after revocation (0 network calls, 4 -> 3 packets)
    const { chars, bytes, planBefore, planAfter } = await findSharedMultiPartBudget(
      repoDir,
      taskPath,
      workDir,
      netSpyPreload,
    );
    assert.equal(recordedRequests.length, 0);
    assert.equal(JSON.stringify(planBefore.packets).includes('const raw = calculateTotal(x);'), true);
    assert.equal(JSON.stringify(planAfter.packets).includes('const raw = calculateTotal(x);'), false);
    assert.notEqual(planAfter.planId, planBefore.planId);
    assertNoCanaries(JSON.stringify(planBefore.packets), 'planBefore.packets');
    assertNoCanaries(JSON.stringify(planAfter.packets), 'planAfter.packets');
    assert.equal(JSON.stringify(planBefore.manifest).includes(CANARIES.unapprovedCallerBody), false);
    assert.equal(JSON.stringify(planAfter.manifest).includes(CANARIES.unapprovedCallerBody), false);
    console.log(
      `\n1. Preview ngoại tuyến cùng repo/HEAD (0 gọi mạng): trước=${planBefore.planId} (4 gói, có renewPlan), sau=${planAfter.planId} (3 gói, mất renewPlan), 0/7 canary.`,
    );

    const commonArgs = [
      '--repo',
      repoDir,
      '--base',
      'main',
      '--head',
      'HEAD',
      '--task',
      taskPath,
      '--file',
      'pricing.ts',
      '--file',
      'tax.ts',
      '--file',
      'shipping.ts',
      '--max-packet-chars',
      String(chars),
      '--max-payload-bytes',
      String(bytes),
      '--max-requests',
      '5',
    ];

    // Step 1b (DF-510 / BB-1 regression): a confirmation made for gpt-5.4-mini must not send to gpt-5.4.
    const reqCountBeforeBb1 = recordedRequests.length;
    const bb1OutPath = join(workDir, 'bb1-model-switch.json');
    const bb1Blocked = await runCliSubprocess(
      [
        ...commonArgs,
        '--approve-context',
        'billing.ts::renewPlan#current:L2-L5',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4',
        '--confirm-plan',
        planBefore.planId,
        '--confirm-execution',
        planBefore.executionKey,
        '--out',
        bb1OutPath,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    assert.equal(bb1Blocked.status, 3, bb1Blocked.stderr);
    assert.equal(recordedRequests.length, reqCountBeforeBb1, 'BB-1: 0 requests after model switch');
    assert.equal(existsSync(bb1OutPath), false);
    assert.match(bb1Blocked.stderr, /provider_or_model_changed/);
    assert.match(bb1Blocked.stderr, /--preview-ai --ai openai --model gpt-5\.4/);
    assertNoCanaries(bb1Blocked.stderr, 'bb1BlockedStderr');
    console.log(
      '1b. BB-1 (DF-510): xác nhận cho openai/gpt-5.4-mini dùng lại với gpt-5.4 → exit 3, 0 gọi mạng, không ghi báo cáo, hướng dẫn preview và xác nhận lại.',
    );

    // Step 2: Run BEFORE revocation with HTTP 500 on part 2/3 -> snippet present, citation check, partial exit 5
    const partialBeforeOut = join(workDir, 'partial-before.json');
    currentExpectedPlanId = planBefore.planId;
    serverMode = 'fail-part-2';
    injectBadCitation = true;
    const reqStartBefore = recordedRequests.length;
    const runBefore = await runCliSubprocess(
      [
        ...commonArgs,
        '--approve-context',
        'billing.ts::renewPlan#current:L2-L5',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planBefore.planId,
        '--confirm-execution',
        planBefore.executionKey,
        '--out',
        partialBeforeOut,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    injectBadCitation = false;
    assert.equal(runBefore.status, 5, runBefore.stderr);
    const reqsBefore = recordedRequests.slice(reqStartBefore);
    assert.equal(reqsBefore.length, 4);
    verifyRequestsMatchPreview(reqsBefore, planBefore, 'beforeRevoke');
    assert.equal(
      reqsBefore.some((r) => r.body.includes('const raw = calculateTotal(x);') && r.body.includes('renewPlan')),
      true,
    );
    assertNoCanaries(runBefore.stderr, 'cliBeforeStderr');
    for (const k of ['excludedPath', 'unapprovedCallerBody', 'privateNote', 'mockKey', 'headRule', 'pairingToken']) {
      assert.equal(runBefore.stdout.includes(CANARIES[k]), false, `cliBeforeStdout leaked ${k}`);
    }
    const partialBeforeJson = JSON.parse(readFileSync(partialBeforeOut, 'utf8'));
    assert.equal(partialBeforeJson.ai.runStatus, 'partial');
    assert.deepEqual(partialBeforeJson.ai.completedParts, [1, 3, 4]);
    assert.equal(
      partialBeforeJson.ai.issues.some((it) => it.path === 'billing.ts' && it.line === 3),
      true,
    );
    assert.equal(
      partialBeforeJson.ai.partOutcomes.some((p) => p.rejected >= 1),
      true,
    );
    console.log(
      '2. Trước thu hồi (lỗi phần 2/4, exit 5): đoạn mã billing.ts::renewPlan CÓ trong payload, 4/4 gói khớp exact preview (B09.f), giữ trích dẫn billing.ts:3, loại trích dẫn sai dòng, 0/7 canary.',
    );

    // Step 3: Revoke caller snippet on SAME repo & HEAD:
    // (a) retry with OLD planId is blocked before network (exit 3, 0 requests)
    const reqCountAfterBeforeRun = recordedRequests.length;
    const blockedOldPath = join(workDir, 'blocked-retry-oldPlanId.json');
    const blockedOldRetry = await runCliSubprocess(
      [
        ...commonArgs,
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planBefore.planId,
        '--confirm-execution',
        planBefore.executionKey,
        '--retry-from',
        partialBeforeOut,
        '--out',
        blockedOldPath,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: netSpyPreload },
    );
    assert.equal(blockedOldRetry.status, 3, blockedOldRetry.stderr);
    assert.equal(existsSync(blockedOldPath), false);
    assert.equal(recordedRequests.length, reqCountAfterBeforeRun);

    // (b) retry explicitly re-confirming NEW planId drops old partial outcomes (reused=false) and only sends planAfter packets
    const reconfirmedPath = join(workDir, 'reconfirmed-from-old-partial.json');
    currentExpectedPlanId = planAfter.planId;
    serverMode = 'success';
    const reqStartReconfirm = recordedRequests.length;
    const reconfirmedRetry = await runCliSubprocess(
      [
        ...commonArgs,
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planAfter.planId,
        '--confirm-execution',
        planAfter.executionKey,
        '--retry-from',
        partialBeforeOut,
        '--out',
        reconfirmedPath,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    assert.equal(reconfirmedRetry.status, 4, reconfirmedRetry.stderr); // omitted_scope
    const reconfirmedReqs = recordedRequests.slice(reqStartReconfirm);
    assert.equal(reconfirmedReqs.length, 3);
    verifyRequestsMatchPreview(reconfirmedReqs, planAfter, 'reconfirmedFromOldPartial');
    for (const r of reconfirmedReqs) {
      assert.equal(r.body.includes('const raw = calculateTotal(x);'), false);
      assert.equal(r.body.includes('renewPlan'), false);
    }
    const reconfirmedJson = JSON.parse(readFileSync(reconfirmedPath, 'utf8'));
    assert.equal(reconfirmedJson.ai.planId, planAfter.planId);
    assert.equal(reconfirmedJson.ai.partOutcomes.every((p) => p.reused === false), true);
    console.log(
      '3. Sau thu hồi (cùng repo/HEAD): retry bằng planId cũ bị chặn trước mạng (exit 3, 0 request); retry khi xác nhận planId mới không tái dùng gói cũ (reused=false cả 3 gói), gửi 3/3 gói khớp preview mới, mất renewPlan, 0/7 canary.',
    );

    // Step 4: New plan AFTER revocation -> fail part 2/3 -> valid retry on SAME repo & HEAD
    const partialAfterOut = join(workDir, 'partial-after.json');
    currentExpectedPlanId = planAfter.planId;
    serverMode = 'fail-part-2';
    const reqStartAfter = recordedRequests.length;
    const partialAfterRun = await runCliSubprocess(
      [
        ...commonArgs,
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planAfter.planId,
        '--confirm-execution',
        planAfter.executionKey,
        '--out',
        partialAfterOut,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    assert.equal(partialAfterRun.status, 5, partialAfterRun.stderr);
    const reqsAfterPartial = recordedRequests.slice(reqStartAfter);
    assert.equal(reqsAfterPartial.length, 3);
    verifyRequestsMatchPreview(reqsAfterPartial, planAfter, 'afterRevokePartial');
    for (const r of reqsAfterPartial) {
      assert.equal(r.body.includes('const raw = calculateTotal(x);'), false);
      assert.equal(r.body.includes('renewPlan'), false);
    }

    const retriedAfterOut = join(workDir, 'retried-after.json');
    serverMode = 'success';
    const reqStartRetry = recordedRequests.length;
    const retryAfterRun = await runCliSubprocess(
      [
        ...commonArgs,
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planAfter.planId,
        '--confirm-execution',
        planAfter.executionKey,
        '--retry-from',
        partialAfterOut,
        '--out',
        retriedAfterOut,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    assert.equal(retryAfterRun.status, 4, retryAfterRun.stderr); // omitted_scope (unapproved callers)
    const sentOnRetry = recordedRequests.slice(reqStartRetry);
    assert.equal(sentOnRetry.length, 1);
    verifyRequestsMatchPreview(sentOnRetry, planAfter, 'afterRevokeRetry');
    assert.equal(sentOnRetry[0].body.includes('const raw = calculateTotal(x);'), false);
    assert.equal(sentOnRetry[0].body.includes('renewPlan'), false);
    assertNoCanaries(retryAfterRun.stderr, 'cliRetryStderr');
    // Local stdout summary may list local unexcluded caller names; verify body/secret canaries never appear.
    for (const k of ['excludedPath', 'unapprovedCallerBody', 'privateNote', 'mockKey', 'headRule', 'pairingToken']) {
      assert.equal(retryAfterRun.stdout.includes(CANARIES[k]), false, `cliRetryStdout leaked ${k}`);
    }

    const retryJson = JSON.parse(readFileSync(retriedAfterOut, 'utf8'));
    assert.equal(retryJson.ai.runStatus, 'completed');
    assert.equal(retryJson.ai.partOutcomes[0].reused, true);
    assert.equal(retryJson.ai.partOutcomes[1].reused, false);
    assert.equal(retryJson.ai.partOutcomes[2].reused, true);
    console.log(
      '4. Kế hoạch mới sau thu hồi (cùng repo/HEAD): lỗi phần 2/3 (exit 5) rồi retry hợp lệ gửi thực 1 request (phần 2), tái sử dụng phần 1 & 3, khớp exact preview mới (B09.f), mất hoàn toàn renewPlan, 0/7 canary.',
    );

    // Step 5: Session export/import, --exclude secrets/ isolation (BB-4 check), and v0.4 legacy readOnlyHistory
    const imported = importSession(retryJson);
    const rows = checklist(imported.model, imported.review.task, imported.review.links);
    const adv = assess(imported.model, rows, imported.review);
    const md = markdown(imported.model, rows, imported.review, 'comment');
    const expDesc = describeExportPayload(imported.model, imported.review, adv, false);
    const exportedSession = portable(imported.model, imported.review, adv, false);
    const reimported = importSession(exportedSession);
    assert.equal(imported.review.importMeta.mode, 'verified');
    assert.equal(exportedSession.session.sessionSchema, 2);
    assert.equal('confirm' in exportedSession, false);
    assert.equal(reimported.review.confirm, false);
    assert.ok(md.includes(adv.label));
    // Verify portable() omits secrets/headRule/excluded/pairing/notes; when unapproved.ts is revoked, all 7/7 canaries disappear.
    const exportedRevoked = portable(
      imported.model,
      { ...imported.review, revokedScope: { excludedPaths: ['unapproved.ts'] } },
      adv,
      false,
    );
    assertNoCanaries(JSON.stringify(exportedRevoked), 'portableExportRevoked');
    assert.ok(expDesc.excluded.length > 0);

    const excludedRepoDir = setupExcludedRepo(workDir);
    const exclPrev = await runCliSubprocess(
      [
        '--repo',
        excludedRepoDir,
        '--base',
        'main',
        '--head',
        'HEAD',
        '--task',
        taskPath,
        '--file',
        'pricing.ts',
        '--exclude',
        'secrets/',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--preview-ai',
        '--format',
        'json',
      ],
      { cwd: workDir, preloadCode: netSpyPreload },
    );
    assert.equal(exclPrev.status, 0, exclPrev.stderr);
    const exclPlan = JSON.parse(exclPrev.stdout);
    assertNoCanaries(exclPrev.stdout, 'excludedPreview');

    const exclOut = join(workDir, 'excluded.json');
    currentExpectedPlanId = exclPlan.planId;
    const reqStartExcl = recordedRequests.length;
    const exclRun = await runCliSubprocess(
      [
        '--repo',
        excludedRepoDir,
        '--base',
        'main',
        '--head',
        'HEAD',
        '--task',
        taskPath,
        '--file',
        'pricing.ts',
        '--exclude',
        'secrets/',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        exclPlan.planId,
        '--confirm-execution',
        exclPlan.executionKey,
        '--out',
        exclOut,
      ],
      { cwd: workDir, env: { OPENAI_API_KEY: CANARIES.mockKey }, preloadCode: wirePreload },
    );
    assert.equal(exclRun.status, 4, exclRun.stderr);
    verifyRequestsMatchPreview(recordedRequests.slice(reqStartExcl), exclPlan, 'excludedWire');
    const exclObj = JSON.parse(readFileSync(exclOut, 'utf8'));
    assert.equal(importSession(exclObj).review.importMeta.mode, 'readOnlyHistory');
    const exclRaw = JSON.stringify(exclObj);
    assertNoCanaries(exclRaw, 'exclJson.full');
    assert.equal(exclRaw.includes('secrets/'), false, 'exclJson leaked excluded dir secrets/');
    assert.equal(exclRaw.includes('internal.ts'), false, 'exclJson leaked excluded filename internal.ts');
    const leakedInContextMeta = JSON.stringify(exclObj.contextMeta ?? null).includes(
      CANARIES.excludedPath,
    );
    assert.equal(leakedInContextMeta, false, 'contextMeta leaked excludedPath canary (BB-4)');
    const bb4Note = 'BB-4 đã khắc phục: contextMeta và toàn bộ JSON sạch canary/path bị loại';

    const legacyV04 = structuredClone(roundingPair().direct);
    const legacyImp = importSession(legacyV04);
    assert.equal(legacyImp.review.importMeta.mode, 'readOnlyHistory');
    console.log(
      `5. Xuất/nhập phiên & --exclude secrets/: clean=${imported.review.importMeta.mode}, excluded=${importSession(exclObj).review.importMeta.mode}, v0.4=${legacyImp.review.importMeta.mode}, sessionSchema=${exportedSession.session.sessionSchema}, reimport confirm=${reimported.review.confirm}, wire/portable=0/7 canary (${bb4Note}).`,
    );
    console.log('\nHoàn tất demo v0.5 ngoại tuyến (0 gọi API AI thật).');
  } finally {
    mockServer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
