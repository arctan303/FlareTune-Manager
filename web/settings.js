import { api, esc, toast } from './api.js';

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

  async function renderSettings(nextTab) {
    if (nextTab) tab = nextTab;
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
        <button type="button" class="page-tab ${tab === 'instances' ? 'active' : ''}" data-stab="instances">多实例管理</button>
        <button type="button" class="page-tab ${tab === 'local' ? 'active' : ''}" data-stab="local">本机与外观</button>
      </div>
      <div id="settings-panel"></div>
    `;

    main.querySelectorAll('[data-stab]').forEach((btn) => btn.addEventListener('click', () => renderSettings(btn.dataset.stab)));
    const panel = document.getElementById('settings-panel');

    if (tab === 'current') renderCurrentTab(panel, inst, cfProfiles, linkedCf);
    else if (tab === 'cf') renderCfTab(panel, cfProfiles, state.instances || []);
    else if (tab === 'instances') renderInstancesTab(panel, state.instances || [], cfProfiles, inst);
    else if (tab === 'local') await renderLocalTab(panel);
  }

  function renderCurrentTab(panel, inst, cfProfiles, linkedCf) {
    if (!inst) {
      panel.innerHTML = '<div class="empty-state">当前未连接实例。</div>';
      return;
    }
    const cfOpts = ['<option value="">不关联 Cloudflare 档案</option>', ...cfProfiles.map(
      (c) => `<option value="${esc(c.id)}" ${inst.cfProfileId === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.accountId.slice(0, 8))}...)</option>`,
    )].join('');
    const workerDashUrl = linkedCf?.accountId
      ? `https://dash.cloudflare.com/${linkedCf.accountId}/workers-and-pages`
      : CF_DASH_URL;
    const cliPwd = `npx flaretune-manager secret set "${inst.name}" --password`;
    const cliSetup = `npx flaretune-manager secret set "${inst.name}" --setup-secret`;

    panel.innerHTML = `
      <div class="settings-grid">
        <div class="section-card">
          <div class="section-card-head">
            <h2>实例凭据与资源绑定</h2>
            <span class="source-pill ok">L1 已连接</span>
          </div>
          <form id="cur-inst-form" class="form-stack">
            <div class="form-row-2">
              <label class="field"><span>实例名称</span><input name="name" value="${esc(inst.name)}" required /></label>
              <label class="field"><span>管理员账号</span><input name="username" value="${esc(inst.username)}" required /></label>
            </div>
            <label class="field"><span>实例地址</span><input name="baseUrl" type="url" value="${esc(inst.baseUrl)}" required /></label>
            <div class="form-row-2">
              <label class="field">
                <span>L1 管理员密码（${inst.savedPassword ? '已保存，留空不改' : '未保存'}）</span>
                <input name="password" type="password" placeholder="留空保持当前密码" />
              </label>
              <label class="field">
                <span>L2 初始化 Key · SETUP_SECRET（${inst.savedSetupSecret ? '已保存，留空不改' : '可选'}）</span>
                <input name="setupSecret" type="password" placeholder="留空保持当前值" />
              </label>
            </div>
            <label class="field">
              <span>L3 关联 Cloudflare 凭据档案</span>
              <select name="cfProfileId">${cfOpts}</select>
            </label>
            <div class="form-row-2">
              <label class="field"><span>Worker 名称</span><input name="workerName" value="${esc(inst.workerName || '')}" placeholder="例如 tune 或 tune-dev" /></label>
              <label class="field"><span>D1 Database ID</span><input name="d1DatabaseId" value="${esc(inst.d1DatabaseId || '')}" placeholder="可点击下方自动发现" /></label>
            </div>
            <div class="form-row-2">
              <label class="field"><span>R2 Bucket 名称</span><input name="r2Bucket" value="${esc(inst.r2Bucket || '')}" /></label>
              <label class="field"><span>R2 媒体前缀</span><input name="r2Prefix" value="${esc(inst.r2Prefix || 'media')}" /></label>
            </div>
            <div class="form-actions" style="justify-content:space-between;flex-wrap:wrap">
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="button" id="set-discover-btn" class="btn btn-sm" ${linkedCf?.savedApiToken ? '' : 'disabled'}>自动发现 CF 绑定</button>
                <button type="button" id="set-verify-l2-btn" class="btn btn-sm">验证 L2 初始化 Key</button>
              </div>
              <button type="submit" class="btn btn-primary">保存配置</button>
            </div>
          </form>
        </div>

        <div>
          <div class="guide-card">
            <h3>如何获取 L2 初始化 Key（SETUP_SECRET）</h3>
            <ol class="guide-steps">
              <li>打开 Cloudflare 控制台进入 <strong>Workers &amp; Pages</strong>，点进对应 Worker。</li>
              <li>在 <strong>Settings → Variables and Secrets</strong> 中确认已绑定 <code>SETUP_SECRET</code>（与部署实例时填入的值相同）。</li>
              <li>用于新实例认领、跨代数据库升级及登录失效时的急救。</li>
            </ol>
            <div class="guide-links">
              <a class="btn btn-sm" href="${esc(workerDashUrl)}" target="_blank" rel="noreferrer">打开 CF Workers 控制台 ↗</a>
              <a class="btn btn-sm" href="${DOCS_DEPLOY}" target="_blank" rel="noreferrer">查看官网部署文档 ↗</a>
            </div>
          </div>

          <div class="guide-card">
            <h3>命令行快捷修改密钥</h3>
            <div class="track-sub">支持交互式隐藏输入或通过管道加 <code>--stdin</code>，不留明文记录：</div>
            <div class="code-copy-row"><code>${esc(cliPwd)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliPwd)}">复制</button></div>
            <div class="code-copy-row"><code>${esc(cliSetup)}</code><button type="button" class="btn btn-sm" data-copy="${esc(cliSetup)}">复制</button></div>
          </div>
        </div>
      </div>
    `;
    bindCopyButtons(panel);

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
            password: fd.get('password') || undefined,
            setupSecret: fd.get('setupSecret') || undefined,
            cfProfileId: fd.get('cfProfileId') || null,
            workerName: fd.get('workerName') || '',
            d1DatabaseId: fd.get('d1DatabaseId') || '',
            r2Bucket: fd.get('r2Bucket') || '',
            r2Prefix: fd.get('r2Prefix') || 'media',
          },
        });
        toast('当前实例配置已保存。');
        await app.refreshState();
        renderSettings('current');
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('set-discover-btn')?.addEventListener('click', async () => {
      const form = document.getElementById('cur-inst-form');
      const workerName = form?.querySelector('[name="workerName"]')?.value?.trim() || inst.workerName || '';
      if (!workerName) return toast('请先填写 Worker 名称再自动发现绑定。', 'error');
      try {
        const res = await api('/api/ops/cf/discover', { method: 'POST', body: { workerName } });
        toast(`已自动发现绑定：D1=${res.d1DatabaseId || '无'}，R2=${res.r2Bucket || '无'}`);
        await app.refreshState();
        renderSettings('current');
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('set-verify-l2-btn')?.addEventListener('click', async () => {
      const form = document.getElementById('cur-inst-form');
      const typed = form?.querySelector('[name="setupSecret"]')?.value || '';
      try {
        const res = await api('/api/ops/setup/verify', { method: 'POST', body: { setupSecret: typed } });
        toast(`初始化 Key 验证通过（有效期 ${res.expiresInSeconds || 600} 秒）。`);
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderCfTab(panel, cfProfiles, instances) {
    const editing = editingCfId ? cfProfiles.find((c) => c.id === editingCfId) : null;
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
                <div class="section-card" style="margin-bottom:10px;padding:12px 14px;background:var(--surface)">
                  <div class="section-card-head" style="margin-bottom:4px">
                    <strong>${esc(c.name)}</strong>
                    <div style="display:flex;gap:6px">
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
              <div class="form-actions">
                <button type="submit" class="btn btn-primary">${editing ? '更新 CF 档案' : '保存新档案'}</button>
              </div>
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
      try {
        await api('/api/cf-profiles', {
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
        toast(editing ? 'CF 档案已更新。' : 'CF 档案已保存。');
        editingCfId = null;
        await app.refreshState();
        renderSettings('cf');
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
              <div class="section-card" style="margin-bottom:10px;padding:12px 14px;background:var(--surface)">
                <div class="section-card-head" style="margin-bottom:4px">
                  <strong>${esc(inst.name)} ${isCurrent ? '<span class="source-pill ok">当前</span>' : ''}</strong>
                  <div style="display:flex;gap:6px">
                    ${!isCurrent ? `<button type="button" class="btn btn-primary btn-sm inst-switch-btn" data-id="${esc(inst.id)}">切换连接</button>` : ''}
                    ${!isCurrent ? `<button type="button" class="btn btn-danger btn-sm inst-del-btn" data-id="${esc(inst.id)}">删除</button>` : ''}
                  </div>
                </div>
                <div class="track-sub">${esc(inst.baseUrl)} · 管理员：${esc(inst.username)} · L2：${inst.savedSetupSecret ? '✓' : '—'} · CF：${esc(cf?.name || '未关联')}</div>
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

  async function showTasksView() {
    const main = document.getElementById('main-content');
    const res = await api('/api/tasks');
    const list = res.tasks || [];
    main.innerHTML = `
      <div class="page-header">
        <h1>后台任务队列</h1>
        <button type="button" id="tasks-refresh-btn" class="btn btn-sm">刷新</button>
      </div>
      ${list.length ? list.map((t) => `
        <div class="section-card">
          <div class="section-card-head">
            <strong>${esc(t.title)}</strong>
            <div style="display:flex;align-items:center;gap:8px">
              <span class="source-pill ${t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'youtube' : ''}">${esc(t.status)} · ${t.done}/${t.total || '?'}</span>
              ${t.status === 'running' ? `<button type="button" class="btn btn-danger btn-sm cancel-task-btn" data-id="${esc(t.id)}">取消</button>` : ''}
            </div>
          </div>
          ${t.error ? `<div class="form-error" style="margin-bottom:8px">${esc(t.error)}</div>` : ''}
          ${t.logs?.length ? `<div class="log-box">${esc(t.logs.map((l) => l.message).join('\n'))}</div>` : '<div class="track-sub">暂无日志输出。</div>'}
        </div>
      `).join('') : '<div class="empty-state">当前实例暂无后台任务记录。</div>'}
    `;
    document.getElementById('tasks-refresh-btn')?.addEventListener('click', showTasksView);
    main.querySelectorAll('.cancel-task-btn').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/tasks/${btn.dataset.id}/cancel`, { method: 'POST' });
      toast('已请求取消任务。');
      showTasksView();
      app.refreshTasks();
    }));
  }

  return { showSettings: renderSettings, showTasks: showTasksView };
}
