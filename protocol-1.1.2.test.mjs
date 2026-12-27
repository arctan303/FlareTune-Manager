import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteInstance } from './remote.mjs';
import { createManagerServer } from './server.mjs';
import { ManagerStore } from './store.mjs';

function memoryVault() {
  const map = new Map();
  return {
    async get({ service, name }) { return map.get(`${service}:${name}`) ?? null; },
    async set({ service, name, value }) { map.set(`${service}:${name}`, value); },
    async delete({ service, name }) { map.delete(`${service}:${name}`); },
  };
}

async function createTestHarness(mockWorkerFetch) {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-112-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: memoryVault() });
  const srv = await createManagerServer({ store, port: 0, fetchImpl: mockWorkerFetch });
  let cookie = '';
  let csrf = '';

  const req = async (path, { method = 'GET', body } = {}) => {
    const headers = {
      Origin: srv.url,
      ...(cookie ? { Cookie: cookie } : {}),
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['X-Requested-With'] = 'FlareTuneManager';
      if (csrf) headers['X-Manager-Csrf'] = csrf;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const m = /ft_manager=([^;]+)/u.exec(setCookie);
      if (m) cookie = `ft_manager=${m[1]}`;
    }
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  const st0 = await req('/api/state');
  csrf = st0.data.csrf;

  return {
    srv,
    store,
    req,
    refreshCsrf: async () => {
      const st = await req('/api/state');
      csrf = st.data.csrf;
      return st.data;
    },
    close: async () => {
      await srv.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('RemoteInstance.updateTrackLoudness fails fast when expectedRecordingVersion is missing', async () => {
  const remote = new RemoteInstance('https://tune.example.com', { fetchImpl: async () => Response.json({}) });
  await assert.rejects(
    () => remote.updateTrackLoudness('trk_1', { trackGainDb: -2.5, trackPeak: 0.9 }),
    /expectedRecordingVersion/u,
  );
});

test('v1.1.2 contract: worker AI plans import, session sources cache, non-Chinese targetLanguage enrich, and TaskQueue lock & cleanup', async () => {
  const counts = { sources: 0, extensions: 0, artistGroups: 0, lyricsSettings: 0, savedLyrics: [], deletedIds: [] };
  let slowDeleteRelease = null;

  const mockFetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const p = url.pathname;
    const m = (init.method || 'GET').toUpperCase();

    // Local AI mock endpoint
    if (url.hostname === 'ai.mock.local') {
      if (p.endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify([{ i: 0, tlyric: 'Hello world' }]) } }],
          usage: { completion_tokens_details: { reasoning_tokens: 128 } },
        });
      }
    }

    // Worker mock endpoints
    if ((p === '/api/auth/login' || p === '/api/auth/session') && m === 'POST') {
      return new Response(JSON.stringify({ ok: true, data: { authenticated: true, user: { username: 'admin', role: 'admin' } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=mock_sess; Path=/' },
      });
    }
    if (p === '/api/auth/me' || p === '/api/auth/session') {
      return Response.json({ ok: true, data: { authenticated: true, user: { username: 'admin', role: 'admin' } } });
    }
    if (p === '/api/sources') {
      counts.sources += 1;
      return Response.json({ ok: true, data: { sources: [{ id: 'local', label: 'Local', enabled: true }] } });
    }
    if (p === '/api/admin/extensions') {
      counts.extensions += 1;
      return Response.json({ ok: true, data: { extensions: [] } });
    }
    if (p === '/api/artist-groups') {
      counts.artistGroups += 1;
      return Response.json({ ok: true, data: { groups: [], revision: 1 } });
    }
    if (p === '/api/admin/catalog/artists') {
      return Response.json({ ok: true, data: { artists: [{ id: 'art_1', name: 'Singer' }], nextOffset: null } });
    }
    if (p === '/api/admin/ai/plans') {
      return Response.json({
        ok: true,
        data: {
          plans: [{ id: 'plan_w1', name: 'Worker DeepSeek', kind: 'deepseek', protocol: 'chat_completions', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', enabled: true }],
        },
      });
    }
    if (p === '/api/admin/lyrics/settings') {
      counts.lyricsSettings += 1;
      return Response.json({ ok: true, data: { targetLanguage: 'en' } });
    }
    if (p === '/api/tracks/trk_ja/lyrics/rescrape' && m === 'POST') {
      return Response.json({
        ok: true,
        data: {
          revision: 2,
          recordingVersion: 'rv_1',
          etag: 'etag_2',
          lines: [{ time: 1.0, text: 'こんにちは世界' }],
        },
      });
    }
    if (p === '/api/tracks/trk_ja/lyrics' && m === 'PUT') {
      const body = JSON.parse(init.body);
      counts.savedLyrics.push(body);
      return Response.json({ ok: true, data: { revision: 3, etag: 'etag_3' } });
    }
    if (p.startsWith('/api/admin/catalog/tracks/') && m === 'DELETE') {
      const id = p.split('/').pop();
      if (slowDeleteRelease) {
        await new Promise((resolve) => { slowDeleteRelease = resolve; });
      }
      counts.deletedIds.push(id);
      return Response.json({ ok: true, data: { deleted: true } });
    }
    return new Response(JSON.stringify({ ok: false, error: `Unhandled ${m} ${url}` }), { status: 404 });
  };

  const h = await createTestHarness(mockFetch);
  try {
    // 1. Unauthenticated /api/ai/worker-plans returns 401
    const unauthPlans = await h.req('/api/ai/worker-plans');
    assert.equal(unauthPlans.status, 401);

    // Connect as admin
    const conn = await h.req('/api/connect', {
      method: 'POST',
      body: { name: 'MockSite', baseUrl: 'https://tune.example.com', username: 'admin', password: 'secret' },
    });
    assert.equal(conn.status, 200);
    await h.refreshCsrf();

    // 2. Authenticated /api/ai/worker-plans returns Worker plans (fixes H1)
    const workerPlans = await h.req('/api/ai/worker-plans');
    assert.equal(workerPlans.status, 200);
    assert.equal(workerPlans.data.plans.length, 1);
    assert.equal(workerPlans.data.plans[0].name, 'Worker DeepSeek');

    // 3. Session sources cache + compact artist picker (fixes M2)
    await h.req('/api/catalog/sources');
    await h.req('/api/catalog/sources');
    await h.req('/api/catalog/artists?compact=1&q=sin');
    assert.equal(counts.sources, 1);
    assert.equal(counts.extensions, 1);
    assert.equal(counts.artistGroups, 0);

    // 4. Save local AI plan & run /api/enrich/run verifying non-Chinese targetLanguage='en' (fixes H3 + M1)
    const savedPlan = await h.req('/api/ai/plans', {
      method: 'POST',
      body: { name: 'MockAI', kind: 'custom', protocol: 'chat_completions', baseUrl: 'https://ai.mock.local/v1', model: 'mock-m', apiKey: 'sk_mock', setActive: true },
    });
    assert.equal(savedPlan.status, 200);

    const enrichRes = await h.req('/api/enrich/run', {
      method: 'POST',
      body: {
        items: [{ id: 'trk_ja', title: 'Song', artist: 'Artist', language: 'ja', recordingVersion: 'rv_1', lyricStatus: 'missing', lyricRevision: 0 }],
        steps: { lyrics: true, translate: true },
        thinking: true,
      },
    });
    assert.equal(enrichRes.status, 202);
    // Wait for enrich task to finish
    for (let i = 0; i < 40; i += 1) {
      const t = await h.req('/api/tasks');
      const task = t.data.tasks.find((x) => x.id === enrichRes.data.task.id);
      if (task && task.status !== 'running') {
        assert.equal(task.status, 'completed');
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(counts.lyricsSettings, 1);
    assert.equal(counts.savedLyrics.length, 1);
    assert.equal(counts.savedLyrics[0].translationLanguage, 'en');
    assert.equal(counts.savedLyrics[0].lines[0].tlyric, 'Hello world');

    // 5. Async batch-delete + TaskQueue mutual-exclusion lockKey (409 TASK_CONFLICT) + DELETE /api/tasks
    slowDeleteRelease = () => {};
    const del1 = await h.req('/api/catalog/tracks/batch-delete', {
      method: 'POST',
      body: { items: [{ id: 'trk_1', title: 'T1', updatedAt: '2026-01-01T00:00:00.000Z' }], async: true },
    });
    assert.equal(del1.status, 202);

    const del2 = await h.req('/api/catalog/tracks/batch-delete', {
      method: 'POST',
      body: { items: [{ id: 'trk_2', title: 'T2', updatedAt: '2026-01-01T00:00:00.000Z' }], async: true },
    });
    assert.equal(del2.status, 409);
    assert.equal(del2.data.code, 'TASK_CONFLICT');

    // Release slow delete & wait for completion
    await new Promise((r) => setTimeout(r, 20));
    if (typeof slowDeleteRelease === 'function') slowDeleteRelease();
    slowDeleteRelease = null;
    for (let i = 0; i < 40; i += 1) {
      const t = await h.req('/api/tasks');
      const task = t.data.tasks.find((x) => x.id === del1.data.task.id);
      if (task && task.status !== 'running') {
        assert.equal(task.status, 'completed');
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(counts.deletedIds, ['trk_1']);

    // Clear finished tasks
    const cleared = await h.req('/api/tasks', { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    assert.ok(cleared.data.removed >= 2);
    const afterClear = await h.req('/api/tasks');
    assert.equal(afterClear.data.tasks.length, 0);

    // 6. delete-preview returns structured counts (graceful when D1 not linked)
    const preview = await h.req('/api/catalog/tracks/delete-preview', {
      method: 'POST',
      body: { ids: ['trk_1'] },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.d1Available, false);
    assert.equal(preview.data.counts.playlistItems, 0);
  } finally {
    await h.close();
  }
});
