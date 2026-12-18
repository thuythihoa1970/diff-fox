// Only the Node entry points import this module. Credentials stay on the local host.
import { providers, providerName, modelName } from './models.mjs';
import { instructions } from './ai.mjs';
const roots = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  ollama: 'http://127.0.0.1:11434/api',
};
function providerError(message, code, deliveryStatus, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.deliveryStatus = deliveryStatus;
  Object.assign(err, extra);
  return err;
}
function settings(provider, env) {
  const id = providerName(provider),
    key = providers[id].key;
  const token = key ? env[key]?.trim() : null;
  if (key && !token)
    throw providerError('Chưa cấu hình ' + key + ' trên máy chạy DiffFox.', 'missing_api_key', 'not_sent');
  const headers = { 'Content-Type': 'application/json' };
  if (id === 'openai') headers.Authorization = 'Bearer ' + token;
  if (id === 'anthropic') {
    headers['x-api-key'] = token;
    headers['anthropic-version'] = '2023-06-01';
  }
  if (id === 'gemini') headers['x-goog-api-key'] = token;
  return { id, root: roots[id], headers };
}
async function readJson(res, combinedSignal) {
  if (combinedSignal?.aborted) {
    throw combinedSignal.reason || new Error('Aborted');
  }
  if (!combinedSignal) return await res.json();
  return await new Promise((resolve, reject) => {
    const onAbort = () => reject(combinedSignal.reason || new Error('Aborted'));
    combinedSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(res.json()).then(
      (val) => {
        combinedSignal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        combinedSignal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function request(cfg, path, body, { fetcher = fetch, signal, timeoutMs } = {}) {
  if (signal?.aborted)
    throw providerError('Đã dừng review.', 'cancelled_before_send', 'cancelled_before_send');
  const defaultMs = body ? 180000 : 20000;
  const effectiveMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultMs;
  const timeout = AbortSignal.timeout(effectiveMs);
  const combinedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let res;
  try {
    res = await fetcher(cfg.root + path, {
      method: body ? 'POST' : 'GET',
      headers: cfg.headers,
      redirect: 'error',
      signal: combinedSignal,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    if (signal?.aborted) throw providerError('Đã dừng review.', 'aborted_in_flight', 'aborted_in_flight');
    if (timeout.aborted)
      throw providerError('Quá thời gian chờ model. Thử giảm số tệp.', 'timeout', 'transport_unknown');
    throw providerError(
      cfg.id === 'ollama'
        ? 'Không kết nối được Ollama tại 127.0.0.1:11434. Kiểm tra ollama serve.'
        : 'Không kết nối được ' + providers[cfg.id].label + '.',
      'network_error',
      'transport_unknown',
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
    throw providerError(
      providers[cfg.id].label +
        ' · ' +
        res.status +
        ' · ' +
        (msg[res.status] || 'Nhà cung cấp chưa xử lý được yêu cầu.'),
      'http_' + res.status,
      'sent_no_valid_result',
      { status: res.status },
    );
  }
  try {
    return await readJson(res, combinedSignal);
  } catch (err) {
    if (signal?.aborted) throw providerError('Đã dừng review.', 'aborted_in_flight', 'aborted_in_flight');
    if (timeout.aborted || err?.name === 'TimeoutError')
      throw providerError('Quá thời gian chờ model. Thử giảm số tệp.', 'timeout', 'transport_unknown');
    throw providerError('Phản hồi API không phải JSON.', 'invalid_api_json', 'sent_no_valid_result');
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
  const maxPacketChars =
    Number.isSafeInteger(opts.maxPacketChars) && opts.maxPacketChars > 0 ? opts.maxPacketChars : 44000;
  const maxPayloadBytes =
    Number.isSafeInteger(opts.maxPayloadBytes) && opts.maxPayloadBytes > 0 ? opts.maxPayloadBytes : 44000;
  const input = JSON.stringify(packet);
  if (!input || input.length > maxPacketChars || Buffer.byteLength(input, 'utf8') > maxPayloadBytes) {
    throw providerError('Chia nhỏ dữ liệu review.', 'payload_too_large', 'not_sent');
  }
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
    throw providerError(
      'Model trả lời thiếu hoặc phản hồi bị cắt. Giảm số tệp hoặc đổi model.',
      'incomplete_response',
      'sent_no_valid_result',
    );
  return text;
}
