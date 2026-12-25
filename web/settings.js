import { api, esc, formatDateTime, taskStatusMeta, toast } from './api.js';

const DOCS_DEPLOY = 'https://flaretune.arcinks.com/docs/deployment/';
const CF_TOKENS_URL = 'https://dash.cloudflare.com/profile/api-tokens';
const CF_DASH_URL = 'https://dash.cloudflare.com/';

function bindCopyButtons(root) {
  root.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      toast('已复制到剪贴板。');
    } catch {
      toast('复制失败，请手动选中复制。', 'error');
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
    app.setHash(`settings/${tab}`);
    const main = document.getElementById('main-content');
    const state = app.getState();
    const inst = state.activeInstance;
    const cfProfiles = state.cfProfiles || [];
    const linkedCf = cfProfiles.find((c) => c.id === inst?.cfProfileId) || null;

    main.innerHTML = `
      <div class="page-header">
        <h1>设置</h1>
      </div>
      <div class="page-tabs" role="tablist">
        <button type="button" class="page-tab ${tab === 'current' ? 'active' : ''}" data-stab="current">当前实例与密钥</button>
        <button type="button" class="page-tab ${tab === 'cf' ? 'active' : ''}" data-stab="cf">Cloudflare 凭据池</button>
        <button type="button" class="page-tab ${tab === 'ai' ? 'active' : ''}" data-stab="ai">本机 AI 服务</button>
        <button type="button" class="page-tab ${tab === 'instances' ? 'active' : ''}" data-stab="instances">多实例管理</button>
        <button type="button" class="page-tab ${tab === 'local' ? 'active' : ''}" data-stab="local">本机与外观</button>
      </div>
      <div id="settings-panel"></div>
    `;

    main.querySelectorAll('[data-stab]').forEach((btn) => btn.addEventListener('click', () => renderSettings(btn.dataset.stab)));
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
      panel.innerHTML = '<div class="empty-state">当前未连接实例。</div>';
      return;
    }
    const draft = draftByInst.get(inst.id) || {};
    const val = (k, fallback = '') => (draft[k] !== undefined ? draft[k] : (inst[k] ?? fallback));
    const activeCfId = val('cfProfileId', '');
    const activeCf = cfProfiles.find((c) => c.id === activeCfId) || linkedCf;

    const cfOpts = ['<option value="">不关联 Cloudflare 档案</option>', ...cfProfiles.map(
      (c) => `<option value="${esc(c.id)}" ${activeCfId === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.accountId.slice(0, 8))}...)</option>`,
    )].join('');
    const state = app.getState();
    const workerDashUrl = activeCf?.accountId
      ? `https://dash.cloudflare.com/${activeCf.accountId}/workers-and-pages`
      : CF_DASH_URL;
    const cliPwd = `npx flaretune-manager secret set "${inst.name}" --password`;
    const cliSetup = `npx flaretune-manager secret set "${inst.name}" --setup-secret`;

    panel.innerHTML = `
      <div class="settings-grid">
        <div class="section-card">
          <div class="section-card-head">
            <h2>实例凭据与资源绑定（L1 / L2 / L3）</h2>
            <div class="row-actions" style="gap:6px">
              <span class="source-pill ${state.loggedIn ? 'ok' : 'warn'}">${state.loggedIn ? 'L1 管理员已登录' : '运维直连模式'}</span>
              ${!state.loggedIn ? '<button type="button" id="set-quick-login-btn" class="btn btn-sm">登录管理员</button>' : ''}
            </div>
          </div>
          <form id="cur-inst-form" class="form-stack">
            <div class="form-row-2">
              <label class="field"><span>实例名称</span><input name="name" value="${esc(val('name'))}" required /></label>
              <label class="field"><span>L1 管理员账号（运维直连可留空）</span><input name="username" value="${esc(val('username'))}" /></label>
            </div>
            <label class="field"><span>实例地址</span><input name="baseUrl" type="url" value="${esc(val('baseUrl'))}" required /></label>
            <div class="form-row-2">
              <label class="field">
                <span>L1 管理员密码（${inst.savedPassword ? '已保存，留空不改' : '未保存'}）</span>
                <input name="password" type="password" placeholder="留空保持当前密码" />
              </label>
              <label class="field">
                <span>L2 升级/初始化密钥 SETUP_SECRET（${inst.savedSetupSecret ? '已保存，留空不改' : '未保存'}）</span>
                <input name="setupSecret" type="password" placeholder="对应 Worker Secret SETUP_SECRET" />
              </label>
            </div>
            ${inst.savedSetupSecret ? `
              <div class="row-actions" style="justify-content:flex-end;margin-top:-4px">
                <button type="button" id="set-clear-setup-btn" class="btn btn-sm">清除已保存的 SETUP_SECRET</button>
              </div>
            ` : ''}
            <label class="field">
              <span>L3 关联 Cloudflare 凭据档案（用于备份 / 一键升级 / 回滚 / 巡检）</span>
              <select name="cfProfileId" id="set-cf-select">${cfOpts}</select>
            </label>
            <div class="form-row-2">
              <label class="field">
                <span>从 Cloudflare 选择 Worker（选中自动读取 D1/R2）</span>
                <select id="set-worker-picker" ${activeCf?.savedApiToken ? '' : 'disabled'}>
                  <option value="">${activeCf?.savedApiToken ? '正在加载 Worker 列表…' : '请先选择已配置 Token 的 CF 档案'}</option>
                </select>
              </label>
              <label class="field">
                <span>Worker 名称（可选择或手动填写）</span>
                <input name="workerName" id="set-worker-input" value="${esc(val('workerName'))}" placeholder="例如 tune 或 tune-dev" />
              </label>
            </div>
            <div class="form-row-2">
              <label class="field">
                <span>D1 Database ID（可下拉选择或手填）</span>
                <input name="d1DatabaseId" id="set-d1-input" list="set-d1-datalist" value="${esc(val('d1DatabaseId'))}" placeholder="选定 Worker 自动读取，或点右侧箭头选择" />
                <datalist id="set-d1-datalist"></datalist>
              </label>
              <label class="field">
                <span>R2 Bucket 名称（可下拉选择或手填）</span>
                <input name="r2Bucket" id="set-r2-input" list="set-r2-datalist" value="${esc(val('r2Bucket'))}" placeholder="选定 Worker 自动读取，或点右侧箭头选择" />
                <datalist id="set-r2-datalist"></datalist>
              </label>
            </div>
            <div class="form-row-2">
              <label class="field"><span>R2 媒体前缀</span><input name="r2Prefix" id="set-prefix-input" value="${esc(val('r2Prefix', 'media'))}" /></label>
              <div></div>
            </div>
            <div class="form-actions" style="justify-content:space-between;flex-wrap:wrap">
              <button type="button" id="set-discover-btn" class="btn btn-sm" ${activeCf?.savedApiToken ? '' : 'disabled'}>重新读取 D1 / R2 绑定</button>
              <button type="submit" id="set-save-inst-btn" class="btn btn-primary">保存配置</button>
            </div>
          </form>
        </div>

        <div>
          <div class="guide-card">
            <h3>三层凭据说明（对应左下角 3 个状态点）</h3>
            <ol class="guide-steps">
              <li><strong>L1 管理员账号</strong>：解锁全量曲库（歌曲 / 歌手 / 专辑 / 总歌手 / 歌词）、批量入库与响度补算。</li>
              <li><strong>L2 <code>SETUP_SECRET</code></strong>：对应 Cloudflare Worker 的 <code>SETUP_SECRET</code> Secret，用于在一键升级向导中驱动服务端跨代数据库迁移（站点处于 <code>upgrade_required</code> / <code>503</code> 时无需 L1 登录即可使用）。</li>
              <li><strong>L3 Cloudflare 凭据档案</strong>：解锁 D1 强制备份、老歌手写真 R2 无损搬迁、预构建包部署、Worker 一键回滚与存储巡检；同账号多实例可共享同一条 CF 档案。</li>
            </ol>
            <div class="guide-links">
              <a class="btn btn-sm" href="${esc(workerDashUrl)}" target="_blank" rel="noreferrer">打开 CF Workers 控制台 ↗</a>
              <a class="btn btn-sm" href="${DOCS_DEPLOY}" target="_blank" rel="noreferrer">查看官网部署文档 ↗</a>
            </div>
          </div>

          <div class="guide-card">
            <h3>命令行安全写入密钥</h3>
            <div class="track-sub">默认隐藏输入或通过管道加 <code>--stdin</code>，不留终端历史明文：</div>
            <div class="code-copy-row"><code>${esc(cliPwd)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliPwd)}">复制</button></div>
            <div class="code-copy-row"><code>${esc(cliSetup)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliSetup)}">复制</button></div>
          </div>
        </div>
      </div>
    `;
    bindCopyButtons(panel);
    document.getElementById('set-quick-login-btn')?.addEventListener('click', () => app.openQuickAdminLogin?.());
    document.getElementById('set-clear-setup-btn')?.addEventListener('click', async () => {
      if (!confirm('确定清除本地保存的 L2 SETUP_SECRET？')) return;
      try {
        await api('/api/instances', { method: 'POST', body: { id: inst.id, clearSetupSecret: true } });
        toast('已清除本地保存的 SETUP_SECRET。');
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
      if (discoverBtn) { discoverBtn.disabled = true; discoverBtn.textContent = '读取绑定中…'; }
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
          ? `已读取「${workerName}」绑定（未绑定 ${missing.join('/')}，可下拉选择或手填），别忘了点击「保存配置」。`
          : `已自动读取「${workerName}」绑定（D1 + R2），请点击「保存配置」生效。`);
        if (persist) await app.refreshState();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        if (discoverBtn) {
          discoverBtn.disabled = !selectedCfProfile()?.savedApiToken;
          discoverBtn.textContent = '重新读取 D1 / R2 绑定';
        }
      }
    }

    async function loadWorkersForSelectedCf() {
      const cf = selectedCfProfile();
      if (!workerPicker) return;
      if (!cf?.savedApiToken) {
        workerPicker.disabled = true;
        workerPicker.innerHTML = '<option value="">请先选择已配置 API Token 的 CF 档案</option>';
        if (discoverBtn) discoverBtn.disabled = true;
        return;
      }
      if (discoverBtn) discoverBtn.disabled = false;
      workerPicker.disabled = true;
      workerPicker.innerHTML = '<option value="">正在获取 Cloudflare Worker 列表…</option>';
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
          `<option value="">${workers.length ? `请选择 Worker（共 ${workers.length} 个）` : (res.errors?.workers ? `获取失败：${res.errors.workers}` : '该账号下暂无 Worker，可手动输入')}</option>`,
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
        workerPicker.innerHTML = `<option value="">获取失败：${esc(err.message)}</option>`;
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
        toast('当前实例配置已保存。');
        await app.refreshState();
        renderSettings('current');
      } catch (err) { toast(err.message, 'error'); }
    });

    discoverBtn?.addEventListener('click', async () => {
      const workerName = workerInput?.value?.trim() || inst.workerName || '';
      if (!workerName) return toast('请先选择或填写 Worker 名称。', 'error');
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
      : 'npx flaretune-manager cf set "<CF档案名>" --api-token';

    panel.innerHTML = `
      <div class="settings-grid">
        <div>
          <div class="section-card">
            <div class="section-card-head">
              <h2>已保存的 Cloudflare 凭据档案</h2>
              ${editing ? '<button type="button" id="cf-new-btn" class="btn btn-sm">新建档案</button>' : ''}
            </div>
            ${cfProfiles.length ? cfProfiles.map((c) => {
              const bound = instances.filter((i) => i.cfProfileId === c.id).map((i) => i.name);
              return `
                <div class="sub-item-card">
                  <div class="section-card-head" style="margin-bottom:4px">
                    <strong>${esc(c.name)}</strong>
                    <div class="row-actions" style="gap:6px">
                      <button type="button" class="btn btn-sm cf-test-btn" data-id="${esc(c.id)}" ${c.savedApiToken ? '' : 'disabled'}>测试权限</button>
                      <button type="button" class="btn btn-sm cf-edit-btn" data-id="${esc(c.id)}">编辑</button>
                      <button type="button" class="btn btn-danger btn-sm cf-del-btn" data-id="${esc(c.id)}">删除</button>
                    </div>
                  </div>
                  <div class="track-sub">
                    Account ID: <code>${esc(c.accountId)}</code> ·
                    API Token: ${c.savedApiToken ? '已保存' : '未配置'} ·
                    R2 S3: ${c.savedR2AccessKey && c.savedR2SecretKey ? '已保存' : '未配置'} ·
                    复用实例：${esc(bound.join('、') || '暂无')}
                  </div>
                  <div class="cf-test-result hidden" data-test-result="${esc(c.id)}" style="margin-top:8px"></div>
                </div>`;
            }).join('') : '<div class="empty-state" style="padding:20px">尚无 Cloudflare 档案，请在下方添加。同一 CF 账户的多个实例只需建一条档案即可复用。</div>'}
          </div>

          <div class="section-card">
            <div class="section-card-head"><h3>${editing ? `编辑档案：${esc(editing.name)}` : '新增 Cloudflare 凭据档案'}</h3></div>
            <form id="cf-save-form" class="form-stack">
              <div class="form-row-2">
                <label class="field"><span>档案名称</span><input name="name" value="${esc(editing?.name || '')}" placeholder="例如：主 Cloudflare 账号" required /></label>
                <label class="field"><span>Account ID（32 位十六进制）</span><input name="accountId" value="${esc(editing?.accountId || '')}" required /></label>
              </div>
              <label class="field">
                <span>Cloudflare API Token（${editing?.savedApiToken ? '已保存，留空不改' : '必填'}）</span>
                <input name="apiToken" type="password" ${editing?.savedApiToken ? '' : 'required'} placeholder="具备 Workers / D1 / R2 编辑权限" />
              </label>
              <div class="form-row-2">
                <label class="field">
                  <span>R2 S3 Access Key ID（可选，>100MB 直传）</span>
                  <input name="r2AccessKeyId" placeholder="${editing?.savedR2AccessKey ? '已保存，留空不改' : '可选'}" />
                </label>
                <label class="field">
                  <span>R2 S3 Secret Access Key（可选）</span>
                  <input name="r2SecretAccessKey" type="password" placeholder="${editing?.savedR2SecretKey ? '已保存，留空不改' : '可选'}" />
                </label>
              </div>
              ${canAutoLink ? `
              <label class="check-row">
                <input type="checkbox" name="autoLinkCurrent" checked />
                <span>保存后自动关联到当前站点「${esc(activeInst.name)}」并尝试读取绑定</span>
              </label>` : ''}
              <div class="form-actions" style="justify-content:space-between">
                <button type="button" id="cf-form-test-btn" class="btn btn-sm">测试当前 Token 权限</button>
                <button type="submit" class="btn btn-primary">${editing ? '更新 CF 档案' : '保存新档案'}</button>
              </div>
              <div id="cf-form-test-result" class="hidden"></div>
            </form>
          </div>
        </div>

        <div>
          <div class="guide-card">
            <h3>一键创建 Cloudflare API Token</h3>
            <ol class="guide-steps">
              <li>点击下方直达链接 → 选择 <strong>Create Custom Token</strong>。</li>
              <li>添加以下 3 条最小权限：
                <div><code>Account · Workers Scripts · Edit</code></div>
                <div><code>Account · D1 · Edit</code></div>
                <div><code>Account · Workers R2 Storage · Edit</code></div>
              </li>
              <li>Account ID 可在 Cloudflare 控制台网址 <code>dash.cloudflare.com/&lt;32位ID&gt;/...</code> 中直接复制。</li>
            </ol>
            <div class="guide-links">
              <a class="btn btn-primary btn-sm" href="${CF_TOKENS_URL}" target="_blank" rel="noreferrer">一键前往创建 API Token ↗</a>
              <a class="btn btn-sm" href="${DOCS_DEPLOY}" target="_blank" rel="noreferrer">官网部署文档 ↗</a>
            </div>
          </div>

          <div class="guide-card">
            <h3>可选：创建 R2 S3 密钥（单文件 &gt;100MB 直传）</h3>
            <ol class="guide-steps">
              <li>前往 R2 API Tokens 页面，选择 <strong>Create API Token</strong>。</li>
              <li>权限选 <strong>Object Read &amp; Write</strong>，作用范围限定为你的媒体 R2 桶。</li>
              <li>复制生成的 Access Key ID 与 Secret Access Key 填入左侧即可。</li>
            </ol>
            <div class="guide-links">
              <a class="btn btn-sm" href="${esc(r2TokenUrl)}" target="_blank" rel="noreferrer">前往创建 R2 S3 Token ↗</a>
            </div>
          </div>

          <div class="guide-card">
            <h3>命令行轮换 Token</h3>
            <div class="code-copy-row"><code>${esc(cliToken)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliToken)}">复制</button></div>
          </div>
        </div>
      </div>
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
      btn.textContent = '检测中…';
      try {
        const res = await api('/api/ops/cf/test-permissions', { method: 'POST', body: { cfProfileId: id } });
        renderPermResult(box, res);
        toast(res.ok ? '核心权限（Workers / D1 / R2）全部通过！' : '部分权限缺失，请查看下方检测结果。', res.ok ? 'info' : 'error');
      } catch (err) {
        if (box) { box.classList.remove('hidden'); box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">${esc(err.message)}</div>`; }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '测试权限';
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
      if (!body) return toast('请先填写 Account ID 和 API Token 再测试。', 'error');
      btn.disabled = true;
      btn.textContent = '检测中…';
      try {
        const res = await api('/api/ops/cf/test-permissions', { method: 'POST', body });
        renderPermResult(box, res);
        toast(res.ok ? '核心权限（Workers / D1 / R2）全部通过！' : '部分权限缺失，请查看下方检测结果。', res.ok ? 'info' : 'error');
      } catch (err) {
        if (box) { box.classList.remove('hidden'); box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">${esc(err.message)}</div>`; }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '测试当前 Token 权限';
      }
    });

    document.getElementById('cf-new-btn')?.addEventListener('click', () => { editingCfId = null; renderSettings('cf'); });
    panel.querySelectorAll('.cf-edit-btn').forEach((btn) => btn.addEventListener('click', () => {
      editingCfId = btn.dataset.id;
      renderSettings('cf');
    }));
    panel.querySelectorAll('.cf-del-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('确定删除该 Cloudflare 凭据档案？关联实例将自动解除引用。')) return;
      await api(`/api/cf-profiles/${btn.dataset.id}`, { method: 'DELETE' });
      if (editingCfId === btn.dataset.id) editingCfId = null;
      toast('已删除 Cloudflare 凭据档案。');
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
            linkedMsg = '并已自动关联到当前站点';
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
                linkedMsg = `并已自动关联站点且读取「${guessed}」绑定`;
              }
            } catch { /* binding discovery is best-effort */ }
          } catch { /* keep saved CF profile even if auto-link fails */ }
        }
        toast(editing ? 'CF 档案已更新。' : `CF 档案已保存${linkedMsg}。`);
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
      <div class="settings-grid">
        <div class="section-card">
          <div class="section-card-head">
            <h2>本机 AI 服务配置</h2>
            <span class="source-pill ${ai.model && (provider === 'ollama' || ai.savedApiKey) ? 'ok' : ''}">${ai.model && (provider === 'ollama' || ai.savedApiKey) ? '已就绪' : '未配置'}</span>
          </div>
          <form id="ai-config-form" class="form-stack">
            <label class="field">
              <span>服务类型</span>
              <select name="provider" id="ai-provider-sel">
                <option value="openai" ${provider === 'openai' ? 'selected' : ''}>OpenAI 兼容接口（OpenAI / DeepSeek / SiliconFlow / 中转）</option>
                <option value="gemini" ${provider === 'gemini' ? 'selected' : ''}>Google Gemini API</option>
                <option value="ollama" ${provider === 'ollama' ? 'selected' : ''}>本地 Ollama（免 Key、零费用）</option>
              </select>
            </label>
            <label class="field">
              <span>接口地址（Base URL）</span>
              <input name="baseUrl" id="ai-base-url" value="${esc(ai.baseUrl || presets[provider].baseUrl)}" required />
            </label>
            <label class="field">
              <span>模型名称</span>
              <input name="model" id="ai-model-input" value="${esc(ai.model || presets[provider].model)}" placeholder="例如 gpt-4o-mini / deepseek-chat / gemini-2.5-flash / qwen2.5:7b" required />
            </label>
            <label class="field">
              <span>API Key（${provider === 'ollama' ? 'Ollama 本地无需填写' : (ai.savedApiKey ? '已安全保存至本机钥匙串，留空不改' : '必填')}）</span>
              <input name="apiKey" id="ai-key-input" type="password" placeholder="${provider === 'ollama' ? '本地 Ollama 可留空' : '输入 API Key'}" />
            </label>
            <div class="form-actions" style="justify-content:space-between;flex-wrap:wrap">
              <button type="button" id="ai-test-btn" class="btn btn-sm">测试 AI 连通性</button>
              <button type="submit" class="btn btn-primary">保存 AI 配置</button>
            </div>
            <div id="ai-test-box" class="hidden"></div>
          </form>
        </div>

        <div>
          <div class="guide-card">
            <h3>本机 AI 能力说明</h3>
            <ol class="guide-steps">
              <li>所有请求均由本机 Manager 直接发出，<strong>不经过 Cloudflare Worker</strong>，无 30 秒超时与 CPU 限制，多实例共用同一份配置。</li>
              <li><strong>AI 批量判语种</strong>：在「曲库管理」或「批量入库」勾选歌曲点击「AI 判语种」，一次最多批量分析 20 首并先预览再写入。</li>
              <li><strong>歌词本机 AI 翻译</strong>：在「曲库管理 → 歌词」批量刮削或单曲工作台里，自动调用本机 AI 翻译外语歌词并发布回实例。</li>
            </ol>
          </div>
        </div>
      </div>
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
      btn.textContent = '测试中…';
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
          box.innerHTML = `<div class="readonly-box" style="color:var(--success)">✅ 连通性正常，模型回复：<code>${esc(res.reply)}</code></div>`;
        }
        toast('本机 AI 连通性测试通过！');
      } catch (err) {
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `<div class="readonly-box" style="color:var(--danger)">❌ ${esc(err.message)}</div>`;
        }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '测试 AI 连通性';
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
        toast('本机 AI 服务配置已保存。');
        await app.refreshState();
        renderSettings('ai');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderInstancesTab(panel, instances, cfProfiles, activeInst) {
    const cfMap = new Map(cfProfiles.map((c) => [c.id, c]));
    const cfOpts = ['<option value="">暂不关联 Cloudflare 档案</option>', ...cfProfiles.map(
      (c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`,
    )].join('');

    panel.innerHTML = `
      <div class="settings-grid">
        <div class="section-card">
          <div class="section-card-head"><h2>已保存实例（${instances.length}）</h2></div>
          ${instances.map((inst) => {
            const isCurrent = activeInst?.id === inst.id;
            const cf = inst.cfProfileId ? cfMap.get(inst.cfProfileId) : null;
            return `
              <div class="sub-item-card">
                <div class="section-card-head" style="margin-bottom:4px">
                  <strong>${esc(inst.name)} ${isCurrent ? '<span class="source-pill ok">当前</span>' : ''}</strong>
                  <div class="row-actions" style="gap:6px">
                    ${!isCurrent ? `<button type="button" class="btn btn-sm inst-ops-btn" data-id="${esc(inst.id)}">运维直连</button>` : ''}
                    ${!isCurrent ? `<button type="button" class="btn btn-primary btn-sm inst-switch-btn" data-id="${esc(inst.id)}">切换连接</button>` : ''}
                    ${!isCurrent ? `<button type="button" class="btn btn-danger btn-sm inst-del-btn" data-id="${esc(inst.id)}">删除</button>` : ''}
                  </div>
                </div>
                <div class="track-sub">${esc(inst.baseUrl)} · 管理员：${esc(inst.username || '未填')} · L2：${inst.savedSetupSecret ? '已配置' : '未配置'} · CF：${esc(cf?.name || '未关联')}</div>
              </div>`;
          }).join('')}
        </div>

        <div class="section-card">
          <div class="section-card-head"><h3>新增实例档案</h3></div>
          <form id="new-inst-form" class="form-stack">
            <label class="field"><span>实例名称</span><input name="name" placeholder="例如：测试站 / 家庭站" required /></label>
            <label class="field"><span>实例地址</span><input name="baseUrl" type="url" placeholder="https://..." required /></label>
            <label class="field"><span>管理员用户名</span><input name="username" required /></label>
            <label class="field"><span>管理员密码</span><input name="password" type="password" required /></label>
            <label class="field"><span>关联 Cloudflare 档案（可选）</span><select name="cfProfileId">${cfOpts}</select></label>
            <div class="form-actions">
              <button type="submit" class="btn btn-primary">添加实例</button>
            </div>
          </form>
        </div>
      </div>
    `;

    panel.querySelectorAll('.inst-ops-btn').forEach((btn) => btn.addEventListener('click', () => app.connectOps?.({ instanceId: btn.dataset.id }, 'worker')));
    panel.querySelectorAll('.inst-switch-btn').forEach((btn) => btn.addEventListener('click', () => app.switchInstance(btn.dataset.id)));
    panel.querySelectorAll('.inst-del-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('确定删除该实例档案及其本地保存的密钥？')) return;
      await api(`/api/instances/${btn.dataset.id}`, { method: 'DELETE' });
      toast('已删除实例档案。');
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
        toast('实例档案已添加，可随时切换连接。');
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
    const currentTheme = document.documentElement.dataset.theme === 'dark' ? '深色' : '浅色';
    panel.innerHTML = `
      <div class="section-card">
        <div class="section-card-head">
          <h3>界面外观</h3>
          <button type="button" id="local-theme-btn" class="btn btn-sm">切换主题（当前：${currentTheme}）</button>
        </div>
        <div class="track-sub">沿用 FlareTune Web 明暗主题令牌，默认跟随系统外观。</div>
      </div>
      <div class="section-card">
        <div class="section-card-head"><h3>本机环境</h3></div>
        <div class="form-stack">
          <div>FFmpeg 响度引擎：<strong>${ffmpeg.available ? `可用（${esc(ffmpeg.version)}）` : '未检测到（安装 FFmpeg 或设置 FLARETUNE_FFMPEG）'}</strong></div>
          <div>本地 D1 备份目录：<code>${esc(backups.directory || '—')}</code></div>
        </div>
      </div>
    `;
    document.getElementById('local-theme-btn')?.addEventListener('click', () => {
      app.toggleTheme();
      renderSettings('local');
    });
  }

  function tasksSignature(list) {
    return list.map((t) => `${t.id}:${t.status}:${t.done}/${t.total}:${t.logs?.length || 0}:${t.error || ''}`).join('|');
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
        <h1>后台任务队列</h1>
        <button type="button" id="tasks-refresh-btn" class="btn btn-sm">刷新</button>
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
                  <div class="track-sub">开始于 ${esc(formatDateTime(t.createdAt))}${t.finishedAt ? ` · 结束于 ${esc(formatDateTime(t.finishedAt))}` : ''}</div>
                </div>
                <div class="row-actions">
                  <span class="source-pill ${st.cls}">${esc(st.label)} · ${t.done || 0}/${t.total || '?'}</span>
                  ${t.status === 'running' ? `<button type="button" class="btn btn-danger btn-sm cancel-task-btn" data-id="${esc(t.id)}">取消</button>` : ''}
                </div>
              </div>
              ${t.status === 'running' ? `<div class="task-dock-track" style="margin-bottom:10px;height:5px"><div class="task-dock-fill" style="width:${pct || 25}%"></div></div>` : ''}
              ${t.error ? `<div class="form-error" style="margin-bottom:8px">${esc(t.error)}</div>` : ''}
              ${t.logs?.length ? `<div class="log-box" data-task-log="${esc(t.id)}">${esc(t.logs.map((l) => l.message).join('\n'))}</div>` : '<div class="track-sub">暂无日志输出。</div>'}
            </div>`;
        }).join('') : '<div class="empty-state">当前实例暂无后台任务记录。</div>'}
      </div>
    `;

    document.querySelectorAll('.log-box[data-task-log]').forEach((el) => {
      const prev = scrollState.get(el.dataset.taskLog);
      if (prev) el.scrollTop = prev.atBottom ? el.scrollHeight : prev.scrollTop;
    });

    document.getElementById('tasks-refresh-btn')?.addEventListener('click', () => showTasksView());
    main.querySelectorAll('.cancel-task-btn').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/tasks/${btn.dataset.id}/cancel`, { method: 'POST' });
      toast('已请求取消任务。');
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
