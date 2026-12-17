import { diffLines } from 'diff';
export function fileDiff(before = '', after = '') {
  let added = 0,
    removed = 0;
  // Bound diff work on generated files. Fall back to full replacement.
  const chunks = diffLines(before, after, { maxEditLength: 1800 }) || [
    { removed: true, value: before },
    { added: true, value: after },
  ];
  for (const c of chunks) {
    const count = c.value ? c.value.split('\n').length - Number(c.value.endsWith('\n')) : 0;
    if (c.added) added += count;
    if (c.removed) removed += count;
  }
  return { added, removed, chunks };
}

export function taskLines(task) {
  return task
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, ''))
    .filter((s) => s && !s.startsWith('# '));
}
