import { esc as h, btn, ico, $ } from './ui.js';
import { revisionOf } from '../src/evidence.mjs';
import { recordProof } from '../src/decisions.mjs';
import { modes } from '../src/behavior.mjs';
const name = { fail: 'Vi phạm', unknown: 'Chưa đủ', pass: 'Đạt' };
const icons = { fail: 'CircleAlert', unknown: 'CircleDot', pass: 'CircleCheck' };
const state = (c) => `<span class="ev-tag ev-${c.state}">${ico(icons[c.state], 15)}${name[c.state]}</span>`;
const act = (a, label, i, icon = '', cls = 'link tiny') => btn(a, label, icon, cls, 'data-i="' + i + '"');
const money = (c, v) =>
  v == null || v === ''
    ? '—'
    : c.scenario && ('observedUSD' in (c.scenario.head || {}) || 'observedUSD' in (c.scenario.base || {}))
      ? h(String(v).replace('.', ',')) + ' USD'
      : h(v);
const version = (m) =>
  m.metadata.headSha
    ? m.metadata.baseSha?.slice(0, 8) + ' / ' + m.metadata.headSha.slice(0, 8)
    : revisionOf(m);
const locationFor = (m, c) => {
  const s = c.scenario;
  if (s?.path)
    return {
      path: s.path,
      line: s.line,
      side: m.files.find((f) => f.path === s.path)?.current ? 'current' : 'old',
    };
  const n = m.nodes.find((n) => c.row.ids.includes(n.id) && m.files.some((f) => f.path === n.path));
  if (n) return { path: n.path, line: (n.current || n.old).line, side: n.current ? 'current' : 'old' };
};
function display(c, i, m) {
  const loc = locationFor(m, c);
  const test = c.scenario?.testId;
  const action = c.demo ? 'Xem test' : c.proof ? 'Xem lại' : c.scenario ? 'Xác minh' : 'Ghi bằng chứng';
  return `<div class="ev-row">
  <div class="ev-question"><strong>${h(c.row.text)}</strong><small>${h(c.row.requirementId)} · ${h(test || 'Kiểm tra thủ công')}</small></div>
  ${[
    ['Trước PR', c.before],
    ['Sau PR', c.actual],
    ['Kỳ vọng', c.expected],
  ]
    .map(
      ([title, v], n) =>
        `<div class="ev-value ${n === 1 ? 'ev-current' : ''}" data-label="${title}" title="${h(v)}">${money(c, v)}</div>`,
    )
    .join('')}
  <div class="ev-state" title="${h(c.reason)}">${state(c)} <small>${c.demo ? 'Test mẫu' : c.scenario ? (c.proof ? 'CI đã đối chiếu' : 'CI chưa xác minh') : c.proof ? 'Biên bản' : 'Thiếu dữ liệu'}</small></div>
  <div class="ev-buttons">${act('evidence', action, i, '', 'outline tiny')}${loc ? act('evidence-code', 'Xem mã', i) : act('evidence-row', 'Liên kết mã', i)}</div>
 </div>`;
}
export function dashboard(result, model, review, expanded, fold) {
  const order = { fail: 0, unknown: 1, pass: 2 };
  const list = result.cases.map((c, i) => ({ c, i })).sort((a, b) => order[a.c.state] - order[b.c.state]);
  const count = (k) => list.filter((x) => x.c.state === k).length;
  const summary = [
    ['fail', 'vi phạm'],
    ['unknown', 'chưa đủ'],
    ['pass', 'đạt'],
  ]
    .filter(([k]) => count(k))
    .map(([k, t]) => count(k) + ' ' + t)
    .join(' · ');
  const imported = review.evidence?.scenarios?.length || 0;
  return `<div class="ev-top"><h2>${ico('ListChecks', 20)} Đối chiếu hành vi</h2><span class="ev-count">${summary}</span><div class="grow"></div>
 <code title="${h(revisionOf(model))}">${h(version(model))}</code>
 ${review.fixture ? btn('sample-toggle', model.metadata.sampleCases ? 'Thử khi thiếu test' : 'Khôi phục test', 'FlaskConical', 'link tiny') : model.metadata.headSha ? btn('input-proof', imported ? 'Cập nhật CI' : 'Nhập kết quả CI', 'Upload', 'link tiny') : ''}
 ${list.length ? btn('fold-proof', fold ? 'Hiện bảng' : 'Thu gọn', '', 'link tiny') : ''}</div>
 ${
   !list.length
     ? `<div class="ev-none">Thêm tiêu chí để đối chiếu hành vi trước và sau PR. ${btn('edit', 'Thêm yêu cầu', 'Plus', 'outline tiny')}</div>`
     : fold
       ? ''
       : `
 <div class="ev-grid"><div class="ev-row ev-labels"><span>Yêu cầu và kịch bản</span><span>Trước PR</span><span>Sau PR</span><span>Kỳ vọng</span><span>Kết luận</span><span>Kiểm tra</span></div>
 ${(expanded ? list : list.slice(0, 5)).map(({ c, i }) => display(c, i, model)).join('')}</div>
 ${list.length > 5 ? btn('more-proof', expanded ? 'Rút gọn danh sách' : 'Xem đủ ' + list.length + ' kịch bản', '', 'link ev-more') : ''}`
 }
 ${review.outdated ? '<div class="ev-note">Dữ liệu cũ cần xác minh lại. Hãy kiểm tra các mục trong đề xuất.</div>' : ''}
 ${!review.fixture && !imported ? '<div class="ev-note">' + (model.metadata.checks?.length ? 'Chỉ có kết quả kiểm tra HEAD.' : 'Chưa có dữ liệu CI đối chiếu hai phiên bản.') + ' Dấu tích và nhận xét AI không chứng minh tiêu chí đạt.</div>' : ''}`;
}

export function evidenceCode(c, model) {
  const loc = locationFor(model, c);
  if (!loc) return null;
  const file = model.files.findIndex((f) => f.path === loc.path);
  return file < 0
    ? null
    : {
        file,
        tag: {
          ...loc,
          side: loc.side || 'current',
          location: loc.path + ':' + loc.line,
          title: c.row.text,
          quote: c.scenario?.testId || c.row.requirementId,
          evidence: true,
        },
      };
}

export function showEvidence(c, i, model, modal, apply) {
  const imported = model.observations?.find(
    (o) => o.key === c.key && o.criterion === c.row.text && o.requirementId === c.row.requirementId,
  );
  const s = c.scenario,
    p = c.proof || (imported ? { ...imported, author: '', reference: '' } : {}),
    design = c.row.design;
  const field = (id, label, placeholder = '', type = 'input') =>
    `<label>${label}${type === 'input' ? `<input name="${id}" maxlength="2000" value="${h(p[id])}" placeholder="${h(placeholder)}">` : `<textarea rows="2" name="${id}" maxlength="2000" placeholder="${h(placeholder)}">${h(p[id])}</textarea>`}</label>`;
  const source = s
    ? `<div class="ev-meta"><strong>${h(s.testId)} · ${h(s.testRevision)}</strong><div>${h(s.environment)} · ${h(JSON.stringify(s.input))}</div>
 ${[
   ['Trước', s.base],
   ['Sau', s.head],
 ]
   .map(([n, r]) => `<div>${n} · ${r ? h(r.runId) + ' · ' + h(r.status) : 'Chưa có lần chạy'}</div>`)
   .join('')}
 ${['base', 'head'].some((k) => s[k] && ['testId', 'environment', 'input', 'testRevision'].some((f) => f in s[k])) ? '<details><summary>Điều kiện riêng từng lần chạy</summary><pre>' + h(JSON.stringify({ base: s.base, head: s.head }, null, 2)) + '</pre></details>' : ''}</div>`
    : '';
  const fields = `<form id="observation-form" class="ev-form" autocomplete="off">
 ${s ? '<p>Đối chiếu nguồn CI và kỳ vọng từ task độc lập với dữ liệu đo. Kết quả tự khai báo trong tệp chưa được xác thực.</p>' : ''}
 <div class="ev-pair">${field('author', 'Người kiểm tra', 'Tên reviewer')}${field('reference', s ? 'Nguồn đã đối chiếu' : 'Tham chiếu', 'Test, tài liệu hoặc đường dẫn')}</div>
 ${
   design
     ? '<input name="mode" type="hidden" value="design">'
     : `<label>Mục tiêu<select name="mode">${Object.entries(modes)
         .filter(([k]) => k !== 'design')
         .map(
           ([k, v]) => `<option value="${k}" ${k === (p.mode || 'change') ? 'selected' : ''}>${v}</option>`,
         )
         .join('')}</select></label>`
 }
 ${!s ? field('steps', design ? 'Lý do đánh giá' : 'Đầu vào và cách tái hiện', 'Mô tả cụ thể', 'area') : ''}
 <div class="ev-pair">${field('expected', 'Kỳ vọng từ task', s?.head?.observedUSD ? 'Ví dụ 21.59' : 'Giá trị cần đạt')}
 ${!s ? field('actual', design ? 'Thiết kế quan sát được' : 'Kết quả sau PR', 'Giá trị quan sát') : ''}</div>
 ${!s && !design ? field('before', 'Kết quả trước PR · bắt buộc nếu giữ nguyên') : ''}
 ${design ? `<label>Đánh giá thiết kế<select name="outcome"><option value="">Chọn kết luận</option><option value="pass" ${p.outcome === 'pass' ? 'selected' : ''}>Đạt</option><option value="fail" ${p.outcome === 'fail' ? 'selected' : ''}>Vi phạm</option></select></label>` : ''}
 <label class="tick"><input name="attested" type="checkbox">Tôi đã đối chiếu phiên bản, nguồn và tiêu chí này.</label>
 <div class="error" role="alert" id="proof-error"></div></form>`;
  modal(
    c.row.requirementId +
      ' · ' +
      (c.demo ? 'Kết quả test mẫu' : s ? 'Xác minh kết quả CI' : 'Biên bản thủ công'),
    `<div class="ev-sheet"><h3>${h(c.row.text)}</h3><p>${state(c)} ${h(c.reason)}</p>
 <div class="ev-triplet">${[
   ['Trước PR', c.before],
   ['Sau PR', c.actual],
   ['Kỳ vọng', c.expected],
 ]
   .map(([k, v]) => `<div><small>${k}</small><b>${money(c, v)}</b></div>`)
   .join('')}</div>
 ${source}${imported && !c.proof ? '<p>Biên bản đã nhập · ' + h(imported.author) + ' · ' + h(imported.reference) + ' · ' + h(imported.date) + '. Cần kiểm tra lại trước khi xác nhận.</p>' : ''}<small>Phiên bản · ${h(revisionOf(model))}</small>
 ${p.author ? `<p>${h(p.author)} · ${h(p.reference)} ${p.date ? ' · ' + h(new Date(p.date).toLocaleString('vi-VN')) : ''}</p>` : ''}
 ${c.demo ? '<p>Các giá trị được đo bằng mã mẫu của DiffFox trong quá trình build. Không thực thi mã PR của bạn.</p>' : fields}</div>`,
    (locationFor(model, c) ? act('evidence-code', 'Xem mã', i, 'CodeXml') : '') +
      btn('dismiss', 'Đóng', '', 'outline') +
      (c.demo ? '' : '<button form="observation-form" class="btn primary">Lưu bằng chứng</button>'),
  );
  if (!c.demo)
    $('#observation-form').onsubmit = (e) => {
      e.preventDefault();
      try {
        const values = Object.fromEntries(new FormData(e.currentTarget));
        if (!values.attested) throw new Error('Hãy xác nhận sau khi đối chiếu nguồn.');
        apply(recordProof(model, c.row, s, values));
      } catch (err) {
        $('#proof-error').textContent = err.message;
      }
    };
}
