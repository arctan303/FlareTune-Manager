import { LANG_OPTIONS, api, apiUpload, coverSrc, esc, formatBytes, formatDuration, sourceLabel, toast } from './api.js';
import { createEntityCatalogViews } from './catalog-entities.js';
import { mountCoverField, mountMultiArtistPicker, mountSingleEntityPicker } from './catalog-pickers.js';

function langSelectHtml(name, selected = '', includeKeep = false) {
  const opts = includeKeep ? [['__keep__', '保持原值'], ...LANG_OPTIONS] : LANG_OPTIONS;
  return `<select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}

function coverThumbHtml({ src, id, attr, title = '双击封面试听' }) {
  return `
    <span class="cover-play-wrap" ${attr}="${esc(id)}" title="${esc(title)}">
      ${src ? `<img src="${esc(src)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<span style="font-size:14px">♪</span>'}
      <span class="cover-play-overlay">▶</span>
    </span>`;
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
    missingLoudnessOnly: false,
    pageSize: 50,
    pageIndex: 0,
    cursorHistory: [''],
    nextCursor: null,
    tracks: [],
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
    ffmpeg: { available: false, version: '' },
  };

  function renderCatalogTabs(activeTab, rightActionsHtml = '') {
    return `
      <div class="page-header">
        <h1>曲库管理</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${rightActionsHtml}</div>
      </div>
      <div class="page-tabs" role="tablist">
        <button type="button" class="page-tab ${activeTab === 'tracks' ? 'active' : ''}" data-ctab="tracks">歌曲</button>
        <button type="button" class="page-tab ${activeTab === 'artists' ? 'active' : ''}" data-ctab="artists">歌手</button>
        <button type="button" class="page-tab ${activeTab === 'albums' ? 'active' : ''}" data-ctab="albums">专辑</button>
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

  async function switchCatalogTab(tab) {
    state.catalogTab = tab;
    app.closeDialog();
    if (tab === 'tracks') await loadTracks({ resetPage: true });
    else if (tab === 'artists') await entities.loadArtists({ resetPage: true });
    else if (tab === 'albums') await entities.loadAlbums({ resetPage: true });
  }

  async function loadTracks({ resetPage = false } = {}) {
    if (resetPage) {
      state.pageIndex = 0;
      state.cursorHistory = [''];
    }
    const cursor = state.cursorHistory[state.pageIndex] || '';
    const params = new URLSearchParams({ source: state.source, limit: String(state.pageSize) });
    if (state.q.trim()) params.set('q', state.q.trim());
    if (state.missingLoudnessOnly) params.set('missingLoudness', '1');
    if (cursor) params.set('cursor', cursor);
    const data = await api(`/api/catalog/tracks?${params.toString()}`);
    state.tracks = data.tracks || [];
    if (typeof data.total === 'number') {
      state.total = data.total;
      if (state.source === 'all' && !state.q.trim() && !state.missingLoudnessOnly) {
        state.allTotal = data.total;
      }
    }
    state.nextCursor = data.nextCursor || null;
    if (state.nextCursor) state.cursorHistory[state.pageIndex + 1] = state.nextCursor;
    state.selectedIds.clear();
    app.closeDialog();
    renderTracksView();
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
        <div class="track-sub">已选包含：本地源 ${localCount} 首${extCount ? `，三方源 ${extCount} 首（三方源仅支持修改语种，歌手与专辑将自动跳过）` : ''}</div>
        <label class="field"><span>统一语种</span>${langSelectHtml('language', '__keep__', true)}</label>
        ${localCount ? `
          <div class="modal-section">
            <div class="modal-section-title">仅对本地源曲目生效（留空不改）</div>
            <div class="field"><span>统一关联歌手</span><div id="batch-artist-picker"></div></div>
            <div class="field"><span>统一关联专辑</span><div id="batch-album-picker"></div></div>
          </div>
        ` : ''}
        <div class="form-actions" style="justify-content:space-between">
          <button type="button" id="batch-delete-btn" class="btn btn-danger">批量删除 / 移出</button>
          <div style="display:flex;gap:8px">
            <button type="button" id="batch-cancel-btn" class="btn">取消</button>
            <button type="submit" class="btn btn-primary">应用修改</button>
          </div>
        </div>
      </form>
    `);

    if (localCount) {
      mountMultiArtistPicker(document.getElementById('batch-artist-picker'), {
        initialArtists: [],
        onChange: (list) => { batchArtists = list.length ? list : null; },
      });
      mountSingleEntityPicker(document.getElementById('batch-album-picker'), {
        kind: 'album',
        source: 'local',
        initial: null,
        placeholder: '搜索本地专辑（留空不改）…',
        onChange: (alb) => { batchAlbum = alb; },
      });
    }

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

  async function openSingleTrackDialog(summaryTrack) {
    app.openDialog('加载曲目详情…', '<div class="empty-state">正在读取最新曲目信息…</div>');
    let track = summaryTrack;
    try {
      const res = await api(`/api/catalog/tracks/${encodeURIComponent(summaryTrack.id)}`);
      if (res?.track) track = res.track;
    } catch { /* fallback to list item */ }

    const isExternal = Boolean(track.source && track.source !== 'local');
    let coverPatch = { mode: 'keep', coverRef: null };
    let selectedArtists = extractInitialArtists(track);
    let selectedAlbum = track.albumId ? { id: track.albumId, name: track.album || track.albumId } : null;
    const gain = track.trackGainDb ?? track.loudness?.trackGainDb;

    app.openDialog(isExternal ? '编辑三方已入库曲目' : '编辑本地曲目', `
      <div class="track-cell" style="margin-bottom:4px">
        ${coverThumbHtml({ src: coverSrc(track.coverUrl), id: track.id, attr: 'data-dlg-play', title: '双击封面试听' })}
        <div style="min-width:0;flex:1">
          <div class="track-title">${esc(track.title)}</div>
          <div class="track-sub">${esc(sourceLabel(track.source))} · <code>${esc(track.id)}</code></div>
        </div>
      </div>
      <form id="single-edit-form" class="form-stack">
        <div class="field"><span>封面</span><div id="track-cover-field"></div></div>
        <label class="field"><span>歌名</span><input name="title" value="${esc(track.title)}" required /></label>
        ${isExternal ? `
          <div class="field">
            <span>歌手（三方来源只读）</span>
            <div class="readonly-box">${esc(track.artist || '未知歌手')}</div>
          </div>
          <div class="field">
            <span>专辑（三方来源只读）</span>
            <div class="readonly-box">${esc(track.album || '—')}</div>
          </div>
          <div class="track-sub">三方来源歌曲仅支持修改歌名、语种与封面；如需归并同名歌手，请前往「歌手」页合并。</div>
          <label class="field"><span>语种</span>${langSelectHtml('language', track.language || '')}</label>
        ` : `
          <div class="field"><span>关联歌手（支持多歌手与排序）</span><div id="track-artist-picker"></div></div>
          <div class="field"><span>关联专辑</span><div id="track-album-picker"></div></div>
          <div class="form-row-2">
            <label class="field"><span>语种</span>${langSelectHtml('language', track.language || '')}</label>
            <label class="field"><span>时长（秒）</span><input name="duration" type="number" min="0" value="${esc(track.duration ?? '')}" /></label>
          </div>
          <div class="form-row-2">
            <label class="field"><span>轨号（Track）</span><input name="trackNumber" type="number" min="1" value="${esc(track.trackNumber ?? '')}" placeholder="可选" /></label>
            <label class="field"><span>碟号（Disc）</span><input name="discNumber" type="number" min="1" value="${esc(track.discNumber ?? '')}" placeholder="可选" /></label>
          </div>
          <div class="modal-section">
            <div class="modal-section-title">本地音频维护（响度：${gain != null ? `${Number(gain).toFixed(1)} dB` : '未测算'}）</div>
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
          <div style="display:flex;gap:8px">
            <button type="button" id="single-cancel-btn" class="btn">取消</button>
            <button type="submit" class="btn btn-primary">保存修改</button>
          </div>
        </div>
      </form>
    `);

    mountCoverField(document.getElementById('track-cover-field'), {
      coverUrl: track.coverUrl || '',
      isLocal: !isExternal,
      customCover: Boolean(track.customCover),
      onChange: (p) => { coverPatch = p; },
    });

    if (!isExternal) {
      mountMultiArtistPicker(document.getElementById('track-artist-picker'), {
        initialArtists: selectedArtists,
        onChange: (list) => { selectedArtists = list; },
      });
      mountSingleEntityPicker(document.getElementById('track-album-picker'), {
        kind: 'album',
        source: 'local',
        initial: selectedAlbum,
        placeholder: '搜索本地专辑或输入新专辑名快建…',
        onChange: (alb) => { selectedAlbum = alb; },
      });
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
          if (res.track) track = res.track;
          toast('音频替换成功，旧响度已重置。');
          await loadTracks();
        } catch (err) { toast(err.message, 'error'); }
      });
      document.getElementById('single-loudness-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '测算中…';
        try {
          const res = await api(`/api/loudness/track/${encodeURIComponent(track.id)}`, { method: 'POST', body: {} });
          toast(`响度已更新：${Number(res.trackGainDb).toFixed(1)} dB`);
          await loadTracks();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = '立即测算响度';
        }
      });
    }

    document.getElementById('single-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.querySelector('[data-dlg-play]')?.addEventListener('dblclick', () => app.playRemoteTrack(track));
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
      }
      try {
        const res = await api(`/api/catalog/tracks/${encodeURIComponent(track.id)}`, { method: 'PUT', body });
        const idx = state.tracks.findIndex((t) => t.id === track.id);
        if (idx >= 0 && res.track) state.tracks[idx] = res.track;
        toast('已保存曲目信息。');
        app.closeDialog();
        renderTracksView();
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
        await loadTracks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderTracksView() {
    const main = document.getElementById('main-content');
    const rows = state.tracks;
    const selectedCount = state.selectedIds.size;
    const totalPages = state.total > 0 ? Math.max(1, Math.ceil(state.total / state.pageSize)) : null;

    main.innerHTML = `
      ${renderCatalogTabs('tracks', `
        <button type="button" id="cat-reconcile-btn" class="btn btn-sm">全量核验/补全元数据</button>
        <a class="btn btn-sm" href="/api/catalog/export?source=${encodeURIComponent(state.source)}&q=${encodeURIComponent(state.q)}&format=csv">导出 CSV</a>
        <a class="btn btn-sm" href="/api/catalog/export?source=${encodeURIComponent(state.source)}&q=${encodeURIComponent(state.q)}&format=json">导出 JSON</a>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="cat-search" class="search-input search-input-full" type="search" placeholder="搜索歌名、歌手、专辑..." value="${esc(state.q)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.source === 'all' && !state.missingLoudnessOnly ? 'active' : ''}" data-source="all">全部${state.allTotal != null ? ` (${state.allTotal})` : ''}</button>
            <button type="button" class="seg-btn ${state.source === 'local' && !state.missingLoudnessOnly ? 'active' : ''}" data-source="local">本地源</button>
            <button type="button" class="seg-btn ${state.source === 'youtube' && !state.missingLoudnessOnly ? 'active' : ''}" data-source="youtube">YouTube Music</button>
          </div>
          <label class="check-row" style="margin-left:4px">
            <input type="checkbox" id="cat-missing-loudness" ${state.missingLoudnessOnly ? 'checked' : ''} />
            <span>仅看缺响度（本地）</span>
          </label>
        </div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:32px"><input type="checkbox" id="cat-check-all" ${rows.length && selectedCount === rows.length ? 'checked' : ''} /></th>
              <th>曲目（双击封面试听）</th>
              <th>来源</th>
              <th>专辑</th>
              <th>语种</th>
              <th>时长</th>
              <th>响度</th>
              <th style="width:68px"></th>
            </tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const checked = state.selectedIds.has(t.id);
              const isYt = t.source === 'youtube';
              const gain = t.trackGainDb ?? t.loudness?.trackGainDb;
              const avail = typeof t.availability === 'object' ? t.availability?.status : t.availability;
              return `
                <tr data-track-id="${esc(t.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="row-check" data-id="${esc(t.id)}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-dbl-play' })}
                      <div>
                        <div class="track-title">${esc(t.title)}</div>
                        <div class="track-sub">${esc(t.artist || '未知歌手')}${avail && avail !== 'available' ? ` · ${esc(avail)}` : ''}</div>
                      </div>
                    </div>
                  </td>
                  <td><span class="source-pill ${isYt ? 'youtube' : ''}">${isYt ? 'YT' : '本地'}</span></td>
                  <td>${esc(t.album || '—')}</td>
                  <td>${esc(t.language || '—')}</td>
                  <td>${formatDuration(t.duration)}</td>
                  <td>${gain != null ? `${Number(gain).toFixed(1)} dB` : '—'}</td>
                  <td><button type="button" class="btn btn-sm edit-track-btn" data-id="${esc(t.id)}">编辑</button></td>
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
          <div style="display:flex;gap:8px">
            <button type="button" id="cat-clear-sel" class="btn btn-sm">取消选择</button>
            <button type="button" id="cat-open-batch" class="btn btn-primary btn-sm">批量编辑 / 删除</button>
          </div>
        </div>` : ''}
    `;

    bindCatalogTabClicks();
    let searchTimer;
    document.getElementById('cat-search')?.addEventListener('input', (e) => {
      state.q = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-source]').forEach((btn) => btn.addEventListener('click', () => {
      state.source = btn.dataset.source;
      state.missingLoudnessOnly = false;
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('cat-missing-loudness')?.addEventListener('change', (e) => {
      state.missingLoudnessOnly = e.target.checked;
      loadTracks({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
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
    document.getElementById('cat-reconcile-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/catalog/reconcile', { method: 'POST', body: { full: true, recoverSource: true } });
        toast('已启动全量元数据核验与补全任务，可在「任务队列」查看进度。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('cat-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) rows.forEach((r) => state.selectedIds.add(r.id));
      else state.selectedIds.clear();
      renderTracksView();
    });
    document.getElementById('cat-clear-sel')?.addEventListener('click', () => {
      state.selectedIds.clear();
      renderTracksView();
    });
    document.getElementById('cat-open-batch')?.addEventListener('click', openBatchEditDialog);
    main.querySelectorAll('.row-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedIds.add(cb.dataset.id);
      else state.selectedIds.delete(cb.dataset.id);
      renderTracksView();
    }));
    main.querySelectorAll('[data-dbl-play]').forEach((el) => {
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        const track = state.tracks.find((t) => t.id === el.dataset.dblPlay);
        if (track) app.playRemoteTrack(track);
      });
    });
    main.querySelectorAll('.edit-track-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = state.tracks.find((t) => t.id === btn.dataset.id);
      if (track) openSingleTrackDialog(track);
    }));
    main.querySelectorAll('tbody tr[data-track-id]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.trackId;
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else state.selectedIds.add(id);
      renderTracksView();
    }));
  }

  function openIngestEditDialog(file) {
    app.openDialog('入库前编辑元数据', `
      <form id="ingest-edit-form" class="form-stack">
        <div class="track-sub">文件：<code>${esc(file.path)}</code></div>
        <label class="field"><span>歌名</span><input name="title" value="${esc(file.title || '')}" required /></label>
        <div class="form-row-2">
          <label class="field"><span>歌手</span><input name="artist" value="${esc(file.artist || '')}" /></label>
          <label class="field"><span>专辑</span><input name="album" value="${esc(file.album || '')}" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>语种</span>${langSelectHtml('language', file.language || '')}</label>
          <label class="field"><span>年份</span><input name="year" type="number" value="${esc(file.year ?? '')}" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>轨号</span><input name="trackNumber" type="number" min="1" value="${esc(file.trackNumber ?? '')}" /></label>
          <label class="field"><span>碟号</span><input name="discNumber" type="number" min="1" value="${esc(file.discNumber ?? '')}" /></label>
        </div>
        ${file.hasCover ? `
          <label class="check-row">
            <input type="checkbox" name="includeCover" ${file.includeCover !== false ? 'checked' : ''} />
            <span>同时上传内嵌封面</span>
          </label>` : ''}
        <div class="form-actions">
          <button type="button" id="ing-edit-cancel" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">确定</button>
        </div>
      </form>
    `);
    document.getElementById('ing-edit-cancel')?.addEventListener('click', app.closeDialog);
    document.getElementById('ingest-edit-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      file.title = String(fd.get('title') || '').trim() || file.title;
      file.artist = String(fd.get('artist') || '').trim();
      file.album = String(fd.get('album') || '').trim();
      file.language = String(fd.get('language') || '');
      file.year = String(fd.get('year') || '').trim() ? Number(fd.get('year')) : null;
      file.trackNumber = String(fd.get('trackNumber') || '').trim() ? Number(fd.get('trackNumber')) : null;
      file.discNumber = String(fd.get('discNumber') || '').trim() ? Number(fd.get('discNumber')) : null;
      if (file.hasCover) file.includeCover = fd.get('includeCover') === 'on';
      app.closeDialog();
      renderIngestView();
    });
  }

  function renderIngestView() {
    const main = document.getElementById('main-content');
    const needle = state.ingestQ.trim().toLowerCase();
    const files = state.scannedFiles.filter((f) => {
      if (state.ingestFilter === 'dup' && !f.duplicates?.length) return false;
      if (state.ingestFilter === 'clean' && f.duplicates?.length) return false;
      if (!needle) return true;
      return [f.title, f.artist, f.album, f.path].filter(Boolean).join(' ').toLowerCase().includes(needle);
    });
    const totalPages = Math.max(1, Math.ceil(files.length / state.ingestPageSize));
    if (state.ingestPage >= totalPages) state.ingestPage = 0;
    const start = state.ingestPage * state.ingestPageSize;
    const pageFiles = files.slice(start, start + state.ingestPageSize);

    main.innerHTML = `
      <div class="page-header">
        <h1>本地目录批量入库</h1>
        <span class="track-sub">FFmpeg：${state.ffmpeg.available ? '可用' : '未检测到'}</span>
      </div>
      <div class="section-card">
        <div class="toolbar-stack" style="margin-bottom:0">
          <div class="toolbar-row">
            <input id="ingest-path" class="search-input search-input-full" placeholder="输入本机音乐目录绝对路径，例如 D:\\Music\\Albums" value="${esc(state.scannedPath)}" />
            <button type="button" id="ingest-scan-btn" class="btn btn-primary">扫描目录</button>
          </div>
          ${state.scannedFiles.length ? `
            <div class="toolbar-row">
              <label class="check-row"><input type="checkbox" id="ingest-loudness" ${state.ffmpeg.available ? 'checked' : 'disabled'} /><span>入库前 FFmpeg 测响度</span></label>
              <select id="ingest-mode" class="btn btn-sm">
                <option value="auto">上传通道：自动（>100MB 走 R2 直传）</option>
                <option value="worker">强制经 Worker（≤100MB）</option>
                <option value="direct">强制 R2 S3 直传</option>
              </select>
              <button type="button" id="ingest-start-btn" class="btn btn-primary" style="margin-left:auto">开始入库（已选 ${state.selectedLocalIds.size} 首）</button>
            </div>` : ''}
        </div>
      </div>
      ${state.scannedFiles.length ? `
        <div class="toolbar-stack">
          <div class="toolbar-row">
            <input id="ingest-search" class="search-input search-input-full" type="search" placeholder="筛选已扫描曲目（歌名、歌手、专辑、路径）…" value="${esc(state.ingestQ)}" />
          </div>
          <div class="toolbar-row">
            <div class="segmented" role="tablist">
              <button type="button" class="seg-btn ${state.ingestFilter === 'all' ? 'active' : ''}" data-iflt="all">全部 (${state.scannedFiles.length})</button>
              <button type="button" class="seg-btn ${state.ingestFilter === 'clean' ? 'active' : ''}" data-iflt="clean">无重复</button>
              <button type="button" class="seg-btn ${state.ingestFilter === 'dup' ? 'active' : ''}" data-iflt="dup">疑似重复</button>
            </div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:32px"><input type="checkbox" id="ingest-check-all" ${files.length && files.every((f) => state.selectedLocalIds.has(f.id)) ? 'checked' : ''} /></th>
                <th>文件 / 歌名（双击封面试听）</th>
                <th>歌手</th>
                <th>专辑</th>
                <th>语种</th>
                <th>大小</th>
                <th>查重</th>
                <th style="width:68px"></th>
              </tr>
            </thead>
            <tbody>
              ${pageFiles.map((f) => `
                <tr>
                  <td><input type="checkbox" class="local-check" data-id="${esc(f.id)}" ${state.selectedLocalIds.has(f.id) ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${coverThumbHtml({
                        src: f.hasCover ? `/api/local/file/${encodeURIComponent(f.id)}/cover` : '',
                        id: f.id,
                        attr: 'data-local-dbl',
                      })}
                      <div>
                        <div class="track-title">${esc(f.title)}</div>
                        <div class="track-sub">${esc(f.path)}</div>
                      </div>
                    </div>
                  </td>
                  <td>${esc(f.artist || '—')}</td>
                  <td>${esc(f.album || '—')}</td>
                  <td>${esc(f.language || '—')}</td>
                  <td>${formatBytes(f.size)}</td>
                  <td>${f.duplicates?.length ? `<span class="source-pill warn" title="${esc(f.duplicates.map((d) => `${d.title} - ${d.artist}`).join('\n'))}">疑似重复 (${f.duplicates.length})</span>` : '<span class="track-sub">无</span>'}</td>
                  <td><button type="button" class="btn btn-sm edit-ingest-btn" data-id="${esc(f.id)}">编辑</button></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="pagination-bar">
          <span class="track-sub">筛选匹配 ${files.length} 首 · 已选 ${state.selectedLocalIds.size} 首</span>
          <div class="pagination-controls">
            <button type="button" id="ing-prev" class="btn btn-sm" ${state.ingestPage === 0 ? 'disabled' : ''}>上一页</button>
            <span class="page-indicator">第 ${state.ingestPage + 1} / ${totalPages} 页</span>
            <button type="button" id="ing-next" class="btn btn-sm" ${state.ingestPage + 1 < totalPages ? '' : 'disabled'}>下一页</button>
          </div>
        </div>` : '<div class="empty-state">输入本地目录路径后点击扫描，即可双击封面试听、编辑标签、查重再批量入库。</div>'}
    `;

    document.getElementById('ingest-scan-btn')?.addEventListener('click', async () => {
      const path = document.getElementById('ingest-path')?.value?.trim();
      if (!path) return toast('请输入目录路径。', 'error');
      try {
        const res = await api('/api/local/scan', { method: 'POST', body: { path, checkDuplicates: true } });
        state.scannedPath = res.path;
        state.scannedFiles = res.files || [];
        state.ingestPage = 0;
        state.ingestQ = '';
        state.ingestFilter = 'all';
        state.ffmpeg = res.ffmpeg || { available: false };
        state.selectedLocalIds = new Set(state.scannedFiles.filter((f) => !f.duplicates?.length).map((f) => f.id));
        toast(`扫描完成：发现 ${state.scannedFiles.length} 首音频。`);
        renderIngestView();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('ingest-search')?.addEventListener('input', (e) => {
      state.ingestQ = e.target.value;
      state.ingestPage = 0;
      renderIngestView();
    });
    main.querySelectorAll('[data-iflt]').forEach((btn) => btn.addEventListener('click', () => {
      state.ingestFilter = btn.dataset.iflt;
      state.ingestPage = 0;
      renderIngestView();
    }));
    document.getElementById('ingest-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) files.forEach((f) => state.selectedLocalIds.add(f.id));
      else files.forEach((f) => state.selectedLocalIds.delete(f.id));
      renderIngestView();
    });
    main.querySelectorAll('.local-check').forEach((cb) => cb.addEventListener('change', () => {
      if (cb.checked) state.selectedLocalIds.add(cb.dataset.id);
      else state.selectedLocalIds.delete(cb.dataset.id);
      renderIngestView();
    }));
    main.querySelectorAll('[data-local-dbl]').forEach((el) => el.addEventListener('dblclick', () => {
      const file = state.scannedFiles.find((f) => f.id === el.dataset.localDbl);
      if (file) app.playLocalFile(file);
    }));
    main.querySelectorAll('.edit-ingest-btn').forEach((btn) => btn.addEventListener('click', () => {
      const file = state.scannedFiles.find((f) => f.id === btn.dataset.id);
      if (file) openIngestEditDialog(file);
    }));
    document.getElementById('ing-prev')?.addEventListener('click', () => { state.ingestPage = Math.max(0, state.ingestPage - 1); renderIngestView(); });
    document.getElementById('ing-next')?.addEventListener('click', () => { state.ingestPage = Math.min(totalPages - 1, state.ingestPage + 1); renderIngestView(); });
    document.getElementById('ingest-start-btn')?.addEventListener('click', async () => {
      const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
      if (!chosen.length) return toast('请至少选择一首本地音频。', 'error');
      const measureLoudness = Boolean(document.getElementById('ingest-loudness')?.checked);
      const uploadMode = document.getElementById('ingest-mode')?.value || 'auto';
      try {
        await api('/api/local/ingest', { method: 'POST', body: { items: chosen, measureLoudness, uploadMode } });
        toast(`已启动批量入库任务（${chosen.length} 首），可在「任务队列」查看进度。`);
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderLoudnessView() {
    const main = document.getElementById('main-content');
    main.innerHTML = '<div class="empty-state">正在检查 FFmpeg 与待补算曲目...</div>';
    const [ffmpeg, pending] = await Promise.all([
      api('/api/loudness/check'),
      api('/api/catalog/tracks?missingLoudness=1&limit=50'),
    ]);
    state.ffmpeg = ffmpeg;
    const tracks = pending.tracks || [];
    main.innerHTML = `
      <div class="page-header">
        <h1>存量响度补算</h1>
        <div class="row-actions">
          <select id="loudness-limit" class="btn btn-sm" aria-label="每批数量">
            <option value="50">每批 50 首</option>
            <option value="100" selected>每批 100 首</option>
            <option value="300">每批 300 首</option>
            <option value="500">每批 500 首</option>
          </select>
          <button type="button" id="loudness-start-btn" class="btn btn-primary" ${ffmpeg.available && tracks.length ? '' : 'disabled'}>启动批量补算</button>
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">本机 FFmpeg</div><div class="stat-value">${ffmpeg.available ? '已就绪' : '未安装'}</div></div>
        <div class="stat-card"><div class="stat-label">待补算本地曲目</div><div class="stat-value">${pending.total ?? tracks.length}</div></div>
      </div>
      <div class="section-card">
        <div class="section-card-head"><h3>待补算预览（双击封面试听）</h3></div>
        ${tracks.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>曲目</th><th>歌手</th><th>时长</th><th style="width:96px"></th></tr></thead><tbody>
          ${tracks.map((t) => `
            <tr>
              <td><div class="track-cell">${coverThumbHtml({ src: coverSrc(t.coverUrl), id: t.id, attr: 'data-loud-dbl' })}<span>${esc(t.title)}</span></div></td>
              <td>${esc(t.artist || '—')}</td>
              <td>${formatDuration(t.duration)}</td>
              <td><button type="button" class="btn btn-sm loud-one-btn" data-id="${esc(t.id)}" ${ffmpeg.available ? '' : 'disabled'}>单首补算</button></td>
            </tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state">所有本地曲目均已具备响度数据。</div>'}
      </div>
    `;
    main.querySelectorAll('[data-loud-dbl]').forEach((el) => el.addEventListener('dblclick', () => {
      const track = tracks.find((t) => t.id === el.dataset.loudDbl);
      if (track) app.playRemoteTrack(track);
    }));
    main.querySelectorAll('.loud-one-btn').forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '测算中…';
      try {
        const res = await api(`/api/loudness/track/${encodeURIComponent(btn.dataset.id)}`, { method: 'POST', body: {} });
        toast(`响度已补算：${Number(res.trackGainDb).toFixed(1)} dB`);
        await renderLoudnessView();
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
        btn.textContent = '单首补算';
      }
    }));
    document.getElementById('loudness-start-btn')?.addEventListener('click', async () => {
      const limit = Number(document.getElementById('loudness-limit')?.value || 100);
      try {
        await api('/api/loudness/backfill', { method: 'POST', body: { limit } });
        toast(`已启动响度补算任务（最多 ${limit} 首）。`);
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  return {
    reset() {
      state.tracks = [];
      state.allTotal = null;
      state.pageIndex = 0;
      state.cursorHistory = [''];
      state.selectedIds.clear();
      state.scannedFiles = [];
      state.selectedLocalIds.clear();
      entities.reset();
    },
    showCatalog: () => switchCatalogTab(state.catalogTab || 'tracks'),
    showIngest: () => renderIngestView(),
    showLoudness: () => renderLoudnessView(),
  };
}
