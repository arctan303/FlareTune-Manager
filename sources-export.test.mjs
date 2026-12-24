import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagerServer } from './server.mjs';
import { ManagerStore } from './store.mjs';

function createMemoryVault() {
  const map = new Map();
  return {
    async get({ service, name }) { return map.get(`${service}:${name}`) ?? null; },
    async set({ service, name, value }) { map.set(`${service}:${name}`, value); },
    async delete({ service, name }) { map.delete(`${service}:${name}`); },
  };
}

function createMockFetch() {
  const tracks = [
    { id: 'trk_loc_1', source: 'local', title: '本地中文歌', artist: '甲', album: '一', language: 'zh', duration: 200, trackGainDb: -8.2, availability: { status: 'available' }, updatedAt: '2026-12-20T00:00:00.000Z' },
    { id: 'trk_youtube_1', source: 'youtube', title: 'English Song', artist: 'B', album: 'Two', language: 'en', duration: 180, availability: { status: 'available' }, updatedAt: '2026-12-20T00:00:00.000Z' },
    { id: 'trk_kugou_1', source: 'kugou', title: '日本語の歌', artist: '丙', album: '三', language: 'ja', duration: 210, availability: { status: 'source_disabled' }, updatedAt: '2026-12-20T00:00:00.000Z' },
  ];
  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: { authenticated: true, csrfToken: 'remote-csrf', user: { accountId: 'acc_admin', username: 'admin', role: 'admin' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok; HttpOnly; Path=/' } });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') return Response.json({ ok: true, data: {} });
    if (url.pathname === '/api/admin/extensions') {
      return Response.json({
        ok: true,
        data: {
          extensions: [
            { id: 'youtube', kind: 'source', enabled: true, status: 'ready' },
            { id: 'kugou', kind: 'source', enabled: false, status: 'disabled' },
            { id: 'some-plugin', kind: 'plugin', enabled: true, status: 'ready' },
          ],
        },
      });
    }
    if (url.pathname === '/api/sources') {
      return Response.json({
        ok: true,
        data: {
          sources: [
            { id: 'local', displayName: '本地源', isExternal: false, status: 'ready', connected: true },
            { id: 'youtube', displayName: 'YouTube Music', isExternal: true, status: 'ready', connected: true },
          ],
        },
      });
    }
    if (url.pathname === '/api/admin/catalog/tracks' && method === 'GET') {
      const source = url.searchParams.get('source') || 'all';
      const missingLoudness = url.searchParams.get('missingLoudness') === '1';
      let list = tracks.filter((t) => source === 'all' || t.source === source);
      if (missingLoudness) list = list.filter((t) => t.source === 'local' && t.trackGainDb == null);
      return Response.json({
        ok: true,
        data: {
          tracks: list,
          total: list.length,
          nextCursor: null,
        },
      });
    }
    return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  };
  return mockFetch;
}

test('Manager sources endpoint merges catalog sources and export honors language / missingLoudness filters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-src-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: createMockFetch(), backupsRoot: join(dir, 'backups') });
  try {
    const state = await (await fetch(`${url}/api/state`)).json();
    let csrf = state.csrf;
    let cookie = '';
    const post = async (path, body) => {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          Origin: url,
          'X-Requested-With': 'FlareTuneManager',
          'X-Manager-Csrf': csrf,
          'Content-Type': 'application/json',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify(body),
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const data = await res.json();
      if (data.csrf) csrf = data.csrf;
      return { status: res.status, data };
    };
    const get = async (path) => fetch(`${url}${path}`, { headers: cookie ? { Cookie: cookie } : {} });

    const conn = await post('/api/connect', {
      name: 'Prod', baseUrl: 'https://tune.example.com', username: 'admin', password: 'secret',
    });
    assert.equal(conn.status, 200);

    const srcRes = await (await get('/api/catalog/sources')).json();
    const ids = srcRes.sources.map((s) => s.id);
    assert.deepEqual(ids, ['local', 'youtube', 'kugou']);
    assert.equal(srcRes.sources.find((s) => s.id === 'kugou').enabled, false);
    assert.equal(srcRes.sources.find((s) => s.id === 'kugou').label, '酷狗音乐');
    assert.equal(srcRes.sources.find((s) => s.id === 'youtube').label, 'YouTube Music');

    const jaCsv = await (await get('/api/catalog/export?format=csv&language=ja')).text();
    assert.match(jaCsv, /trk_kugou_1/);
    assert.doesNotMatch(jaCsv, /trk_loc_1/);
    assert.doesNotMatch(jaCsv, /trk_youtube_1/);

    const missingJson = await (await get('/api/catalog/export?format=json&missingLoudness=1')).json();
    assert.equal(missingJson.count, 0);
    assert.equal(missingJson.tracks.length, 0);

    const allJson = await (await get('/api/catalog/export?format=json')).json();
    assert.equal(allJson.count, 3);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
