import { classifyTrackLanguages, targetLanguageMatchesSource, translateLyricLinesLocal } from './ai.mjs';
import { CloudflareClient } from './cloudflare.mjs';
import { checkFfmpeg, measureRemoteTrack } from './loudness.mjs';

const TARGET_LANG_CACHE_TTL_MS = 60_000;

async function readD1TargetLanguage(d1) {
  if (!d1) return '';
  try {
    const res = await d1.client.queryD1(
      d1.databaseId,
      "SELECT value_json FROM instance_settings WHERE key = 'lyrics.ai' LIMIT 1",
    );
    const raw = res?.[0]?.results?.[0]?.value_json;
    if (!raw) return '';
    const parsed = JSON.parse(raw);
    return typeof parsed?.targetLanguage === 'string' ? parsed.targetLanguage.trim() : '';
  } catch {
    return '';
  }
}

async function resolveSiteTargetLanguage(session, { trackId = '', explicit = '', d1 = null } = {}) {
  if (explicit && typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const cached = session?._lyricTargetCache;
  if (cached && cached.expiresAt > Date.now() && cached.value) {
    return cached.value;
  }
  const cacheAndReturn = (val) => {
    if (session) session._lyricTargetCache = { value: val, expiresAt: Date.now() + TARGET_LANG_CACHE_TTL_MS };
    return val;
  };
  const fromD1 = await readD1TargetLanguage(d1);
  if (fromD1) return cacheAndReturn(fromD1);
  try {
    const settings = await session.remote.getAdminLyricsSettings();
    const lang = settings?.targetLanguage || settings?.ai?.targetLanguage || settings?.lyrics?.targetLanguage || '';
    if (typeof lang === 'string' && lang.trim()) return cacheAndReturn(lang.trim());
  } catch { /* fall back to lyrics/sources */ }
  if (trackId) {
    try {
      const info = await session.remote.getLyricSources(trackId);
      if (typeof info?.targetLanguage === 'string' && info.targetLanguage.trim()) {
        return cacheAndReturn(info.targetLanguage.trim());
      }
    } catch { /* fall back to default */ }
  }
  return 'zh';
}

function formatTranslateMetaTag(meta) {
  if (!meta) return '';
  const sec = `${(Math.max(100, Number(meta.elapsedMs || 0)) / 1000).toFixed(1)}s`;
  if (typeof meta.reasoningTokens === 'number' && meta.reasoningTokens > 0) {
    return `${sec} · 深度思考 ${meta.reasoningTokens} tokens`;
  }
  if (meta.usedReasoning) return `${sec} · 已触发深度思考`;
  if (meta.thinkingRequested) return `${sec} · 已请求思考(模型未返回思考token)`;
  return `${sec} · 常规`;
}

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

export function normalizeCoverUrl(coverRef) {
  const raw = String(coverRef || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//iu.test(raw)) return raw;
  if (raw.startsWith('/media/cover/')) return `/media/covers/${raw.slice('/media/cover/'.length)}`;
  if (raw.startsWith('/media/')) return raw;
  if (raw.startsWith('cover/')) return `/media/covers/${raw.slice('cover/'.length)}`;
  return raw;
}

function normalizeEtag(etag) {
  if (etag === undefined || etag === null || etag === '') return null;
  return String(etag);
}

function hasExplicitVersion(body) {
  return Number.isSafeInteger(body?.expectedRevision) && body.expectedRevision >= 0
    && typeof body?.recordingVersion === 'string';
}

function versionTuple(source = {}, fallback = null) {
  const revision = Number.isSafeInteger(source?.expectedRevision) && source.expectedRevision >= 0
    ? source.expectedRevision
    : (Number.isSafeInteger(fallback?.revision) && fallback.revision >= 0 ? fallback.revision : 0);
  const recordingVersion = typeof source?.recordingVersion === 'string'
    ? source.recordingVersion
    : (typeof fallback?.recordingVersion === 'string' ? fallback.recordingVersion : '');
  const etag = Object.hasOwn(source || {}, 'etag')
    ? normalizeEtag(source.etag)
    : normalizeEtag(fallback?.etag);
  return { expectedRevision: revision, recordingVersion, etag };
}

async function resolveVersionTuple(session, trackId, body) {
  if (hasExplicitVersion(body)) return versionTuple(body);
  const ws = await session.remote.getLyricWorkspace(trackId);
  return versionTuple(body, ws);
}

function sanitizeEditorLines(lines = []) {
  return lines
    .filter((line) => line && typeof line === 'object' && typeof line.text === 'string' && line.text.trim())
    .map((line) => {
      const clean = { text: line.text };
      if (typeof line.time === 'number' && Number.isFinite(line.time) && line.time >= 0) clean.time = line.time;
      if (typeof line.endTime === 'number' && Number.isFinite(line.endTime) && line.endTime >= 0) clean.endTime = line.endTime;
      if (typeof line.tlyric === 'string') {
        const tlyric = line.tlyric.replace(/[\r\n]+/gu, ' ').trim();
        if (tlyric) clean.tlyric = tlyric;
      }
      if (Array.isArray(line.words)) clean.words = line.words;
      return clean;
    });
}

function extractLyricsLines(payload) {
  const lines = payload?.lyrics?.lines;
  return Array.isArray(lines) ? lines : [];
}

export async function handleLyricsRoutes({ request, response, url, session, store, tasks, fetchImpl, json, readJson }) {
  const path = url.pathname;
  const method = request.method;

  if ((path === '/api/lyrics/tracks' || path === '/api/enrich/tracks') && method === 'GET') {
    const isEnrich = path === '/api/enrich/tracks';
    const rawStatus = url.searchParams.get('status') || (isEnrich ? 'all' : 'missing');
    const status = rawStatus === 'missing' ? 'missing_lyrics' : rawStatus;
    const source = url.searchParams.get('source') || 'all';
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));

    const d1 = await tryGetD1Client(session, store, fetchImpl).catch(() => null);
    if (d1) {
      try {
        const [res, siteTargetLanguage] = await Promise.all([
          d1.client.queryD1(
            d1.databaseId,
            `SELECT t.id, t.source, t.title, t.artist_display, t.album_display, t.language,
                    t.duration_sec, t.cover_ref, t.recording_version, t.updated_at, t.media_ref,
                    t.replaygain_track_db, t.replaygain_track_peak,
                    l.status AS lyric_status, l.source AS lyric_source, l.revision AS lyric_revision,
                    l.r2_etag AS lyric_etag, l.has_translation, l.updated_at AS lyric_updated_at
             FROM tracks t
             LEFT JOIN lyric_records l ON l.track_id = t.id AND l.recording_version = t.recording_version
             WHERE t.availability <> 'deleted'
               AND t.media_type = 'audio'
               AND (t.source = 'local' OR (t.cataloged_at IS NOT NULL AND t.source_verified_at IS NOT NULL))
               ${isEnrich ? '' : "AND COALESCE(t.language, '') <> 'instrumental' AND COALESCE(l.status, '') <> 'instrumental'"}
             ORDER BY COALESCE(t.cataloged_at, t.created_at) DESC, t.id ASC`,
          ),
          resolveSiteTargetLanguage(session, { d1 }),
        ]);
        const rows = (res?.[0]?.results || []).map((r) => {
          const isInst = r.language === 'instrumental' || r.lyric_status === 'instrumental';
          const lyricStatus = isInst ? 'instrumental' : (r.lyric_status === 'ready' ? 'ready' : 'missing');
          const trackGainDb = r.replaygain_track_db != null ? Number(r.replaygain_track_db) : null;
          const trackPeak = r.replaygain_track_peak != null ? Number(r.replaygain_track_peak) : null;
          return {
            id: r.id,
            source: r.source || 'local',
            title: r.title || r.id,
            artist: r.artist_display || '',
            album: r.album_display || '',
            language: r.language || '',
            duration: Number(r.duration_sec || 0),
            coverUrl: normalizeCoverUrl(r.cover_ref),
            recordingVersion: r.recording_version || '',
            updatedAt: r.updated_at || '',
            mediaRef: r.media_ref || '',
            trackGainDb,
            trackPeak,
            lyricStatus,
            lyricSource: r.lyric_source || '',
            lyricRevision: Number(r.lyric_revision || 0),
            lyricEtag: r.lyric_etag || null,
            hasTranslation: Boolean(r.has_translation),
            lyricUpdatedAt: r.lyric_updated_at || '',
          };
        });
        const isMissingLang = (r) => !r.language;
        const isMissingLoudness = (r) => r.source === 'local' && (r.trackGainDb == null || r.trackPeak == null);
        const isMissingLyrics = (r) => r.lyricStatus === 'missing';
        const isMissingTranslation = (r) => r.lyricStatus === 'ready'
          && !r.hasTranslation
          && r.language !== 'instrumental'
          && !targetLanguageMatchesSource(r.language, siteTargetLanguage);
        const stats = {
          totalEligible: rows.length,
          missingCount: rows.filter(isMissingLyrics).length,
          readyCount: rows.filter((r) => r.lyricStatus === 'ready').length,
          missingLang: rows.filter(isMissingLang).length,
          missingLoudness: rows.filter(isMissingLoudness).length,
          missingLyrics: rows.filter(isMissingLyrics).length,
          missingTranslation: rows.filter(isMissingTranslation).length,
        };
        const needle = q.toLowerCase();
        const filtered = rows.filter((r) => {
          if (source !== 'all' && r.source !== source) return false;
          if (status === 'missing_lang' && !isMissingLang(r)) return false;
          if (status === 'missing_loudness' && !isMissingLoudness(r)) return false;
          if (status === 'missing_lyrics' && !isMissingLyrics(r)) return false;
          if (status === 'missing_translation' && !isMissingTranslation(r)) return false;
          if (status === 'ready' && r.lyricStatus !== 'ready') return false;
          if (needle && ![r.title, r.artist, r.album].join(' ').toLowerCase().includes(needle)) return false;
          return true;
        });
        const page = filtered.slice(offset, offset + limit);
        return json(response, 200, {
          d1Direct: true,
          targetLanguage: siteTargetLanguage,
          tracks: page,
          total: filtered.length,
          hasNext: offset + limit < filtered.length,
          stats,
        });
      } catch { /* fall through to remote API */ }
    }

    // Fallback when CF D1 direct is not configured
    const { tracks: all } = await session.remote.listAllTracks({ source, q, maxPages: 10 });
    const rows = all
      .filter((t) => (isEnrich ? true : t.language !== 'instrumental'))
      .map((t) => {
        const gain = t.trackGainDb ?? t.loudness?.trackGainDb ?? null;
        return {
          ...t,
          trackGainDb: gain != null ? Number(gain) : null,
          lyricStatus: t.language === 'instrumental' ? 'instrumental' : 'unknown',
          hasTranslation: false,
        };
      });
    const filtered = rows.filter((r) => {
      if (status === 'missing_lang') return !r.language;
      if (status === 'missing_loudness') return (r.source || 'local') === 'local' && r.trackGainDb == null;
      return true;
    });
    const page = filtered.slice(offset, offset + limit);
    return json(response, 200, {
      d1Direct: false,
      tracks: page,
      total: filtered.length,
      hasNext: offset + limit < filtered.length,
      stats: {
        totalEligible: rows.length,
        missingCount: null,
        readyCount: null,
        missingLang: rows.filter((r) => !r.language).length,
        missingLoudness: rows.filter((r) => (r.source || 'local') === 'local' && r.trackGainDb == null).length,
        missingLyrics: null,
        missingTranslation: null,
      },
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
    if (Object.hasOwn(body, 'deltaMs')) {
      let etag = normalizeEtag(body.etag);
      if (!etag) {
        const ws = await session.remote.getLyricWorkspace(trackId);
        etag = normalizeEtag(ws?.etag);
      }
      if (!etag) throw new Error('该曲目当前没有可调整时间轴的歌词。');
      const saved = await session.remote.saveTrackLyrics(trackId, {
        deltaMs: Number(body.deltaMs),
        etag,
      });
      return json(response, 200, saved);
    }
    if (body.reset === true) {
      const version = await resolveVersionTuple(session, trackId, body);
      const saved = await session.remote.saveTrackLyrics(trackId, {
        reset: true,
        ...version,
      });
      return json(response, 200, saved);
    }
    if (typeof body.lrc === 'string') {
      const preview = await session.remote.previewTrackLyrics(trackId, { lrc: body.lrc });
      const lines = sanitizeEditorLines(extractLyricsLines(preview));
      if (!lines.length) throw new Error('解析 LRC 歌词失败，请检查文本格式。');
      const version = versionTuple(body, preview);
      const saved = await session.remote.saveTrackLyrics(trackId, {
        ...version,
        lines,
      });
      return json(response, 200, saved);
    }
    const version = await resolveVersionTuple(session, trackId, body);
    const lines = sanitizeEditorLines(Array.isArray(body.lines) ? body.lines : []);
    if (!lines.length) throw new Error('歌词内容不能为空。');
    const saved = await session.remote.saveTrackLyrics(trackId, {
      ...version,
      lines,
      ...(body.translationLanguage ? { translationLanguage: body.translationLanguage } : {}),
      ...(body.offsetMs !== undefined ? { offsetMs: body.offsetMs } : {}),
    });
    return json(response, 200, saved);
  }

  const rescrapeRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/rescrape$/u.exec(path);
  if (rescrapeRoute && method === 'POST') {
    const body = await readJson(request).catch(() => ({}));
    const trackId = rescrapeRoute[1];
    const version = await resolveVersionTuple(session, trackId, body);
    const data = await session.remote.rescrapeTrackLyrics(trackId, version);
    return json(response, 200, data);
  }

  const candRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/candidates$/u.exec(path);
  if (candRoute && method === 'POST') {
    const body = await readJson(request).catch(() => ({}));
    const data = await session.remote.listLyricCandidates(candRoute[1], {
      title: body.title,
      artist: body.artist,
      source: body.source || 'all',
    });
    return json(response, 200, data);
  }

  const inspectRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/candidates\/inspect$/u.exec(path);
  if (inspectRoute && method === 'POST') {
    const body = await readJson(request);
    const candidates = Array.isArray(body.candidates) ? body.candidates.slice(0, 12) : [];
    if (!candidates.length) return json(response, 200, { results: [], truncated: false });
    const payload = {
      candidates: candidates.map((c) => ({
        source: c.source,
        providerLyricId: c.providerLyricId || c.id,
      })),
      ...(body.searchTitle !== undefined ? { searchTitle: body.searchTitle } : {}),
      ...(body.searchArtist !== undefined ? { searchArtist: body.searchArtist } : {}),
    };
    const data = await session.remote.inspectLyricCandidates(inspectRoute[1], payload);
    return json(response, 200, data);
  }

  const applyRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/apply$/u.exec(path);
  if (applyRoute && method === 'POST') {
    const body = await readJson(request);
    const trackId = applyRoute[1];
    const version = await resolveVersionTuple(session, trackId, body);
    const payload = {
      ...version,
      source: body.source,
      providerLyricId: body.providerLyricId,
      ...(body.searchTitle !== undefined ? { searchTitle: body.searchTitle } : {}),
      ...(body.searchArtist !== undefined ? { searchArtist: body.searchArtist } : {}),
    };
    const data = await session.remote.applyLyricCandidate(trackId, payload);
    return json(response, 200, data);
  }

  const transRoute = /^\/api\/lyrics\/track\/([A-Za-z0-9_-]+)\/translate$/u.exec(path);
  if (transRoute && method === 'POST') {
    const body = await readJson(request).catch(() => ({}));
    const trackId = transRoute[1];
    const aiConfig = await store.getAiConfig();
    const apiKey = aiConfig.savedApiKey ? await store.getAiApiKey() : '';
    const hasLocalAi = Boolean(aiConfig.model && (aiConfig.provider === 'ollama' || apiKey));

    if (body.mode !== 'instance' && hasLocalAi) {
      const clientSupplied = hasExplicitVersion(body) && Array.isArray(body.lines) && body.lines.length > 0;
      const ws = clientSupplied ? null : await session.remote.getLyricWorkspace(trackId);
      const lines = Array.isArray(body.lines) && body.lines.length ? body.lines : extractLyricsLines(ws);
      if (!lines.length) throw new Error('该曲目当前没有可翻译的歌词。');
      const targetLanguage = await resolveSiteTargetLanguage(session, { trackId, explicit: body.targetLanguage });
      let translateMeta = null;
      const translatedLines = await translateLyricLinesLocal({
        config: aiConfig,
        apiKey,
        lines,
        targetLanguage,
        trackTitle: body.title || ws?.song?.title || ws?.track?.title || '',
        trackArtist: body.artist || ws?.song?.artist || ws?.track?.artist || '',
        sourceLanguage: body.language || ws?.song?.language || ws?.track?.language || '',
        thinking: body.thinking !== undefined ? Boolean(body.thinking) : undefined,
        thinkingEffort: body.thinkingEffort || undefined,
        onMeta: (m) => { translateMeta = m; },
        fetchImpl,
      });
      const version = versionTuple(body, ws);
      const saved = await session.remote.saveTrackLyrics(trackId, {
        ...version,
        lines: sanitizeEditorLines(translatedLines),
        translationLanguage: targetLanguage,
      });
      return json(response, 200, { mode: 'local-ai', meta: translateMeta, result: saved });
    }
    const ws = await session.remote.getLyricWorkspace(trackId);
    const resultRef = body.resultRef
      || ws?.lyrics?.resultRef
      || (ws?.etag ? `${ws.revision}.${ws.etag}` : '');
    if (!resultRef) throw new Error('该曲目当前没有已保存的歌词，无法调用实例 AI 翻译。');
    const remoteRes = await session.remote.translateTrackLyricsRemote(trackId, { resultRef });
    return json(response, 200, { mode: 'instance', result: remoteRes });
  }

  if (path === '/api/lyrics/batch-scrape' && method === 'POST') {
    const { items = [], autoTranslate = false, targetLanguage: explicitTarget = '' } = await readJson(request);
    if (!Array.isArray(items) || !items.length) throw new Error('请先选择需要批量刮削歌词的曲目。');
    const aiConfig = await store.getAiConfig();
    const apiKey = aiConfig.savedApiKey ? await store.getAiApiKey() : '';
    const hasLocalAi = Boolean(aiConfig.model && (aiConfig.provider === 'ollama' || apiKey));
    const d1 = await tryGetD1Client(session, store, fetchImpl).catch(() => null);
    const targetLanguage = await resolveSiteTargetLanguage(session, { trackId: items[0]?.id, explicit: explicitTarget, d1 });

    const task = tasks.start({
      instanceId: session.instanceId,
      kind: 'lyrics-scrape',
      lockKey: 'catalog-enrich',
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
        ctx.current(label);
        try {
          const wsBefore = await session.remote.getLyricWorkspace(item.id);
          const scraped = await session.remote.rescrapeTrackLyrics(item.id, versionTuple(wsBefore, wsBefore));
          succeeded += 1;
          let extra = '';
          const skipTarget = targetLanguageMatchesSource(item.language, targetLanguage);
          if (autoTranslate && hasLocalAi && item.language !== 'instrumental' && !skipTarget) {
            try {
              const scrapedLines = Array.isArray(scraped?.lines) && scraped.lines.length ? scraped.lines : null;
              const wsAfter = scrapedLines ? null : await session.remote.getLyricWorkspace(item.id);
              const lines = scrapedLines || extractLyricsLines(wsAfter);
              const saveVer = scrapedLines
                ? versionTuple({ expectedRevision: scraped.revision, recordingVersion: scraped.recordingVersion ?? wsBefore?.recordingVersion ?? '', etag: scraped.etag }, wsBefore)
                : versionTuple(wsAfter, wsAfter);
              if (lines.length && !lines.some((l) => l.tlyric)) {
                const translated = await translateLyricLinesLocal({
                  config: aiConfig,
                  apiKey,
                  lines,
                  targetLanguage,
                  trackTitle: item.title || '',
                  trackArtist: item.artist || '',
                  sourceLanguage: item.language || '',
                  fetchImpl,
                  signal: ctx.signal,
                });
                await session.remote.saveTrackLyrics(item.id, {
                  ...saveVer,
                  lines: sanitizeEditorLines(translated),
                  translationLanguage: targetLanguage,
                });
                translatedCount += 1;
                extra = ` + 已翻译→${targetLanguage}`;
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

  if (path === '/api/enrich/run' && method === 'POST') {
    const body = await readJson(request);
    const items = Array.isArray(body.items) ? body.items : [];
    const steps = body.steps || {};
    const force = body.force || {};
    const d1 = await tryGetD1Client(session, store, fetchImpl).catch(() => null);
    const targetLanguage = await resolveSiteTargetLanguage(session, { trackId: items[0]?.id, explicit: body.targetLanguage, d1 });
    const wantLang = Boolean(steps.language);
    const wantLoudness = Boolean(steps.loudness);
    const wantLyrics = Boolean(steps.lyrics);
    const wantTranslate = Boolean(steps.translate);
    if (!items.length) throw new Error('请先选择需要补齐的曲目。');
    if (!wantLang && !wantLoudness && !wantLyrics && !wantTranslate) {
      throw new Error('请至少勾选一项补齐步骤。');
    }

    const aiConfig = await store.getAiConfig();
    const apiKey = aiConfig.savedApiKey ? await store.getAiApiKey() : '';
    const hasLocalAi = Boolean(aiConfig.model && (aiConfig.provider === 'ollama' || apiKey));
    if ((wantLang || wantTranslate) && !hasLocalAi) {
      throw new Error('所选步骤需要本机 AI 服务，请先在设置 → 本机 AI 服务中完成配置。');
    }
    const ffmpegStatus = wantLoudness ? await checkFfmpeg() : { available: false };
    if (wantLoudness && !ffmpegStatus.available) {
      throw new Error('响度补算需要本机 FFmpeg，请先安装 FFmpeg 或取消勾选响度步骤。');
    }

    const useThinking = body.thinking !== undefined ? Boolean(body.thinking) : Boolean(aiConfig.translationThinking);
    const thinkingEffort = body.thinkingEffort || aiConfig.translationThinkingEffort || 'medium';
    const stepLabels = [
      wantLang ? '语种' : '',
      wantLoudness ? '响度' : '',
      wantLyrics ? (force.lyrics ? '重刮歌词' : '补歌词') : '',
      wantTranslate ? (force.translate ? 'AI 重译' : 'AI 翻译') : '',
    ].filter(Boolean);

    const task = tasks.start({
      instanceId: session.instanceId,
      kind: 'catalog-enrich',
      lockKey: 'catalog-enrich',
      title: `曲库补齐（${items.length} 首：${stepLabels.join(' + ')}）`,
      total: items.length,
    }, async (ctx) => {
      const stateMap = new Map(items.map((it) => [it.id, { ...it }]));
      const summary = { langUpdated: 0, loudnessUpdated: 0, lyricsScraped: 0, translated: 0, failed: 0 };

      // Phase 1: Batch AI language classification (20 per batch, thinking off)
      if (wantLang) {
        const targets = [...stateMap.values()].filter((t) => force.language || !t.language);
        if (targets.length) {
          ctx.current(`AI 判语种（${targets.length} 首）`);
          ctx.log(`[1/语种] 正在批量判断 ${targets.length} 首曲目语种…`);
          try {
            const classified = await classifyTrackLanguages({
              config: aiConfig,
              apiKey,
              items: targets,
              fetchImpl,
              signal: ctx.signal,
            });
            for (const r of classified) {
              ctx.signal.throwIfAborted();
              const cur = stateMap.get(r.id);
              if (!cur || !r.language || (!force.language && cur.language)) continue;
              if (r.language === cur.language) continue;
              try {
                const expectedUpdatedAt = cur.updatedAt || (await session.remote.getTrack(cur.id))?.updatedAt;
                const updated = await session.remote.updateTrack(cur.id, {
                  language: r.language,
                  expectedUpdatedAt,
                });
                cur.language = r.language;
                if (updated?.updatedAt) cur.updatedAt = updated.updatedAt;
                summary.langUpdated += 1;
                ctx.log(`  ✓ 语种 ${cur.title || cur.id} → ${r.language}`);
              } catch (err) {
                summary.failed += 1;
                ctx.log(`  ✕ 语种写入失败 ${cur.title || cur.id}：${err.message}`);
              }
            }
          } catch (err) {
            summary.failed += 1;
            ctx.log(`  ✕ 批量语种判断失败：${err.message}`);
          }
        } else {
          ctx.log('[1/语种] 所选曲目均已有语种，跳过。');
        }
      }

      // Phase 2..4: Per-track Loudness → Lyrics Scrape → Full-song AI Translate
      let done = 0;
      let succeededTracks = 0;
      for (const cur of stateMap.values()) {
        ctx.signal.throwIfAborted();
        const label = `${cur.title || cur.id}${cur.artist ? ` - ${cur.artist}` : ''}`;
        ctx.current(label);
        const notes = [];
        let trackTouched = false;

        if (wantLoudness && (cur.source || 'local') === 'local' && cur.trackGainDb == null) {
          try {
            const detail = cur.recordingVersion
              ? cur
              : await session.remote.getTrack(cur.id);
            if (detail?.recordingVersion) {
              const measured = await measureRemoteTrack(session.remote, detail, { signal: ctx.signal });
              if (Number.isFinite(measured.trackGainDb)) {
                await session.remote.updateTrackLoudness(cur.id, {
                  expectedRecordingVersion: detail.recordingVersion,
                  trackGainDb: measured.trackGainDb,
                  trackPeak: measured.trackPeak,
                });
                cur.trackGainDb = measured.trackGainDb;
                summary.loudnessUpdated += 1;
                trackTouched = true;
                notes.push(`响度 ${Number(measured.trackGainDb).toFixed(1)} dB`);
              }
            }
          } catch (err) {
            summary.failed += 1;
            notes.push(`响度失败(${err.message})`);
          }
        }

        const isInstrumental = cur.language === 'instrumental' || cur.lyricStatus === 'instrumental';
        let scrapedDoc = null;
        if (wantLyrics && !isInstrumental && (force.lyrics || cur.lyricStatus !== 'ready')) {
          try {
            const scrapeVer = cur.recordingVersion
              ? versionTuple({ expectedRevision: Number(cur.lyricRevision || 0), recordingVersion: cur.recordingVersion, etag: cur.lyricEtag ?? null })
              : versionTuple(await session.remote.getLyricWorkspace(cur.id));
            scrapedDoc = await session.remote.rescrapeTrackLyrics(cur.id, scrapeVer);
            cur.lyricStatus = 'ready';
            if (Number.isSafeInteger(scrapedDoc?.revision)) cur.lyricRevision = scrapedDoc.revision;
            if (scrapedDoc?.etag !== undefined) cur.lyricEtag = scrapedDoc.etag;
            summary.lyricsScraped += 1;
            trackTouched = true;
            notes.push(force.lyrics ? '已重刮歌词' : '已补歌词');
          } catch (err) {
            summary.failed += 1;
            notes.push(`刮词失败(${err.message})`);
          }
        }

        const isTargetLang = targetLanguageMatchesSource(cur.language, targetLanguage);
        if (wantTranslate && !isInstrumental && !isTargetLang) {
          try {
            const scrapedLines = Array.isArray(scrapedDoc?.lines) && scrapedDoc.lines.length ? scrapedDoc.lines : null;
            const ws = scrapedLines ? null : await session.remote.getLyricWorkspace(cur.id);
            const lines = scrapedLines || extractLyricsLines(ws);
            const saveVer = scrapedLines
              ? versionTuple({
                expectedRevision: Number.isSafeInteger(scrapedDoc.revision) ? scrapedDoc.revision : Number(cur.lyricRevision || 0),
                recordingVersion: scrapedDoc.recordingVersion ?? cur.recordingVersion ?? '',
                etag: scrapedDoc.etag ?? cur.lyricEtag ?? null,
              })
              : versionTuple(ws, ws);
            const hasTlyric = lines.some((l) => l.tlyric && String(l.tlyric).trim());
            if (lines.length && (force.translate || !hasTlyric)) {
              const cleanSource = lines.map((l) => ({ ...l, tlyric: '' }));
              let tMeta = null;
              const translated = await translateLyricLinesLocal({
                config: aiConfig,
                apiKey,
                lines: cleanSource,
                targetLanguage,
                trackTitle: cur.title || '',
                trackArtist: cur.artist || '',
                sourceLanguage: cur.language || '',
                thinking: useThinking,
                thinkingEffort,
                onMeta: (m) => { tMeta = m; },
                fetchImpl,
                signal: ctx.signal,
              });
              await session.remote.saveTrackLyrics(cur.id, {
                ...saveVer,
                lines: sanitizeEditorLines(translated),
                translationLanguage: targetLanguage,
              });
              summary.translated += 1;
              trackTouched = true;
              const tag = formatTranslateMetaTag(tMeta);
              notes.push(`已翻译→${targetLanguage}${tag ? ` (${tag})` : ''}`);
            }
          } catch (err) {
            summary.failed += 1;
            notes.push(`翻译失败(${err.message})`);
          }
        }

        if (trackTouched) succeededTracks += 1;
        if (notes.length) ctx.log(`✓ ${label}：${notes.join(' · ')}`);
        done += 1;
        ctx.progress({ done, succeeded: succeededTracks, failed: summary.failed });
      }

      ctx.log(`曲库补齐完成：语种 ${summary.langUpdated} · 响度 ${summary.loudnessUpdated} · 歌词 ${summary.lyricsScraped} · 翻译 ${summary.translated} · 失败 ${summary.failed}`);
      return summary;
    });
    return json(response, 202, { task });
  }

  return false;
}
