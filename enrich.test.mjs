import assert from 'node:assert/strict';
import test from 'node:test';
import { callLocalAi, fetchLocalAiModels, stripThinkTags, translateLyricLinesLocal } from './ai.mjs';

test('stripThinkTags strips <think> blocks cleanly', () => {
  assert.equal(stripThinkTags('<think>internal reasoning</think>\n[{"i":0,"tlyric":"你好"}]'), '[{"i":0,"tlyric":"你好"}]');
  assert.equal(stripThinkTags('plain text'), 'plain text');
});

test('callLocalAi supports thinking mode across Gemini, OpenAI-compatible, and Ollama', async () => {
  // 1. Gemini: passes thinkingConfig and filters out thought parts
  let geminiBody = null;
  const geminiReply = await callLocalAi({
    config: { provider: 'gemini', model: 'gemini-2.5-flash' },
    apiKey: 'gk_test',
    userPrompt: 'hello',
    thinking: true,
    thinkingEffort: 'high',
    fetchImpl: async (_url, init) => {
      geminiBody = JSON.parse(init.body);
      return Response.json({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'let me think deeply...' },
              { text: '[{"i":0,"tlyric":"世界"}]' },
            ],
          },
        }],
      });
    },
  });
  assert.equal(geminiBody.generationConfig.thinkingConfig.thinkingBudget, 8192);
  assert.equal(geminiReply, '[{"i":0,"tlyric":"世界"}]');

  // 2. OpenAI reasoning model: omits temperature, passes reasoning_effort, strips <think>
  let openaiBody = null;
  const openaiReply = await callLocalAi({
    config: { provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'deepseek-reasoner' },
    apiKey: 'sk_test',
    userPrompt: 'hello',
    thinking: true,
    thinkingEffort: 'medium',
    fetchImpl: async (_url, init) => {
      openaiBody = JSON.parse(init.body);
      return Response.json({
        choices: [{ message: { content: '<think>reasoning</think>[{"i":0,"tlyric":"译文"}]' } }],
      });
    },
  });
  assert.equal('temperature' in openaiBody, false);
  assert.equal(openaiBody.reasoning_effort, 'medium');
  assert.equal(openaiReply, '[{"i":0,"tlyric":"译文"}]');

  // 3. Ollama: passes think flag and strips <think>
  let ollamaBody = null;
  const ollamaReply = await callLocalAi({
    config: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b' },
    userPrompt: 'hello',
    thinking: true,
    fetchImpl: async (_url, init) => {
      ollamaBody = JSON.parse(init.body);
      return Response.json({ message: { content: '<think>step 1</think>OK' } });
    },
  });
  assert.equal(ollamaBody.think, true);
  assert.equal(ollamaReply, 'OK');
});

test('translateLyricLinesLocal sends full-song context in a single call and honors translationThinking', async () => {
  let seenSystem = '';
  let seenThinking = null;
  let calls = 0;
  const lines = [
    { time: 1.2, text: 'Hello world' },
    { time: 4.5, text: 'Good night' },
  ];
  const out = await translateLyricLinesLocal({
    config: {
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      translationThinking: true,
      translationThinkingEffort: 'high',
    },
    apiKey: 'sk_test',
    lines,
    trackTitle: 'Night Song',
    trackArtist: 'Tester',
    sourceLanguage: 'en',
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      seenSystem = body.messages[0].content;
      seenThinking = body.reasoning_effort;
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify([
              { i: 0, tlyric: '你好世界' },
              { i: 1, tlyric: '晚安' },
            ]),
          },
        }],
      });
    },
  });
  assert.equal(calls, 1);
  assert.match(seenSystem, /Night Song/);
  assert.match(seenSystem, /Tester/);
  assert.equal(seenThinking, 'high');
  assert.equal(out[0].tlyric, '你好世界');
  assert.equal(out[1].tlyric, '晚安');
});

test('callLocalAi supports responses and anthropic_messages protocols and fetchLocalAiModels lists models', async () => {
  // OpenAI Responses protocol
  let respPath = '';
  let respBody = null;
  const respText = await callLocalAi({
    config: { kind: 'openai', protocol: 'responses', model: 'gpt-5-mini' },
    apiKey: 'sk_resp',
    userPrompt: 'Ping',
    thinking: true,
    thinkingEffort: 'low',
    fetchImpl: async (url, init) => {
      respPath = String(url);
      respBody = JSON.parse(init.body);
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] });
    },
  });
  assert.match(respPath, /\/responses$/);
  assert.equal(respBody.reasoning.effort, 'low');
  assert.equal('temperature' in respBody, false);
  assert.equal(respText, 'OK');

  // Anthropic Messages protocol
  let antHeaders = null;
  const antText = await callLocalAi({
    config: { kind: 'anthropic', protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' },
    apiKey: 'ak_test',
    userPrompt: 'Ping',
    thinking: true,
    thinkingEffort: 'low',
    fetchImpl: async (_url, init) => {
      antHeaders = init.headers;
      return Response.json({ content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'OK' }] });
    },
  });
  assert.equal(antHeaders['x-api-key'], 'ak_test');
  assert.equal(antText, 'OK');

  // Fetch models across OpenAI-compatible and Ollama
  const openaiModels = await fetchLocalAiModels({
    config: { kind: 'deepseek', protocol: 'chat_completions' },
    apiKey: 'sk_ds',
    fetchImpl: async () => Response.json({ data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }] }),
  });
  assert.deepEqual(openaiModels.models, ['deepseek-chat', 'deepseek-reasoner']);

  const ollamaModels = await fetchLocalAiModels({
    config: { kind: 'ollama', protocol: 'ollama' },
    fetchImpl: async () => Response.json({ models: [{ name: 'qwen3:8b' }, { name: 'llama3.2:latest' }] }),
  });
  assert.deepEqual(ollamaModels.models, ['qwen3:8b', 'llama3.2:latest']);
});
