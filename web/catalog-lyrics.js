import {
  api, coverSrc, coverThumbHtml, esc, formatDateTime,
  formatDuration, langLabel, lyricSourceLabel, sourceBadgeHtml, sourceLabel, toast,
} from './api.js';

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

export function createLyricsCatalogView(app, renderCatalogTabs) {
  const state = {
    status: 'missing',
    source: 'all',
    q: '',
    page: 0,
    pageSize: 50,
    tracks: [],
    total: 0,
    hasNext: false,
    loaded: false,
    d1Direct: false,
    stats: { totalEligible: 0, missingCount: null, readyCount: null },
    selectedIds: new Set(),
  };

  async function loadLyrics({ resetPage = false, keepSelection = false } = {}) {
    if (resetPage) state.page = 0;
    const offset = state.page * state.pageSize;
    const params = new URLSearchParams({
      status: state.status,
      source: state.source,
      offset: String(offset),
      limit: String(state.pageSize),
    });
    if (state.q.trim()) params.set('q', state.q.trim());
    const data = await api(`/api/lyrics/tracks?${params.toString()}`);
    state.tracks = data.tracks || [];
    state.total = data.total ?? state.tracks.length;
    state.hasNext = Boolean(data.hasNext);
    state.d1Direct = Boolean(data.d1Direct);
    state.stats = data.stats || state.stats;
    state.loaded = true;
    if (!keepSelection) state.selectedIds.clear();

    updateStatusButtons();
    if (document.getElementById('lyrics-content')) renderLyricsBody();
    else renderLyricsShell();
  }

  function updateStatusButtons() {
    const missBtn = document.querySelector('[data-lstat="missing"]');
    const readyBtn = document.querySelector('[data-lstat="ready"]');
    const allBtn = document.querySelector('[data-lstat="all"]');
    if (missBtn && state.stats.missingCount != null) missBtn.textContent = `缺歌词 (${state.stats.missingCount})`;
    if (readyBtn && state.stats.readyCount != null) readyBtn.textContent = `已有歌词 (${state.stats.readyCount})`;
    if (allBtn && state.stats.totalEligible) allBtn.textContent = `全部 (${state.stats.totalEligible})`;
  }

  async function showLyrics({ forceReload = false } = {}) {
    renderLyricsShell();
    if (!state.loaded || forceReload) {
      const box = document.getElementById('lyrics-content');
      if (box) box.innerHTML = '<div class="empty-state">正在扫描曲库歌词状态…</div>';
      await loadLyrics({ keepSelection: !forceReload });
    } else {
      updateStatusButtons();
      renderLyricsBody();
    }
  }

  async function openLyricWorkbenchDialog(track) {
    app.openDialog(`歌词工作台 · ${track.title}`, '<div class="empty-state">正在读取当前歌词…</div>');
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
      const canShift = hasLines && Boolean(etag) && data?.lyrics?.syncMode !== 'none';

      app.openDialog(`歌词工作台 · ${track.title}`, `
        ${data?.error ? `<div class="form-error">读取歌词工作台失败：${esc(data.error)}</div>` : ''}
        <div class="dialog-entity-head">
          ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-lwb-play', title: '点击试听' })}
          <div style="min-width:0;flex:1">
            <div class="track-title">${esc(track.title)} ${sourceBadgeHtml(track.source)}</div>
            <div class="track-sub">${esc(track.artist || '未知歌手')} · 语种：${esc(langLabel(track.language))} · ${hasLines ? `共 ${lines.length} 行${hasTrans ? '（含译文）' : ''}` : '暂无歌词'}</div>
          </div>
        </div>

        <div class="row-actions" style="flex-wrap:wrap">
          <button type="button" id="lwb-rescrape" class="btn btn-primary btn-sm">自动重新刮削</button>
          <button type="button" id="lwb-translate" class="btn btn-sm" ${hasLines ? '' : 'disabled'}>AI 翻译歌词</button>
          <button type="button" id="lwb-shift-minus" class="btn btn-sm" ${canShift ? '' : 'disabled'}>提前 0.5s</button>
          <button type="button" id="lwb-shift-plus" class="btn btn-sm" ${canShift ? '' : 'disabled'}>延后 0.5s</button>
          ${hasLines ? '<button type="button" id="lwb-clear" class="btn btn-danger btn-sm" style="margin-left:auto">清空歌词</button>' : ''}
        </div>

        <div class="modal-section">
          <div class="modal-section-title">自定义关键词搜索多源候选</div>
          <div class="toolbar-row">
            <input id="lwb-q-title" class="search-input" style="min-width:120px" placeholder="歌名" value="${esc(track.title)}" />
            <input id="lwb-q-artist" class="search-input" style="min-width:120px" placeholder="歌手" value="${esc(track.artist || '')}" />
            <button type="button" id="lwb-cand-btn" class="btn btn-sm">搜索候选</button>
          </div>
          <div id="lwb-cand-box" class="form-stack" style="gap:6px"></div>
        </div>

        <form id="lwb-save-form" class="form-stack">
          <label class="field">
            <span>LRC 歌词内容（支持直接粘贴或修改后保存）</span>
            <textarea name="lrc" id="lwb-lrc-text" style="min-height:170px" placeholder="[00:00.00] 在此粘贴 LRC 歌词文本…">${esc(lrcText)}</textarea>
          </label>
          <div class="form-actions">
            <button type="button" id="lwb-close" class="btn">关闭</button>
            <button type="submit" class="btn btn-primary">保存歌词</button>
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
        btn.textContent = '刮削中…';
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/rescrape`, { method: 'POST', body: version });
          toast('重新刮削成功！');
          await refreshModal();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = '自动重新刮削';
        }
      });

      document.getElementById('lwb-translate')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'AI 翻译中…';
        try {
          const res = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/translate`, {
            method: 'POST',
            body: { ...version, lines },
          });
          toast(res.mode === 'local-ai' ? '已通过本机 AI 完成歌词翻译并保存。' : '已通过实例 AI 完成翻译。');
          await refreshModal();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'AI 翻译歌词';
        }
      });

      const shiftTimeline = async (deltaMs) => {
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { deltaMs, etag },
          });
          toast(`时间轴已调整 ${deltaMs > 0 ? `+${deltaMs}` : deltaMs}ms。`);
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      };
      document.getElementById('lwb-shift-minus')?.addEventListener('click', () => shiftTimeline(-500));
      document.getElementById('lwb-shift-plus')?.addEventListener('click', () => shiftTimeline(500));

      document.getElementById('lwb-clear')?.addEventListener('click', async () => {
        if (!confirm('确定清空该曲目的已发布歌词？')) return;
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { reset: true, ...version },
          });
          toast('已清空歌词。');
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      });

      document.getElementById('lwb-cand-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const candBox = document.getElementById('lwb-cand-box');
        const searchTitle = document.getElementById('lwb-q-title')?.value?.trim() || track.title;
        const searchArtist = document.getElementById('lwb-q-artist')?.value?.trim() || '';
        btn.disabled = true;
        candBox.innerHTML = '<div class="track-sub">正在搜索多源歌词候选…</div>';
        try {
          const res = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/candidates`, {
            method: 'POST',
            body: { title: searchTitle, artist: searchArtist },
          });
          const list = res.candidates || [];
          if (!list.length) {
            candBox.innerHTML = '<div class="track-sub">未找到匹配候选，可尝试精简歌名或歌手后重试。</div>';
          } else {
            candBox.innerHTML = list.slice(0, 6).map((c, idx) => {
              const matchedTitle = c.matchedTitle || searchTitle;
              const matchedDuration = Number(c.matchedDuration);
              const meta = [
                c.matchedArtist || '',
                c.matchedAlbum || '',
                Number.isFinite(matchedDuration) && matchedDuration > 0 ? formatDuration(matchedDuration) : '',
                c.versionMismatch ? '版本差异' : '',
              ].filter(Boolean).join(' · ');
              return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(matchedTitle)}</strong> <span class="source-pill">${esc(lyricSourceLabel(c.source))}</span></div>
                  <div class="track-sub">${esc(meta || '点击应用拉取完整歌词')}</div>
                </div>
                <button type="button" class="btn btn-sm lwb-apply-cand" data-cidx="${idx}">应用</button>
              </div>
            `;
            }).join('');
            candBox.querySelectorAll('.lwb-apply-cand').forEach((abtn) => abtn.addEventListener('click', async () => {
              const cand = list[Number(abtn.dataset.cidx)];
              abtn.disabled = true;
              abtn.textContent = '应用中…';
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
                toast('已应用所选候选歌词。');
                await refreshModal();
              } catch (err) {
                toast(err.message, 'error');
                abtn.disabled = false;
                abtn.textContent = '应用';
              }
            }));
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
        if (!lrc) return toast('歌词内容不能为空。', 'error');
        try {
          await api(`/api/lyrics/track/${encodeURIComponent(track.id)}`, {
            method: 'PUT',
            body: { lrc, ...version },
          });
          toast('歌词已保存发布。');
          await refreshModal();
        } catch (err) { toast(err.message, 'error'); }
      });
    };

    renderModal(ws);
  }

  async function triggerBatchScrape(items, autoTranslate) {
    if (!items.length) return toast('请先选择要刮削歌词的曲目。', 'error');
    try {
      await api('/api/lyrics/batch-scrape', { method: 'POST', body: { items, autoTranslate } });
      toast(`已启动批量刮削任务（${items.length} 首），可在左下角任务队列查看进度。`);
      app.refreshTasks();
    } catch (err) { toast(err.message, 'error'); }
  }

  function getSources() {
    const list = app.getState().sources || [];
    if (list.length) return list;
    return [
      { id: 'local', label: '本地源', enabled: true },
      { id: 'youtube', label: 'YouTube Music', enabled: true },
      { id: 'kugou', label: '酷狗音乐', enabled: true },
    ];
  }

  function renderLyricsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('lyrics', `
        <button type="button" id="lyr-refresh-btn" class="btn btn-sm">刷新</button>
        <button type="button" id="lyr-scrape-page-btn" class="btn btn-primary btn-sm">批量刮削本页缺词</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="lyr-search" class="search-input search-input-full" type="search" placeholder="搜索歌名、歌手、专辑..." value="${esc(state.q)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="歌词状态">
            <button type="button" class="seg-btn ${state.status === 'missing' ? 'active' : ''}" data-lstat="missing">缺歌词</button>
            <button type="button" class="seg-btn ${state.status === 'ready' ? 'active' : ''}" data-lstat="ready">已有歌词</button>
            <button type="button" class="seg-btn ${state.status === 'all' ? 'active' : ''}" data-lstat="all">全部</button>
          </div>
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.source === 'all' ? 'active' : ''}" data-lsrc="all">全部来源</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.source === s.id ? 'active' : ''}" data-lsrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
          </div>
        </div>
      </div>
      <div id="lyrics-content"></div>
    `;

    let timer;
    document.getElementById('lyr-search')?.addEventListener('input', (e) => {
      state.q = e.target.value;
      clearTimeout(timer);
      timer = setTimeout(() => loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-lstat]').forEach((btn) => btn.addEventListener('click', () => {
      state.status = btn.dataset.lstat;
      main.querySelectorAll('[data-lstat]').forEach((b) => b.classList.toggle('active', b === btn));
      loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    main.querySelectorAll('[data-lsrc]').forEach((btn) => btn.addEventListener('click', () => {
      state.source = btn.dataset.lsrc;
      main.querySelectorAll('[data-lsrc]').forEach((b) => b.classList.toggle('active', b === btn));
      loadLyrics({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('lyr-refresh-btn')?.addEventListener('click', () => {
      loadLyrics({ keepSelection: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('lyr-scrape-page-btn')?.addEventListener('click', () => {
      const targets = state.tracks.filter((t) => t.lyricStatus !== 'ready');
      triggerBatchScrape(targets.length ? targets : state.tracks, false);
    });
  }

  function renderLyricsBody() {
    const box = document.getElementById('lyrics-content');
    if (!box) return;
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;

    box.innerHTML = `
      ${!state.d1Direct ? '<div class="notice-banner"><div class="track-sub">配置 Cloudflare 凭据与 D1 绑定后可毫秒级精准筛选全库缺词曲目；当前为通用模式，仍可直接批量刮削与编辑。</div></div>' : ''}
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:34px"><input type="checkbox" id="lyr-check-all" ${rows.length && selectedCount === rows.length ? 'checked' : ''} /></th>
              <th>曲目（点击封面试听）</th>
              <th>来源</th>
              <th>语种</th>
              <th>歌词状态</th>
              <th class="num-cell">更新时间</th>
              <th style="width:96px"></th>
            </tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              const badge = t.lyricStatus === 'ready'
                ? '<span class="source-pill ok">已有歌词</span>'
                : (t.lyricStatus === 'missing' ? '<span class="source-pill warn">缺歌词</span>' : '<span class="source-pill">待核验</span>');
              return `
                <tr data-lid="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="lyr-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-lyr-play' })}
                      <div style="min-width:0">
                        <div class="track-title">${esc(t.title)}</div>
                        <div class="track-sub">${esc(t.artist || '未知歌手')}${t.album ? ` · ${esc(t.album)}` : ''}</div>
                      </div>
                    </div>
                  </td>
                  <td>${sourceBadgeHtml(t.source)}</td>
                  <td>${esc(langLabel(t.language))}</td>
                  <td>${badge}</td>
                  <td class="num-cell">${esc(formatDateTime(t.lyricUpdatedAt))}</td>
                  <td><button type="button" class="btn btn-sm open-lwb-btn" data-id="${esc(t.id)}">歌词工作台</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="7" class="empty-state">当前筛选下暂无曲目</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="track-sub">当前筛选共 ${state.total} 首 · 已排除纯音乐</span>
        <div class="pagination-controls">
          <button type="button" id="lyr-prev" class="btn btn-sm" ${state.page === 0 ? 'disabled' : ''}>上一页</button>
          <span class="page-indicator">第 ${state.page + 1} / ${Math.max(1, Math.ceil((state.total || 0) / state.pageSize))} 页</span>
          <button type="button" id="lyr-next" class="btn btn-sm" ${state.hasNext ? '' : 'disabled'}>下一页</button>
        </div>
      </div>

      ${selectedCount ? `
        <div class="batch-bar">
          <span>已选择 <strong>${selectedCount}</strong> 首曲目</span>
          <div class="row-actions">
            <button type="button" id="lyr-clear-sel" class="btn btn-sm">取消选择</button>
            <button type="button" id="lyr-batch-scrape" class="btn btn-sm">批量刮削歌词</button>
            <button type="button" id="lyr-batch-scrape-ai" class="btn btn-primary btn-sm">刮削 + 本机 AI 翻译</button>
          </div>
        </div>` : ''}
    `;

    document.getElementById('lyr-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) rows.forEach((r) => state.selectedIds.add(r.id));
      else state.selectedIds.clear();
      renderLyricsBody();
    });
    document.getElementById('lyr-clear-sel')?.addEventListener('click', () => {
      state.selectedIds.clear();
      renderLyricsBody();
    });
    const chosenItems = () => state.tracks.filter((t) => state.selectedIds.has(t.id));
    document.getElementById('lyr-batch-scrape')?.addEventListener('click', () => triggerBatchScrape(chosenItems(), false));
    document.getElementById('lyr-batch-scrape-ai')?.addEventListener('click', () => triggerBatchScrape(chosenItems(), true));

    box.querySelectorAll('.lyr-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedIds.add(cb.dataset.id);
      else state.selectedIds.delete(cb.dataset.id);
      renderLyricsBody();
    }));
    box.querySelectorAll('tbody tr[data-lid]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.lid;
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else state.selectedIds.add(id);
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
    document.getElementById('lyr-prev')?.addEventListener('click', () => {
      if (state.page > 0) { state.page -= 1; loadLyrics().catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('lyr-next')?.addEventListener('click', () => {
      if (state.hasNext) { state.page += 1; loadLyrics().catch((err) => toast(err.message, 'error')); }
    });
  }

  return {
    reset() {
      state.tracks = [];
      state.loaded = false;
      state.source = 'all';
      state.status = 'missing';
      state.q = '';
      state.page = 0;
      state.selectedIds.clear();
    },
    showLyrics,
    loadLyrics,
  };
}
