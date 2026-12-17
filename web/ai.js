import { providers, preferences, modelName } from '../src/models.mjs';
import { packets, combine, instructions, parseReview } from '../src/ai.mjs';
import { esc as h, ico, btn, $ } from './ui.js';

const PREF = 'difffox:ai:settings:1';
let pref;
try {
  pref = preferences(JSON.parse(localStorage.getItem(PREF)));
} catch {
  pref = preferences();
}
const discovered = new Map();
const same = location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname);
let pairing = '',
  ctrl = null;
const base = same ? '' : 'http://127.0.0.1:4173';
const command = 'npm start -- --pair ' + (location.protocol === 'file:' ? 'file' : location.origin);
const attr = (v) => 'data-val="' + h(v) + '"';
function remember() {
  try {
    localStorage.setItem(PREF, JSON.stringify(pref));
  } catch {}
}
const id = () => pref.provider;
const current = () => pref.models[id()];
const provider = () => providers[id()];
export function cancelAI() {
  ctrl?.abort();
  ctrl = null;
}
async function api(data, signal, code = pairing) {
  if (!same && !code) throw new Error('Ghép nối với DiffFox cục bộ hoặc chọn cách dùng thủ công.');
  let response;
  try {
    response = await fetch(base + '/api/ai', {
      method: 'POST',
      signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', 'X-DiffFox': same ? 'local' : code },
      body: JSON.stringify(data),
    });
  } catch {
    if (signal.aborted) throw new Error('Đã huỷ yêu cầu.');
    throw new Error('Không kết nối được. Chạy npm start, rồi mở http://127.0.0.1:4173 trong trình duyệt.');
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('Dùng bản chạy bằng npm start hoặc ghép nối với dịch vụ cục bộ.');
  }
  if (!response.ok) throw new Error(result.error || 'Kết nối không thành công.');
  return result;
}

export function aiResult(ai, total) {
  if (!ai) return '';
  return `<section class="ai-report"><div class="row">${ico('Sparkles')}<b>${ai.manual ? 'Phản hồi tự nhập' : 'AI review'} · ${h(providers[ai.provider].label)}</b>
    <code>${h(ai.model)}</code></div>
    <small>${ai.files.length} tệp · ${ai.summaries.length} lượt · ${ai.issues.length} nhận xét khớp dòng mã${ai.rejected ? ' · ' + ai.rejected + ' bị loại' : ''}</small>
    ${ai.summaries.map((s, i) => `<details ${i === 0 ? 'open' : ''}><summary>${ai.summaries.length > 1 ? 'Phần ' + (i + 1) + ' · ' : ''}Luồng xử lý và ảnh hưởng</summary><p>${h(s.summary)}</p><p>${h(s.impact)}</p></details>`).join('')}
    <details><summary>Tệp trong prompt</summary><div class="ai-path-list">${ai.files.map((f) => '<code>' + h(f) + '</code>').join('')}</div></details>
    <small>${total > ai.files.length ? total - ai.files.length + ' tệp thay đổi nằm ngoài phạm vi. ' : ''}Các phần được đọc riêng. Danh sách hàm gọi có thể bị rút gọn. Đã kiểm tra vị trí trích dẫn. Reviewer cần xác minh lập luận của model.</small></section>`;
}
export function configureAI({ report, task, existing, modal, apply }) {
  let chosen = new Set(report.files.map((f) => f.path)),
    taskText = task;
  let plan = [],
    manual = false,
    packetIndex = 0,
    parts = [],
    custom = false;
  const dialog = $('#dialog');
  function page(title, html, actions) {
    modal(title, html + '<div id="ai-error" role="alert"></div>', actions);
    dialog.classList.add('ai-dialog');
    dialog.onclick = async (e) => {
      const b = e.target.closest('[data-ai]');
      if (!b) return;
      const { ai, val } = b.dataset;
      const error = $('#ai-error');
      if (error) error.textContent = '';
      try {
        await act(ai, val, b);
      } catch (err) {
        if (error?.isConnected) {
          error.textContent = err.message;
          error.scrollIntoView({ block: 'nearest' });
        }
      }
    };
  }
  function button(action, label, icon = '', cls = 'outline', extra = '') {
    return btn('ai-local', label, icon, cls, extra).replace(
      'data-action="ai-local"',
      'data-ai="' + action + '"',
    );
  }
  function keep() {
    if ($('#ai-task')) taskText = $('#ai-task').value;
    const typed = $('#ai-model-id');
    if (typed) {
      try {
        pref.models[id()] = modelName(id(), typed.value);
        remember();
      } catch {}
    }
  }
  function saveModel() {
    if ($('#ai-model-id')) pref.models[id()] = modelName(id(), $('#ai-model-id').value);
    modelName(id(), current());
    remember();
  }
  function options() {
    const models = discovered.get(id());
    const names = [...new Set([...(models || provider().presets), current()])];
    return `<div class="model-pick">
      <label>Model cho ${provider().label}
       <select id="ai-model">${names.map((m) => `<option value="${h(m)}" ${m === current() && !custom ? 'selected' : ''}>${h(m)}</option>`).join('')}
         <option value="" ${custom ? 'selected' : ''}>Nhập model ID khác…</option></select></label>
      ${button('list', 'Tải danh sách', 'RotateCcw', 'outline')}
    </div>
    ${custom ? '<label>Model ID<input id="ai-model-id" autocomplete="off" spellcheck="false" placeholder="Tên model trên tài khoản của bạn"></label>' : ''}
    <small>${models ? models.length + ' model từ nhà cung cấp. Kiểm tra quyền dùng model đã chọn.' : 'Tên gợi ý. Tải danh sách để xem model trên tài khoản hoặc máy của bạn.'} DiffFox nhớ lựa chọn riêng cho từng nhà cung cấp.</small>`;
  }
  function setOptions() {
    $('#model-opts').innerHTML = options();
    $('#ai-model').onchange = (e) => {
      if (e.target.value) {
        custom = false;
        pref.models[id()] = e.target.value;
        remember();
      } else custom = true;
      setOptions();
      $('#ai-model-id')?.focus();
    };
    if ($('#ai-model-id')) $('#ai-model-id').onchange = keep;
  }
  function edit() {
    custom = false;
    const label = provider().label;
    const access = provider().key
      ? `Đặt <code>${provider().key}</code> trong môi trường chạy DiffFox rồi khởi động lại. Không nhập API key ở đây.`
      : 'Bật Ollama trên máy chạy DiffFox và chọn model đã cài. Với mã riêng tư, hãy dùng model chạy hoàn toàn cục bộ.';
    page(
      'AI review',
      `<div class="ai-config">
      ${existing ? `<div class="previous-ai">${ico('Sparkles', 16)} Lần trước · ${h(existing.model)} ${btn('advice', 'Xem kết quả', '', 'link tiny')}</div>` : ''}
      <h3>Nhà cung cấp</h3><div class="providers">
        ${Object.entries(providers)
          .map(([k, v]) =>
            button(
              'provider',
              `<span class="mark-${k}">${ico({ openai: 'Network', anthropic: 'Sun', gemini: 'Sparkles', ollama: 'Server' }[k], 19)}</span>${v.label}`,
              '',
              k === id() ? 'picked' : '',
              attr(k) + ' aria-pressed="' + (k === id()) + '"',
            ),
          )
          .join('')}
      </div><div id="model-opts"></div>
      <div class="local-ai"><div class="row wrap"><b>${ico(same || pairing ? 'PlugZap' : 'Unplug', 16)} ${same ? 'Dịch vụ cục bộ' : pairing ? 'Đã ghép nối' : 'Kết nối với máy của bạn'}</b>
        ${!same && pairing ? button('disconnect', 'Ngắt kết nối', '', 'link tiny') : ''}</div>
      ${
        !same && !pairing
          ? `<p>Trong thư mục mã nguồn DiffFox, chạy lệnh sau và nhập mã dùng cho phiên này.</p>
        <pre>${h(command)}</pre>
        <div class="pair-service"><input id="pair-code" type="password" aria-label="Mã ghép nối" placeholder="Mã ghép nối từ terminal" autocomplete="off">${button('connect', 'Ghép nối', 'PlugZap')}</div>`
          : ''
      }
      <p>${access}</p><small id="ai-status"></small></div>
      <label>Yêu cầu task<textarea rows="3" id="ai-task" placeholder="Mỗi dòng một tiêu chí cần kiểm tra">${h(taskText)}</textarea></label>
      <details class="ai-scope"><summary id="scope-summary"></summary>
        <div class="row">${button('all', 'Chọn tất cả', '', 'link tiny')}${button('none', 'Bỏ chọn', '', 'link tiny')}</div>
        <div class="file-picks">${report.files.map((f, i) => `<label class="tick"><input type="checkbox" data-file="${i}" ${chosen.has(f.path) ? 'checked' : ''}>${h(f.path)}</label>`).join('')}</div>
      </details>
      <small>${label === 'Ollama' ? 'Gọi Ollama qua máy cục bộ.' : 'Khi bấm chạy, nội dung sẽ được gửi tới ' + label + ' và có thể phát sinh phí API.'} Bạn có thể xem trước toàn bộ nội dung.</small>
      </div>`,
      button('manual', 'Dùng thủ công', 'Copy', 'link') +
        button('save', 'Lưu lựa chọn', '', 'outline') +
        button('preview', 'Xem trước', 'Eye', 'primary'),
    );
    setOptions();
    function count() {
      $('#scope-summary').textContent =
        'Phạm vi review · ' + chosen.size + '/' + report.files.length + ' tệp thay đổi';
    }
    count();
    for (const el of dialog.querySelectorAll('[data-file]'))
      el.onchange = () => {
        const path = report.files[Number(el.dataset.file)].path;
        if (el.checked) chosen.add(path);
        else chosen.delete(path);
        count();
      };
  }
  async function connect(action, b) {
    const who = id();
    let code = pairing;
    if (action === 'connect') {
      const value = $('#pair-code').value.trim();
      if (!/^[a-f0-9]{36}$/.test(value)) throw new Error('Nhập mã 36 ký tự được in bởi lệnh ghép nối.');
      code = value;
    }
    cancelAI();
    const job = (ctrl = new AbortController());
    b.disabled = true;
    $('#ai-status').className = '';
    $('#ai-status').textContent = 'Đang kết nối…';
    try {
      const res = await api(
        { action: action === 'list' ? 'models' : 'status', provider: who },
        job.signal,
        code,
      );
      if (job.signal.aborted || !b.isConnected) return;
      if (action === 'connect') pairing = code;
      if (action === 'list') {
        if (!Array.isArray(res.models) || !res.models.length)
          throw new Error('Không thấy model. Hãy kiểm tra quyền API hoặc cài model Ollama.');
        discovered.set(
          who,
          res.models.map((name) => modelName(who, name)),
        );
        custom = false;
        setOptions();
        $('#ai-status').textContent = 'Đã tải ' + res.models.length + ' model. Chọn model muốn sử dụng.';
      } else {
        keep();
        edit();
        $('#ai-status').textContent = res.ready
          ? 'Đã kết nối dịch vụ DiffFox.'
          : 'Đã ghép nối. Cần cấu hình ' + provider().key + '.';
      }
    } catch (e) {
      if (job.signal.aborted) return;
      if (b.isConnected) {
        $('#ai-status').textContent = e.message;
        $('#ai-status').className = 'error';
      }
    } finally {
      b.disabled = false;
    }
  }
  function preview() {
    const prompt = instructions + '\n\n' + JSON.stringify(plan[packetIndex]);
    page(
      manual ? 'Review thủ công' : 'Xem trước dữ liệu gửi AI',
      `<div class="ai-config">
      <h3>${provider().label} · ${h(current())}</h3>
      <p>${chosen.size} tệp · ${plan.length} lượt · ${plan.reduce((sum, p) => sum + JSON.stringify(p).length + instructions.length, 0).toLocaleString('vi-VN')} ký tự</p>
      ${
        manual
          ? '<p>Sao chép prompt sang công cụ AI của bạn. Dán lại kết quả JSON theo đúng thứ tự. DiffFox sẽ ghi rõ đây là phản hồi tự nhập.</p>'
          : `<p>${id() === 'ollama' ? 'Đích đến là dịch vụ Ollama trên máy chạy DiffFox. Kiểm tra model có dùng dịch vụ đám mây hay không.' : 'Khi chạy, mã được gửi tới ' + provider().label + ' bằng API key trên máy của bạn. Nhà cung cấp có thể tính phí.'} Mỗi phần được phân tích riêng. Không gửi ghi chú review.</p>`
      }
      ${!manual && !same && !pairing ? '<p class="warning-text">Quay lại để ghép nối dịch vụ cục bộ nếu muốn gọi API. Bạn cũng có thể dùng thủ công với prompt bên dưới.</p>' : ''}
      ${existing ? '<p class="warning-text">Kết quả mới sẽ thay thế lượt AI trước sau khi hoàn tất. Các vấn đề bạn đã xác nhận vẫn được giữ.</p>' : ''}
      <div class="row wrap"><b>Phần ${packetIndex + 1} / ${plan.length}</b>
      ${!manual && plan.length > 1 ? `<select id="part" aria-label="Chọn phần">${plan.map((_, i) => `<option value="${i}" ${i === packetIndex ? 'selected' : ''}>Phần ${i + 1}</option>`).join('')}</select>` : ''}
      ${button('copy', 'Sao chép prompt', 'Copy', 'link tiny')}</div>
      <textarea id="full-prompt" rows="${manual ? 5 : 12}" readonly aria-label="Nội dung gửi AI">${h(prompt)}</textarea>
      ${manual ? '<label>Phản hồi JSON<textarea id="ai-output" rows="6" placeholder="Dán JSON do model trả về"></textarea></label>' : ''}
      <small>Kiểm tra kỹ dữ liệu nhạy cảm trong task, tên hàm và mã nguồn trước khi chia sẻ.</small></div>`,
      button('edit', 'Quay lại') +
        (manual
          ? button(
              'import',
              packetIndex === plan.length - 1 ? 'Nhập kết quả' : 'Nhận phần này',
              'Check',
              'primary',
            )
          : !same && !pairing
            ? button('to-manual', 'Dùng thủ công', 'Copy', 'primary')
            : button('run', 'Chạy AI review · ' + plan.length + ' lượt', 'Sparkles', 'primary')),
    );
    if ($('#part'))
      $('#part').onchange = (e) => {
        packetIndex = Number(e.target.value);
        preview();
      };
  }
  function finish() {
    apply(combine(parts, id(), current(), plan, taskText, manual));
  }
  async function run() {
    const job = (ctrl = new AbortController()),
      who = id(),
      model = current();
    page(
      'Đang review',
      `<div class="ai-config"><h3>${provider().label} · ${h(model)}</h3>
      <p id="ai-progress"></p><progress id="ai-bar" value="0" max="${plan.length}"></progress>
      <small>Dừng sẽ huỷ các phần chưa gửi. Các yêu cầu đã gửi có thể đã tính phí.</small></div>`,
      button('stop', 'Dừng', 'X', 'danger'),
    );
    try {
      while (parts.length < plan.length) {
        const packet = plan[parts.length];
        $('#ai-progress').textContent = 'Đang phân tích phần ' + (parts.length + 1) + ' / ' + plan.length;
        $('#ai-bar').value = parts.length;
        const res = await api({ action: 'review', provider: who, model, packet }, job.signal);
        if (job.signal.aborted) return;
        parts.push(parseReview(res.text, packet));
      }
      finish();
    } catch (e) {
      if (job.signal.aborted) return;
      page(
        'Chưa hoàn tất review',
        `<p>${h(e.message)}</p><p>Đã nhận ${parts.length}/${plan.length} phần. Chưa áp dụng kết quả dở dang.</p>`,
        button('edit', 'Cấu hình lại') +
          button('run', 'Thử lại từ phần ' + (parts.length + 1), 'RotateCcw', 'primary'),
      );
    }
  }
  async function act(action, val, b) {
    if (action === 'provider') {
      cancelAI();
      keep();
      pref.provider = val;
      remember();
      custom = false;
      edit();
    } else if (action === 'list' || action === 'connect') {
      keep();
      await connect(action, b);
    } else if (action === 'disconnect') {
      pairing = '';
      discovered.clear();
      keep();
      edit();
    } else if (action === 'save') {
      saveModel();
      dialog.close();
    } else if (action === 'all' || action === 'none') {
      keep();
      chosen = new Set(action === 'all' ? report.files.map((f) => f.path) : []);
      edit();
      $('.ai-scope').open = true;
    } else if (action === 'preview' || action === 'manual') {
      keep();
      saveModel();
      cancelAI();
      manual = action === 'manual';

      plan = packets(report, taskText, [...chosen]);
      parts = [];
      packetIndex = 0;
      preview();
    } else if (action === 'edit' || action === 'stop') {
      cancelAI();
      edit();
    } else if (action === 'copy') {
      try {
        await navigator.clipboard.writeText($('#full-prompt').value);
        b.textContent = 'Đã sao chép';
      } catch {
        $('#full-prompt').select();
        b.textContent = 'Nhấn Ctrl/Cmd + C';
      }
    } else if (action === 'to-manual') {
      packetIndex = 0;
      manual = true;
      preview();
    } else if (action === 'run') {
      await run();
    } else if (action === 'import') {
      parts[packetIndex] = parseReview($('#ai-output').value, plan[packetIndex]);
      if (packetIndex === plan.length - 1) finish();
      else {
        packetIndex++;
        preview();
      }
    }
  }
  dialog.addEventListener(
    'close',
    () => {
      dialog.onclick = null;
      cancelAI();
    },
    { once: true },
  );
  edit();
}
