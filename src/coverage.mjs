// Direct traceability only. A missing link is a question, never proof of scope creep.
export function coverage(model, rows) {
  const linked = new Set(rows.filter((r) => r.kind === 'task').flatMap((r) => r.ids));
  const changed = model.nodes.filter((n) => n.state !== 'same' || n.rewired);
  const unlinked = changed.filter((n) => !linked.has(n.id));
  const removed = model.edges.filter((e) => e.state === 'removed' && e.kind !== 'ref');
  const conditions = model.edges.filter(
    (e) =>
      e.state === 'modified' &&
      JSON.stringify(e.old.map((s) => s.guard)) !== JSON.stringify(e.current.map((s) => s.guard)),
  );
  return { changed, unlinked, removed, conditions };
}
