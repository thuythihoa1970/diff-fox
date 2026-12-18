import { execFileSync } from 'node:child_process';
import { includeFile, MAX_FILE, MAX_BYTES, checkSize } from './input.mjs';

function gitError(message, code = 'git_error') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function gitMissingObjectError(path = '') {
  return gitError(
    'Thiếu đối tượng Git cục bộ (partial/shallow clone). DiffFox không tự tải từ remote; hãy fetch đủ commit và blob cục bộ trước.' +
      (path ? ' (' + path + ')' : ''),
    'git_missing_object',
  );
}

function firstNonEmptyLine(text) {
  return (
    String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || ''
  );
}

function git(cwd, args, input) {
  try {
    return execFileSync(
      'git',
      ['--no-pager', '--no-replace-objects', '-c', 'protocol.allow=never', ...args],
      {
        cwd,
        maxBuffer: MAX_BYTES * 3,
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
    );
  } catch (e) {
    const stderr = Buffer.isBuffer(e?.stderr)
      ? e.stderr.toString('utf8')
      : String(e?.stderr || e?.message || '');
    if (
      /missing|promisor|lazy fetch|could not fetch|unable to read|bad object|invalid object|protocol .* (?:disabled|not allowed)|transport .* not allowed|fetch-pack|upload-pack/i.test(
        stderr,
      )
    ) {
      throw gitMissingObjectError();
    }
    throw gitError(firstNonEmptyLine(stderr) || 'Git command failed.', 'git_error');
  }
}
export function resolve(cwd, ref) {
  return git(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .toString()
    .trim();
}

export function resolveRange(cwd, base, head, direct = false) {
  const baseRef = resolve(cwd, base),
    headSha = resolve(cwd, head);
  const baseSha = direct ? baseRef : git(cwd, ['merge-base', baseRef, headSha]).toString().trim();
  return { baseSha, headSha };
}

// Use immutable blobs, never check out the PR or invoke project scripts.
export function readTree(cwd, hash, dir = '') {
  if (dir && (dir.startsWith('/') || dir.split('/').some((s) => !s || s === '.' || s === '..')))
    throw gitError('Use a repository-relative --dir without ".."', 'cli_error');
  const prefix = dir ? dir + '/' : '';
  const raw = git(cwd, ['ls-tree', '-rlz', '--full-tree', hash]).toString('utf8');
  const selected = [],
    inventory = new Map(),
    skipped = new Map();
  let bytes = 0;
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t'),
      full = entry.slice(tab + 1);
    if (!full.startsWith(prefix)) continue;
    const path = full.slice(prefix.length);
    const [mode, type, oid, size] = entry.slice(0, tab).trim().split(/\s+/);
    inventory.set(path, oid);
    if (!includeFile(path) || !mode.startsWith('100') || type !== 'blob' || Number(size) > MAX_FILE) {
      skipped.set(path, oid);
      continue;
    }
    selected.push({ path, oid, size: Number(size) });
    checkSize(selected.length, (bytes += Number(size)));
  }
  if (dir && !inventory.size)
    throw gitError('Directory missing at ' + hash.slice(0, 8) + ': ' + dir, 'git_error');
  const data = selected.length
    ? git(cwd, ['cat-file', '--batch'], selected.map((s) => s.oid + '\n').join(''))
    : Buffer.alloc(0);
  let offset = 0;
  const files = new Map();
  for (const { path, oid, size } of selected) {
    const nl = data.indexOf(10, offset);
    const header = (nl === -1 ? data.toString('ascii', offset) : data.toString('ascii', offset, nl)).trim();
    if (header === oid + ' missing' || header.endsWith(' missing')) {
      throw gitMissingObjectError(path);
    }
    if (nl === -1 || header !== oid + ' blob ' + size) {
      throw gitError('Unexpected Git object', 'git_error');
    }
    const start = nl + 1;
    files.set(path, data.toString('utf8', start, start + size));
    offset = start + size + 1;
  }
  return { files, skipped, inventory };
}

export function snapshots(cwd, base, head, dir = '', direct = false) {
  const { baseSha, headSha } = resolveRange(cwd, base, head, direct);
  const a = readTree(cwd, baseSha, dir),
    b = readTree(cwd, headSha, dir);
  const skipped = [...new Set([...a.skipped.keys(), ...b.skipped.keys()])].filter(
    (p) => a.inventory.get(p) !== b.inventory.get(p),
  );
  // If either side was excluded, don't present the other side as a deletion or an addition.
  for (const p of skipped) {
    a.files.delete(p);
    b.files.delete(p);
  }
  return { base: a.files, head: b.files, baseSha, headSha, skipped };
}
