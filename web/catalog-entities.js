import { api, apiUpload, coverSrc, coverThumbHtml, esc, formatDuration, sourceBadgeHtml, sourceLabel, toast } from './api.js';
import { mountSingleEntityPicker } from './catalog-pickers.js';

function parseAliases(raw) {
  return String(raw || '')
    .split(/[\n,，]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createEntityCatalogViews(app, renderCatalogTabs) {
  const state = {
    artistSource: 'all',
    artistMerge: 'all',
    artistQ: '',
    artistPage: 0,
    artistPageSize: 50,
    artists: [],
    mergedGroups: [],
    artistLoaded: false,
    artistHasNext: false,
    mergeRevision: 0,
    mergedGroupCount: 0,
    selectedArtistIds: new Set(),
    albumSource: 'all',
    albumQ: '',
    albumPage: 0,
    albumPageSize: 50,
    albums: [],
    albumLoaded: false,
    albumHasNext: false,
  };

  async function loadArtists({ resetPage = false, keepSelection = false } = {}) {
    if (resetPage) state.artistPage = 0;
    const offset = state.artistPage * state.artistPageSize;
    const params = new URLSearchParams({
      source: state.artistSource,
      merge: state.artistMerge,
      offset: String(offset),
      limit: String(state.artistPageSize),
    });
    if (state.artistQ.trim()) params.set('q', state.artistQ.trim());
    const data = await api(`/api/catalog/artists?${params.toString()}`);
    state.artists = data.artists || [];
    state.mergedGroups = data.mergedGroups || [];
    state.artistLoaded = true;
    state.artistHasNext = data.nextOffset != null;
    state.mergeRevision = data.mergeRevision ?? 0;
    state.mergedGroupCount = data.mergedGroupCount ?? 0;
    if (!keepSelection) state.selectedArtistIds.clear();

    const opt = document.querySelector('#artist-merge-filter option[value="merged"]');
    if (opt) opt.textContent = `已合并分组（${state.mergedGroupCount} 组）`;
    if (document.getElementById('artist-content')) renderArtistsBody();
    else renderArtistsShell();
  }

  async function showArtists({ forceReload = false } = {}) {
    renderArtistsShell();
    if (!state.artistLoaded || forceReload) {
      const box = document.getElementById('artist-content');
      if (box) box.innerHTML = '<div class="empty-state">正在加载歌手列表…</div>';
      await loadArtists({ keepSelection: !forceReload });
    } else {
      renderArtistsBody();
    }
  }

  async function unlinkArtist(childId, childName = '') {
    if (!confirm(`确定将「${childName || childId}」移出合并分组？`)) return;
    try {
      const latest = await api('/api/catalog/artist-links');
      await api('/api/catalog/artist-links', {
        method: 'PUT',
        body: { artistId: childId, canonicalArtistId: null, expectedRevision: latest.revision ?? state.mergeRevision },
      });
      toast('已撤销该歌手合并关联。');
      app.closeDialog();
      await loadArtists();
    } catch (err) { toast(err.message, 'error'); }
  }

  async function openArtistEditor(artistOrId, onSaved) {
    let artist = typeof artistOrId === 'string'
      ? state.artists.find((a) => a.id === artistOrId) || null
      : artistOrId;
    if (typeof artistOrId === 'string' && !artist) {
      app.openDialog('加载歌手信息…', '<div class="empty-state">正在读取歌手详情…</div>');
      try {
        const res = await api(`/api/catalog/artists/${encodeURIComponent(artistOrId)}/detail`);
        artist = res?.detail?.artist || res?.artist || null;
      } catch (err) {
        app.closeDialog();
        return toast(err.message, 'error');
      }
      if (!artist) {
        app.closeDialog();
        return toast('未找到对应歌手记录。', 'error');
      }
    }
    openArtistDialog(artist, onSaved);
  }

  function openArtistDialog(artist, onSaved) {
    const isNew = !artist;
    const isChild = !isNew && artist.mergeRole === 'child';
    const isLocal = isNew || artist.source === 'local';
    let photoRevision = 0;

    app.openDialog(isNew ? '新建本地歌手' : `编辑歌手（${sourceLabel(artist.source)}）`, `
      <form id="artist-edit-form" class="form-stack">
        ${isNew
          ? '<label class="field"><span>原始歌手名</span><input name="name" required /></label>'
          : `<div class="dialog-entity-head">
              ${coverThumbHtml({ src: coverSrc(artist.coverUrl), round: true })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(artist.displayName || artist.name)} ${sourceBadgeHtml(artist.source)}</div>
                <div class="track-sub">原名：${esc(artist.originalName || artist.name)} · <code>${esc(artist.id)}</code></div>
              </div>
            </div>`}
        ${isChild
          ? `<div class="readonly-box">该歌手已并入主歌手「<strong>${esc(artist.canonicalArtistName || artist.canonicalArtistId)}</strong>」，外部统一展示主歌手名称。
              <button type="button" id="dlg-unlink-self" class="btn btn-sm" style="margin-left:8px">撤销合并</button>
             </div>`
          : `<label class="field"><span>展示名（留空使用原始名）</span><input name="displayName" value="${esc(artist?.displayName || '')}" /></label>`}
        <label class="field"><span>别名（逗号或换行分隔，用于搜索与归并）</span><textarea name="aliases" placeholder="例如：周董, Jay Chou">${esc((artist?.aliases || []).join('\n'))}</textarea></label>
        ${isLocal ? `
          <label class="check-row">
            <input type="checkbox" name="defaultForName" ${artist?.defaultForName ? 'checked' : ''} />
            <span>设为同名本地歌手默认项</span>
          </label>` : ''}
        ${!isNew && isLocal ? `
          <div class="modal-section">
            <div class="modal-section-title">本地歌手写真 / 头像</div>
            <div class="row-actions">
              <button type="button" id="artist-photo-auto" class="btn btn-sm">自动获取高清写真</button>
              <label class="btn btn-sm cover-upload-label">
                手动上传写真
                <input type="file" id="artist-photo-upload" accept="image/jpeg,image/png,image/webp" class="hidden" />
              </label>
            </div>
          </div>` : ''}
        ${!isNew && !isChild ? `
          <div class="modal-section">
            <div class="modal-section-title">合并其他歌手到此身份（支持跨页全局搜索）</div>
            <input type="search" id="dlg-merge-search" placeholder="输入歌手名、别名或 ID 搜索合并候选…" />
            <div id="dlg-merge-candidates" class="form-stack" style="gap:6px"></div>
            ${artist.mergedChildren?.length ? `
              <div class="modal-section-title" style="margin-top:4px">已并入的来源（${artist.mergedChildren.length}）</div>
              <div class="merge-chip-list">
                ${artist.mergedChildren.map((c) => `
                  <span class="merge-chip">
                    ${esc(c.name)} ${sourceBadgeHtml(c.source)}
                    <button type="button" class="dlg-unlink-child" data-cid="${esc(c.id)}" data-cname="${esc(c.name)}" title="撤销合并">✕</button>
                  </span>`).join('')}
              </div>` : ''}
          </div>` : ''}
        <div class="form-actions">
          <button type="button" id="artist-cancel-btn" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">${isNew ? '创建歌手' : '保存修改'}</button>
        </div>
      </form>
    `);

    if (!isNew && isLocal) {
      api(`/api/catalog/artists/${encodeURIComponent(artist.id)}/detail`)
        .then((res) => { photoRevision = Number(res?.detail?.photoRevision || 0); })
        .catch(() => {});
      document.getElementById('artist-photo-auto')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '获取中…';
        try {
          await api(`/api/catalog/artists/${encodeURIComponent(artist.id)}/photo/auto`, { method: 'POST', body: {} });
          toast('已自动更新歌手写真。');
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onSaved) onSaved();
        } catch (err) { toast(err.message, 'error'); }
        btn.disabled = false;
        btn.textContent = '自动获取高清写真';
      });
      document.getElementById('artist-photo-upload')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          toast('正在上传歌手写真…');
          await apiUpload(`/api/catalog/artists/${encodeURIComponent(artist.id)}/photo/upload?expectedRevision=${photoRevision}`, file);
          toast('歌手写真已更新。');
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onSaved) onSaved();
        } catch (err) { toast(err.message, 'error'); }
      });
    }

    document.getElementById('dlg-unlink-self')?.addEventListener('click', () => unlinkArtist(artist.id, artist.displayName || artist.name));
    document.querySelectorAll('.dlg-unlink-child').forEach((btn) => {
      btn.addEventListener('click', () => unlinkArtist(btn.dataset.cid, btn.dataset.cname));
    });

    if (!isNew && !isChild) {
      let mergeTimer = null;
      const searchEl = document.getElementById('dlg-merge-search');
      const candBox = document.getElementById('dlg-merge-candidates');
      const runCandidateSearch = async (q) => {
        const trimmed = q.trim();
        if (!trimmed) { candBox.innerHTML = ''; return; }
        candBox.innerHTML = '<div class="track-sub">搜索中…</div>';
        try {
          const res = await api(`/api/catalog/artist-links?q=${encodeURIComponent(trimmed)}`);
          const list = (res.artists || []).filter((c) => c.id !== artist.id && (!c.canonicalArtistId || c.canonicalArtistId === c.id));
          if (!list.length) {
            candBox.innerHTML = '<div class="track-sub">未找到可合并的候选歌手。</div>';
            return;
          }
          candBox.innerHTML = list.slice(0, 8).map((c) => `
            <div class="candidate-card" data-cand-id="${esc(c.id)}">
              <div style="flex:1;min-width:0">
                <div><strong>${esc(c.displayName || c.name)}</strong> ${sourceBadgeHtml(c.source)}</div>
                <div class="track-sub" data-samples="${esc(c.id)}">点击查看代表作…</div>
              </div>
              <button type="button" class="btn btn-sm do-quick-merge" data-id="${esc(c.id)}" data-name="${esc(c.displayName || c.name)}" data-source="${esc(c.source || 'local')}">并入当前</button>
            </div>
          `).join('');
          candBox.querySelectorAll('.candidate-card').forEach((card) => {
            card.addEventListener('click', async (ev) => {
              if (ev.target.closest('.do-quick-merge')) return;
              const cid = card.dataset.candId;
              const sampleEl = card.querySelector(`[data-samples="${cid}"]`);
              if (!sampleEl || sampleEl.dataset.loaded) return;
              sampleEl.dataset.loaded = '1';
              sampleEl.textContent = '加载代表作…';
              try {
                const detail = await api(`/api/catalog/artists/${encodeURIComponent(cid)}/detail`);
                const songs = (detail?.detail?.tracks || []).slice(0, 3).map((t) => t.title);
                sampleEl.textContent = songs.length ? `代表作：${songs.join(' / ')}` : '暂无关联曲目';
              } catch { sampleEl.textContent = '无法读取代表作'; }
            });
          });
          candBox.querySelectorAll('.do-quick-merge').forEach((btn) => {
            btn.addEventListener('click', async () => {
              if (!confirm(`将「${btn.dataset.name}」并入主歌手「${artist.displayName || artist.name}」？`)) return;
              try {
                const resMerge = await api('/api/catalog/artist-links/batch-merge', {
                  method: 'POST',
                  body: { canonicalArtistId: artist.id, artistIds: [btn.dataset.id] },
                });
                toast(`已并入：成功 ${resMerge.succeeded}，失败 ${resMerge.failed}`);
                btn.closest('.candidate-card')?.remove();
                if (state.artistLoaded) await loadArtists({ keepSelection: true });
              } catch (err) { toast(err.message, 'error'); }
            });
          });
        } catch (err) { candBox.innerHTML = `<div class="track-sub">${esc(err.message)}</div>`; }
      };
      searchEl?.addEventListener('input', () => {
        clearTimeout(mergeTimer);
        mergeTimer = setTimeout(() => runCandidateSearch(searchEl.value), 250);
      });
    }

    document.getElementById('artist-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('artist-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        const body = {
          aliases: parseAliases(fd.get('aliases')),
          ...(isLocal ? { defaultForName: fd.get('defaultForName') === 'on' } : {}),
        };
        if (!isChild) body.displayName = String(fd.get('displayName') || '').trim();
        if (isNew) {
          body.name = String(fd.get('name') || '').trim();
          await api('/api/catalog/artists', { method: 'POST', body });
          toast('已创建本地歌手。');
        } else {
          body.expectedUpdatedAt = artist.updatedAt;
          await api(`/api/catalog/artists/${encodeURIComponent(artist.id)}`, { method: 'PATCH', body });
          toast('歌手信息已更新。');
        }
        app.closeDialog();
        if (state.artistLoaded) await loadArtists({ keepSelection: true });
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function openMergeDialog(selectedList) {
    const defaultPrimary = selectedList.find((a) => a.mergeRole === 'primary')?.id
      || selectedList.find((a) => a.source === 'local')?.id
      || selectedList[0]?.id;
    app.openDialog(`合并 ${selectedList.length} 位歌手`, `
      <form id="artist-merge-form" class="form-stack">
        <div class="track-sub">请选择保留哪一位作为<strong>主歌手（规范身份）</strong>，其余歌手将合并到该主歌手下（随时可撤销）：</div>
        <div class="form-stack" style="gap:8px">
          ${selectedList.map((a) => `
            <label class="gate-profile-card" style="padding:10px 12px">
              <span style="display:flex;align-items:center;gap:10px">
                <input type="radio" name="primaryId" value="${esc(a.id)}" ${a.id === defaultPrimary ? 'checked' : ''} />
                <span>
                  <strong>${esc(a.displayName || a.name)}</strong>
                  <span class="track-sub" style="display:block">${esc(a.id)}</span>
                </span>
              </span>
              ${sourceBadgeHtml(a.source)}
            </label>
          `).join('')}
        </div>
        <div class="form-actions">
          <button type="button" id="merge-cancel-btn" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">确认合并</button>
        </div>
      </form>
    `);
    document.getElementById('merge-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('artist-merge-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const canonicalArtistId = String(fd.get('primaryId') || '');
      const artistIds = selectedList.map((a) => a.id).filter((id) => id !== canonicalArtistId);
      if (!canonicalArtistId || !artistIds.length) return;
      try {
        const res = await api('/api/catalog/artist-links/batch-merge', {
          method: 'POST',
          body: { canonicalArtistId, artistIds },
        });
        toast(`合并完成：成功 ${res.succeeded}，失败 ${res.failed}`);
        app.closeDialog();
        await loadArtists();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderMergeCell(a) {
    if (a.mergeRole === 'child') {
      return `<span class="source-pill warn" title="已并入 ${esc(a.canonicalArtistName || a.canonicalArtistId)}">已并入 → ${esc(a.canonicalArtistName || a.canonicalArtistId)}</span>`;
    }
    if (a.mergeRole === 'primary' && a.mergedChildren?.length) {
      return `<span class="source-pill ok">主歌手 · 已并入 ${a.mergedChildren.length} 位</span>`;
    }
    return a.defaultForName ? '<span class="source-pill">同名默认</span>' : '<span class="track-sub">未合并</span>';
  }

  function renderMergedGroupsView() {
    if (!state.mergedGroups.length) {
      return '<div class="empty-state">暂无已合并的歌手分组</div>';
    }
    return `
      <div class="merge-group-list">
        ${state.mergedGroups.map((g) => {
          const p = g.primary;
          const pImg = coverSrc(p.coverUrl);
          return `
            <div class="merge-group-card">
              <div class="merge-group-head">
                <div class="track-cell" style="min-width:0;flex:1">
                  ${pImg ? `<img class="track-thumb round" src="${esc(pImg)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round"></div>'}
                  <div style="min-width:0">
                    <div class="merge-group-title-row">
                      <span class="track-title">${esc(p.displayName || p.name)}</span>
                      ${sourceBadgeHtml(p.source)}
                      <span class="source-pill ok">主歌手 · 已并入 ${g.children.length} 个来源</span>
                    </div>
                    <div class="track-sub">
                      ${p.displayName && p.displayName !== p.originalName ? `原名：${esc(p.originalName)} · ` : ''}${p.aliases?.length ? `别名：${esc(p.aliases.join(' / '))}` : esc(p.id)}
                    </div>
                  </div>
                </div>
                <div class="row-actions">
                  <button type="button" class="btn btn-sm edit-artist-btn" data-id="${esc(p.id)}">编辑 / 合并更多</button>
                </div>
              </div>
              <div class="merge-group-children">
                ${g.children.map((c) => {
                  const cImg = coverSrc(c.coverUrl);
                  return `
                    <div class="merge-child-row">
                      <div class="track-cell" style="min-width:0;flex:1">
                        <span class="merge-branch-icon" aria-hidden="true">↳</span>
                        ${cImg ? `<img class="track-thumb round" style="width:28px;height:28px;flex:0 0 28px" src="${esc(cImg)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round" style="width:28px;height:28px;flex:0 0 28px"></div>'}
                        <div style="min-width:0">
                          <div class="merge-group-title-row">
                            <span style="font-weight:500">${esc(c.displayName || c.name)}</span>
                            ${sourceBadgeHtml(c.source)}
                          </div>
                          <div class="track-sub">${c.aliases?.length ? `别名：${esc(c.aliases.join(' / '))}` : esc(c.id)}</div>
                        </div>
                      </div>
                      <div class="row-actions">
                        <button type="button" class="btn btn-sm edit-artist-btn" data-id="${esc(c.id)}">编辑</button>
                        <button type="button" class="btn btn-sm unlink-artist-btn" data-cid="${esc(c.id)}" data-cname="${esc(c.displayName || c.name)}">移出合并</button>
                      </div>
                    </div>`;
                }).join('')}
              </div>
            </div>`;
        }).join('')}
      </div>
    `;
  }

  function getSources() {
    const list = app.getState().sources || [];
    if (list.length) return list;
    return [
      { id: 'local', label: '本地源', enabled: true },
      { id: 'youtube', label: 'YouTube Music', enabled: true },
    ];
  }

  function renderArtistsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('artists', `
        <button type="button" id="artist-refresh-btn" class="btn btn-sm">刷新</button>
        <button type="button" id="artist-create-btn" class="btn btn-primary btn-sm">新建本地歌手</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="artist-search" class="search-input search-input-full" type="search" placeholder="搜索歌手名、别名或合并主歌手..." value="${esc(state.artistQ)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.artistSource === 'all' ? 'active' : ''}" data-asrc="all">全部</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.artistSource === s.id ? 'active' : ''}" data-asrc="${esc(s.id)}">${esc(s.label)}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
          </div>
          <select id="artist-merge-filter" class="btn btn-sm" aria-label="合并状态筛选">
            <option value="all" ${state.artistMerge === 'all' ? 'selected' : ''}>全部合并状态</option>
            <option value="merged" ${state.artistMerge === 'merged' ? 'selected' : ''}>已合并分组（${state.mergedGroupCount} 组）</option>
            <option value="unmerged" ${state.artistMerge === 'unmerged' ? 'selected' : ''}>未合并</option>
          </select>
        </div>
      </div>
      <div id="artist-content"></div>
    `;

    let timer;
    document.getElementById('artist-search')?.addEventListener('input', (e) => {
      state.artistQ = e.target.value;
      clearTimeout(timer);
      timer = setTimeout(() => loadArtists({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-asrc]').forEach((btn) => btn.addEventListener('click', () => {
      state.artistSource = btn.dataset.asrc;
      main.querySelectorAll('[data-asrc]').forEach((b) => b.classList.toggle('active', b === btn));
      loadArtists({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('artist-merge-filter')?.addEventListener('change', (e) => {
      state.artistMerge = e.target.value;
      loadArtists({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('artist-refresh-btn')?.addEventListener('click', () => {
      loadArtists({ keepSelection: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('artist-create-btn')?.addEventListener('click', () => openArtistDialog(null));
  }

  function renderArtistsBody() {
    const box = document.getElementById('artist-content');
    if (!box) return;
    const selectedCount = state.selectedArtistIds.size;
    const isMergedView = state.artistMerge === 'merged';

    box.innerHTML = `
      ${isMergedView ? renderMergedGroupsView() : `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:34px"><input type="checkbox" id="artist-check-all" ${state.artists.length && selectedCount === state.artists.length ? 'checked' : ''} /></th>
              <th>歌手</th>
              <th>来源</th>
              <th>别名</th>
              <th>合并状态</th>
              <th style="width:72px"></th>
            </tr>
          </thead>
          <tbody>
            ${state.artists.length ? state.artists.map((a) => {
              const checked = state.selectedArtistIds.has(a.id);
              const img = coverSrc(a.coverUrl);
              return `
                <tr data-aid="${esc(a.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="artist-check" data-id="${esc(a.id)}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${img ? `<img class="track-thumb round" src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round"></div>'}
                      <div>
                        <div class="track-title">${esc(a.displayName || a.name)}</div>
                        <div class="track-sub">${a.displayName && a.displayName !== a.originalName ? `原名：${esc(a.originalName)}` : esc(a.id)}</div>
                      </div>
                    </div>
                  </td>
                  <td>${sourceBadgeHtml(a.source)}</td>
                  <td>${esc((a.aliases || []).join(' / ') || '—')}</td>
                  <td>${renderMergeCell(a)}</td>
                  <td><button type="button" class="btn btn-sm edit-artist-btn" data-id="${esc(a.id)}">编辑</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="6" class="empty-state">暂无匹配歌手</td></tr>'}
          </tbody>
        </table>
      </div>`}
      <div class="pagination-bar">
        <span class="track-sub">${isMergedView ? `共 ${state.mergedGroups.length} 个合并分组` : `本页显示 ${state.artists.length} 位歌手`}</span>
        ${isMergedView ? '' : `
        <div class="pagination-controls">
          <select id="artist-page-size" class="btn btn-sm" aria-label="每页数量">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.artistPageSize === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}
          </select>
          <button type="button" id="artist-prev-page" class="btn btn-sm" ${state.artistPage === 0 ? 'disabled' : ''}>上一页</button>
          <span class="page-indicator">第 ${state.artistPage + 1} 页</span>
          <button type="button" id="artist-next-page" class="btn btn-sm" ${state.artistHasNext ? '' : 'disabled'}>下一页</button>
        </div>`}
      </div>
      ${!isMergedView && selectedCount ? `
        <div class="batch-bar">
          <span>已选择 <strong>${selectedCount}</strong> 位歌手</span>
          <div style="display:flex;gap:8px">
            <button type="button" id="artist-clear-sel" class="btn btn-sm">取消选择</button>
            <button type="button" id="artist-merge-btn" class="btn btn-primary btn-sm" ${selectedCount >= 2 ? '' : 'disabled'}>合并为同一歌手</button>
          </div>
        </div>` : ''}
    `;

    document.getElementById('artist-page-size')?.addEventListener('change', (e) => {
      state.artistPageSize = Number(e.target.value);
      loadArtists({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('artist-prev-page')?.addEventListener('click', () => {
      if (state.artistPage > 0) { state.artistPage -= 1; loadArtists().catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('artist-next-page')?.addEventListener('click', () => {
      if (state.artistHasNext) { state.artistPage += 1; loadArtists().catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('artist-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) state.artists.forEach((a) => state.selectedArtistIds.add(a.id));
      else state.selectedArtistIds.clear();
      renderArtistsBody();
    });
    document.getElementById('artist-clear-sel')?.addEventListener('click', () => {
      state.selectedArtistIds.clear();
      renderArtistsBody();
    });
    document.getElementById('artist-merge-btn')?.addEventListener('click', () => {
      const chosen = state.artists.filter((a) => state.selectedArtistIds.has(a.id));
      if (chosen.length >= 2) openMergeDialog(chosen);
    });
    box.querySelectorAll('.artist-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedArtistIds.add(cb.dataset.id);
      else state.selectedArtistIds.delete(cb.dataset.id);
      renderArtistsBody();
    }));
    box.querySelectorAll('.unlink-artist-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      unlinkArtist(btn.dataset.cid, btn.dataset.cname);
    }));
    box.querySelectorAll('.edit-artist-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.artists.find((a) => a.id === btn.dataset.id)
        || state.mergedGroups.flatMap((g) => [g.primary, ...g.children]).find((a) => a.id === btn.dataset.id);
      if (target) openArtistDialog(target);
    }));
    box.querySelectorAll('tr[data-aid]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.aid;
      if (state.selectedArtistIds.has(id)) state.selectedArtistIds.delete(id);
      else state.selectedArtistIds.add(id);
      renderArtistsBody();
    }));
  }

  async function loadAlbums({ resetPage = false } = {}) {
    if (resetPage) state.albumPage = 0;
    const offset = state.albumPage * state.albumPageSize;
    const params = new URLSearchParams({ source: state.albumSource, offset: String(offset), limit: String(state.albumPageSize) });
    if (state.albumQ.trim()) params.set('q', state.albumQ.trim());
    const data = await api(`/api/catalog/albums?${params.toString()}`);
    state.albums = data.albums || [];
    state.albumLoaded = true;
    state.albumHasNext = data.nextOffset != null;
    if (document.getElementById('album-content')) renderAlbumsBody();
    else renderAlbumsShell();
  }

  async function showAlbums({ forceReload = false } = {}) {
    renderAlbumsShell();
    if (!state.albumLoaded || forceReload) {
      const box = document.getElementById('album-content');
      if (box) box.innerHTML = '<div class="empty-state">正在加载专辑列表…</div>';
      await loadAlbums();
    } else {
      renderAlbumsBody();
    }
  }

  async function openAlbumEditor(albumOrId, onSaved) {
    let album = typeof albumOrId === 'string'
      ? state.albums.find((a) => a.id === albumOrId) || null
      : albumOrId;
    if (typeof albumOrId === 'string' && !album) {
      app.openDialog('加载专辑信息…', '<div class="empty-state">正在读取专辑详情…</div>');
      try {
        const res = await api(`/api/catalog/albums/${encodeURIComponent(albumOrId)}/detail`);
        album = res?.detail?.album || res?.album || null;
      } catch (err) {
        app.closeDialog();
        return toast(err.message, 'error');
      }
      if (!album) {
        app.closeDialog();
        return toast('未找到对应专辑记录。', 'error');
      }
    }
    openAlbumDialog(album, onSaved);
  }

  function openAlbumDialog(album, onSaved) {
    const isNew = !album;
    const isLocal = isNew || album.source === 'local';
    let selectedArtist = album?.artistId ? { id: album.artistId, name: album.artist || album.artistId } : null;

    app.openDialog(isNew ? '新建本地专辑' : `编辑专辑（${sourceLabel(album.source)}）`, `
      <form id="album-edit-form" class="form-stack">
        ${isNew
          ? '<label class="field"><span>原始专辑名</span><input name="title" required /></label>'
          : `<div class="dialog-entity-head">
              ${coverThumbHtml({ src: coverSrc(album.coverUrl) })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(album.displayName || album.title)} ${sourceBadgeHtml(album.source)}</div>
                <div class="track-sub">原名：${esc(album.originalName || album.title)} · <code>${esc(album.id)}</code></div>
              </div>
            </div>`}
        <label class="field"><span>展示名（留空使用原始名）</span><input name="displayName" value="${esc(album?.displayName || '')}" /></label>
        <div class="field"><span>归属歌手（专辑艺人）</span><div id="album-artist-picker"></div></div>
        <label class="field"><span>发行年份（可选，留空清空）</span><input name="year" type="number" min="1000" max="9999" value="${esc(album?.year ?? '')}" /></label>
        <label class="field"><span>别名（逗号或换行分隔）</span><textarea name="aliases">${esc((album?.aliases || []).join('\n'))}</textarea></label>
        ${!isNew ? `
          <div class="modal-section">
            <div class="modal-section-title">专辑收录曲目（点击封面试听 · 点击编辑）</div>
            <div id="album-tracks-box" class="compact-track-list"><div class="track-sub" style="padding:10px">加载曲目列表…</div></div>
          </div>` : ''}
        <div class="form-actions">
          <button type="button" id="album-cancel-btn" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">${isNew ? '创建专辑' : '保存修改'}</button>
        </div>
      </form>
    `);

    mountSingleEntityPicker(document.getElementById('album-artist-picker'), {
      kind: 'artist',
      source: isLocal ? 'local' : 'all',
      initial: selectedArtist,
      placeholder: isLocal ? '搜索本地歌手或输入新歌手名快建…' : '搜索任意来源歌手…',
      allowCreate: isLocal,
      onChange: (art) => { selectedArtist = art; },
    });

    if (!isNew) {
      api(`/api/catalog/albums/${encodeURIComponent(album.id)}/detail`)
        .then((res) => {
          const box = document.getElementById('album-tracks-box');
          if (!box) return;
          const tracks = res?.detail?.tracks || [];
          if (!tracks.length) {
            box.innerHTML = '<div class="track-sub" style="padding:10px">该专辑暂无收录曲目。</div>';
            return;
          }
          box.innerHTML = tracks.map((t, i) => `
            <div class="compact-track-row">
              <div class="track-cell" style="min-width:0;flex:1;gap:8px">
                <span class="track-index">${i + 1}</span>
                ${coverThumbHtml({ src: coverSrc(t.coverUrl || album.coverUrl), id: t.id, attr: 'data-alb-play', size: 'sm' })}
                <div style="min-width:0;flex:1">
                  <div class="track-title" style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.title)}</div>
                  <div class="track-sub">${esc(t.artist || album.artist || '未知歌手')} · ${formatDuration(t.duration)}</div>
                </div>
              </div>
              <div class="row-actions" style="flex:0 0 auto;gap:6px">
                ${sourceBadgeHtml(t.source || album.source)}
                <button type="button" class="btn btn-sm alb-edit-track-btn" data-tid="${esc(t.id)}" style="height:26px;padding:0 8px;font-size:12px">编辑</button>
              </div>
            </div>
          `).join('');
          box.querySelectorAll('[data-alb-play]').forEach((el) => {
            el.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const target = tracks.find((x) => x.id === el.dataset.albPlay);
              if (target) app.playRemoteTrack({ ...target, coverUrl: target.coverUrl || album.coverUrl, source: target.source || album.source });
            });
          });
          box.querySelectorAll('.alb-edit-track-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
              const target = tracks.find((x) => x.id === btn.dataset.tid);
              if (target) app.editTrack(target);
            });
          });
        })
        .catch(() => {
          const box = document.getElementById('album-tracks-box');
          if (box) box.innerHTML = '<div class="track-sub" style="padding:10px">无法读取专辑曲目。</div>';
        });
    }

    document.getElementById('album-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('album-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        const yearRaw = String(fd.get('year') || '').trim();
        const body = {
          displayName: String(fd.get('displayName') || '').trim(),
          aliases: parseAliases(fd.get('aliases')),
          year: yearRaw ? Number(yearRaw) : null,
          artistId: selectedArtist ? selectedArtist.id : null,
        };
        if (isNew) {
          body.title = String(fd.get('title') || '').trim();
          await api('/api/catalog/albums', { method: 'POST', body });
          toast('已创建本地专辑。');
        } else {
          body.expectedUpdatedAt = album.updatedAt;
          await api(`/api/catalog/albums/${encodeURIComponent(album.id)}`, { method: 'PATCH', body });
          toast('专辑信息已更新。');
        }
        app.closeDialog();
        if (state.albumLoaded) await loadAlbums();
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderAlbumsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('albums', `
        <button type="button" id="album-refresh-btn" class="btn btn-sm">刷新</button>
        <button type="button" id="album-create-btn" class="btn btn-primary btn-sm">新建本地专辑</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="album-search" class="search-input search-input-full" type="search" placeholder="搜索专辑名、别名或 ID..." value="${esc(state.albumQ)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.albumSource === 'all' ? 'active' : ''}" data-bsrc="all">全部</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.albumSource === s.id ? 'active' : ''}" data-bsrc="${esc(s.id)}">${esc(s.label)}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
          </div>
        </div>
      </div>
      <div id="album-content"></div>
    `;

    let timer;
    document.getElementById('album-search')?.addEventListener('input', (e) => {
      state.albumQ = e.target.value;
      clearTimeout(timer);
      timer = setTimeout(() => loadAlbums({ resetPage: true }).catch((err) => toast(err.message, 'error')), 280);
    });
    main.querySelectorAll('[data-bsrc]').forEach((btn) => btn.addEventListener('click', () => {
      state.albumSource = btn.dataset.bsrc;
      main.querySelectorAll('[data-bsrc]').forEach((b) => b.classList.toggle('active', b === btn));
      loadAlbums({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    }));
    document.getElementById('album-refresh-btn')?.addEventListener('click', () => {
      loadAlbums().catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('album-create-btn')?.addEventListener('click', () => openAlbumDialog(null));
  }

  function renderAlbumsBody() {
    const box = document.getElementById('album-content');
    if (!box) return;
    box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>专辑</th><th>来源</th><th>归属歌手</th><th>年份</th><th style="width:72px"></th></tr></thead>
          <tbody>
            ${state.albums.length ? state.albums.map((a) => {
              const img = coverSrc(a.coverUrl);
              return `
                <tr data-albid="${esc(a.id)}">
                  <td>
                    <div class="track-cell">
                      ${img ? `<img class="track-thumb" src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb"></div>'}
                      <div>
                        <div class="track-title">${esc(a.displayName || a.title)}</div>
                        <div class="track-sub">${a.displayName && a.displayName !== a.originalName ? `原名：${esc(a.originalName)}` : esc(a.id)}</div>
                      </div>
                    </div>
                  </td>
                  <td>${sourceBadgeHtml(a.source)}</td>
                  <td>${esc(a.artist || '—')}</td>
                  <td class="num-cell">${esc(a.year ?? '—')}</td>
                  <td><button type="button" class="btn btn-sm edit-album-btn" data-id="${esc(a.id)}">编辑</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="5" class="empty-state">暂无匹配专辑</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <span class="track-sub">本页显示 ${state.albums.length} 张专辑</span>
        <div class="pagination-controls">
          <select id="album-page-size" class="btn btn-sm" aria-label="每页数量">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.albumPageSize === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}
          </select>
          <button type="button" id="album-prev-page" class="btn btn-sm" ${state.albumPage === 0 ? 'disabled' : ''}>上一页</button>
          <span class="page-indicator">第 ${state.albumPage + 1} 页</span>
          <button type="button" id="album-next-page" class="btn btn-sm" ${state.albumHasNext ? '' : 'disabled'}>下一页</button>
        </div>
      </div>
    `;

    document.getElementById('album-page-size')?.addEventListener('change', (e) => {
      state.albumPageSize = Number(e.target.value);
      loadAlbums({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('album-prev-page')?.addEventListener('click', () => {
      if (state.albumPage > 0) { state.albumPage -= 1; loadAlbums().catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('album-next-page')?.addEventListener('click', () => {
      if (state.albumHasNext) { state.albumPage += 1; loadAlbums().catch((err) => toast(err.message, 'error')); }
    });
    box.querySelectorAll('.edit-album-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.albums.find((a) => a.id === btn.dataset.id);
      if (target) openAlbumDialog(target);
    }));
  }

  return {
    reset() {
      state.artists = [];
      state.mergedGroups = [];
      state.artistLoaded = false;
      state.artistSource = 'all';
      state.artistMerge = 'all';
      state.artistQ = '';
      state.artistPage = 0;
      state.albums = [];
      state.albumLoaded = false;
      state.albumSource = 'all';
      state.albumQ = '';
      state.albumPage = 0;
      state.selectedArtistIds.clear();
    },
    showArtists,
    showAlbums,
    loadArtists,
    loadAlbums,
    openArtistEditor,
    openAlbumEditor,
  };
}
