import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  const tracks = new Map([
    ['trk_loc_001', {
      id: 'trk_loc_001', source: 'local', title: 'Local Song', artist: 'Alice', album: 'First',
      language: 'zh', duration: 200, availability: { status: 'available' }, updatedAt: '2026-12-20T00:00:00.000Z',
    }],
    ['trk_youtube_abcdefghijk', {
      id: 'trk_youtube_abcdefghijk', source: 'youtube', title: 'YT Song', artist: 'Bob', album: 'Remote',
      language: 'en', duration: 185, availability: { status: 'available' }, updatedAt: '2026-12-20T00:00:00.000Z',
    }],
  ]);
  const deletedR2 = [];
  let rolledBackTo = '';
  const artists = new Map([
    ['art_loc_1', { id: 'art_loc_1', source: 'local', name: 'Alice', originalName: 'Alice', displayName: '', aliases: [], canonicalArtistId: 'art_loc_1', defaultForName: true, updatedAt: '2026-12-20T00:00:00.000Z' }],
    ['art_youtube_1', { id: 'art_youtube_1', source: 'youtube', name: 'Alice YT', originalName: 'Alice YT', displayName: '', aliases: [], canonicalArtistId: 'art_youtube_1', updatedAt: '2026-12-20T00:00:00.000Z' }],
  ]);
  const albums = new Map([
    ['alb_loc_1', { id: 'alb_loc_1', source: 'local', title: 'First', originalName: 'First', displayName: '', aliases: [], artistId: 'art_loc_1', artist: 'Alice', year: 2025, updatedAt: '2026-12-20T00:00:00.000Z' }],
  ]);
  let groupRevision = 1;
  const artistGroups = new Map();

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();

    // Cloudflare API mocks
    if (url.hostname === 'api.cloudflare.com') {
      if (url.pathname.endsWith('/workers/scripts/tune/settings')) {
        return Response.json({
          success: true,
          result: {
            bindings: [
              { type: 'd1', name: 'DB', id: 'd1-uuid-1234' },
              { type: 'r2_bucket', name: 'MEDIA_BUCKET', bucket_name: 'tune-media' },
              { type: 'plain_text', name: 'MEDIA_PREFIX', text: 'media' },
            ],
          },
        });
      }
      if (url.pathname.endsWith('/d1/database/d1-uuid-1234/export')) {
        return Response.json({
          success: true,
          result: { status: 'complete', result: { signed_url: 'https://r2-export.example.com/dump.sql' } },
        });
      }
      if (url.pathname.endsWith('/d1/database/d1-uuid-1234/query')) {
        const body = JSON.parse(init.body || '{}');
        if (body.sql.includes('FROM tracks')) {
          return Response.json({
            success: true,
            result: [{
              results: [
                { id: 'trk_loc_001', source: 'local', title: 'Local Song', media_ref: 'audio/aaaa1111bbbb2222.mp3', cover_ref: null, metadata_json: '{}' },
                { id: 'trk_youtube_abcdefghijk', source: 'youtube', title: 'YT Song', media_ref: null, cover_ref: 'cover/ytcover11112222.jpg', metadata_json: '{}' },
              ],
            }],
          });
        }
        if (body.sql.includes('FROM albums')) {
          return Response.json({
            success: true,
            result: [{ results: [{ id: 'alb_youtube_1', cover_ref: 'cover/ytalbum33334444.jpg', metadata_json: '{}' }] }],
          });
        }
        return Response.json({ success: true, result: [{ results: [] }] });
      }
      if (url.pathname.endsWith('/r2/buckets/tune-media/objects') && method === 'GET') {
        return Response.json({
          success: true,
          result: [
            { key: 'media/audio/aaaa1111bbbb2222.mp3', size: 1024 },
            { key: 'media/cover/ytcover11112222.jpg', size: 512 },
            { key: 'media/cover/ytalbum33334444.jpg', size: 512 },
            { key: 'media/audio/orphan9999888877.mp3', size: 2048 },
          ],
          result_info: { is_truncated: false },
        });
      }
      if (url.pathname.includes('/r2/buckets/tune-media/objects/') && method === 'DELETE') {
        deletedR2.push(decodeURIComponent(url.pathname.split('/objects/')[1]));
        return Response.json({ success: true, result: {} });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/versions')) {
        return Response.json({
          success: true,
          result: { items: [{ id: 'ver-prev-001', number: 1, metadata: { created_on: '2026-12-18T00:00:00Z' } }] },
        });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/deployments') && method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        rolledBackTo = body.versions?.[0]?.version_id || '';
        return Response.json({ success: true, result: { id: 'dep-1', versions: body.versions } });
      }
      return Response.json({ success: false, errors: [{ message: `Unhandled CF route ${url.pathname}` }] }, { status: 404 });
    }

    if (url.hostname === 'r2-export.example.com') {
      return new Response('CREATE TABLE ft_instance (id INT);\n', { status: 200 });
    }

    // Remote FlareTune instance mocks
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          authenticated: true,
          user: { accountId: 'acc_admin', username: 'admin', role: 'admin' },
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok123; HttpOnly; Path=/' },
      });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') {
      return Response.json({ ok: true, data: {} });
    }
    if (url.pathname === '/api/instance/status') {
      return Response.json({ ok: true, data: { state: 'ready', schemaVersion: 1, targetVersion: 1 } });
    }
    if (url.pathname === '/api/admin/extensions') {
      return Response.json({ ok: true, data: { extensions: [{ id: 'youtube', enabled: true, status: 'ready' }] } });
    }
    if (url.pathname === '/api/admin/catalog/tracks' && method === 'GET') {
      const source = url.searchParams.get('source') || 'all';
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const list = [...tracks.values()].filter((t) => {
        if (source !== 'all' && t.source !== source) return false;
        if (q && !t.title.toLowerCase().includes(q) && !t.artist.toLowerCase().includes(q)) return false;
        return true;
      });
      return Response.json({ ok: true, data: { tracks: list, total: list.length, nextCursor: null } });
    }
    const trackMatch = /^\/api\/admin\/catalog\/tracks\/([A-Za-z0-9_-]+)$/u.exec(url.pathname);
    if (trackMatch) {
      const id = trackMatch[1];
      const existing = tracks.get(id);
      if (!existing) return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
      if (method === 'GET') return Response.json({ ok: true, data: existing });
      if (method === 'PUT') {
        const patch = JSON.parse(init.body || '{}');
        const updated = { ...existing, ...patch, updatedAt: '2026-12-21T00:00:00.000Z' };
        tracks.set(id, updated);
        return Response.json({ ok: true, data: updated });
      }
      if (method === 'DELETE') {
        tracks.delete(id);
        return Response.json({ ok: true, data: { id, deleted: true, removed: true } });
      }
    }
    if (url.pathname === '/api/admin/catalog/artists' && method === 'GET') {
      return Response.json({ ok: true, data: { artists: [...artists.values()], nextOffset: null } });
    }
    const singleArtistMatch = /^\/api\/admin\/catalog\/artists\/([\w-]+)$/u.exec(url.pathname);
    if (singleArtistMatch && method === 'GET') {
      const found = artists.get(singleArtistMatch[1]);
      return found ? Response.json({ ok: true, data: found }) : Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
    }
    if (url.pathname === '/api/admin/catalog/artists' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const created = { id: 'art_loc_new', source: 'local', name: body.name, originalName: body.name, displayName: body.displayName || '', aliases: body.aliases || [], canonicalArtistId: 'art_loc_new', updatedAt: '2026-12-21T00:00:00.000Z' };
      artists.set(created.id, created);
      return Response.json({ ok: true, data: created }, { status: 201 });
    }
    if (url.pathname === '/api/admin/catalog/albums' && method === 'GET') {
      return Response.json({ ok: true, data: { albums: [...albums.values()], nextOffset: null } });
    }
    if (url.pathname === '/api/artist-groups' && method === 'GET') {
      return Response.json({ ok: true, data: { revision: groupRevision, groups: [...artistGroups.values()] } });
    }
    if (url.pathname === '/api/artist-groups' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      if (body.expectedRevision !== groupRevision) return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });
      if (!Array.isArray(body.memberIds) || body.memberIds.length < 2) {
        return Response.json({ ok: false, error: 'INVALID_REQUEST' }, { status: 400 });
      }
      const id = 'art_grp_11111111-1111-4111-8111-111111111111';
      const members = body.memberIds.map((mid, i) => {
        const a = artists.get(mid);
        return { id: mid, source: a.source, sourceId: mid, name: a.name, coverUrl: null, position: i };
      });
      const group = {
        id,
        name: body.name || members[0].name,
        aliases: body.aliases || [],
        coverUrl: null,
        sources: [...new Set(members.map((m) => m.source))],
        members,
        createdAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
      };
      groupRevision += 1;
      artistGroups.set(id, group);
      return Response.json({ ok: true, data: { revision: groupRevision, group } }, { status: 201 });
    }
    if (url.pathname === '/media/tracks/trk_youtube_abcdefghijk') {
      const payload = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00mock-audio-stream');
      return new Response(payload, {
        status: init.headers?.Range ? 206 : 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(payload.length),
          ...(init.headers?.Range ? { 'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}` } : {}),
        },
      });
    }
    return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  };

  return { mockFetch, deletedR2, getRolledBackTo: () => rolledBackTo };
}

test('Manager server supports multi-source catalog, audio preview, local scan, D1 backup, and R2 audit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-srv-'));
  const musicDir = join(dir, 'music');
  const backupsDir = join(dir, 'backups');
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const { mockFetch, deletedR2, getRolledBackTo } = createMockFetch();
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mockFetch, backupsRoot: backupsDir });

  try {
    // 1. Serves Web UI static files with CSP
    const indexRes = await fetch(`${url}/`);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /FlareTune Manager/);
    assert.match(indexRes.headers.get('content-security-policy') || '', /default-src 'self'/);

    // 2. Rejects mutation without X-Requested-With / CSRF
    const badPost = await fetch(`${url}/api/connect`, { method: 'POST', body: '{}' });
    assert.equal(badPost.status, 403);

    // 3. Get initial CSRF & connect instance
    const initState = await (await fetch(`${url}/api/state`)).json();
    let csrf = initState.csrf;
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
    const get = async (path, headers = {}) => fetch(`${url}${path}`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
    });

    const cfRes = await post('/api/cf-profiles', {
      name: 'MainCF',
      accountId: '0123456789abcdef0123456789abcdef',
      apiToken: 'cf-token-xyz',
    });
    assert.equal(cfRes.status, 200);

    const conn = await post('/api/connect', {
      name: 'Prod',
      baseUrl: 'https://tune.example.com',
      username: 'admin',
      password: 'secret',
      cfProfileId: cfRes.data.profile.id,
    });
    assert.equal(conn.status, 200);
    assert.equal(conn.data.instance.name, 'Prod');

    // 4. Unified catalog (all + youtube) & batch edit
    const allRes = await (await get('/api/catalog/tracks?source=all')).json();
    assert.equal(allRes.tracks.length, 2);
    const ytRes = await (await get('/api/catalog/tracks?source=youtube')).json();
    assert.equal(ytRes.tracks.length, 1);
    assert.equal(ytRes.tracks[0].id, 'trk_youtube_abcdefghijk');

    const batchEdit = await post('/api/catalog/tracks/batch-update', {
      items: allRes.tracks,
      patch: { language: 'ja' },
    });
    assert.equal(batchEdit.status, 200);
    assert.equal(batchEdit.data.succeeded, 2);

    // 5. Audio preview proxy with HTTP Range
    const streamRes = await get('/api/media/track/trk_youtube_abcdefghijk', { Range: 'bytes=0-10' });
    assert.equal(streamRes.status, 206);
    assert.match(streamRes.headers.get('content-type') || '', /audio\/mpeg/);

    // 6. CSV export
    const csvRes = await get('/api/catalog/export?format=csv');
    assert.equal(csvRes.status, 200);
    assert.match(await csvRes.text(), /trk_youtube_abcdefghijk/);

    // 7. Local folder scan + local audio Range preview
    await rm(musicDir, { recursive: true, force: true }).catch(() => {});
    const { mkdir } = await import('node:fs/promises');
    await mkdir(musicDir, { recursive: true });
    await writeFile(join(musicDir, 'demo.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xaa, 0xbb]));
    const scanRes = await post('/api/local/scan', { path: musicDir, checkDuplicates: true });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.data.files.length, 1);
    const localPlay = await get(`/api/local/file/${scanRes.data.files[0].id}/audio`, { Range: 'bytes=0-3' });
    assert.equal(localPlay.status, 206);

    // 8. CF auto-discover, D1 backup, R2 orphan audit & cleanup, Worker rollback
    const disc = await post('/api/ops/cf/discover', { workerName: 'tune' });
    assert.equal(disc.status, 200);
    assert.equal(disc.data.d1DatabaseId, 'd1-uuid-1234');
    assert.equal(disc.data.r2Bucket, 'tune-media');

    const backupTask = await post('/api/ops/backups', {});
    assert.equal(backupTask.status, 202);
    // Poll until backup finishes
    let doneBackup = null;
    for (let i = 0; i < 20; i += 1) {
      const list = await (await get('/api/ops/backups')).json();
      if (list.backups.length) { doneBackup = list.backups[0]; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(doneBackup?.filename?.endsWith('.sql'));

    const audit = await post('/api/ops/audit/storage', {});
    assert.equal(audit.status, 200);
    assert.equal(audit.data.orphans.length, 1);
    assert.equal(audit.data.orphans[0].key, 'media/audio/orphan9999888877.mp3');

    const cleaned = await post('/api/ops/audit/delete-orphans', {
      keys: ['media/audio/orphan9999888877.mp3', 'media/cover/ytcover11112222.jpg'],
    });
    assert.equal(cleaned.data.deleted, 1);
    assert.equal(cleaned.data.failed, 1);
    assert.deepEqual(deletedR2, ['media/audio/orphan9999888877.mp3']);

    const rb = await post('/api/ops/worker/rollback', { versionId: 'ver-prev-001' });
    assert.equal(rb.status, 200);
    assert.equal(getRolledBackTo(), 'ver-prev-001');

    // 9. Artists, Albums, and Artist Groups (1.1.0 /api/artist-groups) + static UI modules
    const artList = await (await get('/api/catalog/artists')).json();
    assert.equal(artList.artists.length, 2);
    const albList = await (await get('/api/catalog/albums')).json();
    assert.equal(albList.albums.length, 1);
    const createdGroup = await post('/api/catalog/artist-groups', {
      memberIds: ['art_loc_1', 'art_youtube_1'],
      name: 'Alice',
    });
    assert.equal(createdGroup.status, 201);
    assert.equal(createdGroup.data.group.id, 'art_grp_11111111-1111-4111-8111-111111111111');
    const groupsAfter = await (await get('/api/catalog/artist-groups')).json();
    assert.equal(groupsAfter.groups.length, 1);
    assert.equal(groupsAfter.groups[0].members.length, 2);
    const mergedOnly = await (await get('/api/catalog/artists?merge=merged')).json();
    assert.equal(mergedOnly.mergedGroups.length, 1);
    assert.equal(mergedOnly.mergedGroups[0].id, 'art_grp_11111111-1111-4111-8111-111111111111');
    assert.deepEqual(mergedOnly.mergedGroups[0].members.map((m) => m.id), ['art_loc_1', 'art_youtube_1']);
    assert.equal((await fetch(`${url}/settings.js`)).status, 200);
    assert.equal((await fetch(`${url}/catalog-entities.js`)).status, 200);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
