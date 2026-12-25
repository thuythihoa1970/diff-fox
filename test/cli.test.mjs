import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  classifyCliOutcome,
  formatCliFlagArg,
  parseApproveContextSpec,
  runCli,
  sanitizeCliText,
} from '../src/cli.mjs';
import { assess } from '../src/advice.mjs';
import { snapshots } from '../src/git.mjs';
import { checklist } from '../src/review.mjs';
import { importSession } from '../src/session.mjs';
import { makeExecutionKey } from '../src/run-core.mjs';
import { resolveCitationTarget } from '../web/ai-state.js';

const CLI_BIN = resolve('bin/difffox.mjs');

function gitExec(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function makeTempRepo(t, filesBase, filesFeature) {
  const cwd = mkdtempSync(join(tmpdir(), 'difffox-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  gitExec(cwd, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(filesBase)) {
    const full = join(cwd, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  gitExec(cwd, 'add', '.');
  gitExec(cwd, 'commit', '-qm', 'base commit');
  gitExec(cwd, 'checkout', '-qb', 'feature');
  for (const [rel, content] of Object.entries(filesFeature)) {
    const full = join(cwd, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  gitExec(cwd, 'add', '.');
  gitExec(cwd, 'commit', '-qm', 'feature commit');
  return cwd;
}

function createMemoryIO() {
  let out = '';
  let err = '';
  return {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function cleanNoKeyEnv(extra = {}) {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.GEMINI_API_KEY;
  return { ...env, ...extra };
}

function makeMockOpenAiResponse(planId, part, summary, findings = []) {
  const payloadText = JSON.stringify({
    planId,
    part,
    summary,
    impact: 'Kiểm tra thay đổi.',
    findings,
  });
  return Response.json({
    output: [{ content: [{ type: 'output_text', text: payloadText }] }],
  });
}

test('TC1 (B06): offline scope inspection, zero auto-approval, both preview syntaxes, stdout/stderr isolation, and exact payload match', async (t) => {
  const cwd = makeTempRepo(
    t,
    {
      'pricing.ts': [
        'export function calculateTotal(x: number): number {',
        '  const taxed = x * 1.08;',
        '  return Math.round(taxed * 100) / 100;',
        '}',
        '',
      ].join('\n'),
      'billing.ts': [
        "import { calculateTotal } from './pricing.ts';",
        'export function renewPlan(x: number): number {',
        '  const raw = calculateTotal(x);',
        '  return Math.round(raw * 100) / 100;',
        '}',
        '',
      ].join('\n'),
      'secrets/internal.ts': 'export const CANARY_EXCLUDED_TOKEN = "secret-v1";\n',
      'notes.sql': 'SELECT 1;\n',
    },
    {
      'pricing.ts': [
        'export function calculateTotal(x: number): number {',
        '  const taxed = x * 1.08;',
        '  return taxed;',
        '}',
        '',
      ].join('\n'),
      'secrets/internal.ts': 'export const CANARY_EXCLUDED_TOKEN = "secret-v2";\n',
      'notes.sql': 'SELECT 2;\n',
    },
  );

  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, '[REQ-01] Keep renewal rounded to 2 decimals. [renewPlan]\n');

  let fetchCalls = 0;
  const failFetcher = async () => {
    fetchCalls++;
    throw new Error('Network must never be called during preview');
  };

  // Invalid --approve-context specs fail fast with exit 2 and 0 network calls.
  for (const badSpec of [
    '',
    'billing.ts::renewPlan',
    'billing.ts::renewPlan#both:L2-L5',
    'billing.ts::renewPlan#current:L5-L2',
    'billing.ts::renewPlan#current:L2-L5:C1-C4',
  ]) {
    const ioBad = createMemoryIO();
    const code = await runCli(
      ['--repo', cwd, '--task', taskFile, '--approve-context', badSpec, '--preview-ai'],
      { cwd, env: cleanNoKeyEnv(), stdout: ioBad.stdout, stderr: ioBad.stderr, fetcher: failFetcher },
    );
    assert.equal(code, 2, `bad spec should exit 2: ${badSpec}`);
    assert.equal(fetchCalls, 0);
  }

  // Default preview: standalone (no --ai/--model, no API keys) has [] approved context (0 auto-approval).
  const ioDefault = createMemoryIO();
  const codeDefault = await runCli(
    ['--repo', cwd, '--task', taskFile, '--exclude', 'secrets/', '--preview-ai', '--format', 'json'],
    { cwd, env: cleanNoKeyEnv(), stdout: ioDefault.stdout, stderr: ioDefault.stderr, fetcher: failFetcher },
  );
  assert.equal(codeDefault, 0);
  assert.equal(fetchCalls, 0);
  const defaultPreview = JSON.parse(ioDefault.getOut());
  assert.equal(defaultPreview.provider, null);
  assert.equal(defaultPreview.model, null);
  assert.equal(defaultPreview.planStatus, 'ready');
  assert.match(defaultPreview.git.baseSha, /^[a-f0-9]{40}$/);
  assert.match(defaultPreview.git.headSha, /^[a-f0-9]{40}$/);
  assert.deepEqual(defaultPreview.packets[0].context, []);
  assert.ok(defaultPreview.git.skipped.includes('notes.sql'));
  assert.ok(
    defaultPreview.manifest.files.some(
      (f) => f.path === 'secrets/internal.ts' && f.planStatus === 'omitted' && f.reason === 'excluded_path',
    ),
  );
  assert.ok(
    defaultPreview.manifest.items.some(
      (i) =>
        i.nodeId === 'billing.ts::renewPlan' &&
        i.side === 'current' &&
        i.planStatus === 'omitted' &&
        i.reason === 'not_approved',
    ),
  );
  assert.ok(!JSON.stringify(defaultPreview.packets).includes('CANARY_EXCLUDED_SECRET'));
  assert.ok(!JSON.stringify(defaultPreview.packets).includes('secret-v2'));

  // Standalone text preview with explicit --approve-context (current side only) and --exclude override check.
  const scopeArgs = [
    '--repo',
    cwd,
    '--base',
    'main',
    '--head',
    'HEAD',
    '--task',
    taskFile,
    '--exclude',
    'secrets/',
    '--approve-context',
    'billing.ts::renewPlan#current:L2-L5',
    '--approve-context',
    'secrets/internal.ts::CANARY_EXCLUDED_TOKEN#current:L1-L1',
  ];

  const ioText = createMemoryIO();
  const codeText = await runCli([...scopeArgs, '--preview-ai', '--format', 'text', '--show-packets'], {
    cwd,
    env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-preview-secret-1234' }),
    stdout: ioText.stdout,
    stderr: ioText.stderr,
    fetcher: failFetcher,
  });
  assert.equal(codeText, 0);
  assert.equal(fetchCalls, 0);
  const textOut = ioText.getOut();
  assert.match(textOut, /Git: base main \([a-f0-9]{40}\) -> head HEAD \([a-f0-9]{40}\)/);
  assert.match(textOut, /pricing\.ts \[part 1\]/);
  assert.match(textOut, /\+ billing\.ts::renewPlan#current:L2-L5/);
  assert.match(textOut, /secrets\/internal\.ts \(excluded_path\)/);
  assert.match(textOut, /billing\.ts::renewPlan#old:L2-L5.*not_approved/);
  assert.match(textOut, /notes\.sql \(skipped_by_git\)/);
  assert.match(textOut, /Packets:/);
  assert.ok(!textOut.includes('secret-v2'));
  assert.ok(!textOut.includes('sk-canary-preview-secret-1234'));
  assert.equal(ioText.getErr(), '');

  // Standalone JSON preview & legacy preview (--ai + --model + --preview-ai) produce identical planId & packets.
  const ioJson = createMemoryIO();
  assert.equal(
    await runCli([...scopeArgs, '--preview-ai', '--format', 'json'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioJson.stdout,
      stderr: ioJson.stderr,
      fetcher: failFetcher,
    }),
    0,
  );
  const standalonePlan = JSON.parse(ioJson.getOut());

  const ioLegacy = createMemoryIO();
  assert.equal(
    await runCli([...scopeArgs, '--ai', 'openai', '--model', 'gpt-5.4-mini', '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioLegacy.stdout,
      stderr: ioLegacy.stderr,
      fetcher: failFetcher,
    }),
    0,
  );
  const legacyPlan = JSON.parse(ioLegacy.getOut());
  assert.equal(legacyPlan.provider, 'openai');
  assert.equal(legacyPlan.model, 'gpt-5.4-mini');
  assert.equal(legacyPlan.planId, standalonePlan.planId);
  assert.deepEqual(legacyPlan.packets, standalonePlan.packets);
  assert.equal(standalonePlan.packets[0].context.length, 1);
  assert.equal(standalonePlan.packets[0].context[0].side, 'current');
  assert.equal(fetchCalls, 0);

  // Confirm with exact same scope & full planId -> sent payload matches preview.packets byte-for-byte.
  const sentBodies = [];
  const sendFetcher = async (_url, options) => {
    const body = JSON.parse(options.body);
    sentBodies.push(JSON.parse(body.input));
    return makeMockOpenAiResponse(standalonePlan.planId, 1, 'Giữ làm tròn renewPlan');
  };
  const outPath = join(cwd, 'confirmed.json');
  const ioSend = createMemoryIO();
  const sendCode = await runCli(
    [
      ...scopeArgs,
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      standalonePlan.planId,
      '--confirm-execution',
      makeExecutionKey(standalonePlan.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      outPath,
    ],
    {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-send-key-9999' }),
      stdout: ioSend.stdout,
      stderr: ioSend.stderr,
      fetcher: sendFetcher,
    },
  );
  assert.equal(sendCode, 4); // old side & omitted items leave incomplete evidence -> exit 4
  assert.deepEqual(sentBodies, standalonePlan.packets);
  assert.ok(existsSync(outPath));
  assert.ok(!ioSend.getErr().includes('calculateTotal'));
  assert.ok(!ioSend.getErr().includes('sk-canary-send-key-9999'));
  assert.ok(!ioSend.getErr().includes('Keep renewal rounded'));
});

test('TC2 (B07-B09): offline preview without API keys on error cases & over-budget', async (t) => {
  const cwd = makeTempRepo(
    t,
    { 'a.ts': 'export const a = 1;\n' },
    { 'a.ts': 'export const a = "' + 'x'.repeat(600) + '";\n' },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, '[REQ-01] Check a\n');

  let fetchCalls = 0;
  const noNet = async () => {
    fetchCalls++;
    throw new Error('Network disabled');
  };

  // Empty task -> blocked exit 3, 0 calls
  const emptyTask = join(cwd, 'empty-task.md');
  writeFileSync(emptyTask, '   \n');
  const ioEmptyTask = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', emptyTask, '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioEmptyTask.stdout,
      stderr: ioEmptyTask.stderr,
      fetcher: noNet,
    }),
    3,
  );
  assert.equal(JSON.parse(ioEmptyTask.getOut()).blockReason, 'invalid_task');

  // Empty selection (file excluded) -> blocked exit 3, 0 calls
  const ioEmptySel = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--exclude', 'a.ts', '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioEmptySel.stdout,
      stderr: ioEmptySel.stderr,
      fetcher: noNet,
    }),
    3,
  );
  assert.equal(JSON.parse(ioEmptySel.getOut()).blockReason, 'empty_selection');

  // Invalid limits -> blocked exit 3, 0 calls
  const ioBadLim = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--max-requests', '0', '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioBadLim.stdout,
      stderr: ioBadLim.stderr,
      fetcher: noNet,
    }),
    3,
  );
  assert.equal(JSON.parse(ioBadLim.getOut()).blockReason, 'invalid_limits');

  // Packet budget exceeded -> blocked exit 3, 0 calls
  const ioBudget = createMemoryIO();
  assert.equal(
    await runCli(
      ['--repo', cwd, '--task', taskFile, '--max-packet-chars', '200', '--preview-ai', '--format', 'text'],
      { cwd, env: cleanNoKeyEnv(), stdout: ioBudget.stdout, stderr: ioBudget.stderr, fetcher: noNet },
    ),
    3,
  );
  assert.match(ioBudget.getOut(), /status: blocked · blockReason: packet_budget_exceeded/);
  assert.equal(fetchCalls, 0);
});

test('TC2 (T2.3): partial clone missing blob stops with git_missing_object, 0 remote accesses, 0 AI calls (plus control case)', async (t) => {
  const origin = makeTempRepo(
    t,
    { 'pricing.ts': 'export const price = 100;\n' },
    { 'pricing.ts': 'export const price = 90;\n' },
  );
  gitExec(origin, 'config', 'uploadpack.allowFilter', 'true');

  const work = mkdtempSync(join(tmpdir(), 'difffox-partial-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const partial = join(work, 'partial');
  const originUrl = pathToFileURL(origin).href;
  execFileSync('git', ['clone', '--filter=blob:none', '--no-local', '--no-checkout', originUrl, partial], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  // Determine the feature pricing.ts blob OID from origin.
  const blobOid = gitExec(origin, 'rev-parse', 'feature:pricing.ts').trim();

  // Verify the blob is genuinely missing locally BEFORE running DiffFox.
  const batchBefore = execFileSync('git', ['-C', partial, 'cat-file', '--batch'], {
    input: blobOid + '\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  assert.equal(batchBefore.trim(), `${blobOid} missing`);

  // Install fake remote upload-pack wrapper that counts every remote invocation.
  const counterFile = join(work, 'remote-access-count.log');
  const uploadPackWrapper = join(work, 'count-upload-pack.sh');
  writeFileSync(uploadPackWrapper, `#!/bin/sh\necho "hit" >> "${counterFile}"\nexec git upload-pack "$@"\n`);
  chmodSync(uploadPackWrapper, 0o755);
  gitExec(partial, 'config', 'remote.origin.uploadpack', uploadPackWrapper);

  const taskFile = join(work, 'task.md');
  writeFileSync(taskFile, '[REQ-01] Keep price valid\n');

  let fetchCalls = 0;
  const io = createMemoryIO();
  const exitCode = await runCli(
    [
      '--repo',
      partial,
      '--base',
      'origin/main',
      '--head',
      'origin/feature',
      '--task',
      taskFile,
      '--preview-ai',
    ],
    {
      cwd: work,
      env: cleanNoKeyEnv(),
      stdout: io.stdout,
      stderr: io.stderr,
      fetcher: async () => {
        fetchCalls++;
        throw new Error('Must not call AI');
      },
    },
  );
  assert.equal(exitCode, 2);
  assert.match(io.getErr(), /Thiếu đối tượng Git cục bộ/);
  assert.equal(fetchCalls, 0);
  assert.equal(
    existsSync(counterFile) ? readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    0,
  );

  // Direct snapshots() call also refuses lazy-fetch with git_missing_object.
  assert.throws(
    () => snapshots(partial, 'origin/main', 'origin/feature'),
    (err) => err?.code === 'git_missing_object',
  );
  assert.equal(existsSync(counterFile), false);

  // Control case: plain git without DiffFox offline guards fetches from origin and increments counter >= 1.
  const fetchedBlob = execFileSync('git', ['-C', partial, 'cat-file', '-p', blobOid], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(fetchedBlob, 'export const price = 90;\n');
  const hits = readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.ok(hits >= 1, `control case should trigger remote wrapper at least once, got ${hits}`);
});

test('TC3 (B09-B10): confirmation gate, scope mismatch exit 3, HEAD/task change blocks send & retry, payload canary diff, secret redaction', async (t) => {
  const cwd = makeTempRepo(
    t,
    {
      'pricing.ts': 'export function price() { return 100; }\n',
      'deselected.ts': 'export const CANARY_DESELECTED_FILE = "unselected-1";\n',
      'helper.ts': 'export function helperFn() { return "CANARY_UNAPPROVED_CTX"; }\n',
    },
    {
      'pricing.ts': [
        "import { helperFn } from './helper.ts';",
        'export function price() { return helperFn() ? 90 : 100; }',
        '',
      ].join('\n'),
      'deselected.ts': 'export const CANARY_DESELECTED_FILE = "unselected-2";\n',
    },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, '[REQ-01] Price should be 90 [price]\n');

  let fetchCalls = 0;
  const failFetch = async () => {
    fetchCalls++;
    throw new Error('Network must not be called');
  };

  // Preview with narrow scope (--file pricing.ts, no approved context).
  const ioPrev = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--file', 'pricing.ts', '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioPrev.stdout,
      stderr: ioPrev.stderr,
      fetcher: failFetch,
    }),
    0,
  );
  const plan = JSON.parse(ioPrev.getOut());

  // 1) Missing --confirm-plan on fresh --out path -> exit 3, 0 calls, no file written.
  const outUnconfirmed = join(cwd, 'unconfirmed.json');
  const ioUnconf = createMemoryIO();
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--file',
        'pricing.ts',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--out',
        outUnconfirmed,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-test-1' }),
        stdout: ioUnconf.stdout,
        stderr: ioUnconf.stderr,
        fetcher: failFetch,
      },
    ),
    3,
  );
  assert.equal(existsSync(outUnconfirmed), false);
  assert.equal(fetchCalls, 0);

  // 2) Scope mismatch negative case: drop --file pricing.ts (or --approve-context) while passing old planId -> exit 3, 0 calls.
  const outMismatch = join(cwd, 'mismatch.json');
  const ioMismatch = createMemoryIO();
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
        outMismatch,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-test-1' }),
        stdout: ioMismatch.stdout,
        stderr: ioMismatch.stderr,
        fetcher: failFetch,
      },
    ),
    3,
  );
  assert.match(ioMismatch.getErr(), /plan_changed_reconfirmation_required/);
  assert.equal(existsSync(outMismatch), false);
  assert.equal(fetchCalls, 0);

  // 3) Compare sent payload before vs after approving context and selecting deselected.ts.
  const sentFull = [];
  const ioFullPrev = createMemoryIO();
  await runCli(
    [
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--approve-context',
      'helper.ts::helperFn#current:L1-L1',
      '--preview-ai',
    ],
    { cwd, env: cleanNoKeyEnv(), stdout: ioFullPrev.stdout, stderr: ioFullPrev.stderr, fetcher: failFetch },
  );
  const fullPlan = JSON.parse(ioFullPrev.getOut());
  await runCli(
    [
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--approve-context',
      'helper.ts::helperFn#current:L1-L1',
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      fullPlan.planId,
      '--confirm-execution',
      makeExecutionKey(fullPlan.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      join(cwd, 'full.json'),
    ],
    {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-test-1' }),
      stdout: createMemoryIO().stdout,
      stderr: createMemoryIO().stderr,
      fetcher: async (_u, opt) => {
        sentFull.push(opt.body);
        return makeMockOpenAiResponse(fullPlan.planId, 1, 'ok');
      },
    },
  );
  assert.ok(sentFull[0].includes('CANARY_DESELECTED_FILE'));
  assert.ok(sentFull[0].includes('CANARY_UNAPPROVED_CTX'));

  const sentNarrow = [];
  await runCli(
    [
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--file',
      'pricing.ts',
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      plan.planId,
      '--confirm-execution',
      makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      join(cwd, 'narrow.json'),
    ],
    {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-test-1' }),
      stdout: createMemoryIO().stdout,
      stderr: createMemoryIO().stderr,
      fetcher: async (_u, opt) => {
        sentNarrow.push(opt.body);
        return makeMockOpenAiResponse(plan.planId, 1, 'ok');
      },
    },
  );
  assert.ok(!sentNarrow[0].includes('CANARY_DESELECTED_FILE'));
  assert.ok(!sentNarrow[0].includes('CANARY_UNAPPROVED_CTX'));

  // 4) Secret redaction on error stderr.
  const secretKey = 'sk-canary-super-secret-value-8888';
  const ioLeak = createMemoryIO();
  const errCode = await runCli(
    [
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--file',
      'pricing.ts',
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      plan.planId,
      '--confirm-execution',
      makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      join(cwd, 'leak-check.json'),
    ],
    {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: secretKey }),
      stdout: ioLeak.stdout,
      stderr: ioLeak.stderr,
      transport: async () => {
        throw new Error(`Upstream failed using ${secretKey}`);
      },
    },
  );
  assert.equal(errCode, 1);
  assert.ok(!ioLeak.getErr().includes(secretKey));
  assert.match(ioLeak.getErr(), /\[REDACTED\]/);

  // 5) Changing HEAD invalidates old planId for both send and --retry-from.
  writeFileSync(join(cwd, 'pricing.ts'), 'export function price() { return 85; }\n');
  gitExec(cwd, 'add', 'pricing.ts');
  gitExec(cwd, 'commit', '-qm', 'new head commit');

  const outAfterHead = join(cwd, 'after-head.json');
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--file',
        'pricing.ts',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        plan.planId,
        '--confirm-execution',
        makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outAfterHead,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-canary-test-1' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: failFetch,
      },
    ),
    3,
  );
  assert.equal(existsSync(outAfterHead), false);
  assert.equal(fetchCalls, 0);
});

test('TC4 (B13): exit codes 0/4/5/1 and all 4 cancellation/revocation exit 6 cases + --out / --retry-from rules', async (t) => {
  const cwd = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 1; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 2; }\n`,
    },
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 10; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 20; }\n`,
    },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, '[REQ-01] Check fnA and fnB\n');

  // Preview full scope (both a.ts & b.ts fit in 1 packet -> complete=true candidate).
  const ioSingle = createMemoryIO();
  await runCli(['--repo', cwd, '--task', taskFile, '--preview-ai'], {
    cwd,
    env: cleanNoKeyEnv(),
    stdout: ioSingle.stdout,
    stderr: ioSingle.stderr,
  });
  const singlePlan = JSON.parse(ioSingle.getOut());

  // exit 0: completed + complete: true
  const outZero = join(cwd, 'exit0.json');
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
        singlePlan.planId,
        '--confirm-execution',
        makeExecutionKey(singlePlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outZero,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => makeMockOpenAiResponse(singlePlan.planId, 1, 'Valid complete review'),
      },
    ),
    0,
  );
  assert.equal(JSON.parse(readFileSync(outZero, 'utf8')).ai.complete, true);

  // exit 4: completed + complete: false (rejected citation)
  const outFour = join(cwd, 'exit4.json');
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
        singlePlan.planId,
        '--confirm-execution',
        makeExecutionKey(singlePlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outFour,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () =>
          makeMockOpenAiResponse(singlePlan.planId, 1, 'Valid + rejected', [
            {
              path: 'a.ts',
              side: 'current',
              line: 1,
              quote: 'return p.length + 10;',
              severity: 'low',
              requirement: 1,
              title: 'Valid finding',
              why: 'ok',
              fix: 'none',
              test: 'unit',
            },
            {
              path: 'a.ts',
              side: 'current',
              line: 1,
              quote: 'NON_EXISTENT_QUOTE',
              severity: 'medium',
              requirement: 1,
              title: 'Fabricated',
              why: 'bad',
              fix: 'none',
              test: 'unit',
            },
          ]),
      },
    ),
    4,
  );
  assert.equal(JSON.parse(readFileSync(outFour, 'utf8')).ai.complete, false);

  // Build 2-packet plan for partial, retry, abort-after-p1, and revocation tests.
  const ioTwo = createMemoryIO();
  const prevTwoCode = await runCli(
    ['--repo', cwd, '--task', taskFile, '--max-packet-chars', '420', '--preview-ai'],
    { cwd, env: cleanNoKeyEnv(), stdout: ioTwo.stdout, stderr: ioTwo.stderr },
  );
  assert.equal(prevTwoCode, 0);
  const twoPlan = JSON.parse(ioTwo.getOut());
  assert.equal(twoPlan.packets.length, 2);

  // exit 5: partial (packet 1 valid, packet 2 fails 500) -> writes --out; --retry-from completes packet 2 only.
  const outPartial = join(cwd, 'partial.json');
  let pCalls = 0;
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outPartial,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          pCalls++;
          const pkt = JSON.parse(JSON.parse(options.body).input);
          if (pkt.part === 2) return new Response('err', { status: 500 });
          return makeMockOpenAiResponse(twoPlan.planId, 1, 'Packet 1 ok');
        },
      },
    ),
    5,
  );
  assert.equal(pCalls, 2);
  assert.equal(JSON.parse(readFileSync(outPartial, 'utf8')).ai.completedParts.length, 1);

  const outRetried = join(cwd, 'retried.json');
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from',
        outPartial,
        '--out',
        outRetried,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          retryCalls++;
          const pkt = JSON.parse(JSON.parse(options.body).input);
          assert.equal(pkt.part, 2);
          return makeMockOpenAiResponse(twoPlan.planId, 2, 'Packet 2 ok');
        },
      },
    ),
    0,
  );
  assert.equal(retryCalls, 1);
  assert.equal(JSON.parse(readFileSync(outRetried, 'utf8')).ai.partOutcomes[0].reused, true);

  // Tampered real partial report: flipped packetHash hex digit, shortened array with adjusted total, mismatched completedParts -> all exit 2, 0 calls, no --out.
  const realPartialDoc = JSON.parse(readFileSync(outPartial, 'utf8'));
  const origHash = realPartialDoc.ai.partOutcomes[0].packetHash;
  const flippedHash = origHash.slice(0, -1) + (origHash.endsWith('0') ? '1' : '0');
  const tamperedCases = [
    {
      name: 'flippedPacketHash',
      mutate: (doc) => {
        doc.ai.partOutcomes[0].packetHash = flippedHash;
      },
    },
    {
      name: 'shortenedAdjustedTotal',
      mutate: (doc) => {
        doc.ai.partOutcomes = [{ ...doc.ai.partOutcomes[0], total: 1 }];
        doc.ai.completedParts = [1];
      },
    },
    {
      name: 'mismatchedCompletedParts',
      mutate: (doc) => {
        doc.ai.completedParts = [1, 2];
      },
    },
  ];
  for (const tc of tamperedCases) {
    const tamperedDoc = structuredClone(realPartialDoc);
    tc.mutate(tamperedDoc);
    const tamperedRetryFile = join(cwd, `tampered-${tc.name}.json`);
    const tamperedOutFile = join(cwd, `tampered-out-${tc.name}.json`);
    writeFileSync(tamperedRetryFile, JSON.stringify(tamperedDoc));
    let tamperedCalls = 0;
    const tamperedCode = await runCli(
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from',
        tamperedRetryFile,
        '--out',
        tamperedOutFile,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => {
          tamperedCalls++;
          throw new Error('Must not send any packet for tampered retry file');
        },
      },
    );
    assert.equal(tamperedCode, 2, `${tc.name} must return exit 2`);
    assert.equal(tamperedCalls, 0);
    assert.equal(existsSync(tamperedOutFile), false);
  }

  // exit 1: failed (0 completed parts, HTTP 500) -> no --out written.
  const outFail = join(cwd, 'fail.json');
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
        singlePlan.planId,
        '--confirm-execution',
        makeExecutionKey(singlePlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outFail,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => new Response('err', { status: 500 }),
      },
    ),
    1,
  );
  assert.equal(existsSync(outFail), false);

  // 4a: Abort before send -> exit 6, 0 calls, no --out.
  const acBefore = new AbortController();
  acBefore.abort();
  const outAbortBefore = join(cwd, 'abort-before.json');
  let abBeforeCalls = 0;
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
        singlePlan.planId,
        '--confirm-execution',
        makeExecutionKey(singlePlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outAbortBefore,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        signal: acBefore.signal,
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => {
          abBeforeCalls++;
          return makeMockOpenAiResponse(singlePlan.planId, 1, 'unreachable');
        },
      },
    ),
    6,
  );
  assert.equal(abBeforeCalls, 0);
  assert.equal(existsSync(outAbortBefore), false);

  // 4b: T3.6-style abort while reading packet 1 body (runStatus='failed', deliveryStatus='aborted_in_flight') -> exit 6, no --out.
  assert.equal(
    classifyCliOutcome({
      runStatus: 'failed',
      deliveryStatus: 'aborted_in_flight',
      partOutcomes: [{ part: 1, deliveryStatus: 'aborted_in_flight' }],
    }).exitCode,
    6,
  );

  // Real subprocess SIGINT during packet 1 body read -> exit 6, no --out.
  const outSigintP1 = join(cwd, 'sigint-p1.json');
  const bodyAbortImport =
    'data:text/javascript,' +
    encodeURIComponent(`
      globalThis.fetch = async (_url, options) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('mock timeout')), 15000);
            options?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(options.signal.reason || new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
            process.stderr.write('READY_FOR_SIGINT\\n');
          }),
      });
    `);
  const sigintCode = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        bodyAbortImport,
        CLI_BIN,
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        singlePlan.planId,
        '--confirm-execution',
        makeExecutionKey(singlePlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outSigintP1,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let sent = false;
    child.stderr.on('data', (chunk) => {
      if (!sent && chunk.toString('utf8').includes('READY_FOR_SIGINT')) {
        sent = true;
        process.kill(child.pid, 'SIGINT');
      }
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise(code));
  });
  assert.equal(sigintCode, 6);
  assert.equal(existsSync(outSigintP1), false);

  // 4c: Abort after packet 1 succeeds (during packet 2) -> exit 6 AND writes --out so --retry-from can finish packet 2.
  const acAfterP1 = new AbortController();
  const outAbortAfterP1 = join(cwd, 'abort-after-p1.json');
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outAbortAfterP1,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        signal: acAfterP1.signal,
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          const pkt = JSON.parse(JSON.parse(options.body).input);
          if (pkt.part === 1) return makeMockOpenAiResponse(twoPlan.planId, 1, 'P1 ok');
          acAfterP1.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      },
    ),
    6,
  );
  assert.equal(existsSync(outAbortAfterP1), true);
  assert.deepEqual(JSON.parse(readFileSync(outAbortAfterP1, 'utf8')).ai.completedParts, [1]);

  let resumeCalls = 0;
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from',
        outAbortAfterP1,
        '--out',
        join(cwd, 'resumed-after-p1.json'),
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          resumeCalls++;
          const pkt = JSON.parse(JSON.parse(options.body).input);
          assert.equal(pkt.part, 2);
          return makeMockOpenAiResponse(twoPlan.planId, 2, 'P2 ok');
        },
      },
    ),
    0,
  );
  assert.equal(resumeCalls, 1);

  // 4d-1: Mid-run HEAD change (revoked_mid_run) after packet 1 -> exit 6, NO --out written.
  const outRevoked = join(cwd, 'revoked.json');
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
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outRevoked,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          const pkt = JSON.parse(JSON.parse(options.body).input);
          if (pkt.part === 1) {
            writeFileSync(join(cwd, 'b.ts'), 'export function fnB() { return 999; }\n');
            gitExec(cwd, 'add', 'b.ts');
            gitExec(cwd, 'commit', '-qm', 'revoke mid-run');
            return makeMockOpenAiResponse(twoPlan.planId, 1, 'P1 before revoke');
          }
          throw new Error('Should not send packet 2 after revocation');
        },
      },
    ),
    6,
  );
  assert.equal(existsSync(outRevoked), false);

  // 4d-2: liveStateUnavailable (task file removed mid-run) -> exit 6, NO --out written.
  const ioLivePreview = createMemoryIO();
  await runCli(['--repo', cwd, '--task', taskFile, '--max-packet-chars', '420', '--preview-ai'], {
    cwd,
    env: cleanNoKeyEnv(),
    stdout: ioLivePreview.stdout,
    stderr: ioLivePreview.stderr,
  });
  const liveTwoPlan = JSON.parse(ioLivePreview.getOut());
  const outLiveUnavail = join(cwd, 'live-unavail.json');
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
        liveTwoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(liveTwoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        outLiveUnavail,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          const pkt = JSON.parse(JSON.parse(options.body).input);
          if (pkt.part === 1) {
            unlinkSync(taskFile);
            return makeMockOpenAiResponse(liveTwoPlan.planId, 1, 'P1 before task deleted');
          }
          throw new Error('Should not send packet 2 when live state unavailable');
        },
      },
    ),
    6,
  );
  assert.equal(existsSync(outLiveUnavail), false);

  // 4d-3: --retry-from rejects revoked/blocked/unavailable and corrupt/incomplete reports with exit 2 and 0 calls.
  writeFileSync(taskFile, '[REQ-01] Check fnA and fnB\n');
  const validP1 = {
    part: 1,
    total: 1,
    planId: liveTwoPlan.planId,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    packetHash: 'sha256:0123456789abcdef',
    deliveryStatus: 'completed_valid',
    summary: 'ok',
    impact: 'ok',
    issues: [],
  };
  const corruptRetryPayloads = [
    {
      name: 'revokedMidRun',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'ready',
        revokedMidRun: true,
        partOutcomes: [validP1],
      },
    },
    {
      name: 'liveStateUnavailable',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'ready',
        liveStateUnavailable: true,
        partOutcomes: [validP1],
      },
    },
    {
      name: 'blockedBeforeNetwork',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'blocked',
        runStatus: 'blocked',
        blockedBeforeNetwork: true,
        partOutcomes: [validP1],
      },
    },
    {
      name: 'missingPlanStatusAndProviderModel',
      ai: {
        planId: liveTwoPlan.planId,
        partOutcomes: [{ part: 1, deliveryStatus: 'completed_valid' }],
      },
    },
    {
      name: 'nullPartOutcome',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'ready',
        partOutcomes: [null],
      },
    },
    {
      name: 'duplicatePartNumbers',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'ready',
        partOutcomes: [
          { ...validP1, part: 1, total: 2 },
          { ...validP1, part: 1, total: 2 },
        ],
      },
    },
    {
      name: 'completedValidMissingPacketHash',
      ai: {
        planId: liveTwoPlan.planId,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        planStatus: 'ready',
        partOutcomes: [{ ...validP1, packetHash: '' }],
      },
    },
  ];
  for (const payload of corruptRetryPayloads) {
    const badRetryFile = join(cwd, `bad-retry-${payload.name}.json`);
    const badOutPath = join(cwd, `never-written-${payload.name}.json`);
    writeFileSync(badRetryFile, JSON.stringify({ ai: payload.ai }));
    let calls = 0;
    const code = await runCli(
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
        liveTwoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(liveTwoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from',
        badRetryFile,
        '--out',
        badOutPath,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => {
          calls++;
          throw new Error('Must not call network');
        },
      },
    );
    assert.equal(code, 2, `corrupt retry ${payload.name} should exit 2`);
    assert.equal(calls, 0);
    assert.equal(existsSync(badOutPath), false);
  }
});

test('Review P1-2 & TC3: stderr never leaks malformed JSON content or env secrets in skipped filenames; --selection + HEAD/task/selection invalidation on send & retry', async (t) => {
  const fakeEnvSecret = 'fake-env-val-7391';
  const cwd = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 1; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 2; }\n`,
      [`skip-${fakeEnvSecret}.sql`]: 'SELECT 1;\n',
    },
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 10; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 20; }\n`,
      [`skip-${fakeEnvSecret}.sql`]: 'SELECT 2;\n',
    },
  );
  const taskFile = join(cwd, 'task.md');
  const initialTask = '[REQ-01] Check fnA and fnB\n';
  writeFileSync(taskFile, initialTask);

  const selectionFile = join(cwd, 'selection.json');
  const initialSelection = JSON.stringify({ changedPaths: ['a.ts', 'b.ts'], excludedPaths: [] });
  writeFileSync(selectionFile, initialSelection);

  // P1-2a: Malformed --selection and --retry-from JSON with custom canary marker must NOT leak content into stderr.
  const privateMarker = 'CUSTOM_PRIVATE_SOURCE_MARKER_948271';
  const brokenSelection = join(cwd, 'broken-selection.json');
  writeFileSync(brokenSelection, `{"secret":"${privateMarker}"`);
  let netCalls = 0;
  const noNet = async () => {
    netCalls++;
    throw new Error('Network must not be called');
  };
  const ioBadSel = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--selection', brokenSelection, '--preview-ai'], {
      cwd,
      env: cleanNoKeyEnv(),
      stdout: ioBadSel.stdout,
      stderr: ioBadSel.stderr,
      fetcher: noNet,
    }),
    2,
  );
  assert.equal(ioBadSel.getErr().includes(privateMarker), false);
  assert.equal(netCalls, 0);

  const brokenRetry = join(cwd, 'broken-retry.json');
  writeFileSync(brokenRetry, `{${privateMarker}: true`);
  const ioBadRetry = createMemoryIO();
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
        '--retry-from',
        brokenRetry,
        '--out',
        join(cwd, 'no-bad-retry.json'),
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: ioBadRetry.stdout,
        stderr: ioBadRetry.stderr,
        fetcher: noNet,
      },
    ),
    2,
  );
  assert.equal(ioBadRetry.getErr().includes(privateMarker), false);
  assert.equal(netCalls, 0);

  // P1-2b: Skipped filename containing fake env secret value is redacted in stderr Outside analysis warning.
  const ioSkipWarn = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd, '--task', taskFile, '--out', join(cwd, 'non-ai.json')], {
      cwd,
      env: cleanNoKeyEnv({ CUSTOM_FAKE_KEY: fakeEnvSecret }),
      stdout: ioSkipWarn.stdout,
      stderr: ioSkipWarn.stderr,
    }),
    0,
  );
  assert.equal(ioSkipWarn.getErr().includes(fakeEnvSecret), false);
  assert.match(ioSkipWarn.getErr(), /Outside analysis:.*\[REDACTED\]/);

  // TC3: Preview with --selection, build valid partial report (exit 5), then mutate selection/task/HEAD.
  const ioPrev = createMemoryIO();
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--selection',
        selectionFile,
        '--max-packet-chars',
        '420',
        '--preview-ai',
      ],
      { cwd, env: cleanNoKeyEnv(), stdout: ioPrev.stdout, stderr: ioPrev.stderr, fetcher: noNet },
    ),
    0,
  );
  const twoPlan = JSON.parse(ioPrev.getOut());
  assert.equal(twoPlan.packets.length, 2);

  const partialPath = join(cwd, 'partial-tc3.json');
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--selection',
        selectionFile,
        '--max-packet-chars',
        '420',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--out',
        partialPath,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, options) => {
          const pkt = JSON.parse(JSON.parse(options.body).input);
          if (pkt.part === 2) return new Response('err', { status: 500 });
          return makeMockOpenAiResponse(twoPlan.planId, 1, 'P1 valid');
        },
      },
    ),
    5,
  );

  const assertBlockedSendAndRetry = async (label) => {
    for (const mode of ['send', 'retry']) {
      const freshOut = join(cwd, `blocked-${label}-${mode}.json`);
      const args = [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--selection',
        selectionFile,
        '--max-packet-chars',
        '420',
        '--ai',
        'openai',
        '--model',
        'gpt-5.4-mini',
        '--confirm-plan',
        twoPlan.planId,
        '--confirm-execution',
        makeExecutionKey(twoPlan.planId, 'openai', 'gpt-5.4-mini'),
        ...(mode === 'retry' ? ['--retry-from', partialPath] : []),
        '--out',
        freshOut,
      ];
      const code = await runCli(args, {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: noNet,
      });
      assert.equal(code, 3, `${label} (${mode}) must block with exit 3`);
      assert.equal(netCalls, 0);
      assert.equal(existsSync(freshOut), false);
    }
  };

  // Mutation 1: selection.json changed -> restore
  writeFileSync(selectionFile, JSON.stringify({ changedPaths: ['a.ts'], excludedPaths: [] }));
  await assertBlockedSendAndRetry('selection-changed');
  writeFileSync(selectionFile, initialSelection);

  // Mutation 2: task.md changed -> restore
  writeFileSync(taskFile, '[REQ-01] Updated task requirement\n');
  await assertBlockedSendAndRetry('task-changed');
  writeFileSync(taskFile, initialTask);

  // Mutation 3: HEAD changed
  writeFileSync(
    join(cwd, 'a.ts'),
    `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 11; }\n`,
  );
  gitExec(cwd, 'add', 'a.ts');
  gitExec(cwd, 'commit', '-qm', 'head changed for tc3');
  await assertBlockedSendAndRetry('head-changed');

  // Mid-run deselection via --selection between packet 1 and packet 2 -> 1 call, exit 6, no --out written.
  const ioMidPrev = createMemoryIO();
  assert.equal(
    await runCli(
      [
        '--repo',
        cwd,
        '--task',
        taskFile,
        '--selection',
        selectionFile,
        '--max-packet-chars',
        '420',
        '--preview-ai',
      ],
      { cwd, env: cleanNoKeyEnv(), stdout: ioMidPrev.stdout, stderr: ioMidPrev.stderr, fetcher: noNet },
    ),
    0,
  );
  const midPlan = JSON.parse(ioMidPrev.getOut());
  assert.equal(midPlan.packets.length, 2);

  const midOut = join(cwd, 'midrun-deselect.json');
  let midCalls = 0;
  const midCode = await runCli(
    [
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--selection',
      selectionFile,
      '--max-packet-chars',
      '420',
      '--ai',
      'openai',
      '--model',
      'gpt-5.4-mini',
      '--confirm-plan',
      midPlan.planId,
      '--confirm-execution',
      makeExecutionKey(midPlan.planId, 'openai', 'gpt-5.4-mini'),
      '--out',
      midOut,
    ],
    {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
      stdout: createMemoryIO().stdout,
      stderr: createMemoryIO().stderr,
      fetcher: async (_url, options) => {
        midCalls++;
        const pkt = JSON.parse(JSON.parse(options.body).input);
        assert.equal(pkt.part, 1);
        writeFileSync(selectionFile, JSON.stringify({ changedPaths: ['a.ts'], excludedPaths: [] }));
        return makeMockOpenAiResponse(midPlan.planId, 1, 'P1 before mid-run deselection');
      },
    },
  );
  assert.equal(midCalls, 1);
  assert.equal(midCode, 6);
  assert.equal(existsSync(midOut), false);
});

test('Helpers: parseApproveContextSpec & sanitizeCliText', () => {
  assert.deepEqual(parseApproveContextSpec('billing.ts::renewPlan#current:L2-L5'), {
    raw: 'billing.ts::renewPlan#current:L2-L5',
    nodeId: 'billing.ts::renewPlan',
    side: 'current',
    span: { startLine: 2, endLine: 5 },
  });
  assert.deepEqual(parseApproveContextSpec('billing.ts::renewPlan#old'), {
    raw: 'billing.ts::renewPlan#old',
    nodeId: 'billing.ts::renewPlan',
    side: 'old',
    span: null,
  });
  const redacted = sanitizeCliText('err sk-abc12345 AIzaSyD12345 Bearer tok_xyz MY_CANARY_KEY=val_secret', {
    CUSTOM_TOKEN: 'val_secret',
  });
  assert.ok(!redacted.includes('sk-abc12345'));
  assert.ok(!redacted.includes('AIzaSyD12345'));
  assert.ok(!redacted.includes('tok_xyz'));
  assert.ok(!redacted.includes('val_secret'));
});

test('DF-509 CLI · no leaks of excluded dir/file/symbol/barrel/skipped in JSON, HTML (raw & decoded), stderr across non-AI and AI runs, plus control retry', async (t) => {
  const exclDir = 'vaultdir_cli_509';
  const exclFile = 'hiddenfile_cli_509.ts';
  const exclBarrel = 'secretbarrel_cli_509.ts';
  const exclSymbol = 'hiddenSymbolCli509';
  const exclSkipped = 'skipped_cli_509.sql';
  const tokens = [exclDir, exclFile, exclBarrel, exclSymbol, exclSkipped];
  const assertClean = (text, label) => {
    for (const tok of tokens) {
      assert.equal(String(text).includes(tok), false, `${label} leaked ${tok}`);
    }
  };
  const decodeModel = (html) => {
    const m = html.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'missing embedded model script');
    return m[1].replace(/\\u003c/g, '<');
  };

  const cwd = makeTempRepo(
    t,
    {
      'pricing.ts': 'export function calculateTotal(x: number) { return Math.round(x * 100) / 100; }\n',
      'billing.ts': "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) { return calculateTotal(x); }\n",
      [`${exclDir}/${exclBarrel}`]: "export { calculateTotal } from '../pricing';\n",
      'caller.ts': `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`,
      [`${exclDir}/${exclFile}`]: `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => calculateTotal(10);\n`,
      [`${exclDir}/${exclSkipped}`]: 'SELECT 1;\n',
    },
    {
      'pricing.ts': 'export function calculateTotal(x: number) { return x * 1.08; }\n',
      'billing.ts': "import { calculateTotal } from './pricing';\nexport function renewPlan(x: number) { return calculateTotal(x); }\n",
      [`${exclDir}/${exclBarrel}`]: "export { calculateTotal } from '../pricing';\n",
      'caller.ts': `import { calculateTotal } from './${exclDir}/${exclBarrel.replace('.ts', '')}';\nexport function callViaBarrel(x: number) { return calculateTotal(x); }\n`,
      [`${exclDir}/${exclFile}`]: `import { calculateTotal } from '../pricing';\nexport const ${exclSymbol} = () => calculateTotal(20);\n`,
      [`${exclDir}/${exclSkipped}`]: 'SELECT 2;\n',
    },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Check calculateTotal rounding.\n');
  const selFile = join(cwd, 'selection.json');
  writeFileSync(selFile, JSON.stringify({ excludedPaths: [`${exclDir}/`] }));

  // 1) Non-AI with --exclude and with --selection
  for (const [label, extraArgs] of [
    ['excludeFlag', ['--exclude', `${exclDir}/`]],
    ['selectionFile', ['--selection', selFile]],
  ]) {
    const outJson = join(cwd, `no-ai-${label}.json`);
    const outHtml = join(cwd, `no-ai-${label}.html`);
    const io = createMemoryIO();
    assert.equal(
      await runCli(['--repo', cwd, '--task', taskFile, ...extraArgs, '--out', outJson], {
        cwd,
        env: cleanNoKeyEnv(),
        stdout: io.stdout,
        stderr: io.stderr,
      }),
      0,
    );
    assert.equal(
      await runCli(['--repo', cwd, '--task', taskFile, ...extraArgs, '--out', outHtml], {
        cwd,
        env: cleanNoKeyEnv(),
        stdout: io.stdout,
        stderr: io.stderr,
      }),
      0,
    );
    const rawJson = readFileSync(outJson, 'utf8');
    const rawHtml = readFileSync(outHtml, 'utf8');
    const decoded = decodeModel(rawHtml);
    assertClean(rawJson, `noAi.${label}.json`);
    assertClean(rawHtml, `noAi.${label}.htmlRaw`);
    assertClean(decoded, `noAi.${label}.htmlDecoded`);
    assertClean(io.getOut(), `noAi.${label}.stdout`);
    assertClean(io.getErr(), `noAi.${label}.stderr`);

    const imp = importSession(rawJson);
    assert.equal(imp.mode, 'readOnlyHistory');
    assert.equal(imp.retryReusable, false);
    const nav = resolveCitationTarget(imp.model, {
      path: 'pricing.ts',
      side: 'current',
      line: 1,
      quote: 'export function calculateTotal(x: number) { return x * 1.08; }',
    });
    assert.equal(nav.ok, true);
    const rows = checklist(imp.model, imp.review.task);
    assert.equal(assess(imp.model, rows, imp.review).status, 'review');
  }

  // 2) With --ai (mock fetcher, 0 real calls) + --exclude: zero leaks, readOnlyHistory, --retry-from rejected (exit 2)
  const ioPrev = createMemoryIO();
  assert.equal(
    await runCli(
      ['--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`, '--preview-ai', '--format', 'json'],
      { cwd, env: cleanNoKeyEnv(), stdout: ioPrev.stdout, stderr: ioPrev.stderr },
    ),
    0,
  );
  const exclPlan = JSON.parse(ioPrev.getOut());
  const aiJson = join(cwd, 'with-ai-excl.json');
  const aiHtml = join(cwd, 'with-ai-excl.html');
  const ioAi = createMemoryIO();
  const mockOk = async (_url, opts) => {
    const pkt = JSON.parse(JSON.parse(opts.body).input);
    return makeMockOpenAiResponse(exclPlan.planId, pkt.part, 'checked');
  };
  assert.equal(
    await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`,
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', exclPlan.planId, '--confirm-execution', makeExecutionKey(exclPlan.planId, 'openai', 'gpt-5.4-mini'), '--out', aiJson,
      ],
      { cwd, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioAi.stdout, stderr: ioAi.stderr, fetcher: mockOk },
    ),
    4,
  );
  assert.equal(
    await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`,
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', exclPlan.planId, '--confirm-execution', makeExecutionKey(exclPlan.planId, 'openai', 'gpt-5.4-mini'), '--out', aiHtml,
      ],
      { cwd, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioAi.stdout, stderr: ioAi.stderr, fetcher: mockOk },
    ),
    4,
  );
  const aiJsonRaw = readFileSync(aiJson, 'utf8');
  const aiHtmlRaw = readFileSync(aiHtml, 'utf8');
  assertClean(aiJsonRaw, 'ai.json');
  assertClean(aiHtmlRaw, 'ai.htmlRaw');
  assertClean(decodeModel(aiHtmlRaw), 'ai.htmlDecoded');
  assertClean(ioAi.getErr(), 'ai.stderr');
  const impAi = importSession(aiJsonRaw);
  assert.equal(impAi.mode, 'readOnlyHistory');
  assert.equal(impAi.retryReusable, false);
  let blockedRetryCalls = 0;
  assert.equal(
    await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`,
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', exclPlan.planId, '--confirm-execution', makeExecutionKey(exclPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from', aiJson, '--out', join(cwd, 'no-retry-excl.json'),
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async () => {
          blockedRetryCalls++;
          throw new Error('Must not call');
        },
      },
    ),
    2,
  );
  assert.equal(blockedRetryCalls, 0);

  // 3) Control without --exclude: verified & retryReusable: true, --retry-from reuses packet 1
  const ctrlCwd = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 1; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 2; }\n`,
    },
    {
      'a.ts': `export function fnA() { const p = '${'a'.repeat(30)}'; return p.length + 10; }\n`,
      'b.ts': `export function fnB() { const p = '${'b'.repeat(30)}'; return p.length + 20; }\n`,
    },
  );
  const ctrlTask = join(ctrlCwd, 'task.md');
  writeFileSync(ctrlTask, 'Check fnA and fnB.\n');
  const ioCtrlPrev = createMemoryIO();
  assert.equal(
    await runCli(
      ['--repo', ctrlCwd, '--task', ctrlTask, '--max-packet-chars', '420', '--preview-ai', '--format', 'json'],
      { cwd: ctrlCwd, env: cleanNoKeyEnv(), stdout: ioCtrlPrev.stdout, stderr: ioCtrlPrev.stderr },
    ),
    0,
  );
  const ctrlPlan = JSON.parse(ioCtrlPrev.getOut());
  assert.equal(ctrlPlan.packets.length, 2);
  const ctrlPartial = join(ctrlCwd, 'ctrl-partial.json');
  assert.equal(
    await runCli(
      [
        '--repo', ctrlCwd, '--task', ctrlTask, '--max-packet-chars', '420',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', ctrlPlan.planId, '--confirm-execution', makeExecutionKey(ctrlPlan.planId, 'openai', 'gpt-5.4-mini'), '--out', ctrlPartial,
      ],
      {
        cwd: ctrlCwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, opts) => {
          const pkt = JSON.parse(JSON.parse(opts.body).input);
          if (pkt.part === 2) return new Response('err', { status: 500 });
          return makeMockOpenAiResponse(ctrlPlan.planId, 1, 'part1 ok');
        },
      },
    ),
    5,
  );
  const impCtrl = importSession(readFileSync(ctrlPartial, 'utf8'));
  assert.equal(impCtrl.mode, 'verified');
  assert.equal(impCtrl.retryReusable, true);
  let retrySentParts = [];
  const ctrlDone = join(ctrlCwd, 'ctrl-done.json');
  assert.equal(
    await runCli(
      [
        '--repo', ctrlCwd, '--task', ctrlTask, '--max-packet-chars', '420',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', ctrlPlan.planId, '--confirm-execution', makeExecutionKey(ctrlPlan.planId, 'openai', 'gpt-5.4-mini'),
        '--retry-from', ctrlPartial, '--out', ctrlDone,
      ],
      {
        cwd: ctrlCwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: createMemoryIO().stdout,
        stderr: createMemoryIO().stderr,
        fetcher: async (_url, opts) => {
          const pkt = JSON.parse(JSON.parse(opts.body).input);
          retrySentParts.push(pkt.part);
          return makeMockOpenAiResponse(ctrlPlan.planId, pkt.part, 'part2 ok');
        },
      },
    ),
    0,
  );
  assert.deepEqual(retrySentParts, [2]);
});

test('DF-509 review 1 & 2 · CLI applies safe error policy on Packet 1 failure (stderr) and partial failure (JSON/HTML/stderr)', async (t) => {
  const exclDir = 'vaultdir_cli_err_509';
  const exclFile = 'hiddenfile_cli_err_509.ts';
  const exclSym = 'hiddenSymbolCliErr509';
  const exclPath = `${exclDir}/${exclFile}`;
  const exclNodeId = `${exclPath}::${exclSym}`;
  const tokens = [exclDir, exclFile, exclSym, exclNodeId];
  const assertClean = (text, label) => {
    for (const tok of tokens) {
      assert.equal(String(text).includes(tok), false, `${label} leaked ${tok}`);
    }
  };
  const decodeModel = (html) => {
    const m = html.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'missing embedded model script');
    return m[1].replace(/\\u003c/g, '<');
  };

  // --- Review 2: Packet 1 fails immediately (0 completed parts, exit 1, no --out written) ---
  const cwd1 = makeTempRepo(
    t,
    { 'a.ts': 'export function fnA() { return 1; }\n', [exclPath]: `export function ${exclSym}() { return 1; }\n` },
    { 'a.ts': 'export function fnA() { return 2; }\n', [exclPath]: `export function ${exclSym}() { return 2; }\n` },
  );
  const task1 = join(cwd1, 'task.md');
  writeFileSync(task1, 'Check fnA.\n');
  const ioPrev1 = createMemoryIO();
  assert.equal(
    await runCli(['--repo', cwd1, '--task', task1, '--exclude', `${exclDir}/`, '--preview-ai', '--format', 'json'], {
      cwd: cwd1,
      env: cleanNoKeyEnv(),
      stdout: ioPrev1.stdout,
      stderr: ioPrev1.stderr,
    }),
    0,
  );
  const plan1 = JSON.parse(ioPrev1.getOut());
  const outFail = join(cwd1, 'fail.json');
  const ioFail = createMemoryIO();
  const exitCode1 = await runCli(
    [
      '--repo', cwd1, '--task', task1, '--exclude', `${exclDir}/`,
      '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan1.planId, '--confirm-execution', makeExecutionKey(plan1.planId, 'openai', 'gpt-5.4-mini'), '--out', outFail,
    ],
    {
      cwd: cwd1,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
      stdout: ioFail.stdout,
      stderr: ioFail.stderr,
      transport: async () => {
        const e = new Error(`Crash on ${exclFile} symbol ${exclSym} node ${exclNodeId}`);
        e.code = 'http_500';
        e.deliveryStatus = 'sent_no_valid_result';
        throw e;
      },
    },
  );
  assert.equal(exitCode1, 1);
  assert.equal(existsSync(outFail), false);
  assertClean(ioFail.getErr(), 'packet1Fail.stderr');
  assert.match(ioFail.getErr(), /http_500/);

  // --- Review 1 via CLI: Packet 1 succeeds, Packet 2 fails with bare file/symbol/nodeId (exit 5) ---
  const cwd2 = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`,
      [exclPath]: `export function ${exclSym}() { return 1; }\n`,
    },
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`,
      [exclPath]: `export function ${exclSym}() { return 2; }\n`,
    },
  );
  const task2 = join(cwd2, 'task.md');
  writeFileSync(task2, 'Check fnA and fnB.\n');
  const ioPrev2 = createMemoryIO();
  assert.equal(
    await runCli(
      ['--repo', cwd2, '--task', task2, '--exclude', `${exclDir}/`, '--max-packet-chars', '440', '--preview-ai', '--format', 'json'],
      { cwd: cwd2, env: cleanNoKeyEnv(), stdout: ioPrev2.stdout, stderr: ioPrev2.stderr },
    ),
    0,
  );
  const plan2 = JSON.parse(ioPrev2.getOut());
  assert.equal(plan2.packets.length, 2);
  const outPartJson = join(cwd2, 'partial.json');
  const outPartHtml = join(cwd2, 'partial.html');
  const ioPart = createMemoryIO();
  const mockPartial = async (_p, _m, pkt) => {
    if (pkt.part === 2) {
      const e = new Error(`Failed reading ${exclFile} symbol ${exclSym} node ${exclNodeId}`);
      e.code = 'provider_502';
      e.deliveryStatus = 'sent_no_valid_result';
      throw e;
    }
    return JSON.stringify({ planId: plan2.planId, part: pkt.part, summary: 'p1 ok', impact: 'none', findings: [] });
  };
  assert.equal(
    await runCli(
      [
        '--repo', cwd2, '--task', task2, '--exclude', `${exclDir}/`, '--max-packet-chars', '440',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan2.planId, '--confirm-execution', makeExecutionKey(plan2.planId, 'openai', 'gpt-5.4-mini'), '--out', outPartJson,
      ],
      { cwd: cwd2, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioPart.stdout, stderr: ioPart.stderr, transport: mockPartial },
    ),
    5,
  );
  assert.equal(
    await runCli(
      [
        '--repo', cwd2, '--task', task2, '--exclude', `${exclDir}/`, '--max-packet-chars', '440',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan2.planId, '--confirm-execution', makeExecutionKey(plan2.planId, 'openai', 'gpt-5.4-mini'), '--out', outPartHtml,
      ],
      { cwd: cwd2, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioPart.stdout, stderr: ioPart.stderr, transport: mockPartial },
    ),
    5,
  );
  const partJsonRaw = readFileSync(outPartJson, 'utf8');
  const partHtmlRaw = readFileSync(outPartHtml, 'utf8');
  assertClean(partJsonRaw, 'partial.json');
  assertClean(partHtmlRaw, 'partial.htmlRaw');
  assertClean(decodeModel(partHtmlRaw), 'partial.htmlDecoded');
  assertClean(ioPart.getErr(), 'partial.stderr');
  const parsedPart = JSON.parse(partJsonRaw);
  assert.equal(parsedPart.ai.runStatus, 'partial');
  assert.deepEqual(parsedPart.ai.completedParts, [1]);
  assert.deepEqual(parsedPart.ai.failedParts, [2]);
  assert.equal(parsedPart.ai.partOutcomes[1].errorCode, 'provider_502');
  assert.match(parsedPart.ai.partOutcomes[1].error, /provider_502/);
});

test('DF-509 allowlist CLI · custom err.code holding excluded filename or symbol with benign message is sanitized across stderr/JSON/HTML/re-export', async (t) => {
  const exclDir = 'vaultdir_cli_code_509';
  const exclFile = 'hiddenfile_cli_code_509.ts';
  const exclSym = 'hiddenSymbolCliCode509';
  const exclPath = `${exclDir}/${exclFile}`;
  const tokens = [exclDir, exclFile, exclSym];
  const assertClean = (text, label) => {
    const s = typeof text === 'string' ? text : JSON.stringify(text);
    for (const tok of tokens) {
      assert.equal(s.includes(tok), false, `${label} leaked ${tok}`);
    }
  };
  const decodeModel = (html) => {
    const m = html.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'missing embedded model script');
    return m[1].replace(/\\u003c/g, '<');
  };

  const cwd = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`,
      [exclPath]: `export function ${exclSym}() { return 1; }\n`,
    },
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`,
      [exclPath]: `export function ${exclSym}() { return 2; }\n`,
    },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Check fnA and fnB.\n');
  const ioPrev = createMemoryIO();
  assert.equal(
    await runCli(
      ['--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`, '--max-packet-chars', '440', '--preview-ai', '--format', 'json'],
      { cwd, env: cleanNoKeyEnv(), stdout: ioPrev.stdout, stderr: ioPrev.stderr },
    ),
    0,
  );
  const plan = JSON.parse(ioPrev.getOut());
  assert.equal(plan.packets.length, 2);

  // Packet 1 failure with benign message and bad err.code (both symbol and filename)
  for (const [label, badCode] of [
    ['symbol', exclSym],
    ['filename', exclFile],
  ]) {
    const outFail = join(cwd, `fail-code-${label}.json`);
    const ioFail = createMemoryIO();
    const exitCode = await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`, '--max-packet-chars', '440',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan.planId, '--confirm-execution', makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'), '--out', outFail,
      ],
      {
        cwd,
        env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }),
        stdout: ioFail.stdout,
        stderr: ioFail.stderr,
        transport: async () => {
          const e = new Error('Transport failed');
          e.code = badCode;
          e.deliveryStatus = 'sent_no_valid_result';
          throw e;
        },
      },
    );
    assert.equal(exitCode, 1);
    assert.equal(existsSync(outFail), false);
    assertClean(ioFail.getErr(), `packet1Code(${label}).stderr`);
    assert.match(ioFail.getErr(), /codes=provider_error/);
  }

  // Partial failure with benign message and bad err.code=symbol -> JSON, HTML raw/decoded, stderr, and importSession
  const outPartJson = join(cwd, 'part-code.json');
  const outPartHtml = join(cwd, 'part-code.html');
  const ioPart = createMemoryIO();
  const mockPartial = async (_p, _m, pkt) => {
    if (pkt.part === 2) {
      const e = new Error('Upstream failed');
      e.code = exclSym;
      e.deliveryStatus = 'sent_no_valid_result';
      throw e;
    }
    return JSON.stringify({ planId: plan.planId, part: pkt.part, summary: 'p1 ok', impact: 'none', findings: [] });
  };
  assert.equal(
    await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`, '--max-packet-chars', '440',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan.planId, '--confirm-execution', makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'), '--out', outPartJson,
      ],
      { cwd, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioPart.stdout, stderr: ioPart.stderr, transport: mockPartial },
    ),
    5,
  );
  assert.equal(
    await runCli(
      [
        '--repo', cwd, '--task', taskFile, '--exclude', `${exclDir}/`, '--max-packet-chars', '440',
        '--ai', 'openai', '--model', 'gpt-5.4-mini', '--confirm-plan', plan.planId, '--confirm-execution', makeExecutionKey(plan.planId, 'openai', 'gpt-5.4-mini'), '--out', outPartHtml,
      ],
      { cwd, env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000' }), stdout: ioPart.stdout, stderr: ioPart.stderr, transport: mockPartial },
    ),
    5,
  );
  const rawJson = readFileSync(outPartJson, 'utf8');
  const rawHtml = readFileSync(outPartHtml, 'utf8');
  assertClean(rawJson, 'partialCode.json');
  assertClean(rawHtml, 'partialCode.htmlRaw');
  assertClean(decodeModel(rawHtml), 'partialCode.htmlDecoded');
  assertClean(ioPart.getErr(), 'partialCode.stderr');
  const parsed = JSON.parse(rawJson);
  assert.equal(parsed.ai.runStatus, 'partial');
  assert.deepEqual(parsed.ai.completedParts, [1]);
  assert.deepEqual(parsed.ai.failedParts, [2]);
  assert.equal(parsed.ai.partOutcomes[1].errorCode, 'provider_error');
  assert.equal(parsed.ai.sentDisclosure[1].errorCode, 'provider_error');
  const imp = importSession(rawJson);
  assert.equal(imp.mode, 'readOnlyHistory');
  assert.equal(imp.retryReusable, false);
});

test('DF-510 CLI · executionKey locks the confirmed provider/model for send and retry, previews stay offline', async (t) => {
  const cwd = makeTempRepo(
    t,
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 1; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 2; }\n`,
    },
    {
      'a.ts': `export function fnA() { const pad = '${'a'.repeat(40)}'; return pad.length + 10; }\n`,
      'b.ts': `export function fnB() { const pad = '${'b'.repeat(40)}'; return pad.length + 20; }\n`,
    },
  );
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Check fnA and fnB.\n');
  const scope = ['--repo', cwd, '--task', taskFile, '--max-packet-chars', '440'];
  let networkCalls = 0;
  const noNetwork = async () => {
    networkCalls++;
    throw new Error('NO_NETWORK');
  };
  const run = async (args, extra = {}) => {
    const io = createMemoryIO();
    const code = await runCli(args, {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-0000', ANTHROPIC_API_KEY: 'sk-ant-test-0000' }),
      stdout: io.stdout,
      stderr: io.stderr,
      fetcher: noNetwork,
      ...extra,
    });
    return { code, out: io.getOut(), err: io.getErr() };
  };
  const preview = async (provider, model, format = 'json') => {
    const r = await run([
      ...scope,
      ...(provider ? ['--ai', provider, '--model', model] : []),
      '--preview-ai',
      '--format',
      format,
    ]);
    assert.equal(r.code, 0, r.err);
    return format === 'json' ? JSON.parse(r.out) : r.out;
  };

  // Previews are offline and bind the key to the effective target; no target -> null key.
  const standalone = await preview(null, null);
  assert.equal(standalone.executionKey, null);
  const mini = await preview('openai', 'gpt-5.4-mini');
  const full = await preview('openai', 'gpt-5.4');
  const claude = await preview('claude', ' claude-sonnet-5-5 ');
  const anthropic = await preview('anthropic', 'claude-sonnet-5-5');
  assert.equal(mini.planId, full.planId);
  assert.equal(mini.planId, standalone.planId);
  assert.equal(mini.executionKey, makeExecutionKey(mini.planId, 'openai', 'gpt-5.4-mini'));
  assert.notEqual(mini.executionKey, full.executionKey);
  assert.notEqual(mini.executionKey, anthropic.executionKey);
  assert.equal(claude.executionKey, anthropic.executionKey);
  assert.deepEqual((await preview('openai', 'gpt-5.4-mini')).executionKey, mini.executionKey);
  const text = await preview('openai', 'gpt-5.4', 'text');
  assert.match(text, /Target: openai · gpt-5\.4\n/);
  assert.ok(text.includes(`--confirm-plan ${full.planId} --confirm-execution ${full.executionKey}`));
  const overBudget = await run([
    ...scope,
    '--max-requests',
    '1',
    '--ai',
    'openai',
    '--model',
    'gpt-5.4-mini',
    '--preview-ai',
  ]);
  assert.equal(overBudget.code, 3);
  assert.equal(JSON.parse(overBudget.out).executionKey, null);
  assert.equal(networkCalls, 0);

  // --confirm-execution is a send-time flag: it needs --ai/--model like --confirm-plan.
  const noAi = await run([...scope, '--confirm-execution', mini.executionKey]);
  assert.equal(noAi.code, 2);
  assert.equal(networkCalls, 0);

  // Send flow: stale/missing keys are blocked with 0 calls and no report; matching keys send every packet.
  const sendArgs = (model, confirm, out) => [
    ...scope,
    '--ai',
    'openai',
    '--model',
    model,
    ...confirm,
    '--out',
    out,
  ];
  const blockedCases = [
    ['gpt-5.4', ['--confirm-plan', mini.planId, '--confirm-execution', mini.executionKey], /provider_or_model_changed/],
    ['gpt-5.4-mini', ['--confirm-plan', mini.planId], /plan_confirmation_required/],
    ['gpt-5.4-mini', [], /plan_confirmation_required/],
    ['gpt-5.4-mini', ['--confirm-plan', mini.planId, '--confirm-execution', full.executionKey], /provider_or_model_changed/],
  ];
  for (const [i, [model, confirm, reason]] of blockedCases.entries()) {
    const outPath = join(cwd, `blocked-${i}.json`);
    const r = await run(sendArgs(model, confirm, outPath));
    assert.equal(r.code, 3, `case ${i}`);
    assert.match(r.err, reason);
    assert.match(r.err, /--preview-ai --ai openai --model /);
    assert.doesNotMatch(r.err, /exec:sha256:/);
    assert.equal(existsSync(outPath), false);
  }
  assert.equal(networkCalls, 0);

  const partialOut = join(cwd, 'partial.json');
  const sentModels = [];
  const failPart2 = async (url, init) => {
    const body = JSON.parse(init.body);
    sentModels.push(body.model);
    const pkt = JSON.parse(body.input);
    if (pkt.part === 2) return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 });
    return makeMockOpenAiResponse(mini.planId, pkt.part, 'ok');
  };
  const partial = await run(
    sendArgs(
      'gpt-5.4',
      ['--confirm-plan', full.planId, '--confirm-execution', full.executionKey],
      partialOut,
    ),
    { fetcher: failPart2 },
  );
  assert.equal(partial.code, 5, partial.err);
  assert.deepEqual(sentModels, ['gpt-5.4', 'gpt-5.4']); // confirmed target only, one request per packet
  assert.deepEqual(
    JSON.parse(readFileSync(partialOut, 'utf8')).ai.partOutcomes.map((p) => p.part),
    [1, 2],
  );

  // Retry flow: wrong/missing key and a different target are blocked with 0 calls.
  const retryArgs = (model, confirm, out) => [...sendArgs(model, confirm, out), '--retry-from', partialOut];
  const retryBlocked = [
    ['gpt-5.4', ['--confirm-plan', full.planId, '--confirm-execution', mini.executionKey]],
    ['gpt-5.4', ['--confirm-plan', full.planId]],
    ['gpt-5.4-mini', ['--confirm-plan', mini.planId, '--confirm-execution', mini.executionKey]], // valid new pair, but retry cannot mix targets
  ];
  const callsBeforeRetry = sentModels.length;
  for (const [i, [model, confirm]] of retryBlocked.entries()) {
    const outPath = join(cwd, `retry-blocked-${i}.json`);
    const r = await run(retryArgs(model, confirm, outPath), { fetcher: failPart2 });
    assert.equal(r.code, 3, `retry case ${i}: ${r.err}`);
    assert.equal(existsSync(outPath), false);
  }
  assert.equal(sentModels.length, callsBeforeRetry, 'blocked retries sent nothing');

  const retryOut = join(cwd, 'retried.json');
  const retried = await run(
    retryArgs('gpt-5.4', ['--confirm-plan', full.planId, '--confirm-execution', full.executionKey], retryOut),
    {
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body);
        sentModels.push(body.model);
        return makeMockOpenAiResponse(full.planId, JSON.parse(body.input).part, 'ok');
      },
    },
  );
  assert.equal(retried.code, 0, retried.err);
  assert.deepEqual(sentModels.slice(callsBeforeRetry), ['gpt-5.4']); // only the missing part 2
  assert.equal(networkCalls, 0);

  // Corrupt retry file keeps exit 2 before any network call.
  const badRetry = join(cwd, 'bad-retry.json');
  writeFileSync(badRetry, '{}');
  const bad = await run([
    ...sendArgs('gpt-5.4', ['--confirm-plan', full.planId, '--confirm-execution', full.executionKey], join(cwd, 'bad.json')),
    '--retry-from',
    badRetry,
  ]);
  assert.equal(bad.code, 2);
  assert.equal(networkCalls, 0);
});

test('DF-513 B08.a/b · CLI narrowing guidance without excluded leak, B08.b trimmed preview/send, and stale confirmation/retry rejection', async (t) => {
  const baseFiles = {
    'pricing.ts': 'export function calc(x: number) { return x * 1.08; }\n',
    'secrets/hidden.ts': `import { calc } from './pricing';\nexport const SECRET = 'TOP_SECRET_CANARY_PATH_513';\nexport function sec(x: number) { return calc(x); }\n`,
  };
  const headFiles = {
    'pricing.ts': 'export function calc(x: number) { return x * 1.10; }\n',
    'secrets/hidden.ts': `import { calc } from './pricing';\nexport const SECRET = 'TOP_SECRET_CANARY_PATH_513';\nexport function sec(x: number) { return calc(x) + 1; }\n`,
  };
  for (let i = 1; i <= 6; i++) {
    const pad = 'x'.repeat(240);
    baseFiles[`sub/f${i}.ts`] = `import { calc } from '../pricing';\nexport function fn${i}(x: number) { const p = "${pad}"; return p ? calc(x) : ${i}; }\n`;
    headFiles[`sub/f${i}.ts`] = `import { calc } from '../pricing';\nexport function fn${i}(x: number) { const p = "${pad}"; return p ? calc(x) + ${i} : 0; }\n`;
    // Unchanged caller files eligible as Phase-1 auxiliary context for B08.b.
    const ctxContent = `import { calc } from '../pricing';\nexport function ctx${i}(x: number) { const p = "${pad}"; return p ? calc(x) : ${i}; }\n`;
    baseFiles[`ctx/c${i}.ts`] = ctxContent;
    headFiles[`ctx/c${i}.ts`] = ctxContent;
  }
  const cwd = makeTempRepo(t, baseFiles, headFiles);
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Kiểm tra ngân sách DF-513 [calc]\n');

  let networkCalls = 0;
  const noNet = async () => {
    networkCalls++;
    throw new Error('NO_NETWORK');
  };
  const run = async (args, extra = {}) => {
    const io = createMemoryIO();
    const code = await runCli(args, {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-513' }),
      stdout: io.stdout,
      stderr: io.stderr,
      fetcher: noNet,
      ...extra,
    });
    return { code, out: io.getOut(), err: io.getErr() };
  };

  // B08.a: 6 primary changed files > 5 maxRequests -> exit 3, 0 network, narrowing guidance, no excluded path leak.
  const b08aArgs = [
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--file',
    'sub/f1.ts',
    '--file',
    'sub/f2.ts',
    '--file',
    'sub/f3.ts',
    '--file',
    'sub/f4.ts',
    '--file',
    'sub/f5.ts',
    '--file',
    'sub/f6.ts',
    '--exclude',
    'secrets/hidden.ts',
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1000',
    '--max-requests',
    '5',
  ];
  const prevAText = await run([...b08aArgs, '--preview-ai', '--format', 'text']);
  assert.equal(prevAText.code, 3);
  assert.match(prevAText.out, /primary: 6/);
  assert.match(prevAText.out, /required: 6/);
  assert.match(prevAText.out, /Blocked \(B08\.a\): primary changes need 6 request\(s\)/);
  assert.match(prevAText.out, /--file sub\/f1\.ts/);
  assert.match(prevAText.out, /--dir sub/);
  assert.match(prevAText.out, /--exclude sub\/f6\.ts/);
  assert.match(prevAText.out, /--selection <file>/);
  assert.match(prevAText.out, /--max-requests 6 \(optional manual opt-in/);
  assert.doesNotMatch(prevAText.out, /TOP_SECRET_CANARY_PATH_513/);
  const hintSlice = prevAText.out.slice(prevAText.out.indexOf('Blocked (B08.a):'));
  assert.doesNotMatch(hintSlice, /secrets\/hidden\.ts/);

  const sendA = await run([...b08aArgs, '--ai', 'openai', '--model', 'gpt-5.4-mini', '--out', join(cwd, 'a.json')]);
  assert.equal(sendA.code, 3);
  assert.match(sendA.err, /reason=max_requests_exceeded/);
  assert.match(sendA.err, /primary=6 required=6 limit=5/);
  assert.match(sendA.err, /narrow by replacing --file, or using --dir, --exclude, or --selection/);
  assert.doesNotMatch(sendA.err, /secrets\/hidden\.ts/);
  assert.equal(networkCalls, 0);

  // B08.b: primary pricing.ts fits (1 <= 2), 6 approved unchanged contexts require > 2 -> preview ready with trimmed list.
  const b08bBase = [
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--file',
    'pricing.ts',
    '--exclude',
    'secrets/hidden.ts',
    '--approve-context',
    'ctx/c1.ts::ctx1#current:L2-L2',
    '--approve-context',
    'ctx/c2.ts::ctx2#current:L2-L2',
    '--approve-context',
    'ctx/c3.ts::ctx3#current:L2-L2',
    '--approve-context',
    'ctx/c4.ts::ctx4#current:L2-L2',
    '--approve-context',
    'ctx/c5.ts::ctx5#current:L2-L2',
    '--approve-context',
    'ctx/c6.ts::ctx6#current:L2-L2',
    '--max-packet-chars',
    '1100',
    '--max-payload-bytes',
    '1100',
    '--ai',
    'openai',
    '--model',
    'gpt-5.4-mini',
  ];
  const prevB2JsonRes = await run([...b08bBase, '--max-requests', '2', '--preview-ai', '--format', 'json']);
  assert.equal(prevB2JsonRes.code, 0, prevB2JsonRes.err);
  const prevB2 = JSON.parse(prevB2JsonRes.out);
  assert.equal(prevB2.planStatus, 'ready');
  assert.equal(prevB2.limits.primaryRequests, 1);
  assert.ok(prevB2.limits.requiredRequests > 2);
  assert.equal(prevB2.limits.plannedRequests, 2);
  assert.ok(prevB2.summary.snippets.blocked > 0);
  assert.deepEqual(prevB2.summary.snippets.blockedByReason, { budget_exceeded: prevB2.summary.snippets.blocked });
  assert.doesNotMatch(JSON.stringify(prevB2.packets), /TOP_SECRET_CANARY_PATH_513|secrets\/hidden\.ts/);

  const prevB2TextRes = await run([...b08bBase, '--max-requests', '2', '--preview-ai', '--format', 'text']);
  assert.equal(prevB2TextRes.code, 0);
  assert.match(prevB2TextRes.out, /Partial scope \(B08\.b\):/);
  assert.match(prevB2TextRes.out, /Trimmed auxiliary context/);
  assert.match(prevB2TextRes.out, /-> budget_exceeded/);
  assert.match(prevB2TextRes.out, /Re-measured payload: 2 request\(s\)/);
  assert.match(prevB2TextRes.out, /Preview made 0 network calls/);
  assert.equal(networkCalls, 0);

  // Confirmed B08.b run sends exact plan.packets and returns exit 4 (partial scope).
  const sentPackets = [];
  const outB2 = join(cwd, 'b2.json');
  const sendB2 = await run(
    [
      ...b08bBase,
      '--max-requests',
      '2',
      '--confirm-plan',
      prevB2.planId,
      '--confirm-execution',
      prevB2.executionKey,
      '--out',
      outB2,
    ],
    {
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body);
        const pkt = JSON.parse(body.input);
        sentPackets.push(pkt);
        return makeMockOpenAiResponse(prevB2.planId, pkt.part, 'ok');
      },
    },
  );
  assert.equal(sendB2.code, 4, sendB2.err);
  assert.deepEqual(sentPackets, prevB2.packets);

  // Changing --max-requests to 3 invalidates old confirmation and old --retry-from before network (exit 3, 0 calls).
  // Under --exclude restricted scope, CLI sanitizes unknown blockReason codes to provider_error while still emitting confirm=plan:...
  const staleSend = await run([
    ...b08bBase,
    '--max-requests',
    '3',
    '--confirm-plan',
    prevB2.planId,
    '--confirm-execution',
    prevB2.executionKey,
    '--out',
    join(cwd, 'b3-stale.json'),
  ]);
  assert.equal(staleSend.code, 3);
  assert.match(staleSend.err, /reason=(?:plan_changed_reconfirmation_required|provider_error)/);
  assert.match(staleSend.err, /next: run --preview-ai/);
  assert.doesNotMatch(staleSend.err, /secrets\/hidden\.ts/);
  // Redacted report from --exclude run is intentionally rejected for retry (exit 2, readOnlyHistory).
  const staleRetryRedacted = await run([
    ...b08bBase,
    '--max-requests',
    '3',
    '--confirm-plan',
    prevB2.planId,
    '--confirm-execution',
    prevB2.executionKey,
    '--retry-from',
    outB2,
    '--out',
    join(cwd, 'b3-retry-redacted.json'),
  ]);
  assert.equal(staleRetryRedacted.code, 2);
  assert.doesNotMatch(staleRetryRedacted.err, /secrets\/hidden\.ts/);
  // Without --exclude, confirm both stale send and stale retry reject with exit 3 & exact blockReason.
  const b08bUnrestricted = b08bBase.filter((arg, idx, arr) => arg !== '--exclude' && arr[idx - 1] !== '--exclude');
  const prevUnrestrictedRes = await run([...b08bUnrestricted, '--max-requests', '2', '--preview-ai', '--format', 'json']);
  assert.equal(prevUnrestrictedRes.code, 0);
  const prevUnrestricted = JSON.parse(prevUnrestrictedRes.out);
  const outUnrestricted = join(cwd, 'b2-unrestricted.json');
  const sendUnrestricted = await run(
    [
      ...b08bUnrestricted,
      '--max-requests',
      '2',
      '--confirm-plan',
      prevUnrestricted.planId,
      '--confirm-execution',
      prevUnrestricted.executionKey,
      '--out',
      outUnrestricted,
    ],
    {
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body);
        const pkt = JSON.parse(body.input);
        return makeMockOpenAiResponse(prevUnrestricted.planId, pkt.part, 'ok');
      },
    },
  );
  assert.equal(sendUnrestricted.code, 4);
  const staleUnrestricted = await run([
    ...b08bUnrestricted,
    '--max-requests',
    '3',
    '--confirm-plan',
    prevUnrestricted.planId,
    '--confirm-execution',
    prevUnrestricted.executionKey,
    '--out',
    join(cwd, 'b3-stale-unrestricted.json'),
  ]);
  assert.equal(staleUnrestricted.code, 3);
  assert.match(staleUnrestricted.err, /plan_changed_reconfirmation_required/);
  const staleRetryUnrestricted = await run([
    ...b08bUnrestricted,
    '--max-requests',
    '3',
    '--confirm-plan',
    prevUnrestricted.planId,
    '--confirm-execution',
    prevUnrestricted.executionKey,
    '--retry-from',
    outUnrestricted,
    '--out',
    join(cwd, 'b3-retry-unrestricted.json'),
  ]);
  assert.equal(staleRetryUnrestricted.code, 3);
  assert.match(staleRetryUnrestricted.err, /plan_changed_reconfirmation_required/);
  assert.equal(networkCalls, 0);
});

test('DF-513 review · B08.a narrowing hints safely format spaces, quotes, shell metachars, leading dashes, control chars, and narrow preview accurately', async (t) => {
  // 1. Unit checks for formatCliFlagArg.
  assert.equal(formatCliFlagArg('--file', 'sub/f1.ts'), '--file sub/f1.ts');
  assert.equal(formatCliFlagArg('--file', 'src/order total.ts'), "--file='src/order total.ts'");
  assert.equal(
    formatCliFlagArg('--file', 'src/it\'s "quoted".ts'),
    "--file='src/it'\\''s \"quoted\".ts'",
  );
  assert.equal(
    formatCliFlagArg('--file', 'src/$HOME $(echo PWN) `id`;a|b&c.ts'),
    "--file='src/$HOME $(echo PWN) `id`;a|b&c.ts'",
  );
  assert.equal(formatCliFlagArg('--file', '-lead.ts'), "--file='-lead.ts'");
  assert.equal(formatCliFlagArg('--file', '--help'), "--file='--help'");
  assert.equal(formatCliFlagArg('--dir', '~home/a.ts'), "--dir='~home/a.ts'");
  assert.equal(formatCliFlagArg('--file', 'src/bad\nname.ts'), '--file <path>');
  assert.equal(formatCliFlagArg('--file', 'src/bad\x1b[31m.ts'), '--file <path>');
  assert.equal(formatCliFlagArg('--dir', '', '<subdir>'), '--dir <subdir>');

  // 2. POSIX /bin/sh round-trip: every formatted token yields exact single literal argv without expansion.
  const parseInSh = (flagToken) => {
    const raw = execFileSync('/bin/sh', ['-c', `for a in ${flagToken}; do printf '%s\\0' "$a"; done`], {
      encoding: 'utf8',
    });
    return raw.split('\0').filter((s, idx, arr) => idx < arr.length - 1);
  };
  const unitSamples = [
    ['--file', 'src/order total.ts'],
    ['--file', 'src/it\'s "quoted".ts'],
    ['--file', 'src/$HOME $(echo PWN) `id`;a|b&c.ts'],
    ['--file', '-lead.ts'],
    ['--file', '--help'],
    ['--dir', '-sub dir'],
    ['--exclude', 'src/ex \'quoted\'.ts'],
  ];
  for (const [flag, val] of unitSamples) {
    const formatted = formatCliFlagArg(flag, val);
    const parsed = parseInSh(formatted);
    if (formatted.includes('=')) {
      assert.deepEqual(parsed, [`${flag}=${val}`], `shell round-trip for ${val}`);
    } else {
      assert.deepEqual(parsed, [flag, val], `shell round-trip for ${val}`);
    }
  }

  // 3. End-to-end Git repo with 6 special-named changed files + excluded canary file.
  const specialPaths = [
    '-lead.ts',
    '-sub dir/nested file.ts',
    'src/order total.ts',
    'src/it\'s "q".ts',
    'src/$HOME $(echo PWN);a|b.ts',
    'src/plain.ts',
  ];
  const baseFiles = {
    'secrets/hidden secret.ts': "export const SECRET = 'CANARY_HIDDEN_SPECIAL_513';\n",
  };
  const headFiles = {
    'secrets/hidden secret.ts': "export const SECRET = 'CANARY_HIDDEN_SPECIAL_513_V2';\n",
  };
  for (let i = 0; i < specialPaths.length; i++) {
    const p = specialPaths[i];
    const pad = 'x'.repeat(240);
    baseFiles[p] = `export function fn${i}() { const p = "${pad}"; return p.length + ${i}; }\n`;
    headFiles[p] = `export function fn${i}() { const p = "${pad}"; return p.length + ${i + 10}; }\n`;
  }
  const cwd = makeTempRepo(t, baseFiles, headFiles);
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Kiểm tra tên tệp đặc biệt DF-513\n');

  let networkCalls = 0;
  const noNet = async () => {
    networkCalls++;
    throw new Error('NO_NETWORK');
  };
  const run = async (args) => {
    const io = createMemoryIO();
    const code = await runCli(args, {
      cwd,
      env: cleanNoKeyEnv({ OPENAI_API_KEY: 'sk-test-513-special' }),
      stdout: io.stdout,
      stderr: io.stderr,
      fetcher: noNet,
    });
    return { code, out: io.getOut(), err: io.getErr() };
  };

  const blockedPrev = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--exclude',
    'secrets/hidden secret.ts',
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1000',
    '--max-requests',
    '5',
    '--preview-ai',
    '--format',
    'text',
  ]);
  assert.equal(blockedPrev.code, 3);
  assert.match(blockedPrev.out, /POSIX sh\/bash\/zsh quoting/);
  assert.match(blockedPrev.out, /replace any prior --file flags — adding --file accumulates instead of narrowing/);
  assert.match(blockedPrev.out, /--file='-lead\.ts'/);
  assert.match(blockedPrev.out, /--dir='-sub dir'/);
  assert.doesNotMatch(blockedPrev.out, /CANARY_HIDDEN_SPECIAL_513/);
  const hintBlock = blockedPrev.out.slice(blockedPrev.out.indexOf('Blocked (B08.a):'));
  assert.doesNotMatch(hintBlock, /secrets\/hidden secret\.ts/);
  assert.equal(networkCalls, 0);

  // Extract emitted --file and --dir hint tokens directly from preview output and run via /bin/sh tokenization.
  const fileHintLine = hintBlock.split('\n').find((l) => l.startsWith('  --file'));
  const dirHintLine = hintBlock.split('\n').find((l) => l.startsWith('  --dir'));
  assert.ok(fileHintLine && dirHintLine);
  const fileToken = fileHintLine.trim().replace(/\s+\(repeatable;.*$/, '');
  const dirToken = dirHintLine.trim().replace(/\s+\(limit both revisions.*$/, '');

  const narrowedLead = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--exclude',
    'secrets/hidden secret.ts',
    ...parseInSh(fileToken),
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1000',
    '--max-requests',
    '5',
    '--preview-ai',
    '--format',
    'json',
  ]);
  assert.equal(narrowedLead.code, 0, narrowedLead.err);
  const leadPlan = JSON.parse(narrowedLead.out);
  assert.equal(leadPlan.planStatus, 'ready');
  assert.deepEqual(leadPlan.selection.changedPaths, ['-lead.ts']);
  assert.doesNotMatch(JSON.stringify(leadPlan.packets), /CANARY_HIDDEN_SPECIAL_513|secrets\/hidden secret\.ts/);

  const narrowedDir = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--exclude',
    'secrets/hidden secret.ts',
    ...parseInSh(dirToken),
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1000',
    '--max-requests',
    '5',
    '--preview-ai',
    '--format',
    'json',
  ]);
  assert.equal(narrowedDir.code, 0, narrowedDir.err);
  const dirPlan = JSON.parse(narrowedDir.out);
  assert.equal(dirPlan.planStatus, 'ready');
  assert.deepEqual(dirPlan.selection.changedPaths, ['nested file.ts']);
  assert.doesNotMatch(JSON.stringify(dirPlan.packets), /CANARY_HIDDEN_SPECIAL_513|secrets\/hidden secret\.ts/);

  // Narrowed preview for space, quote, and shell metacharacter filenames via formatCliFlagArg + /bin/sh.
  for (const target of [
    'src/order total.ts',
    'src/it\'s "q".ts',
    'src/$HOME $(echo PWN);a|b.ts',
  ]) {
    const res = await run([
      '--repo',
      cwd,
      '--task',
      taskFile,
      '--exclude',
      'secrets/hidden secret.ts',
      ...parseInSh(formatCliFlagArg('--file', target)),
      '--max-packet-chars',
      '1000',
      '--max-payload-bytes',
      '1000',
      '--max-requests',
      '5',
      '--preview-ai',
      '--format',
      'json',
    ]);
    assert.equal(res.code, 0, `${target}: ${res.err}`);
    const plan = JSON.parse(res.out);
    assert.equal(plan.planStatus, 'ready');
    assert.deepEqual(plan.selection.changedPaths, [target]);
    assert.doesNotMatch(JSON.stringify(plan.packets), /CANARY_HIDDEN_SPECIAL_513|secrets\/hidden secret\.ts/);
  }

  // Confirm replacing vs accumulating --file flags.
  const accumulated = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    ...parseInSh(formatCliFlagArg('--file', '-lead.ts')),
    ...parseInSh(formatCliFlagArg('--file', 'src/order total.ts')),
    '--max-requests',
    '5',
    '--preview-ai',
    '--format',
    'json',
  ]);
  assert.equal(accumulated.code, 0, accumulated.err);
  assert.deepEqual(JSON.parse(accumulated.out).selection.changedPaths, ['-lead.ts', 'src/order total.ts']);

  const replaced = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    ...parseInSh(formatCliFlagArg('--file', 'src/order total.ts')),
    '--max-requests',
    '5',
    '--preview-ai',
    '--format',
    'json',
  ]);
  assert.equal(replaced.code, 0, replaced.err);
  assert.deepEqual(JSON.parse(replaced.out).selection.changedPaths, ['src/order total.ts']);

  // Blocked send stderr reflects replacing --file without leaking paths.
  const blockedSend = await run([
    '--repo',
    cwd,
    '--task',
    taskFile,
    '--exclude',
    'secrets/hidden secret.ts',
    '--max-packet-chars',
    '1000',
    '--max-payload-bytes',
    '1000',
    '--max-requests',
    '5',
    '--ai',
    'openai',
    '--model',
    'gpt-5.4-mini',
    '--out',
    join(cwd, 'blocked-special.json'),
  ]);
  assert.equal(blockedSend.code, 3);
  assert.match(blockedSend.err, /reason=max_requests_exceeded/);
  assert.match(blockedSend.err, /narrow by replacing --file/);
  assert.doesNotMatch(blockedSend.err, /secrets\/hidden secret\.ts|CANARY_HIDDEN_SPECIAL_513/);
  assert.equal(networkCalls, 0);
});
