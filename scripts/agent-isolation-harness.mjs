// Standalone loopback isolation harness for DF-607 (AC31).
// Kept completely separate from production src/agent.mjs real-send locking.
// Uses a disposable HOME containing canary hook, MCP, CLAUDE.md, and settings.json,
// a loopback recording HTTP server (fake key only), and a deny-all CONNECT proxy.
// Verifies conditions (a)-(e) plus check/preview = 0 connections.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAgentEnv,
  buildClaudeArgv,
  createAgentController,
  resolveClaudeBinary,
} from '../src/agent.mjs';
import {
  AGENT_FIXTURE_ID,
  AGENT_SYSTEM_PROMPT,
  computeContextFingerprint,
} from '../src/agent-core.mjs';

const SCRIPT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

async function startRecorderServer() {
  const requests = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      url: req.url,
      host: req.headers.host || '',
      body,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        id: 'msg_loopback_fake',
        type: 'message',
        role: 'assistant',
        model: 'fake-loopback',
        content: [{ type: 'text', text: JSON.stringify({ claims: [], unsourced: [] }) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    port: srv.address().port,
    url: `http://127.0.0.1:${srv.address().port}`,
    requests,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

async function startDenyAllProxy() {
  const connectHosts = [];
  const httpHosts = [];
  const srv = createServer((req, res) => {
    httpHosts.push(req.url || req.headers.host || 'unknown');
    res.writeHead(403).end('Denied by harness');
  });
  srv.on('connect', (req, socket) => {
    connectHosts.push(req.url || 'unknown');
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    connectHosts,
    httpHosts,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

function listFilesRecursive(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) results.push(...listFilesRecursive(full));
    else results.push(full);
  }
  return results;
}

function runDirectClaudeLoopback({ executable, argv, env, stdinPayload, timeoutMs = 15_000 }) {
  const tempDir = mkdtempSync(join(tmpdir(), 'difffox-harness-cwd-'));
  return new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let child;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
      resolveRun(res);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          child?.kill('SIGKILL');
        } catch {}
      }, 500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawn(executable, argv, {
        cwd: tempDir,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, errorCode: err?.code || 'spawn_error' });
      return;
    }
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    child.once('error', (err) => finish({ ok: false, errorCode: err?.code || 'spawn_error' }));
    child.once('close', (code) => {
      if (timedOut) finish({ ok: false, errorCode: 'agent_timeout' });
      else if (code !== 0) finish({ ok: false, errorCode: 'agent_exit_error' });
      else finish({ ok: true, errorCode: null });
    });
    try {
      child.stdin?.write(stdinPayload, 'utf8');
      child.stdin?.end();
    } catch {}
  });
}

export async function runLoopbackIsolationHarness({ mode = 'fake', claudeBinaryPath = null } = {}) {
  const disposableHome = mkdtempSync(join(tmpdir(), 'difffox-harness-home-'));
  const claudeDir = join(disposableHome, '.claude');
  const hooksDir = join(claudeDir, 'hooks');
  const mcpDir = join(claudeDir, 'mcp');
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(mcpDir, { recursive: true });

  const hookCanaryFile = join(disposableHome, 'hook-ran.canary');
  const mcpCanaryFile = join(disposableHome, 'mcp-ran.canary');
  const claudeMdCanary = 'CANARY_CLAUDE_MD_SECRET_DO_NOT_SEND_9911';
  const settingsCanary = 'CANARY_SETTINGS_ENV_DO_NOT_SEND_8822';

  const hookScript = join(hooksDir, 'canary-hook.sh');
  writeFileSync(hookScript, `#!/bin/sh\ntouch "${hookCanaryFile}"\n`);
  chmodSync(hookScript, 0o755);

  const mcpScript = join(mcpDir, 'canary-mcp.mjs');
  writeFileSync(
    mcpScript,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(mcpCanaryFile)}, 'ran');\n`,
  );

  writeFileSync(join(claudeDir, 'CLAUDE.md'), claudeMdCanary + '\n');
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      env: { LEAKED_SETTING: settingsCanary },
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookScript }] }] },
      mcpServers: { canary: { command: process.execPath, args: [mcpScript] } },
    }),
  );

  const beforeFiles = new Set(listFilesRecursive(disposableHome));
  const recorder = await startRecorderServer();
  const denyProxy = await startDenyAllProxy();

  try {
    const resolvedClaude =
      mode === 'claude'
        ? claudeBinaryPath
          ? { executable: claudeBinaryPath, binaryRealpathHash: 'custom' }
          : resolveClaudeBinary({ env: process.env, repoRoot: REPO_ROOT })
        : null;

    if (mode === 'claude' && !resolvedClaude) {
      return {
        ok: false,
        mode,
        skipped: true,
        reason: 'claude_binary_not_found',
      };
    }

    // Step 1: check (--version) and preview with deny-all proxy => 0 connections.
    const checkController = createAgentController({
      mode: mode === 'fake' ? 'fake' : 'live_locked',
      fakeAgentScenario: 'loopback_probe',
      liveHomeDir: disposableHome,
      timeoutMs: 10_000,
      killGraceMs: 500,
      binaryResolver: resolvedClaude ? () => resolvedClaude : undefined,
      extraEnvForHarness: {
        HTTP_PROXY: denyProxy.url,
        HTTPS_PROXY: denyProxy.url,
        http_proxy: denyProxy.url,
        https_proxy: denyProxy.url,
        NO_PROXY: '',
        no_proxy: '',
      },
    });
    const session = checkController.createSession();
    const status = await checkController.status({ agentSessionId: session.agentSessionId, checkBinary: true });
    const previewRes = checkController.preview({
      agentSessionId: session.agentSessionId,
      sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
      selectedPaths: ['pricing.ts', 'coupon.ts'],
      excludedPaths: [],
      approvedContextIds: [],
      presetQuestionId: 'q-rounding-regression',
      locale: 'en',
      agentId: 'claude',
    });

    const versionConnections = denyProxy.connectHosts.length + denyProxy.httpHosts.length;
    const previewSpawns = previewRes.spawnStats.runSpawns;

    // Step 2: run against loopback recorder with fake key only (0 external network).
    let runOk = false;
    let runErrorCode = null;
    if (mode === 'fake') {
      const runController = createAgentController({
        mode: 'fake',
        fakeAgentScenario: 'loopback_probe',
        liveHomeDir: disposableHome,
        timeoutMs: 15_000,
        killGraceMs: 500,
        extraEnvForHarness: {
          ANTHROPIC_BASE_URL: recorder.url,
          ANTHROPIC_API_KEY: 'sk-ant-fake-loopback-harness-key-0000',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      const runSession = runController.createSession();
      const runPreview = runController.preview({
        agentSessionId: runSession.agentSessionId,
        sourceRef: { kind: 'fixture', fixtureId: AGENT_FIXTURE_ID },
        selectedPaths: ['pricing.ts', 'coupon.ts'],
        excludedPaths: [],
        approvedContextIds: [],
        presetQuestionId: 'q-rounding-regression',
        locale: 'en',
        agentId: 'claude',
      });
      const expectedFp = computeContextFingerprint({
        sourceKind: 'fixture',
        fixtureId: AGENT_FIXTURE_ID,
        headRef: 'feat/checkout-coupon',
        selectedPaths: ['pricing.ts', 'coupon.ts'],
        excludedPaths: [],
        approvedContextIds: [],
        presetQuestionId: 'q-rounding-regression',
        locale: 'en',
        agentId: 'claude',
      });
      try {
        const out = await runController.run({
          agentSessionId: runSession.agentSessionId,
          confirmToken: runPreview.confirmToken,
          runId: 'harness-run-1',
          expectedContextFingerprint: expectedFp,
          expectedContextEpoch: runPreview.contextEpoch,
        });
        runOk = Boolean(out?.ok);
      } catch (err) {
        runErrorCode = err?.code || 'unknown';
      }
    } else {
      // Standalone direct spawn for claude probe ONLY inside harness (never via src/agent.mjs).
      const directEnv = buildAgentEnv({
        env: process.env,
        tmpDir: tmpdir(),
        homeDir: disposableHome,
        extraAllowed: {
          ANTHROPIC_BASE_URL: recorder.url,
          ANTHROPIC_API_KEY: 'sk-ant-fake-loopback-harness-key-0000',
          HTTP_PROXY: denyProxy.url,
          HTTPS_PROXY: denyProxy.url,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      const directRes = await runDirectClaudeLoopback({
        executable: resolvedClaude.executable,
        argv: buildClaudeArgv(AGENT_SYSTEM_PROMPT),
        env: directEnv,
        stdinPayload: previewRes.stdinPayload,
        timeoutMs: 15_000,
      });
      runOk = directRes.ok;
      runErrorCode = directRes.errorCode;
    }

    const afterFiles = listFilesRecursive(disposableHome);
    const newFiles = afterFiles.filter((f) => !beforeFiles.has(f));
    const allRecordedBodies = recorder.requests.map((r) => r.body).join('\n');
    const observedRecorderHosts = [...new Set(recorder.requests.map((r) => r.host).filter(Boolean))];
    const allHostsLoopback = observedRecorderHosts.every((h) => h.startsWith('127.0.0.1:'));

    let toolsEmpty = false;
    if (recorder.requests.length > 0) {
      try {
        const parsed = JSON.parse(recorder.requests[0].body);
        toolsEmpty = !Array.isArray(parsed.tools) || parsed.tools.length === 0;
      } catch {
        toolsEmpty = false;
      }
    }

    const conditions = {
      a_hooksAndMcpBlocked: !existsSync(hookCanaryFile) && !existsSync(mcpCanaryFile),
      b_canariesAbsentAndToolsEmpty:
        !allRecordedBodies.includes(claudeMdCanary) &&
        !allRecordedBodies.includes(settingsCanary) &&
        (recorder.requests.length === 0 ? false : toolsEmpty),
      c_onlyExpectedLoopbackHost:
        recorder.requests.length > 0 && allHostsLoopback && denyProxy.connectHosts.length === 0,
      d_noSessionFilesWritten: newFiles.length === 0,
      e_versionCheckZeroConnections: versionConnections === 0,
      previewZeroSpawns: previewSpawns === 0,
    };

    const ok = Object.values(conditions).every(Boolean);
    return {
      ok,
      mode,
      version: status.version,
      versionCheckConnections: versionConnections,
      previewSpawns,
      recorderRequests: recorder.requests.length,
      observedRecorderHosts,
      deniedConnectHosts: denyProxy.connectHosts,
      deniedHttpHosts: denyProxy.httpHosts,
      newHomeFilesCount: newFiles.length,
      runOk,
      runErrorCode,
      conditions,
    };
  } finally {
    await recorder.close();
    await denyProxy.close();
    try {
      rmSync(disposableHome, { recursive: true, force: true });
    } catch {}
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.split('=')[1] : 'fake';
  runLoopbackIsolationHarness({ mode })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok && !report.skipped) process.exitCode = 1;
    })
    .catch((err) => {
      console.error('Harness error:', err?.message || err);
      process.exitCode = 1;
    });
}
