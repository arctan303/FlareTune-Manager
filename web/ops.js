import { api, apiUpload, confirmDialog, esc, formatBytes, formatDateTime, instanceStateLabel, sourceBadgeHtml, taskStatusMeta, toast, withBusy } from './api.js';
import { L } from './i18n.js';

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
    stagedBundleId: '',
    stagedPreflight: null,
    activeUpgradeTaskId: '',
    stagingBusy: false,
  };

  function cfRequiredBanner(msg) {
    return `
      <div class="notice-banner">
        <div class="track-sub">${esc(msg)}</div>
        <button type="button" class="btn btn-sm go-settings-cf">${L('前往设置配置 CF 凭据 →', 'Configure CF Credentials →')}</button>
      </div>`;
  }

  function bindSettingsLinks(root) {
    root.querySelectorAll('.go-settings-cf').forEach((btn) => btn.addEventListener('click', () => app.openSettings('cf')));
    root.querySelectorAll('.go-settings-cur').forEach((btn) => btn.addEventListener('click', () => app.openSettings('current')));
  }

  async function showDbMaintenance({ silent = false } = {}) {
    const main = document.getElementById('main-content');
    if (!silent && !cache.dbInfo) {
      main.innerHTML = `<div class="empty-state">${L('正在读取数据库状态与本地备份记录…', 'Loading database status and local backups…')}</div>`;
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
        <h1>${L('数据库维护', 'Database Maintenance')}</h1>
        <div class="row-actions">
          <button type="button" id="db-refresh-btn" class="btn btn-sm">${L('刷新', 'Refresh')}</button>
          <button type="button" id="backup-run-btn" class="btn btn-primary" ${ready ? '' : 'disabled'}>${L('立即导出备份 (.sql)', 'Export Backup (.sql)')}</button>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">${L('站点状态', 'Instance Status')}</div><div class="stat-value">${esc(instanceStateLabel(dbInfo.status?.state))}</div></div>
        <div class="stat-card"><div class="stat-label">${L('当前数据库', 'Current Schema')}</div><div class="stat-value">${dbInfo.status?.schemaVersion != null ? `v${esc(dbInfo.status.schemaVersion)}` : '—'}</div></div>
        <div class="stat-card"><div class="stat-label">${L('应用要求', 'Required Schema')}</div><div class="stat-value">${dbInfo.status?.targetVersion != null ? `v${esc(dbInfo.status.targetVersion)}` : '—'}</div></div>
        <div class="stat-card"><div class="stat-label">${L('D1 备份通道', 'D1 Backup Channel')}</div><div class="stat-value">${dbInfo.d1DirectAvailable ? L('已就绪', 'Ready') : L('未配置', 'Not configured')}</div></div>
      </div>

      ${!ready ? cfRequiredBanner(L('D1 备份与迁移需要先在设置中关联 Cloudflare API Token 并绑定 D1 数据库。', 'D1 backup and migration require a linked Cloudflare API Token and D1 database in Settings.')) : ''}

      <div class="section-card">
        <div class="section-card-head">
          <h2>${L(`本机备份历史（${backups.length}）`, `Local Backups (${backups.length})`)}</h2>
          <code class="track-sub">${esc(backupsData.directory)}</code>
        </div>
        ${backups.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('文件名', 'Filename')}</th><th class="num-cell">${L('大小', 'Size')}</th><th class="num-cell">${L('备份时间', 'Backed Up')}</th></tr></thead>
              <tbody>
                ${backups.map((b) => `
                  <tr class="no-row-click">
                    <td><code>${esc(b.filename)}</code></td>
                    <td class="num-cell">${formatBytes(b.size)}</td>
                    <td class="num-cell">${esc(formatDateTime(b.updatedAt))}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : `<div class="empty-state" style="padding:24px">${L('尚无本机 D1 备份文件，点击右上角即可导出兼容 FTS5 的完整 SQL。', 'No local D1 backups yet. Click Export Backup above to save a full FTS5-compatible SQL dump.')}</div>`}
      </div>

      <details class="advanced-panel section-card">
        <summary class="advanced-summary">${L('高级操作：手动执行迁移 SQL（日常无需使用）', 'Advanced: Run Migration SQL Manually (rarely needed)')}</summary>
        <div class="track-sub" style="margin:8px 0 12px">${L('仅在按官方文档跨版本升级或急救时使用，执行前会自动导出本地备份。推荐优先使用「一键升级与版本」中的闭环向导。', 'Use only for documented cross-version upgrades or emergency recovery. A local backup is exported automatically beforehand. Prefer the guided Upgrade & Versions wizard.')}</div>
        <form id="db-sql-form" class="form-stack">
          <label class="field">
            <span>${L('迁移 SQL 脚本', 'Migration SQL Script')}</span>
            <textarea name="sql" id="db-sql-input" placeholder="${esc(L('粘贴目标版本的增量或跨代迁移 SQL...', 'Paste incremental or cross-version migration SQL...'))}">${esc(cache.sqlDraft)}</textarea>
          </label>
          <label class="check-row">
            <input type="checkbox" name="autoBackup" id="db-auto-backup" ${cache.autoBackupDraft ? 'checked' : ''} />
            <span>${L('执行前自动导出完整 D1 备份到本地（强烈推荐）', 'Export a full local D1 backup before running (strongly recommended)')}</span>
          </label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary" ${dbInfo.d1DirectAvailable ? '' : 'disabled'}>${L('备份并执行迁移', 'Backup & Run Migration')}</button>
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
        toast(L('已启动 D1 备份任务，完成后列表将自动更新。', 'D1 backup task started. The list will refresh when finished.'));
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
      if (!sql) return toast(L('请先输入迁移 SQL 脚本。', 'Please enter a migration SQL script first.'), 'error');
      if (!await confirmDialog({
        title: L('执行数据库迁移', 'Run Database Migration'),
        message: L('确定执行数据库迁移 SQL？请确认已核对目标实例。', 'Run this migration SQL on the target instance? Make sure you verified the instance.'),
        danger: true,
      })) return;
      try {
        await api('/api/ops/db/run-sql', {
          method: 'POST',
          body: { sql, autoBackup: cache.autoBackupDraft },
        });
        toast(L('已启动数据库迁移任务，可在左下角任务队列查看进度。', 'Database migration task started. Track progress in the bottom-left Task Queue.'));
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderUpgradeTaskPanel() {
    const box = document.getElementById('upgrade-task-panel');
    if (!box) return;
    const tasks = app.getState().tasks || [];
    const task = (cache.activeUpgradeTaskId && tasks.find((t) => t.id === cache.activeUpgradeTaskId))
      || tasks.find((t) => t.kind === 'site-upgrade');
    if (!task) {
      box.innerHTML = '';
      return;
    }
    cache.activeUpgradeTaskId = task.id;
    const meta = taskStatusMeta(task.status);
    const res = task.result || {};
    const steps = Array.isArray(res.steps) ? res.steps : [];
    const rollbackVer = res.previousVersionId || '';
    const backup = res.backup || null;
    const counts = res.counts || null;

    const stepIcon = (s) => (s === 'completed' ? '✅' : (s === 'running' ? '⏳' : (s === 'failed' ? '❌' : '⚪')));

    box.innerHTML = `
      <div class="section-card" style="border-color:${task.status === 'failed' ? 'var(--danger)' : (task.status === 'completed' ? 'var(--success)' : 'var(--accent)')}">
        <div class="section-card-head">
          <h3>${esc(task.title)}</h3>
          <div class="row-actions" style="gap:8px">
            <span class="source-pill ${meta.cls}">${esc(meta.label)} (${task.done}/${task.total || 6})</span>
            ${task.status === 'running' ? `<button type="button" id="upg-cancel-btn" class="btn btn-sm btn-danger">${L('取消', 'Cancel')}</button>` : ''}
          </div>
        </div>

        ${steps.length ? `
          <div class="form-stack" style="gap:6px;margin-bottom:12px">
            ${steps.map((s) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px">
                <span>${stepIcon(s.status)} <strong>${esc(s.label)}</strong></span>
                <span class="track-sub">${esc(s.detail || '')}</span>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${task.error ? `<div class="form-error" style="margin-bottom:10px">${esc(task.error)}</div>` : ''}

        ${backup ? `
          <div class="readonly-box" style="margin-bottom:10px;font-size:12px">
            ${L('已留存强制 D1 备份：', 'Mandatory D1 backup saved: ')}<code>${esc(backup.filePath || backup.filename)}</code>
            ${backup.sha256 ? ` · sha256: <code>${esc(backup.sha256.slice(0, 16))}…</code>` : ''}
          </div>
        ` : ''}

        ${counts ? `
          <div class="readonly-box" style="margin-bottom:10px;font-size:12px">
            ${L('迁移后核心表计数：', 'Post-migration row counts: ')}${L('账号', 'Accounts')} <strong>${esc(counts.accounts ?? '-')}</strong> · ${L('曲目', 'Tracks')} <strong>${esc(counts.tracks ?? '-')}</strong> · ${L('歌单', 'Playlists')} <strong>${esc(counts.member_playlists ?? '-')}</strong> · ${L('歌词', 'Lyrics')} <strong>${esc(counts.lyric_records ?? '-')}</strong> · ${L('总歌手', 'Artist Groups')} <strong>${esc(counts.artist_groups ?? '-')}</strong>
          </div>
        ` : ''}

        ${task.status === 'failed' && rollbackVer ? `
          <div class="notice-banner" style="margin-bottom:10px;border-color:var(--danger)">
            <div class="track-sub">${L(
              `升级未完整收口，可立即将线上 Worker 100% 流量回滚至升级前活跃版本 <code>${esc(rollbackVer.slice(0, 12))}</code>（本地 D1 备份已保存在上方路径）。`,
              `Upgrade did not complete cleanly. You can roll back 100% of live Worker traffic to the previous active version <code>${esc(rollbackVer.slice(0, 12))}</code> (local D1 backup is saved above).`,
            )}</div>
            <button type="button" id="upg-quick-rollback-btn" class="btn btn-danger btn-sm" data-ver="${esc(rollbackVer)}">${L('一键回滚至原版本', 'Rollback to Previous Version')}</button>
          </div>
        ` : ''}

        ${task.status === 'completed' && !app.getState().loggedIn ? `
          <div class="notice-banner" style="margin-bottom:10px">
            <div class="track-sub">${L('站点已升级并验证就绪，现在可以登录管理员账号解锁曲库管理！', 'Site upgraded and verified. Sign in as admin to unlock Catalog management.')}</div>
            <button type="button" id="upg-post-admin-login" class="btn btn-primary btn-sm">${L('登录管理员', 'Admin Sign In')}</button>
          </div>
        ` : ''}

        ${task.logs?.length ? `
          <div class="log-box">${esc(task.logs.map((l) => `[${String(l.time || '').slice(11, 19)}] ${l.message}`).join('\n'))}</div>
        ` : ''}
      </div>
    `;

    document.getElementById('upg-cancel-btn')?.addEventListener('click', async () => {
      await api(`/api/tasks/${task.id}/cancel`, { method: 'POST' }).catch(() => {});
      app.refreshTasks();
    });
    document.getElementById('upg-post-admin-login')?.addEventListener('click', () => app.openQuickAdminLogin?.());
    document.getElementById('upg-quick-rollback-btn')?.addEventListener('click', async (e) => {
      const ver = e.currentTarget.dataset.ver;
      if (!await confirmDialog({
        title: L('回滚 Worker 版本', 'Rollback Worker Version'),
        message: L(
          `确定将线上 Worker 100% 流量立即回滚至版本 ${ver.slice(0, 12)}？`,
          `Roll back 100% of live Worker traffic to version ${ver.slice(0, 12)} now?`,
        ),
        danger: true,
      })) return;
      try {
        const rb = await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: ver } });
        toast(L(
          `已回滚至原版本（站点状态：${instanceStateLabel(rb.status?.state)}）。`,
          `Rolled back to previous version (Status: ${instanceStateLabel(rb.status?.state)}).`,
        ));
        showWorkerUpgrade({ forceReload: true }).catch(() => {});
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function renderPreflightPanel() {
    const box = document.getElementById('upgrade-preflight-panel');
    if (!box) return;
    const pre = cache.stagedPreflight;
    if (!pre) {
      box.innerHTML = '';
      return;
    }
    const b = pre.bundleSummary || {};
    const bc = pre.bindingsCheck || { requiredChecks: [], optionalChecks: [] };
    const statusText = instanceStateLabel(pre.remoteStatus?.state);

    box.innerHTML = `
      <div class="section-card">
        <div class="section-card-head">
          <h2>${L('升级前体检报告：', 'Upgrade Preflight Report: ')}v${esc(b.version)}</h2>
          <div class="row-actions" style="gap:6px">
            <span class="source-pill ${pre.canUpgrade ? 'ok' : 'danger'}">${pre.canUpgrade ? L('体检通过，可一键升级', 'Preflight Passed — Ready') : L('存在拦截项，暂不可升级', 'Blocked — Action Needed')}</span>
            <button type="button" id="upg-recheck-btn" class="btn btn-sm">${L('重新体检', 'Re-check')}</button>
          </div>
        </div>

        <div class="stat-grid">
          <div class="stat-card"><div class="stat-label">${L('目标版本 / Schema', 'Target Version / Schema')}</div><div class="stat-value">v${esc(b.version)} / v${esc(b.schemaVersion ?? '?')}</div></div>
          <div class="stat-card"><div class="stat-label">${L('当前站点状态', 'Current Status')}</div><div class="stat-value">${esc(statusText)}</div></div>
          <div class="stat-card"><div class="stat-label">${L('包内产物', 'Bundle Contents')}</div><div class="stat-value">${b.wasmCount || 0} Wasm · ${b.assetsCount || 0} Assets</div></div>
          <div class="stat-card"><div class="stat-label">${L('待搬迁旧歌手写真', 'Legacy Artist Photos')}</div><div class="stat-value">${L(`${pre.legacyPhotosCount || 0} 条`, `${pre.legacyPhotosCount || 0}`)}</div></div>
        </div>

        <div class="track-sub" style="margin:-8px 0 12px">
          ${L('来源：', 'Source: ')}<strong>${esc(b.sourceLabel)}</strong> · ${L('大小：', 'Size: ')}${formatBytes(b.size)} ·
          ${L('兼容日期：', 'Compatibility Date: ')}<code>${esc(b.compatibilityDate || '—')}</code> ·
          ${L('包摘要：', 'Bundle Hash: ')}<code>${esc((b.bundleSha256 || '').slice(0, 16))}…</code>
          ${b.checksumVerified ? `<span class="source-pill ok">${L('SHA256 已校验', 'SHA256 Verified')}</span>` : `<span class="source-pill warn">${L('仅校验包内清单', 'Manifest Verified Only')}</span>`}
          ${pre.activeVersionId ? ` · ${L('回滚锚点：', 'Rollback Anchor: ')}<code>${esc(pre.activeVersionId.slice(0, 12))}</code>` : ''}
        </div>

        ${pre.blockers?.length ? `
          <div class="form-error" style="margin-bottom:12px">
            <strong>${L('阻断项（需先处理才能升级）：', 'Blockers (resolve before upgrading):')}</strong>
            <ul style="margin:6px 0 0;padding-left:18px">
              ${pre.blockers.map((msg) => `<li>${esc(msg)}</li>`).join('')}
            </ul>
            <div class="row-actions" style="margin-top:8px;gap:6px">
              <button type="button" class="btn btn-sm go-settings-cur">${L('配置实例 / 升级密钥 →', 'Configure Instance / Upgrade Key →')}</button>
              <button type="button" class="btn btn-sm go-settings-cf">${L('配置 CF 凭据 →', 'Configure CF Credentials →')}</button>
            </div>
          </div>
        ` : ''}

        ${pre.warnings?.length ? `
          <div class="notice-banner" style="margin-bottom:12px">
            <div class="track-sub">
              <strong>${L('提醒：', 'Warnings: ')}</strong>${pre.warnings.map((w) => esc(w)).join(L('；', '; '))}
            </div>
          </div>
        ` : ''}

        <div class="form-row-2" style="margin-bottom:14px">
          <div class="sub-item-card">
            <div style="font-weight:600;margin-bottom:6px">${L(`必需绑定核验（${bc.requiredChecks.length}）`, `Required Bindings (${bc.requiredChecks.length})`)}</div>
            ${bc.requiredChecks.map((c) => `
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                <span>${c.present ? '✅' : '❌'} <code>${esc(c.name)}</code></span>
                <span class="track-sub">${esc(c.type)}</span>
              </div>
            `).join('') || `<div class="track-sub">${L('无必需绑定声明', 'No required bindings declared')}</div>`}
          </div>
          <div class="sub-item-card">
            <div style="font-weight:600;margin-bottom:6px">${L(`可选绑定核验（${bc.optionalChecks.length}）`, `Optional Bindings (${bc.optionalChecks.length})`)}</div>
            ${bc.optionalChecks.map((c) => `
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                <span>${c.present ? '✅' : '⚪'} <code>${esc(c.name)}</code></span>
                <span class="track-sub">${esc(c.type)}${c.classMismatch ? L(' (类名不同)', ' (class mismatch)') : ''}</span>
              </div>
            `).join('') || `<div class="track-sub">${L('无可选绑定声明', 'No optional bindings declared')}</div>`}
          </div>
        </div>

        <div class="form-actions" style="justify-content:space-between;flex-wrap:wrap;align-items:center">
          <div class="track-sub">
            ${L('升级流程不可跳过强制 D1 备份；将按序执行「强制备份 → R2 写真搬迁 → 部署新包 → 分步迁移 → 探活校验」。', 'Mandatory D1 backup cannot be skipped. Steps: Backup → R2 Photo Migration → Deploy Bundle → Schema Migration → Health Check.')}
          </div>
          <button type="button" id="upg-start-btn" class="btn btn-primary" ${pre.canUpgrade ? '' : 'disabled'}>
            ${L(`开始闭环一键升级至 v${esc(b.version)}`, `Start Guided Upgrade to v${esc(b.version)}`)}
          </button>
        </div>
      </div>
    `;
    bindSettingsLinks(box);

    document.getElementById('upg-recheck-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L('体检中…', 'Checking…');
      try {
        const res = await api('/api/ops/upgrade/preflight', {
          method: 'POST',
          body: { bundleId: cache.stagedBundleId },
        });
        cache.stagedPreflight = res.preflight;
        renderPreflightPanel();
        toast(
          res.preflight.canUpgrade ? L('体检通过！', 'Preflight passed!') : L('仍有阻断项，请查看报告。', 'Blockers remain. Check the preflight report.'),
          res.preflight.canUpgrade ? 'info' : 'error',
        );
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('重新体检', 'Re-check');
      }
    });

    document.getElementById('upg-start-btn')?.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L(`一键升级至 v${b.version}`, `Upgrade to v${b.version}`),
        message: L(
          `确定开始一键升级至 v${b.version}？\n将强制先导出 D1 备份并无损搬迁旧版歌手写真，然后更新 Worker 并执行数据库迁移。`,
          `Start guided upgrade to v${b.version}?\nThis will export a mandatory D1 backup, migrate legacy artist photos losslessly, deploy the Worker, and run database migrations.`,
        ),
      })) return;
      try {
        const res = await api('/api/ops/upgrade/run', {
          method: 'POST',
          body: { bundleId: cache.stagedBundleId },
        });
        cache.activeUpgradeTaskId = res.task.id;
        toast(L('闭环一键升级任务已启动！', 'Guided upgrade task started!'));
        await app.refreshTasks();
        renderUpgradeTaskPanel();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function showWorkerUpgrade({ forceReload = false } = {}) {
    const main = document.getElementById('main-content');
    if (!cache.workerReleases || forceReload) {
      main.innerHTML = `<div class="empty-state">${L('正在查询 GitHub Releases、实例状态与 Worker 历史版本…', 'Loading GitHub Releases, instance status, and Worker versions…')}</div>`;
      const [overviewRes, releasesRes, versionsRes] = await Promise.all([
        api('/api/ops/overview').catch((e) => ({ error: e.message })),
        api('/api/ops/releases').catch((e) => ({ error: e.message, releases: [] })),
        api('/api/ops/worker/versions').catch((e) => ({ error: e.message, versions: [] })),
      ]);
      cache.overview = overviewRes;
      cache.workerReleases = releasesRes;
      cache.workerVersions = versionsRes;
    }
    const overview = cache.overview || {};
    const releasesRes = cache.workerReleases;
    const versionsRes = cache.workerVersions;
    const cfReady = Boolean(overview.cf?.hasApiToken && overview.cf?.workerName);

    main.innerHTML = `
      <div class="page-header">
        <h1>${L('一键升级与 Worker 版本', 'Upgrade & Versions')}</h1>
        <div class="row-actions" style="gap:8px">
          <button type="button" class="btn btn-sm go-settings-cur">${L('凭据与绑定 →', 'Credentials & Bindings →')}</button>
          <button type="button" id="worker-refresh-btn" class="btn btn-sm">${L('刷新', 'Refresh')}</button>
        </div>
      </div>

      <div class="section-card compact-meta-card">
        <div class="meta-strip">
          <div class="meta-pill-item"><span class="meta-k">${L('站点状态', 'Status')}</span><strong>${esc(instanceStateLabel(overview.status?.state))}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">${L('服务端版本', 'Server Version')}</span><strong>${esc(overview.status?.serverVersion || L('1.0.x / 未知', '1.0.x / Unknown'))}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">${L('数据库 Schema', 'DB Schema')}</span><strong>${overview.status?.schemaVersion != null ? `v${esc(overview.status.schemaVersion)}` : '—'}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">Cloudflare</span><span class="source-pill ${cfReady ? 'ok' : 'warn'}">${cfReady ? esc(overview.cf.workerName) : L('未就绪', 'Not ready')}</span></div>
        </div>
      </div>

      ${!cfReady ? cfRequiredBanner(L('一键升级向导需要先配置 Cloudflare API Token 并绑定 Worker 名称（站点 503 / 待升级时也可直接配置）。', 'The upgrade wizard requires a Cloudflare API Token and Worker name in Settings (can be configured even while the site is 503 or awaiting upgrade).')) : ''}

      <div id="upgrade-task-panel"></div>
      <div id="upgrade-preflight-panel"></div>

      <div class="section-card">
        <div class="section-card-head">
          <h2>${L('步骤 1：选择官方预构建包或导入本地离线包', 'Step 1: Choose an Official Release or Local Bundle')}</h2>
          <span class="source-pill">${L('方案 A 闭环升级', 'Guided Upgrade')}</span>
        </div>

        <div class="sub-item-card" style="margin-bottom:14px">
          <div style="font-weight:600;margin-bottom:6px">${L('方式 A：导入本地离线预构建包（<code>flaretune-server-v*.tar.gz</code>）', 'Option A: Import Local Prebuilt Bundle (<code>flaretune-server-v*.tar.gz</code>)')}</div>
          <div class="toolbar-row" style="gap:8px;align-items:center">
            <input type="file" id="upg-local-file" accept=".tar.gz,.tgz,application/gzip" />
            <input type="text" id="upg-local-sha" class="search-input" style="max-width:340px" placeholder="${esc(L('可选：粘贴期望的 64 位 SHA256 校验和', 'Optional: 64-char SHA256 checksum'))}" />
            <button type="button" id="upg-local-stage-btn" class="btn btn-primary btn-sm" ${cfReady ? '' : 'disabled'}>${L('解析并体检离线包', 'Inspect & Preflight Bundle')}</button>
          </div>
        </div>

        <div style="font-weight:600;margin-bottom:8px">${L('方式 B：从官方 GitHub Releases 自动拉取并校验 SHA256', 'Option B: Fetch from Official GitHub Releases (with SHA256 verification)')}</div>
        ${releasesRes.releases?.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('版本', 'Version')}</th><th class="num-cell">${L('发布时间', 'Published')}</th><th>${L('构建产物', 'Artifact')}</th><th>${L('操作', 'Action')}</th></tr></thead>
              <tbody>
                ${releasesRes.releases.map((r) => `
                  <tr class="no-row-click">
                    <td><strong>${esc(r.tag)}</strong></td>
                    <td class="num-cell">${esc(r.publishedAt?.slice(0, 10) || '—')}</td>
                    <td>
                      ${r.hasPrebuiltBundle
                        ? `<span class="source-pill ok">${L('预构建包', 'Prebuilt Bundle')} (${formatBytes(r.bundleAsset?.size || 0)})</span>`
                        : `<span class="track-sub">${L('源码发行', 'Source Release')}</span>`}
                    </td>
                    <td class="nowrap-cell">
                      <div class="row-actions" style="gap:6px">
                        ${r.hasPrebuiltBundle
                          ? `<button type="button" class="btn btn-primary btn-sm upg-stage-release-btn" data-tag="${esc(r.tag)}" ${cfReady ? '' : 'disabled'}>${L('拉取并体检', 'Fetch & Preflight')}</button>`
                          : ''}
                        <a class="btn btn-sm" href="${esc(r.htmlUrl)}" target="_blank" rel="noreferrer">${L('发行页 ↗', 'Release ↗')}</a>
                      </div>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : `<div class="empty-state" style="padding:20px">${esc(releasesRes.error || L('暂无发行记录', 'No releases found'))}</div>`}
      </div>

      <div class="section-card">
        <div class="section-card-head"><h2>${L('Cloudflare Worker 历史版本（一键回滚）', 'Cloudflare Worker Version History (Rollback)')}</h2></div>
        ${versionsRes.versions?.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('版本 ID', 'Version ID')}</th><th class="num-cell">${L('部署时间', 'Deployed')}</th><th>${L('说明', 'Notes')}</th><th style="width:112px"></th></tr></thead>
              <tbody>
                ${versionsRes.versions.map((v) => {
                  const isActive = Boolean(v.active || (versionsRes.activeVersionId && v.id === versionsRes.activeVersionId));
                  return `
                  <tr class="no-row-click">
                    <td class="mono-nowrap"><code>${esc(v.id.slice(0, 12))}</code></td>
                    <td class="num-cell">${esc(formatDateTime(v.createdOn))}</td>
                    <td>${esc(v.message || v.source || '—')}</td>
                    <td class="nowrap-cell">${isActive ? `<span class="source-pill ok">${L('当前运行', 'Active')}</span>` : `<button type="button" class="btn btn-sm rollback-btn" data-ver="${esc(v.id)}">${L('切回此版本', 'Rollback')}</button>`}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>` : cfRequiredBanner(versionsRes.error || L('请先在设置中配置 Cloudflare API Token 与 Worker 名称。', 'Configure your Cloudflare API Token and Worker name in Settings first.'))}
      </div>
    `;
    bindSettingsLinks(main);
    renderPreflightPanel();
    renderUpgradeTaskPanel();

    document.getElementById('worker-refresh-btn')?.addEventListener('click', () => {
      showWorkerUpgrade({ forceReload: true }).catch((err) => toast(err.message, 'error'));
    });

    main.querySelectorAll('.upg-stage-release-btn').forEach((btn) => btn.addEventListener('click', async () => {
      const tag = btn.dataset.tag;
      btn.disabled = true;
      btn.textContent = L('拉取校验中…', 'Fetching & verifying…');
      try {
        const res = await api('/api/ops/upgrade/stage-release', {
          method: 'POST',
          body: { releaseTag: tag },
        });
        cache.stagedBundleId = res.bundleId;
        cache.stagedPreflight = res.preflight;
        renderPreflightPanel();
        toast(
          res.preflight.canUpgrade
            ? L(`已拉取并校验 ${tag}，体检全部通过！`, `Fetched and verified ${tag}. Preflight passed!`)
            : L(`已拉取 ${tag}，请先处理体检报告中的阻断项。`, `Fetched ${tag}. Resolve the blockers in the preflight report first.`),
          res.preflight.canUpgrade ? 'info' : 'error',
        );
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('拉取并体检', 'Fetch & Preflight');
      }
    }));

    document.getElementById('upg-local-stage-btn')?.addEventListener('click', async (e) => {
      const fileInput = document.getElementById('upg-local-file');
      const shaInput = document.getElementById('upg-local-sha');
      const file = fileInput?.files?.[0];
      if (!file) return toast(L('请先选择本地 .tar.gz 预构建包文件。', 'Please select a local .tar.gz prebuilt bundle first.'), 'error');
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = L('解析校验中…', 'Inspecting…');
      try {
        const headers = {
          'Content-Type': 'application/gzip',
          'X-Bundle-Name': encodeURIComponent(file.name),
        };
        const sha = String(shaInput?.value || '').trim();
        if (sha) headers['X-Bundle-Sha256'] = sha;
        const res = await apiUpload('/api/ops/upgrade/stage-upload', file, headers);
        cache.stagedBundleId = res.bundleId;
        cache.stagedPreflight = res.preflight;
        renderPreflightPanel();
        toast(
          res.preflight.canUpgrade
            ? L(`本地离线包 ${file.name} 校验并体检通过！`, `Local bundle ${file.name} verified and passed preflight!`)
            : L('本地离线包已解析，请先处理体检阻断项。', 'Local bundle parsed. Resolve the preflight blockers first.'),
          res.preflight.canUpgrade ? 'info' : 'error',
        );
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = L('解析并体检离线包', 'Inspect & Preflight Bundle');
      }
    });

    main.querySelectorAll('.rollback-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: L('回滚 Worker 版本', 'Rollback Worker Version'),
        message: L(
          `确定将线上 Worker 100% 流量切回版本 ${btn.dataset.ver.slice(0, 12)}？`,
          `Switch 100% of live Worker traffic back to version ${btn.dataset.ver.slice(0, 12)}?`,
        ),
        danger: true,
      })) return;
      try {
        const res = await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: btn.dataset.ver } });
        toast(L(
          `已提交 Worker 版本回滚部署（当前状态：${instanceStateLabel(res.status?.state)}）。`,
          `Worker rollback deployed (Status: ${instanceStateLabel(res.status?.state)}).`,
        ));
        showWorkerUpgrade({ forceReload: true }).catch(() => {});
      } catch (err) { toast(err.message, 'error'); }
    }));
  }

  function renderAuditResultBox() {
    const box = document.getElementById('audit-result');
    if (!box) return;
    const res = cache.auditResult;
    if (!res) {
      box.innerHTML = `<div class="empty-state">${L('点击右上角「开始存储巡检」，比对 D1 数据库引用与 R2 对象，排查缺失媒体与孤儿文件（结果切页保留）。', 'Click "Run Storage Audit" above to compare D1 references against R2 objects and detect missing media or orphan files (results persist across tabs).')}</div>`;
      return;
    }

    const missingLocalCovers = res.missingLocalCovers || [];
    const missingExternalCovers = res.missingExternalCovers || [];
    const totalMissing = (res.missing?.length || 0) + missingLocalCovers.length + missingExternalCovers.length;
    const entityLabel = (t) => (t === 'album' ? L('专辑', 'Album') : (t === 'artist' ? L('歌手', 'Artist') : (t === 'artist_group' ? L('总歌手', 'Artist Group') : L('曲目', 'Track'))));
    const isAdmin = Boolean(app.getState().loggedIn);

    box.innerHTML = `
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">${L('R2 扫描对象', 'R2 Objects Scanned')}</div><div class="stat-value">${res.scannedObjects}</div></div>
        <div class="stat-card"><div class="stat-label">${L('R2 总占用', 'R2 Total Size')}</div><div class="stat-value">${formatBytes(res.totalBytes)}</div></div>
        <div class="stat-card"><div class="stat-label">${L('R2 孤儿文件', 'R2 Orphan Files')}</div><div class="stat-value">${res.orphans.length}</div></div>
        <div class="stat-card"><div class="stat-label">${L('缺失资源总计', 'Missing Assets')}</div><div class="stat-value">${totalMissing}</div></div>
      </div>
      ${cache.auditAt ? `<div class="track-sub" style="margin:-10px 0 14px">${L('上次巡检时间：', 'Last audited: ')}${esc(formatDateTime(cache.auditAt))}</div>` : ''}

      ${!res.orphans.length && !totalMissing ? `<div class="section-card"><div class="empty-state" style="padding:20px">${L('✅ D1 与 R2 存储完全一致，没有孤儿文件或缺失资源。', '✅ D1 and R2 are completely in sync — no orphan files or missing assets.')}</div></div>` : ''}

      ${missingExternalCovers.length ? `
        <div class="section-card">
          <div class="section-card-head">
            <h2>${L(`缺失的三方源封面（${missingExternalCovers.length}）`, `Missing External Covers (${missingExternalCovers.length})`)}</h2>
            <button type="button" id="audit-recover-ext-btn" class="btn btn-primary btn-sm" ${isAdmin ? '' : `disabled title="${esc(L('恢复封面需先登录管理员', 'Sign in as admin to recover covers'))}"`}>${L('一键恢复缺失三方封面', 'Recover Missing Covers')}</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('类型', 'Type')}</th><th>${L('名称', 'Title')}</th><th>${L('来源', 'Source')}</th><th>${L('缺失对象 Key', 'Missing Object Key')}</th><th style="width:84px"></th></tr></thead>
              <tbody>
                ${missingExternalCovers.slice(0, 100).map((m) => `
                  <tr class="no-row-click">
                    <td><span class="source-pill">${entityLabel(m.entityType)}</span></td>
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml(m.source)}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">${L('编辑', 'Edit')}</button>` : ''}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${res.missing.length ? `
        <div class="section-card">
          <div class="section-card-head"><h2>${L(`缺失的本地音频（${res.missing.length}）`, `Missing Local Audio (${res.missing.length})`)}</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('曲目', 'Track')}</th><th>${L('来源', 'Source')}</th><th>${L('缺失对象 Key', 'Missing Object Key')}</th><th style="width:96px"></th></tr></thead>
              <tbody>
                ${res.missing.map((m) => `
                  <tr class="no-row-click">
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml('local')}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="track" data-eid="${esc(m.id)}">${L('去替换', 'Replace')}</button>` : ''}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${missingLocalCovers.length ? `
        <div class="section-card">
          <div class="section-card-head"><h2>${L(`缺失的本地封面（${missingLocalCovers.length}）`, `Missing Local Covers (${missingLocalCovers.length})`)}</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('类型', 'Type')}</th><th>${L('名称', 'Title')}</th><th>${L('来源', 'Source')}</th><th>${L('缺失对象 Key', 'Missing Object Key')}</th><th style="width:96px"></th></tr></thead>
              <tbody>
                ${missingLocalCovers.slice(0, 100).map((m) => `
                  <tr class="no-row-click">
                    <td><span class="source-pill">${entityLabel(m.entityType)}</span></td>
                    <td><strong>${esc(m.title)}</strong></td>
                    <td>${sourceBadgeHtml('local')}</td>
                    <td><code>${esc(m.key)}</code></td>
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">${L('去补传', 'Upload')}</button>` : ''}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      ${res.orphans.length ? `
        <div class="section-card">
          <div class="section-card-head">
            <h2>${L(`R2 孤儿文件（${res.orphans.length} · 清理前二次复核数据库引用）`, `R2 Orphan Files (${res.orphans.length} · re-verified against D1 before deletion)`)}</h2>
            <button type="button" id="audit-clean-btn" class="btn btn-danger btn-sm">${L('清理全部孤儿文件', 'Clean Up All Orphan Files')}</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>${L('对象 Key', 'Object Key')}</th><th class="num-cell">${L('大小', 'Size')}</th></tr></thead>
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
      else if (etype === 'artist' || etype === 'artist_group') app.editArtist(eid);
    }));
    document.getElementById('audit-recover-ext-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/ops/audit/recover-external-covers', {
          method: 'POST',
          body: { items: missingExternalCovers },
        });
        toast(L(
          `已启动三方封面恢复任务（${missingExternalCovers.length} 项），完成后可重新巡检核验。`,
          `External cover recovery started (${missingExternalCovers.length} items). Re-run audit once finished.`,
        ));
        app.refreshTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('audit-clean-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (!await confirmDialog({
        title: L('清理 R2 孤儿文件', 'Clean Up R2 Orphan Files'),
        message: L(
          `确定永久删除 ${res.orphans.length} 个未被引用的 R2 孤儿文件？`,
          `Permanently delete ${res.orphans.length} unreferenced R2 orphan files?`,
        ),
        danger: true,
      })) return;
      await withBusy(btn, async () => {
        try {
          await api('/api/ops/audit/delete-orphans', {
            method: 'POST',
            body: { keys: res.orphans.map((o) => o.key), async: true },
          });
          toast(L(
            `已启动 R2 孤儿清理任务（${res.orphans.length} 个），可在左下角任务队列查看进度与日志。`,
            `R2 orphan cleanup started (${res.orphans.length} files). Check Task Queue for progress.`,
          ), 'success');
          app.refreshTasks();
        } catch (err) { toast(err.message, 'error'); }
      }, L('提交中…', 'Starting…'));
    });
  }

  async function runStorageAudit() {
    const box = document.getElementById('audit-result');
    const btn = document.getElementById('audit-run-btn');
    if (btn) { btn.disabled = true; btn.textContent = L('巡检扫描中…', 'Auditing…'); }
    if (box) box.innerHTML = `<div class="empty-state">${L('正在扫描 D1 引用与 R2 对象，请稍候…', 'Scanning D1 references and R2 objects, please wait…')}</div>`;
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
      if (btn) { btn.disabled = false; btn.textContent = cache.auditResult ? L('重新巡检', 'Re-run Audit') : L('开始巡检', 'Run Audit'); }
    }
  }

  async function showAuditAndHealth() {
    const main = document.getElementById('main-content');
    if (!cache.overview) {
      main.innerHTML = `<div class="empty-state">${L('正在读取实例状态与绑定信息…', 'Loading instance status and bindings…')}</div>`;
    }
    const data = await api('/api/ops/overview').catch(() => cache.overview || {});
    cache.overview = data;

    const sourceList = Array.isArray(data.sources)
      ? data.sources
      : (data.extensions || []).filter((e) => !e.kind || e.kind === 'source');
    main.innerHTML = `
      <div class="page-header">
        <h1>${L('巡检与实例状态', 'Audit & Status')}</h1>
        <div class="row-actions">
          <button type="button" class="btn btn-sm go-settings-cur">${L('修改绑定配置 →', 'Edit Bindings →')}</button>
          <button type="button" id="audit-run-btn" class="btn btn-primary">${cache.auditResult ? L('重新巡检', 'Re-run Audit') : L('开始存储巡检', 'Run Storage Audit')}</button>
        </div>
      </div>

      <div class="section-card compact-meta-card">
        <div class="meta-strip">
          <div class="meta-pill-item"><span class="meta-k">${L('站点状态', 'Status')}</span><strong>${esc(instanceStateLabel(data.status?.state))}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">${L('数据库', 'Schema')}</span><strong>${data.status?.schemaVersion != null ? `v${esc(data.status.schemaVersion)}` : '—'}</strong></div>
          <div class="meta-pill-item" title="${esc(sourceList.map((s) => s.displayName || s.label || s.id).join(L('、', ', ')))}"><span class="meta-k">${L('已接音源', 'Sources')}</span><strong>${sourceList.length}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">Worker</span><code>${esc(data.cf?.workerName || L('未配置', 'Not set'))}</code></div>
          <div class="meta-pill-item"><span class="meta-k">${L('R2 桶', 'R2 Bucket')}</span><code>${esc(data.cf?.r2Bucket || L('未配置', 'Not set'))}</code></div>
          <div class="meta-pill-item"><span class="meta-k">${L('R2 直传', 'R2 Direct')}</span><strong>${data.cf?.hasR2Direct ? L('已配置', 'Ready') : L('未配置', 'Not set')}</strong></div>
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
      cache.stagedBundleId = '';
      cache.stagedPreflight = null;
      cache.activeUpgradeTaskId = '';
    },
    showDbMaintenance,
    showWorkerUpgrade,
    showAuditAndHealth,
    syncUpgradeTask() {
      renderUpgradeTaskPanel();
    },
    onRecoverCompleted() {
      toast(L('三方封面恢复已完成，正在自动重新巡检…', 'External cover recovery finished. Re-running storage audit…'));
      runStorageAudit().catch(() => {});
    },
  };
}
