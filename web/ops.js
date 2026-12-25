import { api, esc, formatBytes, formatDateTime, instanceStateLabel, sourceBadgeHtml, toast } from './api.js';

export function createOpsController(app) {
  const cache = {
    auditResult: null,
    auditAt: '',
    overview: null,
    dbInfo: null,
    backupsData: null,
    sqlDraft: '',
    autoBackupDraft: true,
    workerReleases: null,
    workerVersions: null,
  };

  function cfRequiredBanner(msg) {
    return `
      <div class="notice-banner">
        <div class="track-sub">${esc(msg)}</div>
        <button type="button" class="btn btn-sm go-settings-cf">前往设置配置 CF 凭据 →</button>
      </div>`;
  }

  function bindSettingsLinks(root) {
    root.querySelectorAll('.go-settings-cf').forEach((btn) => btn.addEventListener('click', () => app.openSettings('cf')));
    root.querySelectorAll('.go-settings-cur').forEach((btn) => btn.addEventListener('click', () => app.openSettings('current')));
  }

  async function showDbMaintenance({ silent = false } = {}) {
    const main = document.getElementById('main-content');
    if (!silent && !cache.dbInfo) {
      main.innerHTML = '<div class="empty-state">正在读取数据库状态与本地备份记录…</div>';
    }
    const [overview, backupsData, dbInfo] = await Promise.all([
      api('/api/ops/overview'),
      api('/api/ops/backups'),
      api('/api/ops/db/inspect'),
    ]);
    cache.overview = overview;
    cache.backupsData = backupsData;
    cache.dbInfo = dbInfo;

    const ready = Boolean(overview.cf?.hasApiToken && overview.cf?.d1DatabaseId);
    const backups = backupsData.backups || [];

    main.innerHTML = `
      <div class="page-header">
        <h1>数据库维护</h1>
        <div class="row-actions">
          <button type="button" id="db-refresh-btn" class="btn btn-sm">刷新</button>
          <button type="button" id="backup-run-btn" class="btn btn-primary" ${ready ? '' : 'disabled'}>立即导出备份 (.sql)</button>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">站点状态</div><div class="stat-value">${esc(instanceStateLabel(dbInfo.status?.state))}</div></div>
        <div class="stat-card"><div class="stat-label">当前数据库</div><div class="stat-value">${dbInfo.status?.schemaVersion != null ? `v${esc(dbInfo.status.schemaVersion)}` : '—'}</div></div>
        <div class="stat-card"><div class="stat-label">应用要求</div><div class="stat-value">${dbInfo.status?.targetVersion != null ? `v${esc(dbInfo.status.targetVersion)}` : '—'}</div></div>
        <div class="stat-card"><div class="stat-label">D1 备份通道</div><div class="stat-value">${dbInfo.d1DirectAvailable ? '已就绪' : '未配置'}</div></div>
      </div>

      ${!ready ? cfRequiredBanner('D1 备份与迁移需要先在设置中关联 Cloudflare API Token 并绑定 D1 数据库。') : ''}

      <div class="section-card">
        <div class="section-card-head">
          <h2>本机备份历史（${backups.length}）</h2>
          <code class="track-sub">${esc(backupsData.directory)}</code>
        </div>
        ${backups.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>文件名</th><th class="num-cell">大小</th><th class="num-cell">备份时间</th></tr></thead>
              <tbody>
                ${backups.map((b) => `
                  <tr class="no-row-click">
                    <td><code>${esc(b.filename)}</code></td>
                    <td class="num-cell">${formatBytes(b.size)}</td>
                    <td class="num-cell">${esc(formatDateTime(b.updatedAt))}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : '<div class="empty-state" style="padding:24px">尚无本机 D1 备份文件，点击右上角即可导出兼容 FTS5 的完整 SQL。</div>'}
      </div>

      <details class="advanced-panel section-card">
        <summary class="advanced-summary">高级操作：手动执行迁移 SQL（日常无需使用）</summary>
        <div class="track-sub" style="margin:8px 0 12px">仅在按官方文档跨版本升级或急救时使用，执行前会自动导出本地备份。</div>
        <form id="db-sql-form" class="form-stack">
          <label class="field">
            <span>迁移 SQL 脚本</span>
            <textarea name="sql" id="db-sql-input" placeholder="粘贴目标版本的增量或跨代迁移 SQL...">${esc(cache.sqlDraft)}</textarea>
          </label>
          <label class="check-row">
            <input type="checkbox" name="autoBackup" id="db-auto-backup" ${cache.autoBackupDraft ? 'checked' : ''} />
            <span>执行前自动导出完整 D1 备份到本地（强烈推荐）</span>
          </label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary" ${dbInfo.d1DirectAvailable ? '' : 'disabled'}>备份并执行迁移</button>
          </div>
        </form>
      </details>
    `;
    bindSettingsLinks(main);

    document.getElementById('db-refresh-btn')?.addEventListener('click', () => {
      showDbMaintenance({ silent: true }).catch((err) => toast(err.message, 'error'));
    });
    document.getElementById('backup-run-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/ops/backups', { method: 'POST' });
        toast('已启动 D1 备份任务，完成后列表将自动更新。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('db-sql-input')?.addEventListener('input', (e) => {
      cache.sqlDraft = e.target.value;
    });
    document.getElementById('db-auto-backup')?.addEventListener('change', (e) => {
      cache.autoBackupDraft = e.target.checked;
    });
    document.getElementById('db-sql-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sql = String(cache.sqlDraft || '').trim();
      if (!sql) return toast('请先输入迁移 SQL 脚本。', 'error');
      if (!confirm('确定执行数据库迁移 SQL？请确认已核对目标实例。')) return;
      try {
        await api('/api/ops/db/run-sql', {
          method: 'POST',
          body: { sql, autoBackup: cache.autoBackupDraft },
        });
        toast('已启动数据库迁移任务，可在左下角任务队列查看进度。');
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function showWorkerUpgrade({ forceReload = false } = {}) {
    const main = document.getElementById('main-content');
    if (!cache.workerReleases || forceReload) {
      main.innerHTML = '<div class="empty-state">正在查询 GitHub Releases 与 Worker 历史版本…</div>';
      const [releasesRes, versionsRes] = await Promise.all([
        api('/api/ops/releases').catch((e) => ({ error: e.message, releases: [] })),
        api('/api/ops/worker/versions').catch((e) => ({ error: e.message, versions: [] })),
      ]);
      cache.workerReleases = releasesRes;
      cache.workerVersions = versionsRes;
    }
    const releasesRes = cache.workerReleases;
    const versionsRes = cache.workerVersions;

    const hasPrebuilt = Boolean(releasesRes.releases?.some((r) => r.assets?.some((a) => /worker|bundle/iu.test(a.name))));
    main.innerHTML = `
      <div class="page-header">
        <h1>Worker 版本与回滚</h1>
        <button type="button" id="worker-refresh-btn" class="btn btn-sm">刷新</button>
      </div>
      <div class="section-card">
        <div class="section-card-head"><h2>官方 GitHub Releases</h2></div>
        ${!hasPrebuilt && releasesRes.releases?.length ? '<div class="track-sub" style="margin:-4px 0 12px">当前版本以源码发布为主，暂需手动部署；后续含预构建包的发行版将支持在此一键升级。</div>' : ''}
        ${releasesRes.releases?.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>版本</th><th class="num-cell">发布时间</th><th>构建产物</th><th>链接</th></tr></thead>
              <tbody>
                ${releasesRes.releases.map((r) => `
                  <tr class="no-row-click">
                    <td><strong>${esc(r.tag)}</strong></td>
                    <td class="num-cell">${esc(r.publishedAt?.slice(0, 10) || '—')}</td>
                    <td>${r.assets.some((a) => /worker|bundle/iu.test(a.name)) ? '<span class="source-pill ok">含预构建包</span>' : '<span class="track-sub">源码发行</span>'}</td>
                    <td><a href="${esc(r.htmlUrl)}" target="_blank" rel="noreferrer">查看发行页 ↗</a></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : `<div class="empty-state" style="padding:20px">${esc(releasesRes.error || '暂无发行记录')}</div>`}
      </div>
      <div class="section-card">
        <div class="section-card-head"><h2>Cloudflare Worker 历史版本（一键回滚）</h2></div>
        ${versionsRes.versions?.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>版本 ID</th><th class="num-cell">部署时间</th><th>说明</th><th style="width:112px"></th></tr></thead>
              <tbody>
                ${versionsRes.versions.map((v) => {
                  const isActive = Boolean(v.active || (versionsRes.activeVersionId && v.id === versionsRes.activeVersionId));
                  return `
                  <tr class="no-row-click">
                    <td class="mono-nowrap"><code>${esc(v.id.slice(0, 12))}</code></td>
                    <td class="num-cell">${esc(formatDateTime(v.createdOn))}</td>
                    <td>${esc(v.message || v.source || '—')}</td>
                    <td class="nowrap-cell">${isActive ? '<span class="source-pill ok">当前运行</span>' : `<button type="button" class="btn btn-sm rollback-btn" data-ver="${esc(v.id)}">切回此版本</button>`}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>` : cfRequiredBanner(versionsRes.error || '请先在设置中配置 Cloudflare API Token 与 Worker 名称。')}
      </div>
    `;
    bindSettingsLinks(main);
    document.getElementById('worker-refresh-btn')?.addEventListener('click', () => {
      showWorkerUpgrade({ forceReload: true }).catch((err) => toast(err.message, 'error'));
    });
    main.querySelectorAll('.rollback-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm(`确定将线上 Worker 100% 流量切回版本 ${btn.dataset.ver.slice(0, 12)}？`)) return;
      try {
        await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: btn.dataset.ver } });
        toast('已提交 Worker 版本回滚部署。');
        showWorkerUpgrade({ forceReload: true }).catch(() => {});
      } catch (err) { toast(err.message, 'error'); }
    }));
  }

  function renderAuditResultBox() {
    const box = document.getElementById('audit-result');
    if (!box) return;
    const res = cache.auditResult;
    if (!res) {
      box.innerHTML = '<div class="empty-state">点击右上角「开始存储巡检」，比对 D1 数据库引用与 R2 对象，排查缺失媒体与孤儿文件（结果切页保留）。</div>';
      return;
    }

    const missingLocalCovers = res.missingLocalCovers || [];
    const missingExternalCovers = res.missingExternalCovers || [];
    const totalMissing = (res.missing?.length || 0) + missingLocalCovers.length + missingExternalCovers.length;
    const entityLabel = (t) => (t === 'album' ? '专辑' : (t === 'artist' ? '歌手' : '曲目'));

    box.innerHTML = `
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">R2 扫描对象</div><div class="stat-value">${res.scannedObjects}</div></div>
        <div class="stat-card"><div class="stat-label">R2 总占用</div><div class="stat-value">${formatBytes(res.totalBytes)}</div></div>
        <div class="stat-card"><div class="stat-label">R2 孤儿文件</div><div class="stat-value">${res.orphans.length}</div></div>
        <div class="stat-card"><div class="stat-label">缺失资源总计</div><div class="stat-value">${totalMissing}</div></div>
      </div>
      ${cache.auditAt ? `<div class="track-sub" style="margin:-10px 0 14px">上次巡检时间：${esc(formatDateTime(cache.auditAt))}</div>` : ''}

      ${!res.orphans.length && !totalMissing ? '<div class="section-card"><div class="empty-state" style="padding:20px">✅ D1 与 R2 存储完全一致，没有孤儿文件或缺失资源。</div></div>' : ''}

      ${missingExternalCovers.length ? `
        <div class="section-card">
          <div class="section-card-head">
            <h2>缺失的三方源封面（${missingExternalCovers.length}）</h2>
            <button type="button" id="audit-recover-ext-btn" class="btn btn-primary btn-sm">一键恢复缺失三方封面</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>类型</th><th>名称</th><th>来源</th><th>缺失对象 Key</th><th style="width:84px"></th></tr></thead>
              <tbody>
                ${missingExternalCovers.slice(0, 100).map((m) => `
                  <tr class="no-row-click">
                    <td><span class="source-pill">${entityLabel(m.entityType)}</span></td>
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml(m.source)}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td><button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">编辑</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${res.missing.length ? `
        <div class="section-card">
          <div class="section-card-head"><h2>缺失的本地音频（${res.missing.length}）</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>曲目</th><th>来源</th><th>缺失对象 Key</th><th style="width:96px"></th></tr></thead>
              <tbody>
                ${res.missing.map((m) => `
                  <tr class="no-row-click">
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml('local')}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td><button type="button" class="btn btn-sm audit-edit-entity" data-etype="track" data-eid="${esc(m.id)}">去替换</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${missingLocalCovers.length ? `
        <div class="section-card">
          <div class="section-card-head"><h2>缺失的本地封面（${missingLocalCovers.length}）</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>类型</th><th>名称</th><th>来源</th><th>缺失对象 Key</th><th style="width:96px"></th></tr></thead>
              <tbody>
                ${missingLocalCovers.slice(0, 100).map((m) => `
                  <tr class="no-row-click">
                    <td><span class="source-pill">${entityLabel(m.entityType)}</span></td>
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml('local')}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td><button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">去补传</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${res.orphans.length ? `
        <div class="section-card">
          <div class="section-card-head">
            <h2>R2 孤儿文件（${res.orphans.length} · 清理前二次复核数据库引用）</h2>
            <button type="button" id="audit-clean-btn" class="btn btn-danger btn-sm">清理全部孤儿文件</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>对象 Key</th><th class="num-cell">大小</th></tr></thead>
              <tbody>
                ${res.orphans.slice(0, 100).map((o) => `
                  <tr class="no-row-click">
                    <td><code>${esc(o.key)}</code></td>
                    <td class="num-cell">${formatBytes(o.size)}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}
    `;

    box.querySelectorAll('.audit-edit-entity').forEach((btn) => btn.addEventListener('click', () => {
      const etype = btn.dataset.etype;
      const eid = btn.dataset.eid;
      if (etype === 'track') app.editTrack(eid);
      else if (etype === 'album') app.editAlbum(eid);
      else if (etype === 'artist') app.editArtist(eid);
    }));
    document.getElementById('audit-recover-ext-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/ops/audit/recover-external-covers', {
          method: 'POST',
          body: { items: missingExternalCovers },
        });
        toast(`已启动三方封面恢复任务（${missingExternalCovers.length} 项），完成后可重新巡检核验。`);
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('audit-clean-btn')?.addEventListener('click', async () => {
      if (!confirm(`确定永久删除 ${res.orphans.length} 个未被引用的 R2 孤儿文件？`)) return;
      try {
        const cleaned = await api('/api/ops/audit/delete-orphans', {
          method: 'POST',
          body: { keys: res.orphans.map((o) => o.key) },
        });
        toast(`清理完成：已删 ${cleaned.deleted}，失败 ${cleaned.failed}`);
        await runStorageAudit();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function runStorageAudit() {
    const box = document.getElementById('audit-result');
    const btn = document.getElementById('audit-run-btn');
    if (btn) { btn.disabled = true; btn.textContent = '巡检扫描中…'; }
    if (box) box.innerHTML = '<div class="empty-state">正在扫描 D1 引用与 R2 对象，请稍候…</div>';
    try {
      const res = await api('/api/ops/audit/storage', { method: 'POST' });
      cache.auditResult = res;
      cache.auditAt = new Date().toISOString();
      renderAuditResultBox();
    } catch (err) {
      if (box) {
        box.innerHTML = cfRequiredBanner(err.message);
        bindSettingsLinks(box);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = cache.auditResult ? '重新巡检' : '开始巡检'; }
    }
  }

  async function showAuditAndHealth() {
    const main = document.getElementById('main-content');
    if (!cache.overview) {
      main.innerHTML = '<div class="empty-state">正在读取实例状态与绑定信息…</div>';
    }
    const data = await api('/api/ops/overview').catch(() => cache.overview || {});
    cache.overview = data;

    const sourceList = Array.isArray(data.sources)
      ? data.sources
      : (data.extensions || []).filter((e) => !e.kind || e.kind === 'source');
    main.innerHTML = `
      <div class="page-header">
        <h1>巡检与实例状态</h1>
        <div class="row-actions">
          <button type="button" class="btn btn-sm go-settings-cur">修改绑定配置 →</button>
          <button type="button" id="audit-run-btn" class="btn btn-primary">${cache.auditResult ? '重新巡检' : '开始存储巡检'}</button>
        </div>
      </div>

      <div class="section-card compact-meta-card">
        <div class="meta-strip">
          <div class="meta-pill-item"><span class="meta-k">站点状态</span><strong>${esc(instanceStateLabel(data.status?.state))}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">数据库</span><strong>${data.status?.schemaVersion != null ? `v${esc(data.status.schemaVersion)}` : '—'}</strong></div>
          <div class="meta-pill-item" title="${esc(sourceList.map((s) => s.displayName || s.label || s.id).join('、'))}"><span class="meta-k">已接音源</span><strong>${sourceList.length}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">Worker</span><code>${esc(data.cf?.workerName || '未配置')}</code></div>
          <div class="meta-pill-item"><span class="meta-k">R2 桶</span><code>${esc(data.cf?.r2Bucket || '未配置')}</code></div>
          <div class="meta-pill-item"><span class="meta-k">R2 直传</span><strong>${data.cf?.hasR2Direct ? '已配置' : '未配置'}</strong></div>
        </div>
      </div>

      <div id="audit-result"></div>
    `;
    bindSettingsLinks(main);
    renderAuditResultBox();
    document.getElementById('audit-run-btn')?.addEventListener('click', runStorageAudit);
  }

  return {
    reset() {
      cache.auditResult = null;
      cache.auditAt = '';
      cache.overview = null;
      cache.dbInfo = null;
      cache.backupsData = null;
      cache.sqlDraft = '';
      cache.workerReleases = null;
      cache.workerVersions = null;
    },
    showDbMaintenance,
    showWorkerUpgrade,
    showAuditAndHealth,
    onRecoverCompleted() {
      toast('三方封面恢复已完成，正在自动重新巡检…');
      runStorageAudit().catch(() => {});
    },
  };
}
