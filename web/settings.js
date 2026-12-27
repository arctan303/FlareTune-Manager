import { ICONS, api, confirmDialog, esc, formatDateTime, taskStatusMeta, toast, withSpin } from './api.js';
import { L, getLang } from './i18n.js';

const AI_SOURCES_UI = {
  deepseek: { label: () => 'DeepSeek', protocol: 'chat_completions', urls: { chat_completions: 'https://api.deepseek.com', responses: 'https://api.deepseek.com', anthropic_messages: 'https://api.deepseek.com/anthropic/v1' } },
  openai: { label: () => 'OpenAI', protocol: 'responses', urls: { chat_completions: 'https://api.openai.com/v1', responses: 'https://api.openai.com/v1' } },
  anthropic: { label: () => 'Anthropic', protocol: 'anthropic_messages', urls: { anthropic_messages: 'https://api.anthropic.com/v1' } },
  gemini: { label: () => 'Gemini', protocol: 'gemini_native', urls: { gemini_native: 'https://generativelanguage.googleapis.com/v1beta', chat_completions: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
  ollama: { label: () => L('本地 Ollama（免 Key）', 'Local Ollama (No Key)'), protocol: 'ollama', urls: { ollama: 'http://127.0.0.1:11434', chat_completions: 'http://127.0.0.1:11434/v1' } },
  custom: { label: () => L('自定义源', 'Custom'), protocol: 'chat_completions', urls: {} },
};

const AI_PROTOCOLS_UI = {
  chat_completions: () => 'Chat Completions',
  responses: () => 'Responses',
  anthropic_messages: () => 'Anthropic Messages',
  gemini_native: () => L('Gemini 原生', 'Gemini Native'),
  ollama: () => L('Ollama 本地', 'Ollama Local'),
};

function aiDefaultUrl(kind, protocol) {
  return AI_SOURCES_UI[kind]?.urls?.[protocol] || AI_SOURCES_UI[kind]?.urls?.[AI_SOURCES_UI[kind]?.protocol] || '';
}

const CF_TOKENS_URL = 'https://dash.cloudflare.com/profile/api-tokens';
const CF_DASH_URL = 'https://dash.cloudflare.com/';

function docsDeployUrl() {
  return L('https://flaretune.arcinks.com/docs/deployment/', 'https://flaretune.arcinks.com/en/docs/deployment/');
}

function bindCopyButtons(root) {
  root.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      toast(L('已复制到剪贴板。', 'Copied to clipboard.'));
    } catch {
      toast(L('复制失败，请手动选中复制。', 'Copy failed. Please copy manually.'), 'error');
    }
  }));
}

export function createSettingsController(app) {
  let tab = 'current';
  let editingCfId = null;
  let lastTasksSig = '';
  const draftByInst = new Map();

  async function renderSettings(nextTab) {
    if (nextTab) tab = nextTab;
    app.syncSettingsTab?.(tab);
    app.setHash(`settings/${tab}`);
    const main = document.getElementById('main-content');
    const state = app.getState();
    const inst = state.activeInstance;
    const cfProfiles = state.cfProfiles || [];
    const linkedCf = cfProfiles.find((c) => c.id === inst?.cfProfileId) || null;

    main.innerHTML = '<div id="settings-panel" class="settings-pane"></div>';
    const panel = document.getElementById('settings-panel');

    if (tab === 'current') renderCurrentTab(panel, inst, cfProfiles, linkedCf);
    else if (tab === 'cf') renderCfTab(panel, cfProfiles, state.instances || []);
    else if (tab === 'ai') renderAiTab(panel, state.aiConfig || {});
    else if (tab === 'instances') renderInstancesTab(panel, state.instances || [], cfProfiles, inst);
    else if (tab === 'local') await renderLocalTab(panel);
  }

  function guessWorkerFromUrl(baseUrl, workers) {
    if (!baseUrl || !workers?.length) return '';
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      const sub = host.split('.')[0] || '';
      const exact = workers.find((w) => w.id.toLowerCase() === sub);
      if (exact) return exact.id;
      const fuzzy = workers.find((w) => sub && (w.id.toLowerCase().includes(sub) || sub.includes(w.id.toLowerCase())));
      return fuzzy ? fuzzy.id : '';
    } catch { return ''; }
  }

  function renderCurrentTab(panel, inst, cfProfiles, linkedCf) {
    if (!inst) {
      panel.innerHTML = `<div class="empty-state">${L('当前未连接实例。', 'No instance connected.')}</div>`;
      return;
    }
    const draft = draftByInst.get(inst.id) || {};
    const val = (k, fallback = '') => (draft[k] !== undefined ? draft[k] : (inst[k] ?? fallback));
    const activeCfId = val('cfProfileId', '');
    const activeCf = cfProfiles.find((c) => c.id === activeCfId) || linkedCf;

    const cfOpts = [`<option value="">${L('不关联 Cloudflare 档案', 'No Cloudflare profile linked')}</option>`, ...cfProfiles.map(
      (c) => `<option value="${esc(c.id)}" ${activeCfId === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.accountId.slice(0, 8))}...)</option>`,
    )].join('');
    const state = app.getState();
    const workerDashUrl = activeCf?.accountId
      ? `https://dash.cloudflare.com/${activeCf.accountId}/workers-and-pages`
      : CF_DASH_URL;
    const cliPwd = `npx flaretune-manager secret set "${inst.name}" --password`;
    const cliSetup = `npx flaretune-manager secret set "${inst.name}" --setup-secret`;

    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('当前实例', 'Current Instance')}</h1>
        <div class="row-actions gap-xs">
          <span class="source-pill ${state.loggedIn ? 'ok' : 'warn'}">${state.loggedIn ? L('管理员已登录', 'Admin Signed In') : L('运维直连模式', 'Ops Mode')}</span>
          ${!state.loggedIn ? `<button type="button" id="set-quick-login-btn" class="btn btn-sm">${L('登录管理员', 'Admin Sign In')}</button>` : ''}
          <a class="btn btn-sm" href="${esc(workerDashUrl)}" target="_blank" rel="noreferrer">CF Workers ↗</a>
          <a class="btn btn-sm" href="${docsDeployUrl()}" target="_blank" rel="noreferrer">${L('部署文档 ↗', 'Docs ↗')}</a>
        </div>
      </div>

      <form id="cur-inst-form" class="form-stack">
        <section class="settings-group">
          <div class="settings-group-head">
            <h2>${L('站点与管理员连接', 'Instance & Admin Account')}</h2>
          </div>
          <div class="form-stack">
            <div class="form-row-2">
              <label class="field"><span>${L('实例名称', 'Instance Name')}</span><input name="name" value="${esc(val('name'))}" required /></label>
              <label class="field"><span>${L('实例地址', 'Instance URL')}</span><input name="baseUrl" type="url" value="${esc(val('baseUrl'))}" required /></label>
            </div>
            <div class="form-row-2">
              <label class="field"><span>${L('管理员账号（运维直连可留空）', 'Admin Username (optional for Ops Mode)')}</span><input name="username" value="${esc(val('username'))}" /></label>
              <label class="field">
                <span>${L(`管理员密码（${inst.savedPassword ? '已保存，留空不改' : '未保存'}）`, `Admin Password (${inst.savedPassword ? 'saved, leave blank to keep' : 'not saved'})`)}</span>
                <input name="password" type="password" placeholder="${esc(L('留空保持当前密码', 'Leave blank to keep current password'))}" />
              </label>
            </div>
          </div>
        </section>

        <section class="settings-group">
          <div class="settings-group-head">
            <h2>${L('Cloudflare 资源绑定', 'Cloudflare Resource Bindings')}</h2>
            <button type="button" id="set-discover-btn" class="btn btn-sm" ${activeCf?.savedApiToken ? '' : 'disabled'}>${L('重新读取 D1 / R2 绑定', 'Re-read D1 / R2 Bindings')}</button>
          </div>
          <div class="form-stack">
            <label class="field">
              <span>${L('关联 Cloudflare 凭据档案（用于备份 / 一键升级 / 回滚 / 巡检）', 'Linked Cloudflare Profile (for backups, upgrades, rollbacks & audit)')}</span>
              <select name="cfProfileId" id="set-cf-select">${cfOpts}</select>
            </label>
            <div class="form-row-2">
              <label class="field">
                <span>${L('从 Cloudflare 选择 Worker（选中自动读取 D1/R2）', 'Select Worker from Cloudflare (auto-reads D1/R2)')}</span>
                <select id="set-worker-picker" ${activeCf?.savedApiToken ? '' : 'disabled'}>
                  <option value="">${activeCf?.savedApiToken ? L('正在加载 Worker 列表…', 'Loading Workers…') : L('请先选择已配置 Token 的 CF 档案', 'Select a CF profile with API Token first')}</option>
                </select>
              </label>
              <label class="field">
                <span>${L('Worker 名称（可选择或手动填写）', 'Worker Name (select or enter manually)')}</span>
                <input name="workerName" id="set-worker-input" value="${esc(val('workerName'))}" placeholder="${esc(L('例如 tune 或 tune-dev', 'e.g. tune or tune-dev'))}" />
              </label>
            </div>
            <div class="form-row-2">
              <label class="field">
                <span>${L('D1 Database ID', 'D1 Database ID')}</span>
                <input name="d1DatabaseId" id="set-d1-input" list="set-d1-datalist" value="${esc(val('d1DatabaseId'))}" placeholder="${esc(L('选定 Worker 自动读取，或点右侧箭头选择', 'Auto-detected from Worker, or pick from list'))}" />
                <datalist id="set-d1-datalist"></datalist>
              </label>
              <label class="field">
                <span>${L('R2 Bucket 名称', 'R2 Bucket Name')}</span>
                <input name="r2Bucket" id="set-r2-input" list="set-r2-datalist" value="${esc(val('r2Bucket'))}" placeholder="${esc(L('选定 Worker 自动读取，或点右侧箭头选择', 'Auto-detected from Worker, or pick from list'))}" />
                <datalist id="set-r2-datalist"></datalist>
              </label>
            </div>
            <div class="form-row-2">
              <label class="field"><span>${L('R2 媒体前缀', 'R2 Media Prefix')}</span><input name="r2Prefix" id="set-prefix-input" value="${esc(val('r2Prefix', 'media'))}" /></label>
              <div></div>
            </div>
          </div>
        </section>

        <details class="section-card advanced-panel">
          <summary class="advanced-summary">${L('高级：跨代升级密钥（SETUP_SECRET）与命令行', 'Advanced: Cross-Gen Upgrade Key (SETUP_SECRET) & CLI')}</summary>
          <div class="form-stack" style="margin-top:12px">
            <div class="track-sub">${L('仅在跨中/大版本数据库迁移或初始化空库时使用，日常曲库管理与常规运维无需填写。', 'Only needed for cross-generation database migrations or initial setup. Not required for daily catalog or ops tasks.')}</div>
            <label class="field">
              <span>${L(`SETUP_SECRET（${inst.savedSetupSecret ? '已保存，留空不改' : '未保存'}）`, `SETUP_SECRET (${inst.savedSetupSecret ? 'saved, leave blank to keep' : 'not saved'})`)}</span>
              <input name="setupSecret" type="password" placeholder="${esc(L('对应 Worker Secret SETUP_SECRET', 'Matches Worker secret SETUP_SECRET'))}" />
            </label>
            ${inst.savedSetupSecret ? `
              <div class="row-actions" style="justify-content:flex-end">
                <button type="button" id="set-clear-setup-btn" class="btn btn-sm">${L('清除已保存的 SETUP_SECRET', 'Clear Saved SETUP_SECRET')}</button>
              </div>
            ` : ''}
            <div class="track-sub">${L('命令行安全写入密钥（隐藏输入或配合 --stdin）：', 'Set secrets via CLI (hidden prompt or --stdin):')}</div>
            <div class="code-copy-row"><code>${esc(cliPwd)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliPwd)}">${L('复制', 'Copy')}</button></div>
            <div class="code-copy-row"><code>${esc(cliSetup)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliSetup)}">${L('复制', 'Copy')}</button></div>
          </div>
        </details>

        <div class="form-actions">
          <button type="submit" id="set-save-inst-btn" class="btn btn-primary">${L('保存配置', 'Save Settings')}</button>
        </div>
      </form>
    `;
    bindCopyButtons(panel);
    document.getElementById('set-quick-login-btn')?.addEventListener('click', () => app.openQuickAdminLogin?.());
    document.getElementById('set-clear-setup-btn')?.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L('清除 SETUP_SECRET', 'Clear SETUP_SECRET'),
        message: L('确定清除本地保存的 SETUP_SECRET？', 'Remove the locally saved SETUP_SECRET?'),
        danger: true,
      })) return;
      try {
        await api('/api/instances', { method: 'POST', body: { id: inst.id, clearSetupSecret: true } });
        toast(L('已清除本地保存的 SETUP_SECRET。', 'Cleared saved SETUP_SECRET.'));
        await app.refreshState();
        renderSettings('current');
      } catch (err) { toast(err.message, 'error'); }
    });

    const cfSelect = document.getElementById('set-cf-select');
    const workerPicker = document.getElementById('set-worker-picker');
    const workerInput = document.getElementById('set-worker-input');
    const d1Input = document.getElementById('set-d1-input');
    const r2Input = document.getElementById('set-r2-input');
    const prefixInput = document.getElementById('set-prefix-input');
    const discoverBtn = document.getElementById('set-discover-btn');

    const selectedCfProfile = () => cfProfiles.find((c) => c.id === cfSelect?.value) || null;
    const curForm = document.getElementById('cur-inst-form');
    const saveDraft = () => {
      if (!curForm) return;
      const fd = new FormData(curForm);
      draftByInst.set(inst.id, {
        name: String(fd.get('name') || ''),
        username: String(fd.get('username') || ''),
        baseUrl: String(fd.get('baseUrl') || ''),
        cfProfileId: String(fd.get('cfProfileId') || ''),
        workerName: String(fd.get('workerName') || ''),
        d1DatabaseId: String(fd.get('d1DatabaseId') || ''),
        r2Bucket: String(fd.get('r2Bucket') || ''),
        r2Prefix: String(fd.get('r2Prefix') || 'media'),
      });
    };
    curForm?.addEventListener('input', saveDraft);
    curForm?.addEventListener('change', saveDraft);

    async function fetchBindingsForWorker(workerName, { persist = false } = {}) {
      const cf = selectedCfProfile();
      if (!cf?.savedApiToken || !workerName) return;
      if (discoverBtn) { discoverBtn.disabled = true; discoverBtn.textContent = L('读取绑定中…', 'Reading bindings…'); }
      try {
        const res = await api('/api/ops/cf/discover', {
          method: 'POST',
          body: { cfProfileId: cf.id, workerName, persist },
        });
        if (d1Input) d1Input.value = res.d1DatabaseId || '';
        if (r2Input) r2Input.value = res.r2Bucket || '';
        if (prefixInput && res.r2Prefix) prefixInput.value = res.r2Prefix;
        saveDraft();
        const missing = [!res.d1DatabaseId ? 'D1' : '', !res.r2Bucket ? 'R2' : ''].filter(Boolean);
        toast(missing.length
          ? L(
            `已读取「${workerName}」绑定（未绑定 ${missing.join('/')}，可下拉选择或手填），别忘了点击「保存配置」。`,
            `Loaded bindings for "${workerName}" (missing ${missing.join('/')} — pick or enter manually). Remember to click Save Settings.`,
          )
          : L(
            `已自动读取「${workerName}」绑定（D1 + R2），请点击「保存配置」生效。`,
            `Loaded D1 + R2 bindings for "${workerName}". Click Save Settings to apply.`,
          ));
        if (persist) await app.refreshState();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        if (discoverBtn) {
          discoverBtn.disabled = !selectedCfProfile()?.savedApiToken;
          discoverBtn.textContent = L('重新读取 D1 / R2 绑定', 'Re-read D1 / R2 Bindings');
        }
      }
    }

    async function loadWorkersForSelectedCf() {
      const cf = selectedCfProfile();
      if (!workerPicker) return;
      if (!cf?.savedApiToken) {
        workerPicker.disabled = true;
        workerPicker.innerHTML = `<option value="">${L('请先选择已配置 API Token 的 CF 档案', 'Select a CF profile with API Token first')}</option>`;
        if (discoverBtn) discoverBtn.disabled = true;
        return;
      }
      if (discoverBtn) discoverBtn.disabled = false;
      workerPicker.disabled = true;
      workerPicker.innerHTML = `<option value="">${L('正在获取 Cloudflare Worker 列表…', 'Fetching Cloudflare Workers…')}</option>`;
      try {
        const res = await api('/api/ops/cf/discover', {
          method: 'POST',
          body: { cfProfileId: cf.id, listOnly: true },
        });
        const workers = res.workers || [];
        const d1List = res.d1Databases || [];
        const r2List = res.r2Buckets || [];
        let current = workerInput?.value?.trim() || '';
        let autoMatched = false;
        if (!current) {
          const guessed = guessWorkerFromUrl(val('baseUrl'), workers);
          if (guessed) {
            current = guessed;
            if (workerInput) workerInput.value = guessed;
            autoMatched = true;
          }
        }
        workerPicker.innerHTML = [
          `<option value="">${workers.length ? L(`请选择 Worker（共 ${workers.length} 个）`, `Select a Worker (${workers.length} found)`) : (res.errors?.workers ? L(`获取失败：${res.errors.workers}`, `Failed: ${res.errors.workers}`) : L('该账号下暂无 Worker，可手动输入', 'No Workers in this account — enter manually'))}</option>`,
          ...workers.map((w) => `<option value="${esc(w.id)}" ${w.id === current ? 'selected' : ''}>${esc(w.id)}</option>`),
        ].join('');
        workerPicker.disabled = false;
        const d1Dl = document.getElementById('set-d1-datalist');
        if (d1Dl) d1Dl.innerHTML = d1List.map((d) => `<option value="${esc(d.id)}">${esc(d.name)} (${esc(d.id)})</option>`).join('');
        const r2Dl = document.getElementById('set-r2-datalist');
        if (r2Dl) r2Dl.innerHTML = r2List.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');
        if (autoMatched) {
          saveDraft();
          await fetchBindingsForWorker(current, { persist: false });
        }
      } catch (err) {
        workerPicker.innerHTML = `<option value="">${L('获取失败：', 'Failed: ')}${esc(err.message)}</option>`;
        workerPicker.disabled = false;
      }
    }

    cfSelect?.addEventListener('change', () => {
      loadWorkersForSelectedCf();
    });
    workerPicker?.addEventListener('change', () => {
      const chosen = workerPicker.value;
      if (!chosen) return;
      if (workerInput) workerInput.value = chosen;
      saveDraft();
      fetchBindingsForWorker(chosen, { persist: false });
    });

    if (activeCf?.savedApiToken) {
      loadWorkersForSelectedCf();
    }

    document.getElementById('cur-inst-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await api('/api/instances', {
          method: 'POST',
          body: {
            id: inst.id,
            name: fd.get('name'),
            baseUrl: fd.get('baseUrl'),
            username: fd.get('username'),
            allowEmptyUsername: true,
            password: fd.get('password') || undefined,
            setupSecret: String(fd.get('setupSecret') || '').trim() || undefined,
            cfProfileId: fd.get('cfProfileId') || null,
            workerName: fd.get('workerName') || '',
            d1DatabaseId: fd.get('d1DatabaseId') || '',
            r2Bucket: fd.get('r2Bucket') || '',
            r2Prefix: fd.get('r2Prefix') || 'media',
          },
        });
        draftByInst.delete(inst.id);
        toast(L('当前实例配置已保存。', 'Instance settings saved.'));
        await app.refreshState();
        renderSettings('current');
      } catch (err) { toast(err.message, 'error'); }
    });

    discoverBtn?.addEventListener('click', async () => {
      const workerName = workerInput?.value?.trim() || inst.workerName || '';
      if (!workerName) return toast(L('请先选择或填写 Worker 名称。', 'Please select or enter a Worker name first.'), 'error');
      await fetchBindingsForWorker(workerName, { persist: false });
    });
  }

  function renderCfTab(panel, cfProfiles, instances) {
    const editing = editingCfId ? cfProfiles.find((c) => c.id === editingCfId) : null;
    const activeInst = app.getState().activeInstance;
    const canAutoLink = Boolean(!editing && activeInst && !activeInst.cfProfileId);
    const r2TokenUrl = editing?.accountId
      ? `https://dash.cloudflare.com/${editing.accountId}/r2/api-tokens`
      : 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens';
    const cliToken = editing
      ? `npx flaretune-manager cf set "${editing.name}" --api-token`
      : L('npx flaretune-manager cf set "<CF档案名>" --api-token', 'npx flaretune-manager cf set "<profile-name>" --api-token');

    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('Cloudflare 凭据', 'Cloudflare Credentials')}</h1>
        <div class="row-actions gap-xs">
          <a class="btn btn-sm" href="${CF_TOKENS_URL}" target="_blank" rel="noreferrer">${L('创建 API Token ↗', 'Create API Token ↗')}</a>
          <a class="btn btn-sm" href="${esc(r2TokenUrl)}" target="_blank" rel="noreferrer">${L('R2 S3 密钥 ↗', 'R2 S3 Token ↗')}</a>
          <a class="btn btn-sm" href="${docsDeployUrl()}" target="_blank" rel="noreferrer">${L('部署文档 ↗', 'Docs ↗')}</a>
        </div>
      </div>

      <section class="settings-group">
        <div class="settings-group-head">
          <h2>${L('已保存档案', 'Saved Profiles')}</h2>
          ${editing ? `<button type="button" id="cf-new-btn" class="btn btn-sm">${L('新建档案', 'New Profile')}</button>` : ''}
        </div>
        ${cfProfiles.length ? cfProfiles.map((c) => {
          const bound = instances.filter((i) => i.cfProfileId === c.id).map((i) => i.name);
          return `
            <div class="sub-item-card">
              <div class="section-card-head" style="margin-bottom:4px">
                <strong>${esc(c.name)}</strong>
                <div class="row-actions gap-xs">
                  <button type="button" class="btn btn-sm cf-test-btn" data-id="${esc(c.id)}" ${c.savedApiToken ? '' : 'disabled'}>${L('测试权限', 'Test Permissions')}</button>
                  <button type="button" class="icon-btn icon-btn-row cf-edit-btn" data-id="${esc(c.id)}" title="${esc(L('编辑档案', 'Edit Profile'))}" aria-label="${esc(L(`编辑 · ${c.name}`, `Edit · ${c.name}`))}">${ICONS.pencil}</button>
                  <button type="button" class="btn btn-danger btn-sm cf-del-btn" data-id="${esc(c.id)}">${L('删除', 'Delete')}</button>
                </div>
              </div>
              <div class="track-sub">
                Account ID: <code>${esc(c.accountId)}</code> ·
                API Token: ${c.savedApiToken ? L('已保存', 'Saved') : L('未配置', 'Not set')} ·
                R2 S3: ${c.savedR2AccessKey && c.savedR2SecretKey ? L('已保存', 'Saved') : L('未配置', 'Not set')} ·
                ${L('关联实例：', 'Used by: ')}${esc(bound.join(L('、', ', ')) || L('暂无', 'None'))}
              </div>
              <div class="cf-test-result hidden" data-test-result="${esc(c.id)}" style="margin-top:8px"></div>
            </div>`;
        }).join('') : `<div class="track-sub">${L('尚无 Cloudflare 档案，请在下方添加。同一账号下的多个实例可共享一份档案。', 'No Cloudflare profiles yet. Add one below — instances under the same CF account can share one profile.')}</div>`}
      </section>

      <section class="settings-group">
        <div class="settings-group-head">
          <h2>${editing ? `${L('编辑档案：', 'Edit Profile: ')}${esc(editing.name)}` : L('新增档案', 'Add Profile')}</h2>
        </div>
        <form id="cf-save-form" class="form-stack">
          <div class="form-row-2">
            <label class="field"><span>${L('档案名称', 'Profile Name')}</span><input name="name" value="${esc(editing?.name || '')}" placeholder="${esc(L('例如：主 Cloudflare 账号', 'e.g. Main Cloudflare Account'))}" required /></label>
            <label class="field"><span>${L('Account ID（32 位十六进制）', 'Account ID (32-char hex)')}</span><input name="accountId" value="${esc(editing?.accountId || '')}" required /></label>
          </div>
          <label class="field">
            <span>${L(`Cloudflare API Token（${editing?.savedApiToken ? '已保存，留空不改' : '必填'}）`, `Cloudflare API Token (${editing?.savedApiToken ? 'saved, leave blank to keep' : 'required'})`)}</span>
            <input name="apiToken" type="password" ${editing?.savedApiToken ? '' : 'required'} placeholder="${esc(L('需 Workers Scripts / D1 / R2 Storage Edit 权限', 'Needs Workers Scripts / D1 / R2 Storage Edit'))}" />
          </label>
          <div class="form-row-2">
            <label class="field">
              <span>${L('R2 S3 Access Key ID（可选，>100MB 直传）', 'R2 S3 Access Key ID (optional, >100MB direct)')}</span>
              <input name="r2AccessKeyId" placeholder="${esc(editing?.savedR2AccessKey ? L('已保存，留空不改', 'Saved, leave blank to keep') : L('可选', 'Optional'))}" />
            </label>
            <label class="field">
              <span>${L('R2 S3 Secret Access Key（可选）', 'R2 S3 Secret Access Key (optional)')}</span>
              <input name="r2SecretAccessKey" type="password" placeholder="${esc(editing?.savedR2SecretKey ? L('已保存，留空不改', 'Saved, leave blank to keep') : L('可选', 'Optional'))}" />
            </label>
          </div>
          ${canAutoLink ? `
          <label class="check-row">
            <input type="checkbox" name="autoLinkCurrent" checked />
            <span>${L(`保存后自动关联到当前站点「${esc(activeInst.name)}」并尝试读取绑定`, `Auto-link to "${esc(activeInst.name)}" and detect bindings after saving`)}</span>
          </label>` : ''}
          <div class="form-actions flex-between">
            <button type="button" id="cf-form-test-btn" class="btn btn-sm">${L('测试当前 Token 权限', 'Test Token Permissions')}</button>
            <button type="submit" class="btn btn-primary">${editing ? L('更新档案', 'Update Profile') : L('保存档案', 'Save Profile')}</button>
          </div>
          <div id="cf-form-test-result" class="hidden"></div>
        </form>
      </section>

      <details class="section-card advanced-panel">
        <summary class="advanced-summary">${L('命令行轮换 Token', 'Rotate Token via CLI')}</summary>
        <div class="code-copy-row" style="margin-top:10px"><code>${esc(cliToken)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliToken)}">${L('复制', 'Copy')}</button></div>
      </details>
    `;
    bindCopyButtons(panel);

    const renderPermResult = (box, res) => {
      if (!box) return;
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="readonly-box" style="display:flex;flex-direction:column;gap:5px;font-size:12px">
          ${(res.checks || []).map((item) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span>${item.ok ? '✅' : (item.optional ? '⚪' : '❌')} <strong>${esc(item.label)}</strong></span>
              <span class="track-sub" style="color:${item.ok ? 'var(--success)' : (item.optional ? 'var(--muted)' : 'var(--danger)')}">${esc(item.detail)}</span>
            </div>
          `).join('')}
        </div>
      `;
    };

    panel.querySelectorAll('.cf-test-btn').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const box = panel.querySelector(`[data-test-result="${id}"]`);
      btn.disabled = true;
      btn.textContent = L('检测中…', 'Testing…');
      try {
        const res = await api('/api/ops/cf/test-permissions', { method: 'POST', body: { cfProfileId: id } });
        renderPermResult(box, res);
        toast(
          res.ok ? L('核心权限（Workers / D1 / R2）全部通过！', 'Core permissions (Workers / D1 / R2) passed!') : L('部分权限缺失，请查看下方检测结果。', 'Some permissions are missing. Check the results below.'),
          res.ok ? 'info' : 'error',
        );
      } catch (err) {
        if (box) { box.classList.remove('hidden'); box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">${esc(err.message)}</div>`; }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('测试权限', 'Test Permissions');
      }
    }));

    document.getElementById('cf-form-test-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const form = document.getElementById('cf-save-form');
      const box = document.getElementById('cf-form-test-result');
      const fd = new FormData(form);
      const accountId = String(fd.get('accountId') || '').trim();
      const apiToken = String(fd.get('apiToken') || '').trim();
      const body = apiToken
        ? {
          accountId,
          apiToken,
          r2AccessKeyId: String(fd.get('r2AccessKeyId') || '').trim(),
          r2SecretAccessKey: String(fd.get('r2SecretAccessKey') || '').trim(),
        }
        : (editing?.id ? { cfProfileId: editing.id } : null);
      if (!body) return toast(L('请先填写 Account ID 和 API Token 再测试。', 'Enter Account ID and API Token before testing.'), 'error');
      btn.disabled = true;
      btn.textContent = L('检测中…', 'Testing…');
      try {
        const res = await api('/api/ops/cf/test-permissions', { method: 'POST', body });
        renderPermResult(box, res);
        toast(
          res.ok ? L('核心权限（Workers / D1 / R2）全部通过！', 'Core permissions (Workers / D1 / R2) passed!') : L('部分权限缺失，请查看下方检测结果。', 'Some permissions are missing. Check the results below.'),
          res.ok ? 'info' : 'error',
        );
      } catch (err) {
        if (box) { box.classList.remove('hidden'); box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">${esc(err.message)}</div>`; }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('测试当前 Token 权限', 'Test Token Permissions');
      }
    });

    document.getElementById('cf-new-btn')?.addEventListener('click', () => { editingCfId = null; renderSettings('cf'); });
    panel.querySelectorAll('.cf-edit-btn').forEach((btn) => btn.addEventListener('click', () => {
      editingCfId = btn.dataset.id;
      renderSettings('cf');
    }));
    panel.querySelectorAll('.cf-del-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L('删除 Cloudflare 凭据档案', 'Delete Cloudflare Profile'),
        message: L('确定删除该 Cloudflare 凭据档案？关联实例将自动解除引用。', 'Delete this Cloudflare profile? Linked instances will be unlinked automatically.'),
        danger: true,
      })) return;
      await api(`/api/cf-profiles/${btn.dataset.id}`, { method: 'DELETE' });
      if (editingCfId === btn.dataset.id) editingCfId = null;
      toast(L('已删除 Cloudflare 凭据档案。', 'Cloudflare profile deleted.'));
      await app.refreshState();
      renderSettings('cf');
    }));
    document.getElementById('cf-save-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const shouldAutoLink = canAutoLink && fd.get('autoLinkCurrent') === 'on';
      try {
        const saved = await api('/api/cf-profiles', {
          method: 'POST',
          body: {
            id: editing?.id,
            name: fd.get('name'),
            accountId: fd.get('accountId'),
            apiToken: fd.get('apiToken') || undefined,
            r2AccessKeyId: fd.get('r2AccessKeyId') || undefined,
            r2SecretAccessKey: fd.get('r2SecretAccessKey') || undefined,
          },
        });
        let linkedMsg = '';
        if (shouldAutoLink && saved?.profile?.id && activeInst?.id) {
          try {
            await api('/api/instances', {
              method: 'POST',
              body: {
                id: activeInst.id,
                name: activeInst.name,
                baseUrl: activeInst.baseUrl,
                username: activeInst.username,
                cfProfileId: saved.profile.id,
                workerName: activeInst.workerName || '',
                d1DatabaseId: activeInst.d1DatabaseId || '',
                r2Bucket: activeInst.r2Bucket || '',
                r2Prefix: activeInst.r2Prefix || 'media',
              },
            });
            linkedMsg = L('并已自动关联到当前站点', ' and linked to current instance');
            try {
              const listRes = await api('/api/ops/cf/discover', {
                method: 'POST',
                body: { cfProfileId: saved.profile.id, listOnly: true },
              });
              const guessed = guessWorkerFromUrl(activeInst.baseUrl, listRes.workers || []);
              if (guessed) {
                await api('/api/ops/cf/discover', {
                  method: 'POST',
                  body: { cfProfileId: saved.profile.id, workerName: guessed, persist: true },
                });
                linkedMsg = L(`并已自动关联站点且读取「${guessed}」绑定`, `, linked to instance, and loaded "${guessed}" bindings`);
              }
            } catch { /* binding discovery is best-effort */ }
          } catch { /* keep saved CF profile even if auto-link fails */ }
        }
        toast(editing ? L('CF 档案已更新。', 'CF profile updated.') : L(`CF 档案已保存${linkedMsg}。`, `CF profile saved${linkedMsg}.`));
        editingCfId = null;
        await app.refreshState();
        renderSettings('cf');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function openAiPlanDialog(plan = null, prefill = null) {
    const isEdit = Boolean(plan?.id);
    const draft = {
      name: prefill?.name ?? plan?.name ?? '',
      kind: prefill?.kind ?? plan?.kind ?? 'deepseek',
      protocol: prefill?.protocol ?? plan?.protocol ?? AI_SOURCES_UI[prefill?.kind || plan?.kind || 'deepseek']?.protocol ?? 'chat_completions',
      baseUrl: prefill?.baseUrl ?? plan?.baseUrl ?? '',
      model: prefill?.model ?? plan?.model ?? '',
    };
    const isOllama = (k, p) => k === 'ollama' || p === 'ollama';

    app.openDialog(
      isEdit ? L(`配置 AI 方案 · ${plan.name}`, `Configure AI Plan · ${plan.name}`) : (prefill ? L('导入站点 AI 方案', 'Import Worker AI Plan') : L('添加本机 AI 方案', 'Add Local AI Plan')),
      `
        <form id="ai-plan-form" class="form-stack">
          ${prefill ? `<div class="notice-banner" style="margin-bottom:0"><span class="track-sub">${L('已从当前站点自动填入供应商、协议、地址与模型。出于安全考虑站点不返回明文密钥，请补充一次 API Key 存入本机钥匙串。', 'Imported provider, protocol, base URL, and model from your Worker. Workers never expose plaintext keys—enter the API Key once to save it in your local keychain.')}</span></div>` : ''}
          <label class="field">
            <span>${L('方案名称', 'Plan Name')}</span>
            <input name="name" id="aip-name" value="${esc(draft.name)}" maxlength="80" placeholder="${esc(L('例如：DeepSeek 翻译 / Gemini Flash', 'e.g. DeepSeek Translate / Gemini Flash'))}" required />
          </label>
          <div class="form-row-2">
            <label class="field">
              <span>${L('供应商', 'Provider')}</span>
              <select name="kind" id="aip-kind">
                ${Object.entries(AI_SOURCES_UI).map(([id, item]) => `<option value="${esc(id)}" ${draft.kind === id ? 'selected' : ''}>${esc(item.label())}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>${L('请求协议', 'Protocol')}</span>
              <select name="protocol" id="aip-protocol">
                ${Object.entries(AI_PROTOCOLS_UI).map(([id, labelFn]) => `<option value="${esc(id)}" ${draft.protocol === id ? 'selected' : ''}>${esc(labelFn())}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="field">
            <span>${L('服务地址（Base URL，留空使用默认）', 'Base URL (leave blank for default)')}</span>
            <input name="baseUrl" id="aip-url" type="url" value="${esc(draft.baseUrl)}" placeholder="${esc(aiDefaultUrl(draft.kind, draft.protocol) || 'https://api.example.com/v1')}" />
          </label>
          <label class="field">
            <span id="aip-key-label">${L(`API Key（${isOllama(draft.kind, draft.protocol) ? 'Ollama 本地无需填写' : (plan?.savedApiKey ? '已安全保存至本机钥匙串，留空不改' : '必填')}）`, `API Key (${isOllama(draft.kind, draft.protocol) ? 'not needed for Ollama' : (plan?.savedApiKey ? 'saved in local keychain, leave blank to keep' : 'required')})`)}</span>
            <input name="apiKey" id="aip-key" type="password" autocomplete="new-password" placeholder="${esc(isOllama(draft.kind, draft.protocol) ? L('本地 Ollama 可留空', 'Optional for Ollama') : L('输入 API Key', 'Enter API Key'))}" />
          </label>
          <div class="field">
            <div class="flex-between" style="display:flex;align-items:center;gap:8px">
              <span>${L('模型 ID', 'Model ID')}</span>
              <button type="button" id="aip-fetch-models" class="btn btn-sm">${L('获取模型', 'Fetch Models')}</button>
            </div>
            <div class="form-row-2" style="grid-template-columns:1fr;gap:6px">
              <input name="model" id="aip-model" value="${esc(draft.model)}" maxlength="160" placeholder="${esc(L('点击「获取模型」选择，或手动填写模型 ID', 'Click Fetch Models to choose, or type a model ID'))}" required />
              <select id="aip-model-picker" class="hidden" aria-label="${esc(L('选择已获取的模型', 'Select fetched model'))}"></select>
            </div>
            <div id="aip-model-msg" class="track-sub hidden"></div>
          </div>
          <div id="aip-test-box" class="hidden"></div>
          <div class="form-actions flex-between flex-wrap">
            <div class="row-actions gap-xs">
              ${isEdit ? `<button type="button" id="aip-del-btn" class="btn btn-danger btn-sm">${L('删除', 'Delete')}</button>` : ''}
              <button type="button" id="aip-test-btn" class="btn btn-sm">${L('测试连通性', 'Test Connection')}</button>
            </div>
            <div class="row-actions gap-xs">
              <button type="button" id="aip-cancel-btn" class="btn">${L('取消', 'Cancel')}</button>
              <button type="submit" class="btn btn-primary">${L('保存方案', 'Save Plan')}</button>
            </div>
          </div>
        </form>
      `,
    );

    const kindSel = document.getElementById('aip-kind');
    const protoSel = document.getElementById('aip-protocol');
    const urlInput = document.getElementById('aip-url');
    const keyInput = document.getElementById('aip-key');
    const keyLabel = document.getElementById('aip-key-label');
    const modelInput = document.getElementById('aip-model');
    const modelPicker = document.getElementById('aip-model-picker');
    const modelMsg = document.getElementById('aip-model-msg');
    const testBox = document.getElementById('aip-test-box');

    const syncHints = () => {
      const k = kindSel.value;
      const p = protoSel.value;
      const defUrl = aiDefaultUrl(k, p);
      if (urlInput) {
        urlInput.placeholder = defUrl || 'https://api.example.com/v1';
        urlInput.required = !defUrl;
      }
      const ollamaMode = isOllama(k, p);
      const destChanged = isEdit && (
        plan.kind !== k
        || plan.protocol !== p
        || (plan.baseUrl || aiDefaultUrl(plan.kind, plan.protocol)) !== (urlInput.value.trim() || defUrl)
      );
      if (keyLabel) {
        keyLabel.textContent = ollamaMode
          ? L('API Key（Ollama 本地无需填写）', 'API Key (not needed for local Ollama)')
          : (plan?.savedApiKey && !destChanged
            ? L('API Key（已安全保存至本机钥匙串，留空不改）', 'API Key (saved in local keychain, leave blank to keep)')
            : L('API Key（必填）', 'API Key (required)'));
      }
      if (keyInput) {
        keyInput.placeholder = ollamaMode ? L('本地 Ollama 可留空', 'Optional for Ollama') : L('输入 API Key', 'Enter API Key');
      }
    };

    kindSel?.addEventListener('change', () => {
      const defProto = AI_SOURCES_UI[kindSel.value]?.protocol || 'chat_completions';
      if (protoSel) protoSel.value = defProto;
      if (urlInput) urlInput.value = '';
      modelPicker?.classList.add('hidden');
      modelMsg?.classList.add('hidden');
      syncHints();
    });
    protoSel?.addEventListener('change', () => {
      if (urlInput) urlInput.value = '';
      modelPicker?.classList.add('hidden');
      modelMsg?.classList.add('hidden');
      syncHints();
    });
    urlInput?.addEventListener('input', syncHints);
    syncHints();

    document.getElementById('aip-fetch-models')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L('获取中…', 'Fetching…');
      modelMsg?.classList.add('hidden');
      try {
        const res = await api('/api/ai/models', {
          method: 'POST',
          body: {
            planId: isEdit ? plan.id : undefined,
            kind: kindSel.value,
            protocol: protoSel.value,
            baseUrl: urlInput.value.trim(),
            apiKey: keyInput.value.trim() || undefined,
          },
        });
        const models = res.models || [];
        if (models.length && modelPicker) {
          modelPicker.innerHTML = [
            `<option value="">${L(`选择模型（共 ${models.length} 个）`, `Select a model (${models.length} found)`)}</option>`,
            ...models.map((m) => `<option value="${esc(m)}" ${m === modelInput.value.trim() ? 'selected' : ''}>${esc(m)}</option>`),
          ].join('');
          modelPicker.classList.remove('hidden');
          if (res.hasMore && modelMsg) {
            modelMsg.textContent = L('仅展示前 500 个模型，也可以在上方手动填写模型 ID。', 'Showing first 500 models; you can also type any model ID above.');
            modelMsg.classList.remove('hidden');
          }
          toast(L(`已获取 ${models.length} 个可用模型。`, `Fetched ${models.length} models.`));
        } else if (modelMsg) {
          modelMsg.textContent = L('未返回模型列表，请在上方手动填写模型 ID。', 'No models returned; please enter a model ID manually.');
          modelMsg.classList.remove('hidden');
        }
      } catch (err) {
        if (modelMsg) {
          modelMsg.textContent = err.message;
          modelMsg.classList.remove('hidden');
        }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('获取模型', 'Fetch Models');
      }
    });

    modelPicker?.addEventListener('change', () => {
      if (modelPicker.value && modelInput) modelInput.value = modelPicker.value;
    });

    document.getElementById('aip-test-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L('测试中…', 'Testing…');
      try {
        const res = await api('/api/ai/test', {
          method: 'POST',
          body: {
            planId: isEdit ? plan.id : undefined,
            kind: kindSel.value,
            protocol: protoSel.value,
            baseUrl: urlInput.value.trim(),
            model: modelInput.value.trim(),
            apiKey: keyInput.value.trim() || undefined,
          },
        });
        if (testBox) {
          testBox.classList.remove('hidden');
          testBox.innerHTML = `<div class="readonly-box" style="color:var(--success)">${L('✅ 连通性正常，模型回复：', '✅ Connection OK. Reply: ')}<code>${esc(res.reply)}</code></div>`;
        }
        toast(L('AI 连通性测试通过！', 'AI connection test passed!'));
      } catch (err) {
        if (testBox) {
          testBox.classList.remove('hidden');
          testBox.innerHTML = `<div class="readonly-box" style="color:var(--danger)">❌ ${esc(err.message)}</div>`;
        }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('测试连通性', 'Test Connection');
      }
    });

    document.getElementById('aip-del-btn')?.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L('删除 AI 方案', 'Delete AI Plan'),
        message: L(`确定删除「${plan.name}」及其本机保存的 API Key？`, `Delete "${plan.name}" and its saved local API Key?`),
        danger: true,
      })) return;
      try {
        await api(`/api/ai/plans/${encodeURIComponent(plan.id)}`, { method: 'DELETE' });
        toast(L('已删除 AI 方案。', 'AI plan deleted.'));
        app.closeDialog();
        await app.refreshState();
        renderSettings('ai');
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('aip-cancel-btn')?.addEventListener('click', app.closeDialog);
    document.getElementById('ai-plan-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const kind = String(fd.get('kind') || 'deepseek');
      const protocol = String(fd.get('protocol') || 'chat_completions');
      const baseUrl = String(fd.get('baseUrl') || '').trim();
      const apiKey = String(fd.get('apiKey') || '').trim();
      const destChanged = isEdit && (
        plan.kind !== kind
        || plan.protocol !== protocol
        || (plan.baseUrl || aiDefaultUrl(plan.kind, plan.protocol)) !== (baseUrl || aiDefaultUrl(kind, protocol))
      );
      if (!isOllama(kind, protocol) && !apiKey && (!plan?.savedApiKey || destChanged)) {
        return toast(L('请填写 API Key。', 'Please enter an API Key.'), 'error');
      }
      try {
        await api('/api/ai/plans', {
          method: 'POST',
          body: {
            id: isEdit ? plan.id : undefined,
            name: String(fd.get('name') || '').trim(),
            kind,
            protocol,
            baseUrl,
            model: String(fd.get('model') || '').trim(),
            apiKey: apiKey || undefined,
            setActive: !isEdit ? true : undefined,
          },
        });
        toast(L('本机 AI 方案已保存。', 'Local AI plan saved.'));
        app.closeDialog();
        await app.refreshState();
        renderSettings('ai');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function openImportWorkerAiDialog() {
    app.openDialog(L('从当前站点导入 AI 方案', 'Import AI Plans from Current Worker'), `<div class="empty-state">${L('正在读取当前站点的 AI 配置…', 'Loading Worker AI plans…')}</div>`);
    try {
      const res = await api('/api/ai/worker-plans');
      const plans = res.plans || [];
      if (!plans.length) {
        app.openDialog(L('从当前站点导入 AI 方案', 'Import AI Plans from Current Worker'), `
          <div class="empty-state">${L('当前 FlareTune 站点尚未配置任何 AI 方案。', 'No AI plans configured on the connected FlareTune instance yet.')}</div>
          <div class="form-actions"><button type="button" id="wimp-close" class="btn">${L('关闭', 'Close')}</button></div>
        `);
        document.getElementById('wimp-close')?.addEventListener('click', app.closeDialog);
        return;
      }
      app.openDialog(L('从当前站点导入 AI 方案', 'Import AI Plans from Current Worker'), `
        <div class="form-stack">
          <div class="track-sub">${L('选择一个站点中已配好的方案，自动带入供应商、协议、地址与模型；API Key 不会从站点明文导出，导入后填写一次即可保存在本机钥匙串中直连使用（不占 Worker 额度、无超时限制）。', 'Pick an existing Worker AI plan to copy its provider, protocol, base URL, and model. API keys are never exported from Workers—enter the key once to run directly from your computer with zero Worker quota cost.')}</div>
          ${plans.map((p, idx) => `
            <div class="sub-item-card">
              <div class="section-card-head" style="margin-bottom:4px">
                <div>
                  <strong>${esc(p.name || p.model || 'AI')}</strong>
                  <div class="track-sub">${esc(AI_SOURCES_UI[p.kind]?.label?.() || p.kind || 'Custom')} · ${esc(AI_PROTOCOLS_UI[p.protocol]?.() || p.protocol || '')} · <code>${esc(p.model || L('未选模型', 'No model'))}</code></div>
                </div>
                <button type="button" class="btn btn-primary btn-sm wimp-pick-btn" data-idx="${idx}">${L('导入此方案', 'Import')}</button>
              </div>
            </div>
          `).join('')}
          <div class="form-actions"><button type="button" id="wimp-close" class="btn">${L('关闭', 'Close')}</button></div>
        </div>
      `);
      document.getElementById('wimp-close')?.addEventListener('click', app.closeDialog);
      document.querySelectorAll('.wimp-pick-btn').forEach((btn) => btn.addEventListener('click', () => {
        const picked = plans[Number(btn.dataset.idx)];
        if (!picked) return;
        openAiPlanDialog(null, {
          name: picked.name || picked.model || '',
          kind: Object.hasOwn(AI_SOURCES_UI, picked.kind) ? picked.kind : 'custom',
          protocol: Object.hasOwn(AI_PROTOCOLS_UI, picked.protocol) ? picked.protocol : 'chat_completions',
          baseUrl: picked.baseUrl || '',
          model: picked.model || '',
        });
      }));
    } catch (err) {
      app.openDialog(L('从当前站点导入 AI 方案', 'Import AI Plans from Current Worker'), `
        <div class="form-error">${esc(err.message)}</div>
        <div class="form-actions"><button type="button" id="wimp-close" class="btn">${L('关闭', 'Close')}</button></div>
      `);
      document.getElementById('wimp-close')?.addEventListener('click', app.closeDialog);
    }
  }

  function renderAiTab(panel, ai) {
    const state = app.getState();
    const plans = Array.isArray(ai.plans) ? ai.plans : [];
    const activeId = ai.activePlanId || null;
    const activeReady = Boolean(ai.model && (ai.protocol === 'ollama' || ai.kind === 'ollama' || ai.savedApiKey));

    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('本机 AI 服务', 'Local AI Service')}</h1>
        <div class="row-actions gap-xs">
          <span class="source-pill ${activeReady ? 'ok' : ''}">${activeReady ? L('已就绪', 'Ready') : L('未配置', 'Not configured')}</span>
          ${state.loggedIn ? `<button type="button" id="ai-import-worker-btn" class="btn btn-sm">${L('从站点导入', 'Import from Site')}</button>` : ''}
          <button type="button" id="ai-add-plan-btn" class="icon-btn icon-btn-outline" title="${esc(L('添加 AI 方案', 'Add AI Plan'))}" aria-label="${esc(L('添加 AI 方案', 'Add AI Plan'))}">${ICONS.plus}</button>
        </div>
      </div>

      <section class="settings-group">
        <div class="settings-group-head">
          <h2>${L('AI 模型方案', 'AI Model Plans')}</h2>
          <span class="track-sub">${L('与站点配置同构，支持获取模型列表与多协议；请求由本机直发，不占 Worker 额度且无 30 秒超时。', 'Same multi-protocol & model-fetching workflow as FlareTune Web, running locally with zero Worker quota or timeout limits.')}</span>
        </div>
        ${plans.length ? plans.map((p) => {
          const isActive = p.id === activeId;
          const isLocal = p.kind === 'ollama' || p.protocol === 'ollama';
          const ready = Boolean(p.model && (isLocal || p.savedApiKey));
          const kindLabel = AI_SOURCES_UI[p.kind]?.label?.() || p.kind;
          const protoLabel = AI_PROTOCOLS_UI[p.protocol]?.() || p.protocol;
          return `
            <div class="sub-item-card">
              <div class="section-card-head" style="margin-bottom:4px">
                <div style="min-width:0">
                  <strong>${esc(p.name)}</strong>
                  ${isActive ? `<span class="source-pill ok" style="margin-left:6px">${L('当前使用', 'Active')}</span>` : ''}
                  ${!ready ? `<span class="source-pill warn" style="margin-left:6px">${L('需补全密钥', 'Key needed')}</span>` : ''}
                </div>
                <div class="row-actions gap-xs">
                  ${!isActive ? `<button type="button" class="btn btn-sm ai-use-plan-btn" data-id="${esc(p.id)}">${L('设为当前', 'Use')}</button>` : ''}
                  <button type="button" class="icon-btn icon-btn-row ai-edit-plan-btn" data-id="${esc(p.id)}" title="${esc(L('配置方案', 'Configure Plan'))}" aria-label="${esc(L(`配置 · ${p.name}`, `Configure · ${p.name}`))}">${ICONS.pencil}</button>
                </div>
              </div>
              <div class="track-sub">
                ${esc(kindLabel)} · ${esc(protoLabel)} · <code>${esc(p.model || L('未设模型', 'No model'))}</code>
              </div>
            </div>`;
        }).join('') : `
          <div class="empty-state" style="padding:24px 16px">
            <div>${L('尚未配置本机 AI 方案。', 'No local AI plans configured yet.')}</div>
            <div class="row-actions" style="justify-content:center;margin-top:12px">
              ${state.loggedIn ? `<button type="button" id="ai-empty-import-btn" class="btn btn-sm">${L('从当前站点导入方案', 'Import from Current Site')}</button>` : ''}
              <button type="button" id="ai-empty-add-btn" class="btn btn-primary btn-sm">${L('添加 AI 方案', 'Add AI Plan')}</button>
            </div>
          </div>
        `}
      </section>

      <section class="settings-group">
        <div class="settings-group-head">
          <h2>${L('歌词翻译深度思考', 'Lyrics Translation Deep Thinking')}</h2>
        </div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('启用深度思考（Thinking / Reasoning）', 'Enable Deep Thinking (Thinking / Reasoning)')}</div>
            <div class="track-sub">${L('仅对整首歌词翻译生效，提升意境与上下文连贯性；批量判语种始终关闭思考以保持高速。', 'Applies to full-song lyrics translation only for higher quality; language detection always keeps thinking off for speed.')}</div>
          </div>
          <div class="row-actions gap-xs">
            <input type="checkbox" id="ai-thinking-chk" ${ai.translationThinking ? 'checked' : ''} aria-label="${esc(L('歌词翻译启用深度思考', 'Enable deep thinking for lyrics translation'))}" />
            <select id="ai-thinking-effort" class="btn btn-sm" ${ai.translationThinking ? '' : 'disabled'} aria-label="${esc(L('思考强度', 'Thinking effort'))}">
              <option value="low" ${ai.translationThinkingEffort === 'low' ? 'selected' : ''}>${L('低（更快）', 'Low (faster)')}</option>
              <option value="medium" ${!ai.translationThinkingEffort || ai.translationThinkingEffort === 'medium' ? 'selected' : ''}>${L('中（推荐）', 'Medium (recommended)')}</option>
              <option value="high" ${ai.translationThinkingEffort === 'high' ? 'selected' : ''}>${L('高（更讲究意境）', 'High (higher quality)')}</option>
            </select>
          </div>
        </div>
      </section>
    `;

    document.getElementById('ai-add-plan-btn')?.addEventListener('click', () => openAiPlanDialog(null));
    document.getElementById('ai-empty-add-btn')?.addEventListener('click', () => openAiPlanDialog(null));
    document.getElementById('ai-import-worker-btn')?.addEventListener('click', openImportWorkerAiDialog);
    document.getElementById('ai-empty-import-btn')?.addEventListener('click', openImportWorkerAiDialog);

    panel.querySelectorAll('.ai-edit-plan-btn').forEach((btn) => btn.addEventListener('click', () => {
      const target = plans.find((p) => p.id === btn.dataset.id);
      if (target) openAiPlanDialog(target);
    }));
    panel.querySelectorAll('.ai-use-plan-btn').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api('/api/ai/config', { method: 'POST', body: { activePlanId: btn.dataset.id } });
        toast(L('已切换当前使用的本机 AI 方案。', 'Active local AI plan switched.'));
        await app.refreshState();
        renderSettings('ai');
      } catch (err) { toast(err.message, 'error'); }
    }));

    const thinkChk = document.getElementById('ai-thinking-chk');
    const thinkSel = document.getElementById('ai-thinking-effort');
    const saveThinking = async () => {
      if (thinkSel) thinkSel.disabled = !thinkChk?.checked;
      try {
        await api('/api/ai/config', {
          method: 'POST',
          body: {
            translationThinking: Boolean(thinkChk?.checked),
            translationThinkingEffort: thinkSel?.value || 'medium',
          },
        });
        await app.refreshState();
      } catch (err) { toast(err.message, 'error'); }
    };
    thinkChk?.addEventListener('change', saveThinking);
    thinkSel?.addEventListener('change', saveThinking);
  }

  function renderInstancesTab(panel, instances, cfProfiles, activeInst) {
    const cfMap = new Map(cfProfiles.map((c) => [c.id, c]));
    const cfOpts = [`<option value="">${L('暂不关联 Cloudflare 档案', 'No Cloudflare profile')}</option>`, ...cfProfiles.map(
      (c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`,
    )].join('');

    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('多实例管理', 'Instances')}</h1>
      </div>

      <section class="settings-group">
        <div class="settings-group-head"><h2>${L(`已保存实例（${instances.length}）`, `Saved Instances (${instances.length})`)}</h2></div>
        ${instances.map((inst) => {
          const isCurrent = activeInst?.id === inst.id;
          const cf = inst.cfProfileId ? cfMap.get(inst.cfProfileId) : null;
          return `
            <div class="sub-item-card">
              <div class="section-card-head" style="margin-bottom:4px">
                <strong>${esc(inst.name)} ${isCurrent ? `<span class="source-pill ok">${L('当前', 'Active')}</span>` : ''}</strong>
                <div class="row-actions gap-xs">
                  ${!isCurrent ? `<button type="button" class="btn btn-sm inst-ops-btn" data-id="${esc(inst.id)}">${L('运维直连', 'Ops Mode')}</button>` : ''}
                  ${!isCurrent ? `<button type="button" class="btn btn-primary btn-sm inst-switch-btn" data-id="${esc(inst.id)}">${L('切换连接', 'Switch')}</button>` : ''}
                  ${!isCurrent ? `<button type="button" class="btn btn-danger btn-sm inst-del-btn" data-id="${esc(inst.id)}">${L('删除', 'Delete')}</button>` : ''}
                </div>
              </div>
              <div class="track-sub">${esc(inst.baseUrl)} · ${L('管理员：', 'Admin: ')}${esc(inst.username || L('未填', 'None'))} · CF: ${esc(cf?.name || L('未关联', 'None'))}</div>
            </div>`;
        }).join('')}
      </section>

      <section class="settings-group">
        <div class="settings-group-head"><h2>${L('新增实例档案', 'Add Instance')}</h2></div>
        <form id="new-inst-form" class="form-stack">
          <div class="form-row-2">
            <label class="field"><span>${L('实例名称', 'Instance Name')}</span><input name="name" placeholder="${esc(L('例如：测试站 / 家庭站', 'e.g. Staging / Home'))}" required /></label>
            <label class="field"><span>${L('实例地址', 'Instance URL')}</span><input name="baseUrl" type="url" placeholder="https://..." required /></label>
          </div>
          <div class="form-row-2">
            <label class="field"><span>${L('管理员用户名', 'Admin Username')}</span><input name="username" required /></label>
            <label class="field"><span>${L('管理员密码', 'Admin Password')}</span><input name="password" type="password" required /></label>
          </div>
          <label class="field"><span>${L('关联 Cloudflare 档案（可选）', 'Linked Cloudflare Profile (optional)')}</span><select name="cfProfileId">${cfOpts}</select></label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">${L('添加实例', 'Add Instance')}</button>
          </div>
        </form>
      </section>
    `;

    panel.querySelectorAll('.inst-ops-btn').forEach((btn) => btn.addEventListener('click', () => app.connectOps?.({ instanceId: btn.dataset.id }, 'worker')));
    panel.querySelectorAll('.inst-switch-btn').forEach((btn) => btn.addEventListener('click', () => app.switchInstance(btn.dataset.id)));
    panel.querySelectorAll('.inst-del-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L('删除实例档案', 'Delete Instance'),
        message: L('确定删除该实例档案及其本地保存的密钥？', 'Delete this instance profile and its locally saved credentials?'),
        danger: true,
      })) return;
      await api(`/api/instances/${btn.dataset.id}`, { method: 'DELETE' });
      toast(L('已删除实例档案。', 'Instance deleted.'));
      await app.refreshState();
      renderSettings('instances');
    }));
    document.getElementById('new-inst-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await api('/api/instances', {
          method: 'POST',
          body: {
            name: fd.get('name'),
            baseUrl: fd.get('baseUrl'),
            username: fd.get('username'),
            password: fd.get('password'),
            cfProfileId: fd.get('cfProfileId') || null,
          },
        });
        toast(L('实例档案已添加，可随时切换连接。', 'Instance added. You can switch to it anytime.'));
        await app.refreshState();
        renderSettings('instances');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderLocalTab(panel) {
    const [ffmpeg, backups] = await Promise.all([
      api('/api/loudness/check').catch(() => ({ available: false })),
      api('/api/ops/backups').catch(() => ({ directory: '' })),
    ]);
    const state = app.getState();
    const currentTheme = document.documentElement.dataset.theme === 'dark' ? L('深色', 'Dark') : L('浅色', 'Light');
    const currentLangLabel = getLang() === 'zh' ? '简体中文' : 'English';
    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('常规与环境', 'General & Environment')}</h1>
      </div>

      <section class="settings-group">
        <div class="settings-group-head"><h2>${L('偏好设置', 'Preferences')}</h2></div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('界面外观', 'Appearance')}</div>
            <div class="track-sub">${L('沿用 FlareTune Web 明暗主题令牌，默认跟随系统外观。', 'Uses FlareTune Web light/dark tokens and follows your system theme by default.')}</div>
          </div>
          <button type="button" id="local-theme-btn" class="btn btn-sm">${L(`切换主题（${currentTheme}）`, `Toggle Theme (${currentTheme})`)}</button>
        </div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('界面语言', 'Language')}</div>
            <div class="track-sub">${L('支持简体中文与 English 实时切换。', 'Switch between English and 简体中文 instantly.')}</div>
          </div>
          <button type="button" id="local-lang-btn" class="btn btn-sm">${L(`切换语言（${currentLangLabel}）`, `Switch Language (${currentLangLabel})`)}</button>
        </div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('版本与更新', 'Version & Updates')}</div>
            <div class="track-sub">${L(`当前版本 v${esc(state.version || '1.1.1')}`, `Current version v${esc(state.version || '1.1.1')}`)}</div>
          </div>
          <button type="button" id="local-update-btn" class="btn btn-sm">${L('检查更新', 'Check Updates')}</button>
        </div>
      </section>

      <section class="settings-group">
        <div class="settings-group-head"><h2>${L('本机环境', 'Local Environment')}</h2></div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('FFmpeg 响度引擎', 'FFmpeg Loudness Engine')}</div>
            <div class="track-sub">${ffmpeg.available ? L(`可用（${esc(ffmpeg.version)}）`, `Available (${esc(ffmpeg.version)})`) : L('未检测到（安装 FFmpeg 或设置 FLARETUNE_FFMPEG）', 'Not detected (install FFmpeg or set FLARETUNE_FFMPEG)')}</div>
          </div>
          <span class="source-pill ${ffmpeg.available ? 'ok' : ''}">${ffmpeg.available ? L('已就绪', 'Ready') : L('未安装', 'Not found')}</span>
        </div>
        <div class="settings-row">
          <div class="settings-row-meta">
            <div class="settings-row-title">${L('本地 D1 备份目录', 'Local D1 Backup Directory')}</div>
            <div class="track-sub"><code>${esc(backups.directory || '—')}</code></div>
          </div>
        </div>
      </section>
    `;
    document.getElementById('local-theme-btn')?.addEventListener('click', () => {
      app.toggleTheme();
      renderSettings('local');
    });
    document.getElementById('local-lang-btn')?.addEventListener('click', () => {
      app.toggleLang();
      renderSettings('local');
    });
    document.getElementById('local-update-btn')?.addEventListener('click', () => {
      app.openUpdateDialog?.();
    });
  }

  function tasksSignature(list) {
    return `${getLang()}|` + list.map((t) => `${t.id}:${t.status}:${t.done}/${t.total}:${t.succeeded || 0}/${t.failed || 0}/${t.skipped || 0}:${t.currentItem || ''}:${t.logs?.length || 0}:${t.error || ''}`).join('|');
  }

  function formatTaskDuration(createdAt, finishedAt) {
    const start = Date.parse(createdAt);
    if (!Number.isFinite(start)) return '';
    const end = finishedAt ? Date.parse(finishedAt) : Date.now();
    const sec = Math.max(0, Math.round((end - start) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
  }

  function renderTasksList(list, { force = false } = {}) {
    const main = document.getElementById('main-content');
    const sig = tasksSignature(list);
    if (!force && sig === lastTasksSig && document.getElementById('tasks-list-wrap')) return;
    lastTasksSig = sig;

    const scrollState = new Map();
    document.querySelectorAll('.log-box[data-task-log]').forEach((el) => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
      scrollState.set(el.dataset.taskLog, { scrollTop: el.scrollTop, atBottom });
    });
    const openDetails = new Set();
    document.querySelectorAll('details[data-task-details][open]').forEach((el) => {
      openDetails.add(el.dataset.taskDetails);
    });
    const finishedCount = list.filter((t) => t.status !== 'running').length;

    main.innerHTML = `
      <div class="page-header">
        <h1>${L('后台任务队列', 'Background Task Queue')}</h1>
        <div class="row-actions gap-xs">
          ${finishedCount ? `<button type="button" id="tasks-clear-finished-btn" class="btn btn-sm">${L(`清除已完成（${finishedCount}）`, `Clear Finished (${finishedCount})`)}</button>` : ''}
          <button type="button" id="tasks-refresh-btn" class="icon-btn icon-btn-outline" title="${esc(L('刷新任务列表', 'Refresh Tasks'))}" aria-label="${esc(L('刷新', 'Refresh'))}">${ICONS.refresh}</button>
        </div>
      </div>
      <div id="tasks-list-wrap">
        ${list.length ? list.map((t, idx) => {
          const st = taskStatusMeta(t.status);
          const pct = t.total > 0 ? Math.min(100, Math.round(((t.done || 0) / t.total) * 100)) : 0;
          const dur = formatTaskDuration(t.createdAt, t.finishedAt);
          const logsText = (t.logs || []).map((l) => l.message).join('\n');
          const defaultOpen = t.status === 'running' || idx === 0 || openDetails.has(t.id);
          return `
            <div class="section-card">
              <div class="section-card-head">
                <div style="min-width:0;flex:1">
                  <strong>${esc(t.title)}</strong>
                  <div class="track-sub">
                    ${L('开始于 ', 'Started ')}${esc(formatDateTime(t.createdAt))}${t.finishedAt ? `${L(' · 结束于 ', ' · Finished ')}${esc(formatDateTime(t.finishedAt))}` : ''}${dur ? ` · ${L('耗时 ', 'Duration ')}${esc(dur)}` : ''}
                  </div>
                  ${t.status === 'running' && t.currentItem ? `<div class="track-sub" style="color:var(--accent-strong);margin-top:2px">${L('正在处理：', 'Processing: ')}${esc(t.currentItem)}</div>` : ''}
                </div>
                <div class="row-actions gap-xs flex-wrap">
                  <span class="source-pill ${st.cls}">${esc(st.label)} · ${t.done || 0}/${t.total || '?'}</span>
                  ${t.succeeded ? `<span class="source-pill ok">${L(`成功 ${t.succeeded}`, `OK ${t.succeeded}`)}</span>` : ''}
                  ${t.skipped ? `<span class="source-pill">${L(`跳过 ${t.skipped}`, `Skip ${t.skipped}`)}</span>` : ''}
                  ${t.failed ? `<span class="source-pill warn">${L(`失败 ${t.failed}`, `Fail ${t.failed}`)}</span>` : ''}
                  ${logsText ? `<button type="button" class="btn btn-sm copy-task-log-btn" data-id="${esc(t.id)}">${L('复制日志', 'Copy Log')}</button>` : ''}
                  ${t.status === 'running'
                    ? `<button type="button" class="btn btn-danger btn-sm cancel-task-btn" data-id="${esc(t.id)}">${L('取消', 'Cancel')}</button>`
                    : `<button type="button" class="btn btn-sm remove-task-btn" data-id="${esc(t.id)}" title="${esc(L('移除记录', 'Remove'))}">${L('移除', 'Remove')}</button>`}
                </div>
              </div>
              ${t.status === 'running' ? `<div class="task-dock-track" style="margin-bottom:10px;height:5px"><div class="task-dock-fill" style="width:${pct || 25}%"></div></div>` : ''}
              ${t.error ? `<div class="form-error" style="margin-bottom:8px">${esc(t.error)}</div>` : ''}
              ${t.logs?.length ? `
                <details data-task-details="${esc(t.id)}" ${defaultOpen ? 'open' : ''}>
                  <summary class="track-sub" style="cursor:pointer;user-select:none;margin-bottom:6px">${L(`执行日志（${t.logs.length} 条）`, `Execution Logs (${t.logs.length})`)}</summary>
                  <div class="log-box" data-task-log="${esc(t.id)}">${esc(logsText)}</div>
                </details>
              ` : `<div class="track-sub">${L('暂无日志输出。', 'No log output yet.')}</div>`}
            </div>`;
        }).join('') : `<div class="empty-state">${L('当前实例暂无后台任务记录。', 'No background tasks for this instance yet.')}</div>`}
      </div>
    `;

    document.querySelectorAll('.log-box[data-task-log]').forEach((el) => {
      const prev = scrollState.get(el.dataset.taskLog);
      if (prev) el.scrollTop = prev.atBottom ? el.scrollHeight : prev.scrollTop;
    });

    document.getElementById('tasks-refresh-btn')?.addEventListener('click', (e) => withSpin(e.currentTarget, () => showTasksView()));
    document.getElementById('tasks-clear-finished-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/tasks', { method: 'DELETE' });
        toast(L('已清除全部已结束任务记录。', 'Cleared all finished tasks.'));
        await showTasksView();
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
    main.querySelectorAll('.copy-task-log-btn').forEach((btn) => btn.addEventListener('click', async () => {
      const task = list.find((x) => x.id === btn.dataset.id);
      if (!task?.logs?.length) return;
      try {
        await navigator.clipboard.writeText(task.logs.map((l) => l.message).join('\n'));
        toast(L('任务日志已复制到剪贴板。', 'Task logs copied to clipboard.'));
      } catch {
        toast(L('复制失败。', 'Copy failed.'), 'error');
      }
    }));
    main.querySelectorAll('.remove-task-btn').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api(`/api/tasks/${btn.dataset.id}`, { method: 'DELETE' });
        await showTasksView();
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    }));
    main.querySelectorAll('.cancel-task-btn').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/tasks/${btn.dataset.id}/cancel`, { method: 'POST' });
      toast(L('已请求取消任务。', 'Task cancellation requested.'));
      showTasksView();
      app.refreshTasks();
    }));
  }

  async function showTasksView() {
    const res = await api('/api/tasks');
    renderTasksList(res.tasks || [], { force: true });
  }

  return {
    reset() {
      draftByInst.clear();
      lastTasksSig = '';
      editingCfId = null;
    },
    showSettings: renderSettings,
    showTasks: showTasksView,
    syncTasks: (list) => renderTasksList(list, { force: false }),
  };
}
