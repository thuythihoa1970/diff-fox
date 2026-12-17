// Hints only. Model access depends on the provider, account and installation.
export const providers = {
  openai: {
    label: 'OpenAI',
    key: 'OPENAI_API_KEY',
    presets: ['gpt-5.4-mini', 'gpt-5.4', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-4.1-mini'],
  },
  anthropic: {
    label: 'Claude',
    key: 'ANTHROPIC_API_KEY',
    presets: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-4-6'],
  },
  gemini: {
    label: 'Gemini',
    key: 'GEMINI_API_KEY',
    presets: ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'],
  },
  ollama: {
    label: 'Ollama',
    presets: ['qwen2.5-coder:7b', 'qwen2.5-coder:14b', 'qwen2.5-coder:32b', 'gemma4'],
  },
};
export function providerName(value) {
  const id = value === 'claude' ? 'anthropic' : value;
  if (typeof id !== 'string' || !Object.hasOwn(providers, id))
    throw new Error('Chọn OpenAI, Claude, Gemini hoặc Ollama.');
  return id;
}
export function modelName(id, value) {
  providerName(id);
  const name = typeof value === 'string' ? value.trim() : '';
  if (
    !name ||
    name.length > 180 ||
    !/^[A-Za-z0-9][\w.:-]*(?:\/[A-Za-z0-9][\w.:-]*)*$/.test(name) ||
    (id === 'gemini' && name.includes('/')) ||
    /^(sk-|AIza)/.test(name)
  )
    throw new Error('Model ID không hợp lệ. Chỉ nhập tên model, không nhập API key.');
  return name;
}
export function preferences(saved = {}) {
  const id = Object.hasOwn(providers, saved?.provider) ? saved.provider : 'ollama';
  const models = {};
  for (const [k, v] of Object.entries(providers)) {
    try {
      models[k] = modelName(k, saved?.models?.[k]);
    } catch {
      models[k] = v.presets[0];
    }
  }
  return { provider: id, models };
}
