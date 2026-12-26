import { api, esc, getLangOptions, toast } from './api.js';
import { L } from './i18n.js';

function langSelectHtml(id, selected) {
  return `<select class="btn btn-sm ai-lang-sel" data-id="${esc(id)}" style="height:28px;font-size:12px">
    ${getLangOptions().map(([v, l]) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(l)}</option>`).join('')}
  </select>`;
}

/**
 * Reusable AI language classification dialog for both Catalog tracks and Local Ingest files.
 */
export async function openAiLanguageTaggerDialog(app, { items, onApply }) {
  if (!items?.length) return toast(L('请先选择至少一首曲目。', 'Select at least one track first.'), 'error');
  const aiCfg = app.getState().aiConfig;
  const ready = Boolean(aiCfg?.model && (aiCfg.provider === 'ollama' || aiCfg.savedApiKey));
  if (!ready) {
    app.openDialog(L('尚未配置本机 AI 服务', 'Local AI Service Not Configured'), `
      <div class="form-stack">
        <div class="readonly-box">${L('AI 批量判断语种运行在本机，不依赖 Worker。请先在「设置 → AI 服务」配置 OpenAI 兼容接口、Gemini 或本地 Ollama。', 'AI batch language detection runs locally without relying on the Worker. Configure an OpenAI-compatible API, Gemini, or local Ollama in Settings → AI Service first.')}</div>
        <div class="form-actions">
          <button type="button" id="ai-need-cancel" class="btn">${L('取消', 'Cancel')}</button>
          <button type="button" id="ai-need-go" class="btn btn-primary">${L('前往配置 AI 服务 →', 'Configure AI Service →')}</button>
        </div>
      </div>
    `);
    document.getElementById('ai-need-cancel')?.addEventListener('click', app.closeDialog);
    document.getElementById('ai-need-go')?.addEventListener('click', () => {
      app.closeDialog();
      app.openSettings('ai');
    });
    return;
  }

  app.openDialog(L(`AI 批量判断语种（${items.length} 首）`, `AI Language Detection (${items.length} tracks)`), `
    <div class="empty-state" style="padding:28px 12px">
      ${L(`正在调用本机配置的 <strong>${esc(aiCfg.model)}</strong> 分析 ${items.length} 首曲目的语种，请稍候…`, `Analyzing language for ${items.length} tracks using local <strong>${esc(aiCfg.model)}</strong>…`)}
    </div>
  `);

  let results = [];
  try {
    const res = await api('/api/ai/classify-languages', {
      method: 'POST',
      body: { items: items.map((t) => ({ id: t.id, title: t.title, artist: t.artist || '', album: t.album || '' })) },
    });
    results = res.results || [];
  } catch (err) {
    app.openDialog(L('AI 语种判断失败', 'AI Language Detection Failed'), `
      <div class="form-stack">
        <div class="form-error">${esc(err.message)}</div>
        <div class="form-actions">
          <button type="button" id="ai-err-settings" class="btn">${L('检查 AI 配置', 'Check AI Settings')}</button>
          <button type="button" id="ai-err-close" class="btn btn-primary">${L('关闭', 'Close')}</button>
        </div>
      </div>
    `);
    document.getElementById('ai-err-close')?.addEventListener('click', app.closeDialog);
    document.getElementById('ai-err-settings')?.addEventListener('click', () => {
      app.closeDialog();
      app.openSettings('ai');
    });
    return;
  }

  const selections = new Map(results.map((r) => [r.id, { checked: Boolean(r.language), language: r.language || '' }]));

  app.openDialog(L(`AI 语种判断结果（${results.length} 首）`, `AI Language Results (${results.length} tracks)`), `
    <form id="ai-apply-form" class="form-stack">
      <div class="track-sub">${L('可核对或微调每首曲目的语种，确认后将写入勾选条目：', 'Review or adjust the detected language for each track. Checked items will be saved:')}</div>
      <div class="compact-track-list" style="max-height:340px">
        ${results.map((r) => `
          <div class="compact-track-row" style="padding:8px 10px">
            <label style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;cursor:pointer">
              <input type="checkbox" class="ai-row-check" data-id="${esc(r.id)}" ${r.language ? 'checked' : ''} />
              <div style="min-width:0;flex:1">
                <div class="track-title" style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.title)}</div>
                <div class="track-sub">${esc(r.artist || L('未知歌手', 'Unknown Artist'))}${r.reason ? ` · ${esc(r.reason)}` : ''}</div>
              </div>
            </label>
            ${langSelectHtml(r.id, r.language)}
          </div>
        `).join('')}
      </div>
      <div class="form-actions">
        <button type="button" id="ai-apply-cancel" class="btn">${L('取消', 'Cancel')}</button>
        <button type="submit" id="ai-apply-submit" class="btn btn-primary">${L('应用勾选结果', 'Apply Selected')}</button>
      </div>
    </form>
  `);

  document.querySelectorAll('.ai-row-check').forEach((cb) => cb.addEventListener('change', () => {
    const entry = selections.get(cb.dataset.id);
    if (entry) entry.checked = cb.checked;
  }));
  document.querySelectorAll('.ai-lang-sel').forEach((sel) => sel.addEventListener('change', () => {
    const entry = selections.get(sel.dataset.id);
    if (entry) {
      entry.language = sel.value;
      entry.checked = Boolean(sel.value);
      const cb = document.querySelector(`.ai-row-check[data-id="${CSS.escape(sel.dataset.id)}"]`);
      if (cb) cb.checked = entry.checked;
    }
  }));
  document.getElementById('ai-apply-cancel')?.addEventListener('click', app.closeDialog);
  document.getElementById('ai-apply-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const chosen = [...selections.entries()]
      .filter(([, v]) => v.checked && v.language)
      .map(([id, v]) => ({ id, language: v.language }));
    if (!chosen.length) return toast(L('请至少勾选一条带语种的结果。', 'Select at least one item with a language.'), 'error');
    const submitBtn = document.getElementById('ai-apply-submit');
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = L('写入中…', 'Saving…'); }
    try {
      await onApply(chosen);
      app.closeDialog();
    } catch (err) {
      toast(err.message, 'error');
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = L('应用勾选结果', 'Apply Selected'); }
    }
  });
}
