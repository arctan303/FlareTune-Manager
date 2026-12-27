import {
  ICONS, api, apiUpload, availabilityLabel, confirmDialog, coverSrc, coverThumbHtml, esc,
  formatDuration, getLangOptions, langLabel, skeletonTableHtml, sourceBadgeHtml, sourceLabel, toast, withBusy, withSpin,
} from './api.js';
import { L } from './i18n.js';
import { openAiLanguageTaggerDialog } from './ai-tagger.js';
import { createEntityCatalogViews } from './catalog-entities.js';
import { createLyricsCatalogView } from './catalog-lyrics.js';
import { mountCoverField, mountMultiArtistPicker, mountSingleEntityPicker } from './catalog-pickers.js';
import { createIngestView } from './ingest.js';
import { createTableColumns, preserveTableScroll, scrollTableToTop } from './table-columns.js';

function langSelectHtml(name, selected = '', includeKeep = false) {
  const baseOpts = getLangOptions();
  const opts = includeKeep ? [['__keep__', L('保持原值', 'Keep current')], ...baseOpts] : baseOpts;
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
    selectedTrackMap: new Map(),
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
      { id: 'local', label: L('本地源', 'Local'), enabled: true },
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
        <h1>${L('曲库管理', 'Catalog')}</h1>
        <div class="row-actions">${rightActionsHtml}</div>
      </div>
      <div class="page-tabs" role="tablist">
        <button type="button" class="page-tab ${activeTab === 'tracks' ? 'active' : ''}" data-ctab="tracks">${L('歌曲', 'Tracks')}</button>
        <button type="button" class="page-tab ${activeTab === 'artists' ? 'active' : ''}" data-ctab="artists">${L('歌手', 'Artists')}</button>
        <button type="button" class="page-tab ${activeTab === 'albums' ? 'active' : ''}" data-ctab="albums">${L('专辑', 'Albums')}</button>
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

  const lyricsView = createLyricsCatalogView(app, {
    openLoudnessBackfill: openLoudnessBackfillDialog,
    ensureFfmpeg,
  });

  async function switchCatalogTab(tab, { forceReload = false } = {}) {
    state.catalogTab = tab;
    app.setHash(tab === 'tracks' ? 'catalog' : `catalog/${tab}`);
    if (tab === 'tracks') await showTracks({ forceReload });
    else if (tab === 'artists') await entities.showArtists({ forceReload });
    else if (tab === 'albums') await entities.showAlbums({ forceReload });
  }

  async function loadTracks({ resetPage = false, keepSelection = false, scrollTop = false } = {}) {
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
    if (!keepSelection) {
      state.selectedIds.clear();
      state.selectedTrackMap.clear();
    } else {
      for (const t of state.tracks) {
        if (state.selectedIds.has(t.id)) state.selectedTrackMap.set(t.id, t);
      }
    }

    const allBtn = document.querySelector('[data-source="all"]');
    if (allBtn && state.allTotal != null) allBtn.textContent = L(`全部 (${state.allTotal})`, `All (${state.allTotal})`);

    if (document.getElementById('cat-content')) {
      renderTracksBody();
      if (scrollTop) scrollTableToTop(document.getElementById('cat-content'));
    } else renderTracksShell();
  }

  async function showTracks({ forceReload = false } = {}) {
    renderTracksShell();
    if (!state.tracksLoaded || forceReload) {
      const box = document.getElementById('cat-content');
      if (box) box.innerHTML = skeletonTableHtml(6, 5);
      await loadTracks({ keepSelection: !forceReload });
    } else {
      renderTracksBody();
    }
  }

  function openLoudnessBackfillDialog() {
    ensureFfmpeg().then((ff) => {
      app.openDialog(L('批量响度补算（EBU R128）', 'Batch Loudness Backfill (EBU R128)'), `
        <form id="loud-backfill-form" class="form-stack">
          <div class="readonly-box">
            ${L('本机 FFmpeg 状态：', 'Local FFmpeg: ')}<strong>${ff.available ? L(`已就绪（${esc(ff.version || '可用')}）`, `Ready (${esc(ff.version || 'available')})`) : L('未检测到，请先安装 FFmpeg 或设置 FLARETUNE_FFMPEG', 'Not detected. Install FFmpeg or set FLARETUNE_FFMPEG.')}</strong>
          </div>
          <label class="field">
            <span>${L('本次补算数量上限（仅处理缺少响度的本地曲目）', 'Max tracks per run (local tracks missing loudness only)')}</span>
            <select name="limit">
              <option value="50">${L('50 首', '50 tracks')}</option>
              <option value="100" selected>${L('100 首', '100 tracks')}</option>
              <option value="300">${L('300 首', '300 tracks')}</option>
              <option value="500">${L('500 首', '500 tracks')}</option>
            </select>
          </label>
          <div class="track-sub">${L('任务将在后台运行，进度显示在左下角任务队列，完成后当前列表会自动刷新。', 'Runs in the background. Track progress in the Task Queue; the list refreshes automatically when done.')}</div>
          <div class="form-actions">
            <button type="button" id="loud-dlg-cancel" class="btn">${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary" ${ff.available ? '' : 'disabled'}>${L('开始后台补算', 'Start Backfill')}</button>
          </div>
        </form>
      `);
      document.getElementById('loud-dlg-cancel')?.addEventListener('click', app.closeDialog);
      document.getElementById('loud-backfill-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const limit = Number(new FormData(e.currentTarget).get('limit') || 100);
        try {
          await api('/api/loudness/backfill', { method: 'POST', body: { limit } });
          toast(L(`已启动响度补算任务（最多 ${limit} 首）。`, `Loudness backfill started (up to ${limit} tracks).`));
          app.closeDialog();
          app.refreshTasks();
        } catch (err) { toast(err.message, 'error'); }
      });
    });
  }

  function openDeleteTracksDialog(items, { single = false, onDeleted } = {}) {
    if (!items.length) return;
    const localItems = items.filter((t) => !t.source || t.source === 'local');
    const extItems = items.filter((t) => t.source && t.source !== 'local');
    const inst = app.getState().activeInstance || {};
    const hasD1 = Boolean(inst.cfProfileId && inst.d1DatabaseId);
    const hasR2 = Boolean(inst.cfProfileId && inst.r2Bucket);
    const title = single
      ? (extItems.length ? L('移出曲库', 'Remove from Catalog') : L(`删除曲目 · ${items[0].title}`, `Delete Track · ${items[0].title}`))
      : L(`删除 / 移出曲目（${items.length} 首）`, `Delete / Remove Tracks (${items.length})`);

    const summaryText = localItems.length && extItems.length
      ? L(`已选 ${localItems.length} 首本地曲目（永久删除）与 ${extItems.length} 首外源曲目（移出曲库，不影响歌单与收藏）。`, `${localItems.length} local tracks (permanent delete) and ${extItems.length} external tracks (removed from catalog; playlists unaffected).`)
      : (localItems.length
        ? L(`确定删除 ${localItems.length === 1 ? `「${localItems[0].title}」` : `所选 ${localItems.length} 首本地曲目`}？默认模式下，被歌单、播放记录、断点或歌词引用的曲目会被服务端保护跳过。`, `Delete ${localItems.length === 1 ? `"${localItems[0].title}"` : `${localItems.length} selected local tracks`}? By default, tracks referenced by playlists, playback history, checkpoints, or lyrics are protected.`)
        : L(`确定将 ${extItems.length === 1 ? `「${extItems[0].title}」` : `所选 ${extItems.length} 首外源曲目`}移出曲库（撤销手动修改，不影响歌单与收藏）？`, `Remove ${extItems.length === 1 ? `"${extItems[0].title}"` : `${extItems.length} external tracks`} from catalog? Playlists and favorites are unaffected.`));

    app.openDialog(title, `
      <form id="delete-tracks-form" class="form-stack">
        <div class="readonly-box">${esc(summaryText)}</div>
        ${localItems.length ? `
          <div class="col-config-list">
            <div class="col-config-row" style="flex-direction:column;align-items:stretch;gap:8px">
              <label class="check-row" style="color:var(--ink)">
                <input type="checkbox" name="force" id="del-force-chk" ${hasD1 ? '' : 'disabled'} />
                <span><strong>${L('强制清理关联引用（歌单条目、播放记录、断点与歌词记录）', 'Force-clear linked references (playlists, play history, checkpoints & lyrics)')}</strong></span>
              </label>
              ${!hasD1 ? `<div class="track-sub">${L('需先在「设置 → 当前实例」关联 Cloudflare D1 后启用。', 'Link Cloudflare D1 in Settings → Current Instance to enable.')}</div>` : ''}
              <div id="del-impact-box" class="readonly-box hidden" style="font-size:12px"></div>
            </div>
            <div class="col-config-row" style="flex-direction:column;align-items:stretch;gap:4px">
              <label class="check-row" style="color:var(--ink)">
                <input type="checkbox" name="deleteR2" id="del-r2-chk" ${hasR2 ? '' : 'disabled'} />
                <span><strong>${L('同时删除 R2 中的音频与歌词文件', 'Also delete audio & lyrics files in R2')}</strong></span>
              </label>
              <div class="track-sub">${hasR2 ? L('不勾选则保留 R2 文件，后续可在「巡检与状态」里统一清理孤儿文件。', 'Leave unchecked to keep R2 files and clean them later in Audit & Status.') : L('需先在「设置 → 当前实例」关联 Cloudflare R2 后启用。', 'Link Cloudflare R2 in Settings → Current Instance to enable.')}</div>
            </div>
          </div>
        ` : ''}
        <div class="form-actions">
          <button type="button" id="del-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" id="del-confirm-btn" class="btn btn-danger">${L('确定删除', 'Confirm Delete')}</button>
        </div>
      </form>
    `);

    const forceChk = document.getElementById('del-force-chk');
    const impactBox = document.getElementById('del-impact-box');
    let previewLoaded = false;

    forceChk?.addEventListener('change', async () => {
      if (!impactBox) return;
      if (!forceChk.checked) {
        impactBox.classList.add('hidden');
        return;
      }
      impactBox.classList.remove('hidden');
      if (previewLoaded) return;
      impactBox.textContent = L('正在查询 D1 数据库中的关联引用…', 'Checking linked references in D1…');
      try {
        const res = await api('/api/catalog/tracks/delete-preview', {
          method: 'POST',
          body: { ids: localItems.map((t) => t.id) },
        });
        previewLoaded = true;
        const c = res.counts || {};
        const parts = [
          c.playlistItems ? L(`歌单条目 ${c.playlistItems} 条`, `${c.playlistItems} playlist items`) : '',
          c.playRecords ? L(`播放/历史记录 ${c.playRecords} 条`, `${c.playRecords} playback/history rows`) : '',
          c.checkpoints ? L(`播放断点 ${c.checkpoints} 个`, `${c.checkpoints} checkpoints`) : '',
          c.lyrics ? L(`歌词记录 ${c.lyrics} 条`, `${c.lyrics} lyric records`) : '',
        ].filter(Boolean);
        const r2Total = (c.audioFiles || 0) + (c.lyricFiles || 0);
        impactBox.innerHTML = parts.length
          ? `<strong>${L('预计将一并清理：', 'Will also remove: ')}</strong>${esc(parts.join(' · '))}${r2Total ? `<div class="track-sub" style="margin-top:4px">${L(`若同时勾选下方 R2 清理，还将删除约 ${r2Total} 个 R2 媒体/歌词对象。`, `If R2 cleanup is also checked, ~${r2Total} R2 audio/lyric objects will be deleted.`)}</div>` : ''}`
          : L('未发现关联引用，可直接安全删除。', 'No linked references found; safe to delete directly.');
      } catch (err) {
        impactBox.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
      }
    });

    document.getElementById('del-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('delete-tracks-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById('del-confirm-btn');
      const force = Boolean(document.getElementById('del-force-chk')?.checked);
      const deleteR2 = Boolean(document.getElementById('del-r2-chk')?.checked);
      await withBusy(submitBtn, async () => {
        try {
          if (single && items.length === 1) {
            const target = items[0];
            await api(`/api/catalog/tracks/${encodeURIComponent(target.id)}`, {
              method: 'DELETE',
              body: { expectedUpdatedAt: target.updatedAt, force, deleteR2 },
            });
            toast(extItems.length ? L('已移出曲库。', 'Removed from catalog.') : L('已删除曲目。', 'Track deleted.'), 'success');
            app.closeDialog();
            if (state.tracksLoaded) await loadTracks();
            if (onDeleted) onDeleted();
          } else {
            await api('/api/catalog/tracks/batch-delete', {
              method: 'POST',
              body: { items, async: true, force, deleteR2 },
            });
            toast(L(`已启动${force ? '强制' : ''}批量删除任务（${items.length} 首），可在左下角任务队列查看进度与明细。`, `Batch delete started (${items.length} tracks). Check Task Queue for progress and details.`), 'success');
            state.selectedIds.clear();
            state.selectedTrackMap.clear();
            app.closeDialog();
            renderTracksBody();
            app.refreshTasks();
          }
        } catch (err) { toast(err.message, 'error'); }
      }, L('提交中…', 'Deleting…'));
    });
  }

  function openBatchEditDialog() {
    const ids = [...state.selectedIds];
    if (!ids.length) return;
    if (ids.length === 1) {
      const one = state.selectedTrackMap.get(ids[0]) || state.tracks.find((t) => t.id === ids[0]);
      if (one) return openSingleTrackDialog(one);
    }
    const items = ids.map((id) => state.selectedTrackMap.get(id) || state.tracks.find((t) => t.id === id)).filter(Boolean);
    const localCount = items.filter((t) => !t.source || t.source === 'local').length;
    const extCount = items.length - localCount;

    let batchArtists = null;
    let batchAlbum = null;

    app.openDialog(L(`批量编辑（已选 ${items.length} 首）`, `Batch Edit (${items.length} selected)`), `
      <form id="batch-edit-form" class="form-stack">
        <div class="readonly-box">${L(`已选：本地源 ${localCount} 首${extCount ? `，三方已入库 ${extCount} 首（均支持批量修改语种、歌手与专辑）` : ''}`, `Selected: ${localCount} Local${extCount ? `, ${extCount} External (all support batch language, artist & album updates)` : ''}`)}</div>
        <label class="field"><span>${L('统一语种', 'Language')}</span>${langSelectHtml('language', '__keep__', true)}</label>
        <div class="modal-section">
          <div class="modal-section-title">${L('关联实体（留空不改）', 'Linked Entities (leave blank to keep)')}</div>
          <div class="field"><span>${L('统一关联歌手', 'Artists')}</span><div id="batch-artist-picker"></div></div>
          <div class="field"><span>${L('统一关联专辑', 'Album')}</span><div id="batch-album-picker"></div></div>
        </div>
        <div class="form-actions">
          <button type="button" id="batch-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L('应用修改', 'Apply Changes')}</button>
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
      placeholder: L('搜索专辑（留空不改）…', 'Search album (leave blank to keep)…'),
      onChange: (alb) => { batchAlbum = alb; },
    });

    document.getElementById('batch-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('batch-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      const fd = new FormData(e.currentTarget);
      const patch = {};
      if (fd.get('language') !== '__keep__') patch.language = fd.get('language');
      if (batchArtists?.length) patch.artistIds = batchArtists.map((a) => a.id);
      if (batchAlbum?.id) patch.albumId = batchAlbum.id;
      if (!Object.keys(patch).length) return toast(L('请至少选择一项要修改的内容。', 'Choose at least one field to update.'), 'error');
      await withBusy(submitBtn, async () => {
        try {
          await api('/api/catalog/tracks/batch-update', { method: 'POST', body: { items, patch, async: true } });
          toast(L(`已启动批量更新任务（${items.length} 首），可在左下角任务队列查看进度。`, `Batch update started (${items.length} tracks). Check Task Queue for progress.`), 'success');
          state.selectedIds.clear();
          state.selectedTrackMap.clear();
          app.closeDialog();
          renderTracksBody();
          app.refreshTasks();
        } catch (err) { toast(err.message, 'error'); }
      }, L('提交中…', 'Submitting…'));
    });
  }

  async function openSingleTrackDialog(summaryOrId, onSaved) {
    const summaryTrack = typeof summaryOrId === 'string'
      ? (state.tracks.find((t) => t.id === summaryOrId) || { id: summaryOrId, title: L('曲目', 'Track') })
      : summaryOrId;

    app.openDialog(L('加载曲目详情…', 'Loading Track…'), `<div class="empty-state">${L('正在读取最新曲目信息…', 'Loading latest track details…')}</div>`);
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

    app.openDialog(isExternal ? L('编辑三方已入库曲目', 'Edit External Track') : L('编辑本地曲目', 'Edit Local Track'), `
      <div class="dialog-entity-head" title="${esc(track.id)}">
        ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-dlg-play', title: L('点击试听', 'Click to preview') })}
        <div style="min-width:0;flex:1">
          <div class="track-title">${esc(track.title)} ${sourceBadgeHtml(track.source)}</div>
          <div class="track-sub">${esc(track.artist || L('未知歌手', 'Unknown Artist'))}</div>
        </div>
      </div>
      <form id="single-edit-form" class="form-stack">
        <div class="field"><span>${L('封面', 'Cover')}</span><div id="track-cover-field"></div></div>
        <label class="field"><span>${L('歌名', 'Title')}</span><input name="title" value="${esc(track.title)}" required /></label>
        <div class="field"><span>${L('关联歌手（支持多歌手与排序）', 'Artists (supports multiple & ordering)')}</span><div id="track-artist-picker"></div></div>
        <div class="field"><span>${L('关联专辑', 'Album')}</span><div id="track-album-picker"></div></div>
        ${isExternal ? `
          <div class="readonly-box" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span>${L('已入库三方曲目支持修改歌名、歌手、专辑、语种与封面；跨源同名歌手可在「歌手」页归并。', 'Cataloged external tracks support editing title, artists, album, language, and cover; merge cross-source artists on the Artists tab.')}</span>
            <button type="button" id="dlg-go-artists" class="btn btn-sm">${L('前往歌手页 →', 'Go to Artists →')}</button>
          </div>
          <label class="field"><span>${L('语种', 'Language')}</span>${langSelectHtml('language', track.language || '')}</label>
        ` : `
          <div class="form-row-2">
            <label class="field"><span>${L('语种', 'Language')}</span>${langSelectHtml('language', track.language || '')}</label>
            <label class="field"><span>${L('时长（秒）', 'Duration (sec)')}</span><input name="duration" type="number" min="0" value="${esc(track.duration ?? '')}" /></label>
          </div>
          <div class="form-row-2">
            <label class="field"><span>${L('轨号（Track）', 'Track #')}</span><input name="trackNumber" type="number" min="1" value="${esc(track.trackNumber ?? '')}" placeholder="${esc(L('可选', 'Optional'))}" /></label>
            <label class="field"><span>${L('碟号（Disc）', 'Disc #')}</span><input name="discNumber" type="number" min="1" value="${esc(track.discNumber ?? '')}" placeholder="${esc(L('可选', 'Optional'))}" /></label>
          </div>
          <div class="modal-section">
            <div class="modal-section-title">${L('本地音频维护（当前响度：', 'Local Audio Maintenance (Loudness: ')}<strong id="dlg-loudness-val">${gain != null ? `${Number(gain).toFixed(1)} dB` : L('未测算', 'Unmeasured')}</strong>${L('）', ')')}</div>
            <div class="row-actions">
              <label class="btn btn-sm cover-upload-label">
                ${L('替换音频文件', 'Replace Audio File')}
                <input type="file" id="replace-audio-input" accept="audio/*,.mp3,.flac,.wav,.ogg,.m4a,.aac,.wma" class="hidden" />
              </label>
              <button type="button" id="single-loudness-btn" class="btn btn-sm">${L('立即测算响度', 'Measure Loudness')}</button>
            </div>
          </div>
        `}
        <div class="form-actions" style="justify-content:space-between;margin-top:8px">
          <button type="button" id="single-delete-btn" class="btn btn-danger">${isExternal ? L('移出曲库', 'Remove from Catalog') : L('删除曲目', 'Delete Track')}</button>
          <div class="row-actions">
            <button type="button" id="single-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('保存修改', 'Save Changes')}</button>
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
      placeholder: L('搜索专辑或输入新本地专辑名快建…', 'Search albums or type a new local album name…'),
      onChange: (alb) => {
        selectedAlbum = alb;
        albumTouched = (alb?.id || null) !== initialAlbumId;
      },
    });

    if (!isExternal) {
      document.getElementById('replace-audio-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (!await confirmDialog({
          title: L('替换歌曲音频', 'Replace Track Audio'),
          message: L(
            `确定用「${file.name}」替换当前歌曲音频？\n歌曲 ID 与歌单引用将保留，旧 R2 文件不会立即删除。`,
            `Replace current audio with "${file.name}"?\nTrack ID and playlist references are preserved; old R2 files are not deleted immediately.`,
          ),
        })) return;
        try {
          toast(L('正在上传并替换音频…', 'Uploading replacement audio…'));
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
          if (lv) lv.textContent = L('未测算（已替换音频）', 'Unmeasured (audio replaced)');
          toast(L('音频替换成功，旧响度已重置。', 'Audio replaced; previous loudness reset.'));
          if (onSaved) onSaved();
        } catch (err) { toast(err.message, 'error'); }
      });
      document.getElementById('single-loudness-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = L('测算中…', 'Measuring…');
        try {
          const res = await api(`/api/loudness/track/${encodeURIComponent(track.id)}`, { method: 'POST', body: {} });
          const valText = `${Number(res.trackGainDb).toFixed(1)} dB`;
          const lv = document.getElementById('dlg-loudness-val');
          if (lv) lv.textContent = valText;
          const idx = state.tracks.findIndex((t) => t.id === track.id);
          if (idx >= 0) {
            state.tracks[idx] = { ...state.tracks[idx], trackGainDb: res.trackGainDb };
            if (state.selectedTrackMap.has(track.id)) state.selectedTrackMap.set(track.id, state.tracks[idx]);
            if (document.getElementById('cat-content')) renderTracksBody();
          }
          toast(L(`响度已更新：${valText}`, `Loudness updated: ${valText}`));
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = L('立即测算响度', 'Measure Loudness');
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
        if (res.track && state.selectedTrackMap.has(track.id)) state.selectedTrackMap.set(track.id, res.track);
        toast(L('已保存曲目信息。', 'Track saved.'));
        app.closeDialog();
        if (document.getElementById('cat-content')) renderTracksBody();
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('single-delete-btn')?.addEventListener('click', () => {
      openDeleteTracksDialog([track], { single: true, onDeleted: onSaved });
    });
  }

  function renderTracksShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('tracks', `
        <button type="button" id="cat-refresh-btn" class="icon-btn icon-btn-outline" title="${esc(L('刷新列表', 'Refresh'))}" aria-label="${esc(L('刷新列表', 'Refresh'))}">${ICONS.refresh}</button>
        <a id="cat-export-csv" class="btn btn-sm" href="${esc(buildExportHref())}">${L('导出 CSV', 'Export CSV')}</a>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="cat-search" class="search-input search-input-full" type="search" placeholder="${esc(L('搜索歌名、歌手、专辑...', 'Search title, artist, album...'))}" value="${esc(state.q)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="${esc(L('来源筛选', 'Filter by source'))}">
            <button type="button" class="seg-btn ${state.source === 'all' && !state.missingLoudnessOnly ? 'active' : ''}" data-source="all">${L('全部', 'All')}${state.allTotal != null ? ` (${state.allTotal})` : ''}</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.source === s.id && !state.missingLoudnessOnly ? 'active' : ''}" data-source="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? L('（已停用）', ' (Disabled)') : ''}</button>`).join('')}
          </div>
          <select id="cat-lang-filter" class="btn btn-sm" aria-label="${esc(L('语种筛选', 'Filter by language'))}">
            <option value="" ${state.language === '' ? 'selected' : ''}>${L('全部语种', 'All Languages')}</option>
            <option value="__unset__" ${state.language === '__unset__' ? 'selected' : ''}>${L('未标记语种', 'Untagged')}</option>
            ${getLangOptions().filter(([v]) => v).map(([v, l]) => `<option value="${esc(v)}" ${state.language === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
          <label class="check-row" style="margin-left:4px">
            <input type="checkbox" id="cat-missing-loudness" ${state.missingLoudnessOnly ? 'checked' : ''} />
            <span>${L('仅看缺响度（本地）', 'Missing loudness only (Local)')}</span>
          </label>
          <button type="button" id="cat-cols-btn" class="icon-btn icon-btn-outline" style="margin-left:auto" title="${esc(L('自定义列宽与顺序', 'Customize columns'))}" aria-label="${esc(L('列设置', 'Columns'))}">${ICONS.columns}</button>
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
    document.getElementById('cat-refresh-btn')?.addEventListener('click', (e) => {
      withSpin(e.currentTarget, () => loadTracks({ keepSelection: true })).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-cols-btn')?.addEventListener('click', () => trackCols.openConfigDialog(app, renderTracksBody));
  }

  const trackCols = createTableColumns('catalog-tracks', [
    {
      id: 'track',
      label: () => L('曲目（点击封面试听）', 'Track (click cover to preview)'),
      width: 280,
      minWidth: 160,
      locked: true,
      render: (t) => {
        const avail = typeof t.availability === 'object' ? t.availability?.status : t.availability;
        return `
          <div class="track-cell">
            ${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-dbl-play' })}
            <div class="track-cell-text">
              <div class="track-title" title="${esc(t.title)}">${esc(t.title)}</div>
              <div class="track-sub" title="${esc(t.artist || L('未知歌手', 'Unknown Artist'))}">${esc(t.artist || L('未知歌手', 'Unknown Artist'))}${avail && avail !== 'available' ? ` <span class="source-pill warn" title="${esc(L('该音源当前不可用，曲库数据仍保留', 'This source is currently unavailable; catalog data is preserved'))}">${esc(availabilityLabel(avail))}</span>` : ''}</div>
            </div>
          </div>`;
      },
    },
    {
      id: 'source',
      label: () => L('来源', 'Source'),
      width: 78,
      minWidth: 60,
      cellClass: 'nowrap-cell',
      render: (t) => sourceBadgeHtml(t.source),
    },
    {
      id: 'album',
      label: () => L('专辑', 'Album'),
      width: 160,
      minWidth: 80,
      render: (t) => `<span title="${esc(t.album || '')}">${esc(t.album || '—')}</span>`,
    },
    {
      id: 'language',
      label: () => L('语种', 'Language'),
      width: 76,
      minWidth: 56,
      cellClass: 'nowrap-cell',
      render: (t) => esc(langLabel(t.language)),
    },
    {
      id: 'duration',
      label: () => L('时长', 'Duration'),
      width: 72,
      minWidth: 56,
      align: 'right',
      render: (t) => formatDuration(t.duration),
    },
    {
      id: 'loudness',
      label: () => L('响度', 'Loudness'),
      width: 84,
      minWidth: 64,
      align: 'right',
      render: (t) => {
        const gain = t.trackGainDb ?? t.loudness?.trackGainDb;
        return gain != null ? `${Number(gain).toFixed(1)} dB` : '—';
      },
    },
  ]);

  function renderTracksBody() {
    const box = document.getElementById('cat-content');
    if (!box) return;
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;
    const totalPages = state.total > 0 ? Math.max(1, Math.ceil(state.total / state.pageSize)) : null;
    const allPageChecked = rows.length > 0 && rows.every((r) => state.selectedIds.has(r.id));
    const checkAllHtml = `<input type="checkbox" id="cat-check-all" ${allPageChecked ? 'checked' : ''} />`;

    preserveTableScroll(box, () => {
      box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="cat-tracks-table">
          ${trackCols.renderColGroup({ hasCheck: true, actionWidth: 48 })}
          <thead>${trackCols.renderHeaderCells({ checkAllHtml, actionWidth: 48 })}</thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              return `
                <tr data-track-id="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="row-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  ${trackCols.renderRowCells(t)}
                  <td class="sticky-col"><button type="button" class="icon-btn icon-btn-row edit-track-btn" data-id="${esc(t.id)}" title="${esc(L('编辑曲目', 'Edit Track'))}" aria-label="${esc(L(`编辑 · ${t.title}`, `Edit · ${t.title}`))}">${ICONS.pencil}</button></td>
                </tr>`;
            }).join('') : `<tr><td colspan="${trackCols.totalColSpan({ hasCheck: true, hasAction: true })}" class="empty-state">${L('暂无匹配曲目', 'No matching tracks')}</td></tr>`}
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="track-sub">${L(`当前筛选共 ${state.total} 首 · 本页显示 ${rows.length} 首`, `${state.total} tracks matched · Showing ${rows.length}`)}</span>
        <div class="pagination-controls">
          <select id="cat-page-size" class="btn btn-sm" aria-label="${esc(L('每页数量', 'Items per page'))}">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.pageSize === n ? 'selected' : ''}>${L(`${n} 条/页`, `${n} / page`)}</option>`).join('')}
          </select>
          <button type="button" id="cat-prev-page" class="btn btn-sm" ${state.pageIndex === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.pageIndex + 1}${totalPages ? ` / ${totalPages}` : ''} 页`, `Page ${state.pageIndex + 1}${totalPages ? ` / ${totalPages}` : ''}`)}</span>
          <button type="button" id="cat-next-page" class="btn btn-sm" ${state.nextCursor ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>
      </div>

      ${selectedCount ? `
        <div class="batch-bar">
          <span>${L(`已选择 <strong>${selectedCount}</strong> 首曲目`, `<strong>${selectedCount}</strong> tracks selected`)}</span>
          <div class="row-actions">
            <button type="button" id="cat-clear-sel" class="btn btn-sm">${L('取消选择', 'Clear')}</button>
            <button type="button" id="cat-batch-delete" class="btn btn-danger btn-sm">${L('删除', 'Delete')}</button>
            <button type="button" id="cat-ai-lang-btn" class="btn btn-sm">${L('AI 判语种', 'AI Detect Language')}</button>
            <button type="button" id="cat-open-batch" class="btn btn-primary btn-sm">${L('批量编辑', 'Batch Edit')}</button>
          </div>
        </div>` : ''}
    `;
    });

    trackCols.bindResize(document.getElementById('cat-tracks-table'));
    document.getElementById('cat-page-size')?.addEventListener('change', (e) => {
      state.pageSize = Number(e.target.value);
      loadTracks({ resetPage: true, scrollTop: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('cat-prev-page')?.addEventListener('click', () => {
      if (state.pageIndex > 0) {
        state.pageIndex -= 1;
        loadTracks({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error'));
      }
    });
    document.getElementById('cat-next-page')?.addEventListener('click', () => {
      if (state.nextCursor) {
        state.pageIndex += 1;
        loadTracks({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error'));
      }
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
    document.getElementById('cat-check-all')?.addEventListener('change', (e) => {
      rows.forEach((r) => setTrackSelected(r, e.target.checked));
      renderTracksBody();
    });
    document.getElementById('cat-clear-sel')?.addEventListener('click', () => {
      state.selectedIds.clear();
      state.selectedTrackMap.clear();
      renderTracksBody();
    });
    document.getElementById('cat-batch-delete')?.addEventListener('click', () => {
      const items = [...state.selectedIds].map((id) => state.selectedTrackMap.get(id) || state.tracks.find((t) => t.id === id)).filter(Boolean);
      if (!items.length) return;
      openDeleteTracksDialog(items, { single: false });
    });
    document.getElementById('cat-open-batch')?.addEventListener('click', openBatchEditDialog);
    document.getElementById('cat-ai-lang-btn')?.addEventListener('click', () => {
      const items = [...state.selectedIds].map((id) => state.selectedTrackMap.get(id) || state.tracks.find((t) => t.id === id)).filter(Boolean);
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
          toast(L(
            `AI 语种写入完成：成功 ${ok} 首${fail ? `，失败 ${fail} 首` : ''}。`,
            `AI language tags saved: ${ok} succeeded${fail ? `, ${fail} failed` : ''}.`,
          ));
          await loadTracks();
        },
      });
    });
    box.querySelectorAll('.row-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = state.tracks.find((t) => t.id === cb.dataset.id);
      setTrackSelected(track || { id: cb.dataset.id }, cb.checked);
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
      const track = state.tracks.find((t) => t.id === id);
      setTrackSelected(track || { id }, !state.selectedIds.has(id));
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
      state.selectedTrackMap.clear();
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
      const targetTab = (sub === 'artists' || sub === 'albums' || sub === 'tracks')
        ? sub
        : (state.catalogTab || 'tracks');
      return switchCatalogTab(targetTab);
    },
    showIngest: () => ingestView.showIngest(),
    showEnrich: () => lyricsView.showLyrics(),
    refreshEnrichView: () => lyricsView.loadLyrics({ keepSelection: true }),
    refreshActiveView: async () => {
      if (state.catalogTab === 'tracks') return loadTracks({ keepSelection: true });
      if (state.catalogTab === 'artists') return entities.loadArtists({ keepSelection: true });
      if (state.catalogTab === 'albums') return entities.loadAlbums();
    },
    openTrackEditor: openSingleTrackDialog,
    openArtistEditor: entities.openArtistEditor,
    openAlbumEditor: entities.openAlbumEditor,
  };
}
