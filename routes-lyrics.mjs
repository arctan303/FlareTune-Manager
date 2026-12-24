import { translateLyricLinesLocal } from './ai.mjs';
import { CloudflareClient } from './cloudflare.mjs';

async function tryGetD1Client(session, store, fetchImpl) {
  const inst = await store.findInstance(session.instanceId);
  if (!inst?.cfProfileId || !inst.d1DatabaseId) return null;
  const cf = await store.findCfProfile(inst.cfProfileId);
  if (!cf?.savedApiToken) return null;
  const apiToken = await store.getCfSecret(cf.id, 'apiToken');
  if (!apiToken) return null;
  return {
    databaseId: inst.d1DatabaseId,
    client: new CloudflareClient({ accountId: cf.accountId, apiToken, fetchImpl }),
  };
}

function normalizeCoverUrl(coverRef) {
  const raw = String(coverRef || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//iu.test(raw) || raw.startsWith('/media/')) return raw;
  if (raw.startsWith('cover/')) return `/media/${raw}`;
  return raw;
}

export async function handleLyricsRoutes({ request, response, url, session, store, tasks, fetchImpl, json, readJson }) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/lyrics/tracks' && method === 'GET') {
    const status = url.searchParams.get('status') || 'missing'; // missing | ready | all
    const source = url.searchParams.get('source') || 'all';
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));

    const d1 = await tryGetD1Client(session, store, fetchImpl).catch(() => null);
    if (d1) {
      try {
        const res = await d1.client.queryD1(
          d1.databaseId,
          `SELECT t.id, t.source, t.title, t.artist_display, t.album_display, t.language,
                  t.duration_sec, t.cover_ref, l.status AS lyric_status, l.updated_at AS lyric_updated_at
           FROM tracks t
           LEFT JOIN lyric_records l ON l.track_id = t.id AND l.recording_version = t.recording_version
           WHERE t.availability <> 'deleted'
             AND (t.source = 'local' OR (t.cataloged_at IS NOT NULL AND t.source_verified_at IS NOT NULL))
             AND COALESCE(t.language, '') <> 'instrumental'
           ORDER BY COALESCE(t.cataloged_at, t.created_at) DESC, t.id ASC`,
        );
        const rows = (res?.[0]?.results || []).map((r) => ({
          id: r.id,
          source: r.source || 'local',
          title: r.title || r.id,
          artist: r.artist_display || '',
          album: r.album_display || '',
          language: r.language || '',
          duration: Number(r.duration_sec || 0),
          coverUrl: normalizeCoverUrl(r.cover_ref),
          lyricStatus: r.lyric_status === 'ready' ? 'ready' : 'missing',
          lyricUpdatedAt: r.lyric_updated_at || '',
        }));
        const missingCount = rows.filter((r) => r.lyricStatus !== 'ready').length;
        const readyCount = rows.length - missingCount;
        const needle = q.toLowerCase();
        const filtered = rows.filter((r) => {
          if (source !== 'all' && r.source !== source) return false;
          if (status === 'missing' && r.lyricStatus === 'ready') return false;
          if (status === 'ready' && r.lyricStatus !== 'ready') return false;
          if (needle && ![r.title, r.artist, r.album].join(' ').toLowerCase().includes(needle)) return false;
          return true;
        });
        const page = filtered.slice(offset, offset + limit);
        return json(response, 200, {
          d1Direct: true,
          tracks: page,
          total: filtered.length,
          hasNext: offset + limit < filtered.length,
          stats: { totalEligible: rows.length, missingCount, readyCount },
        });
      } catch { /* fall through to remote API */ }
    }

    // Fallback when CF D1 direct is not configured
    const { tracks: all } = await session.remote.listAllTracks({ source, q, maxPages: 20 });
    const eligible = all.filter((t) => t.language !== 'instrumental').map((t) => ({
      ...t,
      lyricStatus: 'unknown',
    }));
    const page = eligible.slice(offset, offset + limit);
    return json(response, 200, {
      d1Direct: false,
      tracks: page,
      total: eligible.length,
      hasNext: offset + limit < eligible.length,
      stats: { totalEligible: eligible.length, missingCount: null, readyCount: null },
    });
  }

  const wsRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)$/u.exec(path);
  if (wsRoute && method === 'GET') {
    const data = await session.remote.getLyricWorkspace(wsRoute[1]);
    return json(response, 200, data);
  }
  if (wsRoute && method === 'PUT') {
    const body = await readJson(request);
    const trackId = wsRoute[1];
    if (typeof body.lrc === 'string') {
      const preview = await session.remote.previewTrackLyrics(trackId, { lrc: body.lrc });
      const lines = preview?.lines || preview?.document?.lines || preview?.original?.lines;
      if (!Array.isArray(lines) || !lines.length) throw new Error('解析 LRC 歌词失败，请检查文本格式。');
      const saved = await session.remote.saveTrackLyrics(trackId, {
        etag: body.etag ?? preview.etag ?? '',
        lines,
      });
      return json(response, 200, saved);
    }
    const saved = await session.remote.saveTrackLyrics(trackId, body);
    return json(response, 200, saved);
  }

  const rescrapeRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/rescrape$/u.exec(path);
  if (rescrapeRoute && method === 'POST') {
    const body = await readJson(request);
    const data = await session.remote.rescrapeTrackLyrics(rescrapeRoute[1], body);
    return json(response, 200, data);
  }

  const candRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/candidates$/u.exec(path);
  if (candRoute && method === 'POST') {
    const body = await readJson(request);
    const data = await session.remote.listLyricCandidates(candRoute[1], body);
    return json(response, 200, data);
  }

  const applyRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/apply$/u.exec(path);
  if (applyRoute && method === 'POST') {
    const body = await readJson(request);
    const data = await session.remote.applyLyricCandidate(applyRoute[1], body);
    return json(response, 200, data);
  }

  const transRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/translate$/u.exec(path);
  if (transRoute && method === 'POST') {
    const body = await readJson(request);
    const trackId = transRoute[1];
    const aiConfig = await store.getAiConfig();
    const apiKey = aiConfig.savedApiKey ? await store.getAiApiKey() : '';
    const hasLocalAi = Boolean(aiConfig.model && (aiConfig.provider === 'ollama' || apiKey));

    if (body.mode !== 'instance' && hasLocalAi) {
      const ws = await session.remote.getLyricWorkspace(trackId);
      const lines = Array.isArray(body.lines) ? body.lines : (ws?.lines || []);
      if (!lines.length) throw new Error('该曲目当前没有可翻译的歌词。');
      const translatedLines = await translateLyricLinesLocal({
        config: aiConfig,
        apiKey,
        lines,
        targetLanguage: body.targetLanguage || 'zh-CN',
        fetchImpl,
      });
      const saved = await session.remote.saveTrackLyrics(trackId, {
        etag: body.etag ?? ws?.etag ?? '',
        lines: translatedLines,
        translationLanguage: body.targetLanguage || 'zh-CN',
      });
      return json(response, 200, { mode: 'local-ai', result: saved });
    }
    const remoteRes = await session.remote.translateTrackLyricsRemote(trackId, body);
    return json(response, 200, { mode: 'instance', result: remoteRes });
  }

  if (path === '/api/lyrics/batch-scrape' && method === 'POST') {
    const { items = [], autoTranslate = false } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请先选择需要批量刮削歌词的曲目。');
    const aiConfig = await store.getAiConfig();
    const apiKey = aiConfig.savedApiKey ? await store.getAiApiKey() : '';
    const hasLocalAi = Boolean(aiConfig.model && (aiConfig.provider === 'ollama' || apiKey));

    const task = tasks.start({
      instanceId: session.instanceId,
      kind: 'lyrics-scrape',
      title: `批量刮削歌词（${items.length} 首${autoTranslate ? ' + AI 翻译' : ''}）`,
      total: items.length,
    }, async (ctx) => {
      let done = 0;
      let succeeded = 0;
      let failed = 0;
      let translatedCount = 0;
      for (const item of items) {
        ctx.signal.throwIfAborted();
        const label = `${item.title || item.id}${item.artist ? ` - ${item.artist}` : ''}`;
        try {
          const wsBefore = await session.remote.getLyricWorkspace(item.id).catch(() => ({}));
          await session.remote.rescrapeTrackLyrics(item.id, { etag: wsBefore?.etag || '' });
          succeeded += 1;
          let extra = '';
          if (autoTranslate && hasLocalAi && item.language && item.language !== 'zh' && item.language !== 'instrumental') {
            try {
              const wsAfter = await session.remote.getLyricWorkspace(item.id);
              const lines = wsAfter?.lines || [];
              if (lines.length && !lines.some((l) => l.tlyric)) {
                const translated = await translateLyricLinesLocal({
                  config: aiConfig,
                  apiKey,
                  lines,
                  targetLanguage: 'zh-CN',
                  fetchImpl,
                  signal: ctx.signal,
                });
                await session.remote.saveTrackLyrics(item.id, {
                  etag: wsAfter.etag || '',
                  lines: translated,
                  translationLanguage: 'zh-CN',
                });
                translatedCount += 1;
                extra = ' + 已翻译';
              }
            } catch (tErr) {
              extra = `（翻译跳过：${tErr.message}）`;
            }
          }
          ctx.log(`✓ ${label}${extra}`);
        } catch (err) {
          failed += 1;
          ctx.log(`✕ ${label}：${err.message}`);
        }
        done += 1;
        ctx.progress({ done, succeeded, failed });
      }
      ctx.log(`批量歌词处理完成：刮削成功 ${succeeded}，翻译 ${translatedCount}，未找到/失败 ${failed}`);
      return { succeeded, translatedCount, failed };
    });
    return json(response, 202, { task });
  }

  return false;
}
