import { api, apiUpload, coverSrc, coverThumbHtml, esc, formatDuration, sourceBadgeHtml, sourceLabel, toast } from './api.js';
import { mountSingleEntityPicker } from './catalog-pickers.js';

const GROUP_ID_PATTERN = /^art_grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isGroupArtistId(id) {
  return GROUP_ID_PATTERN.test(String(id || ''));
}

function renderSourceBadges(sources = []) {
  const list = [...new Set((Array.isArray(sources) ? sources : [sources]).filter(Boolean))];
  if (!list.length) return '<span class="source-pill">总歌手</span>';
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
    state.groups = data.groups || state.mergedGroups;
    state.artistLoaded = true;
    state.artistHasNext = data.nextOffset != null;
    state.mergeRevision = data.mergeRevision ?? 0;
    state.mergedGroupCount = data.mergedGroupCount ?? state.groups.length;
    if (!keepSelection) state.selectedArtistIds.clear();

    const opt = document.querySelector('#artist-merge-filter option[value="merged"]');
    if (opt) opt.textContent = `已合并总歌手（${state.mergedGroupCount} 组）`;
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

  function mountPhotoSection(container, targetId, { title = '歌手写真 / 头像', onUpdated } = {}) {
    if (!container) return;
    let photoRevision = 0;
    let managed = false;
    let loaded = false;

    const renderStatus = (ws, errMsg = '') => {
      if (errMsg) {
        container.innerHTML = `
          <div class="modal-section-title">${esc(title)}</div>
          <div class="track-sub" style="color:var(--danger)">无法读取写真状态：${esc(errMsg)}</div>
        `;
        return;
      }
      const modeText = ws?.photo
        ? (ws.mode === 'automatic' ? '自动匹配' : '手动固定')
        : '暂无固定写真';
      const note = !ws?.managed
        ? '该外源歌手尚未入库，无法固定写真。'
        : `当前状态：${modeText}（更换写真后立即生效，无需再点底部保存）`;
      container.innerHTML = `
        <div class="modal-section-title">${esc(title)}</div>
        <div class="track-sub">${esc(note)}</div>
        <div class="row-actions">
          <button type="button" class="btn btn-sm photo-auto-btn" ${ws?.managed ? '' : 'disabled'}>自动获取高清写真</button>
          <label class="btn btn-sm cover-upload-label${ws?.managed ? '' : ' disabled'}" style="${ws?.managed ? '' : 'opacity:0.5;pointer-events:none'}">
            手动上传写真
            <input type="file" class="photo-upload-input hidden" accept="image/jpeg,image/png,image/webp" ${ws?.managed ? '' : 'disabled'} />
          </label>
        </div>
      `;

      container.querySelector('.photo-auto-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '获取中…';
        try {
          const res = await api(`/api/catalog/artists/${encodeURIComponent(targetId)}/photo/auto`, {
            method: 'POST',
            body: { expectedRevision: photoRevision },
          });
          photoRevision = Number(res?.revision ?? photoRevision);
          managed = res?.managed !== false;
          toast(res?.outcome === 'no_match' ? '未找到合适的横向高清写真。' : (res?.outcome === 'unchanged' ? '当前写真已是最新匹配结果。' : '已自动更新歌手写真。'));
          renderStatus({ revision: photoRevision, managed, photo: res?.photo ?? ws?.photo, mode: res?.mode ?? ws?.mode });
          if (state.artistLoaded) await loadArtists({ keepSelection: true });
          if (onUpdated) onUpdated(res);
        } catch (err) {
          toast(err.message, 'error');
          if (err.status === 409) await loadWorkspace();
          else {
            btn.disabled = !managed;
            btn.textContent = '自动获取高清写真';
          }
        }
      });

      container.querySelector('.photo-upload-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          toast('正在上传歌手写真…');
          const res = await apiUpload(
            `/api/catalog/artists/${encodeURIComponent(targetId)}/photo/upload?expectedRevision=${photoRevision}`,
            file,
          );
          photoRevision = Number(res?.revision ?? photoRevision);
          managed = res?.managed !== false;
          toast('歌手写真已更新。');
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
        container.innerHTML = `<div class="modal-section-title">${esc(title)}</div><div class="track-sub">正在读取写真状态…</div>`;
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
    if (!confirm(`确定解散总歌手「${groupName || groupId}」？解散后成员将恢复为独立单源身份，总歌手固定写真会被清除。`)) return false;
    try {
      const latest = Number.isSafeInteger(expectedRevision) ? { revision: expectedRevision } : await fetchLatestGroups();
      const res = await api(`/api/catalog/artist-groups/${encodeURIComponent(groupId)}`, {
        method: 'DELETE',
        body: { expectedRevision: latest.revision ?? state.mergeRevision },
      });
      state.mergeRevision = res.revision ?? state.mergeRevision;
      toast('已解散总歌手分组。');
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
      ? `「${memberName || memberId}」是该总歌手的最后一位成员，移出后将自动解散该分组。确定继续？`
      : `确定将「${memberName || memberId}」移出该总歌手分组？（剩余 1 位成员时分组不会自动解散）`;
    if (!confirm(tip)) return null;
    try {
      const latest = Number.isSafeInteger(expectedRevision) ? { revision: expectedRevision } : await fetchLatestGroups();
      const res = await api(`/api/catalog/artist-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`, {
        method: 'DELETE',
        body: { expectedRevision: latest.revision ?? state.mergeRevision },
      });
      state.mergeRevision = res.revision ?? state.mergeRevision;
      toast(res.dissolved ? '已移出最后一位成员并解散总歌手分组。' : '已将该成员移出总歌手分组。');
      if (state.artistLoaded) await loadArtists({ keepSelection: true });
      return res;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    }
  }

  async function openGroupDialog(group, onSaved) {
    if (!group?.id) return toast('未找到对应的总歌手分组。', 'error');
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
      app.openDialog(`管理总歌手 · ${currentGroup.name}`, `
        <form id="group-edit-form" class="form-stack">
          <div class="dialog-entity-head" title="${esc(currentGroup.id)}">
            ${coverThumbHtml({ src: coverSrc(currentGroup.coverUrl), round: true })}
            <div style="min-width:0;flex:1">
              <div class="track-title">${esc(currentGroup.name)} ${renderSourceBadges(currentGroup.sources)}</div>
              <div class="track-sub">总歌手 · 共 ${members.length} 位成员</div>
            </div>
          </div>
          <label class="field"><span>总歌手展示名</span><input name="name" value="${esc(currentGroup.name || '')}" required /></label>
          <label class="field"><span>别名（逗号或换行分隔，用于搜索归并）</span><textarea name="aliases" placeholder="例如：周董, Jay Chou">${esc((currentGroup.aliases || []).join('\n'))}</textarea></label>

          <div id="group-photo-section" class="modal-section"></div>

          <div class="modal-section">
            <div class="modal-section-title">分组内成员（${members.length} 位 · 加入或移出立即生效）</div>
            <div class="merge-chip-list">
              ${members.map((m) => `
                <span class="merge-chip">
                  ${esc(m.name || m.id)} ${sourceBadgeHtml(m.source)}
                  <button type="button" class="dlg-remove-member" data-mid="${esc(m.id)}" data-mname="${esc(m.name || m.id)}" title="移出总歌手">✕</button>
                </span>`).join('') || '<span class="track-sub">暂无成员</span>'}
            </div>
            <div class="toolbar-row" style="margin-top:6px">
              <input type="search" id="dlg-group-cand-search" class="search-input" style="min-width:160px" placeholder="搜索要加入的歌手名、别名或 ID…" />
              <label class="check-row" style="white-space:nowrap"><input type="checkbox" id="dlg-group-cand-online" /><span>联机搜外源</span></label>
            </div>
            <div id="dlg-group-candidates" class="form-stack" style="gap:6px"></div>
          </div>

          <div class="form-actions" style="justify-content:space-between">
            <button type="button" id="group-dissolve-btn" class="btn btn-danger">解散总歌手</button>
            <div style="display:flex;gap:8px">
              <button type="button" id="group-cancel-btn" class="btn">取消</button>
              <button type="submit" class="btn btn-primary">保存名称与别名</button>
            </div>
          </div>
        </form>
      `, { size: 'lg' });

      mountPhotoSection(document.getElementById('group-photo-section'), currentGroup.id, {
        title: '总歌手固定写真 / 头像',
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
        candBox.innerHTML = '<div class="track-sub">搜索候选中…</div>';
        try {
          const params = new URLSearchParams({ q });
          if (onlineEl?.checked) params.set('online', '1');
          const res = await api(`/api/catalog/artist-groups/candidates?${params.toString()}`);
          if (Number.isSafeInteger(res?.revision)) groupRevision = res.revision;
          const memberSet = new Set((currentGroup.members || []).map((m) => m.id));
          const list = (res.candidates || []).filter((c) => !memberSet.has(c.id));
          if (!list.length) {
            candBox.innerHTML = '<div class="track-sub">未找到可加入的候选歌手。</div>';
            return;
          }
          candBox.innerHTML = list.slice(0, 10).map((c) => {
            const inOther = Boolean(c.groupId && c.groupId !== currentGroup.id);
            return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(c.name || c.id)}</strong> ${sourceBadgeHtml(c.source)}${c.registered === false ? ' <span class="source-pill">在线未入库</span>' : ''}</div>
                  <div class="track-sub">来自 ${esc(sourceLabel(c.source))}${inOther ? ' · 已属于其他总歌手' : ''}</div>
                </div>
                <button type="button" class="btn btn-sm do-add-member" data-id="${esc(c.id)}" ${inOther ? 'disabled' : ''}>${inOther ? '已在其他组' : '加入总歌手'}</button>
              </div>
            `;
          }).join('');
          candBox.querySelectorAll('.do-add-member').forEach((btn) => {
            btn.addEventListener('click', async () => {
              btn.disabled = true;
              btn.textContent = '加入中…';
              try {
                const added = await api(`/api/catalog/artist-groups/${encodeURIComponent(currentGroup.id)}/members`, {
                  method: 'POST',
                  body: { artistId: btn.dataset.id, expectedRevision: groupRevision },
                });
                groupRevision = added.revision ?? groupRevision;
                state.mergeRevision = groupRevision;
                currentGroup = added.group || currentGroup;
                toast('已加入总歌手分组。');
                if (state.artistLoaded) await loadArtists({ keepSelection: true });
                render();
                if (onSaved) onSaved();
              } catch (err) {
                toast(err.message, 'error');
                btn.disabled = false;
                btn.textContent = '加入总歌手';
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
        if (!name) return toast('总歌手名称不能为空。', 'error');
        try {
          const updated = await api(`/api/catalog/artist-groups/${encodeURIComponent(currentGroup.id)}`, {
            method: 'PATCH',
            body: { name, aliases, expectedRevision: groupRevision },
          });
          groupRevision = updated.revision ?? groupRevision;
          state.mergeRevision = groupRevision;
          currentGroup = updated.group || currentGroup;
          toast('总歌手信息已更新。');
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
      if (!group) return toast('未找到对应的总歌手分组。', 'error');
      return openGroupDialog(group, onSaved);
    }
    let artist = typeof artistOrId === 'string'
      ? state.artists.find((a) => a.id === artistOrId) || null
      : artistOrId;
    if (typeof artistOrId === 'string' && !artist) {
      app.openDialog('加载歌手信息…', '<div class="empty-state">正在读取歌手详情…</div>');
      try {
        const res = await api(`/api/catalog/artists/${encodeURIComponent(artistOrId)}/detail`);
        artist = res?.detail?.artist || res?.artist || res?.detail || null;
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
    if (isGroupArtistId(artist?.id)) return openGroupDialog(artist, onSaved);
    const isNew = !artist;
    const inGroup = !isNew && Boolean(artist.groupId);
    const isLocal = isNew || artist.source === 'local';

    app.openDialog(isNew ? '新建本地歌手' : `编辑歌手（${sourceLabel(artist.source)}）`, `
      <form id="artist-edit-form" class="form-stack">
        ${isNew
          ? '<label class="field"><span>原始歌手名</span><input name="name" required /></label>'
          : `<div class="dialog-entity-head" title="${esc(artist.id)}">
              ${coverThumbHtml({ src: coverSrc(artist.coverUrl), round: true })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(artist.displayName || artist.name)} ${sourceBadgeHtml(artist.source)}</div>
                <div class="track-sub">${artist.originalName && artist.originalName !== (artist.displayName || artist.name) ? `原名：${esc(artist.originalName)}` : `来自 ${esc(sourceLabel(artist.source))}`}</div>
              </div>
            </div>`}
        ${inGroup
          ? `<div class="readonly-box">该歌手属于总歌手「<strong>${esc(artist.groupName || '总歌手')}</strong>」。
              <button type="button" id="dlg-open-group" class="btn btn-sm" style="margin-left:8px">管理总歌手</button>
             </div>`
          : ''}
        <label class="field"><span>展示名（留空使用原始名）</span><input name="displayName" value="${esc(artist?.displayName || '')}" /></label>
        <label class="field"><span>别名（逗号或换行分隔，用于搜索与归并）</span><textarea name="aliases" placeholder="例如：周董, Jay Chou">${esc((artist?.aliases || []).join('\n'))}</textarea></label>
        ${isLocal ? `
          <label class="check-row">
            <input type="checkbox" name="defaultForName" ${artist?.defaultForName ? 'checked' : ''} />
            <span>设为同名本地歌手默认项</span>
          </label>` : ''}
        ${!isNew ? '<div id="artist-photo-section" class="modal-section"></div>' : ''}
        ${!isNew && !inGroup ? `
          <div class="modal-section">
            <div class="modal-section-title">与另一位歌手合并为总歌手（新建至少 2 位成员）</div>
            <div class="toolbar-row">
              <input type="search" id="dlg-merge-search" class="search-input" style="min-width:160px" placeholder="输入歌手名、别名或 ID 搜索候选…" />
              <label class="check-row" style="white-space:nowrap"><input type="checkbox" id="dlg-merge-online" /><span>联机搜外源</span></label>
            </div>
            <div id="dlg-merge-candidates" class="form-stack" style="gap:6px"></div>
          </div>` : ''}
        <div class="form-actions">
          <button type="button" id="artist-cancel-btn" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">${isNew ? '创建歌手' : '保存修改'}</button>
        </div>
      </form>
    `);

    if (!isNew) {
      mountPhotoSection(document.getElementById('artist-photo-section'), artist.id, {
        title: '歌手写真 / 头像',
        onUpdated: onSaved,
      });
    }

    document.getElementById('dlg-open-group')?.addEventListener('click', async () => {
      try {
        const group = await findGroupById(artist.groupId);
        if (!group) return toast('未找到对应的总歌手分组。', 'error');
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
        candBox.innerHTML = '<div class="track-sub">搜索中…</div>';
        try {
          const params = new URLSearchParams({ q: trimmed });
          if (onlineEl?.checked) params.set('online', '1');
          const res = await api(`/api/catalog/artist-groups/candidates?${params.toString()}`);
          const rev = res.revision ?? state.mergeRevision;
          const list = (res.candidates || []).filter((c) => c.id !== artist.id);
          if (!list.length) {
            candBox.innerHTML = '<div class="track-sub">未找到可合并的候选歌手。</div>';
            return;
          }
          candBox.innerHTML = list.slice(0, 8).map((c) => {
            const busy = Boolean(c.groupId);
            return `
              <div class="candidate-card" style="cursor:default">
                <div style="flex:1;min-width:0">
                  <div><strong>${esc(c.name || c.id)}</strong> ${sourceBadgeHtml(c.source)}${c.registered === false ? ' <span class="source-pill">在线未入库</span>' : ''}</div>
                  <div class="track-sub">来自 ${esc(sourceLabel(c.source))}${busy ? ' · 已属于其他总歌手' : ''}</div>
                </div>
                <button type="button" class="btn btn-sm do-quick-merge" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${busy ? '已在分组' : '合并建组'}</button>
              </div>
            `;
          }).join('');
          candBox.querySelectorAll('.do-quick-merge').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const targetName = artist.displayName || artist.name;
              if (!confirm(`将「${targetName}」与「${btn.dataset.name}」合并为总歌手？`)) return;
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
                toast('已创建总歌手分组。');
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

  function openCreateGroupDialog(selectedList) {
    if (selectedList.length < 2) {
      return toast('新建总歌手至少需要选择 2 位成员。', 'error');
    }
    const alreadyGrouped = selectedList.filter((a) => a.merged || isGroupArtistId(a.id));
    if (alreadyGrouped.length) {
      return toast('所选歌手中已有属于总歌手的成员，请取消勾选或直接打开对应总歌手管理。', 'error');
    }
    const defaultName = (selectedList.find((a) => a.source === 'local') || selectedList[0]);
    const initialName = defaultName?.displayName || defaultName?.name || '';
    app.openDialog(`新建总歌手（${selectedList.length} 位成员）`, `
      <form id="artist-merge-form" class="form-stack">
        <div class="track-sub">合并后将在曲库中统一展示为一个总歌手，随时可增删成员、改名、更换写真或解散。</div>
        <label class="field"><span>总歌手展示名</span><input name="name" value="${esc(initialName)}" required /></label>
        <label class="field"><span>别名（逗号或换行分隔，可选）</span><textarea name="aliases" placeholder="例如：周董, Jay Chou"></textarea></label>
        <div class="modal-section">
          <div class="modal-section-title">待合并成员（${selectedList.length} 位）</div>
          <div class="merge-chip-list">
            ${selectedList.map((a) => `
              <span class="merge-chip">
                ${esc(a.displayName || a.name)} ${sourceBadgeHtml(a.source)}
              </span>`).join('')}
          </div>
        </div>
        <div class="form-actions">
          <button type="button" id="merge-cancel-btn" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">创建总歌手</button>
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
        toast(`已创建总歌手「${res.group?.name || name}」。`);
        app.closeDialog();
        await loadArtists();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderMergeCell(a) {
    if (a.merged && a.groupId) {
      return `<span class="source-pill ok" title="${esc(a.groupId)}">总歌手 · ${esc(a.groupName || a.groupId)}</span>`;
    }
    return a.defaultForName ? '<span class="source-pill">同名默认</span>' : '<span class="track-sub">未合并</span>';
  }

  function renderMergedGroupsView() {
    if (!state.mergedGroups.length) {
      return '<div class="empty-state">暂无已合并的总歌手分组</div>';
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
                      <span class="source-pill ok">总歌手 · ${members.length} 位成员</span>
                    </div>
                    <div class="track-sub" title="${esc(g.id)}">
                      ${g.aliases?.length ? `别名：${esc(g.aliases.join(' / '))}` : '暂无别名'}
                    </div>
                  </div>
                </div>
                <div class="row-actions">
                  <button type="button" class="btn btn-sm manage-group-btn" data-gid="${esc(g.id)}">编辑总歌手</button>
                  <button type="button" class="btn btn-sm btn-danger dissolve-group-btn" data-gid="${esc(g.id)}" data-gname="${esc(g.name || g.id)}">解散分组</button>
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
                        <button type="button" class="btn btn-sm edit-member-btn" data-mid="${esc(m.id)}">编辑成员</button>
                        <button type="button" class="btn btn-sm remove-member-btn" data-gid="${esc(g.id)}" data-mid="${esc(m.id)}" data-mname="${esc(m.name || m.id)}" data-count="${members.length}">移出分组</button>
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
      { id: 'kugou', label: '酷狗音乐', enabled: true },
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
          <input id="artist-search" class="search-input search-input-full" type="search" placeholder="搜索歌手名、别名或总歌手名..." value="${esc(state.artistQ)}" />
        </div>
        <div class="toolbar-row">
          <div class="segmented" role="tablist" aria-label="来源筛选">
            <button type="button" class="seg-btn ${state.artistSource === 'all' ? 'active' : ''}" data-asrc="all">全部</button>
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.artistSource === s.id ? 'active' : ''}" data-asrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
          </div>
          <select id="artist-merge-filter" class="btn btn-sm" aria-label="合并状态筛选">
            <option value="all" ${state.artistMerge === 'all' ? 'selected' : ''}>全部合并状态</option>
            <option value="merged" ${state.artistMerge === 'merged' ? 'selected' : ''}>已合并总歌手（${state.mergedGroupCount} 组）</option>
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
    const chosenArtists = state.artists.filter((a) => state.selectedArtistIds.has(a.id));
    const hasGroupedSelection = chosenArtists.some((a) => a.merged || isGroupArtistId(a.id));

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
                        <div class="track-title" title="${esc(a.id)}">${esc(a.displayName || a.name)}</div>
                        ${a.displayName && a.displayName !== a.originalName ? `<div class="track-sub">原名：${esc(a.originalName)}</div>` : ''}
                      </div>
                    </div>
                  </td>
                  <td>${isGroupArtistId(a.id) ? renderSourceBadges(a.sources) : sourceBadgeHtml(a.source)}</td>
                  <td>${esc((a.aliases || []).join(' / ') || '—')}</td>
                  <td>${renderMergeCell(a)}</td>
                  <td><button type="button" class="btn btn-sm edit-artist-btn" data-id="${esc(a.id)}">编辑</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="6" class="empty-state">暂无匹配歌手</td></tr>'}
          </tbody>
        </table>
      </div>`}
      <div class="pagination-bar">
        <span class="track-sub">${isMergedView ? `共 ${state.mergedGroups.length} 个总歌手分组` : `本页显示 ${state.artists.length} 位歌手`}</span>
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
          <span>已选择 <strong>${selectedCount}</strong> 位歌手${hasGroupedSelection ? '（含已归组歌手，不可新建分组）' : ''}</span>
          <div style="display:flex;gap:8px">
            <button type="button" id="artist-clear-sel" class="btn btn-sm">取消选择</button>
            <button type="button" id="artist-merge-btn" class="btn btn-primary btn-sm" ${selectedCount >= 2 && !hasGroupedSelection ? '' : 'disabled'}>合并为总歌手</button>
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
      openCreateGroupDialog(chosen);
    });
    box.querySelectorAll('.artist-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedArtistIds.add(cb.dataset.id);
      else state.selectedArtistIds.delete(cb.dataset.id);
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
          : `<div class="dialog-entity-head" title="${esc(album.id)}">
              ${coverThumbHtml({ src: coverSrc(album.coverUrl) })}
              <div style="min-width:0;flex:1">
                <div class="track-title">${esc(album.displayName || album.title)} ${sourceBadgeHtml(album.source)}</div>
                <div class="track-sub">${album.originalName && album.originalName !== (album.displayName || album.title) ? `原名：${esc(album.originalName)}` : `来自 ${esc(sourceLabel(album.source))}`}</div>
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
            ${getSources().map((s) => `<button type="button" class="seg-btn ${state.albumSource === s.id ? 'active' : ''}" data-bsrc="${esc(s.id)}">${esc(sourceLabel(s.id))}${s.enabled === false ? '（已停用）' : ''}</button>`).join('')}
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
                        <div class="track-title" title="${esc(a.id)}">${esc(a.displayName || a.title)}</div>
                        ${a.displayName && a.displayName !== a.originalName ? `<div class="track-sub">原名：${esc(a.originalName)}</div>` : ''}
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
