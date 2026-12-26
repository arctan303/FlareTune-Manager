import {
  api, confirmDialog, coverSrc, coverThumbHtml, esc, formatDateTime,
  formatDuration, langLabel, lyricSourceLabel, sourceBadgeHtml, sourceLabel, toast,
} from './api.js';
import { L } from './i18n.js';
import { createTableColumns } from './table-columns.js';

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
    if (missBtn && state.stats.missingCount != null) missBtn.textContent = L(`缺歌词 (${state.stats.missingCount})`, `Missing (${state.stats.missingCount})`);
    if (readyBtn && state.stats.readyCount != null) readyBtn.textContent = L(`已有歌词 (${state.stats.readyCount})`, `Ready (${state.stats.readyCount})`);
    if (allBtn && state.stats.totalEligible) allBtn.textContent = L(`全部 (${state.stats.totalEligible})`, `All (${state.stats.totalEligible})`);
  }

  async function showLyrics({ forceReload = false } = {}) {
    renderLyricsShell();
    if (!state.loaded || forceReload) {
      const box = document.getElementById('lyrics-content');
      if (box) box.innerHTML = `<div class="empty-state">${L('正在扫描曲库歌词状态…', 'Scanning catalog lyrics status…')}</div>`;
      await loadLyrics({ keepSelection: !forceReload });
    } else {
      updateStatusButtons();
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
      const canShift = hasLines && Boolean(etag) && data?.lyrics?.syncMode !== 'none';

      app.openDialog(L(`歌词工作台 · ${track.title}`, `Lyrics Workbench · ${track.title}`), `
        ${data?.error ? `<div class="form-error">${L('读取歌词工作台失败：', 'Failed to load Lyrics Workbench: ')}${esc(data.error)}</div>` : ''}
        <div class="dialog-entity-head">
          ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-lwb-play', title: L('点击试听', 'Click to preview') })}
          <div style="min-width:0;flex:1">
            <div class="track-title">${esc(track.title)} ${sourceBadgeHtml(track.source)}</div>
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
          <div class="modal-section-title">${L('自定义关键词搜索多源候选', 'Search Multi-source Candidates')}</div>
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
        btn.disabled = true;
        btn.textContent = L('AI 翻译中…', 'Translating…');
        try {
          const res = await api(`/api/lyrics/track/${encodeURIComponent(track.id)}/translate`, {
            method: 'POST',
            body: { ...version, lines },
          });
          toast(res.mode === 'local-ai'
            ? L('已通过本机 AI 完成歌词翻译并保存。', 'Lyrics translated and saved via local AI.')
            : L('已通过实例 AI 完成翻译。', 'Lyrics translated via instance AI.'));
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
          const list = res.candidates || [];
          if (!list.length) {
            candBox.innerHTML = `<div class="track-sub">${L('未找到匹配候选，可尝试精简歌名或歌手后重试。', 'No matching candidates found. Try simplifying the title or artist.')}</div>`;
          } else {
            candBox.innerHTML = list.slice(0, 6).map((c, idx) => {
              const matchedTitle = c.matchedTitle || searchTitle;
              const matchedDuration = Number(c.matchedDuration);
              const meta = [
                c.matchedArtist || '',
                c.matchedAlbum || '',
                Number.isFinite(matchedDuration) && matchedDuration > 0 ? formatDuration(matchedDuration) : '',
                c.versionMismatch ? L('版本差异', 'Version mismatch') : '',
              ].filter(Boolean).join(' · ');
              return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(matchedTitle)}</strong> <span class="source-pill">${esc(lyricSourceLabel(c.source))}</span></div>
                  <div class="track-sub">${esc(meta || L('点击应用拉取完整歌词', 'Click Apply to fetch full lyrics'))}</div>
                </div>
                <button type="button" class="btn btn-sm lwb-apply-cand" data-cidx="${idx}">${L('应用', 'Apply')}</button>
              </div>
            `;
            }).join('');
            candBox.querySelectorAll('.lwb-apply-cand').forEach((abtn) => abtn.addEventListener('click', async () => {
              const cand = list[Number(abtn.dataset.cidx)];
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

  async function triggerBatchScrape(items, autoTranslate) {
    if (!items.length) return toast(L('请先选择要刮削歌词的曲目。', 'Select tracks to scrape lyrics for first.'), 'error');
    try {
      await api('/api/lyrics/batch-scrape', { method: 'POST', body: { items, autoTranslate } });
      toast(L(`已启动批量刮削任务（${items.length} 首），可在左下角任务队列查看进度。`, `Batch lyrics scrape started (${items.length} tracks). Check Task Queue for progress.`));
      app.refreshTasks();
    } catch (err) { toast(err.message, 'error'); }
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

  function renderLyricsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('lyrics', `
        <button type="button" id="lyr-refresh-btn" class="btn btn-sm">${L('刷新', 'Refresh')}</button>
        <button type="button" id="lyr-scrape-page-btn" class="btn btn-primary btn-sm">${L('批量刮削本页缺词', 'Scrape Missing on Page')}</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="lyr-search" class="search-input search-input-full" type="search" placeholder="${esc(L('搜索歌名、歌手、专辑...', 'Search title, artist, album...'))}" value="${esc(state.q)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="${esc(L('歌词状态', 'Lyrics status'))}">
            <button type="button" class="seg-btn ${state.status === 'missing' ? 'active' : ''}" data-lstat="missing">${L('缺歌词', 'Missing')}</button>
            <button type="button" class="seg-btn ${state.status === 'ready' ? 'active' : ''}" data-lstat="ready">${L('已有歌词', 'Ready')}</button>
            <button type="button" class="seg-btn ${state.status === 'all' ? 'active' : ''}" data-lstat="all">${L('全部', 'All')}</button>
          </div>
          <div class="segmented" role="tablist" aria-label="${esc(L('来源筛选', 'Filter by source'))}">
            <button type="button" class="seg-btn ${state.source === 'all' ? 'active' : ''}" data-lsrc="all">${L('全部来源', 'All Sources')}</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.source === s.id ? 'active' : ''}" data-lsrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? L('（已停用）', ' (Disabled)') : ''}</button>`).join('')}
          </div>
          <button type="button" id="lyr-cols-btn" class="btn btn-sm" style="margin-left:auto">${L('列设置', 'Columns')}</button>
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
    document.getElementById('lyr-cols-btn')?.addEventListener('click', () => lyricsCols.openConfigDialog(app, renderLyricsBody));
    document.getElementById('lyr-scrape-page-btn')?.addEventListener('click', () => {
      const targets = state.tracks.filter((t) => t.lyricStatus !== 'ready');
      triggerBatchScrape(targets.length ? targets : state.tracks, false);
    });
  }

  const lyricsCols = createTableColumns('catalog-lyrics', [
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
      width: 78,
      minWidth: 60,
      render: (t) => sourceBadgeHtml(t.source),
    },
    {
      id: 'language',
      label: () => L('语种', 'Language'),
      width: 76,
      minWidth: 56,
      render: (t) => esc(langLabel(t.language)),
    },
    {
      id: 'status',
      label: () => L('歌词状态', 'Lyrics Status'),
      width: 96,
      minWidth: 72,
      render: (t) => (t.lyricStatus === 'ready'
        ? `<span class="source-pill ok">${L('已有歌词', 'Ready')}</span>`
        : (t.lyricStatus === 'missing' ? `<span class="source-pill warn">${L('缺歌词', 'Missing')}</span>` : `<span class="source-pill">${L('待核验', 'Unverified')}</span>`)),
    },
    {
      id: 'updatedAt',
      label: () => L('更新时间', 'Updated'),
      width: 140,
      minWidth: 100,
      align: 'right',
      render: (t) => esc(formatDateTime(t.lyricUpdatedAt)),
    },
  ]);

  function renderLyricsBody() {
    const box = document.getElementById('lyrics-content');
    if (!box) return;
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;
    const checkAllHtml = `<input type="checkbox" id="lyr-check-all" ${rows.length && selectedCount === rows.length ? 'checked' : ''} />`;

    box.innerHTML = `
      ${!state.d1Direct ? `<div class="notice-banner"><div class="track-sub">${L('配置 Cloudflare 凭据与 D1 绑定后可毫秒级精准筛选全库缺词曲目；当前为通用模式，仍可直接批量刮削与编辑。', 'Configure Cloudflare credentials and D1 binding for instant catalog-wide missing-lyrics filtering; standard mode still supports batch scraping and editing.')}</div></div>` : ''}
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="cat-lyrics-table">
          ${lyricsCols.renderColGroup({ hasCheck: true, actionWidth: 102 })}
          <thead>${lyricsCols.renderHeaderCells({ checkAllHtml, actionWidth: 102 })}</thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              return `
                <tr data-lid="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="lyr-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  ${lyricsCols.renderRowCells(t)}
                  <td class="sticky-col"><button type="button" class="btn btn-sm open-lwb-btn" data-id="${esc(t.id)}">${L('歌词工作台', 'Workbench')}</button></td>
                </tr>`;
            }).join('') : `<tr><td colspan="${lyricsCols.totalColSpan({ hasCheck: true, hasAction: true })}" class="empty-state">${L('当前筛选下暂无曲目', 'No tracks match the current filter')}</td></tr>`}
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="track-sub">${L(`当前筛选共 ${state.total} 首 · 已排除纯音乐`, `${state.total} tracks matched · Instrumentals excluded`)}</span>
        <div class="pagination-controls">
          <button type="button" id="lyr-prev" class="btn btn-sm" ${state.page === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.page + 1} / ${Math.max(1, Math.ceil((state.total || 0) / state.pageSize))} 页`, `Page ${state.page + 1} / ${Math.max(1, Math.ceil((state.total || 0) / state.pageSize))}`)}</span>
          <button type="button" id="lyr-next" class="btn btn-sm" ${state.hasNext ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>
      </div>

      ${selectedCount ? `
        <div class="batch-bar">
          <span>${L(`已选择 <strong>${selectedCount}</strong> 首曲目`, `<strong>${selectedCount}</strong> tracks selected`)}</span>
          <div class="row-actions">
            <button type="button" id="lyr-clear-sel" class="btn btn-sm">${L('取消选择', 'Clear')}</button>
            <button type="button" id="lyr-batch-scrape" class="btn btn-sm">${L('批量刮削歌词', 'Batch Scrape')}</button>
            <button type="button" id="lyr-batch-scrape-ai" class="btn btn-primary btn-sm">${L('刮削 + 本机 AI 翻译', 'Scrape + Local AI Translate')}</button>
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
    lyricsCols.bindResize(document.getElementById('cat-lyrics-table'));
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
