import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AUDIO_TYPES, COVER_TYPES, WORKER_MAX_BYTES, findDuplicateTracks, mediaType, randomMediaId, tracksToCsv } from './core.mjs';
import { createR2DirectClient, uploadDirectToR2 } from './cloudflare.mjs';
import { checkFfmpeg, measureAudioFile, measureRemoteTrack } from './loudness.mjs';

function normalizeTrackUpdatePayload(id, input) {
  const isLocal = String(id).startsWith('trk_loc_');
  const allowed = isLocal
    ? ['title', 'artist', 'album', 'language', 'year', 'duration', 'trackNumber', 'discNumber', 'coverRef', 'artistIds', 'albumId', 'mediaRef']
    : ['title', 'language', 'coverRef'];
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

export async function handleCatalogRoutes({ request, response, url, session, store, tasks, json, readJson }) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/catalog/tracks' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const cursor = url.searchParams.get('cursor') || '';
    const limit = Number(url.searchParams.get('limit') || 50);
    const missingLoudness = url.searchParams.get('missingLoudness') === '1';
    const data = await session.remote.listTracks({ source, q, cursor, limit, includeTotal: true, missingLoudness });
    return json(response, 200, data);
  }

  if (path === '/api/catalog/export' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const format = url.searchParams.get('format') || 'csv';
    const { tracks } = await session.remote.listAllTracks({ source, q });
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

  // Artists CRUD (with resolved merge names + merge status filter)
  if (path === '/api/catalog/artists' && method === 'GET') {
    const source = url.searchParams.get('source') || 'all';
    const q = url.searchParams.get('q') || '';
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || 50);
    const mergeFilter = url.searchParams.get('merge') || 'all';

    const [linkState, page] = await Promise.all([
      session.remote.listArtistLinks().catch(() => ({ revision: 0, links: {} })),
      mergeFilter === 'merged'
        ? Promise.resolve({ artists: [], nextOffset: null })
        : session.remote.listArtists({ source, q, offset, limit }),
    ]);

    const links = linkState.links || {};
    const childrenByPrimary = new Map();
    for (const [childId, primaryId] of Object.entries(links)) {
      if (!childrenByPrimary.has(primaryId)) childrenByPrimary.set(primaryId, []);
      childrenByPrimary.get(primaryId).push(childId);
    }

    const byId = new Map((page.artists || []).map((a) => [a.id, a]));
    const idsToResolve = new Set();
    if (mergeFilter === 'merged') {
      for (const [childId, primaryId] of Object.entries(links)) {
        idsToResolve.add(childId);
        idsToResolve.add(primaryId);
      }
    } else {
      for (const a of page.artists || []) {
        if (links[a.id] && !byId.has(links[a.id])) idsToResolve.add(links[a.id]);
        for (const cid of childrenByPrimary.get(a.id) || []) {
          if (!byId.has(cid)) idsToResolve.add(cid);
        }
      }
    }

    const missingIds = [...idsToResolve].filter((id) => !byId.has(id));
    for (let i = 0; i < missingIds.length; i += 20) {
      const batch = missingIds.slice(i, i + 20);
      const fetched = await Promise.all(batch.map((id) => session.remote.getArtist(id).catch(() => null)));
      for (const item of fetched) {
        if (item?.id) byId.set(item.id, item);
      }
    }

    const labelOf = (id) => {
      const a = byId.get(id);
      return a ? (a.displayName || a.name || a.originalName || id) : id;
    };

    const enrich = (a) => {
      const primaryId = links[a.id] || null;
      const childIds = childrenByPrimary.get(a.id) || [];
      return {
        ...a,
        canonicalArtistId: primaryId || a.id,
        canonicalArtistName: primaryId ? labelOf(primaryId) : null,
        mergedChildren: childIds.map((cid) => ({
          id: cid,
          name: labelOf(cid),
          source: byId.get(cid)?.source || (cid.startsWith('art_youtube_') ? 'youtube' : 'local'),
        })),
        mergeRole: primaryId ? 'child' : (childIds.length ? 'primary' : 'none'),
      };
    };

    let list;
    let mergedGroups = [];
    let nextOffset = page.nextOffset ?? null;
    if (mergeFilter === 'merged') {
      const needle = q.trim().toLowerCase();
      mergedGroups = [...childrenByPrimary.entries()]
        .map(([primaryId, childIds]) => {
          const rawPrimary = byId.get(primaryId) || { id: primaryId, name: primaryId, source: primaryId.startsWith('art_youtube_') ? 'youtube' : 'local' };
          const primary = enrich(rawPrimary);
          const children = childIds
            .map((cid) => byId.get(cid) || { id: cid, name: cid, source: cid.startsWith('art_youtube_') ? 'youtube' : 'local' })
            .map(enrich);
          return { primary, children };
        })
        .filter(({ primary, children }) => {
          const allInGroup = [primary, ...children];
          if (source !== 'all' && !allInGroup.some((a) => a.source === source)) return false;
          if (!needle) return true;
          const hay = allInGroup
            .flatMap((a) => [a.name, a.displayName, a.originalName, a.id, ...(a.aliases || [])])
            .filter(Boolean).join(' ').toLowerCase();
          return hay.includes(needle);
        })
        .sort((a, b) => (a.primary.displayName || a.primary.name).localeCompare(b.primary.displayName || b.primary.name));
      list = mergedGroups.flatMap((g) => [g.primary, ...g.children]);
      nextOffset = null;
    } else {
      list = (page.artists || []).map(enrich);
      if (mergeFilter === 'unmerged') list = list.filter((a) => a.mergeRole === 'none');
    }

    return json(response, 200, {
      artists: list,
      mergedGroups,
      nextOffset,
      mergeRevision: linkState.revision ?? 0,
      mergedGroupCount: childrenByPrimary.size,
    });
  }
  if (path === '/api/catalog/artists' && method === 'POST') {
    return json(response, 201, { artist: await session.remote.createArtist(await readJson(request)) });
  }
  const artistDetailRoute = /^\/api\/catalog\/artists\/([\w-]+)\/detail$/u.exec(path);
  if (artistDetailRoute && method === 'GET') {
    const id = artistDetailRoute[1];
    const [adminArtist, publicArtist] = await Promise.all([
      session.remote.getArtist(id).catch(() => null),
      session.remote.getArtistPublic(id).catch(() => null),
    ]);
    return json(response, 200, { artist: adminArtist, detail: publicArtist });
  }
  const artistPhotoAutoRoute = /^\/api\/catalog\/artists\/([\w-]+)\/photo\/auto$/u.exec(path);
  if (artistPhotoAutoRoute && method === 'POST') {
    return json(response, 200, await session.remote.autoArtistPhoto(artistPhotoAutoRoute[1]));
  }
  const artistPhotoUploadRoute = /^\/api\/catalog\/artists\/([\w-]+)\/photo\/upload$/u.exec(path);
  if (artistPhotoUploadRoute && method === 'POST') {
    const contentType = String(request.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
    if (!extFromCoverMime(contentType)) throw new Error('仅支持 JPG / PNG / WebP 格式图片。');
    const expectedRevision = Number(url.searchParams.get('expectedRevision') || 0);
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

  // Artist Links / Merging
  if (path === '/api/catalog/artist-links' && method === 'GET') {
    return json(response, 200, await session.remote.listArtistLinks({ q: url.searchParams.get('q') || '' }));
  }
  if (path === '/api/catalog/artist-links' && method === 'PUT') {
    return json(response, 200, await session.remote.updateArtistLink(await readJson(request)));
  }
  if (path === '/api/catalog/artist-links/batch-merge' && method === 'POST') {
    const { canonicalArtistId, artistIds = [] } = await readJson(request);
    if (!canonicalArtistId || !Array.isArray(artistIds) || !artistIds.length) {
      throw new Error('请选择主歌手和至少一个待合并歌手。');
    }
    let state = await session.remote.listArtistLinks();
    let revision = state.revision;
    const results = [];
    for (const artistId of artistIds) {
      if (artistId === canonicalArtistId) continue;
      try {
        const next = await session.remote.updateArtistLink({
          artistId,
          canonicalArtistId,
          expectedRevision: revision,
        });
        revision = next.revision;
        results.push({ artistId, ok: true });
      } catch (error) {
        results.push({ artistId, ok: false, error: error.message });
        state = await session.remote.listArtistLinks().catch(() => state);
        revision = state.revision;
      }
    }
    return json(response, 200, {
      revision,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  }

  if (path === '/api/catalog/reconcile' && method === 'POST') {
    const body = await readJson(request);
    if (body.full !== false) {
      const task = tasks.start({
        instanceId: session.instanceId,
        kind: 'reconcile',
        title: '全量曲库元数据核验与补全',
        total: 0,
      }, async (ctx) => {
        let after = '';
        let checked = 0;
        let updated = 0;
        let batch = 0;
        while (batch < 2000) {
          ctx.signal.throwIfAborted();
          const res = await session.remote.reconcileCatalog({
            after,
            limit: 6,
            recoverSource: Boolean(body.recoverSource),
          });
          checked += Number(res.checked || 0);
          updated += Number(res.updated || 0);
          batch += 1;
          ctx.progress({ done: checked, succeeded: updated, total: checked });
          if (res.updated) ctx.log(`第 ${batch} 批：已核验 ${checked} 首，更新 ${updated} 首`);
          if (!res.hasMore || !res.nextAfter || res.nextAfter === after) break;
          after = res.nextAfter;
        }
        ctx.log(`核验完成：共检查 ${checked} 首，更新 ${updated} 首`);
        return { checked, updated };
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
    const { items = [], patch = {} } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请至少选择一首曲目。');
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

  if (path === '/api/catalog/tracks/batch-delete' && method === 'POST') {
    const { items = [] } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请至少选择一首曲目。');
    const results = [];
    for (const item of items) {
      try {
        const current = item.updatedAt ? item : await session.remote.getTrack(item.id);
        await session.remote.deleteTrack(item.id, { expectedUpdatedAt: current.updatedAt || item.updatedAt });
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
      return json(response, 200, await session.remote.deleteTrack(trackId, body));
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

  if (path === '/api/local/scan' && method === 'POST') {
    const { path: folderPath, checkDuplicates = true } = await readJson(request);
    const scanned = await session.localFolder.scan(folderPath);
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
    return json(response, 200, { path: scanned.path, files, ffmpeg: await checkFfmpeg() });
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
            if (measureLoudness) {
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
