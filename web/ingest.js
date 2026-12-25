import {
  LANG_OPTIONS, api, coverThumbHtml, esc, formatBytes, langLabel, toast,
} from './api.js';
import { openAiLanguageTaggerDialog } from './ai-tagger.js';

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
  const opts = includeKeep ? [['__keep__', '保持原值'], ...LANG_OPTIONS] : LANG_OPTIONS;
  return `<select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}

export function createIngestView(app, state, ensureFfmpeg) {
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
      renderIngestBody();
    });
  }

  function openIngestBatchMetaDialog() {
    const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
    if (!chosen.length) return;
    app.openDialog(`批量修改待入库标签（已选 ${chosen.length} 首）`, `
      <form id="ing-batch-meta-form" class="form-stack">
        <div class="track-sub">以下字段留空则保持各文件原值不变。</div>
        <div class="form-row-2">
          <label class="field"><span>统一歌手</span><input name="artist" placeholder="留空不改" /></label>
          <label class="field"><span>统一专辑</span><input name="album" placeholder="留空不改" /></label>
        </div>
        <div class="form-row-2">
          <label class="field"><span>统一语种</span>${langSelectHtml('language', '__keep__', true)}</label>
          <label class="field"><span>统一年份</span><input name="year" type="number" placeholder="留空不改" /></label>
        </div>
        <div class="form-actions">
          <button type="button" id="ing-bm-cancel" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">应用到所选文件</button>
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
      toast(`已批量更新 ${chosen.length} 首待入库曲目信息。`);
      app.closeDialog();
      renderIngestBody();
    });
  }

  function openFolderMappingDialog() {
    const prefs = app.getState().ingestPrefs || { folderLangEnabled: false, folderLangMap: {} };
    const langChoices = LANG_OPTIONS.filter(([v]) => Boolean(v));
    const rows = Object.entries(prefs.folderLangMap || {}).map(([folder, lang]) => ({
      folder,
      lang: langChoices.some(([v]) => v === lang) ? lang : 'zh',
    }));
    const rowHtml = (entry = { folder: '', lang: 'zh' }) => `
      <div class="mapping-row">
        <input type="text" class="fmap-folder" value="${esc(entry.folder)}" placeholder="子目录名（如：华语、欧美）" />
        <select class="fmap-lang">
          ${langChoices.map(([v, l]) => `<option value="${esc(v)}"${v === entry.lang ? ' selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <button type="button" class="icon-btn fmap-remove" title="删除此规则" aria-label="删除此规则">✕</button>
      </div>
    `;
    app.openDialog('目录语种映射设置', `
      <form id="folder-map-form" class="form-stack">
        <label class="check-row">
          <input type="checkbox" name="enabled" ${prefs.folderLangEnabled ? 'checked' : ''} />
          <span>启用按子目录名自动推断语种（关闭则不自动猜测）</span>
        </label>
        <div class="field">
          <span>映射规则（目录名 → 语种）</span>
          <div id="fmap-rows" class="mapping-list">
            ${(rows.length ? rows : [{ folder: '华语', lang: 'zh' }]).map(rowHtml).join('')}
          </div>
          <div style="margin-top:4px">
            <button type="button" id="fmap-add-row" class="btn btn-sm">+ 添加一条映射规则</button>
          </div>
        </div>
        <div class="track-sub">保存后将立即重新应用到当前已扫描文件列表，无需重扫磁盘。</div>
        <div class="form-actions">
          <button type="button" id="fmap-cancel" class="btn">取消</button>
          <button type="submit" class="btn btn-primary">保存并重新映射</button>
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
        toast(folderLangEnabled ? '目录语种映射已更新并重新应用。' : '已关闭目录自动语种映射。');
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
        <h1>本地目录批量入库</h1>
        <div class="row-actions">
          <button type="button" id="ingest-map-btn" class="btn btn-sm">目录映射：${prefs.folderLangEnabled ? '已开启' : '已关闭'}</button>
          <span class="source-pill ${state.ffmpeg.available ? 'ok' : ''}">FFmpeg：${state.ffmpeg.available ? '已就绪' : '未检测'}</span>
        </div>
      </div>
      <div class="section-card">
        <div class="toolbar-stack" style="margin-bottom:0">
          <div class="toolbar-row">
            <input id="ingest-path" class="search-input search-input-full" placeholder="点击右侧「选择文件夹」，或输入本机音乐目录绝对路径" value="${esc(state.scannedPath)}" />
            <button type="button" id="ingest-pick-btn" class="btn">选择文件夹</button>
            <button type="button" id="ingest-scan-btn" class="btn btn-primary">扫描目录</button>
          </div>
          ${recentDirs.length ? `
            <div class="recent-dirs-row">
              <span class="track-sub">最近目录：</span>
              ${recentDirs.map((d) => `<button type="button" class="chip-btn recent-dir-btn" data-dir="${esc(d)}" title="${esc(d)}">${esc(d)}</button>`).join('')}
            </div>` : ''}
          <div id="ingest-action-row" class="toolbar-row ${state.scannedFiles.length ? '' : 'hidden'}">
            <label class="check-row"><input type="checkbox" id="ingest-loudness" ${state.ffmpeg.available ? 'checked' : 'disabled'} /><span>入库时自动均衡音量（响度）</span></label>
            <select id="ingest-mode" class="btn btn-sm">
              <option value="auto">上传通道：自动（>100MB 走 R2 直传）</option>
              <option value="worker">强制经 Worker（≤100MB）</option>
              <option value="direct">强制 R2 S3 直传</option>
            </select>
            <div class="row-actions" style="margin-left:auto">
              <button type="button" id="ingest-preloud-btn" class="btn btn-sm" ${state.ffmpeg.available && state.selectedLocalIds.size ? '' : 'disabled'}>提前测算响度</button>
              <button type="button" id="ingest-ai-lang-btn" class="btn btn-sm" ${state.selectedLocalIds.size ? '' : 'disabled'}>AI 判语种</button>
              <button type="button" id="ingest-batch-meta-btn" class="btn btn-sm" ${state.selectedLocalIds.size ? '' : 'disabled'}>批量改标签</button>
              <button type="button" id="ingest-start-btn" class="btn btn-primary">开始入库（已选 ${state.selectedLocalIds.size} 首）</button>
            </div>
          </div>
        </div>
      </div>
      <div id="ingest-filter-wrap" class="toolbar-stack ${state.scannedFiles.length ? '' : 'hidden'}">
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
      <div id="ingest-content"></div>
    `;

    const doScan = async (rawPath) => {
      const targetPath = String(rawPath || document.getElementById('ingest-path')?.value || '').trim();
      if (!targetPath) return toast('请输入或选择本地目录路径。', 'error');
      const btn = document.getElementById('ingest-scan-btn');
      if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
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
        toast(`扫描完成：发现 ${state.scannedFiles.length} 首音频。`);
        renderIngestShell();
      } catch (err) {
        toast(err.message, 'error');
        if (btn) { btn.disabled = false; btn.textContent = '扫描目录'; }
      }
    };

    document.getElementById('ingest-map-btn')?.addEventListener('click', openFolderMappingDialog);
    document.getElementById('ingest-pick-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '等待选择…';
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
        btn.textContent = '选择文件夹';
      }
    });
    document.getElementById('ingest-scan-btn')?.addEventListener('click', () => doScan());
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
      if (!chosen.length) return toast('所选文件均已测过响度。');
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = `测算中 (${chosen.length})…`;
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
        toast(`响度预测完成：成功 ${ok} 首${res.errors?.length ? `，失败 ${res.errors.length} 首` : ''}（入库时将直接复用）。`);
        renderIngestBody();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = !state.ffmpeg.available || state.selectedLocalIds.size === 0;
        btn.textContent = '提前测算响度';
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
          toast(`已应用 ${results.length} 首曲目的 AI 语种判断。`);
          renderIngestBody();
        },
      });
    });
    document.getElementById('ingest-batch-meta-btn')?.addEventListener('click', openIngestBatchMetaDialog);
    document.getElementById('ingest-start-btn')?.addEventListener('click', async () => {
      const chosen = state.scannedFiles.filter((f) => state.selectedLocalIds.has(f.id));
      if (!chosen.length) return toast('请至少选择一首本地音频。', 'error');
      const measureLoudness = Boolean(document.getElementById('ingest-loudness')?.checked);
      const uploadMode = document.getElementById('ingest-mode')?.value || 'auto';
      try {
        await api('/api/local/ingest', { method: 'POST', body: { items: chosen, measureLoudness, uploadMode } });
        toast(`已启动批量入库任务（${chosen.length} 首），可在左下角任务队列查看进度。`);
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
    if (startBtn) startBtn.textContent = `开始入库（已选 ${count} 首）`;
    const batchBtn = document.getElementById('ingest-batch-meta-btn');
    if (batchBtn) batchBtn.disabled = count === 0;
    const aiBtn = document.getElementById('ingest-ai-lang-btn');
    if (aiBtn) aiBtn.disabled = count === 0;
    const preloudBtn = document.getElementById('ingest-preloud-btn');
    if (preloudBtn) preloudBtn.disabled = !state.ffmpeg.available || count === 0;

    if (!state.scannedFiles.length) {
      box.innerHTML = '<div class="empty-state">点击「选择文件夹」或输入本地目录路径后扫描，即可试听、提前测算响度、AI 判语种并一键入库。</div>';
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

    box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:34px"><input type="checkbox" id="ingest-check-all" ${files.length && files.every((f) => state.selectedLocalIds.has(f.id)) ? 'checked' : ''} /></th>
              <th>曲目（点击封面试听）</th>
              <th>专辑</th>
              <th>语种</th>
              <th class="num-cell">响度</th>
              <th class="num-cell">大小</th>
              <th>查重</th>
              <th style="width:72px"></th>
            </tr>
          </thead>
          <tbody>
            ${pageFiles.length ? pageFiles.map((f) => {
              const checked = state.selectedLocalIds.has(f.id);
              return `
                <tr data-local-id="${esc(f.id)}" class="${checked ? 'selected' : ''}">
                  <td><input type="checkbox" class="local-check" data-id="${esc(f.id)}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div class="track-cell">
                      ${coverThumbHtml({
                        src: f.hasCover ? `/api/local/file/${encodeURIComponent(f.id)}/cover` : '',
                        id: f.id,
                        attr: 'data-local-dbl',
                      })}
                      <div style="min-width:0">
                        <div class="track-title">${esc(f.title)}</div>
                        <div class="track-sub">${esc(f.artist || '未知歌手')} · <span class="track-path" title="${esc(f.path)}">${esc(f.path)}</span></div>
                      </div>
                    </div>
                  </td>
                  <td>${esc(f.album || '—')}</td>
                  <td>${esc(langLabel(f.language))}</td>
                  <td class="num-cell">${Number.isFinite(f.trackGainDb) ? `${Number(f.trackGainDb).toFixed(1)} dB` : '—'}</td>
                  <td class="num-cell">${formatBytes(f.size)}</td>
                  <td>${f.duplicates?.length ? `<span class="source-pill warn" title="${esc(f.duplicates.map((d) => `${d.title} - ${d.artist}`).join('\n'))}">疑似重复 (${f.duplicates.length})</span>` : '<span class="track-sub">—</span>'}</td>
                  <td><button type="button" class="btn btn-sm edit-ingest-btn" data-id="${esc(f.id)}">编辑</button></td>
                </tr>`;
            }).join('') : '<tr><td colspan="8" class="empty-state">没有匹配的本地音频</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <span class="track-sub">筛选匹配 ${files.length} 首 · 已选 ${count} 首</span>
        <div class="pagination-controls">
          <button type="button" id="ing-prev" class="btn btn-sm" ${state.ingestPage === 0 ? 'disabled' : ''}>上一页</button>
          <span class="page-indicator">第 ${state.ingestPage + 1} / ${totalPages} 页</span>
          <button type="button" id="ing-next" class="btn btn-sm" ${state.ingestPage + 1 < totalPages ? '' : 'disabled'}>下一页</button>
        </div>
      </div>
    `;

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
    document.getElementById('ing-prev')?.addEventListener('click', () => { state.ingestPage = Math.max(0, state.ingestPage - 1); renderIngestBody(); });
    document.getElementById('ing-next')?.addEventListener('click', () => { state.ingestPage = Math.min(totalPages - 1, state.ingestPage + 1); renderIngestBody(); });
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
