import {
  ICONS, api, coverThumbHtml, esc, formatBytes, getLangOptions, langLabel, skeletonTableHtml, toast, withSpin,
} from './api.js';
import { L } from './i18n.js';
import { openAiLanguageTaggerDialog } from './ai-tagger.js';
import { createTableColumns, preserveTableScroll, scrollTableToTop } from './table-columns.js';

const RECENT_DIRS_KEY = 'ft_manager_recent_dirs';

function getRecentDirs() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_DIRS_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.trim()).slice(0, 6) : [];
  } catch { return []; }
}

function pushRecentDir(dir) {
  const clean = String(dir || '').trim();
  if (!clean) return;
  const next = [clean, ...getRecentDirs().filter((d) => d !== clean)].slice(0, 6);
  try { localStorage.setItem(RECENT_DIRS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
}

function langSelectHtml(name, selected = '', includeKeep = false) {
  const baseOpts = getLangOptions();
  const opts = includeKeep ? [['__keep__', L('保持原值', 'Keep current')], ...baseOpts] : baseOpts;
  return `<select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}

export function createIngestView(app, state, ensureFfmpeg) {
  const ingestCols = createTableColumns('ingest', [
    {
      id: 'track',
      label: () => L('曲目（点击封面试听）', 'Track (click cover to preview)'),
      width: 280,
      minWidth: 160,
      locked: true,
      render: (f) => `
        <div class="track-cell">
          ${coverThumbHtml({
            src: f.hasCover ? `/api/local/file/${encodeURIComponent(f.id)}/cover` : '',
            id: f.id,
            attr: 'data-local-dbl',
          })}
          <div class="track-cell-text">
            <div class="track-title" title="${esc(f.title)}">${esc(f.title)}</div>
            <div class="track-sub" title="${esc(`${f.artist || L('未知歌手', 'Unknown Artist')} · ${f.path}`)}">${esc(f.artist || L('未知歌手', 'Unknown Artist'))} · ${esc(f.path)}</div>
          </div>
        </div>`,
    },
    {
      id: 'language',
      label: () => L('语种', 'Language'),
      width: 76,
      minWidth: 56,
      cellClass: 'nowrap-cell',
      render: (f) => esc(langLabel(f.language)),
    },
    {
      id: 'duplicates',
      label: () => L('查重', 'Duplicates'),
      width: 104,
      minWidth: 72,
      cellClass: 'nowrap-cell',
      render: (f) => (f.duplicates?.length
        ? `<span class="source-pill warn" title="${esc(f.duplicates.map((d) => `${d.title} - ${d.artist}`).join('\n'))}">${L(`疑似重复 (${f.duplicates.length})`, `Possible Dup (${f.duplicates.length})`)}</span>`
        : '<span class="track-sub">—</span>'),
    },
    {
      id: 'album',
      label: () => L('专辑', 'Album'),
      width: 150,
      minWidth: 80,
      render: (f) => `<span title="${esc(f.album || '')}">${esc(f.album || '—')}</span>`,
    },
    {
      id: 'loudness',
      label: () => L('响度', 'Loudness'),
      width: 82,
      minWidth: 64,
      align: 'right',
      render: (f) => (Number.isFinite(f.trackGainDb) ? `${Number(f.trackGainDb).toFixed(1)} dB` : '—'),
    },
    {
      id: 'size',
      label: () => L('大小', 'Size'),
      width: 82,
      minWidth: 64,
      align: 'right',
      render: (f) => formatBytes(f.size),
    },
  ]);

  function openIngestEditDialog(file) {
    app.openDialog(L('入库前编辑元数据', 'Edit Metadata Before Ingest'), `
      <form id="ingest-edit-form" class="form-stack">
        <div class="track-sub">${L('文件：', 'File: ')}<code>${esc(file.path)}</code></div>
        <label class="field"><span>${L('歌名', 'Title')}</span><input name="title" value="${esc(file.title || '')}" required /></label>
        <div class="form-row-2">
          <label class="field"><span>${L('歌手', 'Artist')}</span><input name="artist" value="${esc(file.artist || '')}" /></label>
          <label class="field"><span>${L('专辑', 'Album')}</span><input name="album" value="${esc(file.album || '')}" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>${L('语种', 'Language')}</span>${langSelectHtml('language', file.language || '')}</label>
          <label class="field"><span>${L('年份', 'Year')}</span><input name="year" type="number" value="${esc(file.year ?? '')}" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>${L('轨号', 'Track #')}</span><input name="trackNumber" type="number" min="1" value="${esc(file.trackNumber ?? '')}" /></label>
          <label class="field"><span>${L('碟号', 'Disc #')}</span><input name="discNumber" type="number" min="1" value="${esc(file.discNumber ?? '')}" /></label>
        </div>
        ${file.hasCover ? `
          <label class="check-row">
            <input type="checkbox" name="includeCover" ${file.includeCover !== false ? 'checked' : ''} />
            <span>${L('同时上传内嵌封面', 'Upload embedded cover')}</span>
          </label>` : ''}
        <div class="form-actions">
          <button type="button" id="ing-edit-cancel" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L('确定', 'Confirm')}</button>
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
      renderIngestBody();
    });
  }

  function openIngestBatchMetaDialog() {
    const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
    if (!chosen.length) return;
    app.openDialog(L(`批量修改待入库标签（已选 ${chosen.length} 首）`, `Batch Edit Tags (${chosen.length} selected)`), `
      <form id="ing-batch-meta-form" class="form-stack">
        <div class="track-sub">${L('以下字段留空则保持各文件原值不变。', 'Leave fields blank to keep each file\'s current value.')}</div>
        <div class="form-row-2">
          <label class="field"><span>${L('统一歌手', 'Artist')}</span><input name="artist" placeholder="${esc(L('留空不改', 'Leave blank to keep'))}" /></label>
          <label class="field"><span>${L('统一专辑', 'Album')}</span><input name="album" placeholder="${esc(L('留空不改', 'Leave blank to keep'))}" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>${L('统一语种', 'Language')}</span>${langSelectHtml('language', '__keep__', true)}</label>
          <label class="field"><span>${L('统一年份', 'Year')}</span><input name="year" type="number" placeholder="${esc(L('留空不改', 'Leave blank to keep'))}" /></label>
        </div>
        <div class="form-actions">
          <button type="button" id="ing-bm-cancel" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L('应用到所选文件', 'Apply to Selected')}</button>
        </div>
      </form>
    `);
    document.getElementById('ing-bm-cancel')?.addEventListener('click', app.closeDialog);
    document.getElementById('ing-batch-meta-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const artist = String(fd.get('artist') || '').trim();
      const album = String(fd.get('album') || '').trim();
      const lang = String(fd.get('language') || '__keep__');
      const yearRaw = String(fd.get('year') || '').trim();
      for (const f of chosen) {
        if (artist) f.artist = artist;
        if (album) f.album = album;
        if (lang !== '__keep__') f.language = lang;
        if (yearRaw) f.year = Number(yearRaw);
      }
      toast(L(`已批量更新 ${chosen.length} 首待入库曲目信息。`, `Updated metadata for ${chosen.length} queued tracks.`));
      app.closeDialog();
      renderIngestBody();
    });
  }

  function openFolderMappingDialog() {
    const prefs = app.getState().ingestPrefs || { folderLangEnabled: false, folderLangMap: {} };
    const langChoices = getLangOptions().filter(([v]) => Boolean(v));
    const rows = Object.entries(prefs.folderLangMap || {}).map(([folder, lang]) => ({
      folder,
      lang: langChoices.some(([v]) => v === lang) ? lang : 'zh',
    }));
    const rowHtml = (entry = { folder: '', lang: 'zh' }) => `
      <div class="mapping-row">
        <input type="text" class="fmap-folder" value="${esc(entry.folder)}" placeholder="${esc(L('子目录名（如：华语、欧美）', 'Subfolder name (e.g. Chinese, Pop)'))}" />
        <select class="fmap-lang">
          ${langChoices.map(([v, l]) => `<option value="${esc(v)}"${v === entry.lang ? ' selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <button type="button" class="icon-btn fmap-remove" title="${esc(L('删除此规则', 'Remove rule'))}" aria-label="${esc(L('删除此规则', 'Remove rule'))}">✕</button>
      </div>
    `;
    app.openDialog(L('目录语种映射设置', 'Folder Language Mapping'), `
      <form id="folder-map-form" class="form-stack">
        <label class="check-row">
          <input type="checkbox" name="enabled" ${prefs.folderLangEnabled ? 'checked' : ''} />
          <span>${L('启用按子目录名自动推断语种（关闭则不自动猜测）', 'Infer language automatically from subfolder names')}</span>
        </label>
        <div class="field">
          <span>${L('映射规则（目录名 → 语种）', 'Mapping Rules (Folder → Language)')}</span>
          <div id="fmap-rows" class="mapping-list">
            ${(rows.length ? rows : [{ folder: L('华语', 'Chinese'), lang: 'zh' }]).map(rowHtml).join('')}
          </div>
          <div style="margin-top:4px">
            <button type="button" id="fmap-add-row" class="btn btn-sm">${L('+ 添加一条映射规则', '+ Add Rule')}</button>
          </div>
        </div>
        <div class="track-sub">${L('保存后将立即重新应用到当前已扫描文件列表，无需重扫磁盘。', 'Changes apply immediately to the current scanned list without rescanning disk.')}</div>
        <div class="form-actions">
          <button type="button" id="fmap-cancel" class="btn">${L('取消', 'Cancel')}</button>
          <button type="submit" class="btn btn-primary">${L('保存并重新映射', 'Save & Remap')}</button>
        </div>
      </form>
    `);
    const rowsBox = document.getElementById('fmap-rows');
    const bindRemove = (scope) => {
      scope.querySelectorAll('.fmap-remove').forEach((btn) => btn.addEventListener('click', () => {
        btn.closest('.mapping-row')?.remove();
      }));
    };
    bindRemove(rowsBox);
    document.getElementById('fmap-add-row')?.addEventListener('click', () => {
      const temp = document.createElement('div');
      temp.innerHTML = rowHtml();
      const row = temp.firstElementChild;
      rowsBox?.appendChild(row);
      bindRemove(row);
      row.querySelector('.fmap-folder')?.focus();
    });
    document.getElementById('fmap-cancel')?.addEventListener('click', app.closeDialog);
    document.getElementById('folder-map-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const folderLangEnabled = fd.get('enabled') === 'on';
      const folderLangMap = {};
      rowsBox?.querySelectorAll('.mapping-row').forEach((row) => {
        const k = String(row.querySelector('.fmap-folder')?.value || '').trim();
        const v = String(row.querySelector('.fmap-lang')?.value || '').trim();
        if (k && v) folderLangMap[k] = v;
      });
      try {
        const res = await api('/api/local/remap-languages', {
          method: 'POST',
          body: {
            folderLangEnabled,
            folderLangMap,
            paths: state.scannedFiles.map((f) => ({ id: f.id, path: f.path })),
          },
        });
        if (res.languages) {
          for (const f of state.scannedFiles) {
            if (Object.hasOwn(res.languages, f.id)) f.language = res.languages[f.id];
          }
        }
        await app.refreshState();
        toast(folderLangEnabled ? L('目录语种映射已更新并重新应用。', 'Folder language mapping updated and applied.') : L('已关闭目录自动语种映射。', 'Folder language mapping disabled.'));
        app.closeDialog();
        renderIngestShell();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderIngestShell() {
    const main = document.getElementById('main-content');
    const recentDirs = getRecentDirs();
    const prefs = app.getState().ingestPrefs || { folderLangEnabled: false };

    main.innerHTML = `
      <div class="page-header">
        <h1>${L('本地目录批量入库', 'Batch Ingest from Local Folder')}</h1>
        <span class="source-pill ${state.ffmpeg.available ? 'ok' : ''}">FFmpeg: ${state.ffmpeg.available ? L('已就绪', 'Ready') : L('未检测', 'Not Found')}</span>
      </div>
      <div class="section-card">
        <div class="toolbar-stack" style="margin-bottom:0">
          <div class="toolbar-row">
            <input id="ingest-path" class="search-input search-input-full" placeholder="${esc(L('点击右侧「选择文件夹」，或输入本机音乐目录绝对路径', 'Click "Choose Folder" or enter an absolute local music folder path'))}" value="${esc(state.scannedPath)}" />
            <button type="button" id="ingest-pick-btn" class="btn">${L('选择文件夹', 'Choose Folder')}</button>
            <button type="button" id="ingest-scan-btn" class="btn btn-primary">${state.scannedFiles.length ? L('重新扫描', 'Rescan') : L('扫描目录', 'Scan Folder')}</button>
          </div>
          ${recentDirs.length ? `
            <div class="recent-dirs-row">
              <span class="track-sub">${L('最近目录：', 'Recent:')}</span>
              ${recentDirs.map((d) => `<button type="button" class="chip-btn recent-dir-btn" data-dir="${esc(d)}" title="${esc(d)}">${esc(d)}</button>`).join('')}
            </div>` : ''}
          <div class="ingest-options-bar">
            <div class="ingest-options-left">
              <label class="check-row"><input type="checkbox" id="ingest-loudness" ${state.ffmpeg.available ? 'checked' : 'disabled'} /><span>${L('入库时自动均衡音量', 'Auto loudness on ingest')}</span></label>
              <select id="ingest-mode" class="btn btn-sm">
                <option value="auto">${L('上传：自动（>100MB 走 R2）', 'Upload: Auto (>100MB R2)')}</option>
                <option value="worker">${L('强制经 Worker（≤100MB）', 'Force via Worker (≤100MB)')}</option>
                <option value="direct">${L('强制 R2 S3 直传', 'Force R2 S3 Direct')}</option>
              </select>
            </div>
            <button type="button" id="ingest-map-btn" class="btn btn-sm">${L('文件夹语种映射：', 'Folder Language Map: ')}${prefs.folderLangEnabled ? L('已开启', 'On') : L('已关闭', 'Off')}</button>
          </div>
        </div>
      </div>
      <div id="ingest-filter-wrap" class="${state.scannedFiles.length ? '' : 'hidden'}">
        <div class="ingest-filter-bar">
          <div class="segmented" role="tablist">
            <button type="button" class="seg-btn ${state.ingestFilter === 'all' ? 'active' : ''}" data-iflt="all">${L(`全部 (${state.scannedFiles.length})`, `All (${state.scannedFiles.length})`)}</button>
            <button type="button" class="seg-btn ${state.ingestFilter === 'clean' ? 'active' : ''}" data-iflt="clean">${L('无重复', 'Unique')}</button>
            <button type="button" class="seg-btn ${state.ingestFilter === 'dup' ? 'active' : ''}" data-iflt="dup">${L('疑似重复', 'Possible Duplicates')}</button>
          </div>
          <input id="ingest-search" class="search-input" type="search" placeholder="${esc(L('筛选已扫描曲目（歌名、歌手、专辑、路径）…', 'Filter scanned tracks (title, artist, album, path)…'))}" value="${esc(state.ingestQ)}" />
          <button type="button" id="ingest-cols-btn" class="icon-btn icon-btn-outline" title="${esc(L('自定义列宽与顺序', 'Customize columns'))}" aria-label="${esc(L('列设置', 'Columns'))}">${ICONS.columns}</button>
          <button type="button" id="ingest-rescan-btn" class="icon-btn icon-btn-outline" title="${esc(L('重新读取磁盘文件（改名、增删文件后点击刷新）', 'Rescan disk folder after renaming, adding, or removing files'))}" aria-label="${esc(L('刷新列表', 'Refresh'))}">${ICONS.refresh}</button>
        </div>
        <div id="ingest-action-row" class="ingest-batch-bar">
          <div class="ingest-batch-left">
            <button type="button" id="ingest-preloud-btn" class="btn btn-sm" ${state.ffmpeg.available && state.selectedLocalIds.size ? '' : 'disabled'}>${L('提前测算响度', 'Pre-measure Loudness')}</button>
            <button type="button" id="ingest-ai-lang-btn" class="btn btn-sm" ${state.selectedLocalIds.size ? '' : 'disabled'}>${L('AI 判语种', 'AI Detect Language')}</button>
            <button type="button" id="ingest-batch-meta-btn" class="btn btn-sm" ${state.selectedLocalIds.size ? '' : 'disabled'}>${L('批量改标签', 'Batch Edit Tags')}</button>
          </div>
          <button type="button" id="ingest-start-btn" class="btn btn-primary">${L(`开始入库（已选 ${state.selectedLocalIds.size} 首）`, `Start Ingest (${state.selectedLocalIds.size} selected)`)}</button>
        </div>
      </div>
      <div id="ingest-content"></div>
    `;

    const doScan = async (rawPath) => {
      const targetPath = String(rawPath || document.getElementById('ingest-path')?.value || '').trim();
      if (!targetPath) return toast(L('请输入或选择本地目录路径。', 'Enter or choose a local folder path.'), 'error');
      const btn = document.getElementById('ingest-scan-btn');
      const rescanBtn = document.getElementById('ingest-rescan-btn');
      if (btn) { btn.disabled = true; btn.textContent = L('扫描中…', 'Scanning…'); }
      if (rescanBtn) { rescanBtn.disabled = true; rescanBtn.textContent = L('刷新中…', 'Refreshing…'); }
      const contentBox = document.getElementById('ingest-content');
      if (contentBox) contentBox.innerHTML = skeletonTableHtml(6, 6);
      try {
        const res = await api('/api/local/scan', { method: 'POST', body: { path: targetPath, checkDuplicates: true } });
        state.scannedPath = res.path;
        state.scannedFiles = res.files || [];
        state.ingestPage = 0;
        state.ingestQ = '';
        state.ingestFilter = 'all';
        state.ffmpeg = { checked: true, ...(res.ffmpeg || { available: false }) };
        state.selectedLocalIds = new Set(state.scannedFiles.filter((f) => !f.duplicates?.length).map((f) => f.id));
        pushRecentDir(res.path);
        toast(L(`扫描完成：发现 ${state.scannedFiles.length} 首音频。`, `Scan complete: found ${state.scannedFiles.length} audio files.`), 'success');
        renderIngestShell();
      } catch (err) {
        toast(err.message, 'error');
        if (btn) { btn.disabled = false; btn.textContent = state.scannedFiles.length ? L('重新扫描', 'Rescan') : L('扫描目录', 'Scan Folder'); }
        if (rescanBtn) { rescanBtn.disabled = false; rescanBtn.textContent = L('刷新列表', 'Refresh'); }
        renderIngestBody();
      }
    };

    document.getElementById('ingest-map-btn')?.addEventListener('click', openFolderMappingDialog);
    document.getElementById('ingest-pick-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L('等待选择…', 'Choosing…');
      try {
        const res = await api('/api/local/pick-folder', { method: 'POST', body: {} });
        if (res.path) {
          const input = document.getElementById('ingest-path');
          if (input) input.value = res.path;
          await doScan(res.path);
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('选择文件夹', 'Choose Folder');
      }
    });
    document.getElementById('ingest-scan-btn')?.addEventListener('click', () => doScan());
    document.getElementById('ingest-rescan-btn')?.addEventListener('click', (e) => withSpin(e.currentTarget, () => doScan(state.scannedPath)));
    document.getElementById('ingest-cols-btn')?.addEventListener('click', () => ingestCols.openConfigDialog(app, renderIngestBody));
    document.getElementById('ingest-path')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doScan(); }
    });
    main.querySelectorAll('.recent-dir-btn').forEach((btn) => btn.addEventListener('click', () => {
      const input = document.getElementById('ingest-path');
      if (input) input.value = btn.dataset.dir;
      doScan(btn.dataset.dir);
    }));
    document.getElementById('ingest-search')?.addEventListener('input', (e) => {
      state.ingestQ = e.target.value;
      state.ingestPage = 0;
      renderIngestBody();
    });
    main.querySelectorAll('[data-iflt]').forEach((btn) => btn.addEventListener('click', () => {
      state.ingestFilter = btn.dataset.iflt;
      state.ingestPage = 0;
      main.querySelectorAll('[data-iflt]').forEach((b) => b.classList.toggle('active', b === btn));
      renderIngestBody();
    }));
    document.getElementById('ingest-preloud-btn')?.addEventListener('click', async (e) => {
      const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id) && !Number.isFinite(f.trackGainDb));
      if (!chosen.length) return toast(L('所选文件均已测过响度。', 'Loudness already measured for all selected files.'));
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L(`测算中 (${chosen.length})…`, `Measuring (${chosen.length})…`);
      try {
        const res = await api('/api/local/measure-loudness', {
          method: 'POST',
          body: { ids: chosen.map((f) => f.id) },
        });
        let ok = 0;
        for (const f of chosen) {
          const hit = res.results?.[f.id];
          if (hit && Number.isFinite(hit.trackGainDb)) {
            f.trackGainDb = hit.trackGainDb;
            f.trackPeak = hit.trackPeak;
            ok += 1;
          }
        }
        toast(L(
          `响度预测完成：成功 ${ok} 首${res.errors?.length ? `，失败 ${res.errors.length} 首` : ''}（入库时将直接复用）。`,
          `Loudness measured: ${ok} succeeded${res.errors?.length ? `, ${res.errors.length} failed` : ''} (reused on ingest).`,
        ));
        renderIngestBody();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = !state.ffmpeg.available || state.selectedLocalIds.size === 0;
        btn.textContent = L('提前测算响度', 'Pre-measure Loudness');
      }
    });
    document.getElementById('ingest-ai-lang-btn')?.addEventListener('click', () => {
      const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
      openAiLanguageTaggerDialog(app, {
        items: chosen,
        onApply: async (results) => {
          const map = new Map(results.map((r) => [r.id, r.language]));
          for (const f of chosen) {
            if (map.has(f.id)) f.language = map.get(f.id);
          }
          toast(L(`已应用 ${results.length} 首曲目的 AI 语种判断。`, `Applied AI language tags to ${results.length} tracks.`));
          renderIngestBody();
        },
      });
    });
    document.getElementById('ingest-batch-meta-btn')?.addEventListener('click', openIngestBatchMetaDialog);
    document.getElementById('ingest-start-btn')?.addEventListener('click', async () => {
      const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
      if (!chosen.length) return toast(L('请至少选择一首本地音频。', 'Select at least one local audio file.'), 'error');
      const measureLoudness = Boolean(document.getElementById('ingest-loudness')?.checked);
      const uploadMode = document.getElementById('ingest-mode')?.value || 'auto';
      try {
        await api('/api/local/ingest', { method: 'POST', body: { items: chosen, measureLoudness, uploadMode } });
        toast(L(`已启动批量入库任务（${chosen.length} 首），可在左下角任务队列查看进度。`, `Batch ingest started (${chosen.length} tracks). Check Task Queue for progress.`));
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });

    renderIngestBody();
  }

  function renderIngestBody() {
    const box = document.getElementById('ingest-content');
    if (!box) return;
    const count = state.selectedLocalIds.size;
    const startBtn = document.getElementById('ingest-start-btn');
    if (startBtn) startBtn.textContent = L(`开始入库（已选 ${count} 首）`, `Start Ingest (${count} selected)`);
    const batchBtn = document.getElementById('ingest-batch-meta-btn');
    if (batchBtn) batchBtn.disabled = count === 0;
    const aiBtn = document.getElementById('ingest-ai-lang-btn');
    if (aiBtn) aiBtn.disabled = count === 0;
    const preloudBtn = document.getElementById('ingest-preloud-btn');
    if (preloudBtn) preloudBtn.disabled = !state.ffmpeg.available || count === 0;

    if (!state.scannedFiles.length) {
      box.innerHTML = `<div class="empty-state">${L('点击「选择文件夹」或输入本地目录路径后扫描，即可试听、提前测算响度、AI 判语种并一键入库。', 'Click "Choose Folder" or enter a local folder path to scan, preview, measure loudness, detect language with AI, and ingest.')}</div>`;
      return;
    }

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

    const checkAllHtml = `<input type="checkbox" id="ingest-check-all" ${files.length && files.every((f) => state.selectedLocalIds.has(f.id)) ? 'checked' : ''} />`;
    preserveTableScroll(box, () => {
      box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table data-table-resizable" id="ingest-data-table">
          ${ingestCols.renderColGroup({ hasCheck: true, actionWidth: 48 })}
          <thead>${ingestCols.renderHeaderCells({ checkAllHtml, actionWidth: 48 })}</thead>
          <tbody>
            ${pageFiles.length ? pageFiles.map((f) => {
              const checked = state.selectedLocalIds.has(f.id);
              return `
                <tr data-local-id="${esc(f.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="local-check" data-id="${esc(f.id)}" ${checked ? 'checked' : ''} /></td>
                  ${ingestCols.renderRowCells(f)}
                  <td class="sticky-col"><button type="button" class="icon-btn icon-btn-row edit-ingest-btn" data-id="${esc(f.id)}" title="${esc(L('编辑本地标签', 'Edit Local Tags'))}" aria-label="${esc(L(`编辑 · ${f.title}`, `Edit · ${f.title}`))}">${ICONS.pencil}</button></td>
                </tr>`;
            }).join('') : `<tr><td colspan="${ingestCols.totalColSpan({ hasCheck: true, hasAction: true })}" class="empty-state">${L('没有匹配的本地音频', 'No matching local audio files')}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <span class="track-sub">${L(`筛选匹配 ${files.length} 首 · 已选 ${count} 首`, `${files.length} matched · ${count} selected`)}</span>
        <div class="pagination-controls">
          <button type="button" id="ing-prev" class="btn btn-sm" ${state.ingestPage === 0 ? 'disabled' : ''}>${L('上一页', 'Prev')}</button>
          <span class="page-indicator">${L(`第 ${state.ingestPage + 1} / ${totalPages} 页`, `Page ${state.ingestPage + 1} / ${totalPages}`)}</span>
          <button type="button" id="ing-next" class="btn btn-sm" ${state.ingestPage + 1 < totalPages ? '' : 'disabled'}>${L('下一页', 'Next')}</button>
        </div>
      </div>
    `;
    });

    ingestCols.bindResize(document.getElementById('ingest-data-table'));
    document.getElementById('ingest-check-all')?.addEventListener('change', (e) => {
      if (e.target.checked) files.forEach((f) => state.selectedLocalIds.add(f.id));
      else files.forEach((f) => state.selectedLocalIds.delete(f.id));
      renderIngestBody();
    });
    box.querySelectorAll('.local-check').forEach((cb) => cb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cb.checked) state.selectedLocalIds.add(cb.dataset.id);
      else state.selectedLocalIds.delete(cb.dataset.id);
      renderIngestBody();
    }));
    box.querySelectorAll('tbody tr[data-local-id]').forEach((tr) => tr.addEventListener('click', () => {
      const id = tr.dataset.localId;
      if (state.selectedLocalIds.has(id)) state.selectedLocalIds.delete(id);
      else state.selectedLocalIds.add(id);
      renderIngestBody();
    }));
    box.querySelectorAll('[data-local-dbl]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const file = state.scannedFiles.find((f) => f.id === el.dataset.localDbl);
        if (file) app.playLocalFile(file);
      });
    });
    box.querySelectorAll('.edit-ingest-btn').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const file = state.scannedFiles.find((f) => f.id === btn.dataset.id);
      if (file) openIngestEditDialog(file);
    }));
    document.getElementById('ing-prev')?.addEventListener('click', () => { state.ingestPage = Math.max(0, state.ingestPage - 1); renderIngestBody(); scrollTableToTop(box); });
    document.getElementById('ing-next')?.addEventListener('click', () => { state.ingestPage = Math.min(totalPages - 1, state.ingestPage + 1); renderIngestBody(); scrollTableToTop(box); });
  }

  return {
    showIngest() {
      ensureFfmpeg().then(() => {
        if (app.currentView() === 'ingest') renderIngestShell();
      });
      renderIngestShell();
    },
  };
}
