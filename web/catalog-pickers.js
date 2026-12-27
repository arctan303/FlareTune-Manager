import { api, apiUpload, coverSrc, esc, isLocalSource, sourceShortLabel, toast } from './api.js';
import { L } from './i18n.js';

/**
 * Reusable cover editor widget (supports local & third-party tracks).
 * Calls onChange({ mode: 'keep' | 'set' | 'clear', coverRef: string | null })
 */
export function mountCoverField(container, { coverUrl = '', isLocal = true, customCover = false, onChange }) {
  let state = { mode: 'keep', coverRef: null, previewUrl: coverSrc(coverUrl) };

  const emit = () => onChange({ mode: state.mode, coverRef: state.coverRef });

  const render = () => {
    const hasCover = Boolean(state.previewUrl);
    const canClear = isLocal ? hasCover : (Boolean(customCover) || state.mode === 'set');
    const clearLabel = isLocal ? L('移除封面', 'Remove Cover') : L('恢复来源封面', 'Restore Source Cover');
    container.innerHTML = `
      <div class="cover-editor">
        <div class="cover-preview-box">
          ${hasCover ? `<img src="${esc(state.previewUrl)}" referrerpolicy="no-referrer" alt="" />` : `<span class="muted">${L('无封面', 'No Cover')}</span>`}
        </div>
        <div class="cover-editor-actions">
          <div class="row-actions">
            <label class="btn btn-sm cover-upload-label">
              ${L('上传封面', 'Upload Cover')}
              <input type="file" accept="image/jpeg,image/png,image/webp" class="hidden" id="cover-file-input" />
            </label>
            ${canClear ? `<button type="button" class="btn btn-sm" id="cover-clear-btn">${clearLabel}</button>` : ''}
          </div>
          <div class="muted" style="font-size:12px;">
            ${state.mode === 'set' ? L('已上传新封面，点击底部保存后生效。', 'New cover uploaded. Click Save below to apply.') : (state.mode === 'clear' ? (isLocal ? L('保存后将移除封面。', 'Cover will be removed after saving.') : L('保存后将恢复为来源默认封面。', 'Default source cover will be restored after saving.')) : L('支持 JPG / PNG / WebP（最大 8 MB）。', 'Supports JPG / PNG / WebP (max 8 MB).'))}
          </div>
        </div>
      </div>
    `;
    const fileInput = container.querySelector('#cover-file-input');
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        toast(L('正在上传封面…', 'Uploading cover…'));
        const res = await apiUpload('/api/catalog/media/cover', file);
        state = { mode: 'set', coverRef: res.coverRef, previewUrl: URL.createObjectURL(file) };
        emit();
        render();
        toast(L('封面已上传，请保存修改', 'Cover uploaded. Save changes to apply.'), 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    container.querySelector('#cover-clear-btn')?.addEventListener('click', () => {
      state = { mode: 'clear', coverRef: null, previewUrl: '' };
      emit();
      render();
    });
  };
  render();
}

/**
 * Reusable single entity picker (Artist or Album) with search & optional inline creation.
 */
export function mountSingleEntityPicker(container, {
  kind = 'artist',
  source = 'local',
  initial = null,
  placeholder = L('搜索名称…', 'Search by name…'),
  allowCreate = true,
  onChange,
}) {
  let selected = initial && initial.id ? { id: initial.id, name: initial.name || initial.id } : null;
  let results = [];
  let query = '';
  let open = false;
  let timer = null;

  const endpoint = kind === 'album' ? '/api/catalog/albums' : '/api/catalog/artists';
  const createLabel = kind === 'album' ? L('新建本地专辑', 'Create Local Album') : L('新建本地歌手', 'Create Local Artist');

  const emit = () => onChange(selected);

  async function search(q) {
    const params = new URLSearchParams({ source, q, limit: '15', offset: '0', compact: '1' });
    const data = await api(`${endpoint}?${params.toString()}`);
    results = kind === 'album' ? (data.albums || []) : (data.artists || []);
    renderDropdown();
  }

  function renderDropdown() {
    const dd = container.querySelector('.picker-dropdown');
    if (!dd) return;
    if (!open) { dd.classList.add('hidden'); return; }
    dd.classList.remove('hidden');
    const trimmed = query.trim();
    const rows = results.map((item) => {
      const label = item.displayName || item.title || item.name || item.id;
      const sub = [sourceShortLabel(item.source), item.artist || '', item.year || ''].filter(Boolean).join(' · ');
      return `
        <button type="button" class="picker-option" data-id="${esc(item.id)}" data-name="${esc(label)}">
          <span>${esc(label)}</span>
          <span class="muted" style="font-size:11px;">${esc(sub)}</span>
        </button>
      `;
    }).join('');
    const createBtn = allowCreate && (isLocalSource(source) || source === 'all') && trimmed
      ? `<button type="button" class="picker-option picker-create" data-create="${esc(trimmed)}">+ ${createLabel}${L(`「${esc(trimmed)}」`, ` "${esc(trimmed)}"`)}</button>`
      : '';
    dd.innerHTML = rows + createBtn || `<div class="muted" style="padding:8px 10px;font-size:12px;">${L('未找到匹配项', 'No matches found')}</div>`;
    dd.querySelectorAll('.picker-option[data-id]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selected = { id: btn.dataset.id, name: btn.dataset.name };
        open = false;
        query = '';
        emit();
        render();
      });
    });
    dd.querySelector('.picker-create')?.addEventListener('mousedown', async (e) => {
      e.preventDefault();
      const name = e.currentTarget.dataset.create;
      try {
        const payload = kind === 'album' ? { title: name } : { name };
        const res = await api(endpoint, { method: 'POST', body: payload });
        const created = res.album || res.artist;
        selected = { id: created.id, name: created.displayName || created.title || created.name };
        open = false;
        query = '';
        toast(kind === 'album' ? L(`已创建专辑：${selected.name}`, `Album created: ${selected.name}`) : L(`已创建歌手：${selected.name}`, `Artist created: ${selected.name}`), 'success');
        emit();
        render();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function render() {
    container.innerHTML = `
      <div class="entity-picker">
        ${selected ? `
          <div class="picker-selected-row">
            <span class="entity-chip">${esc(selected.name)}<button type="button" class="chip-x" title="${esc(L('清除', 'Clear'))}">×</button></span>
          </div>
        ` : ''}
        <div class="picker-input-wrap">
          <input type="text" class="picker-search-input" placeholder="${esc(selected ? L('搜索更换…', 'Search to replace…') : placeholder)}" value="${esc(query)}" />
          <div class="picker-dropdown hidden"></div>
        </div>
      </div>
    `;
    container.querySelector('.chip-x')?.addEventListener('click', () => {
      selected = null;
      emit();
      render();
    });
    const input = container.querySelector('.picker-search-input');
    input.addEventListener('focus', () => {
      open = true;
      search(query).catch(() => {});
    });
    input.addEventListener('input', () => {
      query = input.value;
      open = true;
      clearTimeout(timer);
      timer = setTimeout(() => search(query).catch(() => {}), 200);
    });
    input.addEventListener('blur', () => {
      setTimeout(() => { open = false; renderDropdown(); }, 160);
    });
  }
  render();
}

/**
 * Reusable ordered multi-artist picker (local & external tracks) with reorder, remove, search & inline create.
 */
export function mountMultiArtistPicker(container, { initialArtists = [], source = 'local', onChange }) {
  let list = initialArtists.filter((a) => a && a.id).map((a) => ({ id: a.id, name: a.name || a.displayName || a.id }));
  let query = '';
  let results = [];
  let open = false;
  let timer = null;

  const emit = () => onChange([...list]);

  async function search(q) {
    const params = new URLSearchParams({ source, q, limit: '15', offset: '0', compact: '1' });
    const data = await api(`/api/catalog/artists?${params.toString()}`);
    results = (data.artists || []).filter((a) => !list.some((x) => x.id === a.id));
    renderDropdown();
  }

  function renderDropdown() {
    const dd = container.querySelector('.picker-dropdown');
    if (!dd) return;
    if (!open) { dd.classList.add('hidden'); return; }
    dd.classList.remove('hidden');
    const trimmed = query.trim();
    const rows = results.map((item) => {
      const label = item.displayName || item.name || item.id;
      const srcLabel = sourceShortLabel(item.source);
      return `
        <button type="button" class="picker-option" data-id="${esc(item.id)}" data-name="${esc(label)}">
          <span>${esc(label)}</span>
          <span class="muted" style="font-size:11px;">${esc(srcLabel)}${item.defaultForName ? L(' · 同名默认', ' · Default') : ''}</span>
        </button>
      `;
    }).join('');
    const createBtn = trimmed
      ? `<button type="button" class="picker-option picker-create" data-create="${esc(trimmed)}">+ ${L(`新建本地歌手「${esc(trimmed)}」`, `Create Local Artist "${esc(trimmed)}"`)}</button>`
      : '';
    dd.innerHTML = rows + createBtn || `<div class="muted" style="padding:8px 10px;font-size:12px;">${L('输入关键词搜索或快建本地歌手', 'Type to search or create a local artist')}</div>`;
    dd.querySelectorAll('.picker-option[data-id]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (!list.some((x) => x.id === btn.dataset.id)) {
          list.push({ id: btn.dataset.id, name: btn.dataset.name });
        }
        query = '';
        open = false;
        emit();
        render();
      });
    });
    dd.querySelector('.picker-create')?.addEventListener('mousedown', async (e) => {
      e.preventDefault();
      const name = e.currentTarget.dataset.create;
      try {
        const res = await api('/api/catalog/artists', { method: 'POST', body: { name } });
        const created = res.artist;
        list.push({ id: created.id, name: created.displayName || created.name });
        query = '';
        open = false;
        toast(L(`已创建本地歌手：${created.displayName || created.name}`, `Local artist created: ${created.displayName || created.name}`), 'success');
        emit();
        render();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function render() {
    container.innerHTML = `
      <div class="entity-picker">
        <div class="picker-selected-list">
          ${list.length ? list.map((a, idx) => `
            <span class="entity-chip">
              <span>${esc(a.name)}</span>
              ${idx > 0 ? `<button type="button" class="chip-up" data-idx="${idx}" title="${esc(L('上移', 'Move up'))}">↑</button>` : ''}
              <button type="button" class="chip-x" data-idx="${idx}" title="${esc(L('移除', 'Remove'))}">×</button>
            </span>
          `).join('') : `<span class="muted" style="font-size:12px;">${L('尚未关联歌手，请在下方搜索添加', 'No artists linked yet. Search below to add.')}</span>`}
        </div>
        <div class="picker-input-wrap">
          <input type="text" class="picker-search-input" placeholder="${esc(L('搜索并添加本地歌手，或输入新歌手名快建…', 'Search artists to add, or type a new local artist name…'))}" value="${esc(query)}" />
          <div class="picker-dropdown hidden"></div>
        </div>
      </div>
    `;
    container.querySelectorAll('.chip-up').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.idx);
        if (i > 0) {
          [list[i - 1], list[i]] = [list[i], list[i - 1]];
          emit();
          render();
        }
      });
    });
    container.querySelectorAll('.chip-x').forEach((btn) => {
      btn.addEventListener('click', () => {
        list.splice(Number(btn.dataset.idx), 1);
        emit();
        render();
      });
    });
    const input = container.querySelector('.picker-search-input');
    input.addEventListener('focus', () => {
      open = true;
      search(query).catch(() => {});
    });
    input.addEventListener('input', () => {
      query = input.value;
      open = true;
      clearTimeout(timer);
      timer = setTimeout(() => search(query).catch(() => {}), 200);
    });
    input.addEventListener('blur', () => {
      setTimeout(() => { open = false; renderDropdown(); }, 160);
    });
  }
  render();
}
