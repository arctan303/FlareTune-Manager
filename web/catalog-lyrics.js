import {
  ICONS, api, confirmDialog, coverSrc, coverThumbHtml, esc, formatDateTime,
  formatDuration, langLabel, lyricSourceLabel, sourceBadgeHtml, sourceLabel, toast, withBusy, withSpin,
} from './api.js';
import { L } from './i18n.js';
import { createTableColumns, preserveTableScroll, scrollTableToTop } from './table-columns.js';

function langMatchesTarget(src, tgt) {
  const s = String(src || '').trim().toLowerCase();
  const t = String(tgt || 'zh').trim().toLowerCase();
  if (!s || !t) return false;
  if (s === t) return true;
  if ((s === 'zh' || s === 'yue') && t.startsWith('zh')) return true;
  return s === t.split('-')[0];
}

function formatLrcTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(2).padStart(5, '0');
  return `[${String(m).padStart(2, '0')}:${s}]`;
}

function linesToLrcText(lines = []) {
  return lines.map((line) => {
    const ts = line.time !== undefined ? formatLrcTime(Number(line.time)) : '';
    const main = `${ts}${line.text || ''}`;
    return line.tlyric ? `${main}\n${ts}${line.tlyric}` : main;
  }).join('\n');
}

export function createLyricsCatalogView(app, deps = {}) {
  const state = {
    status: 'all',
    source: 'all',
    q: '',
    page: 0,
    pageSize: 50,
    tracks: [],
    total: 0,
    hasNext: false,
    loaded: false,
    d1Direct: false,
    targetLanguage: 'zh',
    stats: { totalEligible: 0, missingLang: null, missingLoudness: null, missingLyrics: null, missingTranslation: null, readyCount: null },
    selectedIds: new Set(),
    selectedTrackMap: new Map(),
  };

  async function loadLyrics({ resetPage = false, keepSelection = false, scrollTop = false } = {}) {
    if (resetPage) state.page = 0;
    const offset = state.page * state.pageSize;
    const params = new URLSearchParams({
      status: state.status,
      source: state.source,
      offset: String(offset),
      limit: String(state.pageSize),
    });
    if (state.q.trim()) params.set('q', state.q.trim());
    const data = await api(`/api/enrich/tracks?${params.toString()}`);
    state.tracks = data.tracks || [];
    state.total = data.total ?? state.tracks.length;
    state.hasNext = Boolean(data.hasNext);
    state.d1Direct = Boolean(data.d1Direct);
    if (data.targetLanguage) state.targetLanguage = data.targetLanguage;
    state.stats = data.stats || state.stats;
    state.loaded = true;
    if (!keepSelection) {
      state.selectedIds.clear();
      state.selectedTrackMap.clear();
    } else {
      for (const t of state.tracks) {
        if (state.selectedIds.has(t.id)) state.selectedTrackMap.set(t.id, t);
      }
    }

    syncFilterCounts();
    if (document.getElementById('enrich-content')) {
      renderLyricsBody();
      if (scrollTop) scrollTableToTop(document.getElementById('enrich-content'));
    } else renderLyricsShell();
  }

  async function showLyrics({ forceReload = false } = {}) {
    renderLyricsShell();
    if (!state.loaded || forceReload) {
      const box = document.getElementById('enrich-content');
      if (box) box.innerHTML = `<div class="empty-state">${L('正在扫描曲库歌词状态…', 'Scanning catalog lyrics status…')}</div>`;
      await loadLyrics({ keepSelection: !forceReload });
    } else {
      syncFilterCounts();
      renderLyricsBody();
    }
  }

  async function openLyricWorkbenchDialog(track) {
    app.openDialog(L(`歌词工作台 · ${track.title}`, `Lyrics Workbench · ${track.title}`), `<div class="empty-state">${L('正在读取当前歌词…', 'Loading current lyrics…')}</div>`);
    let ws = null;
    try {
      ws = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`);
    } catch (err) {
      ws = { lyrics: { lines: [] }, revision: 0, recordingVersion: '', etag: null, error: err.message };
    }

    const renderModal = (data) => {
      const lines = data?.lyrics?.lines || [];
      const expectedRevision = Number.isSafeInteger(data?.revision) ? data.revision : 0;
      const recordingVersion = typeof data?.recordingVersion === 'string' ? data.recordingVersion : '';
      const etag = data?.etag ? String(data.etag) : null;
      const version = { expectedRevision, recordingVersion, etag };
      const lrcText = linesToLrcText(lines);
      const hasLines = lines.length > 0;
      const hasTrans = lines.some((l) => Boolean(l.tlyric));
      const transLang = data?.lyrics?.translation?.language || data?.asset?.translation?.language || '';
      const transLangLabel = (code) => {
        const c = String(code || '').trim();
        if (!c) return '';
        const map = {
          zh: L('简体中文', 'Simplified Chinese'),
          'zh-CN': L('简体中文', 'Simplified Chinese'),
          'zh-Hant': L('繁體中文', 'Traditional Chinese'),
          'zh-TW': L('繁體中文', 'Traditional Chinese'),
          yue: L('粤语', 'Cantonese'),
          en: L('英语', 'English'),
          ja: L('日语', 'Japanese'),
          ko: L('韩语', 'Korean'),
          fr: L('法语', 'French'),
          de: L('德语', 'German'),
          es: L('西班牙语', 'Spanish'),
          it: L('意大利语', 'Italian'),
          pt: L('葡萄牙语', 'Portuguese'),
          ru: L('俄语', 'Russian'),
          sv: L('瑞典语', 'Swedish'),
          th: L('泰语', 'Thai'),
          vi: L('越南语', 'Vietnamese'),
        };
        return map[c] ? `${map[c]} (${c})` : c;
      };
      const syncMode = data?.lyrics?.syncMode || (hasLines ? (lines.some((l) => Array.isArray(l.words) && l.words.length) ? 'word' : (lines.some((l) => l.time !== undefined) ? 'line' : 'none')) : '');
      const lyricSrc = data?.lyrics?.source || data?.source || track.lyricSource || '';
      const syncBadge = (mode) => {
        if (mode === 'word') return `<span class="source-pill ok">${L('逐字歌词', 'Word-synced')}</span>`;
        if (mode === 'line') return `<span class="source-pill">${L('逐行歌词', 'Line-synced')}</span>`;
        if (mode === 'none') return `<span class="source-pill warn">${L('纯文本', 'Plain text')}</span>`;
        return '';
      };
      const canShift = hasLines && Boolean(etag) && syncMode !== 'none';

      app.openDialog(L(`歌词工作台 · ${track.title}`, `Lyrics Workbench · ${track.title}`), `
        ${data?.error ? `<div class="form-error">${L('读取歌词工作台失败：', 'Failed to load Lyrics Workbench: ')}${esc(data.error)}</div>` : ''}
        <div class="dialog-entity-head">
          ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-lwb-play', title: L('点击试听', 'Click to preview') })}
          <div style="min-width:0;flex:1">
            <div class="track-title">${esc(track.title)} ${sourceBadgeHtml(track.source)} ${hasLines ? syncBadge(syncMode) : ''} ${hasLines && lyricSrc ? `<span class="source-pill">${esc(lyricSourceLabel(lyricSrc))}</span>` : ''} ${hasTrans && transLang ? `<span class="source-pill ok">${esc(L(`译文：${transLangLabel(transLang)}`, `Trans: ${transLangLabel(transLang)}`))}</span>` : ''}</div>
            <div class="track-sub">${esc(track.artist || L('未知歌手', 'Unknown Artist'))} · ${L('语种：', 'Language: ')}${esc(langLabel(track.language))} · ${hasLines ? L(`共 ${lines.length} 行${hasTrans ? '（含译文）' : ''}`, `${lines.length} lines${hasTrans ? ' (with translation)' : ''}`) : L('暂无歌词', 'No lyrics')}</div>
          </div>
        </div>

        <div class="row-actions" style="flex-wrap:wrap">
          <button type="button" id="lwb-rescrape" class="btn btn-primary btn-sm">${L('自动重新刮削', 'Auto Re-scrape')}</button>
          <button type="button" id="lwb-translate" class="btn btn-sm" ${hasLines ? '' : 'disabled'}>${L('AI 翻译歌词', 'AI Translate Lyrics')}</button>
          <button type="button" id="lwb-shift-minus" class="btn btn-sm" ${canShift ? '' : 'disabled'}>${L('提前 0.5s', 'Shift -0.5s')}</button>
          <button type="button" id="lwb-shift-plus" class="btn btn-sm" ${canShift ? '' : 'disabled'}>${L('延后 0.5s', 'Shift +0.5s')}</button>
          ${hasLines ? `<button type="button" id="lwb-clear" class="btn btn-danger btn-sm" style="margin-left:auto">${L('清空歌词', 'Clear Lyrics')}</button>` : ''}
        </div>

        <div class="modal-section">
          <div class="modal-section-title">${L('自定义关键词搜索多源候选（自动拉取逐字/逐行与评分）', 'Search Multi-source Candidates (auto-inspects sync mode & score)')}</div>
          <div class="toolbar-row">
            <input id="lwb-q-title" class="search-input" style="min-width:120px" placeholder="${esc(L('歌名', 'Title'))}" value="${esc(track.title)}" />
            <input id="lwb-q-artist" class="search-input" style="min-width:120px" placeholder="${esc(L('歌手', 'Artist'))}" value="${esc(track.artist || '')}" />
            <button type="button" id="lwb-cand-btn" class="btn btn-sm">${L('搜索候选', 'Search')}</button>
          </div>
          <div id="lwb-cand-box" class="form-stack" style="gap:6px"></div>
        </div>

        <form id="lwb-save-form" class="form-stack">
          <label class="field">
            <span>${L('LRC 歌词内容（支持直接粘贴或修改后保存）', 'LRC Lyrics Content (paste or edit directly)')}</span>
            ${syncMode === 'word' ? `<div class="track-sub">${L('提示：当前为逐字歌词。点击上方「AI 翻译歌词」会完整保留逐字时间轴；若在此手动修改 LRC 文本并保存，将转为逐行时间轴。', 'Note: Currently word-synced. AI Translate preserves word timing; saving edited LRC text below converts to line-synced.')}</div>` : ''}
            <textarea name="lrc" id="lwb-lrc-text" style="min-height:170px" placeholder="${esc(L('[00:00.00] 在此粘贴 LRC 歌词文本…', '[00:00.00] Paste LRC lyrics here…'))}">${esc(lrcText)}</textarea>
          </label>
          <div class="form-actions">
            <button type="button" id="lwb-close" class="btn">${L('关闭', 'Close')}</button>
            <button type="submit" class="btn btn-primary">${L('保存歌词', 'Save Lyrics')}</button>
          </div>
        </form>
      `, { size: 'lg' });

      document.querySelector('[data-lwb-play]')?.addEventListener('click', () => app.playRemoteTrack(track));
      document.getElementById('lwb-close')?.addEventListener('click', app.closeDialog);

      const refreshModal = async () => {
        const latest = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`);
        renderModal(latest);
        if (state.loaded) loadLyrics({ keepSelection: true }).catch(() => {});
      };

      document.getElementById('lwb-rescrape')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = L('刮削中…', 'Scraping…');
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/rescrape`, { method: 'POST', body: version });
          toast(L('重新刮削成功！', 'Lyrics re-scraped successfully.'));
          await refreshModal();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = L('自动重新刮削', 'Auto Re-scrape');
        }
      });

      document.getElementById('lwb-translate')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const ta = document.getElementById('lwb-lrc-text');
        if (ta && ta.value !== lrcText) {
          if (!await confirmDialog({
            title: L('放弃未保存的手动修改？', 'Discard unsaved manual edits?'),
            message: L('下方 LRC 文本框有未保存的改动，直接 AI 翻译将基于当前已保存歌词重新生成并覆盖文本框。', 'The LRC editor has unsaved edits. Running AI Translate will overwrite them using the saved lyrics.'),
          })) return;
        }
        btn.disabled = true;
        btn.textContent = L('AI 翻译中…', 'Translating…');
        try {
          const res = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/translate`, {
            method: 'POST',
            body: {
              ...version,
              lines,
              title: track.title,
              artist: track.artist || '',
              language: track.language || '',
            },
          });
          if (res.mode === 'local-ai') {
            const m = res.meta || {};
            const sec = `${(Math.max(100, Number(m.elapsedMs || 0)) / 1000).toFixed(1)}s`;
            const detail = typeof m.reasoningTokens === 'number' && m.reasoningTokens > 0
              ? L(`${sec} · 深度思考 ${m.reasoningTokens} tokens · 目标 ${m.targetLanguage || 'zh-CN'}`, `${sec} · Thinking ${m.reasoningTokens} tokens · Target ${m.targetLanguage || 'zh-CN'}`)
              : (m.usedReasoning
                ? L(`${sec} · 已触发深度思考 · 目标 ${m.targetLanguage || 'zh-CN'}`, `${sec} · Deep thinking active · Target ${m.targetLanguage || 'zh-CN'}`)
                : (m.thinkingRequested
                  ? L(`${sec} · 已请求思考但模型未返回思考 token · 目标 ${m.targetLanguage || 'zh-CN'}`, `${sec} · Thinking requested (no reasoning tokens returned) · Target ${m.targetLanguage || 'zh-CN'}`)
                  : L(`${sec} · 常规模式 · 目标 ${m.targetLanguage || 'zh-CN'}`, `${sec} · Standard · Target ${m.targetLanguage || 'zh-CN'}`)));
            toast(L(`已通过本机 AI 翻译并保存（${detail}）。`, `Translated via local AI (${detail}).`));
          } else {
            toast(L('已通过实例 AI 完成翻译。', 'Lyrics translated via instance AI.'));
          }
          await refreshModal();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = L('AI 翻译歌词', 'AI Translate Lyrics');
        }
      });

      const shiftTimeline = async (deltaMs) => {
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { deltaMs, etag },
          });
          toast(L(`时间轴已调整 ${deltaMs > 0 ? `+${deltaMs}` : deltaMs}ms。`, `Timeline shifted by ${deltaMs > 0 ? `+${deltaMs}` : deltaMs}ms.`));
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      };
      document.getElementById('lwb-shift-minus')?.addEventListener('click', () => shiftTimeline(-500));
      document.getElementById('lwb-shift-plus')?.addEventListener('click', () => shiftTimeline(500));

      document.getElementById('lwb-clear')?.addEventListener('click', async () => {
        if (!await confirmDialog({
          title: L('清空歌词', 'Clear Lyrics'),
          message: L('确定清空该曲目的已发布歌词？', 'Clear published lyrics for this track?'),
          danger: true,
        })) return;
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { reset: true, ...version },
          });
          toast(L('已清空歌词。', 'Lyrics cleared.'));
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      });

      document.getElementById('lwb-cand-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const candBox = document.getElementById('lwb-cand-box');
        const searchTitle = document.getElementById('lwb-q-title')?.value?.trim() || track.title;
        const searchArtist = document.getElementById('lwb-q-artist')?.value?.trim() || '';
        btn.disabled = true;
        candBox.innerHTML = `<div class="track-sub">${L('正在搜索多源歌词候选…', 'Searching multi-source lyrics candidates…')}</div>`;
        try {
          const res = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/candidates`, {
            method: 'POST',
            body: { title: searchTitle, artist: searchArtist },
          });
          const list = (res.candidates || []).slice(0, 8);
          if (!list.length) {
            candBox.innerHTML = `<div class="track-sub">${L('未找到匹配候选，可尝试精简歌名或歌手后重试。', 'No matching candidates found. Try simplifying the title or artist.')}</div>`;
          } else {
            const renderCandidates = (items, inspectedMap = null, inspecting = false) => {
              const sorted = inspectedMap ? [...items].sort((a, b) => {
                const ia = inspectedMap.get(`${a.source}:${a.providerLyricId || a.id}`);
                const ib = inspectedMap.get(`${b.source}:${b.providerLyricId || b.id}`);
                const sa = typeof ia?.ranking?.score === 'number' ? ia.ranking.score : -1;
                const sb = typeof ib?.ranking?.score === 'number' ? ib.ranking.score : -1;
                return sb - sa;
              }) : items;
              candBox.innerHTML = (inspecting ? `<div class="track-sub">${L('正在拉取候选详情、逐字/逐行类型与匹配评分…', 'Inspecting candidates for sync mode & match score…')}</div>` : '') + sorted.map((c, idx) => {
                const key = `${c.source}:${c.providerLyricId || c.id}`;
                const detail = inspectedMap?.get(key) || null;
                const matchedTitle = c.matchedTitle || searchTitle;
                const matchedDuration = Number(c.matchedDuration);
                const ranking = detail?.ranking || null;
                const scoreBadge = ranking
                  ? (typeof ranking.score === 'number'
                    ? `<span class="source-pill ok" title="${esc(L(`版本分 ${ranking.version ?? 0} + 同步分 ${ranking.sync ?? 0} + 译文分 ${ranking.translation ?? 0}`, `Version ${ranking.version ?? 0} + Sync ${ranking.sync ?? 0} + Trans ${ranking.translation ?? 0}`))}">${L(`${ranking.score} 分`, `Score ${ranking.score}`)}</span>`
                    : `<span class="source-pill warn">${L('不推荐', 'Low match')}</span>`)
                  : '';
                const candSync = detail?.syncMode ? syncBadge(detail.syncMode) : '';
                const transBadge = detail?.targetTranslationAvailable ? `<span class="source-pill ok">${L('含译文', 'Translated')}</span>` : '';
                const meta = [
                  c.matchedArtist || '',
                  c.matchedAlbum || '',
                  Number.isFinite(matchedDuration) && matchedDuration > 0 ? formatDuration(matchedDuration) : '',
                  detail?.lineCount ? L(`${detail.lineCount} 行`, `${detail.lineCount} lines`) : '',
                  c.versionMismatch ? L('版本差异', 'Version mismatch') : '',
                ].filter(Boolean).join(' · ');
                return `
                <div class="candidate-card" style="cursor:default">
                  <div style="flex:1;min-width:0">
                    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                      <strong>${esc(matchedTitle)}</strong>
                      <span class="source-pill">${esc(lyricSourceLabel(c.source))}</span>
                      ${scoreBadge}${candSync}${transBadge}
                    </div>
                    <div class="track-sub">${esc(meta || L('点击应用拉取完整歌词', 'Click Apply to fetch full lyrics'))}</div>
                  </div>
                  <button type="button" class="btn btn-sm lwb-apply-cand" data-cidx="${idx}">${L('应用', 'Apply')}</button>
                </div>`;
              }).join('');
              candBox.querySelectorAll('.lwb-apply-cand').forEach((abtn) => abtn.addEventListener('click', async () => {
                const cand = sorted[Number(abtn.dataset.cidx)];
                abtn.disabled = true;
                abtn.textContent = L('应用中…', 'Applying…');
                try {
                  await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/apply`, {
                    method: 'POST',
                    body: {
                      ...version,
                      source: cand.source,
                      providerLyricId: cand.providerLyricId || cand.id,
                      searchTitle,
                      searchArtist,
                    },
                  });
                  toast(L('已应用所选候选歌词。', 'Selected lyrics candidate applied.'));
                  await refreshModal();
                } catch (err) {
                  toast(err.message, 'error');
                  abtn.disabled = false;
                  abtn.textContent = L('应用', 'Apply');
                }
              }));
            };

            renderCandidates(list, null, true);
            try {
              const ins = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/candidates/inspect`, {
                method: 'POST',
                body: {
                  candidates: list.map((c) => ({ source: c.source, providerLyricId: c.providerLyricId || c.id })),
                  searchTitle,
                  searchArtist,
                },
              });
              const map = new Map();
              for (const r of (ins.results || [])) {
                map.set(`${r.source}:${r.providerLyricId}`, r);
              }
              renderCandidates(list, map, false);
            } catch {
              renderCandidates(list, null, false);
            }
          }
        } catch (err) {
          candBox.innerHTML = `<div class="track-sub" style="color:var(--danger)">${esc(err.message)}</div>`;
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('lwb-save-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const lrc = String(document.getElementById('lwb-lrc-text')?.value || '').trim();
        if (!lrc) return toast(L('歌词内容不能为空。', 'Lyrics content cannot be empty.'), 'error');
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { lrc, ...version },
          });
          toast(L('歌词已保存发布。', 'Lyrics saved and published.'));
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      });
    };

    renderModal(ws);
  }

  async function runEnrichPipeline(items, { steps, force = {}, thinking, thinkingEffort } = {}) {
    if (!items.length) return toast(L('请先选择需要处理的曲目。', 'Select tracks first.'), 'error');
    try {
      await api('/api/enrich/run', {
        method: 'POST',
        body: { items, steps, force, thinking, thinkingEffort },
      });
      toast(L(`已启动曲库补齐任务（${items.length} 首），可在左下角任务队列查看进度。`, `Catalog enrich task started (${items.length} tracks). Check Task Queue for progress.`), 'success');
      app.refreshTasks();
    } catch (err) { toast(err.message, 'error'); }
  }

  const PIPE_PREFS_KEY = 'ft_manager_enrich_pipe_prefs';
  function loadPipePrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PIPE_PREFS_KEY) || '{}');
      return {
        language: raw.language !== undefined ? Boolean(raw.language) : true,
        loudness: raw.loudness !== undefined ? Boolean(raw.loudness) : true,
        lyrics: raw.lyrics !== undefined ? Boolean(raw.lyrics) : true,
        translate: raw.translate !== undefined ? Boolean(raw.translate) : true,
      };
    } catch {
      return { language: true, loudness: true, lyrics: true, translate: true };
    }
  }
  function savePipePrefs(steps) {
    try { localStorage.setItem(PIPE_PREFS_KEY, JSON.stringify(steps)); } catch {}
  }

  function openPipelineDialog(items) {
    if (!items.length) return toast(L('请先选择要补齐的曲目。', 'Select tracks to enrich first.'), 'error');
    const ai = app.getState().aiConfig || {};
    const hasAi = Boolean(ai.model && (ai.protocol === 'ollama' || ai.kind === 'ollama' || ai.provider === 'ollama' || ai.savedApiKey));
    const defaultThinking = Boolean(ai.translationThinking);
    const defaultEffort = ai.translationThinkingEffort || 'medium';
    const savedSteps = loadPipePrefs();

    app.openDialog(L(`一条龙曲库补齐（已选 ${items.length} 首）`, `Auto Enrich Pipeline (${items.length} selected)`), `
      <form id="enrich-pipe-form" class="form-stack">
        <div class="track-sub">${L('按依赖顺序依次执行：AI 判语种 → 响度补算 → 刮削歌词 → 本机 AI 翻译。可自由勾选任意组合（如只选语种 + 译文），纯音乐自动跳过歌词与翻译，中文曲目自动跳过中译。', 'Runs in dependency order: AI Language → Loudness → Scrape Lyrics → Local AI Translation. Pick any subset (e.g. Language + Translation); instrumentals skip lyrics and Chinese tracks skip Chinese translation.')}</div>
        ${!hasAi ? `
          <div class="notice-banner" style="margin-bottom:0">
            <span class="track-sub">${L('尚未配置本机 AI 服务，AI 判语种与本机 AI 翻译暂不可用。', 'Local AI is not configured yet. AI language detection and translation are unavailable.')}</span>
            <button type="button" id="ep-go-ai" class="btn btn-sm">${L('前往配置 AI →', 'Configure AI →')}</button>
          </div>
        ` : ''}
        <div class="col-config-list">
          <div class="col-config-row">
            <label class="check-row" style="flex:1;color:var(--ink)">
              <input type="checkbox" name="stepLang" ${hasAi ? (savedSteps.language ? 'checked' : '') : 'disabled'} />
              <span><strong>${L('1. AI 自动判断语种', '1. AI Detect Language')}</strong></span>
            </label>
            <label class="check-row">
              <input type="checkbox" name="forceLang" ${hasAi ? '' : 'disabled'} />
              <span>${L('覆盖已有', 'Overwrite')}</span>
            </label>
          </div>
          <div class="col-config-row">
            <label class="check-row" style="flex:1;color:var(--ink)">
              <input type="checkbox" name="stepLoudness" ${savedSteps.loudness ? 'checked' : ''} />
              <span><strong>${L('2. FFmpeg 补算响度（仅本地缺响度曲目）', '2. FFmpeg Loudness (local tracks missing gain)')}</strong></span>
            </label>
          </div>
          <div class="col-config-row">
            <label class="check-row" style="flex:1;color:var(--ink)">
              <input type="checkbox" name="stepLyrics" ${savedSteps.lyrics ? 'checked' : ''} />
              <span><strong>${L('3. 自动刮削歌词', '3. Scrape Lyrics')}</strong></span>
            </label>
            <label class="check-row">
              <input type="checkbox" name="forceLyrics" />
              <span>${L('强制换词（覆盖已有）', 'Force Re-scrape')}</span>
            </label>
          </div>
          <div class="col-config-row">
            <label class="check-row" style="flex:1;color:var(--ink)">
              <input type="checkbox" name="stepTranslate" ${hasAi ? (savedSteps.translate ? 'checked' : '') : 'disabled'} />
              <span><strong>${L('4. 本机 AI 整首翻译（无 Worker 超时限制）', '4. Local AI Full-Song Translation')}</strong></span>
            </label>
            <label class="check-row">
              <input type="checkbox" name="forceTranslate" ${hasAi ? '' : 'disabled'} />
              <span>${L('重新翻译（覆盖旧译文）', 'Re-translate')}</span>
            </label>
          </div>
        </div>
        ${hasAi ? `
          <div class="form-row-2" style="align-items:center">
            <label class="check-row">
              <input type="checkbox" name="thinking" id="ep-think-chk" ${defaultThinking ? 'checked' : ''} />
              <span>${L('翻译启用深度思考（更有水准）', 'Enable deep thinking for translation')}</span>
            </label>
            <select name="thinkingEffort" id="ep-think-effort" class="btn btn-sm" ${defaultThinking ? '' : 'disabled'}>
              <option value="low" ${defaultEffort === 'low' ? 'selected' : ''}>${L('思考强度：低', 'Effort: Low')}</option>
              <option value="medium" ${defaultEffort === 'medium' ? 'selected' : ''}>${L('思考强度：中（推荐）', 'Effort: Medium')}</option>
              <option value="high" ${defaultEffort === 'high' ? 'selected' : ''}>${L('思考强度：高', 'Effort: High')}</option>
            </select>
          </div>
        ` : ''}
        <div class="form-actions">
          <button type="button" id="ep-cancel" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L(`开始补齐（${items.length} 首）`, `Start Enrich (${items.length})`)}</button>
        </div>
      </form>
    `);

    document.getElementById('ep-go-ai')?.addEventListener('click', () => {
      app.closeDialog();
      app.openSettings('ai');
    });
    const thinkChk = document.getElementById('ep-think-chk');
    const thinkSel = document.getElementById('ep-think-effort');
    thinkChk?.addEventListener('change', () => {
      if (thinkSel) thinkSel.disabled = !thinkChk.checked;
    });
    document.getElementById('ep-cancel')?.addEventListener('click', app.closeDialog);
    document.getElementById('enrich-pipe-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const steps = {
        language: fd.get('stepLang') === 'on',
        loudness: fd.get('stepLoudness') === 'on',
        lyrics: fd.get('stepLyrics') === 'on',
        translate: fd.get('stepTranslate') === 'on',
      };
      if (!steps.language && !steps.loudness && !steps.lyrics && !steps.translate) {
        return toast(L('请至少勾选一项补齐步骤。', 'Select at least one step.'), 'error');
      }
      savePipePrefs(steps);
      app.closeDialog();
      await runEnrichPipeline(items, {
        steps,
        force: {
          language: fd.get('forceLang') === 'on',
          lyrics: fd.get('forceLyrics') === 'on',
          translate: fd.get('forceTranslate') === 'on',
        },
        thinking: fd.get('thinking') === 'on',
        thinkingEffort: String(fd.get('thinkingEffort') || defaultEffort),
      });
    });
  }

  function getSources() {
    const list = app.getState().sources || [];
    if (list.length) return list;
    return [
      { id: 'local', label: L('本地源', 'Local'), enabled: true },
      { id: 'youtube', label: 'YouTube Music', enabled: true },
      { id: 'kugou', label: L('酷狗音乐', 'KuGou Music'), enabled: true },
    ];
  }

  function countSuffix(n) {
    return typeof n === 'number' ? ` (${n})` : '';
  }

  function syncFilterCounts() {
    const s = state.stats || {};
    const map = {
      all: L('全部', 'All') + countSuffix(s.totalEligible),
      missing_lang: L('缺语种', 'No Language') + countSuffix(s.missingLang),
      missing_loudness: L('缺响度', 'No Loudness') + countSuffix(s.missingLoudness),
      missing_lyrics: L('缺歌词', 'No Lyrics') + countSuffix(s.missingLyrics),
      missing_translation: L('缺译文', 'No Translation') + countSuffix(s.missingTranslation),
      ready: L('已有歌词', 'Has Lyrics') + countSuffix(s.readyCount),
    };
    document.querySelectorAll('[data-lstat]').forEach((btn) => {
      const k = btn.dataset.lstat;
      if (map[k]) btn.textContent = map[k];
    });
  }

  function getSelectedItems() {
    return [...state.selectedIds].map((id) => state.selectedTrackMap.get(id) || state.tracks.find((t) => t.id === id)).filter(Boolean);
  }

  function targetTracksForHeader() {
    const chosen = getSelectedItems();
    return chosen.length ? chosen : state.tracks;
  }

  function renderHeaderActions() {
    const box = document.getElementById('enrich-header-actions');
    if (!box) return;
    const refreshBtn = `<button type="button" id="lyr-refresh-btn" class="icon-btn icon-btn-outline" title="${esc(L('刷新列表', 'Refresh'))}" aria-label="${esc(L('刷新列表', 'Refresh'))}">${ICONS.refresh}</button>`;
    const pipeBtn = (primary) => `<button type="button" id="enrich-page-pipe-btn" class="btn ${primary ? 'btn-primary ' : ''}btn-sm">${L('一条龙补齐', 'Auto Enrich')}</button>`;
    let html = refreshBtn;
    if (state.status === 'missing_lang') {
      html += pipeBtn(false) + `<button type="button" id="enrich-hdr-lang" class="btn btn-primary btn-sm">${L('AI 判语种', 'AI Detect Language')}</button>`;
    } else if (state.status === 'missing_loudness') {
      html += `<button type="button" id="enrich-loudness-all-btn" class="btn btn-sm">${L('全库补算响度', 'Backfill All')}</button>`
        + pipeBtn(false)
        + `<button type="button" id="enrich-hdr-loudness" class="btn btn-primary btn-sm">${L('补算本页响度', 'Measure Page')}</button>`;
    } else if (state.status === 'missing_lyrics') {
      html += pipeBtn(false) + `<button type="button" id="enrich-hdr-lyrics" class="btn btn-primary btn-sm">${L('刮削歌词', 'Scrape Lyrics')}</button>`;
    } else if (state.status === 'missing_translation') {
      html += pipeBtn(false) + `<button type="button" id="enrich-hdr-translate" class="btn btn-primary btn-sm">${L('AI 翻译歌词', 'AI Translate')}</button>`;
    } else if (state.status === 'ready') {
      html += `<button type="button" id="enrich-hdr-rescrape" class="btn btn-sm">${L('重刮换词', 'Re-scrape')}</button>`
        + `<button type="button" id="enrich-hdr-retranslate" class="btn btn-sm">${L('AI 重新翻译', 'AI Re-translate')}</button>`
        + pipeBtn(true);
    } else {
      html += `<button type="button" id="enrich-reconcile-btn" class="btn btn-sm">${L('元数据核验', 'Reconcile Metadata')}</button>` + pipeBtn(true);
    }
    box.innerHTML = html;

    document.getElementById('lyr-refresh-btn')?.addEventListener('click', (e) => {
      withSpin(e.currentTarget, () => loadLyrics({ keepSelection: true })).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('enrich-loudness-all-btn')?.addEventListener('click', () => deps.openLoudnessBackfill?.());
    document.getElementById('enrich-reconcile-btn')?.addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
      try {
        await api('/api/catalog/reconcile', { method: 'POST', body: { full: true, recoverSource: true } });
        toast(L('已启动全量元数据核验与补全任务，可在左下角任务队列查看进度。', 'Full metadata reconciliation started. Check Task Queue for progress.'), 'success');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    }, L('提交中…', 'Starting…')));
    document.getElementById('enrich-page-pipe-btn')?.addEventListener('click', () => openPipelineDialog(targetTracksForHeader()));
    const bindQuick = (id, opts) => {
      document.getElementById(id)?.addEventListener('click', (e) => withBusy(e.currentTarget, () => runEnrichPipeline(targetTracksForHeader(), opts), L('提交中…', 'Starting…')));
    };
    bindQuick('enrich-hdr-lang', { steps: { language: true } });
    bindQuick('enrich-hdr-loudness', { steps: { loudness: true } });
    bindQuick('enrich-hdr-lyrics', { steps: { lyrics: true } });
    bindQuick('enrich-hdr-translate', { steps: { translate: true } });
    bindQuick('enrich-hdr-rescrape', { steps: { lyrics: true }, force: { lyrics: true } });
    bindQuick('enrich-hdr-retranslate', { steps: { translate: true }, force: { translate: true } });
  }

  function renderLyricsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      <div class="page-header">
        <h1>${L('曲库补齐', 'Catalog Enrich')}</h1>
        <div id="enrich-header-actions" class="row-actions"></div>
      </div>
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="lyr-search" class="search-input search-input-full" type="search" placeholder="${esc(L('搜索歌名、歌手、专辑...', 'Search title, artist, album...'))}" value="${esc(state.q)}" />
          <select id="lyr-source-sel" class="btn btn-sm" aria-label="${esc(L('来源筛选', 'Filter by source'))}">
            <option value="all" ${state.source === 'all' ? 'selected' : ''}>${L('全部来源', 'All Sources')}</option>
            ${getSources().map((s) => `<option value="${esc(s.id)}" ${state.source === s.id ? 'selected' : ''}>${esc(sourceLabel(s.id))}${s.enabled === false ? L('（已停用）', ' (Disabled)') : ''}</option>`).join('')}
          </select>
          <button type="button" id="lyr-cols-btn" class="icon-btn icon-btn-outline" title="${esc(L('自定义列宽与顺序', 'Customize columns'))}" aria-label="${esc(L('列设置', 'Columns'))}">${ICONS.columns}</button>
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="${esc(L('补齐状态筛选', 'Enrich status filter'))}">
            <button type="button" class="seg-btn ${state.status === 'all' ? 'active' : ''}" data-lstat="all">${L('全部', 'All')}</button>
            <button type="button" class="seg-btn ${state.status === 'missing_lang' ? 'active' : ''}" data-lstat="missing_lang">${L('缺语种', 'No Language')}</button>
            <button type="button" class="seg-btn ${state.status === 'missing_loudness' ? 'active' : ''}" data-lstat="missing_loudness">${L('缺响度', 'No Loudness')}</button>
            <button type="button" class="seg-btn ${state.status === 'missing_lyrics' ? 'active' : ''}" data-lstat="missing_lyrics">${L('缺歌词', 'No Lyrics')}</button>
            <button type="button" class="seg-btn ${state.status === 'missing_translation' ? 'active' : ''}" data-lstat="missing_translation">${L('缺译文', 'No Translation')}</button>
            <button type="button" class="seg-btn ${state.status === 'ready' ? 'active' : ''}" data-lstat="ready">${L('已有歌词', 'Has Lyrics')}</button>
          </div>
        </div>
      </div>
      <div id="enrich-content"></div>
    `;

    renderHeaderActions();
    syncFilterCounts();
    let timer;
    document.getElementById('lyr-search')?.addEventListener('input', (e) => {
      state.q = e.target.value;
      clearTimeout(timer);
      timer = setTimeout(() => loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-lstat]').forEach((btn) => btn.addEventListener('click', () => {
      state.status = btn.dataset.lstat;
      main.querySelectorAll('[data-lstat]').forEach((b) => b.classList.toggle('active', b === btn));
      renderHeaderActions();
      loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('lyr-source-sel')?.addEventListener('change', (e) => {
      state.source = e.target.value;
      loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('lyr-cols-btn')?.addEventListener('click', () => lyricsCols.openConfigDialog(app, renderLyricsBody));
  }

  const lyricsCols = createTableColumns('catalog-enrich', [
    {
      id: 'track',
      label: () => L('曲目（点击封面试听）', 'Track (click cover to preview)'),
      width: 280,
      minWidth: 160,
      locked: true,
      render: (t) => `
        <div class="track-cell">
          ${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-lyr-play' })}
          <div class="track-cell-text">
            <div class="track-title" title="${esc(t.title)}">${esc(t.title)}</div>
            <div class="track-sub" title="${esc(`${t.artist || L('未知歌手', 'Unknown Artist')}${t.album ? ` · ${t.album}` : ''}`)}">${esc(t.artist || L('未知歌手', 'Unknown Artist'))}${t.album ? ` · ${esc(t.album)}` : ''}</div>
          </div>
        </div>`,
    },
    {
      id: 'source',
      label: () => L('来源', 'Source'),
      width: 76,
      minWidth: 60,
      render: (t) => sourceBadgeHtml(t.source),
    },
    {
      id: 'language',
      label: () => L('语种', 'Language'),
      width: 76,
      minWidth: 56,
      render: (t) => (t.language ? esc(langLabel(t.language)) : `<span class="source-pill warn">${L('未标记', 'None')}</span>`),
    },
    {
      id: 'loudness',
      label: () => L('响度', 'Loudness'),
      width: 84,
      minWidth: 64,
      align: 'right',
      render: (t) => (t.trackGainDb != null ? `${Number(t.trackGainDb).toFixed(1)} dB` : ((t.source || 'local') === 'local' ? `<span class="track-sub">${L('缺响度', 'Missing')}</span>` : '—')),
    },
    {
      id: 'status',
      label: () => L('歌词 / 译文', 'Lyrics / Trans'),
      width: 108,
      minWidth: 80,
      render: (t) => {
        if (t.lyricStatus === 'instrumental') return `<span class="source-pill">${L('纯音乐', 'Instrumental')}</span>`;
        if (t.lyricStatus === 'ready') {
          if (t.hasTranslation) return `<span class="source-pill ok">${L('双语就绪', 'Bilingual')}</span>`;
          if (langMatchesTarget(t.language, state.targetLanguage)) return `<span class="source-pill ok">${L('已有歌词', 'Ready')}</span>`;
          return `<span class="source-pill">${L('仅原词', 'No Trans')}</span>`;
        }
        if (t.lyricStatus === 'missing') return `<span class="source-pill warn">${L('缺歌词', 'Missing')}</span>`;
        return `<span class="source-pill">${L('待核验', 'Unverified')}</span>`;
      },
    },
    {
      id: 'updatedAt',
      label: () => L('歌词更新', 'Lyrics Updated'),
      width: 136,
      minWidth: 96,
      align: 'right',
      render: (t) => esc(formatDateTime(t.lyricUpdatedAt)),
    },
  ]);

  function renderLyricsBody() {
    const box = document.getElementById('enrich-content');
    if (!box) return;
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;
    const allPageChecked = rows.length > 0 && rows.every((r) => state.selectedIds.has(r.id));
    const checkAllHtml = `<input type="checkbox" id="lyr-check-all" ${allPageChecked ? 'checked' : ''} />`;

    preserveTableScroll(box, () => {
      box.innerHTML = `
      ${!state.d1Direct ? `<div class="notice-banner" style="margin-bottom:10px"><div class="track-sub">${L('关联 Cloudflare D1 后可 0 Worker 额度毫秒级统计全库缺口；当前仍可直接勾选任意曲目执行一条龙补齐、重刮换词与深度思考翻译。', 'Link Cloudflare D1 for instant zero-Worker-cost gap counts; you can still select tracks to run Auto Enrich, Re-scrape, and Deep Thinking Translation.')}</div></div>` : ''}
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="cat-lyrics-table">
          ${lyricsCols.renderColGroup({ hasCheck: true, actionWidth: 48 })}
          <thead>${lyricsCols.renderHeaderCells({ checkAllHtml, actionWidth: 48 })}</thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              return `
                <tr data-lid="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="lyr-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  ${lyricsCols.renderRowCells(t)}
                  <td class="sticky-col"><button type="button" class="icon-btn icon-btn-row open-lwb-btn" data-id="${esc(t.id)}" title="${esc(L('打开歌词工作台', 'Open Lyrics Workbench'))}" aria-label="${esc(L(`歌词工作台 · ${t.title}`, `Lyrics Workbench · ${t.title}`))}">${ICONS.lyrics}</button></td>
                </tr>`;
            }).join('') : `<tr><td colspan="${lyricsCols.totalColSpan({ hasCheck: true, hasAction: true })}" class="empty-state">${L('当前筛选下暂无曲目', 'No tracks match the current filter')}</td></tr>`}
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="track-sub">${L(`当前筛选共 ${state.total} 首`, `${state.total} tracks matched`)}</span>
        <div class="pagination-controls">
          <button type="button" id="lyr-prev" class="btn btn-sm" ${state.page === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.page + 1} / ${Math.max(1, Math.ceil((state.total || 0) / state.pageSize))} 页`, `Page ${state.page + 1} / ${Math.max(1, Math.ceil((state.total || 0) / state.pageSize))}`)}</span>
          <button type="button" id="lyr-next" class="btn btn-sm" ${state.hasNext ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>
      </div>

      ${selectedCount ? `
        <div class="batch-bar">
          <span>${L(`已选择 <strong>${selectedCount}</strong> 首曲目`, `<strong>${selectedCount}</strong> tracks selected`)}</span>
          <div class="row-actions flex-wrap">
            <button type="button" id="lyr-clear-sel" class="btn btn-sm">${L('取消选择', 'Clear')}</button>
            <button type="button" id="lyr-batch-lang" class="btn btn-sm">${L('AI 判语种', 'AI Language')}</button>
            <button type="button" id="lyr-batch-loudness" class="btn btn-sm">${L('补响度', 'Loudness')}</button>
            <button type="button" id="lyr-batch-rescrape" class="btn btn-sm">${state.status === 'ready' ? L('重刮换词', 'Re-scrape') : L('刮削歌词', 'Scrape Lyrics')}</button>
            <button type="button" id="lyr-batch-retranslate" class="btn btn-sm">${state.status === 'ready' ? L('AI 重新翻译', 'AI Re-translate') : L('AI 翻译', 'AI Translate')}</button>
            <button type="button" id="lyr-batch-pipeline" class="btn btn-primary btn-sm">${L('一条龙补齐', 'Auto Enrich')}</button>
          </div>
        </div>` : ''}
    `;
    });

    const setTrackSelected = (track, checked) => {
      if (!track) return;
      if (checked) {
        state.selectedIds.add(track.id);
        state.selectedTrackMap.set(track.id, track);
      } else {
        state.selectedIds.delete(track.id);
        state.selectedTrackMap.delete(track.id);
      }
    };
    document.getElementById('lyr-check-all')?.addEventListener('change', (e) => {
      rows.forEach((r) => setTrackSelected(r, e.target.checked));
      renderLyricsBody();
    });
    document.getElementById('lyr-clear-sel')?.addEventListener('click', () => {
      state.selectedIds.clear();
      state.selectedTrackMap.clear();
      renderLyricsBody();
    });
    const chosenItems = () => getSelectedItems();
    document.getElementById('lyr-batch-lang')?.addEventListener('click', (e) => withBusy(e.currentTarget, () => runEnrichPipeline(chosenItems(), {
      steps: { language: true },
    }), L('提交中…', 'Starting…')));
    document.getElementById('lyr-batch-loudness')?.addEventListener('click', (e) => withBusy(e.currentTarget, () => runEnrichPipeline(chosenItems(), {
      steps: { loudness: true },
    }), L('提交中…', 'Starting…')));
    document.getElementById('lyr-batch-rescrape')?.addEventListener('click', (e) => withBusy(e.currentTarget, () => runEnrichPipeline(chosenItems(), {
      steps: { lyrics: true },
      force: { lyrics: state.status === 'ready' },
    }), L('提交中…', 'Starting…')));
    document.getElementById('lyr-batch-retranslate')?.addEventListener('click', (e) => withBusy(e.currentTarget, () => runEnrichPipeline(chosenItems(), {
      steps: { translate: true },
      force: { translate: state.status === 'ready' },
    }), L('提交中…', 'Starting…')));
    document.getElementById('lyr-batch-pipeline')?.addEventListener('click', () => openPipelineDialog(chosenItems()));

    box.querySelectorAll('.lyr-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = state.tracks.find((x) => x.id === cb.dataset.id);
      setTrackSelected(t || { id: cb.dataset.id }, cb.checked);
      renderLyricsBody();
    }));
    box.querySelectorAll('tbody tr[data-lid]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.lid;
      const t = state.tracks.find((x) => x.id === id);
      setTrackSelected(t || { id }, !state.selectedIds.has(id));
      renderLyricsBody();
    }));
    box.querySelectorAll('[data-lyr-play]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const t = state.tracks.find((x) => x.id === el.dataset.lyrPlay);
        if (t) app.playRemoteTrack(t);
      });
    });
    box.querySelectorAll('.open-lwb-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = state.tracks.find((x) => x.id === btn.dataset.id);
      if (t) openLyricWorkbenchDialog(t);
    }));
    lyricsCols.bindResize(document.getElementById('cat-lyrics-table'));
    document.getElementById('lyr-prev')?.addEventListener('click', () => {
      if (state.page > 0) { state.page -= 1; loadLyrics({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('lyr-next')?.addEventListener('click', () => {
      if (state.hasNext) { state.page += 1; loadLyrics({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error')); }
    });
  }

  return {
    reset() {
      state.tracks = [];
      state.loaded = false;
      state.source = 'all';
      state.status = 'all';
      state.q = '';
      state.page = 0;
      state.selectedIds.clear();
      state.selectedTrackMap.clear();
    },
    showLyrics,
    loadLyrics,
  };
}
