/**
 * LLM Service Adapter v1 — Self-contained, zero-dependency, portable provider layer.
 * Supports: none (public default), ollama, openai-compatible, openai, anthropic, gemini.
 * Strictly transport + security (SSRF guard, header-only auth, redirect blocking, <think> strip).
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const LLM_PROVIDERS = Object.freeze([
  Object.freeze({ id: 'none', label: 'Tắt Trợ lý AI', defaultBaseUrl: '', defaultModel: '', requiresKey: false, needsBaseUrl: false }),
  Object.freeze({ id: 'ollama', label: 'Ollama (Local)', defaultBaseUrl: 'http://127.0.0.1:11434', defaultModel: '', requiresKey: false, needsBaseUrl: true }),
  Object.freeze({ id: 'openai-compatible', label: 'OpenAI-compatible (Local / OpenRouter)', defaultBaseUrl: 'http://127.0.0.1:1234/v1', defaultModel: '', requiresKey: false, needsBaseUrl: true }),
  Object.freeze({ id: 'openai', label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', requiresKey: true, needsBaseUrl: false }),
  Object.freeze({ id: 'anthropic', label: 'Anthropic Claude', defaultBaseUrl: 'https://api.anthropic.com', defaultModel: 'claude-3-5-haiku-latest', requiresKey: true, needsBaseUrl: false }),
  Object.freeze({ id: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com', defaultModel: 'gemini-2.5-flash', requiresKey: true, needsBaseUrl: false }),
]);

export const VALID_LLM_PROVIDERS = new Set(LLM_PROVIDERS.map(p => p.id));

export function getProviderDescriptor(id) {
  return LLM_PROVIDERS.find(p => p.id === id) || LLM_PROVIDERS[0];
}

export function validateLlmBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: true, baseUrl: '', isLoopback: false };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Địa chỉ máy chủ LLM không đúng định dạng URL.' };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'Không nhúng thông tin xác thực vào URL máy chủ LLM.' };
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (u.protocol === 'https:') {
    if (isLoopback || /^(?:169\.254\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|127\.)/.test(host)) {
      return { ok: false, error: 'Không cho phép gọi địa chỉ mạng nội bộ qua HTTPS tùy ý.' };
    }
    return { ok: true, baseUrl: trimmed, isLoopback: false };
  }
  if (u.protocol === 'http:' && isLoopback) {
    return { ok: true, baseUrl: trimmed, isLoopback: true };
  }
  return { ok: false, error: 'Chỉ chấp nhận http://127.0.0.1 (hoặc localhost) cho LLM nội bộ, hoặc https:// công khai.' };
}

export function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

export function resolveLlmConfig(settings = {}, env = process.env) {
  const rawProvider = String(settings?.llmProvider || settings?.provider || '').trim().toLowerCase();
  const rawBaseUrl = String(settings?.llmBaseUrl ?? settings?.baseUrl ?? '').trim();
  const rawModel = String(settings?.llmModel ?? settings?.model ?? '').trim();
  const rawApiKey = String(settings?.llmApiKey ?? settings?.apiKey ?? '').trim();

  // Explicit saved settings take precedence (including backward-compat inference when llmProvider absent)
  let provider = VALID_LLM_PROVIDERS.has(rawProvider) ? rawProvider : '';
  if (!provider && rawBaseUrl) provider = 'openai-compatible';

  if (provider && provider !== 'none') {
    const meta = getProviderDescriptor(provider);
    return {
      provider,
      baseUrl: meta.needsBaseUrl ? (rawBaseUrl || meta.defaultBaseUrl) : meta.defaultBaseUrl,
      model: rawModel || meta.defaultModel || '',
      apiKey: rawApiKey,
    };
  }

  // Env fallback ONLY when user did not explicitly disable via provider: 'none' AND has no saved baseUrl
  if (!provider && !rawBaseUrl) {
    const envProvider = String(env.MODFORGE_LLM_PROVIDER || env.WORKSTATION_LLM_PROVIDER || '').trim().toLowerCase();
    const envUrl = String(env.MODFORGE_LLM_BASE_URL || env.WORKSTATION_LLM_BASE_URL || '').trim();
    const envModel = String(env.MODFORGE_LLM_MODEL || env.WORKSTATION_LLM_MODEL || '').trim();
    const envKey = String(env.MODFORGE_LLM_API_KEY || env.WORKSTATION_LLM_API_KEY || '').trim();
    const chosen = VALID_LLM_PROVIDERS.has(envProvider) ? envProvider : (envUrl ? 'openai-compatible' : 'none');
    if (chosen !== 'none') {
      const meta = getProviderDescriptor(chosen);
      return {
        provider: chosen,
        baseUrl: meta.needsBaseUrl ? (envUrl || meta.defaultBaseUrl) : meta.defaultBaseUrl,
        model: envModel || meta.defaultModel || '',
        apiKey: envKey,
      };
    }
  }

  return { provider: 'none', baseUrl: '', model: '', apiKey: '' };
}

function buildFetchOptions({ method = 'GET', headers = {}, body, timeoutMs = 45_000, hasSecret = false, signal }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    method,
    headers: { Accept: 'application/json', 'User-Agent': 'ModForge-LLM-Adapter/1.0', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: hasSecret ? 'error' : 'follow',
  };
}

function formatHttpError(provider, status, detail = '') {
  const clean = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return `${provider} trả về HTTP ${status}${clean ? `: ${clean}` : ''}`;
}

function normalizeModelId(id) {
  return String(id || '').replace(/^models\//i, '').trim();
}

export function createLlmAdapter(rawConfig = {}) {
  const resolved = rawConfig?.provider && VALID_LLM_PROVIDERS.has(rawConfig.provider)
    ? {
      provider: rawConfig.provider,
      baseUrl: getProviderDescriptor(rawConfig.provider).needsBaseUrl
        ? String(rawConfig.baseUrl || getProviderDescriptor(rawConfig.provider).defaultBaseUrl).trim()
        : getProviderDescriptor(rawConfig.provider).defaultBaseUrl,
      model: String(rawConfig.model || getProviderDescriptor(rawConfig.provider).defaultModel || '').trim(),
      apiKey: String(rawConfig.apiKey || '').trim(),
    }
    : resolveLlmConfig(rawConfig);

  const meta = getProviderDescriptor(resolved.provider);

  async function checkHealth() {
    if (resolved.provider === 'none') {
      return { configured: false, available: false, provider: 'none', baseUrl: '', model: '', models: [], error: null };
    }
    const checked = validateLlmBaseUrl(resolved.baseUrl);
    if (!checked.ok || !checked.baseUrl) {
      return { configured: true, available: false, provider: resolved.provider, baseUrl: '', model: resolved.model, models: [], error: checked.error || 'Thiếu địa chỉ máy chủ LLM.' };
    }
    if (meta.requiresKey && !resolved.apiKey) {
      return { configured: true, available: false, provider: resolved.provider, baseUrl: checked.baseUrl, model: resolved.model, models: [], error: `Thiếu khóa API cho ${meta.label}.` };
    }

    try {
      let url;
      let headers = {};
      if (resolved.provider === 'ollama') {
        url = `${checked.baseUrl}/api/tags`;
      } else if (resolved.provider === 'anthropic') {
        url = `${checked.baseUrl}/v1/models`;
        headers = { 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' };
      } else if (resolved.provider === 'gemini') {
        url = `${checked.baseUrl}/v1beta/models`;
        headers = { 'x-goog-api-key': resolved.apiKey };
      } else {
        url = `${checked.baseUrl}/models`;
        if (resolved.apiKey) headers = { Authorization: `Bearer ${resolved.apiKey}` };
      }

      const res = await fetch(url, buildFetchOptions({ method: 'GET', headers, timeoutMs: 2500, hasSecret: Boolean(resolved.apiKey) }));
      if (!res.ok) {
        return { configured: true, available: false, provider: resolved.provider, baseUrl: checked.baseUrl, model: resolved.model, models: [], error: `HTTP ${res.status}` };
      }
      const json = await res.json().catch(() => null);
      let models = [];
      if (resolved.provider === 'ollama') {
        models = (Array.isArray(json?.models) ? json.models : []).map(m => m?.name || m?.model).filter(Boolean);
      } else if (resolved.provider === 'gemini') {
        models = (Array.isArray(json?.models) ? json.models : []).map(m => normalizeModelId(m?.name)).filter(m => /gemini/i.test(m));
      } else {
        models = (Array.isArray(json?.data) ? json.data : []).map(m => m?.id || m?.name).filter(Boolean);
      }
      models = models.slice(0, 30);
      const chosen = resolved.model || models[0] || meta.defaultModel || '';
      return { configured: true, available: true, provider: resolved.provider, baseUrl: checked.baseUrl, model: chosen, models, error: null };
    } catch (err) {
      return {
        configured: true,
        available: false,
        provider: resolved.provider,
        baseUrl: checked.baseUrl,
        model: resolved.model,
        models: [],
        error: err?.name === 'TimeoutError' ? 'Hết thời gian chờ kết nối LLM.' : 'Không kết nối được máy chủ LLM.',
      };
    }
  }

  async function complete({ messages = [], maxTokens = 900, temperature = 0.25, signal } = {}) {
    if (resolved.provider === 'none') {
      throw new Error('Trợ lý AI đang tắt. Hãy mở Cài đặt → Trợ lý AI để chọn nhà cung cấp.');
    }
    const checked = validateLlmBaseUrl(resolved.baseUrl);
    if (!checked.ok || !checked.baseUrl) {
      throw new Error(checked.error || 'Chưa cấu hình địa chỉ máy chủ LLM.');
    }
    if (meta.requiresKey && !resolved.apiKey) {
      throw new Error(`Thiếu khóa API cho ${meta.label}. Hãy nhập khóa trong Cài đặt.`);
    }

    let model = resolved.model;
    if (!model) {
      const st = await checkHealth();
      model = st.model;
    }
    if (!model) {
      throw new Error('Không xác định được tên model LLM. Hãy nhập tên model trong Cài đặt.');
    }

    if (resolved.provider === 'ollama') {
      const res = await fetch(`${checked.baseUrl}/api/chat`, buildFetchOptions({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { model, messages, stream: false, options: { temperature, num_predict: maxTokens } },
        signal,
      }));
      if (!res.ok) throw new Error(formatHttpError('Ollama', res.status, await res.text().catch(() => '')));
      const json = await res.json();
      const text = stripThinking(json?.message?.content || '');
      if (!text) throw new Error('Ollama không trả về nội dung.');
      return { ok: true, text, model: json?.model || model, provider: 'ollama', usage: null };
    }

    if (resolved.provider === 'anthropic') {
      const systemText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const chatMsgs = messages.filter(m => m.role !== 'system').map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }));
      const res = await fetch(`${checked.baseUrl}/v1/messages`, buildFetchOptions({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' },
        body: { model, max_tokens: maxTokens, temperature, ...(systemText ? { system: systemText } : {}), messages: chatMsgs },
        hasSecret: true,
        signal,
      }));
      if (!res.ok) throw new Error(formatHttpError('Anthropic', res.status, await res.text().catch(() => '')));
      const json = await res.json();
      const raw = (Array.isArray(json?.content) ? json.content : []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
      const text = stripThinking(raw);
      if (!text) throw new Error('Anthropic không trả về nội dung.');
      return { ok: true, text, model: json?.model || model, provider: 'anthropic', usage: json?.usage || null };
    }

    if (resolved.provider === 'gemini') {
      const systemText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const contents = messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '') }] }));
      const cleanModel = normalizeModelId(model);
      const url = `${checked.baseUrl}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
      const res = await fetch(url, buildFetchOptions({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': resolved.apiKey },
        body: {
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          generationConfig: { maxOutputTokens: maxTokens, temperature },
        },
        hasSecret: true,
        signal,
      }));
      if (!res.ok) throw new Error(formatHttpError('Gemini', res.status, await res.text().catch(() => '')));
      const json = await res.json();
      const parts = json?.candidates?.[0]?.content?.parts || [];
      const text = stripThinking(parts.map(p => p?.text || '').join('\n'));
      if (!text) throw new Error('Gemini không trả về nội dung.');
      return { ok: true, text, model: cleanModel, provider: 'gemini', usage: json?.usageMetadata || null };
    }

    // openai & openai-compatible
    const headers = { 'Content-Type': 'application/json', ...(resolved.apiKey ? { Authorization: `Bearer ${resolved.apiKey}` } : {}) };
    const payload = {
      model,
      messages,
      max_tokens: maxTokens,
      temperature,
      ...(resolved.provider === 'openai-compatible' && checked.isLoopback ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    };
    const res = await fetch(`${checked.baseUrl}/chat/completions`, buildFetchOptions({
      method: 'POST',
      headers,
      body: payload,
      hasSecret: Boolean(resolved.apiKey),
      signal,
    }));
    if (!res.ok) throw new Error(formatHttpError('LLM', res.status, await res.text().catch(() => '')));
    const json = await res.json();
    const msg = json?.choices?.[0]?.message;
    const text = stripThinking(msg?.content || msg?.reasoning_content || '');
    if (!text) throw new Error('LLM không trả về nội dung.');
    return { ok: true, text, model: json?.model || model, provider: resolved.provider, usage: json?.usage || null };
  }

  return { provider: resolved.provider, config: resolved, checkHealth, complete };
}

export async function checkLlmStatus(config = {}) {
  return createLlmAdapter(config).checkHealth();
}

export async function chatCompletion({ provider, baseUrl, model, apiKey, messages, maxTokens, temperature, signal } = {}) {
  return createLlmAdapter({ provider, baseUrl, model, apiKey }).complete({ messages, maxTokens, temperature, signal });
}
