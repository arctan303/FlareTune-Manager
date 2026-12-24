const ALLOWED_LANGS = new Set(['zh', 'en', 'ja', 'ko', 'instrumental', 'other']);

export const DEFAULT_AI_CONFIG = Object.freeze({
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  savedApiKey: false,
});

function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/u, '');
}

function defaultBaseUrl(provider) {
  if (provider === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  if (provider === 'ollama') return 'http://127.0.0.1:11434';
  return 'https://api.openai.com/v1';
}

export async function callLocalAi({
  config,
  apiKey = '',
  systemPrompt = '',
  userPrompt,
  temperature = 0.1,
  fetchImpl = fetch,
  signal,
}) {
  const provider = config?.provider || 'openai';
  const model = String(config?.model || '').trim();
  const baseUrl = trimTrailingSlash(config?.baseUrl || defaultBaseUrl(provider));
  if (!model) throw new Error('请先在设置 → AI 服务中填写模型名称。');
  if (provider !== 'ollama' && !apiKey) {
    throw new Error('请先在设置 → AI 服务中配置 API Key。');
  }

  if (provider === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { temperature },
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Gemini 请求失败（HTTP ${res.status}）`);
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini 返回内容为空。');
    return text;
  }

  if (provider === 'ollama') {
    const endpoint = `${baseUrl}/api/chat`;
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: false, options: { temperature } }),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `Ollama 请求失败（HTTP ${res.status}）`);
    const text = String(data?.message?.content || '').trim();
    if (!text) throw new Error('Ollama 返回内容为空。');
    return text;
  }

  // OpenAI-compatible (OpenAI, DeepSeek, SiliconFlow, OpenRouter, vLLM, etc.)
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: userPrompt });
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, temperature }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `AI 请求失败（HTTP ${res.status}）`);
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('AI 返回内容为空。');
  return text;
}

function extractJsonBlock(text) {
  const cleaned = String(text || '')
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

export async function translateLyricLinesLocal({
  config,
  apiKey,
  lines,
  targetLanguage = 'zh-CN',
  fetchImpl = fetch,
  signal,
}) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const payload = lines.map((line, i) => ({ i, text: String(line.text || '').trim() }));
  const systemPrompt = [
    `你是专业歌词翻译助手。请将输入 JSON 数组中的每行歌词翻译为自然流畅的 ${targetLanguage === 'zh-CN' ? '简体中文' : targetLanguage}。`,
    '保持行数与索引 i 一一对应；本身已是中文或纯拟声/空行的可保留原文或留空字符串。',
    '严格输出 JSON 数组：[{"i":0,"tlyric":"译文"}]，不要输出任何额外说明。',
  ].join('\n');

  const out = lines.map((l) => ({ ...l }));
  const batchSize = 40;
  for (let start = 0; start < payload.length; start += batchSize) {
    const chunk = payload.slice(start, start + batchSize);
    const raw = await callLocalAi({
      config,
      apiKey,
      systemPrompt,
      userPrompt: JSON.stringify(chunk),
      temperature: 0.2,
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
  return out;
}
