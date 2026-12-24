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

function setupSyntheticGitRepo(rootDir) {
  const repoDir = join(rootDir, 'demo-repo');
  mkdirSync(join(repoDir, 'secrets'), { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Demo Reviewer']);
  runGit(repoDir, ['config', 'user.email', 'demo@example.invalid']);

  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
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
    join(repoDir, 'cart.ts'),
    [
      "import { calculateTotal } from './pricing';",
      'export function previewCart(x: number): number {',
      '  return calculateTotal(x);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  const value = Math.round(n * 100) / 100;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  const base = 5;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'secrets/internal.ts'),
    `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(10);\n`,
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base commit']);

  runGit(repoDir, ['checkout', '-b', 'feat/demo-v05']);
  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  const value = n;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  const base = 6;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'secrets/internal.ts'),
    `import { calculateTotal } from '../pricing';\nexport const ${CANARIES.excludedPath} = () => calculateTotal(20);\n`,
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'head commit']);

  const taskPath = join(rootDir, 'task.md');
  writeFileSync(taskPath, 'Giữ làm tròn hai chữ số thập phân khi gia hạn [calculateTotal].\n');
  return { repoDir, taskPath };
}

function setupCleanRetryRepo(rootDir) {
  const repoDir = join(rootDir, 'retry-repo');
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Demo Reviewer']);
  runGit(repoDir, ['config', 'user.email', 'demo@example.invalid']);

  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return Math.round(taxed * 100) / 100;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  const value = Math.round(n * 100) / 100;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  const base = 5;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
  );
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base commit']);

  runGit(repoDir, ['checkout', '-b', 'feat/retry-v05']);
  writeFileSync(
    join(repoDir, 'pricing.ts'),
    'export function calculateTotal(x: number): number {\n  const taxed = x * 1.08;\n  return taxed;\n}\n',
  );
  writeFileSync(
    join(repoDir, 'tax.ts'),
    [
      'export function formatPrice(n: number): string {',
      '  const value = n;',
      '  return value.toFixed(2);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(repoDir, 'shipping.ts'),
    [
      'export function shippingFee(weightKg: number): number {',
      '  const base = 6;',
      '  return base + weightKg * 2;',
      '}',
    ].join('\n') + '\n',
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

function findPacketBudgetFor3Parts(repoDir, taskPath, extraArgs, workDir, netSpyPreload) {
  const candidates = [
    [650, 800],
    [550, 700],
    [500, 650],
    [450, 600],
    [420, 560],
    [380, 500],
  ];
  return (async () => {
    for (const [chars, bytes] of candidates) {
      const res = await runCliSubprocess(
        [
          '--repo',
          repoDir,
          '--base',
          'main',
          '--head',
          'HEAD',
          '--task',
          taskPath,
          ...extraArgs,
          '--max-packet-chars',
          String(chars),
          '--max-payload-bytes',
          String(bytes),
          '--max-requests',
          '5',
          '--preview-ai',
          '--format',
          'json',
        ],
        { cwd: workDir, preloadCode: netSpyPreload },
      );
      if (res.status !== 0) continue;
      const plan = JSON.parse(res.stdout);
      if (plan.planStatus === 'ready' && plan.packets.length === 3) {
        return { chars, bytes, plan };
      }
    }
    throw new Error('Could not find packet budget yielding exact 3 packets');
  })();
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

      if (injectBadCitation && firstFile) {
        findings.push({
          severity: 'high',
          requirement: 1,
          path: firstFile.path,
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
    const { repoDir, taskPath } = setupSyntheticGitRepo(workDir);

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

    // Step 1: Offline preview (0 network calls, 0 API key)
    const previewBefore = await runCliSubprocess(
      [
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
        '--exclude',
        'secrets/',
        '--approve-context',
        'billing.ts::renewPlan#current:L2-L5',
        '--preview-ai',
        '--format',
        'json',
      ],
      { cwd: workDir, preloadCode: netSpyPreload },
    );
    assert.equal(previewBefore.status, 0, previewBefore.stderr);
    assert.equal(recordedRequests.length, 0);
    const planBefore = JSON.parse(previewBefore.stdout);
    assert.equal(planBefore.planStatus, 'ready');
    assertNoCanaries(previewBefore.stdout, 'previewBefore');
    console.log(
      `\n1. Preview ngoại tuyến (0 gọi mạng): planId=${planBefore.planId}, gói=${planBefore.packets.length}, 0/7 canary.`,
    );

    // Step 2: Run AI with approved caller snippet + citation verification (valid on unchanged file + invalid rejected)
    const beforeOut = join(workDir, 'before.json');
    currentExpectedPlanId = planBefore.planId;
    injectBadCitation = true;
    const runBefore = await runCliSubprocess(
      [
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
        '--exclude',
        'secrets/',
        '--approve-context',
        'billing.ts::renewPlan#current:L2-L5',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planBefore.planId,
        '--out',
        beforeOut,
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: wirePreload,
      },
    );
    injectBadCitation = false;
    assert.equal(runBefore.status, 4, runBefore.stderr);
    assert.equal(recordedRequests.length, 1);
    const payloadBefore = recordedRequests[0].body;
    assert.equal(payloadBefore.includes('const raw = calculateTotal(x);'), true);
    assert.equal(payloadBefore.includes('renewPlan'), true);
    assertNoCanaries(payloadBefore, 'wirePayloadBefore');
    assertNoCanaries(runBefore.stdout + runBefore.stderr, 'cliOutputBefore');
    const beforeJson = JSON.parse(readFileSync(beforeOut, 'utf8'));
    assert.equal(beforeJson.ai.partOutcomes[0].valid, 1);
    assert.equal(beforeJson.ai.partOutcomes[0].rejected, 1);
    assert.equal(beforeJson.ai.issues[0].path, 'billing.ts');
    assert.equal(beforeJson.ai.issues[0].line, 3);
    console.log(
      '2. Trước thu hồi & kiểm trích dẫn: đoạn mã billing.ts::renewPlan CÓ trong payload, giữ 1 trích dẫn đúng trên tệp chưa sửa, loại 1 trích dẫn sai dòng, 0/7 canary.',
    );

    // Step 3: Revoke caller snippet -> old planId blocked (exit 3), new preview & run omit snippet
    const blockedRevoke = await runCliSubprocess(
      [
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
        '--exclude',
        'secrets/',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planBefore.planId,
        '--out',
        join(workDir, 'blocked.json'),
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: wirePreload,
      },
    );
    assert.equal(blockedRevoke.status, 3);
    assert.equal(recordedRequests.length, 1);

    const previewAfter = await runCliSubprocess(
      [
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
        '--exclude',
        'secrets/',
        '--preview-ai',
        '--format',
        'json',
      ],
      { cwd: workDir, preloadCode: netSpyPreload },
    );
    assert.equal(previewAfter.status, 0, previewAfter.stderr);
    const planAfter = JSON.parse(previewAfter.stdout);
    assert.notEqual(planAfter.planId, planBefore.planId);

    const afterOut = join(workDir, 'after.json');
    currentExpectedPlanId = planAfter.planId;
    const runAfter = await runCliSubprocess(
      [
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
        '--exclude',
        'secrets/',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planAfter.planId,
        '--out',
        afterOut,
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: wirePreload,
      },
    );
    assert.equal(runAfter.status, 4, runAfter.stderr);
    assert.equal(recordedRequests.length, 2);
    const payloadAfter = recordedRequests[1].body;
    assert.equal(payloadAfter.includes('const raw = calculateTotal(x);'), false);
    assert.equal(payloadAfter.includes('renewPlan'), false);
    assertNoCanaries(payloadAfter, 'wirePayloadAfter');
    console.log(
      `3. Sau thu hồi: planId cũ bị chặn (exit 3, 0 mạng), planId mới=${planAfter.planId}, đoạn mã đã bỏ MẤT HOÀN TOÀN trong payload, 0/7 canary.`,
    );

    // Step 4: Exact 3-part plan on clean repo (no excluded file redaction) -> partial failure 2/3 (exit 5), blocked retry after scope change, and valid retry
    const retryRepoDir = setupCleanRetryRepo(workDir);
    const threePart = await findPacketBudgetFor3Parts(
      retryRepoDir,
      taskPath,
      [],
      workDir,
      netSpyPreload,
    );
    const plan3 = threePart.plan;
    assert.equal(plan3.packets.length, 3);

    serverMode = 'fail-part-2';
    currentExpectedPlanId = plan3.planId;
    const partialOut = join(workDir, 'partial.json');
    const reqCountBeforePartial = recordedRequests.length;
    const partialRun = await runCliSubprocess(
      [
        '--repo',
        retryRepoDir,
        '--base',
        'main',
        '--head',
        'HEAD',
        '--task',
        taskPath,
        '--max-packet-chars',
        String(threePart.chars),
        '--max-payload-bytes',
        String(threePart.bytes),
        '--max-requests',
        '5',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        plan3.planId,
        '--out',
        partialOut,
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: wirePreload,
      },
    );
    assert.equal(partialRun.status, 5, partialRun.stderr);
    const partialJson = JSON.parse(readFileSync(partialOut, 'utf8'));
    assert.equal(partialJson.ai.runStatus, 'partial');
    assert.deepEqual(partialJson.ai.completedParts, [1, 3]);
    assert.equal(partialJson.ai.partOutcomes[1].deliveryStatus, 'sent_no_valid_result');
    const partialSentCount = recordedRequests.length - reqCountBeforePartial;
    assert.equal(partialSentCount, 3);

    // Prove retry with revoked/changed scope is blocked before network (0 requests)
    const revokedRetryOut = join(workDir, 'revoked-retry.json');
    const revokedRetry = await runCliSubprocess(
      [
        '--repo',
        retryRepoDir,
        '--base',
        'main',
        '--head',
        'HEAD',
        '--task',
        taskPath,
        '--file',
        'pricing.ts',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        planAfter.planId,
        '--retry-from',
        partialOut,
        '--out',
        revokedRetryOut,
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: netSpyPreload,
      },
    );
    assert.equal(revokedRetry.status, 3);
    assert.equal(existsSync(revokedRetryOut), false);

    // Valid retry reuses parts 1 & 3 (0 calls for parts 1 & 3) and sends only part 2
    serverMode = 'success';
    currentExpectedPlanId = plan3.planId;
    const reqCountBeforeRetry = recordedRequests.length;
    const retryOut = join(workDir, 'retried.json');
    const retryRun = await runCliSubprocess(
      [
        '--repo',
        retryRepoDir,
        '--base',
        'main',
        '--head',
        'HEAD',
        '--task',
        taskPath,
        '--max-packet-chars',
        String(threePart.chars),
        '--max-payload-bytes',
        String(threePart.bytes),
        '--max-requests',
        '5',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        plan3.planId,
        '--retry-from',
        partialOut,
        '--out',
        retryOut,
      ],
      {
        cwd: workDir,
        env: { OPENAI_API_KEY: CANARIES.mockKey },
        preloadCode: wirePreload,
      },
    );
    assert.equal(retryRun.status, 0, retryRun.stderr);
    const retryJson = JSON.parse(readFileSync(retryOut, 'utf8'));
    assert.equal(retryJson.ai.runStatus, 'completed');
    assert.equal(retryJson.ai.partOutcomes[0].reused, true);
    assert.equal(retryJson.ai.partOutcomes[1].reused, false);
    assert.equal(retryJson.ai.partOutcomes[2].reused, true);
    const sentOnRetry = recordedRequests.slice(reqCountBeforeRetry);
    assert.equal(sentOnRetry.length, 1);
    for (const r of sentOnRetry) {
      assertNoCanaries(r.body, 'retryWirePayload');
      assert.equal(r.body.includes('const raw = calculateTotal(x);'), false);
      assert.equal(r.body.includes('renewPlan'), false);
    }
    console.log(
      `4. Lỗi từng phần 2/3 (exit 5) & retry: lúc lỗi gửi ${partialSentCount}/3 gói (đạt phần 1 & 3, lỗi phần 2), retry sai phạm vi bị chặn trước mạng (exit 3), retry hợp lệ tái sử dụng phần 1 & 3 và chỉ gửi lại ${sentOnRetry.length} gói lỗi (0 đoạn đã thu hồi, 0/7 canary).`,
    );

    // Step 5: Session export/import, secret redaction, and v0.4 legacy readOnlyHistory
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
    assertNoCanaries(JSON.stringify(exportedSession), 'portableExport');
    assert.ok(expDesc.excluded.length > 0);

    const afterRaw = readFileSync(afterOut, 'utf8');
    const afterObj = JSON.parse(afterRaw);
    const afterRedacted = importSession(afterObj);
    assert.equal(afterRedacted.review.importMeta.mode, 'readOnlyHistory');
    // Confirm files, nodes, edges, impacts, and ai are redacted cleanly.
    for (const section of ['files', 'nodes', 'edges', 'impacts', 'ai']) {
      assertNoCanaries(JSON.stringify(afterObj[section] ?? null), `afterJson.${section}`);
    }
    const leakedInContextMeta = JSON.stringify(afterObj.contextMeta ?? null).includes(
      CANARIES.excludedPath,
    );
    const bb4Note = leakedInContextMeta
      ? 'PHÁT HIỆN BB-4: contextMeta.edgeSiteViaPaths còn sót canary excludedPath'
      : 'contextMeta sạch canary';

    const legacyV04 = structuredClone(roundingPair().direct);
    const legacyImp = importSession(legacyV04);
    assert.equal(legacyImp.review.importMeta.mode, 'readOnlyHistory');
    console.log(
      `5. Xuất/nhập phiên & khử bí mật: v0.5 clean mode=${imported.review.importMeta.mode}, excluded-file mode=${afterRedacted.review.importMeta.mode}, v0.4 legacy mode=${legacyImp.review.importMeta.mode}, sessionSchema=${exportedSession.session.sessionSchema}, reimport confirm=${reimported.review.confirm}, portable=0/7 canary (${bb4Note}).`,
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
