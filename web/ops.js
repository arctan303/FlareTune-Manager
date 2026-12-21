import { api, esc, formatBytes, toast } from './api.js';

export function createOpsController(app) {
  function cfRequiredBanner(msg) {
    return `
      <div class="section-card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div class="track-sub">${esc(msg)}</div>
        <button type="button" class="btn btn-sm go-settings-cf">前往设置配置 CF 凭据 →</button>
      </div>`;
  }

  function bindSettingsLinks(root) {
    root.querySelectorAll('.go-settings-cf').forEach((btn) => btn.addEventListener('click', () => app.openSettings('cf')));
    root.querySelectorAll('.go-settings-cur').forEach((btn) => btn.addEventListener('click', () => app.openSettings('current')));
  }

  async function showBackups() {
    const main = document.getElementById('main-content');
    main.innerHTML = '<div class="empty-state">正在读取本地备份记录...</div>';
    const [overview, data] = await Promise.all([api('/api/ops/overview'), api('/api/ops/backups')]);
    const ready = Boolean(overview.cf?.hasApiToken && overview.cf?.d1DatabaseId);
    main.innerHTML = `
      <div class="page-header">
        <h1>D1 数据库备份</h1>
        <button type="button" id="backup-run-btn" class="btn btn-primary" ${ready ? '' : 'disabled'}>立即导出备份 (.sql)</button>
      </div>
      ${!ready ? cfRequiredBanner('导出 D1 需要先在设置中关联 Cloudflare API Token 并完成 D1 绑定发现。') : ''}
      <div class="section-card">
        <div class="section-card-head">
          <h3>本机备份目录</h3>
          <code class="track-sub">${esc(data.directory)}</code>
        </div>
        ${data.backups?.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>文件名</th><th>大小</th><th>创建时间</th></tr></thead><tbody>
          ${data.backups.map((b) => `<tr><td><code>${esc(b.filename)}</code></td><td>${formatBytes(b.size)}</td><td>${esc(b.updatedAt)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state">尚无本机 D1 备份文件。</div>'}
      </div>
    `;
    bindSettingsLinks(main);
    document.getElementById('backup-run-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/ops/backups', { method: 'POST' });
        toast('已启动 D1 备份任务，可在「任务队列」查看进度。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function showDbUpgrade() {
    const main = document.getElementById('main-content');
    main.innerHTML = '<div class="empty-state">正在检查数据库结构与版本...</div>';
    const info = await api('/api/ops/db/inspect');
    main.innerHTML = `
      <div class="page-header"><h1>数据库升级向导</h1></div>
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">实例状态</div><div class="stat-value">${esc(info.status?.state || '—')}</div></div>
        <div class="stat-card"><div class="stat-label">当前 Schema</div><div class="stat-value">${esc(info.status?.schemaVersion ?? '—')}</div></div>
        <div class="stat-card"><div class="stat-label">目标 Schema</div><div class="stat-value">${esc(info.status?.targetVersion ?? '—')}</div></div>
        <div class="stat-card"><div class="stat-label">D1 直连通道</div><div class="stat-value">${info.d1DirectAvailable ? '可用' : '未配置'}</div></div>
      </div>
      ${!info.d1DirectAvailable ? cfRequiredBanner('直连执行 D1 升级需要先在设置中配置 Cloudflare API Token 与 D1 ID。') : ''}
      <div class="section-card">
        <div class="section-card-head"><h3>执行迁移 SQL（升级前自动备份）</h3></div>
        <form id="db-sql-form" class="form-stack">
          <label class="field">
            <span>迁移 SQL 脚本</span>
            <textarea name="sql" placeholder="粘贴目标版本的增量或跨代迁移 SQL..." required></textarea>
          </label>
          <label class="check-row">
            <input type="checkbox" name="autoBackup" checked />
            <span>执行前自动导出完整 D1 备份到本地（强烈推荐）</span>
          </label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary" ${info.d1DirectAvailable ? '' : 'disabled'}>备份并执行迁移</button>
          </div>
        </form>
      </div>
    `;
    bindSettingsLinks(main);
    document.getElementById('db-sql-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!confirm('确定执行数据库迁移 SQL？请确认已核对目标实例。')) return;
      const fd = new FormData(e.currentTarget);
      try {
        await api('/api/ops/db/run-sql', {
          method: 'POST',
          body: { sql: fd.get('sql'), autoBackup: fd.get('autoBackup') === 'on' },
        });
        toast('已启动数据库迁移任务，请在「任务队列」查看进度。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function showWorkerUpgrade() {
    const main = document.getElementById('main-content');
    main.innerHTML = '<div class="empty-state">正在查询 GitHub Releases 与 Worker 版本...</div>';
    const [releasesRes, versionsRes] = await Promise.all([
      api('/api/ops/releases').catch((e) => ({ error: e.message, releases: [] })),
      api('/api/ops/worker/versions').catch((e) => ({ error: e.message, versions: [] })),
    ]);
    main.innerHTML = `
      <div class="page-header"><h1>Worker 升级与回滚</h1></div>
      <div class="section-card">
        <div class="section-card-head"><h3>官方 GitHub Releases</h3></div>
        ${releasesRes.releases?.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>版本</th><th>发布时间</th><th>预构建产物</th><th>链接</th></tr></thead><tbody>
          ${releasesRes.releases.map((r) => `<tr>
            <td><strong>${esc(r.tag)}</strong></td>
            <td>${esc(r.publishedAt?.slice(0, 10) || '—')}</td>
            <td>${r.assets.some((a) => /worker|bundle/iu.test(a.name)) ? '<span class="source-pill ok">含预构建包</span>' : '<span class="track-sub">源码发行</span>'}</td>
            <td><a href="${esc(r.htmlUrl)}" target="_blank" rel="noreferrer">查看发行页 ↗</a></td>
          </tr>`).join('')}
        </tbody></table></div>` : `<div class="empty-state">${esc(releasesRes.error || '暂无发行记录')}</div>`}
      </div>
      <div class="section-card">
        <div class="section-card-head"><h3>Cloudflare Worker 历史版本（一键回滚）</h3></div>
        ${versionsRes.versions?.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>版本 ID</th><th>创建时间</th><th>说明</th><th></th></tr></thead><tbody>
          ${versionsRes.versions.map((v) => `<tr>
            <td><code>${esc(v.id.slice(0, 12))}</code></td>
            <td>${esc(v.createdOn)}</td>
            <td>${esc(v.message || v.source || '—')}</td>
            <td><button type="button" class="btn btn-sm rollback-btn" data-ver="${esc(v.id)}">切回此版本</button></td>
          </tr>`).join('')}
        </tbody></table></div>` : cfRequiredBanner(versionsRes.error || '请先在设置中配置 Cloudflare API Token 与 Worker 名称。')}
      </div>
    `;
    bindSettingsLinks(main);
    main.querySelectorAll('.rollback-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm(`确定将线上 Worker 100% 流量切回版本 ${btn.dataset.ver.slice(0, 12)}？`)) return;
      try {
        await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: btn.dataset.ver } });
        toast('已提交 Worker 版本回滚部署。');
      } catch (err) { toast(err.message, 'error'); }
    }));
  }

  async function showAudit() {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      <div class="page-header">
        <h1>存储与数据一致性巡检</h1>
        <button type="button" id="audit-run-btn" class="btn btn-primary">开始巡检（对比 D1 与 R2）</button>
      </div>
      <div id="audit-result" class="empty-state">点击上方按钮对比 D1 引用与 R2 对象，排查孤儿文件与缺失媒体。</div>
    `;
    document.getElementById('audit-run-btn')?.addEventListener('click', async () => {
      const box = document.getElementById('audit-result');
      box.innerHTML = '<div class="empty-state">正在扫描 D1 与 R2，请稍候...</div>';
      try {
        const res = await api('/api/ops/audit/storage', { method: 'POST' });
        box.className = '';
        box.innerHTML = `
          <div class="stat-grid">
            <div class="stat-card"><div class="stat-label">R2 扫描对象</div><div class="stat-value">${res.scannedObjects}</div></div>
            <div class="stat-card"><div class="stat-label">总存储占用</div><div class="stat-value">${formatBytes(res.totalBytes)}</div></div>
            <div class="stat-card"><div class="stat-label">R2 孤儿文件</div><div class="stat-value">${res.orphans.length}</div></div>
            <div class="stat-card"><div class="stat-label">D1 断链曲目</div><div class="stat-value">${res.missing.length}</div></div>
          </div>
          ${res.orphans.length ? `
            <div class="section-card">
              <div class="section-card-head">
                <h3>R2 孤儿文件（${res.orphans.length}）</h3>
                <button type="button" id="audit-clean-btn" class="btn btn-danger btn-sm">清理全部孤儿文件</button>
              </div>
              <div class="table-wrap"><table class="data-table"><thead><tr><th>对象 Key</th><th>大小</th></tr></thead><tbody>
                ${res.orphans.slice(0, 100).map((o) => `<tr><td><code>${esc(o.key)}</code></td><td>${formatBytes(o.size)}</td></tr>`).join('')}
              </tbody></table></div>
            </div>` : ''}
          ${res.missing.length ? `
            <div class="section-card">
              <div class="section-card-head"><h3>D1 断链曲目（${res.missing.length}）</h3></div>
              <div class="table-wrap"><table class="data-table"><thead><tr><th>曲目</th><th>缺失对象 Key</th></tr></thead><tbody>
                ${res.missing.map((m) => `<tr><td>${esc(m.title)}</td><td><code>${esc(m.key)}</code></td></tr>`).join('')}
              </tbody></table></div>
            </div>` : ''}
        `;
        document.getElementById('audit-clean-btn')?.addEventListener('click', async () => {
          if (!confirm(`确定永久删除 ${res.orphans.length} 个未被引用的 R2 孤儿文件？`)) return;
          const cleaned = await api('/api/ops/audit/delete-orphans', {
            method: 'POST',
            body: { keys: res.orphans.map((o) => o.key) },
          });
          toast(`清理完成：已删 ${cleaned.deleted}，失败 ${cleaned.failed}`);
        });
      } catch (err) {
        box.innerHTML = `${cfRequiredBanner(err.message)}`;
        bindSettingsLinks(box);
      }
    });
  }

  async function showHealth() {
    const main = document.getElementById('main-content');
    main.innerHTML = '<div class="empty-state">正在读取实例健康与绑定状态...</div>';
    const data = await api('/api/ops/overview');
    main.innerHTML = `
      <div class="page-header">
        <h1>实例健康与绑定总览</h1>
        <button type="button" class="btn btn-sm go-settings-cur">在设置中修改绑定 →</button>
      </div>
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">实例状态</div><div class="stat-value">${esc(data.status?.state || '—')}</div></div>
        <div class="stat-card"><div class="stat-label">Schema 版本</div><div class="stat-value">${esc(data.status?.schemaVersion ?? '—')}</div></div>
        <div class="stat-card"><div class="stat-label">已接入音源</div><div class="stat-value">${(data.extensions || []).length}</div></div>
        <div class="stat-card"><div class="stat-label">CF 原生通道</div><div class="stat-value">${data.cf?.hasApiToken ? '已就绪' : '未配置'}</div></div>
      </div>
      <div class="section-card">
        <div class="section-card-head"><h3>Cloudflare 资源绑定</h3></div>
        <div class="form-stack">
          <div>CF 档案：<strong>${esc(data.cf?.profileName || '未关联')}</strong> ${data.cf?.accountId ? `<code>${esc(data.cf.accountId)}</code>` : ''}</div>
          <div>Worker：<code>${esc(data.cf?.workerName || '未设置')}</code></div>
          <div>D1 Database ID：<code>${esc(data.cf?.d1DatabaseId || '未设置')}</code></div>
          <div>R2 Bucket / 前缀：<code>${esc(data.cf?.r2Bucket || '未设置')} / ${esc(data.cf?.r2Prefix || 'media')}</code></div>
          <div>R2 S3 大文件直传：<strong>${data.cf?.hasR2Direct ? '已配置' : '未配置'}</strong></div>
        </div>
      </div>
    `;
    bindSettingsLinks(main);
  }

  return { showBackups, showDbUpgrade, showWorkerUpgrade, showAudit, showHealth };
}
