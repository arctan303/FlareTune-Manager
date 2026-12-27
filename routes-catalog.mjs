import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import {
  AUDIO_TYPES, COVER_TYPES, WORKER_MAX_BYTES, findDuplicateTracks,
  folderLanguage, mediaType, randomMediaId, tracksToCsv,
} from './core.mjs';
import { classifyTrackLanguages } from './ai.mjs';
import { CloudflareClient, createR2DirectClient, uploadDirectToR2 } from './cloudflare.mjs';
import { checkFfmpeg, measureAudioFile, measureRemoteTrack } from './loudness.mjs';

const execFileAsync = promisify(execFile);

const SOURCE_FALLBACK_LABELS = Object.freeze({
  local: '本地源',
  youtube: 'YouTube Music',
  kugou: '酷狗音乐',
});

const GROUP_ID_PATTERN = /^art_grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isGroupArtistId(id) {
  return GROUP_ID_PATTERN.test(String(id || ''));
}

function inferArtistSource(id, explicitSource, knownSourceIds = new Set()) {
  if (explicitSource) return explicitSource;
  const raw = String(id || '');
  if (isGroupArtistId(raw)) return null;
  if (raw.startsWith('art_loc_')) return 'local';
  for (const sid of knownSourceIds) {
    if (sid && sid !== 'local' && raw.startsWith(`art_${sid}_`)) return sid;
  }
  const match = /^art_([a-z0-9]+)_/iu.exec(raw);
  if (match) return match[1].toLowerCase() === 'loc' ? 'local' : match[1].toLowerCase();
  return 'local';
}

function normalizeGroupRecord(group, knownSourceIds) {
  const members = (group.members || []).map((m) => ({
    ...m,
    source: inferArtistSource(m.id, m.source, knownSourceIds),
  }));
  const sources = [...new Set([
    ...(Array.isArray(group.sources) ? group.sources : []),
    ...members.map((m) => m.source),
  ].filter(Boolean))];
  return {
    ...group,
    sources,
    members,
  };
}

function buildSourceList(sourcesRes, extRes) {
  const map = new Map();
  map.set('local', {
    id: 'local', label: SOURCE_FALLBACK_LABELS.local, isExternal: false,
    enabled: true, status: 'ready', connected: true,
  });
  for (const ext of extRes?.extensions || []) {
    if (!ext?.id) continue;
    if (ext.kind && ext.kind !== 'source') continue;
    map.set(ext.id, {
      id: ext.id,
      label: SOURCE_FALLBACK_LABELS[ext.id] || ext.id,
      isExternal: ext.id !== 'local',
      enabled: ext.enabled !== false && ext.status !== 'disabled',
      status: ext.status || (ext.enabled === false ? 'disabled' : 'ready'),
      connected: false,
    });
  }
  for (const source of sourcesRes?.sources || []) {
    if (!source?.id) continue;
    const prev = map.get(source.id) || { id: source.id, isExternal: source.id !== 'local' };
    const rawDisplay = String(source.displayName || '').trim();
    const preferredLabel = (source.id === 'local' && (!rawDisplay || rawDisplay.toLowerCase() === 'local'))
      ? SOURCE_FALLBACK_LABELS.local
      : (rawDisplay || prev.label || SOURCE_FALLBACK_LABELS[source.id] || source.id);
    map.set(source.id, {
      ...prev,
      id: source.id,
      label: preferredLabel,
      isExternal: source.isExternal !== undefined ? Boolean(source.isExternal) : Boolean(prev.isExternal),
      enabled: true,
      status: source.status || prev.status || 'ready',
      connected: source.connected !== false,
    });
  }
  const rank = (s) => (s.id === 'local' ? 0 : (s.enabled ? 1 : 2));
  return [...map.values()].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

function filterTracksByLanguage(tracks, language) {
  const target = String(language || '').trim().toLowerCase();
  if (!target) return tracks;
  return tracks.filter((t) => {
    const lang = String(t.language || '').trim().toLowerCase();
    if (target === '__unset__') return !lang;
    return lang === target;
  });
}

async function pickNativeFolder() {
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = "选择要扫描入库的本地音乐目录"',
      '$d.UseDescriptionForTitle = $true',
      '$d.ShowNewFolderButton = $false',
      '$r = $d.ShowDialog()',
      'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }',
    ].join('; ');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      windowsHide: false,
      timeout: 120000,
    });
    return String(stdout || '').trim();
  }
  if (process.platform === 'darwin') {
    const { stdout } = await execFileAsync('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择本地音乐目录")'], { timeout: 120000 });
    return String(stdout || '').trim();
  }
  try {
    const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', '--title=选择本地音乐目录'], { timeout: 120000 });
    return String(stdout || '').trim();
  } catch {
    const { stdout } = await execFileAsync('kdialog', ['--getexistingdirectory', process.env.HOME || '/'], { timeout: 120000 });
    return String(stdout || '').trim();
  }
}

function normalizeTrackUpdatePayload(id, input) {
  const isLocal = String(id).startsWith('trk_loc_');
  const allowed = isLocal
    ? ['title', 'artist', 'album', 'language', 'year', 'duration', 'trackNumber', 'discNumber', 'coverRef', 'artistIds', 'albumId', 'mediaRef']
    : ['title', 'artistIds', 'artistCredits', 'artist', 'albumId', 'album', 'language', 'coverRef'];
  const payload = {};
  for (const key of allowed) {
    if (input[key] !== undefined) payload[key] = input[key];
  }
  if (input.expectedUpdatedAt !== undefined) {
    payload.expectedUpdatedAt = input.expectedUpdatedAt;
  }
  return payload;
}

async function readRawBuffer(request, maxBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`上传文件超过上限（最大 ${Math.round(maxBytes / 1024 / 1024)} MB）。`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function extFromCoverMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  if (clean === 'image/png') return 'png';
  if (clean === 'image/webp') return 'webp';
  if (clean === 'image/jpeg' || clean === 'image/jpg') return 'jpg';
  return '';
}

function extFromAudioNameOrMime(filename, mime) {
  const ext = String(filename || '').split('.').pop()?.toLowerCase() || '';
  if (AUDIO_TYPES[ext]) return ext;
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  const entry = Object.entries(AUDIO_TYPES).find(([, type]) => type === clean);
  return entry ? entry[0] : '';
}

async function resolveR2Direct(session, store) {
  const inst = await store.findInstance(session.instanceId);
  if (!inst?.cfProfileId || !inst.r2Bucket) return null;
  const cf = await store.findCfProfile(inst.cfProfileId);
  if (!cf?.savedR2AccessKey || !cf?.savedR2SecretKey) return null;
  const [accessKeyId, secretAccessKey] = await Promise.all([
    store.getCfSecret(cf.id, 'r2AccessKeyId'),
    store.getCfSecret(cf.id, 'r2SecretAccessKey'),
  ]);
  if (!accessKeyId || !secretAccessKey) return null;
  return createR2DirectClient({
    accountId: cf.accountId,
    bucket: inst.r2Bucket,
    prefix: inst.r2Prefix || 'media',
    accessKeyId,
    secretAccessKey,
    jurisdiction: cf.r2Jurisdiction || 'default',
  });
}

const SOURCES_CACHE_TTL_MS = 60_000;

async function getCachedSources(session, { force = false } = {}) {
  const cached = !force ? session._sourcesCache : null;
  if (cached && cached.expiresAt > Date.now()) return cached.sources;
  const [sourcesRes, extRes] = await Promise.all([
    session.remote.listSources().catch(() => ({ sources: [] })),
    session.remote.listExtensions().catch(() => ({ extensions: [] })),
  ]);
  const sources = buildSourceList(sourcesRes, extRes);
  session._sourcesCache = { sources, expiresAt: Date.now() + SOURCES_CACHE_TTL_MS };
  return sources;
}

const TRACK_ID_SAFE = /^[A-Za-z0-9_-]{1,120}$/u;

async function resolveCfD1R2(session, store, fetchImpl = fetch) {
  const inst = await store.findInstance(session.instanceId);
  if (!inst?.cfProfileId) return { instance: inst, client: null, hasD1: false, hasR2: false };
  const cf = await store.findCfProfile(inst.cfProfileId);
  if (!cf?.savedApiToken) return { instance: inst, client: null, hasD1: false, hasR2: false };
  const apiToken = await store.getCfSecret(cf.id, 'apiToken');
  if (!apiToken) return { instance: inst, client: null, hasD1: false, hasR2: false };
  const client = new CloudflareClient({ accountId: cf.accountId, apiToken, fetchImpl });
  return {
    instance: inst,
    client,
    hasD1: Boolean(inst.d1DatabaseId),
    hasR2: Boolean(inst.r2Bucket),
  };
}

function sqlInPlaceholders(ids) {
  return ids.map(() => '?').join(', ');
}

async function inspectTrackDeleteImpact(cf, rawIds = []) {
  const allIds = [...new Set(rawIds.map((x) => String(x || '').trim()).filter((id) => TRACK_ID_SAFE.test(id)))];
  const counts = { playlistItems: 0, playRecords: 0, checkpoints: 0, lyrics: 0, audioFiles: 0, lyricFiles: 0 };
  if (!allIds.length || !cf.hasD1 || !cf.client) {
    return { d1Available: cf.hasD1, r2Available: cf.hasR2, counts };
  }
  const dbId = cf.instance.d1DatabaseId;
  const num = (r, key = 'c') => Number(r?.[0]?.results?.[0]?.[key] || 0);
  // Cloudflare D1 caps bound variables at 100 per query; checkpoint binds ids twice -> max 45 per chunk.
  for (let i = 0; i < allIds.length; i += 45) {
    const ids = allIds.slice(i, i + 45);
    const ph = sqlInPlaceholders(ids);
    const [plRes, evRes, tpRes, histRes, cpRes, lyrRes, trkRes] = await Promise.all([
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c FROM member_playlist_items WHERE track_id IN (${ph})`, ids),
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c FROM member_play_events WHERE track_id IN (${ph})`, ids),
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c FROM member_track_plays WHERE track_id IN (${ph})`, ids),
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c FROM member_history WHERE kind = 'track' AND item_id IN (${ph})`, ids),
      cf.client.queryD1(
        dbId,
        `SELECT COUNT(*) AS c FROM member_playback_checkpoint WHERE track_id IN (${ph}) OR EXISTS (SELECT 1 FROM json_each(queue_track_ids_json) WHERE value IN (${ph}))`,
        [...ids, ...ids],
      ),
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c, SUM(CASE WHEN r2_key IS NOT NULL AND r2_key <> '' THEN 1 ELSE 0 END) AS r2c FROM lyric_records WHERE track_id IN (${ph})`, ids),
      cf.client.queryD1(dbId, `SELECT COUNT(*) AS c FROM tracks WHERE source = 'local' AND id IN (${ph}) AND media_ref IS NOT NULL AND media_ref <> ''`, ids),
    ]);
    counts.playlistItems += num(plRes);
    counts.playRecords += num(evRes) + num(tpRes) + num(histRes);
    counts.checkpoints += num(cpRes);
    counts.lyrics += num(lyrRes, 'c');
    counts.lyricFiles += num(lyrRes, 'r2c');
    counts.audioFiles += num(trkRes);
  }
  return { d1Available: true, r2Available: cf.hasR2, counts };
}

function normalizeR2KeyFromRef(ref, prefix) {
  const raw = String(ref || '').trim();
  if (!raw || /^https?:\/\//iu.test(raw)) return '';
  if (raw.startsWith('/media/')) return `${prefix}/${raw.slice('/media/'.length)}`.replace(/\/+/gu, '/');
  if (raw.startsWith(`${prefix}/`)) return raw;
  return `${prefix}/${raw.replace(/^\/+/u, '')}`.replace(/\/+/gu, '/');
}

async function forceClearLocalTrackReferences(cf, trackId) {
  if (!TRACK_ID_SAFE.test(trackId)) throw new Error('无效的曲目 ID。');
  if (!cf.hasD1 || !cf.client) throw new Error('强制清理引用需要先在设置中关联 Cloudflare D1。');
  const dbId = cf.instance.d1DatabaseId;
  const prefix = String(cf.instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');

  // Collect R2 keys before deleting D1 rows
  const [trkRes, lyrRes, cpRes] = await Promise.all([
    cf.client.queryD1(dbId, "SELECT media_ref FROM tracks WHERE id = ? AND source = 'local' LIMIT 1", [trackId]),
    cf.client.queryD1(dbId, 'SELECT r2_key FROM lyric_records WHERE track_id = ?', [trackId]),
    cf.client.queryD1(
      dbId,
      'SELECT account_id, track_id, queue_track_ids_json, queue_index FROM member_playback_checkpoint WHERE track_id = ? OR EXISTS (SELECT 1 FROM json_each(queue_track_ids_json) WHERE value = ?)',
      [trackId, trackId],
    ),
  ]);
  const mediaRef = trkRes?.[0]?.results?.[0]?.media_ref || '';
  const lyricKeys = (lyrRes?.[0]?.results || []).map((r) => String(r.r2_key || '').trim()).filter(Boolean);

  // Clear checkpoints safely (track_id is NOT NULL in schema)
  for (const cp of (cpRes?.[0]?.results || [])) {
    if (cp.track_id === trackId) {
      await cf.client.queryD1(dbId, 'DELETE FROM member_playback_checkpoint WHERE account_id = ?', [cp.account_id]);
    } else {
      let queue = [];
      try { queue = JSON.parse(cp.queue_track_ids_json || '[]'); } catch { queue = []; }
      const filtered = Array.isArray(queue) ? queue.filter((x) => x !== trackId) : [];
      const nextIdx = Math.min(Math.max(0, Number(cp.queue_index || 0)), Math.max(0, filtered.length - 1));
      await cf.client.queryD1(
        dbId,
        'UPDATE member_playback_checkpoint SET queue_track_ids_json = ?, queue_index = ?, revision = revision + 1 WHERE account_id = ?',
        [JSON.stringify(filtered), nextIdx, cp.account_id],
      );
    }
  }

  // Clear the other 5 reference tables
  await Promise.all([
    cf.client.queryD1(dbId, 'DELETE FROM member_playlist_items WHERE track_id = ?', [trackId]),
    cf.client.queryD1(dbId, 'DELETE FROM member_play_events WHERE track_id = ?', [trackId]),
    cf.client.queryD1(dbId, 'DELETE FROM member_track_plays WHERE track_id = ?', [trackId]),
    cf.client.queryD1(dbId, "DELETE FROM member_history WHERE kind = 'track' AND item_id = ?", [trackId]),
    cf.client.queryD1(dbId, 'DELETE FROM lyric_records WHERE track_id = ?', [trackId]),
  ]);

  return {
    audioKey: mediaRef ? normalizeR2KeyFromRef(mediaRef, prefix) : '',
    lyricKeys,
  };
}

async function cleanupDeletedTrackR2Objects(cf, { audioKey, lyricKeys = [] }) {
  if (!cf.hasR2 || !cf.client) return { r2Deleted: 0 };
  const dbId = cf.instance.d1DatabaseId;
  const bucket = cf.instance.r2Bucket;
  const prefix = String(cf.instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
  let r2Deleted = 0;

  if (audioKey && audioKey.startsWith(`${prefix}/audio/`)) {
    // Double-check no other track shares this media_ref
    const other = cf.hasD1
      ? await cf.client.queryD1(dbId, 'SELECT COUNT(*) AS c FROM tracks WHERE media_ref = ? OR media_ref = ?', [audioKey, `/media/${audioKey.slice(prefix.length + 1)}`])
      : null;
    const stillUsed = Number(other?.[0]?.results?.[0]?.c || 0) > 0;
    if (!stillUsed) {
      try {
        await cf.client.deleteR2Object(bucket, audioKey);
        r2Deleted += 1;
      } catch { /* ignore individual R2 failure */ }
    }
  }
  for (const lk of lyricKeys) {
    if (lk && lk.startsWith(`${prefix}/`)) {
      try {
        await cf.client.deleteR2Object(bucket, lk);
        r2Deleted += 1;
      } catch { /* ignore individual R2 failure */ }
    }
  }
  return { r2Deleted };
}

export async function handleCatalogRoutes({ request, response, url, session, store, tasks, fetchImpl = fetch, json, readJson }) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/catalog/sources' && method === 'GET') {
    const force = url.searchParams.get('force') === '1';
    const sources = await getCachedSources(session, { force });
    return json(response, 200, { sources });
  }

  if (path === '/api/catalog/tracks' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const cursor = url.searchParams.get('cursor') || '';
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
    const missingLoudness = url.searchParams.get('missingLoudness') === '1';
    const language = (url.searchParams.get('language') || '').trim();
    if (language) {
      const { tracks: allTracks } = await session.remote.listAllTracks({ source, q, missingLoudness });
      const filtered = filterTracksByLanguage(allTracks, language);
      const offset = Math.max(0, Number(cursor) || 0);
      const page = filtered.slice(offset, offset + limit);
      const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
      return json(response, 200, { tracks: page, total: filtered.length, nextCursor });
    }
    const data = await session.remote.listTracks({ source, q, cursor, limit, includeTotal: true, missingLoudness });
    return json(response, 200, data);
  }

  if (path === '/api/catalog/export' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const format = url.searchParams.get('format') || 'csv';
    const language = (url.searchParams.get('language') || '').trim();
    const missingLoudness = url.searchParams.get('missingLoudness') === '1';
    const { tracks: allTracks } = await session.remote.listAllTracks({ source, q, missingLoudness });
    const tracks = filterTracksByLanguage(allTracks, language);
    if (format === 'json') {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="flaretune-catalog.json"',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({ exportedAt: new Date().toISOString(), count: tracks.length, tracks }, null, 2));
      return true;
    }
    response.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="flaretune-catalog.csv"',
      'Cache-Control': 'no-store',
    });
    response.end(`\uFEFF${tracksToCsv(tracks)}`);
    return true;
  }

  if (path === '/api/catalog/extensions' && method === 'GET') {
    return json(response, 200, await session.remote.listExtensions());
  }

  // Artists CRUD (aligned with 1.1.0 /api/artist-groups + dynamic sources)
  if (path === '/api/catalog/artists' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || 50);
    const mergeFilter = url.searchParams.get('merge') || 'all';
    const compact = url.searchParams.get('compact') === '1';

    const [groupState, cachedSources, page] = await Promise.all([
      compact ? Promise.resolve({ groups: [], revision: 0 }) : session.remote.listArtistGroups(),
      getCachedSources(session),
      mergeFilter === 'merged'
        ? Promise.resolve({ artists: [], nextOffset: null })
        : session.remote.listArtists({ source, q, offset, limit }),
    ]);

    const knownSourceIds = new Set(cachedSources.map((s) => s.id));
    const allGroups = (groupState.groups || []).map((g) => normalizeGroupRecord(g, knownSourceIds));
    const groupById = new Map(allGroups.map((g) => [g.id, g]));
    const groupByMemberId = new Map();
    for (const g of allGroups) {
      for (const m of g.members || []) {
        groupByMemberId.set(m.id, g);
      }
    }

    const enrich = (a) => {
      const isGroup = isGroupArtistId(a.id);
      const group = isGroup ? (groupById.get(a.id) || null) : (groupByMemberId.get(a.id) || null);
      const resolvedSource = isGroup ? null : inferArtistSource(a.id, a.source, knownSourceIds);
      return {
        ...a,
        source: resolvedSource,
        canonicalArtistId: group ? group.id : a.id,
        groupId: group ? group.id : null,
        groupName: group ? group.name : null,
        groupAliases: group ? (group.aliases || []) : [],
        groupCoverUrl: group ? (group.coverUrl || null) : null,
        groupSources: group ? group.sources : [],
        groupMembers: group ? group.members : [],
        merged: Boolean(group),
        mergeRole: isGroup ? 'group' : (group ? 'member' : 'none'),
      };
    };

    let list;
    let mergedGroups = [];
    let nextOffset = page.nextOffset ?? null;
    if (mergeFilter === 'merged') {
      const needle = q.trim().toLowerCase();
      mergedGroups = allGroups
        .filter((g) => {
          if (source !== 'all' && !g.sources.includes(source) && !g.members.some((m) => m.source === source)) {
            return false;
          }
          if (!needle) return true;
          const hay = [
            g.id, g.name, ...(g.aliases || []),
            ...g.members.flatMap((m) => [m.id, m.name, m.source]),
          ].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(needle);
        })
        .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
      list = mergedGroups.map((g) => ({
        id: g.id,
        name: g.name,
        displayName: g.name,
        aliases: g.aliases || [],
        coverUrl: g.coverUrl || null,
        photo: g.photo || null,
        source: null,
        sources: g.sources,
        members: g.members,
        groupId: g.id,
        groupName: g.name,
        groupSources: g.sources,
        groupMembers: g.members,
        canonicalArtistId: g.id,
        merged: true,
        mergeRole: 'group',
        createdAt: g.createdAt,
        updatedAt: g.updatedAt,
      }));
      nextOffset = null;
    } else {
      list = (page.artists || []).map(enrich);
      if (mergeFilter === 'unmerged') list = list.filter((a) => !a.merged);
    }

    return json(response, 200, {
      artists: list,
      mergedGroups,
      groups: allGroups,
      nextOffset,
      mergeRevision: groupState.revision ?? 0,
      mergedGroupCount: allGroups.length,
    });
  }
  if (path === '/api/catalog/artists' && method === 'POST') {
    return json(response, 201, { artist: await session.remote.createArtist(await readJson(request)) });
  }
  const artistDetailRoute = /^\/api\/catalog\/artists\/([\w-]+)\/detail$/u.exec(path);
  if (artistDetailRoute && method === 'GET') {
    const id = artistDetailRoute[1];
    const [adminArtist, publicArtist, photoWorkspace] = await Promise.all([
      isGroupArtistId(id) ? Promise.resolve(null) : session.remote.getArtist(id).catch(() => null),
      session.remote.getArtistPublic(id).catch(() => null),
      session.remote.getArtistPhotoWorkspace(id).catch(() => null),
    ]);
    return json(response, 200, { artist: adminArtist, detail: publicArtist, photoWorkspace });
  }
  const artistPhotosRoute = /^\/api\/catalog\/artists\/([\w-]+)\/photos$/u.exec(path);
  if (artistPhotosRoute && method === 'GET') {
    return json(response, 200, await session.remote.getArtistPhotoWorkspace(artistPhotosRoute[1]));
  }
  const artistPhotoAutoRoute = /^\/api\/catalog\/artists\/([\w-]+)\/photo\/auto$/u.exec(path);
  if (artistPhotoAutoRoute && method === 'POST') {
    const body = await readJson(request).catch(() => ({}));
    const expectedRevision = Number.isSafeInteger(body?.expectedRevision) && body.expectedRevision >= 0
      ? body.expectedRevision
      : undefined;
    return json(response, 200, await session.remote.autoArtistPhoto(artistPhotoAutoRoute[1], { expectedRevision }));
  }
  const artistPhotoUploadRoute = /^\/api\/catalog\/artists\/([\w-]+)\/photo\/upload$/u.exec(path);
  if (artistPhotoUploadRoute && method === 'POST') {
    const contentType = String(request.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
    if (!extFromCoverMime(contentType)) throw new Error('仅支持 JPG / PNG / WebP 格式图片。');
    const rawRev = url.searchParams.get('expectedRevision');
    const expectedRevision = rawRev !== null && /^\d+$/u.test(rawRev) ? Number(rawRev) : undefined;
    const bytes = await readRawBuffer(request, 8 * 1024 * 1024);
    if (!bytes.length) throw new Error('图片内容为空。');
    const result = await session.remote.uploadArtistPhoto(artistPhotoUploadRoute[1], {
      contentType, length: bytes.length, body: bytes, expectedRevision,
    });
    return json(response, 200, result);
  }
  const artistRoute = /^\/api\/catalog\/artists\/([\w-]+)$/u.exec(path);
  if (artistRoute && method === 'PATCH') {
    return json(response, 200, { artist: await session.remote.updateArtist(artistRoute[1], await readJson(request)) });
  }

  // Albums CRUD
  if (path === '/api/catalog/albums' && method === 'GET') {
    return json(response, 200, await session.remote.listAlbums({
      source: url.searchParams.get('source') || 'all',
      q: url.searchParams.get('q') || '',
      artistId: url.searchParams.get('artistId') || '',
      offset: Number(url.searchParams.get('offset') || 0),
      limit: Number(url.searchParams.get('limit') || 50),
    }));
  }
  if (path === '/api/catalog/albums' && method === 'POST') {
    return json(response, 201, { album: await session.remote.createAlbum(await readJson(request)) });
  }
  const albumDetailRoute = /^\/api\/catalog\/albums\/([\w-]+)\/detail$/u.exec(path);
  if (albumDetailRoute && method === 'GET') {
    return json(response, 200, { detail: await session.remote.getAlbumPublic(albumDetailRoute[1]) });
  }
  const albumRoute = /^\/api\/catalog\/albums\/([\w-]+)$/u.exec(path);
  if (albumRoute && method === 'PATCH') {
    return json(response, 200, { album: await session.remote.updateAlbum(albumRoute[1], await readJson(request)) });
  }

  // Artist Groups (1.1.0 /api/artist-groups*)
  if (path === '/api/catalog/artist-groups' && method === 'GET') {
    return json(response, 200, await session.remote.listArtistGroups());
  }
  if (path === '/api/catalog/artist-groups/candidates' && method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const online = url.searchParams.get('online') === '1';
    return json(response, 200, await session.remote.findArtistGroupCandidates({ q, online }));
  }
  if (path === '/api/catalog/artist-groups' && method === 'POST') {
    const body = await readJson(request);
    const memberIds = Array.isArray(body.memberIds) ? [...new Set(body.memberIds.filter(Boolean))] : [];
    if (memberIds.length < 2) {
      return json(response, 400, { error: '新建总歌手至少需要选择 2 位成员。', code: 'INVALID_REQUEST' });
    }
    const expectedRevision = Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
      ? body.expectedRevision
      : (await session.remote.listArtistGroups()).revision;
    const payload = {
      memberIds,
      expectedRevision,
      ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
      ...(body.aliases !== undefined ? { aliases: body.aliases } : {}),
    };
    return json(response, 201, await session.remote.createArtistGroup(payload));
  }
  const artistGroupMemberRoute = /^\/api\/catalog\/artist-groups\/(art_grp_[0-9a-f-]{36})\/members\/([A-Za-z0-9_-]+)$/u.exec(path);
  if (artistGroupMemberRoute && method === 'DELETE') {
    const [, groupId, memberId] = artistGroupMemberRoute;
    const body = await readJson(request).catch(() => ({}));
    const expectedRevision = Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
      ? body.expectedRevision
      : (await session.remote.listArtistGroups()).revision;
    return json(response, 200, await session.remote.removeArtistGroupMember(groupId, memberId, { expectedRevision }));
  }
  const artistGroupMembersRoute = /^\/api\/catalog\/artist-groups\/(art_grp_[0-9a-f-]{36})\/members$/u.exec(path);
  if (artistGroupMembersRoute && method === 'POST') {
    const [, groupId] = artistGroupMembersRoute;
    const body = await readJson(request);
    if (!body.artistId) {
      return json(response, 400, { error: '请选择要加入的歌手。', code: 'INVALID_REQUEST' });
    }
    const expectedRevision = Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
      ? body.expectedRevision
      : (await session.remote.listArtistGroups()).revision;
    return json(response, 201, await session.remote.addArtistGroupMember(groupId, {
      artistId: body.artistId,
      expectedRevision,
    }));
  }
  const artistGroupRoute = /^\/api\/catalog\/artist-groups\/(art_grp_[0-9a-f-]{36})$/u.exec(path);
  if (artistGroupRoute) {
    const [, groupId] = artistGroupRoute;
    if (method === 'PATCH') {
      const body = await readJson(request);
      const expectedRevision = Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
        ? body.expectedRevision
        : (await session.remote.listArtistGroups()).revision;
      const payload = {
        expectedRevision,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.aliases !== undefined ? { aliases: body.aliases } : {}),
      };
      return json(response, 200, await session.remote.updateArtistGroup(groupId, payload));
    }
    if (method === 'DELETE') {
      const body = await readJson(request).catch(() => ({}));
      const expectedRevision = Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0
        ? body.expectedRevision
        : (await session.remote.listArtistGroups()).revision;
      return json(response, 200, await session.remote.dissolveArtistGroup(groupId, { expectedRevision }));
    }
  }

  if (path === '/api/catalog/reconcile' && method === 'POST') {
    const body = await readJson(request);
    if (body.full !== false) {
      const task = tasks.start({
        instanceId: session.instanceId,
        kind: 'reconcile',
        lockKey: 'reconcile',
        title: '全量曲库元数据核验与补全',
        total: 0,
      }, async (ctx) => {
        let after = '';
        let inspected = 0;
        let changed = 0;
        let unresolved = 0;
        let deferred = 0;
        let batch = 0;
        while (batch < 2000) {
          ctx.signal.throwIfAborted();
          const res = await session.remote.reconcileCatalog({
            after,
            limit: 6,
            recoverSource: Boolean(body.recoverSource),
          });
          const batchInspected = Number(res.inspected ?? res.checked ?? 0);
          const batchChanged = Number(res.changed ?? res.updated ?? 0);
          const batchUnresolved = Number(res.unresolved ?? 0);
          const batchDeferred = Number(res.deferred ?? 0);
          inspected += batchInspected;
          changed += batchChanged;
          unresolved += batchUnresolved;
          deferred += batchDeferred;
          batch += 1;
          ctx.progress({ done: inspected, succeeded: changed, skipped: unresolved, failed: deferred, total: inspected });
          if (batchInspected > 0) {
            ctx.log(`第 ${batch} 批：检查 ${batchInspected} 首，补全 ${batchChanged} 首${batchUnresolved ? `，未匹配 ${batchUnresolved}` : ''}${batchDeferred ? `，延后 ${batchDeferred}` : ''}`);
          }
          const nextCursor = res.next ?? res.nextAfter ?? null;
          if (!nextCursor || nextCursor === after) break;
          after = nextCursor;
        }
        if (inspected === 0) {
          ctx.log('核验完成：当前曲库没有缺失语种或缺失来源关联的待补全曲目。');
        } else {
          ctx.log(`核验完成：共检查 ${inspected} 首待补全曲目，成功更新 ${changed} 首，无法自动补全 ${unresolved} 首，延后 ${deferred} 首。`);
        }
        return { inspected, changed, unresolved, deferred };
      });
      return json(response, 202, { task });
    }
    return json(response, 200, await session.remote.reconcileCatalog({
      after: body.after || '',
      limit: Math.min(6, Math.max(1, Number(body.limit || 6))),
      recoverSource: Boolean(body.recoverSource),
    }));
  }

  if (path === '/api/catalog/media/cover' && method === 'POST') {
    const contentType = String(request.headers['content-type'] || '').split(';')[0].trim();
    const ext = extFromCoverMime(contentType);
    if (!ext) throw new Error('仅支持 JPG / PNG / WebP 格式封面。');
    const bytes = await readRawBuffer(request, 8 * 1024 * 1024);
    if (!bytes.length) throw new Error('封面图片为空。');
    const uploaded = await session.remote.uploadMediaWorker('cover', randomMediaId(), ext, contentType, bytes.length, bytes);
    return json(response, 200, { coverRef: uploaded.path });
  }

  const replaceAudioRoute = /^\/api\/catalog\/tracks\/(trk_loc_[A-Za-z0-9_-]+)\/replace-audio$/u.exec(path);
  if (replaceAudioRoute && method === 'POST') {
    const trackId = replaceAudioRoute[1];
    const filename = decodeURIComponent(String(request.headers['x-file-name'] || ''));
    const contentType = String(request.headers['content-type'] || '').split(';')[0].trim();
    const ext = extFromAudioNameOrMime(filename, contentType);
    if (!ext) throw new Error('不支持的音频格式（支持 mp3/flac/wav/ogg/m4a/aac/wma）。');
    const expectedUpdatedAt = String(request.headers['x-expected-updated-at'] || '');
    const bytes = await readRawBuffer(request, WORKER_MAX_BYTES);
    if (!bytes.length) throw new Error('音频文件为空。');
    const uploaded = await session.remote.uploadMediaWorker(
      'audio', randomMediaId(), ext, mediaType('audio', ext), bytes.length, bytes,
    );
    const current = expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : await session.remote.getTrack(trackId);
    const updated = await session.remote.updateTrack(trackId, {
      mediaRef: uploaded.path,
      expectedUpdatedAt: current.updatedAt,
    });
    return json(response, 200, { track: updated });
  }

  if (path === '/api/catalog/tracks/batch-update' && method === 'POST') {
    const { items = [], patch = {}, async: asTask = false } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请至少选择一首曲目。');
    if (asTask) {
      const task = tasks.start({
        instanceId: session.instanceId,
        kind: 'batch-update',
        lockKey: 'catalog-write',
        title: `批量更新曲目（${items.length} 首）`,
        total: items.length,
      }, async (ctx) => {
        let done = 0;
        let succeeded = 0;
        let skipped = 0;
        let failed = 0;
        for (const item of items) {
          ctx.signal.throwIfAborted();
          const label = `${item.title || item.id}${item.artist ? ` - ${item.artist}` : ''}`;
          ctx.current(label);
          try {
            const current = item.updatedAt ? item : await session.remote.getTrack(item.id);
            const payload = normalizeTrackUpdatePayload(item.id, {
              ...patch,
              expectedUpdatedAt: current.updatedAt || item.updatedAt,
            });
            const meaningfulKeys = Object.keys(payload).filter((k) => k !== 'expectedUpdatedAt');
            if (!meaningfulKeys.length) {
              skipped += 1;
              ctx.log(`- 跳过 ${label}（无有效变更）`);
            } else {
              await session.remote.updateTrack(item.id, payload);
              succeeded += 1;
              ctx.log(`✓ 已更新 ${label}`);
            }
          } catch (error) {
            failed += 1;
            ctx.log(`✕ 失败 ${label}：${error.message}`);
          }
          done += 1;
          ctx.progress({ done, succeeded, skipped, failed });
        }
        ctx.log(`批量更新完成：成功 ${succeeded} · 跳过 ${skipped} · 失败 ${failed}`);
        return { total: items.length, succeeded, skipped, failed };
      });
      return json(response, 202, { task });
    }
    const results = [];
    let skipped = 0;
    for (const item of items) {
      try {
        const current = item.updatedAt ? item : await session.remote.getTrack(item.id);
        const payload = normalizeTrackUpdatePayload(item.id, {
          ...patch,
          expectedUpdatedAt: current.updatedAt || item.updatedAt,
        });
        const meaningfulKeys = Object.keys(payload).filter((k) => k !== 'expectedUpdatedAt');
        if (!meaningfulKeys.length) {
          skipped += 1;
          results.push({ id: item.id, ok: true, skipped: true });
          continue;
        }
        const updated = await session.remote.updateTrack(item.id, payload);
        results.push({ id: item.id, ok: true, track: updated });
      } catch (error) {
        results.push({ id: item.id, ok: false, error: error.message });
      }
    }
    return json(response, 200, {
      total: items.length,
      succeeded: results.filter((r) => r.ok && !r.skipped).length,
      skipped,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  }

  if (path === '/api/catalog/tracks/delete-preview' && method === 'POST') {
    const { ids = [] } = await readJson(request);
    const cf = await resolveCfD1R2(session, store, fetchImpl).catch(() => ({ hasD1: false, hasR2: false, client: null }));
    const impact = await inspectTrackDeleteImpact(cf, ids);
    return json(response, 200, impact);
  }

  if (path === '/api/catalog/tracks/batch-delete' && method === 'POST') {
    const { items = [], async: asTask = false, force = false, deleteR2 = false } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请至少选择一首曲目。');
    const cf = (force || deleteR2) ? await resolveCfD1R2(session, store, fetchImpl) : { hasD1: false, hasR2: false, client: null };
    if (force && !cf.hasD1) throw new Error('强制清理关联引用需要先在设置中关联 Cloudflare D1。');
    if (deleteR2 && !cf.hasR2) throw new Error('同步删除 R2 文件需要先在设置中关联 Cloudflare R2。');

    const runDeleteOne = async (item) => {
      const isLocal = !item.source || item.source === 'local';
      let r2Refs = { audioKey: '', lyricKeys: [] };
      if (force && isLocal) {
        r2Refs = await forceClearLocalTrackReferences(cf, item.id);
      } else if (deleteR2 && isLocal && cf.hasD1 && cf.client) {
        const prefix = String(cf.instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
        const trkRes = await cf.client.queryD1(cf.instance.d1DatabaseId, "SELECT media_ref FROM tracks WHERE id = ? AND source = 'local' LIMIT 1", [item.id]);
        const mediaRef = trkRes?.[0]?.results?.[0]?.media_ref || '';
        if (mediaRef) r2Refs.audioKey = normalizeR2KeyFromRef(mediaRef, prefix);
      }
      const current = item.updatedAt ? item : await session.remote.getTrack(item.id);
      await session.remote.deleteTrack(item.id, { expectedUpdatedAt: current.updatedAt || item.updatedAt });
      let r2Deleted = 0;
      if (deleteR2 && isLocal) {
        const cleaned = await cleanupDeletedTrackR2Objects(cf, r2Refs);
        r2Deleted = cleaned.r2Deleted;
      }
      return { r2Deleted };
    };

    if (asTask) {
      const task = tasks.start({
        instanceId: session.instanceId,
        kind: 'batch-delete',
        lockKey: 'catalog-write',
        title: `${force ? '强制' : ''}批量删除 / 移出曲目（${items.length} 首）`,
        total: items.length,
      }, async (ctx) => {
        let done = 0;
        let succeeded = 0;
        let failed = 0;
        let r2Total = 0;
        for (const item of items) {
          ctx.signal.throwIfAborted();
          const label = `${item.title || item.id}${item.artist ? ` - ${item.artist}` : ''}`;
          ctx.current(label);
          try {
            const { r2Deleted } = await runDeleteOne(item);
            succeeded += 1;
            r2Total += r2Deleted;
            ctx.log(`✓ 已删除/移出 ${label}${r2Deleted ? `（已删 R2 文件 ${r2Deleted} 个）` : ''}`);
          } catch (error) {
            failed += 1;
            ctx.log(`✕ 失败 ${label}：${error.message}`);
          }
          done += 1;
          ctx.progress({ done, succeeded, failed });
        }
        ctx.log(`批量删除完成：成功 ${succeeded} · 失败 ${failed}${r2Total ? ` · 已清理 R2 文件 ${r2Total} 个` : ''}`);
        return { total: items.length, succeeded, failed, r2Deleted: r2Total };
      });
      return json(response, 202, { task });
    }
    const results = [];
    for (const item of items) {
      try {
        await runDeleteOne(item);
        results.push({ id: item.id, ok: true });
      } catch (error) {
        results.push({ id: item.id, ok: false, error: error.message });
      }
    }
    return json(response, 200, {
      total: items.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  }

  const singleTrack = /^\/api\/catalog\/tracks\/([A-Za-z0-9_-]+)$/u.exec(path);
  if (singleTrack) {
    const trackId = singleTrack[1];
    if (method === 'GET') return json(response, 200, { track: await session.remote.getTrack(trackId) });
    if (method === 'PUT') {
      const body = await readJson(request);
      const updated = await session.remote.updateTrack(trackId, normalizeTrackUpdatePayload(trackId, body));
      return json(response, 200, { track: updated });
    }
    if (method === 'DELETE') {
      const body = await readJson(request);
      const force = Boolean(body.force);
      const deleteR2 = Boolean(body.deleteR2);
      const cf = (force || deleteR2) ? await resolveCfD1R2(session, store, fetchImpl) : { hasD1: false, hasR2: false, client: null };
      let r2Refs = { audioKey: '', lyricKeys: [] };
      if (force) {
        r2Refs = await forceClearLocalTrackReferences(cf, trackId);
      } else if (deleteR2 && cf.hasD1 && cf.client) {
        const prefix = String(cf.instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
        const trkRes = await cf.client.queryD1(cf.instance.d1DatabaseId, "SELECT media_ref FROM tracks WHERE id = ? AND source = 'local' LIMIT 1", [trackId]);
        const mediaRef = trkRes?.[0]?.results?.[0]?.media_ref || '';
        if (mediaRef) r2Refs.audioKey = normalizeR2KeyFromRef(mediaRef, prefix);
      }
      const res = await session.remote.deleteTrack(trackId, { expectedUpdatedAt: body.expectedUpdatedAt });
      let r2Deleted = 0;
      if (deleteR2 && cf.hasR2) {
        const cleaned = await cleanupDeletedTrackR2Objects(cf, r2Refs);
        r2Deleted = cleaned.r2Deleted;
      }
      return json(response, 200, { ...res, r2Deleted });
    }
  }

  const remoteAudio = /^\/api\/media\/track\/([A-Za-z0-9_-]+)$/u.exec(path);
  if (remoteAudio && method === 'GET') {
    const range = request.headers.range || '';
    const upstream = await session.remote.streamTrackMedia(remoteAudio[1], range);
    if (![200, 206].includes(upstream.status) || !upstream.body) {
      return json(response, upstream.status === 404 ? 404 : 502, { error: '无法试听该曲目。' });
    }
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    for (const key of ['content-length', 'content-range']) {
      const val = upstream.headers.get(key);
      if (val) headers[key] = val;
    }
    response.writeHead(upstream.status, headers);
    await pipeline(Readable.fromWeb(upstream.body), response);
    return true;
  }

  if (path === '/api/media/cover' && method === 'GET') {
    const coverPath = url.searchParams.get('path') || '';
    const upstream = await session.remote.fetchCover(coverPath);
    if (!upstream.ok || !upstream.body) {
      return json(response, upstream.status === 404 ? 404 : 502, { error: '无法读取封面。' });
    }
    response.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(Readable.fromWeb(upstream.body), response);
    return true;
  }

  if (path === '/api/local/pick-folder' && method === 'POST') {
    try {
      const selected = await pickNativeFolder();
      return json(response, 200, { path: selected || '', cancelled: !selected });
    } catch (error) {
      if (error?.code === 1 || /cancelled|canceled/iu.test(String(error?.message || ''))) {
        return json(response, 200, { path: '', cancelled: true });
      }
      throw new Error(`无法打开系统目录选择器：${error.message}`);
    }
  }

  if (path === '/api/local/scan' && method === 'POST') {
    const { path: folderPath, checkDuplicates = true } = await readJson(request);
    const prefs = await store.getIngestPrefs();
    const scanned = await session.localFolder.scan(folderPath, prefs);
    let catalogTracks = [];
    if (checkDuplicates) {
      try {
        catalogTracks = (await session.remote.listAllTracks({ source: 'local', maxPages: 30 })).tracks;
      } catch { /* non-fatal */ }
    }
    const files = scanned.files.map((file) => ({
      ...file,
      duplicates: checkDuplicates ? findDuplicateTracks(file, catalogTracks) : [],
    }));
    return json(response, 200, { path: scanned.path, files, ffmpeg: await checkFfmpeg(), ingestPrefs: prefs });
  }

  if (path === '/api/local/remap-languages' && method === 'POST') {
    const { paths = [], folderLangEnabled, folderLangMap } = await readJson(request);
    const saved = await store.saveIngestPrefs({ folderLangEnabled, folderLangMap });
    const mapped = {};
    for (const item of paths) {
      if (item?.id) {
        mapped[item.id] = saved.folderLangEnabled ? (folderLanguage(item.path, saved.folderLangMap) || '') : '';
      }
    }
    return json(response, 200, { ingestPrefs: saved, languages: mapped });
  }

  if (path === '/api/local/measure-loudness' && method === 'POST') {
    const { ids = [] } = await readJson(request);
    if (!Array.isArray(ids) || !ids.length) throw new Error('请先选择需要预测响度的文件。');
    const ffmpeg = await checkFfmpeg();
    if (!ffmpeg.available) throw new Error('本机未检测到 FFmpeg，无法测算响度。');
    const results = {};
    const errors = [];
    for (const id of ids) {
      try {
        const file = await session.localFolder.get(id);
        const measured = await measureAudioFile(file.path);
        results[id] = {
          trackGainDb: measured.trackGainDb,
          trackPeak: measured.trackPeak,
          integratedLufs: measured.integratedLufs,
        };
      } catch (err) {
        errors.push({ id, error: err.message });
      }
    }
    return json(response, 200, { results, errors });
  }

  if (path === '/api/ai/classify-languages' && method === 'POST') {
    const { items = [] } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请先选择需要 AI 判断语种的曲目。');
    const config = await store.getAiConfig();
    const apiKey = config.savedApiKey ? await store.getAiApiKey() : '';
    const results = await classifyTrackLanguages({ config, apiKey, items });
    return json(response, 200, { results });
  }

  const localAudio = /^\/api\/local\/file\/([0-9a-f]{32})\/audio$/u.exec(path);
  if (localAudio && method === 'GET') {
    const file = await session.localFolder.get(localAudio[1]);
    const range = request.headers.range;
    const parsed = range && /^bytes=(\d{0,20})-(\d{0,20})$/u.exec(range);
    if (range && !parsed) return json(response, 416, { error: '音频范围无效。' });
    const suffix = parsed && !parsed[1] ? Number(parsed[2]) : null;
    const start = suffix === null ? (parsed ? Number(parsed[1]) : 0) : Math.max(0, file.size - suffix);
    const end = suffix === null && parsed?.[2] ? Number(parsed[2]) : file.size - 1;
    if (start > end || end >= file.size) return json(response, 416, { error: '音频范围无效。' });
    const opened = await session.localFolder.openAudio(localAudio[1], { start, end });
    response.writeHead(range ? 206 : 200, {
      'Content-Type': AUDIO_TYPES[file.extension],
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${file.size}` } : {}),
      'Cache-Control': 'private, no-store',
    });
    await pipeline(opened.body, response);
    return true;
  }

  const localCover = /^\/api\/local\/file\/([0-9a-f]{32})\/cover$/u.exec(path);
  if (localCover && method === 'GET') {
    const media = await session.localFolder.media(localCover[1], 'cover');
    response.writeHead(200, {
      'Content-Type': COVER_TYPES[media.extension],
      'Content-Length': media.size,
      'Cache-Control': 'private, no-store',
    });
    response.end(media.body);
    return true;
  }

  if (path === '/api/local/ingest' && method === 'POST') {
    const { items = [], measureLoudness = false, uploadMode = 'auto' } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请选择要入库的本地音频。');
    const r2 = uploadMode === 'worker' ? null : await resolveR2Direct(session, store).catch(() => null);
    if (uploadMode === 'direct' && !r2) throw new Error('请先在关联的 Cloudflare 档案中配置 R2 S3 密钥与桶名。');
    const task = tasks.start({
      instanceId: session.instanceId,
      kind: 'ingest',
      lockKey: 'local-ingest',
      title: `批量入库（${items.length} 首）`,
      total: items.length,
    }, async (ctx) => {
      let done = 0;
      let succeeded = 0;
      let failed = 0;
      try {
        for (const item of items) {
          ctx.signal.throwIfAborted();
          try {
            const file = await session.localFolder.get(item.id);
            const useDirect = uploadMode === 'direct' || (uploadMode === 'auto' && r2 && file.size > WORKER_MAX_BYTES);
            if (!useDirect && file.size > WORKER_MAX_BYTES) {
              throw new Error('超过 Worker 100 MB 上限，请配置 R2 S3 直传。');
            }
            let loudness = {};
            if (Number.isFinite(Number(item.trackGainDb))) {
              loudness = {
                trackGainDb: Number(item.trackGainDb),
                ...(Number.isFinite(Number(item.trackPeak)) ? { trackPeak: Number(item.trackPeak) } : {}),
              };
            } else if (measureLoudness) {
              ctx.log(`计算响度：${item.title || file.path}`);
              const measured = await measureAudioFile(file.path, { signal: ctx.signal });
              if (Number.isFinite(measured.trackGainDb)) {
                loudness = { trackGainDb: measured.trackGainDb, trackPeak: measured.trackPeak };
              }
            }
            const audioId = randomMediaId();
            const audioMedia = await session.localFolder.media(item.id, 'audio');
            const audioContentType = mediaType('audio', audioMedia.extension);
            const audioUploaded = useDirect
              ? await uploadDirectToR2(r2, {
                kind: 'audio', id: audioId, extension: audioMedia.extension,
                contentType: audioContentType, length: audioMedia.size, body: audioMedia.body,
              })
              : await session.remote.uploadMediaWorker(
                'audio', audioId, audioMedia.extension, audioContentType, audioMedia.size, audioMedia.body, ctx.signal,
              );

            let coverRef = null;
            if (item.includeCover !== false) {
              try {
                const coverMedia = await session.localFolder.media(item.id, 'cover');
                const coverId = randomMediaId();
                const coverType = mediaType('cover', coverMedia.extension);
                const coverUploaded = useDirect
                  ? await uploadDirectToR2(r2, {
                    kind: 'cover', id: coverId, extension: coverMedia.extension,
                    contentType: coverType, length: coverMedia.size, body: coverMedia.body,
                  })
                  : await session.remote.uploadMediaWorker(
                    'cover', coverId, coverMedia.extension, coverType, coverMedia.size, coverMedia.body, ctx.signal,
                  );
                coverRef = coverUploaded.path;
              } catch { /* no embedded cover */ }
            }

            await session.remote.createLocalTrack({
              title: String(item.title || '').trim(),
              artist: String(item.artist || '').trim(),
              album: String(item.album || '').trim(),
              language: String(item.language || '').trim(),
              duration: Number(item.duration) || 0,
              year: item.year ? Number(item.year) : undefined,
              trackNumber: item.trackNumber ? Number(item.trackNumber) : undefined,
              discNumber: item.discNumber ? Number(item.discNumber) : undefined,
              mediaRef: audioUploaded.path,
              ...(coverRef ? { coverRef } : {}),
              clientRequestId: `mgr_${randomUUID().replaceAll('-', '')}`,
              ...loudness,
            });
            succeeded += 1;
            ctx.log(`已入库：${item.title} (${useDirect ? 'R2 直传' : 'Worker'})`);
          } catch (error) {
            failed += 1;
            ctx.log(`失败 [${item.title || item.id}]：${error.message}`);
          }
          done += 1;
          ctx.progress({ done, succeeded, failed });
        }
      } finally {
        r2?.client.destroy();
      }
      return { done, succeeded, failed };
    });
    return json(response, 202, { task });
  }

  if (path === '/api/loudness/check' && method === 'GET') {
    return json(response, 200, await checkFfmpeg());
  }

  const singleLoudness = /^\/api\/loudness\/track\/(trk_loc_[A-Za-z0-9_-]+)$/u.exec(path);
  if (singleLoudness && method === 'POST') {
    const ffmpegStatus = await checkFfmpeg();
    if (!ffmpegStatus.available) throw new Error('本机未检测到 FFmpeg，无法测算响度。');
    const track = await session.remote.getTrack(singleLoudness[1]);
    if (!track?.recordingVersion) throw new Error('该曲目缺少录音版本信息，无法写入响度。');
    const measured = await measureRemoteTrack(session.remote, track);
    if (!Number.isFinite(measured.trackGainDb)) {
      throw new Error(measured.failureReason || '未能测得有效响度。');
    }
    await session.remote.updateTrackLoudness(track.id, {
      trackGainDb: measured.trackGainDb,
      trackPeak: measured.trackPeak,
      expectedRecordingVersion: track.recordingVersion,
    });
    return json(response, 200, { trackId: track.id, trackGainDb: measured.trackGainDb, trackPeak: measured.trackPeak });
  }

  if (path === '/api/loudness/backfill' && method === 'POST') {
    const ffmpegStatus = await checkFfmpeg();
    if (!ffmpegStatus.available) throw new Error('本机未检测到 FFmpeg，无法执行响度补算。');
    const body = await readJson(request);
    const limit = Math.min(500, Math.max(1, Number(body.limit || 100)));
    const task = tasks.start({
      instanceId: session.instanceId,
      kind: 'loudness-backfill',
      lockKey: 'loudness-backfill',
      title: '存量曲目响度补算',
      total: 0,
    }, async (ctx) => {
      const pending = [];
      let cursor = '';
      while (pending.length < limit) {
        ctx.signal.throwIfAborted();
        const page = await session.remote.listTracks({ missingLoudness: true, cursor, limit: 50, includeTotal: false });
        pending.push(...(page.tracks || []));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const target = pending.slice(0, limit);
      ctx.progress({ total: target.length, done: 0, succeeded: 0, failed: 0, skipped: 0 });
      let done = 0;
      let succeeded = 0;
      let failed = 0;
      let skipped = 0;
      for (const track of target) {
        ctx.signal.throwIfAborted();
        try {
          if (!track.recordingVersion) {
            skipped += 1;
            ctx.log(`跳过（无录音版本）：${track.title}`);
          } else {
            const measured = await measureRemoteTrack(session.remote, track, { signal: ctx.signal });
            if (!Number.isFinite(measured.trackGainDb)) {
              skipped += 1;
              ctx.log(`跳过（${measured.failureReason || '无法测得响度'}）：${track.title}`);
            } else {
              await session.remote.updateTrackLoudness(track.id, {
                trackGainDb: measured.trackGainDb,
                trackPeak: measured.trackPeak,
                expectedRecordingVersion: track.recordingVersion,
              });
              succeeded += 1;
              ctx.log(`已补算：${track.title} (${measured.trackGainDb} dB)`);
            }
          }
        } catch (error) {
          failed += 1;
          ctx.log(`失败 [${track.title}]：${error.message}`);
        }
        done += 1;
        ctx.progress({ done, succeeded, failed, skipped });
      }
      return { done, succeeded, failed, skipped };
    });
    return json(response, 202, { task });
  }

  return false;
}
