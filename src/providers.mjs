// Only the Node entry points import this module. Credentials stay on the local host.
import { providers, providerName, modelName } from './models.mjs';
import { instructions } from './ai.mjs';
const roots = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  ollama: 'http://127.0.0.1:11434/api',
};
function settings(provider, env) {
  const id = providerName(provider),
    key = providers[id].key;
  const token = key ? env[key]?.trim() : null;
  if (key && !token) throw new Error('Chưa cấu hình ' + key + ' trên máy chạy DiffFox.');
  const headers = { 'Content-Type': 'application/json' };
  if (id === 'openai') headers.Authorization = 'Bearer ' + token;
  if (id === 'anthropic') {
    headers['x-api-key'] = token;
    headers['anthropic-version'] = '2023-06-01';
  }
  if (id === 'gemini') headers['x-goog-api-key'] = token;
  return { id, root: roots[id], headers };
}
async function request(cfg, path, body, { fetcher = fetch, signal } = {}) {
  const timeout = AbortSignal.timeout(body ? 180000 : 20000);
  let res;
  try {
    res = await fetcher(cfg.root + path, {
      method: body ? 'POST' : 'GET',
      headers: cfg.headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    if (signal?.aborted) throw new Error('Đã dừng review.');
    if (timeout.aborted) throw new Error('Quá thời gian chờ model. Thử giảm số tệp.');
    throw new Error(
      cfg.id === 'ollama'
        ? 'Không kết nối được Ollama tại 127.0.0.1:11434. Kiểm tra ollama serve.'
        : 'Không kết nối được ' + providers[cfg.id].label + '.',
    );
  }
  if (!res.ok) {
    const msg = {
      400: 'Yêu cầu không được hỗ trợ. Kiểm tra model và độ dài ngữ cảnh.',
      401: 'API key không hợp lệ.',
      403: 'Không có quyền truy cập model.',
      404: 'Không tìm thấy model. Hãy tải lại danh sách.',
      429: 'Đã chạm giới hạn API hoặc hạn mức tài khoản.',
    };
    throw new Error(
      providers[cfg.id].label +
        ' · ' +
        res.status +
        ' · ' +
        (msg[res.status] || 'Nhà cung cấp chưa xử lý được yêu cầu.'),
    );
  }
  try {
    return await res.json();
  } catch {
    throw new Error('Phản hồi API không phải JSON.');
  }
}

export async function listModels(provider, opts = {}) {
  const cfg = settings(provider, opts.env || process.env),
    id = cfg.id;
  const names = new Set();
  let cursor = '';
  for (let page = 0; page < 15; page++) {
    let path = '/models';
    if (id === 'anthropic') path += '?limit=100' + (cursor ? '&after_id=' + encodeURIComponent(cursor) : '');
    if (id === 'gemini') path += '?pageSize=100' + (cursor ? '&pageToken=' + encodeURIComponent(cursor) : '');
    if (id === 'ollama') path = '/tags';
    const data = await request(cfg, path, null, opts);
    const models = ['gemini', 'ollama'].includes(id) ? data?.models : data?.data;
    if (!Array.isArray(models)) throw new Error('Không đọc được danh sách model.');
    for (const m of models) {
      if (
        id === 'gemini' &&
        m.supportedGenerationMethods &&
        !m.supportedGenerationMethods.includes('generateContent')
      )
        continue;
      const name =
        id === 'gemini' ? m.name?.replace(/^models\//, '') : id === 'ollama' ? m.name || m.model : m.id;
      if (
        id === 'openai' &&
        /embedding|audio|realtime|tts|whisper|image|moderation|dall-e|transcribe|sora/.test(name)
      )
        continue;
      try {
        names.add(modelName(id, name));
      } catch {}
    }
    const next =
      id === 'gemini' ? data.nextPageToken : id === 'anthropic' && data.has_more ? data.last_id : null;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return [...names].sort();
}

export async function generate(provider, model, packet, opts = {}) {
  const cfg = settings(provider, opts.env || process.env),
    id = cfg.id;
  model = modelName(id, model);
  const input = JSON.stringify(packet);
  if (!input || input.length > 44000) throw new Error('Chia nhỏ dữ liệu review.');
  const chat = [{ role: 'user', content: input }];
  let path, body;
  switch (id) {
    case 'openai':
      path = '/responses';
      body = { model, store: false, instructions, input, max_output_tokens: 6000 };
      break;
    case 'anthropic':
      path = '/messages';
      body = { model, max_tokens: 5000, system: instructions, messages: chat };
      break;
    case 'gemini':
      path = '/models/' + encodeURIComponent(model) + ':generateContent';
      body = {
        systemInstruction: { parts: [{ text: instructions }] },
        contents: [{ role: 'user', parts: [{ text: input }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 7000 },
      };
      break;
    case 'ollama':
      path = '/chat';
      body = {
        model,
        stream: false,
        format: 'json',
        options: { temperature: 0, num_ctx: 16384 },
        messages: [{ role: 'system', content: instructions }, ...chat],
      };
      break;
  }
  const data = await request(cfg, path, body, opts);
  const text =
    id === 'openai'
      ? data.output
          ?.flatMap((o) => o.content || [])
          .filter((c) => c.type === 'output_text')
          .map((c) => c.text)
          .join('')
      : id === 'anthropic'
        ? data.content
            ?.filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('')
        : id === 'gemini'
          ? data.candidates?.[0]?.content?.parts
              ?.filter((c) => !c.thought)
              .map((c) => c.text)
              .join('')
          : data.message?.content;
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 120000 ||
    data.status === 'incomplete' ||
    data.stop_reason === 'max_tokens' ||
    data.candidates?.[0]?.finishReason === 'MAX_TOKENS'
  )
    throw new Error('Model trả lời thiếu hoặc phản hồi bị cắt. Giảm số tệp hoặc đổi model.');
  return text;
}
