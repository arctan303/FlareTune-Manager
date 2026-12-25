import {
  LANG_OPTIONS, api, apiUpload, availabilityLabel, coverSrc, coverThumbHtml, esc,
  formatDuration, langLabel, sourceBadgeHtml, sourceLabel, toast,
} from './api.js';
import { openAiLanguageTaggerDialog } from './ai-tagger.js';
import { createEntityCatalogViews } from './catalog-entities.js';
import { createLyricsCatalogView } from './catalog-lyrics.js';
import { mountCoverField, mountMultiArtistPicker, mountSingleEntityPicker } from './catalog-pickers.js';
import { createIngestView } from './ingest.js';

function langSelectHtml(name, selected = '', includeKeep = false) {
  const opts = includeKeep ? [['__keep__', '保持原值'], ...LANG_OPTIONS] : LANG_OPTIONS;
  return `<select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}

function extractInitialArtists(track) {
  if (Array.isArray(track.artistCredits) && track.artistCredits.length) {
    return track.artistCredits
      .filter((c) => c && (c.id || c.artistId))
      .map((c) => ({ id: c.id || c.artistId, name: c.displayName || c.name || c.id || c.artistId }));
  }
  if (Array.isArray(track.artists) && track.artists.length) {
    return track.artists
      .filter((a) => a && a.id)
      .map((a) => ({ id: a.id, name: a.displayName || a.name || a.id }));
  }
  if (track.artistId) {
    return [{ id: track.artistId, name: track.artist || track.artistId }];
  }
  return [];
}

export function createCatalogController(app) {
  const state = {
    catalogTab: 'tracks',
    source: 'all',
    q: '',
    language: '',
    missingLoudnessOnly: false,
    pageSize: 50,
    pageIndex: 0,
    cursorHistory: [''],
    nextCursor: null,
    tracks: [],
    tracksLoaded: false,
    total: 0,
    allTotal: null,
    selectedIds: new Set(),
    scannedPath: '',
    scannedFiles: [],
    ingestQ: '',
    ingestFilter: 'all',
    ingestPage: 0,
    ingestPageSize: 50,
    selectedLocalIds: new Set(),
    ffmpeg: { checked: false, available: false, version: '' },
  };

  async function ensureFfmpeg() {
    if (state.ffmpeg.checked) return state.ffmpeg;
    try {
      const res = await api('/api/loudness/check');
      state.ffmpeg = { checked: true, available: Boolean(res.available), version: res.version || '' };
    } catch {
      state.ffmpeg = { checked: true, available: false, version: '' };
    }
    return state.ffmpeg;
  }

  function getSources() {
    const list = app.getState().sources || [];
    if (list.length) return list;
    return [
      { id: 'local', label: '本地源', enabled: true },
      { id: 'youtube', label: 'YouTube Music', enabled: true },
    ];
  }

  function buildExportHref() {
    const params = new URLSearchParams({ source: state.source || 'all', format: 'csv' });
    if (state.q.trim()) params.set('q', state.q.trim());
    if (state.language) params.set('language', state.language);
    if (state.missingLoudnessOnly) params.set('missingLoudness', '1');
    return `/api/catalog/export?${params.toString()}`;
  }

  function renderCatalogTabs(activeTab, rightActionsHtml = '') {
    return `
      <div class="page-header">
        <h1>曲库管理</h1>
        <div class="row-actions">${rightActionsHtml}</div>
      </div>
      <div class="page-tabs" role="tablist">
        <button type="button" class="page-tab ${activeTab === 'tracks' ? 'active' : ''}" data-ctab="tracks">歌曲</button>
        <button type="button" class="page-tab ${activeTab === 'artists' ? 'active' : ''}" data-ctab="artists">歌手</button>
        <button type="button" class="page-tab ${activeTab === 'albums' ? 'active' : ''}" data-ctab="albums">专辑</button>
        <button type="button" class="page-tab ${activeTab === 'lyrics' ? 'active' : ''}" data-ctab="lyrics">歌词</button>
      </div>
    `;
  }

  function bindCatalogTabClicks() {
    document.querySelectorAll('[data-ctab]').forEach((btn) => btn.addEventListener('click', () => {
      switchCatalogTab(btn.dataset.ctab);
    }));
  }

  const entities = createEntityCatalogViews(app, (active, right) => {
    setTimeout(bindCatalogTabClicks, 0);
    return renderCatalogTabs(active, right);
  });

  const lyricsView = createLyricsCatalogView(app, (active, right) => {
    setTimeout(bindCatalogTabClicks, 0);
    return renderCatalogTabs(active, right);
  });

  async function switchCatalogTab(tab, { forceReload = false } = {}) {
    state.catalogTab = tab;
    app.setHash(tab === 'tracks' ? 'catalog' : `catalog/${tab}`);
    if (tab === 'tracks') await showTracks({ forceReload });
    else if (tab === 'artists') await entities.showArtists({ forceReload });
    else if (tab === 'albums') await entities.showAlbums({ forceReload });
    else if (tab === 'lyrics') await lyricsView.showLyrics({ forceReload });
  }

  async function loadTracks({ resetPage = false, keepSelection = false } = {}) {
    if (resetPage) {
      state.pageIndex = 0;
      state.cursorHistory = [''];
    }
    const cursor = state.cursorHistory[state.pageIndex] || '';
    const params = new URLSearchParams({ source: state.source, limit: String(state.pageSize) });
    if (state.q.trim()) params.set('q', state.q.trim());
    if (state.language) params.set('language', state.language);
    if (state.missingLoudnessOnly) params.set('missingLoudness', '1');
    if (cursor) params.set('cursor', cursor);
    const data = await api(`/api/catalog/tracks?${params.toString()}`);
    state.tracks = data.tracks || [];
    state.tracksLoaded = true;
    if (typeof data.total === 'number') {
      state.total = data.total;
      if (state.source === 'all' && !state.q.trim() && !state.language && !state.missingLoudnessOnly) {
        state.allTotal = data.total;
      }
    }
    state.nextCursor = data.nextCursor || null;
    if (state.nextCursor) state.cursorHistory[state.pageIndex + 1] = state.nextCursor;
    if (!keepSelection) state.selectedIds.clear();

    const allBtn = document.querySelector('[data-source="all"]');
    if (allBtn && state.allTotal != null) allBtn.textContent = `全部 (${state.allTotal})`;

    if (document.getElementById('cat-content')) renderTracksBody();
    else renderTracksShell();
  }

  async function showTracks({ forceReload = false } = {}) {
    renderTracksShell();
    if (!state.tracksLoaded || forceReload) {
      const box = document.getElementById('cat-content');
      if (box) box.innerHTML = '<div class="empty-state">正在加载曲目列表…</div>';
      await loadTracks({ keepSelection: !forceReload });
    } else {
      renderTracksBody();
    }
  }

  function openLoudnessBackfillDialog() {
    ensureFfmpeg().then((ff) => {
      app.openDialog('批量响度补算（EBU R128）', `
        <form id="loud-backfill-form" class="form-stack">
          <div class="readonly-box">
            本机 FFmpeg 状态：<strong>${ff.available ? `已就绪（${esc(ff.version || '可用')}）` : '未检测到，请先安装 FFmpeg 或设置 FLARETUNE_FFMPEG'}</strong>
          </div>
          <label class="field">
            <span>本次补算数量上限（仅处理缺少响度的本地曲目）</span>
            <select name="limit">
              <option value="50">50 首</option>
              <option value="100" selected>100 首</option>
              <option value="300">300 首</option>
              <option value="500">500 首</option>
            </select>
          </label>
          <div class="track-sub">任务将在后台运行，进度显示在左下角任务队列，完成后当前列表会自动刷新。</div>
          <div class="form-actions">
            <button type="button" id="loud-dlg-cancel" class="btn">取消</button>
            <button type="submit" class="btn btn-primary" ${ff.available ? '' : 'disabled'}>开始后台补算</button>
          </div>
        </form>
      `);
      document.getElementById('loud-dlg-cancel')?.addEventListener('click', app.closeDialog);
      document.getElementById('loud-backfill-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const limit = Number(new FormData(e.currentTarget).get('limit') || 100);
        try {
          await api('/api/loudness/backfill', { method: 'POST', body: { limit } });
          toast(`已启动响度补算任务（最多 ${limit} 首）。`);
          app.closeDialog();
          app.refreshTasks();
        } catch (err) { toast(err.message, 'error'); }
      });
    });
  }

  function openBatchEditDialog() {
    const ids = [...state.selectedIds];
    if (!ids.length) return;
    if (ids.length === 1) {
      const one = state.tracks.find((t) => t.id === ids[0]);
      if (one) return openSingleTrackDialog(one);
    }
    const items = ids.map((id) => state.tracks.find((t) => t.id === id)).filter(Boolean);
    const localCount = items.filter((t) => !t.source || t.source === 'local').length;
    const extCount = items.length - localCount;

    let batchArtists = null;
    let batchAlbum = null;

    app.openDialog(`批量编辑（已选 ${items.length} 首）`, `
      <form id="batch-edit-form" class="form-stack">
        <div class="readonly-box">已选：本地源 ${localCount} 首${extCount ? `，三方已入库 ${extCount} 首（均支持批量修改语种、歌手与专辑）` : ''}</div>
        <label class="field"><span>统一语种</span>${langSelectHtml('language', '__keep__', true)}</label>
        <div class="modal-section">
          <div class="modal-section-title">关联实体（留空不改）</div>
          <div class="field"><span>统一关联歌手</span><div id="batch-artist-picker"></div></div>
          <div class="field"><span>统一关联专辑</span><div id="batch-album-picker"></div></div>
        </div>
        <div class="form-actions" style="justify-content:space-between">
          <button type="button" id="batch-delete-btn" class="btn btn-danger">批量删除 / 移出</button>
          <div class="row-actions">
            <button type="button" id="batch-cancel-btn" class="btn">取消</button>
            <button type="submit" class="btn btn-primary">应用修改</button>
          </div>
        </div>
      </form>
    `);

    mountMultiArtistPicker(document.getElementById('batch-artist-picker'), {
      initialArtists: [],
      source: 'all',
      onChange: (list) => { batchArtists = list.length ? list : null; },
    });
    mountSingleEntityPicker(document.getElementById('batch-album-picker'), {
      kind: 'album',
      source: 'all',
      initial: null,
      placeholder: '搜索专辑（留空不改）…',
      onChange: (alb) => { batchAlbum = alb; },
    });

    document.getElementById('batch-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('batch-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const patch = {};
      if (fd.get('language') !== '__keep__') patch.language = fd.get('language');
      if (batchArtists?.length) patch.artistIds = batchArtists.map((a) => a.id);
      if (batchAlbum?.id) patch.albumId = batchAlbum.id;
      if (!Object.keys(patch).length) return toast('请至少选择一项要修改的内容。', 'error');
      const res = await api('/api/catalog/tracks/batch-update', { method: 'POST', body: { items, patch } });
      toast(`批量更新完成：成功 ${res.succeeded}${res.skipped ? `，跳过 ${res.skipped}` : ''}，失败 ${res.failed}`);
      app.closeDialog();
      await loadTracks();
    });
    document.getElementById('batch-delete-btn')?.addEventListener('click', async () => {
      if (!confirm(`确定删除/移出所选的 ${items.length} 首曲目？`)) return;
      const res = await api('/api/catalog/tracks/batch-delete', { method: 'POST', body: { items } });
      toast(`批量处理完成：成功 ${res.succeeded}，失败 ${res.failed}`);
      app.closeDialog();
      await loadTracks();
    });
  }

  async function openSingleTrackDialog(summaryOrId, onSaved) {
    const summaryTrack = typeof summaryOrId === 'string'
      ? (state.tracks.find((t) => t.id === summaryOrId) || { id: summaryOrId, title: '曲目' })
      : summaryOrId;

    app.openDialog('加载曲目详情…', '<div class="empty-state">正在读取最新曲目信息…</div>');
    let track = summaryTrack;
    try {
      const res = await api(`/api/catalog/tracks/${encodeURIComponent(summaryTrack.id)}`);
      if (res?.track) track = res.track;
    } catch (err) {
      if (typeof summaryOrId === 'string') {
        app.closeDialog();
        return toast(err.message, 'error');
      }
    }

    const isExternal = Boolean(track.source && track.source !== 'local');
    let coverPatch = { mode: 'keep', coverRef: null };
    let selectedArtists = extractInitialArtists(track);
    const initialArtistKey = selectedArtists.map((a) => a.id).join(',');
    let artistsTouched = false;
    let selectedAlbum = track.albumId ? { id: track.albumId, name: track.album || track.albumId } : null;
    const initialAlbumId = selectedAlbum?.id || null;
    let albumTouched = false;
    const gain = track.trackGainDb ?? track.loudness?.trackGainDb;

    app.openDialog(isExternal ? '编辑三方已入库曲目' : '编辑本地曲目', `
      <div class="dialog-entity-head" title="${esc(track.id)}">
        ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-dlg-play', title: '点击试听' })}
        <div style="min-width:0;flex:1">
          <div class="track-title">${esc(track.title)} ${sourceBadgeHtml(track.source)}</div>
          <div class="track-sub">${esc(track.artist || '未知歌手')}</div>
        </div>
      </div>
      <form id="single-edit-form" class="form-stack">
        <div class="field"><span>封面</span><div id="track-cover-field"></div></div>
        <label class="field"><span>歌名</span><input name="title" value="${esc(track.title)}" required /></label>
        <div class="field"><span>关联歌手（支持多歌手与排序）</span><div id="track-artist-picker"></div></div>
        <div class="field"><span>关联专辑</span><div id="track-album-picker"></div></div>
        ${isExternal ? `
          <div class="readonly-box" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span>已入库三方曲目支持修改歌名、歌手、专辑、语种与封面；跨源同名歌手可在「歌手」页归并。</span>
            <button type="button" id="dlg-go-artists" class="btn btn-sm">前往歌手页 →</button>
          </div>
          <label class="field"><span>语种</span>${langSelectHtml('language', track.language || '')}</label>
        ` : `
          <div class="form-row-2">
            <label class="field"><span>语种</span>${langSelectHtml('language', track.language || '')}</label>
            <label class="field"><span>时长（秒）</span><input name="duration" type="number" min="0" value="${esc(track.duration ?? '')}" /></label>
          </div>
          <div class="form-row-2">
            <label class="field"><span>轨号（Track）</span><input name="trackNumber" type="number" min="1" value="${esc(track.trackNumber ?? '')}" placeholder="可选" /></label>
            <label class="field"><span>碟号（Disc）</span><input name="discNumber" type="number" min="1" value="${esc(track.discNumber ?? '')}" placeholder="可选" /></label>
          </div>
          <div class="modal-section">
            <div class="modal-section-title">本地音频维护（当前响度：<strong id="dlg-loudness-val">${gain != null ? `${Number(gain).toFixed(1)} dB` : '未测算'}</strong>）</div>
            <div class="row-actions">
              <label class="btn btn-sm cover-upload-label">
                替换音频文件
                <input type="file" id="replace-audio-input" accept="audio/*,.mp3,.flac,.wav,.ogg,.m4a,.aac,.wma" class="hidden" />
              </label>
              <button type="button" id="single-loudness-btn" class="btn btn-sm">立即测算响度</button>
            </div>
          </div>
        `}
        <div class="form-actions" style="justify-content:space-between;margin-top:8px">
          <button type="button" id="single-delete-btn" class="btn btn-danger">${isExternal ? '移出曲库' : '删除曲目'}</button>
          <div class="row-actions">
            <button type="button" id="single-cancel-btn" class="btn">取消</button>
            <button type="submit" class="btn btn-primary">保存修改</button>
          </div>
        </div>
      </form>
    `, { size: 'lg' });

    mountCoverField(document.getElementById('track-cover-field'), {
      coverUrl: track.coverUrl || '',
      isLocal: !isExternal,
      customCover: Boolean(track.customCover),
      onChange: (p) => { coverPatch = p; },
    });

    document.getElementById('dlg-go-artists')?.addEventListener('click', () => {
      app.closeDialog();
      app.navigate('catalog', 'artists');
    });

    mountMultiArtistPicker(document.getElementById('track-artist-picker'), {
      initialArtists: selectedArtists,
      source: 'all',
      onChange: (list) => {
        selectedArtists = list;
        artistsTouched = list.map((a) => a.id).join(',') !== initialArtistKey;
      },
    });
    mountSingleEntityPicker(document.getElementById('track-album-picker'), {
      kind: 'album',
      source: 'all',
      initial: selectedAlbum,
      placeholder: '搜索专辑或输入新本地专辑名快建…',
      onChange: (alb) => {
        selectedAlbum = alb;
        albumTouched = (alb?.id || null) !== initialAlbumId;
      },
    });

    if (!isExternal) {
      document.getElementById('replace-audio-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (!confirm(`确定用「${file.name}」替换当前歌曲音频？\n歌曲 ID 与歌单引用将保留，旧 R2 文件不会立即删除。`)) return;
        try {
          toast('正在上传并替换音频…');
          const res = await apiUpload(`/api/catalog/tracks/${encodeURIComponent(track.id)}/replace-audio`, file, {
            'X-File-Name': encodeURIComponent(file.name),
            'X-Expected-Updated-At': track.updatedAt || '',
          });
          if (res.track) {
            track = res.track;
            const idx = state.tracks.findIndex((t) => t.id === track.id);
            if (idx >= 0) state.tracks[idx] = track;
            if (document.getElementById('cat-content')) renderTracksBody();
          }
          const lv = document.getElementById('dlg-loudness-val');
          if (lv) lv.textContent = '未测算（已替换音频）';
          toast('音频替换成功，旧响度已重置。');
          if (onSaved) onSaved();
        } catch (err) { toast(err.message, 'error'); }
      });
      document.getElementById('single-loudness-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '测算中…';
        try {
          const res = await api(`/api/loudness/track/${encodeURIComponent(track.id)}`, { method: 'POST', body: {} });
          const valText = `${Number(res.trackGainDb).toFixed(1)} dB`;
          const lv = document.getElementById('dlg-loudness-val');
          if (lv) lv.textContent = valText;
          const idx = state.tracks.findIndex((t) => t.id === track.id);
          if (idx >= 0) {
            state.tracks[idx] = { ...state.tracks[idx], trackGainDb: res.trackGainDb };
            if (document.getElementById('cat-content')) renderTracksBody();
          }
          toast(`响度已更新：${valText}`);
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = '立即测算响度';
        }
      });
    }

    document.getElementById('single-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.querySelector('[data-dlg-play]')?.addEventListener('click', () => app.playRemoteTrack(track));
    document.getElementById('single-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const body = {
        title: String(fd.get('title') || '').trim(),
        language: String(fd.get('language') || ''),
        expectedUpdatedAt: track.updatedAt,
      };
      if (coverPatch.mode === 'set') body.coverRef = coverPatch.coverRef;
      else if (coverPatch.mode === 'clear') body.coverRef = null;

      if (!isExternal) {
        body.artistIds = selectedArtists.map((a) => a.id);
        body.albumId = selectedAlbum ? selectedAlbum.id : null;
        const durRaw = String(fd.get('duration') || '').trim();
        if (durRaw !== '') body.duration = Number(durRaw);
        const trkRaw = String(fd.get('trackNumber') || '').trim();
        body.trackNumber = trkRaw ? Number(trkRaw) : null;
        const dscRaw = String(fd.get('discNumber') || '').trim();
        body.discNumber = dscRaw ? Number(dscRaw) : null;
      } else {
        if (artistsTouched) body.artistIds = selectedArtists.map((a) => a.id);
        if (albumTouched) body.albumId = selectedAlbum ? selectedAlbum.id : null;
      }
      try {
        const res = await api(`/api/catalog/tracks/${encodeURIComponent(track.id)}`, { method: 'PUT', body });
        const idx = state.tracks.findIndex((t) => t.id === track.id);
        if (idx >= 0 && res.track) state.tracks[idx] = res.track;
        toast('已保存曲目信息。');
        app.closeDialog();
        if (document.getElementById('cat-content')) renderTracksBody();
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('single-delete-btn')?.addEventListener('click', async () => {
      const label = isExternal
        ? `将三方曲目「${track.title}」移出曲库（将撤销手动修改，不影响歌单与收藏）`
        : `永久删除本地曲目「${track.title}」（已被歌单或历史引用的曲目会被保护拒绝）`;
      if (!confirm(`确定${label}？`)) return;
      try {
        await api(`/api/catalog/tracks/${encodeURIComponent(track.id)}`, {
          method: 'DELETE',
          body: { expectedUpdatedAt: track.updatedAt },
        });
        toast(isExternal ? '已移出曲库。' : '已删除曲目。');
        app.closeDialog();
        if (state.tracksLoaded) await loadTracks();
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderTracksShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('tracks', `
        <button type="button" id="cat-refresh-btn" class="btn btn-sm">刷新</button>
        <button type="button" id="cat-loudness-btn" class="btn btn-sm">批量补算响度</button>
        <button type="button" id="cat-reconcile-btn" class="btn btn-sm">元数据核验</button>
        <a id="cat-export-csv" class="btn btn-sm" href="${esc(buildExportHref())}">导出 CSV</a>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="cat-search" class="search-input search-input-full" type="search" placeholder="搜索歌名、歌手、专辑..." value="${esc(state.q)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.source === 'all' && !state.missingLoudnessOnly ? 'active' : ''}" data-source="all">全部${state.allTotal != null ? ` (${state.allTotal})` : ''}</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.source === s.id && !state.missingLoudnessOnly ? 'active' : ''}" data-source="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
          </div>
          <select id="cat-lang-filter" class="btn btn-sm" aria-label="语种筛选">
            <option value="" ${state.language === '' ? 'selected' : ''}>全部语种</option>
            <option value="__unset__" ${state.language === '__unset__' ? 'selected' : ''}>未标记语种</option>
            ${LANG_OPTIONS.filter(([v]) => v).map(([v, l]) => `<option value="${esc(v)}" ${state.language === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
          <label class="check-row" style="margin-left:4px">
            <input type="checkbox" id="cat-missing-loudness" ${state.missingLoudnessOnly ? 'checked' : ''} />
            <span>仅看缺响度（本地）</span>
          </label>
        </div>
      </div>
      <div id="cat-content"></div>
    `;

    bindCatalogTabClicks();
    const syncExportHref = () => {
      const a = document.getElementById('cat-export-csv');
      if (a) a.href = buildExportHref();
    };
    const syncSegActive = () => {
      main.querySelectorAll('[data-source]').forEach((b) => {
        b.classList.toggle('active', !state.missingLoudnessOnly && b.dataset.source === state.source);
      });
    };

    let searchTimer;
    document.getElementById('cat-search')?.addEventListener('input', (e) => {
      state.q = e.target.value;
      syncExportHref();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-source]').forEach((btn) => btn.addEventListener('click', () => {
      state.source = btn.dataset.source;
      state.missingLoudnessOnly = false;
      const cb = document.getElementById('cat-missing-loudness');
      if (cb) cb.checked = false;
      syncSegActive();
      syncExportHref();
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('cat-lang-filter')?.addEventListener('change', (e) => {
      state.language = e.target.value;
      syncExportHref();
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-missing-loudness')?.addEventListener('change', (e) => {
      state.missingLoudnessOnly = e.target.checked;
      syncSegActive();
      syncExportHref();
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-refresh-btn')?.addEventListener('click', () => {
      loadTracks({ keepSelection: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-loudness-btn')?.addEventListener('click', openLoudnessBackfillDialog);
    document.getElementById('cat-reconcile-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/catalog/reconcile', { method: 'POST', body: { full: true, recoverSource: true } });
        toast('已启动全量元数据核验与补全任务，可在左下角任务队列查看进度。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderTracksBody() {
    const box = document.getElementById('cat-content');
    if (!box) return;
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;
    const totalPages = state.total > 0 ? Math.max(1, Math.ceil(state.total / state.pageSize)) : null;

    box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:34px"><input type="checkbox" id="cat-check-all" ${rows.length && selectedCount === rows.length ? 'checked' : ''} /></th>
              <th>曲目（点击封面试听）</th>
              <th>来源</th>
              <th>专辑</th>
              <th>语种</th>
              <th class="num-cell">时长</th>
              <th class="num-cell">响度</th>
              <th style="width:72px"></th>
            </tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              const gain = t.trackGainDb ?? t.loudness?.trackGainDb;
              const avail = typeof t.availability === 'object' ? t.availability?.status : t.availability;
              return `
                <tr data-track-id="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="row-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-dbl-play' })}
                      <div style="min-width:0">
                        <div class="track-title">${esc(t.title)}</div>
                        <div class="track-sub">${esc(t.artist || '未知歌手')}${avail && avail !== 'available' ? ` <span class="source-pill warn" title="该音源当前不可用，曲库数据仍保留">${esc(availabilityLabel(avail))}</span>` : ''}</div>
                      </div>
                    </div>
                  </td>
                  <td class="nowrap-cell">${sourceBadgeHtml(t.source)}</td>
                  <td class="album-cell" title="${esc(t.album || '')}">${esc(t.album || '—')}</td>
                  <td class="nowrap-cell">${esc(langLabel(t.language))}</td>
                  <td class="num-cell">${formatDuration(t.duration)}</td>
                  <td class="num-cell">${gain != null ? `${Number(gain).toFixed(1)} dB` : '—'}</td>
                  <td class="nowrap-cell"><button type="button" class="btn btn-sm edit-track-btn" data-id="${esc(t.id)}">编辑</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="8" class="empty-state">暂无匹配曲目</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="track-sub">当前筛选共 ${state.total} 首 · 本页显示 ${rows.length} 首</span>
        <div class="pagination-controls">
          <select id="cat-page-size" class="btn btn-sm" aria-label="每页数量">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.pageSize === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}
          </select>
          <button type="button" id="cat-prev-page" class="btn btn-sm" ${state.pageIndex === 0 ? 'disabled' : ''}>上一页</button>
          <span class="page-indicator">第 ${state.pageIndex + 1}${totalPages ? ` / ${totalPages}` : ''} 页</span>
          <button type="button" id="cat-next-page" class="btn btn-sm" ${state.nextCursor ? '' : 'disabled'}>下一页</button>
        </div>
      </div>

      ${selectedCount ? `
        <div class="batch-bar">
          <span>已选择 <strong>${selectedCount}</strong> 首曲目</span>
          <div class="row-actions">
            <button type="button" id="cat-clear-sel" class="btn btn-sm">取消选择</button>
            <button type="button" id="cat-ai-lang-btn" class="btn btn-sm">AI 判语种</button>
            <button type="button" id="cat-open-batch" class="btn btn-primary btn-sm">批量编辑 / 删除</button>
          </div>
        </div>` : ''}
    `;

    document.getElementById('cat-page-size')?.addEventListener('change', (e) => {
      state.pageSize = Number(e.target.value);
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-prev-page')?.addEventListener('click', () => {
      if (state.pageIndex > 0) {
        state.pageIndex -= 1;
        loadTracks().catch((err) => toast(err.message, 'error'));
      }
    });
    document.getElementById('cat-next-page')?.addEventListener('click', () => {
      if (state.nextCursor) {
        state.pageIndex += 1;
        loadTracks().catch((err) => toast(err.message, 'error'));
      }
    });
    document.getElementById('cat-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) rows.forEach((r) => state.selectedIds.add(r.id));
      else state.selectedIds.clear();
      renderTracksBody();
    });
    document.getElementById('cat-clear-sel')?.addEventListener('click', () => {
      state.selectedIds.clear();
      renderTracksBody();
    });
    document.getElementById('cat-open-batch')?.addEventListener('click', openBatchEditDialog);
    document.getElementById('cat-ai-lang-btn')?.addEventListener('click', () => {
      const items = [...state.selectedIds].map((id) => state.tracks.find((t) => t.id === id)).filter(Boolean);
      openAiLanguageTaggerDialog(app, {
        items,
        onApply: async (chosen) => {
          const byLang = new Map();
          for (const { id, language } of chosen) {
            const track = items.find((t) => t.id === id);
            if (!track) continue;
            if (!byLang.has(language)) byLang.set(language, []);
            byLang.get(language).push(track);
          }
          let ok = 0;
          let fail = 0;
          for (const [language, group] of byLang.entries()) {
            const res = await api('/api/catalog/tracks/batch-update', {
              method: 'POST',
              body: { items: group, patch: { language } },
            });
            ok += Number(res.succeeded || 0);
            fail += Number(res.failed || 0);
          }
          toast(`AI 语种写入完成：成功 ${ok} 首${fail ? `，失败 ${fail} 首` : ''}。`);
          await loadTracks();
        },
      });
    });
    box.querySelectorAll('.row-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedIds.add(cb.dataset.id);
      else state.selectedIds.delete(cb.dataset.id);
      renderTracksBody();
    }));
    box.querySelectorAll('[data-dbl-play]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const track = state.tracks.find((t) => t.id === el.dataset.dblPlay);
        if (track) app.playRemoteTrack(track);
      });
    });
    box.querySelectorAll('.edit-track-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = state.tracks.find((t) => t.id === btn.dataset.id);
      if (track) openSingleTrackDialog(track);
    }));
    box.querySelectorAll('tbody tr[data-track-id]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.trackId;
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else state.selectedIds.add(id);
      renderTracksBody();
    }));
  }

  const ingestView = createIngestView(app, state, ensureFfmpeg);

  return {
    reset() {
      state.tracks = [];
      state.tracksLoaded = false;
      state.allTotal = null;
      state.source = 'all';
      state.q = '';
      state.language = '';
      state.missingLoudnessOnly = false;
      state.pageIndex = 0;
      state.cursorHistory = [''];
      state.selectedIds.clear();
      state.scannedFiles = [];
      state.selectedLocalIds.clear();
      entities.reset();
      lyricsView.reset();
    },
    showCatalog: async (sub) => {
      if (sub === 'loudness') {
        state.catalogTab = 'tracks';
        state.missingLoudnessOnly = true;
        return showTracks({ forceReload: true });
      }
      const targetTab = (sub === 'artists' || sub === 'albums' || sub === 'tracks' || sub === 'lyrics')
        ? sub
        : (state.catalogTab || 'tracks');
      return switchCatalogTab(targetTab);
    },
    showIngest: () => ingestView.showIngest(),
    refreshActiveView: async () => {
      if (state.catalogTab === 'tracks') return loadTracks({ keepSelection: true });
      if (state.catalogTab === 'artists') return entities.loadArtists({ keepSelection: true });
      if (state.catalogTab === 'albums') return entities.loadAlbums();
      if (state.catalogTab === 'lyrics') return lyricsView.loadLyrics({ keepSelection: true });
    },
    openTrackEditor: openSingleTrackDialog,
    openArtistEditor: entities.openArtistEditor,
    openAlbumEditor: entities.openAlbumEditor,
  };
}
