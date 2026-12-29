// Node-only hardened coding agent runtime for DF-607 (PLAN v4).
// NEVER import this module from browser code (web/).
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_CONFIRM_TTL_MS,
  AGENT_DEFAULT_TIMEOUT_MS,
  AGENT_FIXTURE_ID,
  AGENT_KILL_GRACE_MS,
  AGENT_MAX_BUDGET_USD,
  AGENT_MAX_STDOUT_CHARS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_RESPONSE_JSON_SCHEMA,
  AGENT_SYSTEM_PROMPT,
  ALLOWED_AGENT_IDS,
  CLAUDE_EXPECTED_VERSION,
  FIXTURE_QUESTIONS,
  computeContextFingerprint,
  getFixtureQuestion,
  normalizeAgentLocale,
  verifyAgentAnswer,
} from './agent-core.mjs';
import { analyze } from './analyze.mjs';
import { collectContext } from './context.mjs';
import { computeTaskVersion } from './plan.mjs';
import { redactSecrets, taskLines } from './shared.mjs';

const MODULE_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(MODULE_DIR, '..');

const PREVIEW_ALLOWED_KEYS = new Set([
  'agentSessionId',
  'sourceRef',
  'selectedPaths',
  'excludedPaths',
  'approvedContextIds',
  'presetQuestionId',
  'locale',
  'agentId',
]);

const RUN_ALLOWED_KEYS = new Set([
  'agentSessionId',
  'confirmToken',
  'runId',
  'expectedContextFingerprint',
  'expectedContextEpoch',
]);

const ALLOWED_SOURCE_REF_KEYS = new Set(['kind', 'fixtureId']);

const DISALLOWED_HOME_FILES = Object.freeze([
  '.claude.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/CLAUDE.md',
  '.claude/mcp.json',
  '.claude/hooks',
  '.claude/plugins',
  '.claude/commands',
  '.claude/agents',
]);

const MINIMAL_SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

export class AgentError extends Error {
  constructor(code, message = '', { status = 400, details = null } = {}) {
    super(message || code);
    this.name = 'AgentError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function sha256Full(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function assertOnlyAllowedKeys(obj, allowed, code = 'non_fixture_field') {
  if (!isPlainObject(obj)) {
    throw new AgentError(code, 'Invalid request payload.', { status: 400 });
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new AgentError(code, `Field not allowed: ${key}`, {
        status: 403,
        details: { field: key },
      });
    }
  }
}

function isInsideDir(candidatePath, baseDir) {
  if (!candidatePath || !baseDir) return false;
  try {
    const normCand = realpathSync(candidatePath);
    const normBase = realpathSync(baseDir);
    return normCand === normBase || normCand.startsWith(normBase + sep);
  } catch {
    const resolvedCand = resolve(candidatePath);
    const resolvedBase = resolve(baseDir);
    return resolvedCand === resolvedBase || resolvedCand.startsWith(resolvedBase + sep);
  }
}

function normalizePathList(raw, code = 'non_fixture_path') {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new AgentError(code, 'Path list must be an array.', { status: 403 });
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new AgentError(code, 'Invalid path entry.', { status: 403 });
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function toNumberedLines(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, i) => [i + 1, line]);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) {
      deepFreeze(v);
    }
  }
  return value;
}

function loadBundledSampleFixture(repoRoot = REPO_ROOT) {
  const baseDir = join(repoRoot, 'sample', 'base');
  const headDir = join(repoRoot, 'sample', 'head');
  const taskPath = join(repoRoot, 'sample', 'task.md');

  const readSide = (dir) => {
    const map = new Map();
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isFile()) {
        map.set(entry, readFileSync(full, 'utf8'));
      }
    }
    return map;
  };

  const baseMap = readSide(baseDir);
  const headMap = readSide(headDir);
  const taskText = readFileSync(taskPath, 'utf8').trim();
  const model = analyze(baseMap, headMap, {
    demo: true,
    repo: 'northstar/storefront',
    pr: '248',
    title: 'Apply coupon on checkout',
    base: 'main',
    head: 'feat/checkout-coupon',
    task: taskText,
    skipped: [],
  });
  const allPaths = model.files.map((f) => f.path).sort();
  const collected = collectContext(model, {
    changedPaths: allPaths,
    excludedPaths: [],
    task: taskText,
  });

  // Index symbols owned exclusively by each file so excluded files cannot leak through requirements.
  const symbolsByPath = new Map();
  for (const node of model.nodes) {
    if (!node || !node.path || node.kind === 'module' || !node.name) continue;
    let set = symbolsByPath.get(node.path);
    if (!set) {
      set = new Set();
      symbolsByPath.set(node.path, set);
    }
    set.add(node.name);
  }

  const candidateDescriptors = collected.candidates.map((c) => ({
    snippetId: c.snippetId,
    nodeId: c.nodeId,
    path: c.path,
    side: c.side,
    symbol: c.name || c.nodeId,
    kind: c.kind,
    span: { ...c.span },
    lines: c.lines.map(([ln, txt]) => [ln, txt]),
  }));

  const snapshotSeed = {
    fixtureId: AGENT_FIXTURE_ID,
    base: [...baseMap.entries()],
    head: [...headMap.entries()],
    task: taskText,
  };
  const snapshotHash = 'sha256:' + sha256Full(JSON.stringify(snapshotSeed));

  return deepFreeze({
    fixtureId: AGENT_FIXTURE_ID,
    headRef: 'feat/checkout-coupon',
    baseRef: 'main',
    snapshotHash,
    task: taskText,
    requirements: taskLines(taskText),
    taskVersion: computeTaskVersion(taskText),
    paths: allPaths,
    files: model.files.map((f) => ({
      path: f.path,
      old: toNumberedLines(f.old),
      current: toNumberedLines(f.current),
    })),
    symbolsByPath: Object.fromEntries(
      [...symbolsByPath.entries()].map(([p, set]) => [p, [...set]]),
    ),
    candidates: candidateDescriptors,
  });
}

// Exact fixed argv for Claude Code 2.1.304 per PLAN v4 (AC2).
export function buildClaudeArgv(
  systemPrompt = AGENT_SYSTEM_PROMPT,
  {
    maxBudgetUsd = AGENT_MAX_BUDGET_USD,
    jsonSchema = AGENT_RESPONSE_JSON_SCHEMA,
  } = {},
) {
  return [
    '-p',
    '--safe-mode',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--disable-slash-commands',
    '--tools',
    '',
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(jsonSchema),
    '--max-budget-usd',
    String(maxBudgetUsd),
    '--system-prompt',
    String(systemPrompt),
  ];
}

// Strict env allowlist per PLAN v4 (AC3). Never forwards tokens, API keys, or proxy overrides.
export function buildAgentEnv({
  env = process.env,
  tmpDir,
  homeDir = '',
  extraAllowed = null,
} = {}) {
  const safePathParts = [];
  if (typeof env?.PATH === 'string') {
    for (const part of env.PATH.split(delimiter)) {
      if (part && isAbsolute(part) && !safePathParts.includes(part)) {
        safePathParts.push(part);
      }
    }
  }
  const safeEnv = {
    PATH: safePathParts.length > 0 ? safePathParts.join(delimiter) : MINIMAL_SYSTEM_PATH,
    LANG: typeof env?.LANG === 'string' && env.LANG ? env.LANG : 'C.UTF-8',
    TMPDIR: String(tmpDir || tmpdir()),
    CLAUDE_CODE_SAFE_MODE: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  if (homeDir) {
    safeEnv.HOME = String(homeDir);
  } else if (typeof env?.HOME === 'string' && isAbsolute(env.HOME)) {
    safeEnv.HOME = env.HOME;
  }
  if (extraAllowed && typeof extraAllowed === 'object') {
    for (const [k, v] of Object.entries(extraAllowed)) {
      if (v !== undefined && v !== null) {
        safeEnv[k] = String(v);
      }
    }
  }
  return safeEnv;
}

export function resolveClaudeBinary({
  env = process.env,
  repoRoot = REPO_ROOT,
  tmpRoot = tmpdir(),
} = {}) {
  const rawPath = typeof env?.PATH === 'string' ? env.PATH : '';
  if (!rawPath) return null;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'claude');
    try {
      accessSync(candidate, fsConstants.X_OK);
      const real = realpathSync(candidate);
      if (!statSync(real).isFile()) continue;
      if (isInsideDir(real, repoRoot) || isInsideDir(real, tmpRoot)) continue;
      return {
        executable: real,
        binaryRealpathHash: 'sha256:' + sha256Full(real),
      };
    } catch {
      continue;
    }
  }
  return null;
}

function digestHomeConfig(homeDir) {
  if (!homeDir || !existsSync(homeDir)) return 'sha256:' + sha256Full('missing-home');
  const entries = [];
  for (const rel of DISALLOWED_HOME_FILES) {
    const full = join(homeDir, rel);
    try {
      const st = statSync(full);
      if (st.isFile()) {
        const contentHash = sha256Full(readFileSync(full));
        entries.push([rel, 'file', st.size, contentHash]);
      } else if (st.isDirectory()) {
        const children = readdirSync(full).sort();
        entries.push([rel, 'dir', children.length, sha256Full(children.join('\0'))]);
      }
    } catch {
      entries.push([rel, 'absent']);
    }
  }
  return 'sha256:' + sha256Full(JSON.stringify(entries));
}

function parseVersionString(raw) {
  const text = String(raw || '').trim();
  const match = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/.exec(text);
  return match ? match[1] : text.slice(0, 64);
}

// Pure loopback CONNECT allowlist proxy for optional --agent-live-demo-once verification.
export async function createLoopbackAllowlistProxy({
  allowHosts = [],
  onViolation = null,
} = {}) {
  const allowed = new Set(allowHosts.map((h) => String(h || '').toLowerCase().trim()).filter(Boolean));
  const observedHosts = [];
  const blockedHosts = [];
  const activeSockets = new Set();

  const recordUnique = (list, host) => {
    if (!list.includes(host)) list.push(host);
  };

  const proxyServer = createHttpServer((req, res) => {
    // Reject plain HTTP forwarding fail-closed.
    let targetHost = '';
    try {
      targetHost = new URL(req.url || '').hostname.toLowerCase();
    } catch {
      targetHost = String(req.headers.host || '').split(':')[0].toLowerCase();
    }
    if (targetHost) {
      recordUnique(observedHosts, targetHost);
      recordUnique(blockedHosts, targetHost);
    }
    onViolation?.({ kind: 'http_request_blocked', host: targetHost || 'unknown' });
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Blocked by DiffFox loopback allowlist proxy');
  });

  proxyServer.on('connect', (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));

    const authority = String(req.url || '').trim();
    const lastColon = authority.lastIndexOf(':');
    const hostRaw = lastColon > 0 ? authority.slice(0, lastColon) : authority;
    const portNum = lastColon > 0 ? Number(authority.slice(lastColon + 1)) : 443;
    const host = hostRaw.replace(/^\[|\]$/g, '').toLowerCase();

    recordUnique(observedHosts, host);

    if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || !allowed.has(host)) {
      recordUnique(blockedHosts, host || 'unknown');
      onViolation?.({ kind: 'connect_blocked', host: host || 'unknown' });
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.end();
      return;
    }

    const upstream = net.connect(portNum, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    activeSockets.add(upstream);
    upstream.once('close', () => activeSockets.delete(upstream));
    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        clientSocket.end();
      }
    });
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise((resolveListen, rejectListen) => {
    proxyServer.once('error', rejectListen);
    proxyServer.listen(0, '127.0.0.1', resolveListen);
  });
  const addr = proxyServer.address();
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  return {
    proxyUrl,
    port: addr.port,
    observedHosts,
    blockedHosts,
    async close() {
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {
          // Ignore close races.
        }
      }
      await new Promise((resolveClose) => proxyServer.close(() => resolveClose()));
    },
  };
}

export function createAgentController({
  env = process.env,
  mode = 'live_locked',
  fakeAgentPath = join(REPO_ROOT, 'fixtures', 'fake-agent.mjs'),
  fakeAgentScenario = 'normal',
  liveDemoOnce = false,
  allowedLiveHosts = ['api.anthropic.com'],
  now = () => Date.now(),
  timeoutMs = AGENT_DEFAULT_TIMEOUT_MS,
  killGraceMs = AGENT_KILL_GRACE_MS,
  maxStdoutChars = AGENT_MAX_STDOUT_CHARS,
  spawnImpl = nodeSpawn,
  binaryResolver = resolveClaudeBinary,
  liveHomeDir = '',
  extraEnvForHarness = null,
} = {}) {
  const fixture = loadBundledSampleFixture();
  const fixturePathSet = new Set(fixture.paths);
  const candidateById = new Map(fixture.candidates.map((c) => [c.snippetId, c]));
  const platformSupported = process.platform !== 'win32';
  const effectiveTimeoutMs = Math.min(
    Math.max(100, Number.isFinite(timeoutMs) ? Number(timeoutMs) : AGENT_DEFAULT_TIMEOUT_MS),
    AGENT_MAX_TIMEOUT_MS,
  );
  const effectiveKillGraceMs = Math.min(
    Math.max(50, Number.isFinite(killGraceMs) ? Number(killGraceMs) : AGENT_KILL_GRACE_MS),
    10_000,
  );

  // Valid runtime modes: 'fake' | 'live_locked' | 'live_demo_once'
  let runtimeMode =
    mode === 'fake' ? 'fake' : liveDemoOnce || mode === 'live_demo_once' ? 'live_demo_once' : 'live_locked';
  let liveLockedReason =
    runtimeMode === 'live_locked' ? 'real_agent_disabled' : null;
  let liveRunsUsed = 0;
  let capturedLiveFingerprint = null;

  const spawnStats = {
    versionSpawns: 0,
    runSpawns: 0,
    totalSpawns: 0,
  };

  // Permanent DF-606 private content blocklist (never cleared for the lifetime of this server).
  const blockedPrivateHashes = new Set();
  const sessions = new Map();
  let serverInFlightRun = null;

  function hashAndStorePrivate(value) {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    blockedPrivateHashes.add('sha256:' + sha256Full(trimmed));
  }

  function recordPrivatePayload(loadPrResult) {
    const model = loadPrResult?.model || loadPrResult;
    if (!model || typeof model !== 'object') return;
    hashAndStorePrivate(model.metadata?.title);
    for (const file of Array.isArray(model.files) ? model.files : []) {
      hashAndStorePrivate(file?.old);
      hashAndStorePrivate(file?.current);
    }
    const ctx = model.metadata?.github?.context;
    if (ctx && typeof ctx === 'object') {
      hashAndStorePrivate(ctx.prBody);
      for (const issue of Array.isArray(ctx.issues) ? ctx.issues : []) {
        hashAndStorePrivate(issue?.title);
        hashAndStorePrivate(issue?.body);
      }
    }
  }

  function containsBlockedPrivateHash(packet) {
    if (blockedPrivateHashes.size === 0) return false;
    for (const file of Array.isArray(packet?.files) ? packet.files : []) {
      const oldText = (file.old || []).map(([, t]) => t).join('\n');
      const curText = (file.current || []).map(([, t]) => t).join('\n');
      if (oldText.trim() && blockedPrivateHashes.has('sha256:' + sha256Full(oldText.trim()))) return true;
      if (curText.trim() && blockedPrivateHashes.has('sha256:' + sha256Full(curText.trim()))) return true;
    }
    return false;
  }

  function getSessionOrThrow(agentSessionId) {
    if (typeof agentSessionId !== 'string' || !agentSessionId.trim()) {
      throw new AgentError('session_mismatch', 'Missing agentSessionId.', { status: 403 });
    }
    const session = sessions.get(agentSessionId.trim());
    if (!session) {
      throw new AgentError('session_mismatch', 'Unknown agent session.', { status: 403 });
    }
    return session;
  }

  function resolveExecutableSpec() {
    if (runtimeMode === 'fake') {
      const real = realpathSync(fakeAgentPath);
      return {
        command: process.execPath,
        prefixArgs: [real],
        binaryRealpathHash: 'sha256:' + sha256Full(real),
        isFake: true,
      };
    }
    const found = binaryResolver({ env, repoRoot: REPO_ROOT, tmpRoot: tmpdir() });
    if (!found) return null;
    return {
      command: found.executable,
      prefixArgs: [],
      binaryRealpathHash: found.binaryRealpathHash,
      isFake: false,
    };
  }

  function computeLiveConfigFingerprint(spec, version) {
    const argv = buildClaudeArgv(AGENT_SYSTEM_PROMPT);
    const effectiveHome = liveHomeDir || (typeof env?.HOME === 'string' ? env.HOME : '');
    const envKeys = Object.keys(buildAgentEnv({ env, tmpDir: '/tmp', homeDir: effectiveHome })).sort();
    return 'sha256:' + sha256Full(JSON.stringify({
      binaryRealpathHash: spec?.binaryRealpathHash || '',
      version: version || '',
      argvHash: sha256Full(JSON.stringify(argv)),
      envAllowlistHash: sha256Full(JSON.stringify(envKeys)),
      homeConfigDigest: digestHomeConfig(effectiveHome),
      allowedLiveHosts: [...allowedLiveHosts].sort(),
    }));
  }

  function terminateChild(child, record) {
    if (!child || record.terminated) return;
    record.terminated = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // Child already exited.
    }
    record.killTimer = setTimeout(() => {
      if (!record.exited) {
        record.forcedSigkill = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Child already exited.
        }
      }
    }, effectiveKillGraceMs);
    record.killTimer.unref?.();
  }

  async function probeVersion(spec) {
    const tempDir = mkdtempSync(join(tmpdir(), 'difffox-agent-ver-'));
    try {
      const childEnv = buildAgentEnv({
        env,
        tmpDir: tempDir,
        homeDir: liveHomeDir || undefined,
        extraAllowed: spec.isFake
          ? { FAKE_AGENT_SCENARIO: fakeAgentScenario, ...(extraEnvForHarness || {}) }
          : extraEnvForHarness || null,
      });
      spawnStats.versionSpawns += 1;
      spawnStats.totalSpawns += 1;
      return await new Promise((resolveProbe, rejectProbe) => {
        const child = spawnImpl(spec.command, [...spec.prefixArgs, '--version'], {
          cwd: tempDir,
          env: childEnv,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let exited = false;
        const timer = setTimeout(() => {
          if (!exited) {
            try {
              child.kill('SIGTERM');
            } catch {}
            setTimeout(() => {
              if (!exited) {
                try {
                  child.kill('SIGKILL');
                } catch {}
              }
            }, effectiveKillGraceMs).unref?.();
            rejectProbe(new AgentError('agent_timeout', 'Agent version check timed out.', { status: 504 }));
          }
        }, Math.min(effectiveTimeoutMs, 10_000));
        timer.unref?.();

        // Always send 0 bytes on stdin during agent check (AC6).
        try {
          child.stdin?.end();
        } catch {}

        child.stdout?.on('data', (chunk) => {
          if (stdout.length < 4096) stdout += String(chunk);
        });
        child.once('error', (err) => {
          exited = true;
          clearTimeout(timer);
          if (err?.code === 'ENOENT') {
            rejectProbe(new AgentError('agent_not_found', 'Coding agent binary not found.', { status: 404 }));
          } else {
            rejectProbe(new AgentError('agent_spawn_error', 'Failed to run agent version check.', { status: 500 }));
          }
        });
        child.once('close', (code) => {
          exited = true;
          clearTimeout(timer);
          if (code !== 0) {
            rejectProbe(new AgentError('agent_exit_error', `Agent exited with code ${code}.`, { status: 502 }));
            return;
          }
          resolveProbe(parseVersionString(stdout));
        });
      });
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  function createSession() {
    const agentSessionId = randomBytes(16).toString('hex');
    const session = {
      id: agentSessionId,
      sourceKind: 'fixture',
      privateTainted: false,
      contextEpoch: 1,
      currentContextFingerprint: '',
      activeToken: null,
      invalidatedByContextToken: null,
      inFlightRun: null,
    };
    sessions.set(agentSessionId, session);
    return {
      ok: true,
      agentSessionId,
      contextEpoch: session.contextEpoch,
      fixtureId: fixture.fixtureId,
    };
  }

  function buildStatusResponse({ available = false, version = null, errorCode = null, session = null } = {}) {
    const versionMismatch = Boolean(version && version !== CLAUDE_EXPECTED_VERSION);
    let publicMode = 'live_locked';
    let destinationVerification = 'unverified';
    let effectiveDestination = 'Locked (real agent sends disabled by default)';
    let canRunReal = false;
    let canRun = false;

    if (runtimeMode === 'fake') {
      publicMode = 'fake';
      destinationVerification = 'verified_loopback_fake';
      effectiveDestination = 'Local offline simulation (fixtures/fake-agent.mjs · 0 external network)';
      canRun = available && platformSupported && !session?.privateTainted;
    } else if (runtimeMode === 'live_demo_once') {
      if (liveRunsUsed >= 1 || liveLockedReason === 'live_demo_quota_exhausted') {
        publicMode = 'live_locked';
        destinationVerification = 'unverified';
        effectiveDestination = 'Locked (1-run live demo quota exhausted)';
      } else if (liveLockedReason) {
        publicMode = 'live_locked';
        destinationVerification = 'unverified';
        effectiveDestination = `Locked (${liveLockedReason})`;
      } else {
        publicMode = 'live_demo_once';
        destinationVerification = 'verified_live';
        effectiveDestination = `Loopback CONNECT allowlist: ${allowedLiveHosts.join(', ')} (max 1 run)`;
        canRunReal = available && platformSupported && !session?.privateTainted;
        canRun = canRunReal;
      }
    }

    return {
      ok: true,
      agentId: 'claude',
      agentName: 'Claude Code',
      available,
      version,
      expectedVersion: CLAUDE_EXPECTED_VERSION,
      versionMismatch,
      errorCode,
      mode: publicMode,
      lockReason: runtimeMode === 'fake' ? null : liveLockedReason,
      liveRunsRemaining: runtimeMode === 'live_demo_once' ? Math.max(0, 1 - liveRunsUsed) : 0,
      destinationVerification,
      effectiveDestination,
      canRunReal,
      canRun,
      platformSupported,
      fixtureId: fixture.fixtureId,
      headRef: fixture.headRef,
      baseRef: fixture.baseRef,
      questions: FIXTURE_QUESTIONS,
      fixture: {
        fixtureId: fixture.fixtureId,
        headRef: fixture.headRef,
        baseRef: fixture.baseRef,
        snapshotHash: fixture.snapshotHash,
        paths: fixture.paths,
        requirements: fixture.requirements,
        contexts: fixture.candidates.map((c) => ({
          snippetId: c.snippetId,
          nodeId: c.nodeId,
          path: c.path,
          side: c.side,
          symbol: c.symbol,
          kind: c.kind,
          span: c.span,
        })),
      },
      spawnStats: { ...spawnStats },
    };
  }

  async function status({ agentSessionId = null, checkBinary = false } = {}) {
    let session = null;
    if (agentSessionId) {
      session = sessions.get(String(agentSessionId)) || null;
    }
    if (!platformSupported) {
      return buildStatusResponse({ available: false, errorCode: 'platform_unsupported', session });
    }
    if (!checkBinary) {
      return buildStatusResponse({
        available: runtimeMode === 'fake' ? existsSync(fakeAgentPath) : Boolean(resolveExecutableSpec()),
        version: null,
        errorCode: null,
        session,
      });
    }
    const spec = resolveExecutableSpec();
    if (!spec) {
      return buildStatusResponse({ available: false, errorCode: 'agent_not_found', session });
    }
    try {
      const version = await probeVersion(spec);
      if (runtimeMode === 'live_demo_once' && !liveLockedReason && liveRunsUsed === 0) {
        capturedLiveFingerprint = computeLiveConfigFingerprint(spec, version);
      }
      return buildStatusResponse({ available: true, version, session });
    } catch (err) {
      const code = err instanceof AgentError ? err.code : 'agent_spawn_error';
      return buildStatusResponse({ available: false, version: null, errorCode: code, session });
    }
  }

  function updateContext(input = {}) {
    const session = getSessionOrThrow(input?.agentSessionId);
    const sourceKind = typeof input?.sourceKind === 'string' ? input.sourceKind.trim() : session.sourceKind;
    const contextFingerprint =
      typeof input?.contextFingerprint === 'string' ? input.contextFingerprint.trim() : '';

    session.contextEpoch += 1;
    session.sourceKind = sourceKind || 'none';
    session.currentContextFingerprint = contextFingerprint;
    if (input?.privateTainted === true || sourceKind === 'github_private') {
      session.privateTainted = true;
    }
    if (session.activeToken) {
      session.invalidatedByContextToken = session.activeToken.confirmToken;
    }
    session.activeToken = null;

    let cancelledRunId = null;
    if (session.inFlightRun) {
      const active = session.inFlightRun;
      active.cancelled = true;
      active.cancelReason = 'context_changed';
      cancelledRunId = active.runId;
      terminateChild(active.child, active);
    }

    return {
      ok: true,
      contextEpoch: session.contextEpoch,
      currentContextFingerprint: session.currentContextFingerprint,
      privateTainted: session.privateTainted,
      cancelledRunId,
    };
  }

  function buildFixturePacket({ selectedPaths, excludedPaths, approvedContextIds, question, locale }) {
    const excludedSet = new Set(excludedPaths);
    const excludedFileNames = excludedPaths.map((p) => p.toLowerCase());
    const excludedStems = excludedPaths.map((p) => p.replace(/\.[^.]+$/, '').toLowerCase());
    const excludedSymbols = new Set();
    for (const p of excludedPaths) {
      for (const sym of fixture.symbolsByPath[p] || []) {
        excludedSymbols.add(sym);
      }
    }

    // Strip any requirement mentioning excluded paths, stems, or symbols owned by excluded files.
    const filteredRequirements = fixture.requirements.filter((line) => {
      const lower = line.toLowerCase();
      for (const name of excludedFileNames) {
        if (name && lower.includes(name)) return false;
      }
      for (const stem of excludedStems) {
        if (stem && new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(line)) {
          return false;
        }
      }
      for (const sym of excludedSymbols) {
        if (sym && line.includes(sym)) return false;
      }
      return true;
    });

    const files = fixture.files
      .filter((f) => selectedPaths.includes(f.path) && !excludedSet.has(f.path))
      .map((f) => ({
        path: f.path,
        old: f.old.map(([ln, txt]) => [ln, txt]),
        current: f.current.map(([ln, txt]) => [ln, txt]),
      }));

    const context = [];
    for (const id of approvedContextIds) {
      const cand = candidateById.get(id);
      if (!cand || excludedSet.has(cand.path)) continue;
      context.push({
        id: cand.snippetId,
        nodeId: cand.nodeId,
        kind: cand.kind,
        path: cand.path,
        side: cand.side,
        symbol: cand.symbol,
        span: { ...cand.span },
        lines: cand.lines.map(([ln, txt]) => [ln, txt]),
      });
    }

    return {
      fixtureId: fixture.fixtureId,
      headRef: fixture.headRef,
      baseRef: fixture.baseRef,
      questionId: question.id,
      question: question.prompt[locale],
      requirements: filteredRequirements,
      files,
      context,
    };
  }

  function preview(input) {
    assertOnlyAllowedKeys(input, PREVIEW_ALLOWED_KEYS, 'non_fixture_field');
    const session = getSessionOrThrow(input.agentSessionId);

    if (session.privateTainted) {
      throw new AgentError('private_content_blocked', 'Agent is blocked for private GitHub sessions.', {
        status: 403,
      });
    }
    if (!isPlainObject(input.sourceRef)) {
      throw new AgentError('source_not_allowed', 'Only the bundled sample fixture is allowed.', {
        status: 403,
      });
    }
    assertOnlyAllowedKeys(input.sourceRef, ALLOWED_SOURCE_REF_KEYS, 'non_fixture_field');
    if (input.sourceRef.kind !== 'fixture' || input.sourceRef.fixtureId !== AGENT_FIXTURE_ID) {
      throw new AgentError('source_not_allowed', 'Only the bundled sample fixture is allowed.', {
        status: 403,
      });
    }
    if (session.sourceKind && session.sourceKind !== 'fixture') {
      throw new AgentError('source_not_allowed', 'Active session source is not the bundled fixture.', {
        status: 403,
      });
    }

    const agentId = input.agentId === undefined ? 'claude' : input.agentId;
    if (!ALLOWED_AGENT_IDS.includes(agentId)) {
      throw new AgentError('agent_not_allowed', 'Only Claude Code is allowlisted.', { status: 403 });
    }

    const question = getFixtureQuestion(input.presetQuestionId);
    if (!question) {
      throw new AgentError('non_fixture_question', 'Only preset fixture questions are allowed.', {
        status: 403,
      });
    }

    const locale = normalizeAgentLocale(input.locale);
    const excludedPaths = normalizePathList(input.excludedPaths, 'non_fixture_path');
    for (const p of excludedPaths) {
      if (!fixturePathSet.has(p)) {
        throw new AgentError('non_fixture_path', `Excluded path not in fixture: ${p}`, { status: 403 });
      }
    }
    const excludedSet = new Set(excludedPaths);

    const rawSelected = input.selectedPaths === undefined ? fixture.paths.filter((p) => !excludedSet.has(p)) : input.selectedPaths;
    const selectedPaths = normalizePathList(rawSelected, 'non_fixture_path');
    if (selectedPaths.length === 0) {
      throw new AgentError('empty_selection', 'Select at least one fixture file to preview.', { status: 400 });
    }
    for (const p of selectedPaths) {
      if (!fixturePathSet.has(p)) {
        throw new AgentError('non_fixture_path', `Path not in fixture: ${p}`, { status: 403 });
      }
      if (excludedSet.has(p)) {
        throw new AgentError('excluded_path_selected', `Excluded path cannot be selected: ${p}`, {
          status: 403,
        });
      }
    }

    const approvedContextIds = normalizePathList(input.approvedContextIds, 'non_fixture_context');
    for (const id of approvedContextIds) {
      const cand = candidateById.get(id);
      if (!cand) {
        throw new AgentError('non_fixture_context', `Context snippet not in fixture: ${id}`, {
          status: 403,
        });
      }
      if (excludedSet.has(cand.path)) {
        throw new AgentError('excluded_path_selected', `Context belongs to excluded path: ${cand.path}`, {
          status: 403,
        });
      }
    }

    const packet = buildFixturePacket({
      selectedPaths,
      excludedPaths,
      approvedContextIds,
      question,
      locale,
    });

    if (containsBlockedPrivateHash(packet)) {
      throw new AgentError('private_content_blocked', 'Packet matched blocked private content hash.', {
        status: 403,
      });
    }

    const stdinPayload = JSON.stringify(packet, null, 2);
    const contextFingerprint = computeContextFingerprint({
      sourceKind: 'fixture',
      fixtureId: fixture.fixtureId,
      headRef: fixture.headRef,
      selectedPaths,
      excludedPaths,
      approvedContextIds,
      presetQuestionId: question.id,
      locale,
      agentId,
    });

    const spec = resolveExecutableSpec();
    const statusView = buildStatusResponse({
      available: Boolean(spec),
      version: null,
      session,
    });
    const argvHash = sha256Full(JSON.stringify(buildClaudeArgv(AGENT_SYSTEM_PROMPT)));
    const bundleHash = 'bundle:' + sha256Full(JSON.stringify({
      stdin: stdinPayload,
      agentId,
      binaryRealpathHash: spec?.binaryRealpathHash || 'unavailable',
      argvHash,
      effectiveDestination: statusView.effectiveDestination,
      fixtureSnapshotHash: fixture.snapshotHash,
      contextFingerprint,
      locale,
    }));

    const confirmToken = randomBytes(16).toString('hex');
    const createdAt = now();
    const expiresAt = createdAt + AGENT_CONFIRM_TTL_MS;
    const tokenRecord = {
      confirmToken,
      agentSessionId: session.id,
      contextEpoch: session.contextEpoch,
      contextFingerprint,
      bundleHash,
      stdinPayload,
      packet,
      locale,
      agentId,
      questionId: question.id,
      selectedPaths: [...selectedPaths],
      excludedPaths: [...excludedPaths],
      approvedContextIds: [...approvedContextIds],
      binaryRealpathHash: spec?.binaryRealpathHash || null,
      createdAt,
      expiresAt,
      liveConfigFingerprint:
        runtimeMode === 'live_demo_once' && spec && !liveLockedReason
          ? computeLiveConfigFingerprint(spec, CLAUDE_EXPECTED_VERSION)
          : null,
    };

    // Each preview replaces any prior token for this session.
    session.currentContextFingerprint = contextFingerprint;
    session.invalidatedByContextToken = null;
    session.activeToken = tokenRecord;

    return {
      ok: true,
      confirmToken,
      expiresAt,
      ttlMs: AGENT_CONFIRM_TTL_MS,
      contextEpoch: session.contextEpoch,
      contextFingerprint,
      bundleHash,
      stdinPayload,
      packetStats: {
        filesCount: packet.files.length,
        contextCount: packet.context.length,
        requirementsCount: packet.requirements.length,
        chars: stdinPayload.length,
      },
      mode: statusView.mode,
      lockReason: statusView.lockReason,
      destinationVerification: statusView.destinationVerification,
      effectiveDestination: statusView.effectiveDestination,
      canRunReal: statusView.canRunReal,
      canRun: statusView.canRun,
      spawnStats: { ...spawnStats },
    };
  }

  async function run(input) {
    assertOnlyAllowedKeys(input, RUN_ALLOWED_KEYS, 'non_fixture_field');
    const session = getSessionOrThrow(input.agentSessionId);
    const confirmToken = typeof input.confirmToken === 'string' ? input.confirmToken.trim() : '';
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const expectedFp = typeof input.expectedContextFingerprint === 'string' ? input.expectedContextFingerprint.trim() : '';
    const expectedEpoch = input.expectedContextEpoch;

    if (!runId) {
      throw new AgentError('invalid_run_id', 'Missing runId.', { status: 400 });
    }

    // 1. Check cross-session token theft first (403 session_mismatch, 0 spawn).
    if (confirmToken) {
      for (const [otherId, otherSession] of sessions.entries()) {
        if (otherId !== session.id && otherSession.activeToken && safeEqual(otherSession.activeToken.confirmToken, confirmToken)) {
          throw new AgentError('session_mismatch', 'Confirmation token belongs to another tab session.', {
            status: 403,
          });
        }
      }
    }

    // 2. Private taint & source check (0 spawn).
    if (session.privateTainted) {
      session.activeToken = null;
      throw new AgentError('private_content_blocked', 'Agent is blocked for private GitHub sessions.', {
        status: 403,
      });
    }
    if (session.sourceKind !== 'fixture') {
      session.activeToken = null;
      throw new AgentError('source_not_allowed', 'Only the bundled sample fixture is allowed.', {
        status: 403,
      });
    }

    // 3. Token existence & expiry check (0 spawn).
    const token = session.activeToken;
    if (!confirmToken || !token || !safeEqual(token.confirmToken, confirmToken)) {
      if (
        confirmToken &&
        session.invalidatedByContextToken &&
        safeEqual(session.invalidatedByContextToken, confirmToken)
      ) {
        session.invalidatedByContextToken = null;
        throw new AgentError('context_changed', 'Context changed after preview. Token invalidated.', {
          status: 409,
        });
      }
      throw new AgentError('invalid_or_expired_token', 'Confirmation token is missing, invalid, or already used.', {
        status: 409,
      });
    }
    if (now() > token.expiresAt) {
      session.activeToken = null;
      throw new AgentError('token_expired', 'Confirmation token expired. Preview again.', {
        status: 409,
      });
    }

    // 4. Synchronous context epoch & fingerprint check (0 spawn).
    if (
      !Number.isSafeInteger(expectedEpoch) ||
      expectedEpoch !== token.contextEpoch ||
      expectedEpoch !== session.contextEpoch ||
      !expectedFp ||
      expectedFp !== token.contextFingerprint ||
      expectedFp !== session.currentContextFingerprint
    ) {
      session.activeToken = null;
      throw new AgentError('context_changed', 'Context changed after preview. Token invalidated.', {
        status: 409,
      });
    }

    // 5. Permanent private blob hash check (0 spawn).
    if (containsBlockedPrivateHash(token.packet)) {
      session.activeToken = null;
      throw new AgentError('private_content_blocked', 'Packet matched blocked private content hash.', {
        status: 403,
      });
    }

    // 6. Concurrency limit: max 1 in-flight run per session and 1 server-wide (0 extra spawn).
    if (session.inFlightRun || serverInFlightRun) {
      throw new AgentError('run_in_progress', 'Another agent run is already in progress.', {
        status: 409,
      });
    }

    // 7. Real-agent fail-closed gate (AC5).
    if (!platformSupported) {
      session.activeToken = null;
      throw new AgentError('platform_unsupported', 'Coding agent trial is not supported on Windows.', {
        status: 403,
      });
    }
    if (runtimeMode === 'live_locked') {
      session.activeToken = null;
      throw new AgentError('real_agent_disabled', 'Real agent sends are locked in the default trial build.', {
        status: 403,
      });
    }

    const spec = resolveExecutableSpec();
    if (!spec) {
      session.activeToken = null;
      throw new AgentError('agent_not_found', 'Coding agent binary not found.', { status: 404 });
    }
    if (token.binaryRealpathHash && spec.binaryRealpathHash !== token.binaryRealpathHash) {
      session.activeToken = null;
      if (runtimeMode === 'live_demo_once') liveLockedReason = 'live_config_drifted';
      throw new AgentError('live_config_drifted', 'Agent binary changed after preview.', { status: 403 });
    }

    if (runtimeMode === 'live_demo_once') {
      if (liveRunsUsed >= 1 || liveLockedReason === 'live_demo_quota_exhausted') {
        session.activeToken = null;
        liveLockedReason = 'live_demo_quota_exhausted';
        throw new AgentError('live_demo_quota_exhausted', 'One-run live demo quota has been exhausted.', {
          status: 403,
        });
      }
      if (liveLockedReason) {
        session.activeToken = null;
        throw new AgentError(liveLockedReason, 'Live demo gate is locked.', { status: 403 });
      }
      const currentFp = computeLiveConfigFingerprint(spec, CLAUDE_EXPECTED_VERSION);
      const baseline = token.liveConfigFingerprint || capturedLiveFingerprint;
      if (baseline && currentFp !== baseline) {
        session.activeToken = null;
        liveLockedReason = 'live_config_drifted';
        throw new AgentError('live_config_drifted', 'Effective live configuration drifted before run.', {
          status: 403,
        });
      }
      // Consume the single live demo ticket synchronously BEFORE any await or spawn.
      liveRunsUsed = 1;
      liveLockedReason = 'live_demo_quota_exhausted';
    }

    // 8. Synchronously consume confirmToken and reserve inFlightRun BEFORE any await / spawn.
    session.activeToken = null;
    const runRecord = {
      runId,
      agentSessionId: session.id,
      bundleHash: token.bundleHash,
      contextEpoch: token.contextEpoch,
      contextFingerprint: token.contextFingerprint,
      cancelled: false,
      cancelReason: null,
      terminated: false,
      forcedSigkill: false,
      exited: false,
      timedOut: false,
      child: null,
      killTimer: null,
    };
    session.inFlightRun = runRecord;
    serverInFlightRun = runRecord;

    const tempDir = mkdtempSync(join(tmpdir(), 'difffox-agent-run-'));
    let allowlistProxy = null;
    let proxyViolated = false;
    let proxyViolationHost = '';

    try {
      let extraAllowed = extraEnvForHarness ? { ...extraEnvForHarness } : {};
      if (runtimeMode === 'live_demo_once') {
        allowlistProxy = await createLoopbackAllowlistProxy({
          allowHosts: allowedLiveHosts,
          onViolation: ({ host }) => {
            proxyViolated = true;
            proxyViolationHost = host;
            runRecord.cancelled = true;
            runRecord.cancelReason = 'proxy_host_blocked';
            terminateChild(runRecord.child, runRecord);
          },
        });
        extraAllowed = {
          ...extraAllowed,
          HTTP_PROXY: allowlistProxy.proxyUrl,
          HTTPS_PROXY: allowlistProxy.proxyUrl,
          http_proxy: allowlistProxy.proxyUrl,
          https_proxy: allowlistProxy.proxyUrl,
          NO_PROXY: '',
          no_proxy: '',
        };
      }
      if (spec.isFake) {
        extraAllowed.FAKE_AGENT_SCENARIO = fakeAgentScenario;
      }

      const childEnv = buildAgentEnv({
        env,
        tmpDir: tempDir,
        homeDir: liveHomeDir || undefined,
        extraAllowed,
      });
      const argv = [...spec.prefixArgs, ...buildClaudeArgv(AGENT_SYSTEM_PROMPT)];

      if (runRecord.cancelled) {
        return {
          ok: false,
          cancelled: true,
          code: runRecord.cancelReason || 'agent_cancelled',
          runId,
          bundleHash: token.bundleHash,
          contextEpoch: token.contextEpoch,
          contextFingerprint: token.contextFingerprint,
        };
      }

      spawnStats.runSpawns += 1;
      spawnStats.totalSpawns += 1;

      const execResult = await new Promise((resolveExec) => {
        let child;
        try {
          child = spawnImpl(spec.command, argv, {
            cwd: tempDir,
            env: childEnv,
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err) {
          resolveExec({
            spawnErrorCode: err?.code === 'ENOENT' ? 'agent_not_found' : 'agent_spawn_error',
          });
          return;
        }
        runRecord.child = child;
        let stdout = '';
        let stdoutOverflow = false;
        let settled = false;

        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          runRecord.exited = true;
          clearTimeout(timeoutTimer);
          if (runRecord.killTimer) clearTimeout(runRecord.killTimer);
          resolveExec(outcome);
        };

        const timeoutTimer = setTimeout(() => {
          if (!runRecord.exited) {
            runRecord.timedOut = true;
            terminateChild(child, runRecord);
          }
        }, effectiveTimeoutMs);
        timeoutTimer.unref?.();

        child.stdout?.on('data', (chunk) => {
          if (runRecord.cancelled || runRecord.timedOut) return;
          stdout += String(chunk);
          if (stdout.length > maxStdoutChars) {
            stdoutOverflow = true;
            terminateChild(child, runRecord);
          }
        });

        // Drain stderr without ever exposing raw stderr text to clients.
        child.stderr?.on('data', () => {});

        child.once('error', (err) => {
          finish({
            spawnErrorCode: err?.code === 'ENOENT' ? 'agent_not_found' : 'agent_spawn_error',
          });
        });

        child.once('close', (exitCode, signal) => {
          finish({ exitCode, signal, stdout, stdoutOverflow });
        });

        try {
          child.stdin?.write(token.stdinPayload, 'utf8');
          child.stdin?.end();
        } catch {
          // Child may exit early before consuming stdin.
        }
      });

      if (proxyViolated) {
        liveLockedReason = 'live_proxy_violation';
        throw new AgentError(
          'live_proxy_violation',
          `Blocked disallowed outbound host: ${proxyViolationHost || 'unknown'}`,
          { status: 403 },
        );
      }

      if (runRecord.cancelled) {
        return {
          ok: false,
          cancelled: true,
          code: runRecord.cancelReason || 'agent_cancelled',
          runId,
          bundleHash: token.bundleHash,
          contextEpoch: token.contextEpoch,
          contextFingerprint: token.contextFingerprint,
          forcedSigkill: runRecord.forcedSigkill,
        };
      }

      if (runRecord.timedOut) {
        throw new AgentError('agent_timeout', 'Coding agent timed out.', {
          status: 504,
          details: { forcedSigkill: runRecord.forcedSigkill },
        });
      }

      if (execResult.spawnErrorCode) {
        throw new AgentError(execResult.spawnErrorCode, 'Failed to start coding agent.', {
          status: execResult.spawnErrorCode === 'agent_not_found' ? 404 : 500,
        });
      }

      if (execResult.stdoutOverflow) {
        throw new AgentError('agent_output_too_large', 'Coding agent output exceeded limit.', {
          status: 502,
          details: { forcedSigkill: runRecord.forcedSigkill },
        });
      }

      if (execResult.exitCode !== 0) {
        throw new AgentError('agent_exit_error', 'Coding agent exited with an error.', {
          status: 502,
          details: { exitCode: execResult.exitCode },
        });
      }

      // Discard late output if context epoch drifted while subprocess was running.
      if (session.contextEpoch !== runRecord.contextEpoch) {
        return {
          ok: false,
          cancelled: true,
          code: 'context_changed',
          runId,
          bundleHash: token.bundleHash,
          contextEpoch: runRecord.contextEpoch,
          contextFingerprint: runRecord.contextFingerprint,
        };
      }

      const verified = verifyAgentAnswer(execResult.stdout, token.packet);
      if (!verified.ok) {
        throw new AgentError('agent_invalid_output', 'Coding agent returned invalid structured JSON.', {
          status: 422,
        });
      }

      const safeObservedHosts = allowlistProxy ? [...allowlistProxy.observedHosts] : [];
      return {
        ok: true,
        runId,
        bundleHash: token.bundleHash,
        contextEpoch: token.contextEpoch,
        contextFingerprint: token.contextFingerprint,
        locale: token.locale,
        mode: runtimeMode,
        verified,
        observedHosts: safeObservedHosts,
        spawnStats: { ...spawnStats },
      };
    } catch (err) {
      if (err instanceof AgentError) throw err;
      const msg = redactSecrets(err?.message || 'Agent runtime error.', {
        env,
        redactLocalPaths: true,
      });
      throw new AgentError('agent_runtime_error', msg, { status: 500 });
    } finally {
      if (runRecord.killTimer) clearTimeout(runRecord.killTimer);
      if (session.inFlightRun === runRecord) session.inFlightRun = null;
      if (serverInFlightRun === runRecord) serverInFlightRun = null;
      if (allowlistProxy) await allowlistProxy.close();
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  function cancel(input = {}) {
    const session = getSessionOrThrow(input?.agentSessionId);
    const runId = typeof input?.runId === 'string' ? input.runId.trim() : '';
    if (!runId) {
      throw new AgentError('invalid_run_id', 'Missing runId.', { status: 400 });
    }
    if (serverInFlightRun && serverInFlightRun.runId === runId && serverInFlightRun.agentSessionId !== session.id) {
      throw new AgentError('session_mismatch', 'Cannot cancel a run owned by another tab.', {
        status: 403,
      });
    }
    if (!session.inFlightRun || session.inFlightRun.runId !== runId) {
      return { ok: true, cancelled: false, runId };
    }
    const active = session.inFlightRun;
    active.cancelled = true;
    active.cancelReason = 'user_cancelled';
    terminateChild(active.child, active);
    return { ok: true, cancelled: true, runId };
  }

  return {
    fixture,
    createSession,
    status,
    updateContext,
    preview,
    run,
    cancel,
    recordPrivatePayload,
    getSpawnStats: () => ({ ...spawnStats }),
    getBlockedPrivateHashCount: () => blockedPrivateHashes.size,
    setFakeScenarioForTest: (scenario) => {
      if (runtimeMode === 'fake') fakeAgentScenario = scenario;
    },
    getMode: () => runtimeMode,
    getLiveRunsUsed: () => liveRunsUsed,
    getLockReason: () => liveLockedReason,
  };
}
