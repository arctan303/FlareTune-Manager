import { api, confirmDialog, esc, formatDateTime, taskStatusMeta, toast } from './api.js';
import { L, getLang } from './i18n.js';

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
                  <button type="button" class="btn btn-sm cf-edit-btn" data-id="${esc(c.id)}">${L('编辑', 'Edit')}</button>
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

  function renderAiTab(panel, ai) {
    const provider = ai.provider || 'openai';
    const presets = {
      openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
      ollama: { baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' },
    };
    panel.innerHTML = `
      <div class="settings-page-head">
        <h1>${L('本机 AI 服务', 'Local AI Service')}</h1>
        <span class="source-pill ${ai.model && (provider === 'ollama' || ai.savedApiKey) ? 'ok' : ''}">${ai.model && (provider === 'ollama' || ai.savedApiKey) ? L('已就绪', 'Ready') : L('未配置', 'Not configured')}</span>
      </div>
      <section class="settings-group">
        <form id="ai-config-form" class="form-stack">
          <label class="field">
            <span>${L('服务类型', 'Provider')}</span>
            <select name="provider" id="ai-provider-sel">
              <option value="openai" ${provider === 'openai' ? 'selected' : ''}>${L('OpenAI 兼容接口（OpenAI / DeepSeek / SiliconFlow / 中转）', 'OpenAI-Compatible API (OpenAI / DeepSeek / SiliconFlow / Proxy)')}</option>
              <option value="gemini" ${provider === 'gemini' ? 'selected' : ''}>Google Gemini API</option>
              <option value="ollama" ${provider === 'ollama' ? 'selected' : ''}>${L('本地 Ollama（免 Key、零费用）', 'Local Ollama (no key, free)')}</option>
            </select>
          </label>
          <div class="form-row-2">
            <label class="field">
              <span>${L('接口地址（Base URL）', 'Base URL')}</span>
              <input name="baseUrl" id="ai-base-url" value="${esc(ai.baseUrl || presets[provider].baseUrl)}" required />
            </label>
            <label class="field">
              <span>${L('模型名称', 'Model Name')}</span>
              <input name="model" id="ai-model-input" value="${esc(ai.model || presets[provider].model)}" placeholder="${esc(L('例如 gpt-4o-mini / deepseek-chat / gemini-2.5-flash', 'e.g. gpt-4o-mini / deepseek-chat / gemini-2.5-flash'))}" required />
            </label>
          </div>
          <label class="field">
            <span>${L(`API Key（${provider === 'ollama' ? 'Ollama 本地无需填写' : (ai.savedApiKey ? '已安全保存至本机钥匙串，留空不改' : '必填')}）`, `API Key (${provider === 'ollama' ? 'not needed for local Ollama' : (ai.savedApiKey ? 'saved in system keychain, leave blank to keep' : 'required')})`)}</span>
            <input name="apiKey" id="ai-key-input" type="password" placeholder="${esc(provider === 'ollama' ? L('本地 Ollama 可留空', 'Optional for local Ollama') : L('输入 API Key', 'Enter API Key'))}" />
          </label>
          <div class="track-sub">${L('请求由本机直发，不经 Worker，用于批量语种打标与歌词翻译，多实例共用。', 'Sent directly from your computer (bypassing Worker limits) for batch language tagging and lyrics translation, shared across instances.')}</div>
          <div class="form-actions flex-between flex-wrap">
            <button type="button" id="ai-test-btn" class="btn btn-sm">${L('测试 AI 连通性', 'Test Connection')}</button>
            <button type="submit" class="btn btn-primary">${L('保存 AI 配置', 'Save AI Settings')}</button>
          </div>
          <div id="ai-test-box" class="hidden"></div>
        </form>
      </section>
    `;

    const provSel = document.getElementById('ai-provider-sel');
    const urlInput = document.getElementById('ai-base-url');
    const modelInput = document.getElementById('ai-model-input');
    provSel?.addEventListener('change', () => {
      const p = presets[provSel.value];
      if (p) {
        if (urlInput) urlInput.value = p.baseUrl;
        if (modelInput) modelInput.value = p.model;
      }
    });

    document.getElementById('ai-test-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const box = document.getElementById('ai-test-box');
      const fd = new FormData(document.getElementById('ai-config-form'));
      btn.disabled = true;
      btn.textContent = L('测试中…', 'Testing…');
      try {
        const res = await api('/api/ai/test', {
          method: 'POST',
          body: {
            provider: fd.get('provider'),
            baseUrl: fd.get('baseUrl'),
            model: fd.get('model'),
            apiKey: String(fd.get('apiKey') || '').trim() || undefined,
          },
        });
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `<div class="readonly-box" style="color:var(--success)">${L('✅ 连通性正常，模型回复：', '✅ Connection OK. Model reply: ')}<code>${esc(res.reply)}</code></div>`;
        }
        toast(L('本机 AI 连通性测试通过！', 'Local AI connection test passed!'));
      } catch (err) {
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">❌ ${esc(err.message)}</div>`;
        }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('测试 AI 连通性', 'Test Connection');
      }
    });

    document.getElementById('ai-config-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await api('/api/ai/config', {
          method: 'POST',
          body: {
            provider: fd.get('provider'),
            baseUrl: fd.get('baseUrl'),
            model: fd.get('model'),
            apiKey: String(fd.get('apiKey') || '').trim() || undefined,
          },
        });
        toast(L('本机 AI 服务配置已保存。', 'Local AI settings saved.'));
        await app.refreshState();
        renderSettings('ai');
      } catch (err) { toast(err.message, 'error'); }
    });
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
    return `${getLang()}|` + list.map((t) => `${t.id}:${t.status}:${t.done}/${t.total}:${t.logs?.length || 0}:${t.error || ''}`).join('|');
  }

  function renderTasksList(list, { force = false } = {}) {
    const main = document.getElementById('main-content');
    const sig = tasksSignature(list);
    if (!force && sig === lastTasksSig && document.getElementById('tasks-list-wrap')) return;
    lastTasksSig = sig;

    // Preserve scroll positions of existing log boxes so polling never interrupts reading
    const scrollState = new Map();
    document.querySelectorAll('.log-box[data-task-log]').forEach((el) => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
      scrollState.set(el.dataset.taskLog, { scrollTop: el.scrollTop, atBottom });
    });

    main.innerHTML = `
      <div class="page-header">
        <h1>${L('后台任务队列', 'Background Task Queue')}</h1>
        <button type="button" id="tasks-refresh-btn" class="btn btn-sm">${L('刷新', 'Refresh')}</button>
      </div>
      <div id="tasks-list-wrap">
        ${list.length ? list.map((t) => {
          const st = taskStatusMeta(t.status);
          const pct = t.total > 0 ? Math.min(100, Math.round(((t.done || 0) / t.total) * 100)) : 0;
          return `
            <div class="section-card">
              <div class="section-card-head">
                <div>
                  <strong>${esc(t.title)}</strong>
                  <div class="track-sub">${L('开始于 ', 'Started ')}${esc(formatDateTime(t.createdAt))}${t.finishedAt ? `${L(' · 结束于 ', ' · Finished ')}${esc(formatDateTime(t.finishedAt))}` : ''}</div>
                </div>
                <div class="row-actions">
                  <span class="source-pill ${st.cls}">${esc(st.label)} · ${t.done || 0}/${t.total || '?'}</span>
                  ${t.status === 'running' ? `<button type="button" class="btn btn-danger btn-sm cancel-task-btn" data-id="${esc(t.id)}">${L('取消', 'Cancel')}</button>` : ''}
                </div>
              </div>
              ${t.status === 'running' ? `<div class="task-dock-track" style="margin-bottom:10px;height:5px"><div class="task-dock-fill" style="width:${pct || 25}%"></div></div>` : ''}
              ${t.error ? `<div class="form-error" style="margin-bottom:8px">${esc(t.error)}</div>` : ''}
              ${t.logs?.length ? `<div class="log-box" data-task-log="${esc(t.id)}">${esc(t.logs.map((l) => l.message).join('\n'))}</div>` : `<div class="track-sub">${L('暂无日志输出。', 'No log output yet.')}</div>`}
            </div>`;
        }).join('') : `<div class="empty-state">${L('当前实例暂无后台任务记录。', 'No background tasks for this instance yet.')}</div>`}
      </div>
    `;

    document.querySelectorAll('.log-box[data-task-log]').forEach((el) => {
      const prev = scrollState.get(el.dataset.taskLog);
      if (prev) el.scrollTop = prev.atBottom ? el.scrollHeight : prev.scrollTop;
    });

    document.getElementById('tasks-refresh-btn')?.addEventListener('click', () => showTasksView());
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
