import { api, esc, toast } from './api.js';
import { L } from './i18n.js';

const LOCAL_KEY = 'ft_manager_table_columns_v1';
let memoryStore = loadLocalStore();
let syncTimer = null;
const pendingSync = {};

function loadLocalStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveLocalStore() {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(memoryStore));
  } catch { /* ignore storage quota errors */ }
}

export function scrollTableToTop(box) {
  const wrap = box?.querySelector?.('.table-wrap');
  if (wrap) wrap.scrollTop = 0;
}

export function hydrateTableColumns(serverMap) {
  if (!serverMap || typeof serverMap !== 'object') return;
  const local = loadLocalStore();
  memoryStore = { ...local, ...serverMap };
  saveLocalStore();
}

function scheduleServerSync(tableKey, value) {
  pendingSync[tableKey] = value;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    const payload = { ...pendingSync };
    for (const k of Object.keys(pendingSync)) delete pendingSync[k];
    api('/api/ui/prefs', { method: 'POST', body: { tableColumns: payload } }).catch(() => {});
  }, 260);
}

export function preserveTableScroll(box, renderFn) {
  const prevWrap = box?.querySelector('.table-wrap');
  const prevTop = prevWrap ? prevWrap.scrollTop : 0;
  const prevLeft = prevWrap ? prevWrap.scrollLeft : 0;
  renderFn();
  const nextWrap = box?.querySelector('.table-wrap');
  if (nextWrap) {
    nextWrap.scrollTop = prevTop;
    nextWrap.scrollLeft = prevLeft;
  }
}

export function createTableColumns(tableKey, defs) {
  const defMap = new Map(defs.map((d) => [d.id, d]));

  function readState() {
    const saved = memoryStore[tableKey] || {};
    const validIds = defs.map((d) => d.id);
    const order = [];
    if (Array.isArray(saved.order)) {
      for (const id of saved.order) {
        if (defMap.has(id) && !order.includes(id)) order.push(id);
      }
    }
    for (const id of validIds) {
      if (!order.includes(id)) order.push(id);
    }
    const hidden = new Set(
      Array.isArray(saved.hidden)
        ? saved.hidden.filter((id) => defMap.has(id) && !defMap.get(id).locked)
        : [],
    );
    const widths = {};
    for (const d of defs) {
      const w = Number(saved.widths?.[d.id]);
      widths[d.id] = Number.isFinite(w) && w >= (d.minWidth || 56) ? Math.round(w) : d.width;
    }
    return { order, hidden, widths };
  }

  function writeState(next) {
    const record = {
      order: next.order,
      hidden: [...next.hidden],
      widths: next.widths,
    };
    memoryStore[tableKey] = record;
    saveLocalStore();
    scheduleServerSync(tableKey, record);
  }

  function resetState() {
    delete memoryStore[tableKey];
    saveLocalStore();
    scheduleServerSync(tableKey, null);
  }

  function getOrderedDefs() {
    const st = readState();
    return st.order.map((id) => ({
      ...defMap.get(id),
      hidden: st.hidden.has(id),
      currentWidth: st.widths[id] || defMap.get(id).width,
    }));
  }

  function getVisibleDefs() {
    return getOrderedDefs().filter((d) => !d.hidden);
  }

  function renderColGroup({ hasCheck = true, actionWidth = 76 } = {}) {
    const visible = getVisibleDefs();
    return `
      <colgroup>
        ${hasCheck ? '<col style="width:38px" />' : ''}
        ${visible.map((c) => `<col data-col-id="${esc(c.id)}" style="width:${c.currentWidth}px" />`).join('')}
        <col class="col-filler" />
        ${actionWidth > 0 ? `<col style="width:${actionWidth}px" />` : ''}
      </colgroup>`;
  }

  function renderHeaderCells({ checkAllHtml = '', actionWidth = 76 } = {}) {
    const visible = getVisibleDefs();
    const resizeTip = esc(L('拖动调节列宽，双击恢复默认', 'Drag to resize, double-click to reset'));
    return `
      <tr>
        ${checkAllHtml ? `<th style="width:38px">${checkAllHtml}</th>` : ''}
        ${visible.map((c) => {
          const cls = [c.align === 'right' ? 'num-cell' : '', 'th-resizable'].filter(Boolean).join(' ');
          return `
            <th class="${cls}" data-col-id="${esc(c.id)}">
              <span class="th-label">${esc(c.label())}</span>
              <span class="col-resizer" data-resize-col="${esc(c.id)}" title="${resizeTip}"></span>
            </th>`;
        }).join('')}
        <th class="col-filler-cell" aria-hidden="true"></th>
        ${actionWidth > 0 ? `<th class="sticky-col" style="width:${actionWidth}px"></th>` : ''}
      </tr>`;
  }

  function renderRowCells(row) {
    const visible = getVisibleDefs();
    return `${visible.map((c) => {
      const cls = [c.align === 'right' ? 'num-cell' : '', c.cellClass || '', 'td-clip'].filter(Boolean).join(' ');
      return `<td class="${cls}">${c.render(row)}</td>`;
    }).join('')}<td class="col-filler-cell" aria-hidden="true"></td>`;
  }

  function totalColSpan({ hasCheck = true, hasAction = true } = {}) {
    return getVisibleDefs().length + 1 + (hasCheck ? 1 : 0) + (hasAction ? 1 : 0);
  }

  function syncTableWidth(tableEl) {
    if (!tableEl) return;
    let total = 0;
    tableEl.querySelectorAll('colgroup col:not(.col-filler)').forEach((c) => {
      total += parseFloat(c.style.width) || 0;
    });
    if (total > 0) tableEl.style.width = `${Math.round(total)}px`;
  }

  function bindResize(tableEl) {
    if (!tableEl) return;
    syncTableWidth(tableEl);
    tableEl.querySelectorAll('.col-resizer').forEach((handle) => {
      const colId = handle.dataset.resizeCol;
      const def = defMap.get(colId);
      if (!def) return;
      const minW = def.minWidth || 56;

      handle.addEventListener('click', (e) => e.stopPropagation());
      handle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const st = readState();
        st.widths[colId] = def.width;
        const colEl = tableEl.querySelector(`col[data-col-id="${colId}"]`);
        if (colEl) colEl.style.width = `${def.width}px`;
        syncTableWidth(tableEl);
        writeState(st);
      });

      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const colEl = tableEl.querySelector(`col[data-col-id="${colId}"]`);
        const thEl = handle.closest('th');
        const startX = e.clientX;
        const startW = Math.round(thEl?.getBoundingClientRect().width || parseFloat(colEl?.style.width) || def.width);
        let currentW = startW;

        handle.classList.add('is-dragging');
        document.body.classList.add('is-resizing-col');
        handle.setPointerCapture?.(e.pointerId);

        const onMove = (ev) => {
          currentW = Math.max(minW, Math.min(900, Math.round(startW + (ev.clientX - startX))));
          if (colEl) colEl.style.width = `${currentW}px`;
          syncTableWidth(tableEl);
        };
        const onUp = () => {
          handle.classList.remove('is-dragging');
          document.body.classList.remove('is-resizing-col');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          const st = readState();
          st.widths[colId] = currentW;
          writeState(st);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    });
  }

  function openConfigDialog(app, onChanged) {
    const initial = readState();
    let draft = {
      order: [...initial.order],
      hidden: new Set(initial.hidden),
      widths: { ...initial.widths },
      reset: false,
    };

    const renderModal = () => {
      const items = draft.order.map((id) => ({
        ...defMap.get(id),
        hidden: draft.hidden.has(id),
        currentWidth: draft.widths[id] || defMap.get(id).width,
      }));
      app.openDialog(L('自定义表格列', 'Customize Columns'), `
        <div class="form-stack">
          <div class="track-sub">${L('勾选要显示的列，使用右侧箭头调整顺序；列宽可在表头边缘直接拖动调节。点击保存后生效。', 'Toggle visible columns and reorder with arrows. Drag column edges in the header to resize. Click Save to apply.')}</div>
          <div class="col-config-list">
            ${items.map((col, idx) => `
              <div class="col-config-row" data-cid="${esc(col.id)}">
                <label class="check-row" style="flex:1;color:var(--ink)">
                  <input type="checkbox" class="col-vis-chk" data-cid="${esc(col.id)}" ${!col.hidden ? 'checked' : ''} ${col.locked ? 'disabled' : ''} />
                  <span>${esc(col.label())}</span>
                  ${col.locked ? `<span class="track-sub">(${L('固定', 'Required')})</span>` : ''}
                </label>
                <span class="track-sub" style="font-variant-numeric:tabular-nums">${col.currentWidth}px</span>
                <div class="row-actions gap-xs">
                  <button type="button" class="icon-btn col-move-up" data-cid="${esc(col.id)}" ${idx === 0 ? 'disabled' : ''} title="${esc(L('上移', 'Move up'))}" aria-label="${esc(L('上移', 'Move up'))}">↑</button>
                  <button type="button" class="icon-btn col-move-down" data-cid="${esc(col.id)}" ${idx === items.length - 1 ? 'disabled' : ''} title="${esc(L('下移', 'Move down'))}" aria-label="${esc(L('下移', 'Move down'))}">↓</button>
                </div>
              </div>
            `).join('')}
          </div>
          <div class="form-actions flex-between">
            <button type="button" id="col-cfg-reset" class="btn btn-sm">${L('恢复默认', 'Reset Defaults')}</button>
            <div class="row-actions gap-xs">
              <button type="button" id="col-cfg-cancel" class="btn btn-sm">${L('取消', 'Cancel')}</button>
              <button type="button" id="col-cfg-save" class="btn btn-primary btn-sm">${L('保存', 'Save')}</button>
            </div>
          </div>
        </div>
      `);

      document.querySelectorAll('.col-vis-chk').forEach((chk) => chk.addEventListener('change', () => {
        const id = chk.dataset.cid;
        if (chk.checked) draft.hidden.delete(id);
        else draft.hidden.add(id);
        draft.reset = false;
      }));

      const move = (id, delta) => {
        const idx = draft.order.indexOf(id);
        const nextIdx = idx + delta;
        if (idx < 0 || nextIdx < 0 || nextIdx >= draft.order.length) return;
        [draft.order[idx], draft.order[nextIdx]] = [draft.order[nextIdx], draft.order[idx]];
        draft.reset = false;
        renderModal();
      };
      document.querySelectorAll('.col-move-up').forEach((btn) => btn.addEventListener('click', () => move(btn.dataset.cid, -1)));
      document.querySelectorAll('.col-move-down').forEach((btn) => btn.addEventListener('click', () => move(btn.dataset.cid, 1)));
      document.getElementById('col-cfg-reset')?.addEventListener('click', () => {
        const defaultWidths = {};
        for (const d of defs) defaultWidths[d.id] = d.width;
        draft = {
          order: defs.map((d) => d.id),
          hidden: new Set(),
          widths: defaultWidths,
          reset: true,
        };
        renderModal();
      });
      document.getElementById('col-cfg-cancel')?.addEventListener('click', () => app.closeDialog());
      document.getElementById('col-cfg-save')?.addEventListener('click', () => {
        if (draft.reset) {
          resetState();
          toast(L('已恢复默认列设置。', 'Restored default columns.'), 'success');
        } else {
          writeState(draft);
          toast(L('表格列设置已保存。', 'Column settings saved.'), 'success');
        }
        onChanged?.();
        app.closeDialog();
      });
    };
    renderModal();
  }

  return {
    getVisibleDefs,
    renderColGroup,
    renderHeaderCells,
    renderRowCells,
    totalColSpan,
    bindResize,
    openConfigDialog,
  };
}
