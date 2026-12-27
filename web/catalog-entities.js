import { ICONS, api, apiUpload, confirmDialog, coverSrc, coverThumbHtml, esc, formatDuration, sourceBadgeHtml, sourceLabel, toast, withSpin } from './api.js';
import { L } from './i18n.js';
import { mountSingleEntityPicker } from './catalog-pickers.js';
import { createTableColumns, preserveTableScroll, scrollTableToTop } from './table-columns.js';

const GROUP_ID_PATTERN = /^art_grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isGroupArtistId(id) {
  return GROUP_ID_PATTERN.test(String(id || ''));
}

function renderSourceBadges(sources = []) {
  const list = [...new Set((Array.isArray(sources) ? sources : [sources]).filter(Boolean))];
  if (!list.length) return `<span class="source-pill">${L('总歌手', 'Artist Group')}</span>`;
  return list.map((s) => sourceBadgeHtml(s)).join(' ');
}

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
    groups: [],
    artistLoaded: false,
    artistHasNext: false,
    mergeRevision: 0,
    mergedGroupCount: 0,
    selectedArtistIds: new Set(),
    selectedArtistMap: new Map(),
    albumSource: 'all',
    albumQ: '',
    albumPage: 0,
    albumPageSize: 50,
    albums: [],
    albumLoaded: false,
    albumHasNext: false,
  };

  async function loadArtists({ resetPage = false, keepSelection = false, scrollTop = false } = {}) {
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
    state.groups = data.groups || state.mergedGroups;
    state.artistLoaded = true;
    state.artistHasNext = data.nextOffset != null;
    state.mergeRevision = data.mergeRevision ?? 0;
    state.mergedGroupCount = data.mergedGroupCount ?? state.groups.length;
    if (!keepSelection) {
      state.selectedArtistIds.clear();
      state.selectedArtistMap.clear();
    } else {
      for (const a of state.artists) {
        if (state.selectedArtistIds.has(a.id)) state.selectedArtistMap.set(a.id, a);
      }
    }

    const opt = document.querySelector('#artist-merge-filter option[value="merged"]');
    if (opt) opt.textContent = L(`已合并总歌手（${state.mergedGroupCount} 组）`, `Artist Groups (${state.mergedGroupCount})`);
    if (document.getElementById('artist-content')) {
      renderArtistsBody();
      if (scrollTop) scrollTableToTop(document.getElementById('artist-content'));
    } else renderArtistsShell();
  }

  async function showArtists({ forceReload = false } = {}) {
    renderArtistsShell();
    if (!state.artistLoaded || forceReload) {
      const box = document.getElementById('artist-content');
      if (box) box.innerHTML = `<div class="empty-state">${L('正在加载歌手列表…', 'Loading artists…')}</div>`;
      await loadArtists({ keepSelection: !forceReload });
    } else {
      renderArtistsBody();
    }
  }

  async function fetchLatestGroups() {
    const data = await api('/api/catalog/artist-groups');
    state.mergeRevision = data.revision ?? state.mergeRevision;
    state.groups = data.groups || [];
    state.mergedGroupCount = state.groups.length;
    return data;
  }

  async function findGroupById(groupId) {
    const cached = state.mergedGroups.find((g) => g.id === groupId)
      || state.groups.find((g) => g.id === groupId);
    if (cached) return cached;
    const data = await fetchLatestGroups();
    return (data.groups || []).find((g) => g.id === groupId) || null;
  }

  function mountPhotoSection(container, targetId, { title = L('歌手写真 / 头像', 'Artist Photo / Avatar'), onUpdated } = {}) {
    if (!container) return;
    let photoRevision = 0;
    let managed = false;
    let loaded = false;

    const renderStatus = (ws, errMsg = '') => {
      if (errMsg) {
        container.innerHTML = `
          <div class="modal-section-title">${esc(title)}</div>
          <div class="track-sub" style="color:var(--danger)">${L('无法读取写真状态：', 'Failed to load photo status: ')}${esc(errMsg)}</div>
        `;
        return;
      }
      const modeText = ws?.photo
        ? (ws.mode === 'automatic' ? L('自动匹配', 'Auto-matched') : L('手动固定', 'Manual Fixed'))
        : L('暂无固定写真', 'No Fixed Photo');
      const note = !ws?.managed
        ? L('该外源歌手尚未入库，无法固定写真。', 'This external artist is not cataloged yet; fixed photo unavailable.')
        : L(`当前状态：${modeText}（更换写真后立即生效，无需再点底部保存）`, `Status: ${modeText} (changes take effect immediately)`);
      container.innerHTML = `
        <div class="modal-section-title">${esc(title)}</div>
        <div class="track-sub">${esc(note)}</div>
        <div class="row-actions">
          <button type="button" class="btn btn-sm photo-auto-btn" ${ws?.managed ? '' : 'disabled'}>${L('自动获取高清写真', 'Auto-fetch HD Photo')}</button>
          <label class="btn btn-sm cover-upload-label${ws?.managed ? '' : ' disabled'}" style="${ws?.managed ? '' : 'opacity:0.5;pointer-events:none'}">
            ${L('手动上传写真', 'Upload Photo')}
            <input type="file" class="photo-upload-input hidden" accept="image/jpeg,image/png,image/webp" ${ws?.managed ? '' : 'disabled'} />
          </label>
        </div>
      `;

      container.querySelector('.photo-auto-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = L('获取中…', 'Fetching…');
        try {
          const res = await api(`/api/catalog/artists/${encodeURIComponent(targetId)}/photo/auto`, {
            method: 'POST',
            body: { expectedRevision: photoRevision },
          });
          photoRevision = Number(res?.revision ?? photoRevision);
          managed = res?.managed !== false;
          toast(res?.outcome === 'no_match'
            ? L('未找到合适的横向高清写真。', 'No suitable landscape HD photo found.')
            : (res?.outcome === 'unchanged'
              ? L('当前写真已是最新匹配结果。', 'Current photo is already the latest match.')
              : L('已自动更新歌手写真。', 'Artist photo updated automatically.')));
          renderStatus({ revision: photoRevision, managed, photo: res?.photo ?? ws?.photo, mode: res?.mode ?? ws?.mode });
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onUpdated) onUpdated(res);
        } catch (err) {
          toast(err.message, 'error');
          if (err.status === 409) await loadWorkspace();
          else {
            btn.disabled = !managed;
            btn.textContent = L('自动获取高清写真', 'Auto-fetch HD Photo');
          }
        }
      });

      container.querySelector('.photo-upload-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          toast(L('正在上传歌手写真…', 'Uploading artist photo…'));
          const res = await apiUpload(
            `/api/catalog/artists/${encodeURIComponent(targetId)}/photo/upload?expectedRevision=${photoRevision}`,
            file,
          );
          photoRevision = Number(res?.revision ?? photoRevision);
          managed = res?.managed !== false;
          toast(L('歌手写真已更新。', 'Artist photo updated.'));
          renderStatus({ revision: photoRevision, managed, photo: res?.photo ?? ws?.photo, mode: res?.mode ?? 'manual' });
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onUpdated) onUpdated(res);
        } catch (err) {
          toast(err.message, 'error');
          if (err.status === 409) await loadWorkspace();
        }
      });
    };

    const loadWorkspace = async () => {
      if (!loaded) {
        container.innerHTML = `<div class="modal-section-title">${esc(title)}</div><div class="track-sub">${L('正在读取写真状态…', 'Loading photo status…')}</div>`;
      }
      try {
        const ws = await api(`/api/catalog/artists/${encodeURIComponent(targetId)}/photos`);
        loaded = true;
        photoRevision = Number(ws?.revision ?? 0);
        managed = Boolean(ws?.managed);
        renderStatus(ws);
      } catch (err) {
        loaded = true;
        renderStatus(null, err.message);
      }
    };

    loadWorkspace();
  }

  async function dissolveGroup(groupId, groupName = '', expectedRevision = null) {
    if (!await confirmDialog({
      title: L('解散总歌手', 'Dissolve Artist Group'),
      message: L(
        `确定解散总歌手「${groupName || groupId}」？解散后成员将恢复为独立单源身份，总歌手固定写真会被清除。`,
        `Dissolve Artist Group "${groupName || groupId}"? Members will revert to standalone artists and the group's fixed photo will be cleared.`,
      ),
      danger: true,
    })) return false;
    try {
      const latest = Number.isSafeInteger(expectedRevision) ? { revision: expectedRevision } : await fetchLatestGroups();
      const res = await api(`/api/catalog/artist-groups/${encodeURIComponent(groupId)}`, {
        method: 'DELETE',
        body: { expectedRevision: latest.revision ?? state.mergeRevision },
      });
      state.mergeRevision = res.revision ?? state.mergeRevision;
      toast(L('已解散总歌手分组。', 'Artist group dissolved.'));
      app.closeDialog();
      await loadArtists();
      return true;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  }

  async function removeMemberFromGroup(groupId, memberId, memberName = '', memberCount = 2, expectedRevision = null) {
    const tip = memberCount <= 1
      ? L(
        `「${memberName || memberId}」是该总歌手的最后一位成员，移出后将自动解散该分组。确定继续？`,
        `"${memberName || memberId}" is the last member of this Artist Group. Removing them will automatically dissolve the group. Continue?`,
      )
      : L(
        `确定将「${memberName || memberId}」移出该总歌手分组？（剩余 1 位成员时分组不会自动解散）`,
        `Remove "${memberName || memberId}" from this Artist Group? (Group stays active with 1 member remaining.)`,
      );
    if (!await confirmDialog({ title: L('移出成员', 'Remove Member'), message: tip, danger: true })) return null;
    try {
      const latest = Number.isSafeInteger(expectedRevision) ? { revision: expectedRevision } : await fetchLatestGroups();
      const res = await api(`/api/catalog/artist-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`, {
        method: 'DELETE',
        body: { expectedRevision: latest.revision ?? state.mergeRevision },
      });
      state.mergeRevision = res.revision ?? state.mergeRevision;
      toast(res.dissolved
        ? L('已移出最后一位成员并解散总歌手分组。', 'Last member removed and artist group dissolved.')
        : L('已将该成员移出总歌手分组。', 'Member removed from artist group.'));
      if (state.artistLoaded) await loadArtists({ keepSelection: true });
      return res;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    }
  }

  async function openGroupDialog(group, onSaved) {
    if (!group?.id) return toast(L('未找到对应的总歌手分组。', 'Artist group not found.'), 'error');
    let currentGroup = group;
    let groupRevision = state.mergeRevision;

    try {
      const latest = await fetchLatestGroups();
      groupRevision = latest.revision ?? groupRevision;
      const fresh = (latest.groups || []).find((g) => g.id === group.id);
      if (fresh) currentGroup = fresh;
    } catch { /* fallback to passed snapshot */ }

    const render = () => {
      const members = currentGroup.members || [];
      app.openDialog(L(`管理总歌手 · ${currentGroup.name}`, `Manage Artist Group · ${currentGroup.name}`), `
        <form id="group-edit-form" class="form-stack">
          <div class="dialog-entity-head" title="${esc(currentGroup.id)}">
            ${coverThumbHtml({ src: coverSrc(currentGroup.coverUrl), round: true })}
            <div style="min-width:0;flex:1">
              <div class="track-title">${esc(currentGroup.name)} ${renderSourceBadges(currentGroup.sources)}</div>
              <div class="track-sub">${L(`总歌手 · 共 ${members.length} 位成员`, `Artist Group · ${members.length} members`)}</div>
            </div>
          </div>
          <label class="field"><span>${L('总歌手展示名', 'Group Display Name')}</span><input name="name" value="${esc(currentGroup.name || '')}" required /></label>
          <label class="field"><span>${L('别名（逗号或换行分隔，用于搜索归并）', 'Aliases (comma or newline separated, for search & matching)')}</span><textarea name="aliases" placeholder="${esc(L('例如：周董, Jay Chou', 'e.g. Jay Chou'))}">${esc((currentGroup.aliases || []).join('\n'))}</textarea></label>

          <div id="group-photo-section" class="modal-section"></div>

          <div class="modal-section">
            <div class="modal-section-title">${L(`分组内成员（${members.length} 位 · 加入或移出立即生效）`, `Group Members (${members.length} · changes apply immediately)`)}</div>
            <div class="merge-chip-list">
              ${members.map((m) => `
                <span class="merge-chip">
                  ${esc(m.name || m.id)} ${sourceBadgeHtml(m.source)}
                  <button type="button" class="dlg-remove-member" data-mid="${esc(m.id)}" data-mname="${esc(m.name || m.id)}" title="${esc(L('移出总歌手', 'Remove from group'))}">✕</button>
                </span>`).join('') || `<span class="track-sub">${L('暂无成员', 'No members')}</span>`}
            </div>
            <div class="toolbar-row" style="margin-top:6px">
              <input type="search" id="dlg-group-cand-search" class="search-input" style="min-width:160px" placeholder="${esc(L('搜索要加入的歌手名、别名或 ID…', 'Search artist name, alias, or ID to add…'))}" />
              <label class="check-row" style="white-space:nowrap"><input type="checkbox" id="dlg-group-cand-online" /><span>${L('联机搜外源', 'Search external online')}</span></label>
            </div>
            <div id="dlg-group-candidates" class="form-stack" style="gap:6px"></div>
          </div>

          <div class="form-actions" style="justify-content:space-between">
            <button type="button" id="group-dissolve-btn" class="btn btn-danger">${L('解散总歌手', 'Dissolve Group')}</button>
            <div style="display:flex;gap:8px">
              <button type="button" id="group-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
              <button type="submit" class="btn btn-primary">${L('保存名称与别名', 'Save Name & Aliases')}</button>
            </div>
          </div>
        </form>
      `, { size: 'lg' });

      mountPhotoSection(document.getElementById('group-photo-section'), currentGroup.id, {
        title: L('总歌手固定写真 / 头像', 'Artist Group Fixed Photo / Avatar'),
        onUpdated: async () => {
          const fresh = await findGroupById(currentGroup.id).catch(() => null);
          if (fresh) currentGroup = fresh;
          if (onSaved) onSaved();
        },
      });

      document.getElementById('group-cancel-btn')?.addEventListener('click', app.closeDialog);
      document.getElementById('group-dissolve-btn')?.addEventListener('click', () => {
        dissolveGroup(currentGroup.id, currentGroup.name, groupRevision);
      });

      document.querySelectorAll('.dlg-remove-member').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const res = await removeMemberFromGroup(
            currentGroup.id,
            btn.dataset.mid,
            btn.dataset.mname,
            members.length,
            groupRevision,
          );
          if (!res) return;
          groupRevision = res.revision ?? groupRevision;
          if (res.dissolved || !res.group) {
            app.closeDialog();
            if (onSaved) onSaved();
            return;
          }
          currentGroup = res.group;
          render();
          if (onSaved) onSaved();
        });
      });

      let timer = null;
      const searchEl = document.getElementById('dlg-group-cand-search');
      const onlineEl = document.getElementById('dlg-group-cand-online');
      const candBox = document.getElementById('dlg-group-candidates');
      const runSearch = async () => {
        const q = searchEl?.value?.trim() || '';
        if (!q) { candBox.innerHTML = ''; return; }
        candBox.innerHTML = `<div class="track-sub">${L('搜索候选中…', 'Searching candidates…')}</div>`;
        try {
          const params = new URLSearchParams({ q });
          if (onlineEl?.checked) params.set('online', '1');
          const res = await api(`/api/catalog/artist-groups/candidates?${params.toString()}`);
          if (Number.isSafeInteger(res?.revision)) groupRevision = res.revision;
          const memberSet = new Set((currentGroup.members || []).map((m) => m.id));
          const list = (res.candidates || []).filter((c) => !memberSet.has(c.id));
          if (!list.length) {
            candBox.innerHTML = `<div class="track-sub">${L('未找到可加入的候选歌手。', 'No eligible artists found.')}</div>`;
            return;
          }
          candBox.innerHTML = list.slice(0, 10).map((c) => {
            const inOther = Boolean(c.groupId && c.groupId !== currentGroup.id);
            return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(c.name || c.id)}</strong> ${sourceBadgeHtml(c.source)}${c.registered === false ? ` <span class="source-pill">${L('在线未入库', 'Online Only')}</span>` : ''}</div>
                  <div class="track-sub">${L(`来自 ${esc(sourceLabel(c.source))}`, `From ${esc(sourceLabel(c.source))}`)}${inOther ? L(' · 已属于其他总歌手', ' · Already in another group') : ''}</div>
                </div>
                <button type="button" class="btn btn-sm do-add-member" data-id="${esc(c.id)}" ${inOther ? 'disabled' : ''}>${inOther ? L('已在其他组', 'In Another Group') : L('加入总歌手', 'Add to Group')}</button>
              </div>
            `;
          }).join('');
          candBox.querySelectorAll('.do-add-member').forEach((btn) => {
            btn.addEventListener('click', async () => {
              btn.disabled = true;
              btn.textContent = L('加入中…', 'Adding…');
              try {
                const added = await api(`/api/catalog/artist-groups/${encodeURIComponent(currentGroup.id)}/members`, {
                  method: 'POST',
                  body: { artistId: btn.dataset.id, expectedRevision: groupRevision },
                });
                groupRevision = added.revision ?? groupRevision;
                state.mergeRevision = groupRevision;
                currentGroup = added.group || currentGroup;
                toast(L('已加入总歌手分组。', 'Added to artist group.'));
                if (state.artistLoaded) await loadArtists({ keepSelection: true });
                render();
                if (onSaved) onSaved();
              } catch (err) {
                toast(err.message, 'error');
                btn.disabled = false;
                btn.textContent = L('加入总歌手', 'Add to Group');
              }
            });
          });
        } catch (err) {
          candBox.innerHTML = `<div class="track-sub" style="color:var(--danger)">${esc(err.message)}</div>`;
        }
      };
      searchEl?.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(runSearch, 250);
      });
      onlineEl?.addEventListener('change', () => {
        if (searchEl?.value?.trim()) runSearch();
      });

      document.getElementById('group-edit-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const name = String(fd.get('name') || '').trim();
        const aliases = parseAliases(fd.get('aliases'));
        if (!name) return toast(L('总歌手名称不能为空。', 'Artist group name cannot be empty.'), 'error');
        try {
          const updated = await api(`/api/catalog/artist-groups/${encodeURIComponent(currentGroup.id)}`, {
            method: 'PATCH',
            body: { name, aliases, expectedRevision: groupRevision },
          });
          groupRevision = updated.revision ?? groupRevision;
          state.mergeRevision = groupRevision;
          currentGroup = updated.group || currentGroup;
          toast(L('总歌手信息已更新。', 'Artist group updated.'));
          app.closeDialog();
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onSaved) onSaved();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    };

    render();
  }

  async function openArtistEditor(artistOrId, onSaved) {
    const id = typeof artistOrId === 'string' ? artistOrId : artistOrId?.id;
    if (isGroupArtistId(id)) {
      const group = typeof artistOrId === 'object' && Array.isArray(artistOrId?.members)
        ? artistOrId
        : await findGroupById(id).catch(() => null);
      if (!group) return toast(L('未找到对应的总歌手分组。', 'Artist group not found.'), 'error');
      return openGroupDialog(group, onSaved);
    }
    let artist = typeof artistOrId === 'string'
      ? state.artists.find((a) => a.id === artistOrId) || null
      : artistOrId;
    if (typeof artistOrId === 'string' && !artist) {
      app.openDialog(L('加载歌手信息…', 'Loading Artist…'), `<div class="empty-state">${L('正在读取歌手详情…', 'Loading artist details…')}</div>`);
      try {
        const res = await api(`/api/catalog/artists/${encodeURIComponent(artistOrId)}/detail`);
        artist = res?.detail?.artist || res?.artist || res?.detail || null;
      } catch (err) {
        app.closeDialog();
        return toast(err.message, 'error');
      }
      if (!artist) {
        app.closeDialog();
        return toast(L('未找到对应歌手记录。', 'Artist record not found.'), 'error');
      }
    }
    openArtistDialog(artist, onSaved);
  }

  function openArtistDialog(artist, onSaved) {
    if (isGroupArtistId(artist?.id)) return openGroupDialog(artist, onSaved);
    const isNew = !artist;
    const inGroup = !isNew && Boolean(artist.groupId);
    const isLocal = isNew || artist.source === 'local';

    app.openDialog(isNew ? L('新建本地歌手', 'New Local Artist') : L(`编辑歌手（${sourceLabel(artist.source)}）`, `Edit Artist (${sourceLabel(artist.source)})`), `
      <form id="artist-edit-form" class="form-stack">
        ${isNew
          ? `<label class="field"><span>${L('原始歌手名', 'Original Artist Name')}</span><input name="name" required /></label>`
          : `<div class="dialog-entity-head" title="${esc(artist.id)}">
              ${coverThumbHtml({ src: coverSrc(artist.coverUrl), round: true })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(artist.displayName || artist.name)} ${sourceBadgeHtml(artist.source)}</div>
                <div class="track-sub">${artist.originalName && artist.originalName !== (artist.displayName || artist.name) ? L(`原名：${esc(artist.originalName)}`, `Original: ${esc(artist.originalName)}`) : L(`来自 ${esc(sourceLabel(artist.source))}`, `From ${esc(sourceLabel(artist.source))}`)}</div>
              </div>
            </div>`}
        ${inGroup
          ? `<div class="readonly-box">${L(`该歌手属于总歌手「<strong>${esc(artist.groupName || '总歌手')}</strong>」。`, `Part of Artist Group "<strong>${esc(artist.groupName || 'Artist Group')}</strong>".`)}
              <button type="button" id="dlg-open-group" class="btn btn-sm" style="margin-left:8px">${L('管理总歌手', 'Manage Group')}</button>
             </div>`
          : ''}
        <label class="field"><span>${L('展示名（留空使用原始名）', 'Display Name (blank to use original)')}</span><input name="displayName" value="${esc(artist?.displayName || '')}" /></label>
        <label class="field"><span>${L('别名（逗号或换行分隔，用于搜索与归并）', 'Aliases (comma or newline separated, for search & matching)')}</span><textarea name="aliases" placeholder="${esc(L('例如：周董, Jay Chou', 'e.g. Jay Chou'))}">${esc((artist?.aliases || []).join('\n'))}</textarea></label>
        ${isLocal ? `
          <label class="check-row">
            <input type="checkbox" name="defaultForName" ${artist?.defaultForName ? 'checked' : ''} />
            <span>${L('设为同名本地歌手默认项', 'Set as default local artist for this name')}</span>
          </label>` : ''}
        ${!isNew ? '<div id="artist-photo-section" class="modal-section"></div>' : ''}
        ${!isNew && !inGroup ? `
          <div class="modal-section">
            <div class="modal-section-title">${L('与另一位歌手合并为总歌手（新建至少 2 位成员）', 'Merge with Another Artist into an Artist Group (min 2 members)')}</div>
            <div class="toolbar-row">
              <input type="search" id="dlg-merge-search" class="search-input" style="min-width:160px" placeholder="${esc(L('输入歌手名、别名或 ID 搜索候选…', 'Search artist name, alias, or ID…'))}" />
              <label class="check-row" style="white-space:nowrap"><input type="checkbox" id="dlg-merge-online" /><span>${L('联机搜外源', 'Search external online')}</span></label>
            </div>
            <div id="dlg-merge-candidates" class="form-stack" style="gap:6px"></div>
          </div>` : ''}
        <div class="form-actions">
          <button type="button" id="artist-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${isNew ? L('创建歌手', 'Create Artist') : L('保存修改', 'Save Changes')}</button>
        </div>
      </form>
    `);

    if (!isNew) {
      mountPhotoSection(document.getElementById('artist-photo-section'), artist.id, {
        title: L('歌手写真 / 头像', 'Artist Photo / Avatar'),
        onUpdated: onSaved,
      });
    }

    document.getElementById('dlg-open-group')?.addEventListener('click', async () => {
      try {
        const group = await findGroupById(artist.groupId);
        if (!group) return toast(L('未找到对应的总歌手分组。', 'Artist group not found.'), 'error');
        openGroupDialog(group, onSaved);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    if (!isNew && !inGroup) {
      let mergeTimer = null;
      const searchEl = document.getElementById('dlg-merge-search');
      const onlineEl = document.getElementById('dlg-merge-online');
      const candBox = document.getElementById('dlg-merge-candidates');
      const runCandidateSearch = async () => {
        const trimmed = searchEl?.value?.trim() || '';
        if (!trimmed) { candBox.innerHTML = ''; return; }
        candBox.innerHTML = `<div class="track-sub">${L('搜索中…', 'Searching…')}</div>`;
        try {
          const params = new URLSearchParams({ q: trimmed });
          if (onlineEl?.checked) params.set('online', '1');
          const res = await api(`/api/catalog/artist-groups/candidates?${params.toString()}`);
          const rev = res.revision ?? state.mergeRevision;
          const list = (res.candidates || []).filter((c) => c.id !== artist.id);
          if (!list.length) {
            candBox.innerHTML = `<div class="track-sub">${L('未找到可合并的候选歌手。', 'No mergeable artist candidates found.')}</div>`;
            return;
          }
          candBox.innerHTML = list.slice(0, 8).map((c) => {
            const busy = Boolean(c.groupId);
            return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(c.name || c.id)}</strong> ${sourceBadgeHtml(c.source)}${c.registered === false ? ` <span class="source-pill">${L('在线未入库', 'Online Only')}</span>` : ''}</div>
                  <div class="track-sub">${L(`来自 ${esc(sourceLabel(c.source))}`, `From ${esc(sourceLabel(c.source))}`)}${busy ? L(' · 已属于其他总歌手', ' · Already in another group') : ''}</div>
                </div>
                <button type="button" class="btn btn-sm do-quick-merge" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${busy ? L('已在分组', 'In Group') : L('合并建组', 'Merge')}</button>
              </div>
            `;
          }).join('');
          candBox.querySelectorAll('.do-quick-merge').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const targetName = artist.displayName || artist.name;
              if (!await confirmDialog({
                title: L('合并总歌手', 'Merge Artist Group'),
                message: L(`将「${targetName}」与「${btn.dataset.name}」合并为总歌手？`, `Merge "${targetName}" and "${btn.dataset.name}" into an Artist Group?`),
              })) return;
              try {
                const created = await api('/api/catalog/artist-groups', {
                  method: 'POST',
                  body: {
                    memberIds: [artist.id, btn.dataset.id],
                    name: targetName,
                    expectedRevision: Number(btn.dataset.rev),
                  },
                });
                state.mergeRevision = created.revision ?? state.mergeRevision;
                toast(L('已创建总歌手分组。', 'Artist group created.'));
                if (state.artistLoaded) await loadArtists({ keepSelection: true });
                if (created.group) openGroupDialog(created.group, onSaved);
                else app.closeDialog();
              } catch (err) { toast(err.message, 'error'); }
            });
          });
        } catch (err) { candBox.innerHTML = `<div class="track-sub">${esc(err.message)}</div>`; }
      };
      searchEl?.addEventListener('input', () => {
        clearTimeout(mergeTimer);
        mergeTimer = setTimeout(runCandidateSearch, 250);
      });
      onlineEl?.addEventListener('change', () => {
        if (searchEl?.value?.trim()) runCandidateSearch();
      });
    }

    document.getElementById('artist-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('artist-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        const body = {
          displayName: String(fd.get('displayName') || '').trim(),
          aliases: parseAliases(fd.get('aliases')),
          ...(isLocal ? { defaultForName: fd.get('defaultForName') === 'on' } : {}),
        };
        if (isNew) {
          body.name = String(fd.get('name') || '').trim();
          await api('/api/catalog/artists', { method: 'POST', body });
          toast(L('已创建本地歌手。', 'Local artist created.'));
        } else {
          body.expectedUpdatedAt = artist.updatedAt;
          await api(`/api/catalog/artists/${encodeURIComponent(artist.id)}`, { method: 'PATCH', body });
          toast(L('歌手信息已更新。', 'Artist updated.'));
        }
        app.closeDialog();
        if (state.artistLoaded) await loadArtists({ keepSelection: true });
        if (onSaved) onSaved();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function openCreateGroupDialog(selectedList) {
    if (selectedList.length < 2) {
      return toast(L('新建总歌手至少需要选择 2 位成员。', 'Select at least 2 artists to create an Artist Group.'), 'error');
    }
    const alreadyGrouped = selectedList.filter((a) => a.merged || isGroupArtistId(a.id));
    if (alreadyGrouped.length) {
      return toast(L('所选歌手中已有属于总歌手的成员，请取消勾选或直接打开对应总歌手管理。', 'Some selected artists already belong to a group. Deselect them or manage that group directly.'), 'error');
    }
    const defaultName = (selectedList.find((a) => a.source === 'local') || selectedList[0]);
    const initialName = defaultName?.displayName || defaultName?.name || '';
    app.openDialog(L(`新建总歌手（${selectedList.length} 位成员）`, `Create Artist Group (${selectedList.length} members)`), `
      <form id="artist-merge-form" class="form-stack">
        <div class="track-sub">${L('合并后将在曲库中统一展示为一个总歌手，随时可增删成员、改名、更换写真或解散。', 'Merged artists appear as a single Artist Group in the catalog. You can add/remove members, rename, change photos, or dissolve anytime.')}</div>
        <label class="field"><span>${L('总歌手展示名', 'Group Display Name')}</span><input name="name" value="${esc(initialName)}" required /></label>
        <label class="field"><span>${L('别名（逗号或换行分隔，可选）', 'Aliases (comma or newline separated, optional)')}</span><textarea name="aliases" placeholder="${esc(L('例如：周董, Jay Chou', 'e.g. Jay Chou'))}"></textarea></label>
        <div class="modal-section">
          <div class="modal-section-title">${L(`待合并成员（${selectedList.length} 位）`, `Members to Merge (${selectedList.length})`)}</div>
          <div class="merge-chip-list">
            ${selectedList.map((a) => `
              <span class="merge-chip">
                ${esc(a.displayName || a.name)} ${sourceBadgeHtml(a.source)}
              </span>`).join('')}
          </div>
        </div>
        <div class="form-actions">
          <button type="button" id="merge-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L('创建总歌手', 'Create Group')}</button>
        </div>
      </form>
    `);
    document.getElementById('merge-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('artist-merge-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const name = String(fd.get('name') || '').trim();
      const aliases = parseAliases(fd.get('aliases'));
      const memberIds = selectedList.map((a) => a.id);
      if (!name || memberIds.length < 2) return;
      try {
        const latest = await fetchLatestGroups();
        const res = await api('/api/catalog/artist-groups', {
          method: 'POST',
          body: {
            memberIds,
            name,
            aliases,
            expectedRevision: latest.revision ?? state.mergeRevision,
          },
        });
        state.mergeRevision = res.revision ?? state.mergeRevision;
        toast(L(`已创建总歌手「${res.group?.name || name}」。`, `Artist group "${res.group?.name || name}" created.`));
        app.closeDialog();
        await loadArtists();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderMergeCell(a) {
    if (a.merged && a.groupId) {
      return `<span class="source-pill ok" title="${esc(a.groupId)}">${L('总歌手', 'Group')} · ${esc(a.groupName || a.groupId)}</span>`;
    }
    return a.defaultForName ? `<span class="source-pill">${L('同名默认', 'Default')}</span>` : `<span class="track-sub">${L('未合并', 'Unmerged')}</span>`;
  }

  function renderMergedGroupsView() {
    if (!state.mergedGroups.length) {
      return `<div class="empty-state">${L('暂无已合并的总歌手分组', 'No merged artist groups yet')}</div>`;
    }
    return `
      <div class="merge-group-list">
        ${state.mergedGroups.map((g) => {
          const gImg = coverSrc(g.coverUrl);
          const members = g.members || [];
          return `
            <div class="merge-group-card">
              <div class="merge-group-head">
                <div class="track-cell" style="min-width:0;flex:1">
                  ${gImg ? `<img class="track-thumb round" src="${esc(gImg)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round"></div>'}
                  <div style="min-width:0">
                    <div class="merge-group-title-row">
                      <span class="track-title">${esc(g.name || g.id)}</span>
                      ${renderSourceBadges(g.sources)}
                      <span class="source-pill ok">${L(`总歌手 · ${members.length} 位成员`, `Group · ${members.length} members`)}</span>
                    </div>
                    <div class="track-sub" title="${esc(g.id)}">
                      ${g.aliases?.length ? L(`别名：${esc(g.aliases.join(' / '))}`, `Aliases: ${esc(g.aliases.join(' / '))}`) : L('暂无别名', 'No aliases')}
                    </div>
                  </div>
                </div>
                <div class="row-actions">
                  <button type="button" class="btn btn-sm manage-group-btn" data-gid="${esc(g.id)}">${L('编辑总歌手', 'Edit Group')}</button>
                  <button type="button" class="btn btn-sm btn-danger dissolve-group-btn" data-gid="${esc(g.id)}" data-gname="${esc(g.name || g.id)}">${L('解散分组', 'Dissolve')}</button>
                </div>
              </div>
              <div class="merge-group-children">
                ${members.map((m) => {
                  const mImg = coverSrc(m.coverUrl);
                  return `
                    <div class="merge-child-row">
                      <div class="track-cell" style="min-width:0;flex:1">
                        <span class="merge-branch-icon" aria-hidden="true">↳</span>
                        ${mImg ? `<img class="track-thumb round" style="width:28px;height:28px;flex:0 0 28px" src="${esc(mImg)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round" style="width:28px;height:28px;flex:0 0 28px"></div>'}
                        <div style="min-width:0" title="${esc(m.id)}">
                          <div class="merge-group-title-row">
                            <span style="font-weight:500">${esc(m.name || m.id)}</span>
                            ${sourceBadgeHtml(m.source)}
                          </div>
                        </div>
                      </div>
                      <div class="row-actions">
                        <button type="button" class="btn btn-sm edit-member-btn" data-mid="${esc(m.id)}">${L('编辑成员', 'Edit Member')}</button>
                        <button type="button" class="btn btn-sm remove-member-btn" data-gid="${esc(g.id)}" data-mid="${esc(m.id)}" data-mname="${esc(m.name || m.id)}" data-count="${members.length}">${L('移出分组', 'Remove')}</button>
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
      { id: 'local', label: L('本地源', 'Local'), enabled: true },
      { id: 'youtube', label: 'YouTube Music', enabled: true },
      { id: 'kugou', label: L('酷狗音乐', 'KuGou Music'), enabled: true },
    ];
  }

  function renderArtistsShell() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      ${renderCatalogTabs('artists', `
        <button type="button" id="artist-refresh-btn" class="icon-btn icon-btn-outline" title="${esc(L('刷新列表', 'Refresh'))}" aria-label="${esc(L('刷新列表', 'Refresh'))}">${ICONS.refresh}</button>
        <button type="button" id="artist-create-btn" class="btn btn-primary btn-sm">${L('新建本地歌手', 'New Local Artist')}</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="artist-search" class="search-input search-input-full" type="search" placeholder="${esc(L('搜索歌手名、别名或总歌手名...', 'Search artist name, alias, or group...'))}" value="${esc(state.artistQ)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="${esc(L('来源筛选', 'Filter by source'))}">
            <button type="button" class="seg-btn ${state.artistSource === 'all' ? 'active' : ''}" data-asrc="all">${L('全部', 'All')}</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.artistSource === s.id ? 'active' : ''}" data-asrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? L('（已停用）', ' (Disabled)') : ''}</button>`).join('')}
          </div>
          <select id="artist-merge-filter" class="btn btn-sm" aria-label="${esc(L('合并状态筛选', 'Filter by merge status'))}">
            <option value="all" ${state.artistMerge === 'all' ? 'selected' : ''}>${L('全部合并状态', 'All Merge States')}</option>
            <option value="merged" ${state.artistMerge === 'merged' ? 'selected' : ''}>${L(`已合并总歌手（${state.mergedGroupCount} 组）`, `Artist Groups (${state.mergedGroupCount})`)}</option>
            <option value="unmerged" ${state.artistMerge === 'unmerged' ? 'selected' : ''}>${L('未合并', 'Unmerged')}</option>
          </select>
          <button type="button" id="artist-cols-btn" class="icon-btn icon-btn-outline" style="margin-left:auto" title="${esc(L('自定义列宽与顺序', 'Customize columns'))}" aria-label="${esc(L('列设置', 'Columns'))}">${ICONS.columns}</button>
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
    document.getElementById('artist-refresh-btn')?.addEventListener('click', (e) => {
      withSpin(e.currentTarget, () => loadArtists({ keepSelection: true })).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('artist-create-btn')?.addEventListener('click', () => openArtistDialog(null));
    document.getElementById('artist-cols-btn')?.addEventListener('click', () => artistCols.openConfigDialog(app, renderArtistsBody));
  }

  const artistCols = createTableColumns('catalog-artists', [
    {
      id: 'artist',
      label: () => L('歌手', 'Artist'),
      width: 240,
      minWidth: 140,
      locked: true,
      render: (a) => {
        const img = coverSrc(a.coverUrl);
        return `
          <div class="track-cell">
            ${img ? `<img class="track-thumb round" src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb round"></div>'}
            <div class="track-cell-text">
              <div class="track-title" title="${esc(a.id)}">${esc(a.displayName || a.name)}</div>
              ${a.displayName && a.displayName !== a.originalName ? `<div class="track-sub">${L(`原名：${esc(a.originalName)}`, `Original: ${esc(a.originalName)}`)}</div>` : ''}
            </div>
          </div>`;
      },
    },
    {
      id: 'source',
      label: () => L('来源', 'Source'),
      width: 110,
      minWidth: 70,
      render: (a) => (isGroupArtistId(a.id) ? renderSourceBadges(a.sources) : sourceBadgeHtml(a.source)),
    },
    {
      id: 'aliases',
      label: () => L('别名', 'Aliases'),
      width: 180,
      minWidth: 90,
      render: (a) => {
        const text = (a.aliases || []).join(' / ') || '—';
        return `<span title="${esc(text)}">${esc(text)}</span>`;
      },
    },
    {
      id: 'merge',
      label: () => L('合并状态', 'Merge Status'),
      width: 140,
      minWidth: 90,
      render: (a) => renderMergeCell(a),
    },
  ]);

  function renderArtistsBody() {
    const box = document.getElementById('artist-content');
    if (!box) return;
    const selectedCount = state.selectedArtistIds.size;
    const isMergedView = state.artistMerge === 'merged';
    const chosenArtists = [...state.selectedArtistIds].map((id) => state.selectedArtistMap.get(id) || state.artists.find((a) => a.id === id)).filter(Boolean);
    const hasGroupedSelection = chosenArtists.some((a) => a.merged || isGroupArtistId(a.id));
    const allPageChecked = state.artists.length > 0 && state.artists.every((a) => state.selectedArtistIds.has(a.id));
    const checkAllHtml = `<input type="checkbox" id="artist-check-all" ${allPageChecked ? 'checked' : ''} />`;

    preserveTableScroll(box, () => {
      box.innerHTML = `
      ${isMergedView ? renderMergedGroupsView() : `
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="cat-artists-table">
          ${artistCols.renderColGroup({ hasCheck: true, actionWidth: 48 })}
          <thead>${artistCols.renderHeaderCells({ checkAllHtml, actionWidth: 48 })}</thead>
          <tbody>
            ${state.artists.length ? state.artists.map((a) => {
              const checked = state.selectedArtistIds.has(a.id);
              return `
                <tr data-aid="${esc(a.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="artist-check" data-id="${esc(a.id)}" ${checked ? 'checked' : ''} /></td>
                  ${artistCols.renderRowCells(a)}
                  <td class="sticky-col"><button type="button" class="icon-btn icon-btn-row edit-artist-btn" data-id="${esc(a.id)}" title="${esc(L('编辑歌手', 'Edit Artist'))}" aria-label="${esc(L(`编辑 · ${a.name}`, `Edit · ${a.name}`))}">${ICONS.pencil}</button></td>
                </tr>`;
            }).join('') : `<tr><td colspan="${artistCols.totalColSpan({ hasCheck: true, hasAction: true })}" class="empty-state">${L('暂无匹配歌手', 'No matching artists')}</td></tr>`}
          </tbody>
        </table>
      </div>`}
      <div class="pagination-bar">
        <span class="track-sub">${isMergedView ? L(`共 ${state.mergedGroups.length} 个总歌手分组`, `${state.mergedGroups.length} artist groups`) : L(`本页显示 ${state.artists.length} 位歌手`, `Showing ${state.artists.length} artists`)}</span>
        ${isMergedView ? '' : `
        <div class="pagination-controls">
          <select id="artist-page-size" class="btn btn-sm" aria-label="${esc(L('每页数量', 'Items per page'))}">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.artistPageSize === n ? 'selected' : ''}>${L(`${n} 条/页`, `${n} / page`)}</option>`).join('')}
          </select>
          <button type="button" id="artist-prev-page" class="btn btn-sm" ${state.artistPage === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.artistPage + 1} 页`, `Page ${state.artistPage + 1}`)}</span>
          <button type="button" id="artist-next-page" class="btn btn-sm" ${state.artistHasNext ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>`}
      </div>
      ${!isMergedView && selectedCount ? `
        <div class="batch-bar">
          <span>${L(`已选择 <strong>${selectedCount}</strong> 位歌手`, `<strong>${selectedCount}</strong> artists selected`)}${hasGroupedSelection ? L('（含已归组歌手，不可新建分组）', ' (includes already grouped artists)') : ''}</span>
          <div style="display:flex;gap:8px">
            <button type="button" id="artist-clear-sel" class="btn btn-sm">${L('取消选择', 'Clear')}</button>
            <button type="button" id="artist-merge-btn" class="btn btn-primary btn-sm" ${selectedCount >= 2 && !hasGroupedSelection ? '' : 'disabled'}>${L('合并为总歌手', 'Merge into Group')}</button>
          </div>
        </div>` : ''}
    `;
    });

    artistCols.bindResize(document.getElementById('cat-artists-table'));
    document.getElementById('artist-page-size')?.addEventListener('change', (e) => {
      state.artistPageSize = Number(e.target.value);
      loadArtists({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('artist-prev-page')?.addEventListener('click', () => {
      if (state.artistPage > 0) { state.artistPage -= 1; loadArtists({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('artist-next-page')?.addEventListener('click', () => {
      if (state.artistHasNext) { state.artistPage += 1; loadArtists({ keepSelection: true, scrollTop: true }).catch((err) => toast(err.message, 'error')); }
    });
    const setArtistSelected = (artist, checked) => {
      if (!artist) return;
      if (checked) {
        state.selectedArtistIds.add(artist.id);
        state.selectedArtistMap.set(artist.id, artist);
      } else {
        state.selectedArtistIds.delete(artist.id);
        state.selectedArtistMap.delete(artist.id);
      }
    };
    document.getElementById('artist-check-all')?.addEventListener('change', (e) => {
      state.artists.forEach((a) => setArtistSelected(a, e.target.checked));
      renderArtistsBody();
    });
    document.getElementById('artist-clear-sel')?.addEventListener('click', () => {
      state.selectedArtistIds.clear();
      state.selectedArtistMap.clear();
      renderArtistsBody();
    });
    document.getElementById('artist-merge-btn')?.addEventListener('click', () => {
      const chosen = [...state.selectedArtistIds].map((id) => state.selectedArtistMap.get(id) || state.artists.find((a) => a.id === id)).filter(Boolean);
      openCreateGroupDialog(chosen);
    });
    box.querySelectorAll('.artist-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const artist = state.artists.find((a) => a.id === cb.dataset.id);
      setArtistSelected(artist || { id: cb.dataset.id }, cb.checked);
      renderArtistsBody();
    }));
    box.querySelectorAll('.manage-group-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.mergedGroups.find((g) => g.id === btn.dataset.gid);
      if (target) openGroupDialog(target);
    }));
    box.querySelectorAll('.dissolve-group-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      dissolveGroup(btn.dataset.gid, btn.dataset.gname, state.mergeRevision);
    }));
    box.querySelectorAll('.edit-member-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openArtistEditor(btn.dataset.mid);
    }));
    box.querySelectorAll('.remove-member-btn').forEach((btn) => btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await removeMemberFromGroup(btn.dataset.gid, btn.dataset.mid, btn.dataset.mname, Number(btn.dataset.count || 2), state.mergeRevision);
    }));
    box.querySelectorAll('.edit-artist-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.artists.find((a) => a.id === btn.dataset.id);
      if (target) openArtistDialog(target);
    }));
    box.querySelectorAll('tr[data-aid]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.aid;
      const artist = state.artists.find((a) => a.id === id);
      setArtistSelected(artist || { id }, !state.selectedArtistIds.has(id));
      renderArtistsBody();
    }));
  }

  async function loadAlbums({ resetPage = false, scrollTop = false } = {}) {
    if (resetPage) state.albumPage = 0;
    const offset = state.albumPage * state.albumPageSize;
    const params = new URLSearchParams({ source: state.albumSource, offset: String(offset), limit: String(state.albumPageSize) });
    if (state.albumQ.trim()) params.set('q', state.albumQ.trim());
    const data = await api(`/api/catalog/albums?${params.toString()}`);
    state.albums = data.albums || [];
    state.albumLoaded = true;
    state.albumHasNext = data.nextOffset != null;
    if (document.getElementById('album-content')) {
      renderAlbumsBody();
      if (scrollTop) scrollTableToTop(document.getElementById('album-content'));
    } else renderAlbumsShell();
  }

  async function showAlbums({ forceReload = false } = {}) {
    renderAlbumsShell();
    if (!state.albumLoaded || forceReload) {
      const box = document.getElementById('album-content');
      if (box) box.innerHTML = `<div class="empty-state">${L('正在加载专辑列表…', 'Loading albums…')}</div>`;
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
      app.openDialog(L('加载专辑信息…', 'Loading Album…'), `<div class="empty-state">${L('正在读取专辑详情…', 'Loading album details…')}</div>`);
      try {
        const res = await api(`/api/catalog/albums/${encodeURIComponent(albumOrId)}/detail`);
        album = res?.detail?.album || res?.album || null;
      } catch (err) {
        app.closeDialog();
        return toast(err.message, 'error');
      }
      if (!album) {
        app.closeDialog();
        return toast(L('未找到对应专辑记录。', 'Album record not found.'), 'error');
      }
    }
    openAlbumDialog(album, onSaved);
  }

  function openAlbumDialog(album, onSaved) {
    const isNew = !album;
    const isLocal = isNew || album.source === 'local';
    let selectedArtist = album?.artistId ? { id: album.artistId, name: album.artist || album.artistId } : null;

    app.openDialog(isNew ? L('新建本地专辑', 'New Local Album') : L(`编辑专辑（${sourceLabel(album.source)}）`, `Edit Album (${sourceLabel(album.source)})`), `
      <form id="album-edit-form" class="form-stack">
        ${isNew
          ? `<label class="field"><span>${L('原始专辑名', 'Original Album Title')}</span><input name="title" required /></label>`
          : `<div class="dialog-entity-head" title="${esc(album.id)}">
              ${coverThumbHtml({ src: coverSrc(album.coverUrl) })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(album.displayName || album.title)} ${sourceBadgeHtml(album.source)}</div>
                <div class="track-sub">${album.originalName && album.originalName !== (album.displayName || album.title) ? L(`原名：${esc(album.originalName)}`, `Original: ${esc(album.originalName)}`) : L(`来自 ${esc(sourceLabel(album.source))}`, `From ${esc(sourceLabel(album.source))}`)}</div>
              </div>
            </div>`}
        <label class="field"><span>${L('展示名（留空使用原始名）', 'Display Name (blank to use original)')}</span><input name="displayName" value="${esc(album?.displayName || '')}" /></label>
        <div class="field"><span>${L('归属歌手（专辑艺人）', 'Album Artist')}</span><div id="album-artist-picker"></div></div>
        <label class="field"><span>${L('发行年份（可选，留空清空）', 'Release Year (optional, leave blank to clear)')}</span><input name="year" type="number" min="1000" max="9999" value="${esc(album?.year ?? '')}" /></label>
        <label class="field"><span>${L('别名（逗号或换行分隔）', 'Aliases (comma or newline separated)')}</span><textarea name="aliases">${esc((album?.aliases || []).join('\n'))}</textarea></label>
        ${!isNew ? `
          <div class="modal-section">
            <div class="modal-section-title">${L('专辑收录曲目（点击封面试听 · 点击编辑）', 'Album Tracks (click cover to preview · click Edit)')}</div>
            <div id="album-tracks-box" class="compact-track-list"><div class="track-sub" style="padding:10px">${L('加载曲目列表…', 'Loading tracks…')}</div></div>
          </div>` : ''}
        <div class="form-actions">
          <button type="button" id="album-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${isNew ? L('创建专辑', 'Create Album') : L('保存修改', 'Save Changes')}</button>
        </div>
      </form>
    `);

    mountSingleEntityPicker(document.getElementById('album-artist-picker'), {
      kind: 'artist',
      source: isLocal ? 'local' : 'all',
      initial: selectedArtist,
      placeholder: isLocal ? L('搜索本地歌手或输入新歌手名快建…', 'Search local artists or type a new name…') : L('搜索任意来源歌手…', 'Search artists from any source…'),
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
            box.innerHTML = `<div class="track-sub" style="padding:10px">${L('该专辑暂无收录曲目。', 'No tracks in this album yet.')}</div>`;
            return;
          }
          box.innerHTML = tracks.map((t, i) => `
            <div class="compact-track-row">
              <div class="track-cell" style="min-width:0;flex:1;gap:8px">
                <span class="track-index">${i + 1}</span>
                ${coverThumbHtml({ src: coverSrc(t.coverUrl || album.coverUrl), id: t.id, attr: 'data-alb-play', size: 'sm' })}
                <div style="min-width:0;flex:1">
                  <div class="track-title" style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.title)}</div>
                  <div class="track-sub">${esc(t.artist || album.artist || L('未知歌手', 'Unknown Artist'))} · ${formatDuration(t.duration)}</div>
                </div>
              </div>
              <div class="row-actions" style="flex:0 0 auto;gap:6px">
                ${sourceBadgeHtml(t.source || album.source)}
                <button type="button" class="btn btn-sm alb-edit-track-btn" data-tid="${esc(t.id)}" style="height:26px;padding:0 8px;font-size:12px">${L('编辑', 'Edit')}</button>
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
          if (box) box.innerHTML = `<div class="track-sub" style="padding:10px">${L('无法读取专辑曲目。', 'Failed to load album tracks.')}</div>`;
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
          toast(L('已创建本地专辑。', 'Local album created.'));
        } else {
          body.expectedUpdatedAt = album.updatedAt;
          await api(`/api/catalog/albums/${encodeURIComponent(album.id)}`, { method: 'PATCH', body });
          toast(L('专辑信息已更新。', 'Album updated.'));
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
        <button type="button" id="album-refresh-btn" class="icon-btn icon-btn-outline" title="${esc(L('刷新列表', 'Refresh'))}" aria-label="${esc(L('刷新列表', 'Refresh'))}">${ICONS.refresh}</button>
        <button type="button" id="album-create-btn" class="btn btn-primary btn-sm">${L('新建本地专辑', 'New Local Album')}</button>
      `)}
      <div class="toolbar-stack">
        <div class="toolbar-row">
          <input id="album-search" class="search-input search-input-full" type="search" placeholder="${esc(L('搜索专辑名、别名或 ID...', 'Search album title, alias, or ID...'))}" value="${esc(state.albumQ)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="${esc(L('来源筛选', 'Filter by source'))}">
            <button type="button" class="seg-btn ${state.albumSource === 'all' ? 'active' : ''}" data-bsrc="all">${L('全部', 'All')}</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.albumSource === s.id ? 'active' : ''}" data-bsrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? L('（已停用）', ' (Disabled)') : ''}</button>`).join('')}
          </div>
          <button type="button" id="album-cols-btn" class="icon-btn icon-btn-outline" style="margin-left:auto" title="${esc(L('自定义列宽与顺序', 'Customize columns'))}" aria-label="${esc(L('列设置', 'Columns'))}">${ICONS.columns}</button>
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
    document.getElementById('album-refresh-btn')?.addEventListener('click', (e) => {
      withSpin(e.currentTarget, () => loadAlbums()).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('album-create-btn')?.addEventListener('click', () => openAlbumDialog(null));
    document.getElementById('album-cols-btn')?.addEventListener('click', () => albumCols.openConfigDialog(app, renderAlbumsBody));
  }

  const albumCols = createTableColumns('catalog-albums', [
    {
      id: 'album',
      label: () => L('专辑', 'Album'),
      width: 260,
      minWidth: 140,
      locked: true,
      render: (a) => {
        const img = coverSrc(a.coverUrl);
        return `
          <div class="track-cell">
            ${img ? `<img class="track-thumb" src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="track-thumb"></div>'}
            <div class="track-cell-text">
              <div class="track-title" title="${esc(a.id)}">${esc(a.displayName || a.title)}</div>
              ${a.displayName && a.displayName !== a.originalName ? `<div class="track-sub">${L(`原名：${esc(a.originalName)}`, `Original: ${esc(a.originalName)}`)}</div>` : ''}
            </div>
          </div>`;
      },
    },
    {
      id: 'source',
      label: () => L('来源', 'Source'),
      width: 84,
      minWidth: 64,
      render: (a) => sourceBadgeHtml(a.source),
    },
    {
      id: 'artist',
      label: () => L('归属歌手', 'Artist'),
      width: 180,
      minWidth: 90,
      render: (a) => `<span title="${esc(a.artist || '')}">${esc(a.artist || '—')}</span>`,
    },
    {
      id: 'year',
      label: () => L('年份', 'Year'),
      width: 76,
      minWidth: 56,
      align: 'right',
      render: (a) => esc(a.year ?? '—'),
    },
  ]);

  function renderAlbumsBody() {
    const box = document.getElementById('album-content');
    if (!box) return;
    preserveTableScroll(box, () => {
      box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="cat-albums-table">
          ${albumCols.renderColGroup({ hasCheck: false, actionWidth: 48 })}
          <thead>${albumCols.renderHeaderCells({ checkAllHtml: '', actionWidth: 48 })}</thead>
          <tbody>
            ${state.albums.length ? state.albums.map((a) => `
                <tr data-albid="${esc(a.id)}">
                  ${albumCols.renderRowCells(a)}
                  <td class="sticky-col"><button type="button" class="icon-btn icon-btn-row edit-album-btn" data-id="${esc(a.id)}" title="${esc(L('编辑专辑', 'Edit Album'))}" aria-label="${esc(L(`编辑 · ${a.title}`, `Edit · ${a.title}`))}">${ICONS.pencil}</button></td>
                </tr>`).join('') : `<tr><td colspan="${albumCols.totalColSpan({ hasCheck: false, hasAction: true })}" class="empty-state">${L('暂无匹配专辑', 'No matching albums')}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <span class="track-sub">${L(`本页显示 ${state.albums.length} 张专辑`, `Showing ${state.albums.length} albums`)}</span>
        <div class="pagination-controls">
          <select id="album-page-size" class="btn btn-sm" aria-label="${esc(L('每页数量', 'Items per page'))}">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.albumPageSize === n ? 'selected' : ''}>${L(`${n} 条/页`, `${n} / page`)}</option>`).join('')}
          </select>
          <button type="button" id="album-prev-page" class="btn btn-sm" ${state.albumPage === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.albumPage + 1} 页`, `Page ${state.albumPage + 1}`)}</span>
          <button type="button" id="album-next-page" class="btn btn-sm" ${state.albumHasNext ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>
      </div>
    `;
    });

    albumCols.bindResize(document.getElementById('cat-albums-table'));
    document.getElementById('album-page-size')?.addEventListener('change', (e) => {
      state.albumPageSize = Number(e.target.value);
      loadAlbums({ resetPage: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('album-prev-page')?.addEventListener('click', () => {
      if (state.albumPage > 0) { state.albumPage -= 1; loadAlbums({ scrollTop: true }).catch((err) => toast(err.message, 'error')); }
    });
    document.getElementById('album-next-page')?.addEventListener('click', () => {
      if (state.albumHasNext) { state.albumPage += 1; loadAlbums({ scrollTop: true }).catch((err) => toast(err.message, 'error')); }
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
      state.groups = [];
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
      state.selectedArtistMap.clear();
    },
    showArtists,
    showAlbums,
    loadArtists,
    loadAlbums,
    openArtistEditor,
    openAlbumEditor,
  };
}
