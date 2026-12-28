import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve as pathResolve, sep } from 'node:path';
import { analyze } from './analyze.mjs';
import { MAX_BYTES, MAX_FILE, MAX_FILES } from './input.mjs';
import { ignored, redactSecrets, sha256Hex16 } from './shared.mjs';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_ATTR_BYTES = 128 * 1024;
const MAX_METADATA_DEPTH = 32;
const MAX_METADATA_ENTRIES = 50000;
const BINARY_PROBE_BYTES = 8192;
const DEV_NULL = process.platform === 'win32' ? 'NUL' : '/dev/null';
const O_NOFOLLOW = fsConstants.O_NOFOLLOW || 0;
const O_RDONLY = fsConstants.O_RDONLY;

const VALID_SCOPES = new Set(['commits', 'staged', 'unstaged', 'working']);
const BOOL_TRUE = new Set(['true', 'yes', '1', 'on']);
const BOOL_FALSE = new Set(['false', 'no', '0', 'off']);
const STRIPPED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_DIFF_OPTS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ATTR_SOURCE',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
];

function sanitizeErrorMessage(message) {
  return redactSecrets(String(message || 'Local Git error.'), { redactLocalPaths: true }).replace(
    /(?:\/private)?\/(?:var|tmp|etc|opt|usr|Volumes)\/[^\s'",;)}\]]+/g,
    '[LOCAL_PATH]',
  );
}

export class LocalGitError extends Error {
  constructor(code, message, { status, details = null } = {}) {
    super(sanitizeErrorMessage(message || code));
    this.name = 'LocalGitError';
    this.code = code;
    this.status =
      status ?? (code === 'repo_not_allowed' ? 403 : code === 'source_changed' ? 409 : 400);
    this.details = details;
  }
}

function isPathInside(rootReal, targetPath) {
  const rel = relative(rootReal, targetPath);
  if (!rel) return true;
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  return true;
}

function normalizePosix(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function validateDirOption(rawDir) {
  if (rawDir === undefined || rawDir === null || rawDir === '') return '';
  if (typeof rawDir !== 'string' || rawDir.includes('\0') || rawDir.includes('\\')) {
    throw new LocalGitError('invalid_dir', 'Invalid subdirectory filter.');
  }
  const trimmed = rawDir.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return '';
  if (trimmed.startsWith('/')) {
    throw new LocalGitError('invalid_dir', 'Subdirectory filter must be repository-relative.');
  }
  const parts = trimmed.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..' || s === '.git')) {
    throw new LocalGitError('invalid_dir', 'Subdirectory filter cannot contain "..", ".", or ".git".');
  }
  return parts.join('/');
}

function validateRefName(rawRef, label = 'ref') {
  if (typeof rawRef !== 'string') {
    throw new LocalGitError('invalid_ref', `Invalid ${label} name.`);
  }
  const ref = rawRef.trim();
  if (
    !ref ||
    ref.startsWith('-') ||
    ref.length > 256 ||
    /[\s\0-\x1f\x7f~^:?*[\\]/.test(ref) ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.endsWith('.') ||
    ref.endsWith('/') ||
    ref.endsWith('.lock')
  ) {
    throw new LocalGitError('invalid_ref', `Invalid ${label} name.`);
  }
  return ref;
}

function isSafeRelativeFilePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\')) {
    return false;
  }
  if (relPath.startsWith('/') || relPath.endsWith('/')) return false;
  const parts = relPath.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..' || s === '.git')) return false;
  return true;
}

function isSafeConfigToken(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128 && !/[\0\r\n=]/.test(name);
}

function readRegularFileBounded(fullPath, maxBytes) {
  let fd;
  try {
    fd = openSync(fullPath, O_RDONLY | O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not_regular_file' };
    if (stat.size > maxBytes) return { ok: false, reason: 'too_large', size: stat.size };
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), 65536));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too_large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, buffer: Buffer.concat(chunks, total), stat };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { ok: false, reason: 'missing' };
    if (err?.code === 'ELOOP') return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'read_error' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read.
      }
    }
  }
}

function checkNoSymlinkPathInsideRepo(repoReal, rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') return { ok: false, reason: 'empty' };
  if (rawTarget.startsWith('~/') || rawTarget === '~') return { ok: false, reason: 'outside_repo' };
  const candidate = isAbsolute(rawTarget) ? pathResolve(rawTarget) : pathResolve(repoReal, rawTarget);
  if (!isPathInside(repoReal, candidate)) return { ok: false, reason: 'outside_repo' };
  const rel = relative(repoReal, candidate);
  if (!rel) return { ok: true };
  let cur = repoReal;
  for (const part of rel.split(sep)) {
    if (!part || part === '.') continue;
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { ok: true };
      return { ok: false, reason: 'stat_error' };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  }
  try {
    const resolved = realpathSync(candidate);
    if (!isPathInside(repoReal, resolved)) return { ok: false, reason: 'outside_repo' };
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return { ok: false, reason: 'realpath_error' };
  }
  return { ok: true };
}

function parseGitConfig(text, repoReal, repoTag) {
  const filterNames = new Set();
  const diffNames = new Set();
  let fileModeTracked = process.platform !== 'win32';
  let autocrlf = '';
  let coreEol = '';
  let attributesFile = '';
  let section = '';
  let subsection = '';

  const lines = text.split(/\r?\n/);
  for (let rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const end = line.indexOf(']');
      if (end === -1) {
        throw new LocalGitError('unsafe_repo_config', `Repository ${repoTag} has malformed .git/config.`);
      }
      const header = line.slice(1, end).trim();
      const m = header.match(/^([A-Za-z0-9.-]+)(?:\s+"((?:\\.|[^"\\])*)")?$/);
      if (!m) {
        const lower = header.toLowerCase();
        if (lower.startsWith('include') || lower.startsWith('includeif')) {
          throw new LocalGitError(
            'unsafe_repo_config_include',
            `Repository ${repoTag} uses forbidden [include]/[includeIf] in .git/config.`,
          );
        }
        section = lower;
        subsection = '';
      } else {
        section = m[1].toLowerCase();
        subsection = m[2] ? m[2].replace(/\\(.)/g, '$1') : '';
      }
      if (section === 'include' || section === 'includeif') {
        throw new LocalGitError(
          'unsafe_repo_config_include',
          `Repository ${repoTag} uses forbidden [include]/[includeIf] in .git/config.`,
        );
      }
      if (section === 'filter' && isSafeConfigToken(subsection)) {
        filterNames.add(subsection);
      } else if (section === 'diff' && isSafeConfigToken(subsection)) {
        diffNames.add(subsection);
      }
      const trailing = line.slice(end + 1).trim();
      if (!trailing || trailing.startsWith('#') || trailing.startsWith(';')) continue;
      line = trailing;
    }

    const eq = line.indexOf('=');
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    let val = eq === -1 ? 'true' : line.slice(eq + 1).trim();
    // Strip unquoted inline comments.
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    } else {
      const cIdx = val.search(/\s[#;]/);
      if (cIdx !== -1) val = val.slice(0, cIdx).trim();
    }
    const lowerVal = val.toLowerCase();

    if (section === 'core' && !subsection) {
      if (key === 'bare' && BOOL_TRUE.has(lowerVal)) {
        throw new LocalGitError('bare_repo_unsupported', `Repository ${repoTag} is a bare repository (unsupported).`);
      }
      if (key === 'filemode' && process.platform !== 'win32') {
        if (BOOL_FALSE.has(lowerVal)) fileModeTracked = false;
        else if (BOOL_TRUE.has(lowerVal)) fileModeTracked = true;
      }
      if (key === 'autocrlf') {
        autocrlf = lowerVal;
      }
      if (key === 'eol') {
        coreEol = lowerVal;
      }
      if (key === 'worktree' || key === 'attributesfile' || key === 'excludesfile') {
        const allowDevNull =
          (key === 'attributesfile' || key === 'excludesfile') && (val === '/dev/null' || val === 'NUL');
        if (!allowDevNull) {
          const check = checkNoSymlinkPathInsideRepo(repoReal, val);
          if (!check.ok) {
            throw new LocalGitError(
              'unsafe_repo_config',
              `Repository ${repoTag} configures core.${key} outside the allowed repository boundary.`,
            );
          }
          if (key === 'attributesfile') attributesFile = val;
        }
      }
    } else if (section === 'extensions' && !subsection) {
      if (key === 'worktreeconfig' && BOOL_TRUE.has(lowerVal)) {
        throw new LocalGitError(
          'unsafe_repo_config',
          `Repository ${repoTag} enables extensions.worktreeConfig (unsupported).`,
        );
      }
    }
  }

  return {
    fileModeTracked,
    filterNames: [...filterNames].sort(),
    diffNames: [...diffNames].sort(),
    autocrlf,
    coreEol,
    attributesFile,
  };
}

function scanGitMetadataNoSymlinks(dotGit, repoTag) {
  let seen = 0;
  const checkEntry = (targetPath, depth) => {
    seen += 1;
    if (seen > MAX_METADATA_ENTRIES || depth > MAX_METADATA_DEPTH) {
      throw new LocalGitError(
        'git_metadata_scan_limit',
        `Repository ${repoTag} exceeded safe .git metadata scan bounds.`,
      );
    }
    let st;
    try {
      st = lstatSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      throw new LocalGitError('invalid_repo', `Repository ${repoTag} metadata cannot be inspected safely.`);
    }
    if (st.isSymbolicLink()) {
      throw new LocalGitError(
        'git_metadata_symlink_not_allowed',
        `Repository ${repoTag} contains a symlink inside .git metadata (rejected before running Git).`,
      );
    }
    return st;
  };

  for (const file of ['HEAD', 'index', 'config', 'packed-refs']) {
    checkEntry(join(dotGit, file), 0);
  }

  const walkDir = (dirPath, depth) => {
    const st = checkEntry(dirPath, depth);
    if (!st || !st.isDirectory()) return;
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      throw new LocalGitError('invalid_repo', `Repository ${repoTag} metadata directory cannot be listed safely.`);
    }
    for (const entry of entries) {
      const child = join(dirPath, entry.name);
      const childStat = checkEntry(child, depth + 1);
      if (childStat && childStat.isDirectory()) {
        walkDir(child, depth + 1);
      }
    }
  };

  for (const sub of ['info', 'refs', 'objects']) {
    walkDir(join(dotGit, sub), 0);
  }
}

function lstatExists(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    return true;
  }
}

// Pure-Node boundary validation executed BEFORE any git process and before every inspect/load/check.
export function validateLocalRepoRoot(rawPath, repoLabel = '') {
  const repoTag = repoLabel ? `"${sanitizeErrorMessage(repoLabel)}"` : 'selected repository';
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new LocalGitError('invalid_repo', `${repoTag} is not a valid directory.`);
  }
  let repoReal;
  try {
    repoReal = realpathSync(rawPath);
    if (!statSync(repoReal).isDirectory()) {
      throw new LocalGitError('invalid_repo', `${repoTag} is not a directory.`);
    }
  } catch (err) {
    if (err instanceof LocalGitError) throw err;
    throw new LocalGitError('invalid_repo', `${repoTag} does not exist or cannot be accessed.`);
  }

  const dotGit = join(repoReal, '.git');
  let gitStat;
  try {
    gitStat = lstatSync(dotGit);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new LocalGitError(
        'not_repo_root_or_nested_subdir',
        `${repoTag} is not a Git repository root (.git missing; nested subdirectories are rejected).`,
      );
    }
    throw new LocalGitError('invalid_repo', `${repoTag} .git entry cannot be inspected safely.`);
  }
  if (gitStat.isSymbolicLink()) {
    throw new LocalGitError(
      'gitdir_symlink_not_allowed',
      `${repoTag} has a symlink .git directory (rejected before running Git).`,
    );
  }
  if (gitStat.isFile()) {
    throw new LocalGitError(
      'gitfile_unsupported',
      `${repoTag} uses a gitfile (.git file). Linked worktrees and submodules are unsupported for read-boundary safety.`,
    );
  }
  if (!gitStat.isDirectory()) {
    throw new LocalGitError('invalid_repo', `${repoTag} has an invalid .git entry.`);
  }

  if (lstatExists(join(dotGit, 'commondir'))) {
    throw new LocalGitError(
      'commondir_unsupported',
      `${repoTag} uses .git/commondir (unsupported for read-boundary safety).`,
    );
  }
  if (
    lstatExists(join(dotGit, 'objects', 'info', 'alternates')) ||
    lstatExists(join(dotGit, 'objects', 'info', 'http-alternates'))
  ) {
    throw new LocalGitError(
      'alternates_unsupported',
      `${repoTag} uses .git/objects/info/alternates (unsupported for read-boundary safety).`,
    );
  }

  scanGitMetadataNoSymlinks(dotGit, repoTag);

  const configPath = join(dotGit, 'config');
  const configRead = readRegularFileBounded(configPath, MAX_CONFIG_BYTES);
  let configInfo = {
    fileModeTracked: process.platform !== 'win32',
    filterNames: [],
    diffNames: [],
    autocrlf: '',
    coreEol: '',
  };
  if (configRead.ok) {
    configInfo = parseGitConfig(configRead.buffer.toString('utf8'), repoReal, repoTag);
  } else if (configRead.reason !== 'missing') {
    throw new LocalGitError(
      'unsafe_repo_config',
      `Repository ${repoTag} .git/config is unreadable, symlinked, or exceeds 256 KiB.`,
    );
  }

  return { repoReal, dotGit, configInfo };
}

export function createLocalRepoRegistry(repoPaths = []) {
  const list = Array.isArray(repoPaths) ? repoPaths : [];
  const byId = new Map();
  const baseNameCounts = new Map();
  const tempEntries = [];

  for (const rawInput of list) {
    if (typeof rawInput !== 'string' || !rawInput.trim()) continue;
    let canonical = pathResolve(rawInput.trim());
    try {
      canonical = realpathSync(canonical);
    } catch {
      // Keep resolved path solely for deterministic repoId hashing; never exposed publicly.
    }
    const repoId = sha256Hex16(canonical);
    if (byId.has(repoId)) continue;
    const rawName = basename(canonical) || 'repo';
    baseNameCounts.set(rawName, (baseNameCounts.get(rawName) || 0) + 1);
    const entry = {
      repoId,
      rawName,
      name: rawName,
      rawPath: rawInput.trim(),
      realPath: canonical,
      valid: false,
      errorCode: null,
      errorMessage: null,
    };
    byId.set(repoId, entry);
    tempEntries.push(entry);
  }

  const seenNames = new Map();
  for (const entry of tempEntries) {
    if ((baseNameCounts.get(entry.rawName) || 0) > 1) {
      const idx = (seenNames.get(entry.rawName) || 0) + 1;
      seenNames.set(entry.rawName, idx);
      entry.name = idx === 1 ? entry.rawName : `${entry.rawName} (#${idx})`;
    }
    try {
      const checked = validateLocalRepoRoot(entry.rawPath, entry.name);
      entry.realPath = checked.repoReal;
      entry.valid = true;
    } catch (err) {
      entry.valid = false;
      entry.errorCode = err instanceof LocalGitError ? err.code : 'invalid_repo';
      entry.errorMessage = sanitizeErrorMessage(err?.message || 'Repository rejected.');
    }
  }

  return {
    listPublic() {
      return tempEntries.map((e) => {
        try {
          const checked = validateLocalRepoRoot(e.rawPath, e.name);
          e.realPath = checked.repoReal;
          e.valid = true;
          e.errorCode = null;
          e.errorMessage = null;
        } catch (err) {
          e.valid = false;
          e.errorCode = err instanceof LocalGitError ? err.code : 'invalid_repo';
          e.errorMessage = sanitizeErrorMessage(err?.message || 'Repository rejected.');
        }
        return e.valid
          ? { repoId: e.repoId, name: e.name, valid: true }
          : { repoId: e.repoId, name: e.name, valid: false, errorCode: e.errorCode, error: e.errorMessage };
      });
    },
    get(repoId) {
      if (typeof repoId !== 'string' || !byId.has(repoId)) {
        throw new LocalGitError(
          'repo_not_allowed',
          'Repository is not in the explicit --repo allowlist.',
          { status: 403 },
        );
      }
      return byId.get(repoId);
    },
  };
}

function buildCleanGitEnv(repoReal) {
  const env = { ...process.env };
  for (const k of STRIPPED_GIT_ENV_KEYS) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = DEV_NULL;
  env.GIT_ATTR_NOSYSTEM = '1';
  env.GIT_CEILING_DIRECTORIES = dirname(repoReal);
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_EXTERNAL_DIFF = '';
  env.GIT_PAGER = 'cat';
  env.GIT_SSH_COMMAND = 'false';
  return env;
}

function buildCommonGitFlags(configInfo = {}) {
  const flags = [
    '--no-pager',
    '--no-replace-objects',
    '--no-optional-locks',
    '-c',
    'protocol.allow=never',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=',
    '-c',
    'core.pager=cat',
    '-c',
    'diff.external=',
    '-c',
    'credential.helper=',
    '-c',
    `core.attributesFile=${DEV_NULL}`,
  ];
  for (const name of configInfo.filterNames || []) {
    if (!isSafeConfigToken(name)) continue;
    flags.push(
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`,
    );
  }
  for (const name of configInfo.diffNames || []) {
    if (!isSafeConfigToken(name)) continue;
    flags.push('-c', `diff.${name}.textconv=`, '-c', `diff.${name}.command=`);
  }
  return flags;
}

function runGitAsync(repoReal, args, { signal, input = null, configInfo = {}, allowExitCodes = [0] } = {}) {
  const maxOut = MAX_BYTES * 3;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LocalGitError('aborted', 'Local Git operation was cancelled.', { status: 499 }));
      return;
    }
    const fullArgs = [...buildCommonGitFlags(configInfo), ...args];
    const child = spawn('git', fullArgs, {
      cwd: repoReal,
      env: buildCleanGitEnv(repoReal),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited process.
      }
      finishErr(new LocalGitError('aborted', 'Local Git operation was cancelled.', { status: 499 }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > maxOut) {
        try {
          child.kill('SIGTERM');
        } catch {}
        finishErr(new LocalGitError('budget_exceeded', 'Git output exceeded safe memory budget.'));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      if (errLen <= 65536) errChunks.push(chunk);
    });
    child.on('error', () => {
      finishErr(new LocalGitError('git_error', 'Failed to invoke local Git binary.'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(outChunks, Math.min(outLen, maxOut));
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (allowExitCodes.includes(code)) {
        resolve({ code, stdout, stderr });
        return;
      }
      if (
        /missing|promisor|lazy fetch|could not fetch|unable to read|bad object|invalid object|protocol .* (?:disabled|not allowed)/i.test(
          stderr,
        )
      ) {
        reject(
          new LocalGitError(
            'missing_object',
            'Missing local Git object (partial/shallow clone). Fetch full objects locally first.',
          ),
        );
        return;
      }
      reject(new LocalGitError('git_error', 'Local Git read command failed.'));
    });

    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function hashGitBlob(buffer, objectFormat = 'sha1') {
  const algo = objectFormat === 'sha256' ? 'sha256' : 'sha1';
  return createHash(algo)
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest('hex');
}

function isBinaryBuffer(buffer) {
  return buffer.subarray(0, Math.min(buffer.length, BINARY_PROBE_BYTES)).includes(0);
}

function normalizePosixMode(statMode, fileModeTracked, { forceUnverifiable = false } = {}) {
  if (!fileModeTracked) return { normalizedMode: null, modeUnverifiable: false };
  if (forceUnverifiable || typeof statMode !== 'number' || !Number.isFinite(statMode)) {
    return { normalizedMode: null, modeUnverifiable: true };
  }
  // Exact Git create_ce_mode() rule on POSIX: check ONLY the owner execute bit (0o100).
  return {
    normalizedMode: (statMode & 0o100) !== 0 ? '100755' : '100644',
    modeUnverifiable: false,
  };
}

function detectSymlinkContainment(repoReal, symlinkPath, linkStat) {
  try {
    const resolved = realpathSync(symlinkPath);
    return isPathInside(repoReal, resolved) ? 'symlink' : 'symlink_outside_repo';
  } catch {
    try {
      const target = readlinkSync(symlinkPath);
      const absTarget = isAbsolute(target) ? pathResolve(target) : pathResolve(dirname(symlinkPath), target);
      if (linkStat?.isSymbolicLink() && !isPathInside(repoReal, absTarget)) {
        return 'symlink_outside_repo';
      }
      return 'symlink';
    } catch {
      return 'symlink_outside_repo';
    }
  }
}

function readWorkingTreeEntry(repoReal, relPath, { objectFormat, fileModeTracked, testHooks } = {}) {
  if (!isSafeRelativeFilePath(relPath)) {
    return { kind: 'unverified', reason: 'invalid_path' };
  }
  const parts = relPath.split('/');
  let cur = repoReal;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { kind: 'missing' };
      }
      return { kind: 'unverified', reason: 'read_error' };
    }
    if (st.isSymbolicLink()) {
      const reason = detectSymlinkContainment(repoReal, cur, st);
      return { kind: 'unverified', reason };
    }
    if (i === parts.length - 1) {
      if (st.isDirectory()) return { kind: 'directory' };
      if (!st.isFile()) return { kind: 'unverified', reason: 'read_error' };
    } else if (!st.isDirectory()) {
      return { kind: 'missing' };
    }
  }

  let fd;
  try {
    fd = openSync(cur, O_RDONLY | O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: 'unverified', reason: 'read_error' };
    const parentReal = realpathSync(dirname(cur));
    if (!isPathInside(repoReal, parentReal)) {
      return { kind: 'unverified', reason: 'symlink_outside_repo' };
    }
    const forceUnverifiable = Boolean(testHooks?.isModeUnverifiable?.(relPath));
    const { normalizedMode, modeUnverifiable } = normalizePosixMode(stat.mode, fileModeTracked, {
      forceUnverifiable,
    });
    if (stat.size > MAX_FILE) {
      return {
        kind: 'unverified',
        reason: 'file_too_large',
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
        normalizedMode,
        modeUnverifiable,
      };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), 65536));
    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_FILE) {
        return {
          kind: 'unverified',
          reason: 'file_too_large',
          size: total,
          mtimeMs: Math.trunc(stat.mtimeMs),
          normalizedMode,
          modeUnverifiable,
        };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buffer = Buffer.concat(chunks, total);
    return {
      kind: 'file',
      size: buffer.length,
      mtimeMs: Math.trunc(stat.mtimeMs),
      buffer,
      oid: hashGitBlob(buffer, objectFormat),
      binary: isBinaryBuffer(buffer),
      normalizedMode,
      modeUnverifiable,
    };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { kind: 'missing' };
    if (err?.code === 'ELOOP') return { kind: 'unverified', reason: 'symlink' };
    return { kind: 'unverified', reason: 'read_error' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

async function readObjectSizesBatch(repoReal, oids, configInfo, signal) {
  const unique = [...new Set(oids.filter(Boolean))];
  const sizes = new Map();
  if (!unique.length) return sizes;
  const res = await runGitAsync(
    repoReal,
    ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    {
      configInfo,
      signal,
      input: unique.map((oid) => `${oid}\n`).join(''),
    },
  );
  const lines = res.stdout.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < unique.length; i += 1) {
    const oid = unique[i];
    const line = (lines[i] || '').trim();
    if (!line || line.endsWith(' missing')) {
      sizes.set(oid, { missing: true });
      continue;
    }
    const parts = line.split(/\s+/);
    const size = Number(parts[2]);
    if (parts[0] !== oid || !parts[1] || !Number.isFinite(size)) {
      sizes.set(oid, { missing: true });
      continue;
    }
    sizes.set(oid, { missing: false, type: parts[1], size });
  }
  return sizes;
}

async function inspectAttributeSources(repoReal, dotGit, configInfo, candidatePaths, indexInfo = null, signal = null) {
  const sources = [
    {
      key: '.git/info/attributes',
      fullPath: join(dotGit, 'info', 'attributes'),
      baseDir: '',
      inRepoTree: false,
    },
    {
      key: '.gitattributes',
      fullPath: join(repoReal, '.gitattributes'),
      baseDir: '',
      inRepoTree: true,
    },
  ];

  const dirs = new Set();
  for (const p of candidatePaths) {
    let cur = dirname(p);
    while (cur && cur !== '.' && !dirs.has(cur)) {
      dirs.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  const sortedDirs = [...dirs].sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const d of sortedDirs) {
    sources.push({
      key: `${d}/.gitattributes`,
      fullPath: join(repoReal, d, '.gitattributes'),
      baseDir: d,
      inRepoTree: true,
    });
  }

  if (configInfo?.attributesFile) {
    const resolved = isAbsolute(configInfo.attributesFile)
      ? pathResolve(configInfo.attributesFile)
      : pathResolve(repoReal, configInfo.attributesFile);
    sources.push({
      key: 'core.attributesFile',
      fullPath: resolved,
      baseDir: '',
      inRepoTree: true,
    });
  }

  const sourceStates = [];
  const unreadableSources = [];
  const pendingIndexAttrs = [];
  let hasReadableSource = false;
  let resolvedAttributesFile = '';

  // When a repo-tree .gitattributes file is absent on disk, Git falls back to the index entry.
  const inspectIndexFallback = (src) => {
    if (!src.inRepoTree || src.key === 'core.attributesFile') {
      sourceStates.push([src.key, 'missing']);
      return;
    }
    if (indexInfo?.conflicts?.has(src.key)) {
      sourceStates.push([src.key, 'unreadable', 'index_conflict']);
      unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'index_conflict' });
      return;
    }
    if (indexInfo?.stage0?.has(src.key)) {
      const idxEntry = indexInfo.stage0.get(src.key);
      if (!idxEntry.mode?.startsWith('100')) {
        sourceStates.push([src.key, 'unreadable', 'index_not_regular_file']);
        unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'index_not_regular_file' });
        return;
      }
      pendingIndexAttrs.push({ src, oid: idxEntry.oid });
      return;
    }
    sourceStates.push([src.key, 'missing']);
  };

  for (const src of sources) {
    if (src.inRepoTree) {
      const check = checkNoSymlinkPathInsideRepo(repoReal, src.fullPath);
      if (!check.ok) {
        const reason = check.reason === 'outside_repo' ? 'symlink' : check.reason;
        sourceStates.push([src.key, 'unreadable', reason]);
        unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason });
        continue;
      }
    }

    let st;
    try {
      st = lstatSync(src.fullPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        inspectIndexFallback(src);
      } else {
        sourceStates.push([src.key, 'unreadable', 'read_error']);
        unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'read_error' });
      }
      continue;
    }

    if (st.isSymbolicLink()) {
      sourceStates.push([src.key, 'unreadable', 'symlink']);
      unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'symlink' });
      continue;
    }

    const res = readRegularFileBounded(src.fullPath, MAX_ATTR_BYTES);
    if (res.ok) {
      sourceStates.push([src.key, 'ok', sha256Full(res.buffer)]);
      hasReadableSource = true;
      if (src.key === 'core.attributesFile') resolvedAttributesFile = src.fullPath;
    } else if (res.reason === 'missing') {
      inspectIndexFallback(src);
    } else {
      sourceStates.push([src.key, 'unreadable', res.reason]);
      unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: res.reason });
    }
  }

  if (pendingIndexAttrs.length > 0) {
    let sizeMap = null;
    try {
      sizeMap = await readObjectSizesBatch(
        repoReal,
        pendingIndexAttrs.map((x) => x.oid),
        configInfo,
        signal,
      );
    } catch (err) {
      if (err?.code === 'aborted') throw err;
      for (const { src } of pendingIndexAttrs) {
        sourceStates.push([src.key, 'unreadable', 'read_error']);
        unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'read_error' });
      }
    }
    if (sizeMap) {
      for (const { src, oid } of pendingIndexAttrs) {
        const meta = sizeMap.get(oid);
        if (!meta || meta.missing || meta.type !== 'blob') {
          sourceStates.push([src.key, 'unreadable', 'missing_object']);
          unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'missing_object' });
        } else if (meta.size > MAX_ATTR_BYTES) {
          sourceStates.push([src.key, 'unreadable', 'too_large']);
          unreadableSources.push({ key: src.key, baseDir: src.baseDir, reason: 'too_large' });
        } else {
          sourceStates.push([src.key, 'index_ok', oid, meta.size]);
          hasReadableSource = true;
        }
      }
    }
  }

  sourceStates.sort(([a], [b]) => a.localeCompare(b));
  return { sourceStates, unreadableSources, hasReadableSource, resolvedAttributesFile };
}

async function evaluateConversionRulesForPaths(
  repoReal,
  dotGit,
  configInfo,
  candidatePaths,
  indexInfo = null,
  signal = null,
) {
  const inspected = await inspectAttributeSources(
    repoReal,
    dotGit,
    configInfo,
    candidatePaths,
    indexInfo,
    signal,
  );
  const rulesDetected = new Set();
  const affectedPaths = new Set();
  const unverifiedPaths = new Map(); // path -> rules array
  const unverifiableAttrPaths = new Map(); // path -> unreadable source keys
  const perPathRules = [];

  const hasAutoCrlf = configInfo.autocrlf === 'true' || configInfo.autocrlf === 'input';
  if (hasAutoCrlf) rulesDetected.add(`core.autocrlf=${configInfo.autocrlf}`);
  if (configInfo.coreEol) rulesDetected.add(`core.eol=${configInfo.coreEol}`);

  for (const relPath of candidatePaths) {
    const matchedSources = inspected.unreadableSources
      .filter((s) => s.baseDir === '' || relPath.startsWith(s.baseDir + '/'))
      .map((s) => s.key);
    if (matchedSources.length > 0) {
      unverifiableAttrPaths.set(relPath, matchedSources);
    }
  }

  const verifiablePaths = candidatePaths.filter((p) => !unverifiableAttrPaths.has(p));
  const attrMapByPath = new Map();

  if (verifiablePaths.length > 0 && inspected.hasReadableSource) {
    const attrArgs = inspected.resolvedAttributesFile
      ? ['-c', `core.attributesFile=${inspected.resolvedAttributesFile}`]
      : [];
    try {
      const res = await runGitAsync(
        repoReal,
        [
          ...attrArgs,
          'check-attr',
          '--stdin',
          '-z',
          'filter',
          'working-tree-encoding',
          'eol',
          'text',
          'ident',
          '--',
        ],
        {
          configInfo,
          signal,
          input: verifiablePaths.join('\0') + '\0',
        },
      );
      const tokens = res.stdout.toString('utf8').split('\0');
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        const rawPath = tokens[i];
        const attrName = tokens[i + 1];
        const rawValue = tokens[i + 2];
        if (!rawPath || !attrName) continue;
        if (rawValue === 'unspecified' || rawValue === 'unset') continue;
        if (!attrMapByPath.has(rawPath)) attrMapByPath.set(rawPath, {});
        attrMapByPath.get(rawPath)[attrName] = rawValue === 'set' ? true : rawValue;
      }
    } catch (err) {
      if (err?.code === 'aborted') throw err;
      for (const relPath of verifiablePaths) {
        unverifiableAttrPaths.set(relPath, ['check_attr_error']);
      }
    }
  }

  for (const relPath of verifiablePaths) {
    if (unverifiableAttrPaths.has(relPath)) continue;
    const resolved = attrMapByPath.get(relPath) || {};
    const fileUnverifiedReasons = [];
    const fileRuleLabels = [];
    let fileAffected = hasAutoCrlf;

    if (typeof resolved.filter === 'string' && resolved.filter) {
      const label = `filter=${resolved.filter}`;
      rulesDetected.add(label);
      fileUnverifiedReasons.push(label);
      fileRuleLabels.push(label);
      fileAffected = true;
    }
    if (typeof resolved['working-tree-encoding'] === 'string' && resolved['working-tree-encoding']) {
      const label = `working-tree-encoding=${resolved['working-tree-encoding']}`;
      rulesDetected.add(label);
      fileUnverifiedReasons.push(label);
      fileRuleLabels.push(label);
      fileAffected = true;
    }
    if (typeof resolved.eol === 'string' && resolved.eol) {
      const label = `eol=${resolved.eol}`;
      rulesDetected.add(label);
      fileRuleLabels.push(label);
      fileAffected = true;
    }
    if (resolved.text === true) {
      rulesDetected.add('text');
      fileRuleLabels.push('text');
      fileAffected = true;
    } else if (resolved.text === 'auto') {
      rulesDetected.add('text=auto');
      fileRuleLabels.push('text=auto');
      fileAffected = true;
    }
    if (resolved.ident === true) {
      rulesDetected.add('ident');
      fileRuleLabels.push('ident');
      fileAffected = true;
    }

    if (fileRuleLabels.length > 0) {
      perPathRules.push([relPath, fileRuleLabels.sort()]);
    }
    if (fileAffected) affectedPaths.add(relPath);
    if (fileUnverifiedReasons.length > 0) unverifiedPaths.set(relPath, fileUnverifiedReasons);
  }

  return {
    active: rulesDetected.size > 0,
    rulesDetected: [...rulesDetected].sort(),
    affectedPaths: [...affectedPaths].sort(),
    unverifiedPaths,
    unverifiableAttrPaths,
    perPathRules,
    attrSourceStates: inspected.sourceStates,
  };
}

function buildConversionRulesDigest(configInfo, conv) {
  return sha256Full(
    JSON.stringify({
      autocrlf: configInfo?.autocrlf || '',
      coreEol: configInfo?.coreEol || '',
      fileModeTracked: Boolean(configInfo?.fileModeTracked),
      rulesDetected: conv?.rulesDetected || [],
      affectedPaths: conv?.affectedPaths || [],
      unverifiedEntries: conv?.unverifiedPaths
        ? [...conv.unverifiedPaths.entries()].sort(([a], [b]) => a.localeCompare(b))
        : [],
      unverifiableAttrEntries: conv?.unverifiableAttrPaths
        ? [...conv.unverifiableAttrPaths.entries()].sort(([a], [b]) => a.localeCompare(b))
        : [],
      attrSourceStates: conv?.attrSourceStates || [],
      perPathRules: conv?.perPathRules || [],
    }),
  );
}

async function getObjectFormat(repoReal, configInfo, signal) {
  try {
    const res = await runGitAsync(repoReal, ['rev-parse', '--show-object-format'], {
      configInfo,
      signal,
    });
    const fmt = res.stdout.toString('utf8').trim();
    return fmt === 'sha256' ? 'sha256' : 'sha1';
  } catch (err) {
    if (err?.code === 'aborted') throw err;
    return 'sha1';
  }
}

async function resolveHeadState(repoReal, configInfo, signal) {
  let headRef = 'HEAD';
  try {
    const sym = await runGitAsync(repoReal, ['rev-parse', '--abbrev-ref', 'HEAD'], {
      configInfo,
      signal,
      allowExitCodes: [0, 128],
    });
    if (sym.code === 0) {
      const name = sym.stdout.toString('utf8').trim();
      if (name) headRef = name;
    }
  } catch (err) {
    if (err?.code === 'aborted') throw err;
  }

  const verified = await runGitAsync(
    repoReal,
    ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
    { configInfo, signal, allowExitCodes: [0, 128] },
  );
  if (verified.code !== 0) {
    return { unbornHead: true, headSha: '', headRef };
  }
  return {
    unbornHead: false,
    headSha: verified.stdout.toString('utf8').trim(),
    headRef,
  };
}

async function resolveCommitRef(repoReal, ref, configInfo, signal, label = 'ref') {
  const safe = validateRefName(ref, label);
  const res = await runGitAsync(
    repoReal,
    ['rev-parse', '--verify', '--end-of-options', `${safe}^{commit}`],
    { configInfo, signal, allowExitCodes: [0, 128] },
  );
  if (res.code !== 0) {
    throw new LocalGitError('missing_ref', `Ref "${safe}" was not found in repository.`, {
      details: { ref: safe, label },
    });
  }
  return { ref: safe, sha: res.stdout.toString('utf8').trim() };
}

async function listRefs(repoReal, configInfo, signal) {
  const res = await runGitAsync(
    repoReal,
    ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads', 'refs/remotes'],
    { configInfo, signal },
  );
  const refs = [];
  for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
    if (!line) continue;
    const nul = line.indexOf('\0');
    if (nul === -1) continue;
    const name = line.slice(0, nul).trim();
    const sha = line.slice(nul + 1).trim();
    if (name && sha) refs.push({ name, sha });
  }
  return refs;
}

async function readCommitTreeMap(repoReal, commitSha, configInfo, signal) {
  const map = new Map();
  if (!commitSha) return map;
  const res = await runGitAsync(repoReal, ['ls-tree', '-rlz', '--full-tree', commitSha], {
    configInfo,
    signal,
  });
  for (const entry of res.stdout.toString('utf8').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const path = normalizePosix(entry.slice(tab + 1));
    const [mode, type, oid, sizeStr] = entry.slice(0, tab).trim().split(/\s+/);
    const size = Number(sizeStr);
    map.set(path, { path, mode, type, oid, size: Number.isFinite(size) ? size : null });
  }
  return map;
}

async function readIndexMap(repoReal, configInfo, signal) {
  const res = await runGitAsync(repoReal, ['ls-files', '--stage', '-z'], { configInfo, signal });
  const raw = res.stdout.toString('utf8');
  const stage0 = new Map();
  const conflicts = new Map(); // path -> Set(stages)
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const path = normalizePosix(entry.slice(tab + 1));
    const [mode, oid, stageStr] = entry.slice(0, tab).trim().split(/\s+/);
    const stage = Number(stageStr);
    if (stage === 0) {
      stage0.set(path, { path, mode, oid, stage: 0 });
    } else if (stage === 1 || stage === 2 || stage === 3) {
      if (!conflicts.has(path)) conflicts.set(path, new Set());
      conflicts.get(path).add(stage);
    }
  }
  // If a path appears in conflict stages, treat it solely as conflicted (never guess stage 0).
  for (const p of conflicts.keys()) stage0.delete(p);
  return { raw, stage0, conflicts };
}

async function readUntrackedPaths(repoReal, configInfo, signal) {
  const res = await runGitAsync(repoReal, ['ls-files', '--others', '--exclude-standard', '-z'], {
    configInfo,
    signal,
  });
  const paths = [];
  for (const entry of res.stdout.toString('utf8').split('\0')) {
    if (!entry) continue;
    const norm = normalizePosix(entry);
    if (norm) paths.push(norm);
  }
  return paths.sort();
}

function parseNameStatusZ(rawBuffer) {
  const tokens = rawBuffer.toString('utf8').split('\0');
  const renamed = new Map(); // newPath -> oldPath
  const statusMap = new Map(); // path -> status
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i++];
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = normalizePosix(tokens[i++] || '');
      const newPath = normalizePosix(tokens[i++] || '');
      if (newPath) {
        statusMap.set(newPath, code.startsWith('R') ? 'renamed' : 'copied');
        if (code.startsWith('R') && oldPath) renamed.set(newPath, oldPath);
      }
    } else {
      const path = normalizePosix(tokens[i++] || '');
      if (path) {
        const mapped =
          code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'M' ? 'modified' : 'changed';
        statusMap.set(path, mapped);
      }
    }
  }
  return { renamed, statusMap };
}

async function readCommitRenames(repoReal, baseSha, headSha, configInfo, signal) {
  if (!baseSha || !headSha) return { renamed: new Map(), statusMap: new Map() };
  const res = await runGitAsync(
    repoReal,
    ['diff-tree', '-r', '-M', '--name-status', '--no-ext-diff', '--no-textconv', '-z', baseSha, headSha],
    { configInfo, signal },
  );
  return parseNameStatusZ(res.stdout);
}

async function readCachedRenames(repoReal, headSha, configInfo, signal) {
  if (!headSha) return { renamed: new Map(), statusMap: new Map() };
  const res = await runGitAsync(
    repoReal,
    ['diff-index', '--cached', '-M', '--name-status', '--no-ext-diff', '--no-textconv', '-z', headSha],
    { configInfo, signal },
  );
  return parseNameStatusZ(res.stdout);
}

async function readBlobsBatch(repoReal, oids, configInfo, signal) {
  const unique = [...new Set(oids.filter(Boolean))];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const res = await runGitAsync(repoReal, ['cat-file', '--batch'], {
    configInfo,
    signal,
    input: unique.map((oid) => `${oid}\n`).join(''),
  });
  const data = res.stdout;
  let offset = 0;
  for (const oid of unique) {
    const nl = data.indexOf(10, offset);
    const header = (nl === -1 ? data.toString('ascii', offset) : data.toString('ascii', offset, nl)).trim();
    if (!header || header.endsWith(' missing')) {
      blobs.set(oid, { missing: true });
      offset = nl === -1 ? data.length : nl + 1;
      continue;
    }
    const parts = header.split(/\s+/);
    const size = Number(parts[2]);
    if (nl === -1 || parts[0] !== oid || parts[1] !== 'blob' || !Number.isFinite(size)) {
      throw new LocalGitError('git_error', 'Unexpected Git blob object header.');
    }
    const start = nl + 1;
    const buf = data.subarray(start, start + size);
    blobs.set(oid, { missing: false, size, buffer: buf, binary: isBinaryBuffer(buf) });
    offset = start + size + 1;
  }
  return blobs;
}

function inDir(relPath, dir) {
  if (!dir) return true;
  return relPath.startsWith(dir + '/');
}

function stripDir(relPath, dir) {
  return dir ? relPath.slice(dir.length + 1) : relPath;
}

function isSupportedSource(relPath) {
  return !ignored(relPath) && (/\.(?:[cm]?[jt]sx?)$/i.test(relPath) && !/\.d\.[cm]?ts$/i.test(relPath) || relPath === 'tsconfig.json');
}

function computeTrackedLayerState(repoReal, headMap, indexInfo, dir, { objectFormat, fileModeTracked, testHooks }) {
  const trackedSet = new Set();
  for (const p of headMap.keys()) if (inDir(p, dir)) trackedSet.add(p);
  for (const p of indexInfo.stage0.keys()) if (inDir(p, dir)) trackedSet.add(p);
  for (const p of indexInfo.conflicts.keys()) if (inDir(p, dir)) trackedSet.add(p);

  const workEntries = new Map();
  for (const p of [...trackedSet].sort()) {
    if (indexInfo.conflicts.has(p)) continue;
    const idx = indexInfo.stage0.get(p);
    if (idx && (idx.mode === '120000' || idx.mode === '160000')) {
      workEntries.set(p, readWorkingTreeEntry(repoReal, p, { objectFormat, fileModeTracked, testHooks }));
      continue;
    }
    workEntries.set(p, readWorkingTreeEntry(repoReal, p, { objectFormat, fileModeTracked, testHooks }));
  }

  const stagedPaths = [];
  const unstagedPaths = [];
  const revertedInWorkingPaths = [];
  const modeChangeUnstaged = [];
  const modeChangeStaged = [];
  const conflictPaths = [...indexInfo.conflicts.keys()].filter((p) => inDir(p, dir)).sort();

  for (const p of [...trackedSet].sort()) {
    if (indexInfo.conflicts.has(p)) continue;
    const h = headMap.get(p);
    const ix = indexInfo.stage0.get(p);
    const w = workEntries.get(p);

    const hMode = h?.mode || null;
    const ixMode = ix?.mode || null;
    const hOid = h?.oid || null;
    const ixOid = ix?.oid || null;

    const stagedContentChanged = Boolean(hOid !== ixOid);
    // Git always records mode changes between HEAD and index regardless of core.fileMode.
    const stagedModeChanged = Boolean(
      h &&
        ix &&
        hMode.startsWith('100') &&
        ixMode.startsWith('100') &&
        hMode !== ixMode,
    );
    const isStaged = stagedContentChanged || stagedModeChanged;
    if (isStaged) {
      stagedPaths.push(p);
      if (!stagedContentChanged && stagedModeChanged) {
        modeChangeStaged.push({ path: p, oldMode: hMode, newMode: ixMode, bucket: 'staged', contentUnchanged: true });
      }
    }

    let isUnstaged = false;
    if (ix && w) {
      if (w.kind === 'missing') {
        isUnstaged = true;
      } else if (w.kind === 'unverified') {
        isUnstaged = true;
      } else if (w.kind === 'file') {
        const wOid = w.oid;
        const wMode = fileModeTracked ? w.normalizedMode : null;
        const contentDiff = wOid !== ixOid;
        // core.fileMode governs ONLY working-tree mode comparisons (index -> working).
        const modeDiff = Boolean(
          fileModeTracked &&
            ixMode.startsWith('100') &&
            (w.modeUnverifiable || (wMode && wMode !== ixMode)),
        );
        if (contentDiff || modeDiff) {
          isUnstaged = true;
          if (!contentDiff && modeDiff && !w.modeUnverifiable) {
            modeChangeUnstaged.push({
              path: p,
              oldMode: ixMode,
              newMode: wMode,
              bucket: 'unstaged',
              contentUnchanged: true,
            });
          }
        }
        // Detect staged change reverted in working tree (HEAD === Working !== Index).
        // When core.fileMode=false, working tree inherits index mode per Git so staged mode edits are not reverted.
        const effectiveWorkMode = fileModeTracked ? wMode : ixMode;
        if (
          isStaged &&
          h &&
          w.oid === hOid &&
          (!fileModeTracked || !w.modeUnverifiable) &&
          effectiveWorkMode === hMode
        ) {
          revertedInWorkingPaths.push(p);
        }
      }
    } else if (!ix && h && w && w.kind === 'file' && w.oid === hOid) {
      // Staged deletion, file still matches HEAD on disk.
      revertedInWorkingPaths.push(p);
    }
    if (isUnstaged) unstagedPaths.push(p);
  }

  return {
    workEntries,
    stagedPaths,
    unstagedPaths,
    revertedInWorkingPaths,
    conflictPaths,
    modeChangeStaged,
    modeChangeUnstaged,
  };
}

function sha256Full(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

async function computeSnapshotParts({
  repoReal,
  dotGit,
  configInfo,
  headState,
  baseSha,
  headRefSha,
  mergeBaseSha,
  indexInfo,
  untrackedPaths,
  workEntries,
  dir,
  scopeMode,
  includeUntracked,
  direct,
  fileModeTracked,
  objectFormat,
  signal = null,
  testHooks,
}) {
  const headDigest = sha256Full(
    JSON.stringify({
      unbornHead: headState.unbornHead,
      headRef: headState.headRef,
      headSha: headState.headSha,
      baseSha: baseSha || '',
      targetHeadSha: headRefSha || headState.headSha,
      mergeBaseSha: mergeBaseSha || '',
    }),
  );
  const indexDigest = sha256Full(indexInfo.raw);

  const trackedWorkRows = [];
  const trackedModeRows = [];
  const workPaths = [...workEntries.keys()].filter((p) => inDir(p, dir)).sort();
  for (const p of workPaths) {
    const w = workEntries.get(p);
    if (w.kind === 'file') {
      trackedWorkRows.push([p, 'file', w.oid]);
      if (fileModeTracked) {
        trackedModeRows.push([p, w.modeUnverifiable ? 'unverifiable' : w.normalizedMode]);
      }
    } else if (w.kind === 'unverified') {
      trackedWorkRows.push([p, 'unverified', w.reason, w.size ?? null, w.mtimeMs ?? null]);
      if (fileModeTracked && (w.normalizedMode || w.modeUnverifiable)) {
        trackedModeRows.push([p, w.modeUnverifiable ? 'unverifiable' : w.normalizedMode]);
      }
    } else {
      trackedWorkRows.push([p, w.kind]);
    }
  }

  const untrackedRows = [];
  if (includeUntracked && scopeMode === 'working') {
    for (const p of untrackedPaths) {
      if (!inDir(p, dir)) continue;
      const w = readWorkingTreeEntry(repoReal, p, { objectFormat, fileModeTracked, testHooks });
      if (w.kind === 'file') {
        untrackedRows.push([p, 'file', w.oid]);
        if (fileModeTracked) {
          trackedModeRows.push([p, w.modeUnverifiable ? 'unverifiable' : w.normalizedMode]);
        }
      } else if (w.kind === 'unverified') {
        untrackedRows.push([p, 'unverified', w.reason, w.size ?? null]);
      } else {
        untrackedRows.push([p, w.kind]);
      }
    }
  }

  const parts = {
    head: headDigest,
  };
  let conv = null;
  if (scopeMode === 'staged') {
    parts.index = indexDigest;
  } else if (scopeMode === 'unstaged' || scopeMode === 'working') {
    parts.index = indexDigest;
    if (scopeMode === 'unstaged') {
      parts.working_tree = sha256Full(JSON.stringify(trackedWorkRows));
    } else {
      parts.working_tree = sha256Full(JSON.stringify([...trackedWorkRows, ...untrackedRows]));
      if (includeUntracked) {
        parts.untracked = sha256Full(JSON.stringify(untrackedPaths.filter((p) => inDir(p, dir))));
      }
    }
    if (fileModeTracked) parts.working_tree_mode = sha256Full(JSON.stringify(trackedModeRows));
    const candidateAttrPaths = new Set();
    for (const p of workPaths) candidateAttrPaths.add(p);
    if (includeUntracked && scopeMode === 'working') {
      for (const p of untrackedPaths) {
        if (inDir(p, dir)) candidateAttrPaths.add(p);
      }
    }
    conv = await evaluateConversionRulesForPaths(
      repoReal,
      dotGit,
      configInfo || { autocrlf: '', coreEol: '', fileModeTracked },
      [...candidateAttrPaths].sort(),
      indexInfo,
      signal,
    );
    parts.conversion_rules = buildConversionRulesDigest(
      configInfo || { autocrlf: '', coreEol: '', fileModeTracked },
      conv,
    );
  }

  const fingerprint = sha256Full(
    JSON.stringify({
      scopeMode,
      dir,
      includeUntracked: Boolean(includeUntracked),
      direct: Boolean(direct),
      parts,
    }),
  );
  return { fingerprint, parts, conv };
}

function diffPartNames(prevParts = {}, nextParts = {}) {
  const keys = new Set([...Object.keys(prevParts), ...Object.keys(nextParts)]);
  const changed = [];
  for (const k of [...keys].sort()) {
    if (prevParts[k] !== nextParts[k]) changed.push(k);
  }
  return changed;
}

export async function inspectLocalRepo(entry, { dir = '', signal = null, testHooks = null } = {}) {
  const safeDir = validateDirOption(dir);
  const { repoReal, dotGit, configInfo } = validateLocalRepoRoot(entry.rawPath, entry.name);
  const objectFormat = await getObjectFormat(repoReal, configInfo, signal);
  const headState = await resolveHeadState(repoReal, configInfo, signal);
  const refs = await listRefs(repoReal, configInfo, signal);
  const headMap = headState.unbornHead
    ? new Map()
    : await readCommitTreeMap(repoReal, headState.headSha, configInfo, signal);
  const indexInfo = await readIndexMap(repoReal, configInfo, signal);
  const untrackedAll = await readUntrackedPaths(repoReal, configInfo, signal);
  const untrackedInDir = untrackedAll.filter((p) => inDir(p, safeDir));

  const layers = computeTrackedLayerState(repoReal, headMap, indexInfo, safeDir, {
    objectFormat,
    fileModeTracked: configInfo.fileModeTracked,
    testHooks,
  });

  const defaultBase = refs.find((r) => r.name === 'main')?.name ||
    refs.find((r) => r.name === 'master')?.name ||
    headState.headRef ||
    refs[0]?.name ||
    'HEAD';

  return {
    repoId: entry.repoId,
    name: entry.name,
    valid: true,
    dir: safeDir,
    unbornHead: headState.unbornHead,
    headRef: headState.headRef,
    headSha: headState.headSha,
    defaultBase,
    defaultHead: 'HEAD',
    objectFormat,
    fileModeTracked: configInfo.fileModeTracked,
    refs,
    buckets: {
      committed: 0,
      staged: layers.stagedPaths.length,
      unstaged: layers.unstagedPaths.length,
      untracked: untrackedInDir.length,
      conflicts: layers.conflictPaths.length,
    },
  };
}

function pairExactRenames(deletedEntries, addedEntries) {
  const renames = new Map(); // newPath -> oldPath
  const byOid = new Map();
  for (const d of deletedEntries) {
    if (!d.oid) continue;
    if (!byOid.has(d.oid)) byOid.set(d.oid, []);
    byOid.get(d.oid).push(d.path);
  }
  const usedDeleted = new Set();
  for (const a of addedEntries) {
    if (!a.oid || !byOid.has(a.oid)) continue;
    const match = byOid.get(a.oid).find((p) => !usedDeleted.has(p));
    if (match) {
      usedDeleted.add(match);
      renames.set(a.path, match);
    }
  }
  return renames;
}

function buildRenameMap(rawEntries, knownRenames) {
  const renamed = new Map(knownRenames);
  const deleted = rawEntries.filter((e) => e.status === 'deleted' && e.oldOid);
  const added = rawEntries.filter((e) => e.status === 'added' && e.newOid);
  const paired = pairExactRenames(
    deleted.map((d) => ({ path: d.path, oid: d.oldOid })),
    added.map((a) => ({ path: a.path, oid: a.newOid })),
  );
  for (const [newP, oldP] of paired.entries()) {
    if (!renamed.has(newP)) renamed.set(newP, oldP);
  }
  return renamed;
}

export async function loadLocalGitReview(entry, opts = {}) {
  const scopeMode = opts.scopeMode || 'commits';
  if (!VALID_SCOPES.has(scopeMode)) {
    throw new LocalGitError('invalid_scope', 'Unsupported Local Git scope mode.');
  }
  const safeDir = validateDirOption(opts.dir);
  const direct = Boolean(opts.direct);
  const includeUntracked = Boolean(opts.includeUntracked && scopeMode === 'working');
  const signal = opts.signal || null;
  const testHooks = opts.testHooks || null;
  const task = typeof opts.task === 'string' ? opts.task : '';

  const initialRoot = validateLocalRepoRoot(entry.rawPath, entry.name);
  const objectFormat = await getObjectFormat(initialRoot.repoReal, initialRoot.configInfo, signal);

  const captureState = async () => {
    const { repoReal, dotGit, configInfo } = validateLocalRepoRoot(entry.rawPath, entry.name);
    const headState = await resolveHeadState(repoReal, configInfo, signal);
    let baseRef = '';
    let baseSha = '';
    let mergeBaseSha = '';
    let headRef = headState.headRef;
    let headSha = headState.headSha;
    let baseMap = new Map();

    if (scopeMode === 'commits') {
      if (headState.unbornHead) {
        throw new LocalGitError('missing_ref', 'Repository has no commits yet (unborn HEAD).');
      }
      const headResolved = await resolveCommitRef(
        repoReal,
        opts.headRef || 'HEAD',
        configInfo,
        signal,
        'headRef',
      );
      const baseResolved = await resolveCommitRef(
        repoReal,
        opts.baseRef || 'main',
        configInfo,
        signal,
        'baseRef',
      );
      headRef = headResolved.ref;
      headSha = headResolved.sha;
      baseRef = baseResolved.ref;
      if (direct) {
        baseSha = baseResolved.sha;
        mergeBaseSha = baseResolved.sha;
      } else {
        const mb = await runGitAsync(repoReal, ['merge-base', '--', baseResolved.sha, headResolved.sha], {
          configInfo,
          signal,
        });
        mergeBaseSha = mb.stdout.toString('utf8').trim();
        baseSha = mergeBaseSha;
      }
      baseMap = await readCommitTreeMap(repoReal, baseSha, configInfo, signal);
    }

    const headMap =
      scopeMode === 'commits'
        ? await readCommitTreeMap(repoReal, headSha, configInfo, signal)
        : headState.unbornHead
          ? new Map()
          : await readCommitTreeMap(repoReal, headState.headSha, configInfo, signal);

    const indexInfo = await readIndexMap(repoReal, configInfo, signal);
    const untrackedAll = await readUntrackedPaths(repoReal, configInfo, signal);
    const untrackedInDir = untrackedAll.filter((p) => inDir(p, safeDir));

    const layers = computeTrackedLayerState(repoReal, headMap, indexInfo, safeDir, {
      objectFormat,
      fileModeTracked: configInfo.fileModeTracked,
      testHooks,
    });

    const snap = await computeSnapshotParts({
      repoReal,
      dotGit,
      configInfo,
      headState,
      baseSha,
      headRefSha: headSha,
      mergeBaseSha,
      indexInfo,
      untrackedPaths: untrackedAll,
      workEntries: layers.workEntries,
      dir: safeDir,
      scopeMode,
      includeUntracked,
      direct,
      fileModeTracked: configInfo.fileModeTracked,
      objectFormat,
      signal,
      testHooks,
    });

    return {
      repoReal,
      dotGit,
      configInfo,
      headState,
      baseRef,
      baseSha,
      mergeBaseSha,
      headRef,
      headSha,
      baseMap,
      headMap,
      indexInfo,
      untrackedAll,
      untrackedInDir,
      layers,
      snap,
      conv: snap.conv,
    };
  };

  // Phase 1 snapshot (T1) before reading contents or running static analysis.
  const t1 = await captureState();
  const { repoReal, dotGit, configInfo } = t1;
  if (typeof testHooks?.onAfterT1 === 'function') {
    await testHooks.onAfterT1({ repoReal, scopeMode, t1 });
  }

  const coverage = { analyzed: [], skipped: [], unverified: [] };
  const modeChanges = [];
  const baseFiles = new Map();
  const headFiles = new Map();
  const blobsToRead = [];
  const pendingPairs = [];

  const buckets = {
    committed: 0,
    staged: t1.layers.stagedPaths.length,
    unstaged: t1.layers.unstagedPaths.length,
    untracked: t1.untrackedInDir.length,
    conflicts: t1.layers.conflictPaths.length,
  };

  let rawByteComparison = { active: false, rulesDetected: [], affectedPaths: [] };

  const pushUniqueUnverified = (item) => {
    if (!coverage.unverified.some((x) => x.path === item.path && x.reason === item.reason)) {
      coverage.unverified.push(item);
    }
  };
  const pushUniqueSkipped = (item) => {
    if (!coverage.skipped.some((x) => x.path === item.path && x.reason === item.reason)) {
      coverage.skipped.push(item);
    }
  };

  if (scopeMode === 'commits') {
    const { renamed } = await readCommitRenames(repoReal, t1.baseSha, t1.headSha, configInfo, signal);
    const allPaths = new Set();
    for (const p of t1.baseMap.keys()) if (inDir(p, safeDir)) allPaths.add(p);
    for (const p of t1.headMap.keys()) if (inDir(p, safeDir)) allPaths.add(p);

    const changedPaths = [];
    for (const p of [...allPaths].sort()) {
      const a = t1.baseMap.get(p);
      const b = t1.headMap.get(p);
      if (!a && !b) continue;
      if (a && b && a.oid === b.oid && a.mode === b.mode) continue;
      changedPaths.push(p);
    }
    buckets.committed = changedPaths.length;

    const deletedSet = new Set(changedPaths.filter((p) => t1.baseMap.has(p) && !t1.headMap.has(p)));
    const renamedOldSources = new Set();
    for (const p of changedPaths) {
      const oldP = renamed.get(p);
      if (oldP && deletedSet.has(oldP) && inDir(oldP, safeDir)) renamedOldSources.add(oldP);
    }

    for (const p of changedPaths) {
      if (renamedOldSources.has(p)) continue;
      const oldP = renamed.get(p);
      const a = oldP && t1.baseMap.has(oldP) ? t1.baseMap.get(oldP) : t1.baseMap.get(p);
      const b = t1.headMap.get(p);
      const displayPath = stripDir(p, safeDir);
      const displayPrev = oldP && oldP !== p ? stripDir(oldP, safeDir) : null;

      if (a?.mode === '160000' || b?.mode === '160000') {
        pushUniqueUnverified({ path: displayPath, previousPath: displayPrev, reason: 'submodule' });
        continue;
      }
      if (a?.mode === '120000' || b?.mode === '120000') {
        pushUniqueUnverified({ path: displayPath, previousPath: displayPrev, reason: 'symlink' });
        continue;
      }
      if (!displayPrev && a && b && a.oid === b.oid && a.mode !== b.mode) {
        modeChanges.push({
          path: displayPath,
          oldMode: a.mode,
          newMode: b.mode,
          bucket: 'commits',
          contentUnchanged: true,
        });
        continue;
      }
      if (ignored(displayPath)) {
        pushUniqueSkipped({ path: displayPath, previousPath: displayPrev, reason: 'ignored_dir' });
        continue;
      }
      if (!isSupportedSource(displayPath)) {
        pushUniqueSkipped({ path: displayPath, previousPath: displayPrev, reason: 'non_source' });
        continue;
      }
      if ((a && a.size > MAX_FILE) || (b && b.size > MAX_FILE)) {
        pushUniqueUnverified({ path: displayPath, previousPath: displayPrev, reason: 'file_too_large' });
        continue;
      }
      if (a?.oid) blobsToRead.push(a.oid);
      if (b?.oid) blobsToRead.push(b.oid);
      pendingPairs.push({
        path: displayPath,
        previousPath: displayPrev,
        oldOid: a?.oid || null,
        newOid: b?.oid || null,
        status: !a ? 'added' : !b ? 'deleted' : displayPrev ? 'renamed' : 'modified',
        bucket: 'commits',
      });
    }
  } else if (scopeMode === 'staged') {
    const { renamed } = t1.headState.unbornHead
      ? { renamed: new Map() }
      : await readCachedRenames(repoReal, t1.headState.headSha, configInfo, signal);

    for (const p of t1.layers.conflictPaths) {
      pushUniqueUnverified({
        path: stripDir(p, safeDir),
        reason: 'index_conflict',
        stages: [...t1.indexInfo.conflicts.get(p)].sort(),
      });
    }

    const stagedSet = new Set(t1.layers.stagedPaths);
    const deletedSet = new Set(t1.layers.stagedPaths.filter((p) => t1.headMap.has(p) && !t1.indexInfo.stage0.has(p)));
    const renamedOldSources = new Set();
    for (const p of stagedSet) {
      const oldP = renamed.get(p);
      if (oldP && deletedSet.has(oldP) && inDir(oldP, safeDir)) renamedOldSources.add(oldP);
    }

    for (const p of t1.layers.stagedPaths) {
      if (renamedOldSources.has(p)) continue;
      const oldP = renamed.get(p);
      const a = oldP && t1.headMap.has(oldP) ? t1.headMap.get(oldP) : t1.headMap.get(p);
      const b = t1.indexInfo.stage0.get(p);
      const displayPath = stripDir(p, safeDir);
      const displayPrev = oldP && oldP !== p ? stripDir(oldP, safeDir) : null;

      if (a?.mode === '160000' || b?.mode === '160000') {
        pushUniqueUnverified({ path: displayPath, previousPath: displayPrev, reason: 'submodule' });
        continue;
      }
      if (a?.mode === '120000' || b?.mode === '120000') {
        pushUniqueUnverified({ path: displayPath, previousPath: displayPrev, reason: 'symlink' });
        continue;
      }
      if (!displayPrev && a && b && a.oid === b.oid && a.mode !== b.mode) {
        modeChanges.push({
          path: displayPath,
          oldMode: a.mode,
          newMode: b.mode,
          bucket: 'staged',
          contentUnchanged: true,
        });
        continue;
      }
      if (ignored(displayPath)) {
        pushUniqueSkipped({ path: displayPath, previousPath: displayPrev, reason: 'ignored_dir' });
        continue;
      }
      if (!isSupportedSource(displayPath)) {
        pushUniqueSkipped({ path: displayPath, previousPath: displayPrev, reason: 'non_source' });
        continue;
      }
      if (a?.oid) blobsToRead.push(a.oid);
      if (b?.oid) blobsToRead.push(b.oid);
      pendingPairs.push({
        path: displayPath,
        previousPath: displayPrev,
        oldOid: a?.oid || null,
        newOid: b?.oid || null,
        status: !a ? 'added' : !b ? 'deleted' : displayPrev ? 'renamed' : 'modified',
        bucket: 'staged',
      });
    }
  } else {
    // Working-tree modes: 'unstaged' (Index -> Working) or 'working' (HEAD -> Working).
    const isWorkingMode = scopeMode === 'working';
    const conv =
      t1.conv ||
      (await evaluateConversionRulesForPaths(repoReal, dotGit, configInfo, [], t1.indexInfo, signal));
    rawByteComparison = {
      active: conv.active,
      rulesDetected: conv.rulesDetected,
      affectedPaths: conv.affectedPaths.map((p) => stripDir(p, safeDir)),
    };

    for (const p of t1.layers.conflictPaths) {
      pushUniqueUnverified({
        path: stripDir(p, safeDir),
        reason: 'index_conflict',
        stages: [...t1.indexInfo.conflicts.get(p)].sort(),
      });
    }

    const revertedSet = new Set(t1.layers.revertedInWorkingPaths);
    if (isWorkingMode) {
      for (const p of t1.layers.revertedInWorkingPaths) {
        pushUniqueUnverified({
          path: stripDir(p, safeDir),
          reason: 'staged_reverted_in_working',
        });
      }
    }

    const stagedSet = new Set(t1.layers.stagedPaths);
    const unstagedSet = new Set(t1.layers.unstagedPaths);
    const relevantPaths = new Set(
      isWorkingMode ? [...t1.layers.stagedPaths, ...t1.layers.unstagedPaths] : [...t1.layers.unstagedPaths],
    );
    if (includeUntracked) {
      for (const p of t1.untrackedInDir) relevantPaths.add(p);
    }

    const untrackedSet = new Set(t1.untrackedInDir);
    const rawDiffEntries = [];

    for (const p of [...relevantPaths].sort()) {
      if (t1.layers.conflictPaths.includes(p)) continue;
      if (isWorkingMode && revertedSet.has(p)) continue;

      const displayPath = stripDir(p, safeDir);
      const isUntracked = untrackedSet.has(p);
      const baseEntry = isUntracked ? null : isWorkingMode ? t1.headMap.get(p) : t1.indexInfo.stage0.get(p);
      const workEntry = isUntracked
        ? readWorkingTreeEntry(repoReal, p, { objectFormat, fileModeTracked: configInfo.fileModeTracked, testHooks })
        : t1.layers.workEntries.get(p);

      // Attribute sources that cannot be inspected safely fail closed and lock ready.
      if (conv.unverifiableAttrPaths?.has(p)) {
        pushUniqueUnverified({
          path: displayPath,
          reason: 'attributes_unverifiable',
          sources: conv.unverifiableAttrPaths.get(p),
        });
        continue;
      }

      // Content conversion filter/encoding cannot be verified without running repo filters.
      if (conv.unverifiedPaths.has(p) && workEntry?.kind !== 'missing') {
        pushUniqueUnverified({
          path: displayPath,
          reason: 'content_conversion_unverified_raw_bytes',
          rules: conv.unverifiedPaths.get(p),
        });
        continue;
      }

      if (baseEntry?.mode === '160000') {
        pushUniqueUnverified({ path: displayPath, reason: 'submodule' });
        continue;
      }
      if (baseEntry?.mode === '120000') {
        pushUniqueUnverified({ path: displayPath, reason: 'symlink' });
        continue;
      }
      if (workEntry?.kind === 'unverified') {
        pushUniqueUnverified({ path: displayPath, reason: workEntry.reason });
        continue;
      }
      if (workEntry?.kind === 'directory') {
        if (baseEntry) pushUniqueUnverified({ path: displayPath, reason: 'read_error' });
        continue;
      }
      if (configInfo.fileModeTracked && workEntry?.kind === 'file' && workEntry.modeUnverifiable) {
        pushUniqueUnverified({ path: displayPath, reason: 'mode_unverifiable' });
        continue;
      }

      const oldOid = baseEntry?.oid || null;
      const newOid = workEntry?.kind === 'file' ? workEntry.oid : null;
      const oldMode = baseEntry?.mode || null;
      const indexEntry = isUntracked ? null : t1.indexInfo.stage0.get(p);
      // In working mode (HEAD -> working), when core.fileMode=false a tracked file inherits its index mode (matching Git).
      const newMode =
        workEntry?.kind === 'file'
          ? configInfo.fileModeTracked
            ? workEntry.normalizedMode
            : indexEntry?.mode || null
          : null;
      const contentChanged = oldOid !== newOid;
      const modeChanged = Boolean(
        baseEntry &&
          workEntry?.kind === 'file' &&
          oldMode?.startsWith('100') &&
          newMode?.startsWith('100') &&
          oldMode !== newMode &&
          (configInfo.fileModeTracked || isWorkingMode),
      );

      if (!contentChanged && !modeChanged) continue;

      const fileBucket = isUntracked
        ? 'untracked'
        : stagedSet.has(p) && unstagedSet.has(p)
          ? 'staged+unstaged'
          : stagedSet.has(p)
            ? 'staged'
            : 'unstaged';

      if (!contentChanged && modeChanged) {
        modeChanges.push({
          path: displayPath,
          oldMode,
          newMode,
          bucket: fileBucket,
          contentUnchanged: true,
        });
        continue;
      }

      rawDiffEntries.push({
        path: p,
        displayPath,
        oldOid,
        newOid,
        workEntry,
        status: !baseEntry ? 'added' : !newOid ? 'deleted' : 'modified',
        bucket: fileBucket,
      });
    }

    const renameMap = buildRenameMap(rawDiffEntries, new Map());
    const deletedSet = new Set(rawDiffEntries.filter((e) => e.status === 'deleted').map((e) => e.path));
    const renamedOldSources = new Set();
    for (const e of rawDiffEntries) {
      const oldP = renameMap.get(e.path);
      if (oldP && deletedSet.has(oldP)) renamedOldSources.add(oldP);
    }

    const byFullPath = new Map(rawDiffEntries.map((e) => [e.path, e]));
    for (const e of rawDiffEntries) {
      if (renamedOldSources.has(e.path)) continue;
      const oldP = renameMap.get(e.path);
      const oldEntry = oldP ? byFullPath.get(oldP) : null;
      const displayPrev = oldP && oldP !== e.path ? stripDir(oldP, safeDir) : null;
      const effOldOid = oldEntry ? oldEntry.oldOid : e.oldOid;

      if (ignored(e.displayPath)) {
        pushUniqueSkipped({ path: e.displayPath, previousPath: displayPrev, reason: 'ignored_dir' });
        continue;
      }
      if (e.workEntry?.kind === 'file' && e.workEntry.binary) {
        pushUniqueSkipped({ path: e.displayPath, previousPath: displayPrev, reason: 'binary' });
        continue;
      }
      if (!isSupportedSource(e.displayPath)) {
        pushUniqueSkipped({ path: e.displayPath, previousPath: displayPrev, reason: 'non_source' });
        continue;
      }
      if (effOldOid) blobsToRead.push(effOldOid);
      pendingPairs.push({
        path: e.displayPath,
        previousPath: displayPrev,
        oldOid: effOldOid,
        newOid: e.newOid,
        workEntry: e.workEntry,
        status: displayPrev ? 'renamed' : e.status,
        bucket: e.bucket,
      });
    }
  }

  // Read needed Git blobs in one batch.
  const blobMap = await readBlobsBatch(repoReal, blobsToRead, configInfo, signal);

  let baseCount = 0;
  let headCount = 0;
  let baseBytes = 0;
  let headBytes = 0;

  for (const item of pendingPairs) {
    const oldBlob = item.oldOid ? blobMap.get(item.oldOid) : null;
    if (oldBlob?.missing) {
      pushUniqueUnverified({ path: item.path, previousPath: item.previousPath, reason: 'missing_object' });
      continue;
    }
    if (oldBlob && oldBlob.size > MAX_FILE) {
      pushUniqueUnverified({ path: item.path, previousPath: item.previousPath, reason: 'file_too_large' });
      continue;
    }
    if (oldBlob?.binary) {
      pushUniqueSkipped({ path: item.path, previousPath: item.previousPath, reason: 'binary' });
      continue;
    }

    let newBuffer = null;
    if (item.workEntry) {
      if (item.workEntry.kind === 'file') {
        newBuffer = item.workEntry.buffer;
      }
    } else if (item.newOid) {
      const newBlob = blobMap.get(item.newOid);
      if (newBlob?.missing) {
        pushUniqueUnverified({ path: item.path, previousPath: item.previousPath, reason: 'missing_object' });
        continue;
      }
      if (newBlob && newBlob.size > MAX_FILE) {
        pushUniqueUnverified({ path: item.path, previousPath: item.previousPath, reason: 'file_too_large' });
        continue;
      }
      if (newBlob?.binary) {
        pushUniqueSkipped({ path: item.path, previousPath: item.previousPath, reason: 'binary' });
        continue;
      }
      newBuffer = newBlob?.buffer || null;
    }

    if (oldBlob?.buffer) {
      baseCount += 1;
      baseBytes += oldBlob.buffer.length;
    }
    if (newBuffer) {
      headCount += 1;
      headBytes += newBuffer.length;
    }
    if (baseCount > MAX_FILES || headCount > MAX_FILES || baseBytes > MAX_BYTES || headBytes > MAX_BYTES) {
      throw new LocalGitError(
        'budget_exceeded',
        'Repository diff exceeds 3,500 files or 20 MiB per side. Narrow down using a subdirectory.',
      );
    }

    if (oldBlob?.buffer) baseFiles.set(item.path, oldBlob.buffer.toString('utf8'));
    if (newBuffer) headFiles.set(item.path, newBuffer.toString('utf8'));
    coverage.analyzed.push({
      path: item.path,
      ...(item.previousPath ? { previousPath: item.previousPath } : {}),
      status: item.status,
      bucket: item.bucket,
    });
  }

  // Ensure skipped/unverified paths are never presented as add/delete.
  for (const s of coverage.skipped) {
    baseFiles.delete(s.path);
    headFiles.delete(s.path);
  }
  for (const u of coverage.unverified) {
    baseFiles.delete(u.path);
    headFiles.delete(u.path);
  }

  const hasAnything =
    coverage.analyzed.length > 0 ||
    coverage.skipped.length > 0 ||
    coverage.unverified.length > 0 ||
    modeChanges.length > 0;

  if (!hasAnything) {
    throw new LocalGitError('no_diff', 'No changes found in the selected scope.', {
      details: { scopeMode, buckets },
    });
  }

  const incompleteReasons = [];
  if (coverage.unverified.length > 0) {
    for (const u of coverage.unverified) {
      if (!incompleteReasons.includes(u.reason)) incompleteReasons.push(u.reason);
    }
  }

  const displayBase = scopeMode === 'commits' ? t1.baseRef : scopeMode === 'unstaged' ? 'index' : 'HEAD';
  const displayHead =
    scopeMode === 'commits'
      ? t1.headRef
      : scopeMode === 'staged'
        ? 'index'
        : includeUntracked
          ? 'working+untracked'
          : 'working';
  const baseShaOut =
    scopeMode === 'commits' ? t1.baseSha : scopeMode === 'unstaged' ? '' : t1.headState.headSha;
  const headShaOut = scopeMode === 'commits' ? t1.headSha : t1.headState.headSha;

  const model = analyze(baseFiles, headFiles, {
    repo: entry.name,
    ...(safeDir ? { dir: safeDir } : {}),
    base: displayBase,
    head: displayHead,
    baseSha: baseShaOut,
    headSha: headShaOut,
    title: `${entry.name} · ${scopeMode}`,
    task,
    scope: 'local_git',
    skipped: coverage.skipped.map((s) => s.path),
    localGit: {
      provider: 'local_git',
      repoId: entry.repoId,
      repoName: entry.name,
      scopeMode,
      dir: safeDir,
      direct,
      includeUntracked,
      unbornHead: t1.headState.unbornHead,
      baseRef: displayBase,
      headRef: displayHead,
      baseSha: baseShaOut,
      headSha: headShaOut,
      mergeBaseSha: scopeMode === 'commits' ? t1.mergeBaseSha : '',
      fileModeTracked: configInfo.fileModeTracked,
      objectFormat,
      snapshotFingerprint: t1.snap.fingerprint,
      snapshotParts: t1.snap.parts,
      capturedAt: new Date().toISOString(),
      buckets,
      modeChanges,
      rawByteComparison,
      coverage,
      incompleteScope: coverage.unverified.length > 0,
      incompleteReasons,
    },
  });

  // Phase 2 snapshot (T2) immediately after reading & analysis.
  if (typeof testHooks?.onBeforeT2 === 'function') {
    await testHooks.onBeforeT2({ repoReal, scopeMode, t1 });
  }
  const t2 = await captureState();
  if (t1.snap.fingerprint !== t2.snap.fingerprint) {
    const changedParts = diffPartNames(t1.snap.parts, t2.snap.parts);
    throw new LocalGitError(
      'source_changed',
      'Repository changed while reading snapshot. Partial result discarded.',
      { status: 409, details: { changedParts } },
    );
  }

  return model;
}

export async function checkLocalGitSnapshot(entry, opts = {}) {
  const scopeMode = opts.scopeMode || 'commits';
  if (!VALID_SCOPES.has(scopeMode)) {
    throw new LocalGitError('invalid_scope', 'Unsupported Local Git scope mode.');
  }
  const safeDir = validateDirOption(opts.dir);
  const direct = Boolean(opts.direct);
  const includeUntracked = Boolean(opts.includeUntracked && scopeMode === 'working');
  const expectedFingerprint =
    typeof opts.expectedFingerprint === 'string' ? opts.expectedFingerprint.trim() : '';
  const expectedParts = opts.expectedParts && typeof opts.expectedParts === 'object' ? opts.expectedParts : {};
  const signal = opts.signal || null;
  const testHooks = opts.testHooks || null;

  const { repoReal, dotGit, configInfo } = validateLocalRepoRoot(entry.rawPath, entry.name);
  const objectFormat = await getObjectFormat(repoReal, configInfo, signal);
  const headState = await resolveHeadState(repoReal, configInfo, signal);

  let baseSha = '';
  let mergeBaseSha = '';
  let headRefSha = headState.headSha;
  if (scopeMode === 'commits') {
    if (headState.unbornHead) {
      return {
        changed: true,
        code: 'source_changed',
        currentFingerprint: '',
        changedParts: ['head'],
        checkedAt: new Date().toISOString(),
      };
    }
    const headResolved = await resolveCommitRef(
      repoReal,
      opts.headRef || 'HEAD',
      configInfo,
      signal,
      'headRef',
    );
    const baseResolved = await resolveCommitRef(
      repoReal,
      opts.baseRef || 'main',
      configInfo,
      signal,
      'baseRef',
    );
    headRefSha = headResolved.sha;
    if (direct) {
      baseSha = baseResolved.sha;
      mergeBaseSha = baseResolved.sha;
    } else {
      const mb = await runGitAsync(repoReal, ['merge-base', '--', baseResolved.sha, headResolved.sha], {
        configInfo,
        signal,
      });
      mergeBaseSha = mb.stdout.toString('utf8').trim();
      baseSha = mergeBaseSha;
    }
  }

  const headMap = headState.unbornHead
    ? new Map()
    : await readCommitTreeMap(repoReal, headState.headSha, configInfo, signal);
  const indexInfo = await readIndexMap(repoReal, configInfo, signal);
  const untrackedAll = await readUntrackedPaths(repoReal, configInfo, signal);
  const layers = computeTrackedLayerState(repoReal, headMap, indexInfo, safeDir, {
    objectFormat,
    fileModeTracked: configInfo.fileModeTracked,
    testHooks,
  });
  const snap = await computeSnapshotParts({
    repoReal,
    dotGit,
    configInfo,
    headState,
    baseSha,
    headRefSha,
    mergeBaseSha,
    indexInfo,
    untrackedPaths: untrackedAll,
    workEntries: layers.workEntries,
    dir: safeDir,
    scopeMode,
    includeUntracked,
    direct,
    fileModeTracked: configInfo.fileModeTracked,
    objectFormat,
    signal,
    testHooks,
  });

  const changed = snap.fingerprint !== expectedFingerprint;
  const changedParts = changed ? diffPartNames(expectedParts, snap.parts) : [];
  return {
    changed,
    code: changed ? 'source_changed' : 'ok',
    currentFingerprint: snap.fingerprint,
    changedParts,
    checkedAt: new Date().toISOString(),
  };
}
