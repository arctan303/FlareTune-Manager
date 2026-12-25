import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagerServer } from './server.mjs';
import { ManagerStore } from './store.mjs';
import { RemoteInstance } from './remote.mjs';
import { normalizeCoverUrl } from './routes-lyrics.mjs';

function createMemoryVault() {
  const map = new Map();
  return {
    async get({ service, name }) { return map.get(`${service}:${name}`) ?? null; },
    async set({ service, name, value }) { map.set(`${service}:${name}`, value); },
    async delete({ service, name }) { map.delete(`${service}:${name}`); },
  };
}

function createV11MockServer({ failArtistGroups = false } = {}) {
  let groupRevision = 3;
  let seq = 0;
  const groupIdFor = () => {
    seq += 1;
    const tail = String(seq).padStart(12, '0');
    return `art_grp_12345678-1234-4123-8123-${tail}`;
  };

  const artists = new Map([
    ['art_loc_jay', { id: 'art_loc_jay', source: 'local', sourceId: 'jay', name: 'Jay Chou', originalName: 'Jay Chou', displayName: '', aliases: [], coverUrl: null, updatedAt: '2026-12-24T00:00:00.000Z' }],
    ['art_kugou_3520', { id: 'art_kugou_3520', source: 'kugou', sourceId: '3520', name: '周杰伦', originalName: '周杰伦', displayName: '', aliases: [], coverUrl: null, updatedAt: '2026-12-24T00:00:00.000Z' }],
    ['art_youtube_UC1', { id: 'art_youtube_UC1', source: 'youtube', sourceId: 'UC1', name: 'Jay YT', originalName: 'Jay YT', displayName: '', aliases: [], coverUrl: null, updatedAt: '2026-12-24T00:00:00.000Z' }],
    ['art_spotify_sp9', { id: 'art_spotify_sp9', source: 'spotify', sourceId: 'sp9', name: 'Jay Spotify', originalName: 'Jay Spotify', displayName: '', aliases: [], coverUrl: null, updatedAt: '2026-12-24T00:00:00.000Z' }],
  ]);

  const groups = new Map();
  const photoWorkspaces = new Map([
    ['art_loc_jay', { revision: 4, managed: true, photo: { url: '/media/artist-photos/art_loc_jay?v=4' }, mode: 'manual' }],
    ['art_kugou_3520', { revision: 2, managed: true, photo: null, mode: null }],
    ['art_youtube_UC999', { revision: 0, managed: false, photo: null, mode: null }],
  ]);

  // Strict 1.1.0 lyrics state
  const lyricState = new Map([
    ['trk_loc_empty', {
      recordingVersion: 'rec_empty_1',
      revision: 0,
      etag: null,
      status: 'missing',
      lines: [],
      syncMode: 'none',
    }],
    ['trk_kugou_ready', {
      recordingVersion: 'rec_kg_1',
      revision: 2,
      etag: 'etag_v2',
      status: 'ready',
      lines: [
        { time: 1.5, text: 'Hello world' },
        { time: 5.0, text: 'Second line' },
      ],
      syncMode: 'line',
    }],
  ]);

  const recorded = {
    photoAutoCalls: [],
    photoUploadCalls: [],
    lyricRequests: [],
    groupRequests: [],
    d1Queries: [],
  };

  const makeWorkspace = (trackId) => {
    const s = lyricState.get(trackId);
    if (!s) return null;
    const hasLyrics = s.status === 'ready' && s.lines.length > 0;
    return {
      recordingVersion: s.recordingVersion,
      revision: s.revision,
      etag: s.etag,
      status: hasLyrics ? 'ready' : 'missing',
      song: { id: trackId, title: trackId, artist: 'Jay', album: '', duration: 200, language: 'en' },
      aiCompletionEnabled: true,
      asset: hasLyrics ? { status: 'ready', original: { lines: s.lines, syncMode: s.syncMode } } : null,
      lyrics: hasLyrics ? {
        lines: s.lines,
        tlyric: s.lines.map((l) => l.tlyric || '').join('\n'),
        recordingVersion: s.recordingVersion,
        revision: s.revision,
        etag: s.etag,
        resultRef: `${s.revision}.${s.etag}`,
        syncMode: s.syncMode,
      } : null,
    };
  };

  const assertExpectedLyric = (trackId, body) => {
    const s = lyricState.get(trackId);
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0
      || typeof body.recordingVersion !== 'string'
      || !Object.hasOwn(body, 'etag')
      || (body.etag !== null && (typeof body.etag !== 'string' || !body.etag))) {
      return Response.json({ ok: false, error: 'INVALID_LYRICS', message: 'Invalid lyric document' }, { status: 422 });
    }
    if (body.expectedRevision !== s.revision || body.recordingVersion !== s.recordingVersion || body.etag !== s.etag) {
      return Response.json({ ok: false, error: 'LYRIC_RESULT_CHANGED', message: 'The saved lyrics or recording changed' }, { status: 409 });
    }
    return null;
  };

  const assertEditorLines = (lines) => {
    if (!Array.isArray(lines) || !lines.length) return false;
    const allowed = new Set(['time', 'endTime', 'text', 'tlyric', 'words']);
    for (const l of lines) {
      if (!l || typeof l !== 'object' || typeof l.text !== 'string' || !l.text.trim()) return false;
      if (Object.keys(l).some((k) => !allowed.has(k))) return false;
      if (l.tlyric !== undefined && (typeof l.tlyric !== 'string' || /[\r\n]/u.test(l.tlyric))) return false;
    }
    return true;
  };

  const memberOf = (artistId) => {
    const a = artists.get(artistId);
    if (!a) return null;
    // Deliberately omit source on some responses to test dynamic prefix inference
    return {
      id: a.id,
      source: a.id === 'art_kugou_3520' ? undefined : a.source,
      sourceId: a.sourceId,
      name: a.name,
      coverUrl: a.coverUrl,
      position: 0,
    };
  };

  const groupIdByMember = (artistId) => {
    for (const g of groups.values()) {
      if (g.members.some((m) => m.id === artistId)) return g.id;
    }
    return null;
  };

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();

    // Local Ollama AI mock
    if (url.hostname === '127.0.0.1' && url.port === '11434' && url.pathname === '/api/chat') {
      const body = JSON.parse(init.body || '{}');
      const items = JSON.parse(body.messages.at(-1).content);
      const translated = items.map((item) => ({ i: item.i, tlyric: `译:${item.text}` }));
      return Response.json({ message: { content: JSON.stringify(translated) } });
    }

    // Cloudflare D1 mock
    if (url.hostname === 'api.cloudflare.com' && url.pathname.endsWith('/query')) {
      const body = JSON.parse(init.body || '{}');
      recorded.d1Queries.push(body.sql);
      return Response.json({
        success: true,
        result: [{
          results: [
            {
              id: 'trk_loc_empty', source: 'local', title: 'Empty Song', artist_display: 'Jay',
              album_display: 'A', language: 'en', duration_sec: 200, cover_ref: null,
              recording_version: 'rec_empty_1', lyric_status: null, lyric_source: null,
              lyric_revision: null, lyric_etag: null, has_translation: 0, lyric_updated_at: null,
            },
            {
              id: 'trk_kugou_ready', source: 'kugou', title: 'Ready Song', artist_display: '周杰伦',
              album_display: 'B', language: 'en', duration_sec: 210, cover_ref: 'cover/aabbccddeeff0011.jpg',
              recording_version: 'rec_kg_1', lyric_status: 'ready', lyric_source: 'lrclib',
              lyric_revision: 2, lyric_etag: 'etag_v2', has_translation: 0, lyric_updated_at: '2026-12-24T00:00:00.000Z',
            },
          ],
        }],
      });
    }

    // Auth
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: { authenticated: true, user: { accountId: 'acc_admin', username: 'admin', role: 'admin' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok; Path=/' } });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') return Response.json({ ok: true, data: {} });

    // Dynamic sources including kugou & spotify
    if (url.pathname === '/api/sources') {
      return Response.json({
        ok: true,
        data: {
          sources: [
            { id: 'local', displayName: '本地源', isExternal: false, status: 'ready', connected: true },
            { id: 'youtube', displayName: 'YouTube Music', isExternal: true, status: 'ready', connected: true },
            { id: 'kugou', displayName: '酷狗音乐', isExternal: true, status: 'ready', connected: true },
            { id: 'spotify', displayName: 'Spotify', isExternal: true, status: 'ready', connected: true },
          ],
        },
      });
    }
    if (url.pathname === '/api/admin/extensions') {
      return Response.json({
        ok: true,
        data: {
          extensions: [
            { id: 'youtube', kind: 'source', enabled: true, status: 'ready' },
            { id: 'kugou', kind: 'source', enabled: true, status: 'ready' },
            { id: 'spotify', kind: 'source', enabled: true, status: 'ready' },
          ],
        },
      });
    }

    // Admin artists
    if (url.pathname === '/api/admin/catalog/artists' && method === 'GET') {
      return Response.json({ ok: true, data: { artists: [...artists.values()], nextOffset: null } });
    }
    const adminArtistMatch = /^\/api\/admin\/catalog\/artists\/([\w-]+)$/u.exec(url.pathname);
    if (adminArtistMatch && method === 'GET') {
      const a = artists.get(adminArtistMatch[1]);
      return a ? Response.json({ ok: true, data: a }) : Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
    }

    // Legacy 1.0.x endpoint MUST 404
    if (url.pathname === '/api/artists/links') {
      return Response.json({ ok: false, error: 'NOT_FOUND', message: 'Legacy endpoint removed' }, { status: 404 });
    }

    // 1.1.0 /api/artist-groups*
    if (url.pathname === '/api/artist-groups' && method === 'GET') {
      recorded.groupRequests.push({ method, path: url.pathname });
      if (failArtistGroups) return Response.json({ ok: false, error: 'NOT_FOUND', message: 'Groups unavailable' }, { status: 404 });
      return Response.json({ ok: true, data: { revision: groupRevision, groups: [...groups.values()] } });
    }
    if (url.pathname === '/api/artist-groups/candidates' && method === 'GET') {
      recorded.groupRequests.push({ method, path: url.pathname + url.search });
      for (const k of url.searchParams.keys()) {
        if (!['q', 'online'].includes(k)) {
          return Response.json({ ok: false, error: 'INVALID_REQUEST' }, { status: 400 });
        }
      }
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const candidates = [...artists.values()]
        .filter((a) => !q || a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
        .map((a) => ({ id: a.id, source: a.source, name: a.name, coverUrl: a.coverUrl, groupId: groupIdByMember(a.id), registered: true }));
      return Response.json({ ok: true, data: { revision: groupRevision, candidates } });
    }
    if (url.pathname === '/api/artist-groups' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      recorded.groupRequests.push({ method, path: url.pathname, body });
      if (Object.keys(body).some((k) => !['memberIds', 'name', 'aliases', 'expectedRevision'].includes(k))) {
        return Response.json({ ok: false, error: 'INVALID_REQUEST' }, { status: 400 });
      }
      if (body.expectedRevision !== groupRevision) return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });
      if (!Array.isArray(body.memberIds) || body.memberIds.length < 2) {
        return Response.json({ ok: false, error: 'INVALID_REQUEST', message: 'At least 2 members required' }, { status: 400 });
      }
      const id = groupIdFor();
      const members = body.memberIds.map((mid, i) => ({ ...memberOf(mid), position: i }));
      const group = {
        id,
        name: body.name || members[0].name,
        aliases: body.aliases || [],
        coverUrl: null,
        sources: [...new Set(members.map((m) => m.source).filter(Boolean))],
        members,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      };
      groupRevision += 1;
      groups.set(id, group);
      photoWorkspaces.set(id, { revision: 0, managed: true, photo: null, mode: null });
      return Response.json({ ok: true, data: { revision: groupRevision, group } }, { status: 201 });
    }
    const groupRoute = /^\/api\/artist-groups\/(art_grp_[0-9a-f-]{36})(?:\/(members)(?:\/([A-Za-z0-9_-]+))?)?$/u.exec(url.pathname);
    if (groupRoute) {
      const [, gid, action, mid] = groupRoute;
      const group = groups.get(gid);
      if (!group) return Response.json({ ok: false, error: 'ARTIST_GROUP_NOT_FOUND' }, { status: 404 });
      const body = init.body ? JSON.parse(init.body) : {};
      recorded.groupRequests.push({ method, path: url.pathname, body });
      if (body.expectedRevision !== groupRevision) return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });

      if (!action && method === 'PATCH') {
        group.name = body.name ?? group.name;
        group.aliases = body.aliases ?? group.aliases;
        groupRevision += 1;
        return Response.json({ ok: true, data: { revision: groupRevision, group } });
      }
      if (!action && method === 'DELETE') {
        groups.delete(gid);
        groupRevision += 1;
        return Response.json({ ok: true, data: { revision: groupRevision, dissolved: true, groupId: gid, group: null } });
      }
      if (action === 'members' && !mid && method === 'POST') {
        group.members.push({ ...memberOf(body.artistId), position: group.members.length });
        group.sources = [...new Set(group.members.map((m) => m.source).filter(Boolean))];
        groupRevision += 1;
        return Response.json({ ok: true, data: { revision: groupRevision, group } }, { status: 201 });
      }
      if (action === 'members' && mid && method === 'DELETE') {
        group.members = group.members.filter((m) => m.id !== mid);
        groupRevision += 1;
        if (!group.members.length) {
          groups.delete(gid);
          return Response.json({ ok: true, data: { revision: groupRevision, dissolved: true, group: null } });
        }
        group.sources = [...new Set(group.members.map((m) => m.source).filter(Boolean))];
        return Response.json({ ok: true, data: { revision: groupRevision, dissolved: false, group } });
      }
    }

    // 1.1.0 /api/artists/:id/photos*
    const photoMatch = /^\/api\/artists\/([A-Za-z0-9_-]+)\/photos(?:\/(automatic|upload))?$/u.exec(url.pathname);
    if (photoMatch) {
      const [, id, action] = photoMatch;
      const ws = photoWorkspaces.get(id);
      if (!ws) return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
      if (method === 'GET' && !action) return Response.json({ ok: true, data: ws });
      if (method === 'POST' && action === 'automatic') {
        const body = init.body ? JSON.parse(init.body) : {};
        recorded.photoAutoCalls.push({ id, body });
        if (Object.keys(body).some((k) => k !== 'expectedRevision') || !Number.isSafeInteger(body.expectedRevision)) {
          return Response.json({ ok: false, error: 'INVALID_REQUEST' }, { status: 400 });
        }
        if (body.expectedRevision !== ws.revision) {
          return Response.json({ ok: false, error: 'ARTIST_PHOTO_CHANGED' }, { status: 409 });
        }
        ws.revision += 1;
        ws.mode = 'automatic';
        ws.photo = { url: `/media/artist-photos/${id}?v=${ws.revision}` };
        return Response.json({ ok: true, data: { ...ws, outcome: 'updated' } });
      }
      if (method === 'PUT' && action === 'upload') {
        const revStr = url.searchParams.get('expectedRevision');
        recorded.photoUploadCalls.push({
          id,
          expectedRevision: revStr,
          mediaSize: init.headers?.['X-FlareTune-Media-Size'] || init.headers?.['x-flaretune-media-size'] || '',
        });
        if (url.searchParams.size !== 1 || !/^\d+$/u.test(revStr || '')) {
          return Response.json({ ok: false, error: 'INVALID_REQUEST' }, { status: 400 });
        }
        if (Number(revStr) !== ws.revision) return Response.json({ ok: false, error: 'ARTIST_PHOTO_CHANGED' }, { status: 409 });
        ws.revision += 1;
        ws.mode = 'manual';
        ws.photo = { url: `/media/artist-photos/${id}?v=${ws.revision}` };
        return Response.json({ ok: true, data: ws });
      }
    }

    // 1.1.0 /api/tracks/:id/lyrics*
    const lyricMatch = /^\/api\/tracks\/([A-Za-z0-9_-]+)\/lyrics(?:\/(workspace|preview|rescrape|candidates|candidates\/apply|translate))?$/u.exec(url.pathname);
    if (lyricMatch) {
      const [, trackId, action] = lyricMatch;
      const s = lyricState.get(trackId);
      if (!s) return Response.json({ ok: false, error: 'TRACK_NOT_FOUND' }, { status: 404 });

      if (method === 'GET' && action === 'workspace') {
        return Response.json({ ok: true, data: makeWorkspace(trackId) });
      }
      if (method === 'GET' && action === 'candidates') {
        recorded.lyricRequests.push({ method, path: url.pathname + url.search });
        return Response.json({
          ok: true,
          data: {
            candidates: [{
              source: 'lrclib',
              providerLyricId: 'lrc_999',
              matchedTitle: 'Matched Title',
              matchedArtist: 'Matched Artist',
              matchedAlbum: 'Matched Album',
              matchedDuration: 201,
              durationDelta: 1,
              score: 95,
            }],
            warnings: [],
            truncated: false,
          },
        });
      }
      if (method === 'POST' && action === 'candidates') {
        // 1.1.0 MUST reject POST /candidates!
        return Response.json({ ok: false, error: 'NOT_FOUND', message: 'Use GET for candidates' }, { status: 404 });
      }
      const body = init.body ? JSON.parse(init.body) : {};
      recorded.lyricRequests.push({ method, path: url.pathname, body });

      if (method === 'POST' && action === 'preview') {
        const parsedLines = String(body.lrc || '').split('\n').filter(Boolean).map((line, i) => ({
          time: i * 2,
          text: line.replace(/^\[[^\]]+\]\s*/u, ''),
        }));
        const ws = makeWorkspace(trackId);
        return Response.json({
          ok: true,
          data: {
            ...ws,
            lyrics: { lines: parsedLines, tlyric: '', syncMode: 'line' },
          },
        });
      }
      if (method === 'PUT' && !action) {
        if (Object.hasOwn(body, 'deltaMs')) {
          if (typeof body.etag !== 'string' || !body.etag) {
            return Response.json({ ok: false, error: 'INVALID_LYRICS' }, { status: 422 });
          }
          if (body.etag !== s.etag) return Response.json({ ok: false, error: 'LYRIC_RESULT_CHANGED' }, { status: 409 });
          s.revision += 1;
          s.etag = `etag_v${s.revision}`;
          s.lines = s.lines.map((l) => ({ ...l, time: Math.max(0, (l.time ?? 0) + body.deltaMs / 1000) }));
          return Response.json({ ok: true, data: makeWorkspace(trackId) });
        }
        const err = assertExpectedLyric(trackId, body);
        if (err) return err;
        if (body.reset === true) {
          s.revision += 1;
          s.etag = null;
          s.status = 'missing';
          s.lines = [];
          s.syncMode = 'none';
          return Response.json({ ok: true, data: { status: 'not_found', revision: s.revision, recordingVersion: s.recordingVersion, etag: null } });
        }
        if (!assertEditorLines(body.lines)) {
          return Response.json({ ok: false, error: 'INVALID_LYRICS' }, { status: 422 });
        }
        s.revision += 1;
        s.etag = `etag_v${s.revision}`;
        s.status = 'ready';
        s.lines = body.lines;
        s.syncMode = 'line';
        return Response.json({ ok: true, data: makeWorkspace(trackId) });
      }
      if (method === 'POST' && action === 'rescrape') {
        if (Object.keys(body).some((k) => !['expectedRevision', 'recordingVersion', 'etag'].includes(k))) {
          return Response.json({ ok: false, error: 'INVALID_LYRICS' }, { status: 422 });
        }
        const err = assertExpectedLyric(trackId, body);
        if (err) return err;
        s.revision += 1;
        s.etag = `etag_v${s.revision}`;
        s.status = 'ready';
        s.lines = [{ time: 0.5, text: 'Scraped lyric line' }];
        s.syncMode = 'line';
        return Response.json({ ok: true, data: makeWorkspace(trackId) });
      }
      if (method === 'POST' && action === 'candidates/apply') {
        const allowed = ['expectedRevision', 'recordingVersion', 'etag', 'source', 'providerLyricId', 'searchTitle', 'searchArtist'];
        if (Object.keys(body).some((k) => !allowed.includes(k))) {
          return Response.json({ ok: false, error: 'INVALID_LYRICS' }, { status: 422 });
        }
        const err = assertExpectedLyric(trackId, body);
        if (err) return err;
        s.revision += 1;
        s.etag = `etag_v${s.revision}`;
        s.status = 'ready';
        s.lines = [{ time: 2.0, text: `Applied from ${body.providerLyricId}` }];
        s.syncMode = 'line';
        return Response.json({ ok: true, data: makeWorkspace(trackId) });
      }
      if (method === 'POST' && action === 'translate') {
        if (!body.resultRef || body.resultRef !== `${s.revision}.${s.etag}`) {
          return Response.json({ ok: false, error: 'INVALID_LYRICS' }, { status: 422 });
        }
        return Response.json({ ok: true, data: { ...makeWorkspace(trackId), translationState: 'ready' } });
      }
    }

    return Response.json({ ok: false, error: 'NOT_FOUND', path: url.pathname }, { status: 404 });
  };

  return { mockFetch, recorded, lyricState, groups, photoWorkspaces };
}

async function createAuthedClient(url) {
  const initState = await (await fetch(`${url}/api/state`)).json();
  let csrf = initState.csrf;
  let cookie = '';
  const req = async (method, path, body, headers = {}) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(method !== 'GET' ? {
          Origin: url,
          'X-Requested-With': 'FlareTuneManager',
          'X-Manager-Csrf': csrf,
        } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body !== undefined ? (body instanceof Uint8Array || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await res.json();
    if (data.csrf) csrf = data.csrf;
    return { status: res.status, data };
  };
  return {
    get: (path) => req('GET', path),
    post: (path, body) => req('POST', path, body),
    patch: (path, body) => req('PATCH', path, body),
    put: (path, body) => req('PUT', path, body),
    del: (path, body) => req('DELETE', path, body),
    upload: (path, bytes, contentType) => req('POST', path, bytes, { 'Content-Type': contentType }),
  };
}

test('Manager aligns artist-groups and artist photos with 1.1.0 server contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-110-art-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const mock = createV11MockServer();
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mock.mockFetch, backupsRoot: join(dir, 'backups') });

  try {
    const api = await createAuthedClient(url);
    const conn = await api.post('/api/connect', {
      name: 'V11', baseUrl: 'https://v11.example.com', username: 'admin', password: 'secret',
    });
    assert.equal(conn.status, 200);

    // 1. Reject creating a 1-member group
    const oneMember = await api.post('/api/catalog/artist-groups', { memberIds: ['art_loc_jay'], name: 'Solo' });
    assert.equal(oneMember.status, 400);

    // 2. Create a >=2 member group including local + kugou (dynamic source inference)
    const created = await api.post('/api/catalog/artist-groups', {
      memberIds: ['art_loc_jay', 'art_kugou_3520'],
      name: '周杰伦',
      aliases: ['Jay'],
      expectedRevision: 3,
    });
    assert.equal(created.status, 201);
    const gid = created.data.group.id;
    assert.match(gid, /^art_grp_/);

    // 3. List merged groups preserves art_grp_* ID and infers kugou source
    const mergedRes = await api.get('/api/catalog/artists?merge=merged');
    assert.equal(mergedRes.status, 200);
    assert.equal(mergedRes.data.mergedGroupCount, 1);
    assert.equal(mergedRes.data.mergedGroups[0].id, gid);
    assert.deepEqual(mergedRes.data.mergedGroups[0].sources.sort(), ['kugou', 'local']);

    // 4. Dynamic source filter works for spotify & kugou
    const listAll = await api.get('/api/catalog/artists');
    assert.equal(listAll.status, 200);
    const kg = listAll.data.artists.find((a) => a.id === 'art_kugou_3520');
    const sp = listAll.data.artists.find((a) => a.id === 'art_spotify_sp9');
    assert.equal(kg.source, 'kugou');
    assert.equal(kg.groupId, gid);
    assert.equal(kg.merged, true);
    assert.equal(sp.source, 'spotify');
    assert.equal(sp.merged, false);

    // 5. Candidates search (local + online)
    const cands = await api.get('/api/catalog/artist-groups/candidates?q=Jay&online=1');
    assert.equal(cands.status, 200);
    assert.ok(cands.data.candidates.some((c) => c.id === 'art_spotify_sp9'));

    // 6. Rename & add dynamic source member
    const patched = await api.patch(`/api/catalog/artist-groups/${gid}`, {
      name: '周杰伦 Jay Chou',
      aliases: ['Jay', '周董'],
      expectedRevision: created.data.revision,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.group.name, '周杰伦 Jay Chou');

    const added = await api.post(`/api/catalog/artist-groups/${gid}/members`, {
      artistId: 'art_spotify_sp9',
      expectedRevision: patched.data.revision,
    });
    assert.equal(added.status, 201);
    assert.equal(added.data.group.members.length, 3);

    // 7. Photo workspace & auto/upload pass real expectedRevision
    const photoWs = await api.get('/api/catalog/artists/art_loc_jay/photos');
    assert.equal(photoWs.status, 200);
    assert.equal(photoWs.data.revision, 4);

    // When expectedRevision omitted, Manager MUST fetch workspace revision first
    const autoRes = await api.post('/api/catalog/artists/art_loc_jay/photo/auto', {});
    assert.equal(autoRes.status, 200);
    assert.deepEqual(mock.recorded.photoAutoCalls[0], { id: 'art_loc_jay', body: { expectedRevision: 4 } });

    // Upload forwards expectedRevision & X-FlareTune-Media-Size
    const uploadRes = await api.upload(
      '/api/catalog/artists/art_loc_jay/photo/upload',
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      'image/jpeg',
    );
    assert.equal(uploadRes.status, 200);
    assert.equal(mock.recorded.photoUploadCalls[0].expectedRevision, '5');
    assert.equal(mock.recorded.photoUploadCalls[0].mediaSize, '6');

    // Unmanaged external artist fails cleanly without hitting /automatic
    const unmanaged = await api.post('/api/catalog/artists/art_youtube_UC999/photo/auto', {});
    assert.equal(unmanaged.status, 404);
    assert.equal(mock.recorded.photoAutoCalls.length, 1);

    // Group photo auto-match works with art_grp_* ID
    const grpPhoto = await api.post(`/api/catalog/artists/${gid}/photo/auto`, { expectedRevision: 0 });
    assert.equal(grpPhoto.status, 200);
    assert.equal(grpPhoto.data.revision, 1);

    // 8. Stale photo revision surfaces 409
    const stalePhoto = await api.post('/api/catalog/artists/art_loc_jay/photo/auto', { expectedRevision: 1 });
    assert.equal(stalePhoto.status, 409);

    // 9. Remove member & dissolve group
    const removed = await api.del(`/api/catalog/artist-groups/${gid}/members/art_spotify_sp9`, {
      expectedRevision: added.data.revision,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.dissolved, false);
    assert.equal(removed.data.group.members.length, 2);

    const dissolved = await api.del(`/api/catalog/artist-groups/${gid}`, {
      expectedRevision: removed.data.revision,
    });
    assert.equal(dissolved.status, 200);
    assert.equal(dissolved.data.dissolved, true);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Manager does not swallow 404 from /api/artist-groups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-110-err-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const mock = createV11MockServer({ failArtistGroups: true });
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mock.mockFetch, backupsRoot: join(dir, 'backups') });

  try {
    const api = await createAuthedClient(url);
    await api.post('/api/connect', {
      name: 'Broken', baseUrl: 'https://v11.example.com', username: 'admin', password: 'secret',
    });
    const res = await api.get('/api/catalog/artists');
    assert.equal(res.status, 404);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Manager lyrics workbench aligns with 1.1.0 freshLyrics.js contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-110-lyr-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const mock = createV11MockServer();
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mock.mockFetch, backupsRoot: join(dir, 'backups') });

  try {
    const api = await createAuthedClient(url);
    const cf = await api.post('/api/cf-profiles', {
      name: 'CF', accountId: '0123456789abcdef0123456789abcdef', apiToken: 'tok',
    });
    assert.equal(cf.status, 200);
    await api.post('/api/connect', {
      name: 'V11', baseUrl: 'https://v11.example.com', username: 'admin', password: 'secret',
      cfProfileId: cf.data.profile.id,
    });
    await api.post('/api/instances', {
      id: (await api.get('/api/state')).data.activeInstance.id,
      name: 'V11',
      baseUrl: 'https://v11.example.com',
      username: 'admin',
      cfProfileId: cf.data.profile.id,
      d1DatabaseId: 'd1-test-uuid',
    });
    await api.post('/api/ai/config', { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5' });

    // 1. D1 direct query uses independent lyric_records schema
    const listRes = await api.get('/api/lyrics/tracks?status=all');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.d1Direct, true);
    assert.equal(listRes.data.stats.missingCount, 1);
    assert.equal(listRes.data.stats.readyCount, 1);
    assert.match(mock.recorded.d1Queries[0], /media_type = 'audio'/);
    assert.match(mock.recorded.d1Queries[0], /lyric_records/);

    // 2. Empty track workspace returns etag: null; LRC import reads preview.lyrics.lines and sends etag: null
    const emptyWs = await api.get('/api/lyrics/track/trk_loc_empty');
    assert.equal(emptyWs.status, 200);
    assert.equal(emptyWs.data.etag, null);

    const savedImport = await api.put('/api/lyrics/track/trk_loc_empty', {
      lrc: '[00:01.00] First line\n[00:03.00] Second line',
      expectedRevision: 0,
      recordingVersion: 'rec_empty_1',
      etag: null,
    });
    assert.equal(savedImport.status, 200);
    assert.equal(savedImport.data.lyrics.lines.length, 2);

    // 3. Candidates uses GET and returns matchedTitle/matchedArtist/matchedDuration
    const cands = await api.post('/api/lyrics/track/trk_kugou_ready/candidates', {
      title: 'Ready Song', artist: '周杰伦',
    });
    assert.equal(cands.status, 200);
    assert.equal(cands.data.candidates[0].matchedTitle, 'Matched Title');
    assert.equal(cands.data.candidates[0].matchedArtist, 'Matched Artist');
    assert.equal(cands.data.candidates[0].matchedDuration, 201);

    // 4. Local AI translate reads ws.lyrics.lines and writes back with exact version tuple
    const localTrans = await api.post('/api/lyrics/track/trk_kugou_ready/translate', {});
    assert.equal(localTrans.status, 200);
    assert.equal(localTrans.data.mode, 'local-ai');
    assert.equal(localTrans.data.result.lyrics.lines[0].tlyric, '译:Hello world');

    // 5. Instance AI translate passes resultRef
    const instTrans = await api.post('/api/lyrics/track/trk_kugou_ready/translate', { mode: 'instance' });
    assert.equal(instTrans.status, 200);
    assert.equal(instTrans.data.mode, 'instance');

    // 6. Apply candidate sends strict allowed keys + expectedRevision/recordingVersion/etag
    const applied = await api.post('/api/lyrics/track/trk_kugou_ready/apply', {
      source: 'lrclib',
      providerLyricId: 'lrc_999',
      searchTitle: 'Ready Song',
      searchArtist: '周杰伦',
    });
    assert.equal(applied.status, 200);
    assert.match(applied.data.lyrics.lines[0].text, /lrc_999/);

    // 7. Shift timeline sends { deltaMs, etag }
    const shifted = await api.put('/api/lyrics/track/trk_kugou_ready', { deltaMs: 500 });
    assert.equal(shifted.status, 200);
    assert.equal(shifted.data.lyrics.lines[0].time, 2.5);

    // 8. Rescrape sends strictly { expectedRevision, recordingVersion, etag }
    const rescraped = await api.post('/api/lyrics/track/trk_kugou_ready/rescrape', {});
    assert.equal(rescraped.status, 200);
    assert.equal(rescraped.data.lyrics.lines[0].text, 'Scraped lyric line');

    // 9. Clear/reset sends etag and results in etag: null
    const cleared = await api.put('/api/lyrics/track/trk_kugou_ready', { reset: true });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.etag, null);

    // 10. Rescrape on now-empty track sends etag: null (never "")
    const rescrapedEmpty = await api.post('/api/lyrics/track/trk_kugou_ready/rescrape', {});
    assert.equal(rescrapedEmpty.status, 200);
    const lastRescrape = mock.recorded.lyricRequests.filter((r) => r.path.endsWith('/rescrape')).at(-1);
    assert.equal(lastRescrape.body.etag, null);

    // 11. Batch scrape + autoTranslate runs against 1.1.0 contract
    const batch = await api.post('/api/lyrics/batch-scrape', {
      items: [{ id: 'trk_loc_empty', title: 'Empty Song', artist: 'Jay', language: 'en' }],
      autoTranslate: true,
    });
    assert.equal(batch.status, 202);
    let finished = null;
    for (let i = 0; i < 40; i += 1) {
      const tasks = (await api.get('/api/tasks')).data.tasks;
      const t = tasks.find((x) => x.id === batch.data.task.id);
      if (t && t.status !== 'running') { finished = t; break; }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.result?.succeeded, 1);
    assert.equal(finished?.result?.translatedCount, 1);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Manager R2 orphan audit recognizes 1.1.0 artist and artist_groups fixed photos without querying cover_ref on artist_groups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-110-ops-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const sqlCalls = [];
  const deletedKeys = [];
  const groupId = 'art_grp_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const staleGroupPhoto = 'media/artist-photos/art_grp_00000000-0000-4000-8000-000000000000';
  const activeGroupPhoto = `media/artist-photos/${groupId}`;
  const activeArtistPhoto = 'media/artist-photos/art_loc_jay';

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();
    if (url.hostname === 'api.cloudflare.com') {
      if (url.pathname.endsWith('/d1/database/d1-audit/query')) {
        const { sql } = JSON.parse(init.body || '{}');
        sqlCalls.push(sql);
        if (sql.includes('FROM artist_groups')) {
          if (sql.includes('cover_ref')) {
            return Response.json({ success: false, errors: [{ message: 'no such column: cover_ref' }] }, { status: 400 });
          }
          return Response.json({
            success: true,
            result: [{
              results: [{
                id: groupId,
                name: '周杰伦',
                metadata_json: JSON.stringify({ artistPhotos: { revision: 2, photo: { ref: 'current' } } }),
              }],
            }],
          });
        }
        if (sql.includes('FROM artists')) {
          return Response.json({
            success: true,
            result: [{
              results: [{
                id: 'art_loc_jay',
                source: 'local',
                source_id: 'jay',
                name: 'Jay Chou',
                cover_ref: null,
                metadata_json: JSON.stringify({ artistPhotos: { revision: 1, photo: { ref: 'current' } } }),
              }],
            }],
          });
        }
        return Response.json({ success: true, result: [{ results: [] }] });
      }
      if (url.pathname.endsWith('/r2/buckets/tune-media/objects') && method === 'GET') {
        return Response.json({
          success: true,
          result: [
            { key: activeArtistPhoto, size: 1024 },
            { key: activeGroupPhoto, size: 2048 },
            { key: staleGroupPhoto, size: 512 },
          ],
          result_info: { is_truncated: false },
        });
      }
      if (url.pathname.includes('/r2/buckets/tune-media/objects/') && method === 'DELETE') {
        deletedKeys.push(decodeURIComponent(url.pathname.split('/objects/')[1]));
        return Response.json({ success: true, result: {} });
      }
    }
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: { authenticated: true, user: { accountId: 'acc_admin', username: 'admin', role: 'admin' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok; Path=/' } });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') return Response.json({ ok: true, data: {} });
    return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  };

  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mockFetch, backupsRoot: join(dir, 'backups') });
  try {
    const api = await createAuthedClient(url);
    const cf = await api.post('/api/cf-profiles', {
      name: 'CF', accountId: '0123456789abcdef0123456789abcdef', apiToken: 'tok',
    });
    await api.post('/api/connect', {
      name: 'V11', baseUrl: 'https://v11.example.com', username: 'admin', password: 'secret',
      cfProfileId: cf.data.profile.id,
    });
    const instId = (await api.get('/api/state')).data.activeInstance.id;
    await api.post('/api/instances', {
      id: instId, name: 'V11', baseUrl: 'https://v11.example.com', username: 'admin',
      cfProfileId: cf.data.profile.id, d1DatabaseId: 'd1-audit', r2Bucket: 'tune-media', r2Prefix: 'media',
    });

    const audit = await api.post('/api/ops/audit/storage', {});
    assert.equal(audit.status, 200);
    const groupSql = sqlCalls.find((s) => s.includes('FROM artist_groups'));
    assert.ok(groupSql);
    assert.doesNotMatch(groupSql, /cover_ref/);
    assert.match(groupSql, /artistPhotos/);
    const artistSql = sqlCalls.find((s) => s.includes('FROM artists'));
    assert.match(artistSql, /artistPhotos/);
    assert.deepEqual(audit.data.orphans.map((o) => o.key), [staleGroupPhoto]);

    const cleaned = await api.post('/api/ops/audit/delete-orphans', {
      keys: [activeArtistPhoto, activeGroupPhoto, staleGroupPhoto],
    });
    assert.equal(cleaned.data.deleted, 1);
    assert.equal(cleaned.data.failed, 2);
    assert.deepEqual(deletedKeys, [staleGroupPhoto]);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('normalizeCoverUrl converts singular cover paths to /media/covers/', () => {
  assert.equal(normalizeCoverUrl('cover/abc123.jpg'), '/media/covers/abc123.jpg');
  assert.equal(normalizeCoverUrl('/media/cover/abc123.jpg'), '/media/covers/abc123.jpg');
  assert.equal(normalizeCoverUrl('/media/covers/abc123.jpg'), '/media/covers/abc123.jpg');
  assert.equal(normalizeCoverUrl('https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg');
  assert.equal(normalizeCoverUrl(''), '');
});

test('RemoteInstance translates raw fetch failures into friendly Chinese messages', async () => {
  const cases = [
    { cause: { code: 'ENOTFOUND' }, expected: /找不到该站点地址/ },
    { cause: { code: 'ECONNREFUSED' }, expected: /无法连接到该服务器/ },
    { cause: { code: 'ETIMEDOUT' }, expected: /连接站点超时/ },
    { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, expected: /证书校验失败/ },
    { cause: null, expected: /无法连接到该站点/ },
  ];
  for (const c of cases) {
    const mockFetch = async () => {
      const err = new TypeError('fetch failed');
      if (c.cause) err.cause = c.cause;
      throw err;
    };
    const remote = new RemoteInstance('https://invalid.example', mockFetch);
    await assert.rejects(() => remote.login('admin', 'wrong'), (err) => {
      assert.equal(err.code, 'NETWORK_ERROR');
      assert.doesNotMatch(err.message, /fetch failed/i);
      assert.match(err.message, c.expected);
      return true;
    });
  }
});

test('GET /api/ops/worker/versions marks active deployed version and /api/catalog/sources preserves 本地源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-110-ux-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    if (url.hostname === 'api.cloudflare.com') {
      if (url.pathname.endsWith('/workers/scripts/tune-dev/versions')) {
        return Response.json({
          success: true,
          result: {
            items: [
              { id: 'ver-active-1111', number: 12, metadata: { created_on: '2026-12-25T07:00:00Z' }, annotations: { 'workers/message': 'latest' } },
              { id: 'ver-old-2222', number: 11, metadata: { created_on: '2026-12-24T07:00:00Z' }, annotations: { 'workers/message': 'prev' } },
            ],
          },
        });
      }
      if (url.pathname.endsWith('/workers/scripts/tune-dev/deployments')) {
        return Response.json({
          success: true,
          result: {
            deployments: [
              { versions: [{ version_id: 'ver-active-1111', percentage: 100 }] },
            ],
          },
        });
      }
    }
    if (url.pathname === '/api/auth/login') {
      return new Response(JSON.stringify({
        ok: true,
        data: { authenticated: true, user: { accountId: 'acc_admin', username: 'admin', role: 'admin' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok; Path=/' } });
    }
    if (url.pathname === '/api/auth/logout') return Response.json({ ok: true, data: {} });
    if (url.pathname === '/api/sources') {
      return Response.json({
        ok: true,
        data: { sources: [{ id: 'local', displayName: 'local', isExternal: false, status: 'ready', connected: true }] },
      });
    }
    if (url.pathname === '/api/admin/extensions') return Response.json({ ok: true, data: { extensions: [] } });
    return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  };

  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mockFetch, backupsRoot: join(dir, 'backups') });
  try {
    const api = await createAuthedClient(url);
    const cf = await api.post('/api/cf-profiles', {
      name: 'CF', accountId: '0123456789abcdef0123456789abcdef', apiToken: 'tok',
    });
    await api.post('/api/connect', {
      name: 'Dev', baseUrl: 'https://v11.example.com', username: 'admin', password: 'secret',
      cfProfileId: cf.data.profile.id,
    });
    const instId = (await api.get('/api/state')).data.activeInstance.id;
    await api.post('/api/instances', {
      id: instId, name: 'Dev', baseUrl: 'https://v11.example.com', username: 'admin',
      cfProfileId: cf.data.profile.id, workerName: 'tune-dev',
    });

    const versionsRes = await api.get('/api/ops/worker/versions');
    assert.equal(versionsRes.status, 200);
    assert.equal(versionsRes.data.activeVersionId, 'ver-active-1111');
    assert.equal(versionsRes.data.versions[0].active, true);
    assert.equal(versionsRes.data.versions[1].active, false);

    const sourcesRes = await api.get('/api/catalog/sources');
    assert.equal(sourcesRes.status, 200);
    assert.equal(sourcesRes.data.sources.find((s) => s.id === 'local').label, '本地源');
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
