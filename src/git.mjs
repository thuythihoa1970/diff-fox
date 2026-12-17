import { execFileSync } from 'node:child_process';
import { includeFile, MAX_FILE, MAX_BYTES, checkSize } from './input.mjs';

function git(cwd, args, input) {
  return execFileSync('git', ['--no-pager', '--no-replace-objects', ...args], {
    cwd,
    maxBuffer: MAX_BYTES * 3,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
export function resolve(cwd, ref) {
  return git(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .toString()
    .trim();
}

// Use immutable blobs, never check out the PR or invoke project scripts.
export function readTree(cwd, hash, dir = '') {
  if (dir && (dir.startsWith('/') || dir.split('/').some((s) => !s || s === '.' || s === '..')))
    throw new Error('Use a repository-relative --dir without ".."');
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
  if (dir && !inventory.size) throw new Error('Directory missing at ' + hash.slice(0, 8) + ': ' + dir);
  const data = git(cwd, ['cat-file', '--batch'], selected.map((s) => s.oid + '\n').join(''));
  let offset = 0;
  const files = new Map();
  for (const { path, oid, size } of selected) {
    const start = data.indexOf(10, offset) + 1;
    if (data.toString('ascii', offset, start - 1) !== oid + ' blob ' + size)
      throw new Error('Unexpected Git object');
    files.set(path, data.toString('utf8', start, start + size));
    offset = start + size + 1;
  }
  return { files, skipped, inventory };
}

export function snapshots(cwd, base, head, dir = '', direct = false) {
  const baseRef = resolve(cwd, base),
    headSha = resolve(cwd, head);
  const baseSha = direct ? baseRef : git(cwd, ['merge-base', baseRef, headSha]).toString().trim();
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
