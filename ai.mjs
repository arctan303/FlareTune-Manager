const ALLOWED_LANGS = new Set(['zh', 'en', 'ja', 'ko', 'instrumental', 'other']);

export const AI_PROTOCOLS = Object.freeze({
  chat_completions: 'Chat Completions',
  responses: 'Responses',
  anthropic_messages: 'Anthropic Messages',
  gemini_native: 'Gemini Native',
  ollama: 'Ollama Local',
});

export const AI_SOURCES = Object.freeze({
  deepseek: { name: 'DeepSeek', protocol: 'chat_completions', baseUrl: 'https://api.deepseek.com' },
  openai: { name: 'OpenAI', protocol: 'responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { name: 'Anthropic', protocol: 'anthropic_messages', baseUrl: 'https://api.anthropic.com/v1' },
  gemini: { name: 'Gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  ollama: { name: 'Ollama (Local)', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
  custom: { name: 'Custom', protocol: 'chat_completions', baseUrl: '' },
});

const PROTOCOL_ADDRESSES = Object.freeze({
  deepseek: {
    chat_completions: 'https://api.deepseek.com',
    responses: 'https://api.deepseek.com',
    anthropic_messages: 'https://api.deepseek.com/anthropic/v1',
  },
  openai: {
    chat_completions: 'https://api.openai.com/v1',
    responses: 'https://api.openai.com/v1',
  },
  anthropic: {
    anthropic_messages: 'https://api.anthropic.com/v1',
  },
  gemini: {
    gemini_native: 'https://generativelanguage.googleapis.com/v1beta',
    chat_completions: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  ollama: {
    ollama: 'http://127.0.0.1:11434',
    chat_completions: 'http://127.0.0.1:11434/v1',
  },
});

export const DEFAULT_AI_CONFIG = Object.freeze({
  provider: 'openai',
  kind: 'deepseek',
  protocol: 'chat_completions',
  baseUrl: 'https://api.deepseek.com',
  model: '',
  translationThinking: false,
  translationThinkingEffort: 'medium',
  savedApiKey: false,
  activePlanId: null,
  plans: [],
});

function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/u, '');
}

export function effectiveAiBaseUrl(kind = 'custom', baseUrl = '', protocol = '') {
  const trimmed = trimTrailingSlash(baseUrl);
  if (trimmed) return trimmed;
  const resolvedProtocol = protocol || AI_SOURCES[kind]?.protocol || 'chat_completions';
  return trimTrailingSlash(PROTOCOL_ADDRESSES[kind]?.[resolvedProtocol] || AI_SOURCES[kind]?.baseUrl || '');
}

export function resolveAiEndpointMeta(config = {}) {
  let kind = String(config?.kind || '').trim();
  let protocol = String(config?.protocol || '').trim();
  const legacyProvider = String(config?.provider || '').trim();

  if (!kind || !Object.hasOwn(AI_SOURCES, kind)) {
    if (legacyProvider === 'gemini') kind = 'gemini';
    else if (legacyProvider === 'ollama') kind = 'ollama';
    else if (legacyProvider === 'anthropic') kind = 'anthropic';
    else if (legacyProvider === 'deepseek') kind = 'deepseek';
    else kind = 'openai';
  }
  if (!protocol || !Object.hasOwn(AI_PROTOCOLS, protocol)) {
    if (legacyProvider === 'gemini' || kind === 'gemini') protocol = 'gemini_native';
    else if (legacyProvider === 'ollama' || kind === 'ollama') protocol = 'ollama';
    else if (kind === 'anthropic') protocol = 'anthropic_messages';
    else protocol = 'chat_completions';
  }
  const baseUrl = effectiveAiBaseUrl(kind, config?.baseUrl || '', protocol);
  return { kind, protocol, baseUrl };
}

export function stripThinkTags(raw) {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/^<think>[\s\S]*$/iu, '')
    .trim();
}

function isFixedTempReasoningModel(model) {
  const m = String(model || '').toLowerCase();
  return /^(o\d|gpt-[5-9])([-./]|$)/u.test(m) || /deepseek-reasoner/u.test(m);
}

function thinkingBudgetFromEffort(effort) {
  if (effort === 'high') return 8192;
  if (effort === 'low') return 1024;
  return 4096;
}

function textBlocks(parts, type) {
  return Array.isArray(parts)
    ? parts.filter((part) => part?.type === type).map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
    : '';
}

export async function callLocalAi({
  config,
  apiKey = '',
  systemPrompt = '',
  userPrompt,
  temperature = 0.1,
  thinking = false,
  thinkingEffort = 'medium',
  onMeta,
  fetchImpl = fetch,
  signal,
}) {
  const { kind, protocol, baseUrl } = resolveAiEndpointMeta(config);
  const model = String(config?.model || '').trim();
  const effort = ['low', 'medium', 'high'].includes(thinkingEffort) ? thinkingEffort : 'medium';
  const startedAt = Date.now();
  const emitMeta = (extra = {}) => {
    onMeta?.({
      elapsedMs: Date.now() - startedAt,
      model,
      kind,
      protocol,
      thinkingRequested: Boolean(thinking),
      thinkingEffort: effort,
      usedReasoning: false,
      reasoningTokens: null,
      ...extra,
    });
  };

  if (!model) throw new Error('请先在设置 → 本机 AI 服务中配置并选择模型。');
  if (!baseUrl) throw new Error('请先在设置 → 本机 AI 服务中填写服务地址。');
  if (protocol !== 'ollama' && kind !== 'ollama' && !apiKey) {
    throw new Error('请先在设置 → 本机 AI 服务中配置 API Key。');
  }

  if (protocol === 'gemini_native') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const generationConfig = { temperature };
    if (thinking) {
      if (/^gemini-3(?:\.|-)/iu.test(model)) {
        generationConfig.thinkingConfig = { thinkingLevel: effort };
      } else {
        generationConfig.thinkingConfig = { thinkingBudget: thinkingBudgetFromEffort(effort) };
      }
    }
    const body = {
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig,
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Gemini 请求失败（HTTP ${res.status}）`);
    const parts = Array.isArray(data?.candidates?.[0]?.content?.parts) ? data.candidates[0].content.parts : [];
    const hasThoughtPart = parts.some((p) => Boolean(p?.thought));
    const thoughtTokens = Number.isFinite(Number(data?.usageMetadata?.thoughtsTokenCount))
      ? Number(data.usageMetadata.thoughtsTokenCount)
      : null;
    const text = stripThinkTags(parts.filter((p) => !p?.thought).map((p) => p.text || '').join(''));
    if (!text) throw new Error('Gemini 返回内容为空。');
    emitMeta({
      usedReasoning: hasThoughtPart || (thoughtTokens !== null && thoughtTokens > 0),
      reasoningTokens: thoughtTokens,
    });
    return text;
  }

  if (protocol === 'ollama') {
    const endpoint = `${baseUrl}/api/chat`;
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        think: Boolean(thinking),
        options: { temperature },
      }),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `Ollama 请求失败（HTTP ${res.status}）`);
    const rawContent = String(data?.message?.content || '');
    const usedReasoning = Boolean(data?.message?.thinking) || /<think>/iu.test(rawContent);
    const text = stripThinkTags(rawContent);
    if (!text) throw new Error('Ollama 返回内容为空。');
    emitMeta({ usedReasoning, reasoningTokens: null });
    return text;
  }

  if (protocol === 'anthropic_messages') {
    const endpoint = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;
    const budget = thinkingBudgetFromEffort(effort);
    const maxTokens = thinking ? Math.max(4096, budget + 4096) : 4096;
    const payload = {
      model,
      max_tokens: maxTokens,
      stream: false,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: 'user', content: userPrompt }],
    };
    if (thinking) {
      payload.thinking = { type: 'enabled', budget_tokens: budget };
    } else {
      payload.temperature = temperature;
    }
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic 请求失败（HTTP ${res.status}）`);
    const usedReasoning = Array.isArray(data?.content) && data.content.some((b) => b?.type === 'thinking');
    const text = stripThinkTags(textBlocks(data?.content, 'text'));
    if (!text) throw new Error('Anthropic 返回内容为空。');
    emitMeta({ usedReasoning, reasoningTokens: null });
    return text;
  }

  if (protocol === 'responses') {
    const endpoint = baseUrl.endsWith('/responses') ? baseUrl : `${baseUrl}/responses`;
    const input = [];
    if (systemPrompt) input.push({ role: 'system', content: systemPrompt });
    input.push({ role: 'user', content: userPrompt });
    const payload = {
      model,
      input,
      stream: false,
      store: false,
      ...(!isFixedTempReasoningModel(model) ? { temperature } : {}),
      ...(thinking ? { reasoning: { effort } } : {}),
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Responses 请求失败（HTTP ${res.status}）`);
    const outputText = typeof data?.output_text === 'string' && data.output_text
      ? data.output_text
      : (Array.isArray(data?.output)
        ? data.output.filter((item) => item?.type === 'message').map((item) => textBlocks(item.content, 'output_text')).join('')
        : '');
    const reasoningTokensRaw = data?.usage?.output_tokens_details?.reasoning_tokens ?? data?.usage?.reasoning_tokens;
    const reasoningTokens = Number.isFinite(Number(reasoningTokensRaw)) ? Number(reasoningTokensRaw) : null;
    const hasReasoningItem = Array.isArray(data?.output) && data.output.some((item) => item?.type === 'reasoning');
    const text = stripThinkTags(outputText);
    if (!text) throw new Error('AI 返回内容为空。');
    emitMeta({
      usedReasoning: hasReasoningItem || (reasoningTokens !== null && reasoningTokens > 0),
      reasoningTokens,
    });
    return text;
  }

  // chat_completions (OpenAI, DeepSeek, SiliconFlow, OpenRouter, vLLM, etc.)
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: userPrompt });
  const payload = { model, messages, stream: false };
  if (!isFixedTempReasoningModel(model)) {
    payload.temperature = temperature;
  }
  if (thinking) {
    if (kind === 'deepseek') payload.thinking = { type: 'enabled' };
    else payload.reasoning_effort = effort;
  }
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `AI 请求失败（HTTP ${res.status}）`);
  const msg = data?.choices?.[0]?.message || {};
  const rawContent = String(msg.content || '');
  const reasoningTokensRaw = data?.usage?.completion_tokens_details?.reasoning_tokens ?? data?.usage?.reasoning_tokens;
  const reasoningTokens = Number.isFinite(Number(reasoningTokensRaw)) ? Number(reasoningTokensRaw) : null;
  const usedReasoning = Boolean(msg.reasoning_content || msg.reasoning)
    || /<think>/iu.test(rawContent)
    || (reasoningTokens !== null && reasoningTokens > 0);
  const text = stripThinkTags(rawContent);
  if (!text) throw new Error('AI 返回内容为空。');
  emitMeta({ usedReasoning, reasoningTokens });
  return text;
}

export async function fetchLocalAiModels({ config, apiKey = '', fetchImpl = fetch, signal }) {
  const { kind, protocol, baseUrl } = resolveAiEndpointMeta(config);
  if (!baseUrl) throw new Error('请先填写服务地址（Base URL）。');
  if (protocol !== 'ollama' && kind !== 'ollama' && !apiKey) {
    throw new Error('请先填写 API Key 再获取模型列表。');
  }

  if (protocol === 'ollama') {
    const res = await fetchImpl(`${baseUrl}/api/tags`, { method: 'GET', signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `获取 Ollama 模型列表失败（HTTP ${res.status}）`);
    const models = (Array.isArray(data?.models) ? data.models : [])
      .map((m) => String(m?.name || '').trim())
      .filter(Boolean);
    return { models: [...new Set(models)].slice(0, 500), hasMore: false };
  }

  const headers = {
    Accept: 'application/json',
    ...(protocol === 'gemini_native'
      ? { 'x-goog-api-key': apiKey }
      : protocol === 'anthropic_messages'
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : (apiKey ? { Authorization: `Bearer ${apiKey}` } : {})),
  };
  const res = await fetchImpl(`${baseUrl}/models`, { method: 'GET', headers, signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || data?.error || `获取模型列表失败（HTTP ${res.status}）`);

  const rawItems = protocol === 'gemini_native' ? data?.models : data?.data;
  if (!Array.isArray(rawItems)) throw new Error('上游未返回标准的模型列表，可手动填写模型 ID。');
  const set = new Set();
  for (const item of rawItems) {
    const id = protocol === 'gemini_native' && typeof item?.name === 'string'
      ? item.name.replace(/^models\//u, '')
      : item?.id;
    if (typeof id === 'string' && id.trim() && id.length <= 160 && (!apiKey || !id.includes(apiKey))) {
      set.add(id.trim());
    }
    if (set.size >= 501) break;
  }
  const models = [...set].slice(0, 500).sort((a, b) => a.localeCompare(b));
  return {
    models,
    hasMore: set.size > 500 || Boolean(data?.nextPageToken || data?.has_more),
  };
}

function extractJsonBlock(text) {
  const cleaned = stripThinkTags(text)
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const arrMatch = cleaned.match(/\[[\s\S]*\]/u);
    if (arrMatch) return JSON.parse(arrMatch[0]);
    const objMatch = cleaned.match(/\{[\s\S]*\}/u);
    if (objMatch) return JSON.parse(objMatch[0]);
    throw new Error('AI 返回格式无法解析为 JSON，请更换模型或重试。');
  }
}

export async function testLocalAiConnection({ config, apiKey, fetchImpl = fetch, signal }) {
  const reply = await callLocalAi({
    config,
    apiKey,
    systemPrompt: 'Reply with OK only.',
    userPrompt: 'Ping',
    temperature: 0,
    thinking: false,
    fetchImpl,
    signal,
  });
  return { ok: true, reply: reply.slice(0, 60) };
}

export async function classifyTrackLanguages({ config, apiKey, items, fetchImpl = fetch, signal }) {
  if (!Array.isArray(items) || !items.length) return [];
  const systemPrompt = [
    '你是音乐曲库语种分类助手。根据每首歌的歌名、歌手、专辑，判断其主要演唱语种。',
    '只能从以下 6 个值中选择：zh（中文/国语/华语/粤语统一归zh）、en（英语）、ja（日语）、ko（韩语）、instrumental（纯音乐/伴奏/BGM/钢琴曲/交响乐）、other（其他小语种如俄语法语西语等）。',
    '严格输出 JSON 数组，不要输出任何额外解释或 markdown。格式：[{"id":"...","language":"zh|en|ja|ko|instrumental|other","reason":"简短依据(<=12字)"}]。',
  ].join('\n');

  const results = [];
  const batchSize = 20;
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize).map((t) => ({
      id: t.id,
      title: t.title || '',
      artist: t.artist || '',
      album: t.album || '',
    }));
    const raw = await callLocalAi({
      config,
      apiKey,
      systemPrompt,
      userPrompt: JSON.stringify(batch),
      temperature: 0.1,
      thinking: false,
      fetchImpl,
      signal,
    });
    const parsed = extractJsonBlock(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.results) ? parsed.results : []);
    const byId = new Map(list.map((r) => [String(r?.id || ''), r]));
    for (const item of batch) {
      const hit = byId.get(String(item.id));
      const lang = ALLOWED_LANGS.has(hit?.language) ? hit.language : '';
      results.push({
        id: item.id,
        title: item.title,
        artist: item.artist,
        language: lang,
        reason: String(hit?.reason || '').slice(0, 30),
      });
    }
  }
  return results;
}

const TARGET_LANG_NAMES = Object.freeze({
  zh: '简体中文',
  'zh-CN': '简体中文',
  'zh-Hans': '简体中文',
  'zh-Hant': '繁體中文',
  'zh-TW': '繁體中文',
  yue: '粵語',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  de: 'Deutsch',
  es: 'Español',
  it: 'Italiano',
  pt: 'Português',
  ru: 'Русский',
  sv: 'Svenska',
  th: 'ไทย',
  vi: 'Tiếng Việt',
});

export function targetLanguageMatchesSource(sourceLanguage, targetLanguage) {
  const src = String(sourceLanguage || '').trim().toLowerCase();
  const tgt = String(targetLanguage || 'zh').trim().toLowerCase();
  if (!src || !tgt) return false;
  if (src === tgt) return true;
  if ((src === 'zh' || src === 'yue') && tgt.startsWith('zh')) return true;
  return src === tgt.split('-')[0];
}

export async function translateLyricLinesLocal({
  config,
  apiKey,
  lines,
  targetLanguage = 'zh',
  trackTitle = '',
  trackArtist = '',
  sourceLanguage = '',
  thinking,
  thinkingEffort,
  onMeta,
  fetchImpl = fetch,
  signal,
}) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const useThinking = thinking !== undefined ? Boolean(thinking) : Boolean(config?.translationThinking);
  const effort = thinkingEffort || config?.translationThinkingEffort || 'medium';
  const payload = lines.map((line, i) => ({ i, text: String(line.text || '').trim() }));
  const targetName = TARGET_LANG_NAMES[targetLanguage] || targetLanguage;
  const metaParts = [
    trackTitle ? `歌名：${trackTitle}` : '',
    trackArtist ? `歌手：${trackArtist}` : '',
    sourceLanguage ? `原曲语种：${sourceLanguage}` : '',
  ].filter(Boolean);
  const systemPrompt = [
    `你是专业歌词翻译助手。请结合整首歌的语境、情绪、人称与意象，将输入 JSON 数组中的每行歌词翻译为自然、优美、忠实原意的 ${targetName}（${targetLanguage}）。`,
    ...(metaParts.length ? [`当前曲目信息：${metaParts.join(' · ')}`] : []),
    '严格规则：',
    '1. 保持索引 i 与输入一一对应，全曲人称、语气和专有名词前后统一；',
    '2. 跳过制作人员/元数据行（如作词、作曲、编曲、制作人、Lyricist、Composer、Arranged by、出品等）、纯拟声词/空行或本身已是目标语言的歌词，这些行返回空字符串 ""；',
    '3. 禁止偷懒将非目标语言的原文原样照抄作为译文，必须真正翻译；',
    '4. 严格只输出 JSON 数组：[{"i":0,"tlyric":"译文"}]，不要输出任何额外说明或 markdown。',
  ].join('\n');

  const out = lines.map((l) => ({ ...l }));
  const startedAt = Date.now();
  let usedReasoning = false;
  let reasoningTokens = 0;
  let sawTokenCount = false;
  const batchSize = 120;
  for (let start = 0; start < payload.length; start += batchSize) {
    const chunk = payload.slice(start, start + batchSize);
    const raw = await callLocalAi({
      config,
      apiKey,
      systemPrompt,
      userPrompt: JSON.stringify(chunk),
      temperature: 0.25,
      thinking: useThinking,
      thinkingEffort: effort,
      onMeta: (m) => {
        if (m.usedReasoning) usedReasoning = true;
        if (typeof m.reasoningTokens === 'number') {
          reasoningTokens += m.reasoningTokens;
          sawTokenCount = true;
        }
      },
      fetchImpl,
      signal,
    });
    const parsed = extractJsonBlock(raw);
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.lines) ? parsed.lines : []);
    for (const item of arr) {
      const idx = Number(item?.i);
      if (Number.isInteger(idx) && idx >= 0 && idx < out.length) {
        const translated = String(item.tlyric || '').replace(/[\r\n]+/gu, ' ').trim();
        if (translated) out[idx].tlyric = translated;
      }
    }
  }
  onMeta?.({
    elapsedMs: Date.now() - startedAt,
    targetLanguage,
    thinkingRequested: useThinking,
    thinkingEffort: effort,
    usedReasoning,
    reasoningTokens: sawTokenCount ? reasoningTokens : null,
  });
  return out;
}
