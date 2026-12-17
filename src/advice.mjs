import { evaluate } from './decisions.mjs';
import { reviewSignals } from './ai.mjs';
// Advice is a pure function of report evidence and explicit reviewer decisions.
// A heuristic never becomes a blocking finding without human confirmation.
export const labels = {
  changes: 'Nên yêu cầu sửa',
  review: 'Cần kiểm tra thêm',
  ready: 'Đủ bằng chứng để reviewer cân nhắc merge',
};
export const tiers = {
  block: 'Cần sửa',
  check: 'Cần xác minh',
  tip: 'Nên cải thiện',
  accepted: 'Đã xác minh',
};

export function validateChecks(data, headSha) {
  if (!headSha || data?.headSha !== headSha)
    throw new Error('Kết quả kiểm thử không khớp commit HEAD của PR.');
  if (
    !Array.isArray(data.checks) ||
    !data.checks.length ||
    data.checks.some(
      (c) =>
        typeof c?.name !== 'string' ||
        !c.name.trim() ||
        !['passed', 'failed', 'pending'].includes(c.status) ||
        ['detail', 'suggestion', 'path', 'symbol'].some((k) => c[k] != null && typeof c[k] !== 'string') ||
        (c.line != null && (!Number.isInteger(c.line) || c.line < 1)),
    )
  )
    throw new Error('Kết quả kiểm thử không đúng định dạng.');
  return data.checks;
}

export function difference(before, after) {
  const counts = new Map();
  const id = (d) => JSON.stringify([d.path, d.code, d.text]);
  for (const d of before) counts.set(id(d), (counts.get(id(d)) || 0) + 1);
  return after.filter((d) => {
    const k = id(d);
    if (!counts.get(k)) return true;
    counts.set(k, counts.get(k) - 1);
    return false;
  });
}
function thresholdTests(before, after) {
  const limits = [
    ...new Set(
      [
        ...String(before).matchAll(/(?:<=?|>=?|===?)\s*(-?\d+(?:\.\d+)?)\b/g),
        ...String(after).matchAll(/(?:<=?|>=?|===?)\s*(-?\d+(?:\.\d+)?)\b/g),
      ].map((m) => m[1]),
    ),
  ];
  if (!limits.length) return 'Thử cả nhánh đúng và sai. Đối chiếu kết quả với yêu cầu cũ và mới.';
  const examples = limits.slice(0, 2).flatMap((value) => {
    const step = 10 ** -(value.split('.')[1]?.length || 0);
    return [-1, 0, 1].map((i) => Number((Number(value) + step * i).toFixed(8)));
  });
  return (
    'Thêm test biên, thử các giá trị ' +
    [...new Set(examples)].join(', ') +
    '. Xác nhận nhánh cần chạy theo task.'
  );
}
function condition(text) {
  return text || 'không có điều kiện trực tiếp';
}
const short = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
const changed = (a, b) => short(a) !== short(b);
function isProductionNode(n) {
  return n && !n.test && n.current;
}
const marker = (path, line) => (path ? path + (line ? ':' + line : '') : '');

export function findings(model) {
  const out = [],
    nodes = new Map(model.nodes.map((n) => [n.id, n]));
  const add = (kind, id, title, detail, action, location = '', node = '', rule = '') => {
    out.push({ kind, id, title, detail, action, location, node, rule });
  };
  const checks = model.metadata.checks || [];
  for (const [i, c] of checks.entries()) {
    if (c.status === 'passed') continue;
    const failed = c.status === 'failed';
    add(
      failed ? 'block' : 'check',
      'test:' + i,
      (failed ? 'Test thất bại · ' : 'Chờ kết quả · ') + c.name,
      c.detail || (failed ? 'Kết quả kiểm thử trong báo cáo là failed.' : 'Chưa có kết quả cuối cùng.'),
      c.suggestion ||
        (failed
          ? 'Sửa nguyên nhân và chạy lại test này trên commit mới.'
          : 'Đợi kiểm thử hoàn tất trước khi kết luận.'),
      marker(c.path, c.line),
      c.symbol,
      'test',
    );
  }
  const diag = model.stats.diagnostics;
  const current = diag.filter((d) => d.side === 'current');
  const fresh = difference(
    diag.filter((d) => d.side === 'old'),
    current,
  );
  for (const d of fresh)
    add(
      'block',
      'syntax:' + out.length,
      'Lỗi cú pháp mới',
      d.text,
      'Sửa cú pháp ở dòng này rồi chạy lại trình biên dịch và DiffFox.',
      marker(d.path, d.line),
      '',
      'syntax',
    );
  if (current.length > fresh.length)
    add(
      'check',
      'baseline',
      'Lỗi cú pháp có sẵn',
      'Có ' +
        (current.length - fresh.length) +
        ' lỗi cú pháp tương tự bản trước. Sơ đồ có thể thiếu liên kết.',
      'Kiểm tra bằng cấu hình dự án để xác nhận phạm vi bị ảnh hưởng.',
      '',
      '',
      'baseline',
    );
  for (const d of model.stats.contracts || []) {
    const args = [2554, 2555, 2556].includes(d.code);
    add(
      'check',
      'contract:' + out.length,
      args ? 'Lời gọi có thể sai số đối số' : 'Kiểm tra liên kết tới khai báo',
      'TS' + d.code + ' · ' + d.text,
      args
        ? 'So sánh chữ ký hàm mới với lời gọi này. Cập nhật đối số hoặc giữ tương thích cho nơi gọi cũ.'
        : 'Kiểm tra tên export, import và đường dẫn. Chạy kiểm tra kiểu bằng cấu hình thực của dự án.',
      marker(d.path, d.line),
      d.owner,
      'contract',
    );
  }

  const covered = new Set();
  for (const edge of model.edges) {
    const n = nodes.get(edge.from),
      to = nodes.get(edge.to);
    if (!isProductionNode(n) || !to || edge.kind === 'ref') continue;
    const k = JSON.stringify([edge.from, edge.to, edge.kind]);
    if (edge.state === 'removed') {
      const site = edge.old[0];
      const still = n.current.examples?.find((x) => x.name === site.expr);
      add(
        'check',
        'lost:' + k,
        still ? 'Không còn xác định được đích gọi ' + to.name : 'Mất liên kết tới ' + to.name,
        still
          ? `${n.name} vẫn gọi ${still.name} ở dòng ${still.line}, nhưng bản mới không tìm được đích cũ.`
          : `Trước PR, ${n.name} gọi ${site.invocation}. Bản mới không còn liên kết này.`,
        still
          ? 'Kiểm tra khai báo và import. Cập nhật nơi gọi nếu hàm đã đổi tên hoặc bị xoá.'
          : `Kiểm tra bước thay thế cho ${to.name}. So sánh đầu ra của ${n.name} với cùng dữ liệu đầu vào trước và sau PR.`,
        marker(n.path, still?.line || site.line) + (still ? '' : ' (trước PR)'),
        n.id,
        'removed',
      );
      continue;
    }
    if (edge.state !== 'modified' || !edge.old?.length || !edge.current?.length) continue;
    const prev = edge.old,
      post = edge.current;
    if (prev.length !== post.length) {
      add(
        'check',
        'frequency:' + k,
        'Số vị trí gọi ' + to.name + ' đã đổi',
        `Trong ${n.name}, có ${prev.length} vị trí trước PR và ${post.length} vị trí sau PR.`,
        'Kiểm tra đường đi từng nhánh để tránh bỏ sót hoặc lặp thao tác.',
        marker(n.path, post[0].line),
        n.id,
        'frequency',
      );
      continue;
    }
    for (let i = 0; i < post.length; i++) {
      const a = prev[i],
        b = post[i];
      if (a.awaited === true && b.awaited === false)
        add(
          'check',
          'await:' + k + i,
          'Đã bỏ await khi gọi ' + to.name,
          `${n.name} không còn chờ trực tiếp kết quả của ${b.invocation}.`,
          'Kiểm tra thứ tự xử lý và nhánh lỗi khi Promise bị từ chối. Giữ await nếu bước sau phụ thuộc kết quả.',
          marker(n.path, b.line),
          n.id,
          'await',
        );
      if (!changed(a.guard, b.guard)) continue;
      covered.add(n.id);
      add(
        'check',
        'guard:' + k + i,
        'Điều kiện gọi ' + to.name + ' đã đổi',
        `${condition(a.guard)} → ${condition(b.guard)}`,
        thresholdTests(a.guard, b.guard),
        marker(n.path, b.line),
        n.id,
        'guard',
      );
    }
  }

  const impacted = new Map();
  for (const p of model.impacts.filter((p) => !p.test)) {
    const id = (p.current || p.old)?.at(-1);
    if (!impacted.has(id)) impacted.set(id, []);
    impacted.get(id).push(nodes.get(p.id)?.name);
  }
  for (const n of model.nodes) {
    if (!isProductionNode(n) || !n.old || n.state !== 'modified') continue;
    const before = n.old.steps.filter((s) => s.kind === 'branch'),
      after = n.current.steps.filter((s) => s.kind === 'branch');
    if (!covered.has(n.id)) {
      const i = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => i).find((i) =>
        changed(before[i]?.text || '', after[i]?.text || ''),
      );
      if (i !== undefined) {
        const a = before[i]?.text,
          b = after[i]?.text;
        add(
          'check',
          'branch:' + n.id,
          'Nhánh xử lý thay đổi trong ' + n.name,
          `${a || 'chưa có nhánh'} → ${b || 'đã bỏ nhánh'}`,
          thresholdTests(a, b),
          marker(n.path, after[i]?.line || n.current.line),
          n.id,
          'guard',
        );
      }
    }
    const affected = impacted.get(n.id);
    const returns = (v) =>
      v.steps
        .filter((s) => s.kind === 'return')
        .map((s) => s.text)
        .join(' | ');
    const a = returns(n.old),
      b = returns(n.current);
    if (affected?.length && changed(a, b)) {
      add(
        'tip',
        'return:' + n.id,
        'Bổ sung test hồi quy cho ' + n.name,
        `${affected.length} luồng cũ có thể nhận kết quả khác. ${short(a) || 'Không có return'} → ${short(b) || 'Không có return'}.`,
        'So sánh kết quả trước và sau với cùng dữ liệu ở ' + affected.slice(0, 3).join(', ') + '.',
        marker(n.path, n.current.steps.find((s) => s.kind === 'return')?.line || n.current.line),
        n.id,
        'returns',
      );
    }
  }
  if (
    model.files.some((f) => f.source && !f.test) &&
    !model.files.some((f) => f.test) &&
    !out.some((x) => x.rule === 'returns')
  ) {
    const n = model.nodes.find((n) => n.state !== 'same' && isProductionNode(n));
    add(
      'tip',
      'tests',
      'Chưa thấy thay đổi ở tệp test',
      'Có thay đổi mã nguồn, nhưng không có tệp kiểm thử được nhận diện trong diff. Test cũ có thể đã bao phủ.',
      'Kiểm tra bộ test hiện tại' +
        (n ? ' cho ' + n.name : '') +
        '. Bổ sung một ca thành công và một ca biên nếu còn thiếu.',
      n ? marker(n.path, n.current.line) : '',
      n?.id,
      'coverage',
    );
  }
  return out;
}

export function assess(model, rows, review, signals = findings(model)) {
  const cases = evaluate(model, rows, review),
    tasks = rows.filter((r) => r.kind === 'task');
  const previous = (review.carried || []).map((f) => ({
    ...f,
    rule: 'carried',
    kind: 'check',
    detail: 'Vấn đề được giữ từ lần kiểm tra trước. Cần reviewer đánh giá lại.',
    action: 'Đối chiếu bằng chứng mới trước khi đóng vấn đề này.',
  }));
  const items = [...signals, ...reviewSignals(model, review), ...previous].map((f) => {
    const choice = review.findings?.[f.id];
    const status = (f.kind === 'check' || f.rule === 'ai') && f.rule !== 'test' ? choice?.status : '';
    const tier = status === 'pass' && choice.note?.trim() ? 'accepted' : status === 'fail' ? 'block' : f.kind;
    const result = { ...f, tier, note: choice?.note || '' };
    if (f.rule === 'ai' && f.quote) {
      result.reasoning = tier === 'accepted' ? 'dismissed' : tier === 'block' ? 'confirmed' : 'unverified';
      result.relatedCases = cases
        .filter((c) => c.row === tasks[f.requirement - 1] || (!f.requirement && c.scenario?.path === f.file))
        .map((c) => ({
          test: c.scenario?.testId || c.row.requirementId,
          state: c.state,
          actual: c.actual,
          expected: c.expected,
        }));
    }
    return result;
  });

  for (const c of cases.filter(
    (c) =>
      c.state === 'fail' &&
      !(
        c.demo &&
        c.row.requirementId === 'REQ-03' &&
        signals.some((f) => f.rule === 'test' && f.kind === 'block')
      ),
  ))
    items.push({
      id: 'evidence:' + c.key,
      rule: 'behavior',
      kind: 'block',
      tier: 'block',
      row: c.row.key,
      title: c.row.requirementId + ' · ' + c.reason,
      detail: c.row.text,
      action: 'Đối chiếu ' + (c.scenario?.testId || 'biên bản') + ' và kiểm tra lại sau khi sửa.',
      location: c.scenario?.path ? c.scenario.path + ':' + c.scenario.line : '',
    });
  const failed = rows.filter((r) => review.results[r.key]?.status === 'fail');
  for (const row of failed)
    items.push({
      tier: 'block',
      kind: 'block',
      id: row.key,
      title: 'Reviewer đã báo vấn đề · ' + row.text,
      detail: review.results[row.key].note || 'Mục này chưa đạt yêu cầu.',
      action: 'Xử lý nhận xét rồi kiểm tra lại mục này.',
      row: row.key,
      node: row.ids[0],
    });
  if (review.testsFailed)
    items.push({
      tier: 'block',
      kind: 'block',
      id: 'reviewer-tests',
      title: 'Reviewer báo test thất bại',
      detail: 'Kết quả kiểm thử chưa đạt.',
      action: 'Sửa lỗi và chạy lại bộ test trên phiên bản mới.',
    });
  const levels = ['block', 'check', 'tip', 'accepted'];
  items.sort((a, b) => levels.indexOf(a.tier) - levels.indexOf(b.tier));
  const counts = Object.fromEntries(levels.map((t) => [t, items.filter((x) => x.tier === t).length]));
  const pending = [];
  const missing = cases.filter((c) => c.state === 'unknown');
  if (missing.length)
    pending.push(
      missing.length + ' ca chưa xác minh. ' + missing[0].row.requirementId + ' · ' + missing[0].reason,
    );
  if (review.outdated) pending.push('Kết quả nhập cần được đối chiếu lại với phiên bản này.');
  if (!model.files.length) pending.push('Chưa có thay đổi mã hỗ trợ để đánh giá.');
  if (!rows.some((r) => r.kind === 'task')) pending.push('Thêm yêu cầu task trước khi kết luận.');
  const remaining = rows.filter((r) => !['pass', 'fail'].includes(review.results[r.key]?.status)).length;
  if (remaining) pending.push('Kiểm tra ' + remaining + ' mục trong checklist.');
  const viewed = new Set(review.viewed);
  const unread = model.files.filter((f) => !viewed.has(f.path)).length;
  if (unread) pending.push('Xem ' + unread + ' tệp còn lại.');
  if (model.metadata.skipped?.length && !review.outside) pending.push('Kiểm tra các tệp ngoài phạm vi.');
  if (!review.confirm && !review.testsFailed)
    pending.push('Xác nhận kết quả test và phạm vi trong Tổng kết review.');
  const status = counts.block ? 'changes' : counts.check || pending.length ? 'review' : 'ready';
  const lead = items[0];
  const reason =
    counts.block || counts.check
      ? lead.title
      : status === 'ready'
        ? 'Các mục đã xác nhận, không còn vấn đề chặn merge trong phạm vi đã xem.'
        : 'Chưa thấy lỗi chặn merge. ' + pending[0];
  return { status, label: labels[status], reason, pending, counts, items, cases };
}

export function commentFor(item) {
  return [
    (item.location ? item.location + ' · ' : '') + item.title,
    item.quote
      ? 'Khớp dòng mã · ' +
        (item.reasoning === 'unverified' ? 'Chưa xác minh nội dung' : 'Reviewer đã đánh giá')
      : '',
    item.detail,
    item.action,
    item.note,
  ]
    .filter(Boolean)
    .join('\n');
}
