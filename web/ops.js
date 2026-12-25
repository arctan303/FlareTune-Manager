import { api, apiUpload, esc, formatBytes, formatDateTime, instanceStateLabel, sourceBadgeHtml, taskStatusMeta, toast } from './api.js';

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
        <div class="track-sub" style="margin:8px 0 12px">仅在按官方文档跨版本升级或急救时使用，执行前会自动导出本地备份。推荐优先使用「一键升级与版本」中的闭环向导。</div>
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
            ${task.status === 'running' ? `<button type="button" id="upg-cancel-btn" class="btn btn-sm btn-danger">取消</button>` : ''}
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
            已留存强制 D1 备份：<code>${esc(backup.filePath || backup.filename)}</code>
            ${backup.sha256 ? ` · sha256: <code>${esc(backup.sha256.slice(0, 16))}…</code>` : ''}
          </div>
        ` : ''}

        ${counts ? `
          <div class="readonly-box" style="margin-bottom:10px;font-size:12px">
            迁移后核心表计数：账号 <strong>${esc(counts.accounts ?? '-')}</strong> · 曲目 <strong>${esc(counts.tracks ?? '-')}</strong> · 歌单 <strong>${esc(counts.member_playlists ?? '-')}</strong> · 歌词 <strong>${esc(counts.lyric_records ?? '-')}</strong> · 总歌手 <strong>${esc(counts.artist_groups ?? '-')}</strong>
          </div>
        ` : ''}

        ${task.status === 'failed' && rollbackVer ? `
          <div class="notice-banner" style="margin-bottom:10px;border-color:var(--danger)">
            <div class="track-sub">升级未完整收口，可立即将线上 Worker 100% 流量回滚至升级前活跃版本 <code>${esc(rollbackVer.slice(0, 12))}</code>（本地 D1 备份已保存在上方路径）。</div>
            <button type="button" id="upg-quick-rollback-btn" class="btn btn-danger btn-sm" data-ver="${esc(rollbackVer)}">一键回滚至原版本</button>
          </div>
        ` : ''}

        ${task.status === 'completed' && !app.getState().loggedIn ? `
          <div class="notice-banner" style="margin-bottom:10px">
            <div class="track-sub">站点已升级并验证就绪，现在可以登录管理员账号解锁曲库管理！</div>
            <button type="button" id="upg-post-admin-login" class="btn btn-primary btn-sm">登录管理员</button>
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
      if (!confirm(`确定将线上 Worker 100% 流量立即回滚至版本 ${ver.slice(0, 12)}？`)) return;
      try {
        const rb = await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: ver } });
        toast(`已回滚至原版本（站点状态：${instanceStateLabel(rb.status?.state)}）。`);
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
          <h2>升级前体检报告：v${esc(b.version)}</h2>
          <div class="row-actions" style="gap:6px">
            <span class="source-pill ${pre.canUpgrade ? 'ok' : 'danger'}">${pre.canUpgrade ? '体检通过，可一键升级' : '存在拦截项，暂不可升级'}</span>
            <button type="button" id="upg-recheck-btn" class="btn btn-sm">重新体检</button>
          </div>
        </div>

        <div class="stat-grid">
          <div class="stat-card"><div class="stat-label">目标版本 / Schema</div><div class="stat-value">v${esc(b.version)} / v${esc(b.schemaVersion ?? '?')}</div></div>
          <div class="stat-card"><div class="stat-label">当前站点状态</div><div class="stat-value">${esc(statusText)}</div></div>
          <div class="stat-card"><div class="stat-label">包内产物</div><div class="stat-value">${b.wasmCount || 0} Wasm · ${b.assetsCount || 0} Assets</div></div>
          <div class="stat-card"><div class="stat-label">待搬迁旧歌手写真</div><div class="stat-value">${pre.legacyPhotosCount || 0} 条</div></div>
        </div>

        <div class="track-sub" style="margin:-8px 0 12px">
          来源：<strong>${esc(b.sourceLabel)}</strong> · 大小：${formatBytes(b.size)} ·
          兼容日期：<code>${esc(b.compatibilityDate || '—')}</code> ·
          包摘要：<code>${esc((b.bundleSha256 || '').slice(0, 16))}…</code>
          ${b.checksumVerified ? '<span class="source-pill ok">SHA256 已校验</span>' : '<span class="source-pill warn">仅校验包内清单</span>'}
          ${pre.activeVersionId ? ` · 回滚锚点：<code>${esc(pre.activeVersionId.slice(0, 12))}</code>` : ''}
        </div>

        ${pre.blockers?.length ? `
          <div class="form-error" style="margin-bottom:12px">
            <strong>阻断项（需先处理才能升级）：</strong>
            <ul style="margin:6px 0 0;padding-left:18px">
              ${pre.blockers.map((msg) => `<li>${esc(msg)}</li>`).join('')}
            </ul>
            <div class="row-actions" style="margin-top:8px;gap:6px">
              <button type="button" class="btn btn-sm go-settings-cur">配置实例 / L2 SETUP_SECRET →</button>
              <button type="button" class="btn btn-sm go-settings-cf">配置 CF 凭据 →</button>
            </div>
          </div>
        ` : ''}

        ${pre.warnings?.length ? `
          <div class="notice-banner" style="margin-bottom:12px">
            <div class="track-sub">
              <strong>提醒：</strong>${pre.warnings.map((w) => esc(w)).join('；')}
            </div>
          </div>
        ` : ''}

        <div class="form-row-2" style="margin-bottom:14px">
          <div class="sub-item-card">
            <div style="font-weight:600;margin-bottom:6px">必需绑定核验（${bc.requiredChecks.length}）</div>
            ${bc.requiredChecks.map((c) => `
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                <span>${c.present ? '✅' : '❌'} <code>${esc(c.name)}</code></span>
                <span class="track-sub">${esc(c.type)}</span>
              </div>
            `).join('') || '<div class="track-sub">无必需绑定声明</div>'}
          </div>
          <div class="sub-item-card">
            <div style="font-weight:600;margin-bottom:6px">可选绑定核验（${bc.optionalChecks.length}）</div>
            ${bc.optionalChecks.map((c) => `
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                <span>${c.present ? '✅' : '⚪'} <code>${esc(c.name)}</code></span>
                <span class="track-sub">${esc(c.type)}${c.classMismatch ? ' (类名不同)' : ''}</span>
              </div>
            `).join('') || '<div class="track-sub">无可选绑定声明</div>'}
          </div>
        </div>

        <div class="form-actions" style="justify-content:space-between;flex-wrap:wrap;align-items:center">
          <div class="track-sub">
            升级流程不可跳过强制 D1 备份；将按序执行「强制备份 → R2 写真搬迁 → 部署新包 → L2 分步迁移 → 探活校验」。
          </div>
          <button type="button" id="upg-start-btn" class="btn btn-primary" ${pre.canUpgrade ? '' : 'disabled'}>
            开始闭环一键升级至 v${esc(b.version)}
          </button>
        </div>
      </div>
    `;
    bindSettingsLinks(box);

    document.getElementById('upg-recheck-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '体检中…';
      try {
        const res = await api('/api/ops/upgrade/preflight', {
          method: 'POST',
          body: { bundleId: cache.stagedBundleId },
        });
        cache.stagedPreflight = res.preflight;
        renderPreflightPanel();
        toast(res.preflight.canUpgrade ? '体检通过！' : '仍有阻断项，请查看报告。', res.preflight.canUpgrade ? 'info' : 'error');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '重新体检';
      }
    });

    document.getElementById('upg-start-btn')?.addEventListener('click', async () => {
      if (!confirm(`确定开始一键升级至 v${b.version}？\n将强制先导出 D1 备份并无损搬迁旧版歌手写真，然后更新 Worker 并执行数据库迁移。`)) return;
      try {
        const res = await api('/api/ops/upgrade/run', {
          method: 'POST',
          body: { bundleId: cache.stagedBundleId },
        });
        cache.activeUpgradeTaskId = res.task.id;
        toast('闭环一键升级任务已启动！');
        await app.refreshTasks();
        renderUpgradeTaskPanel();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function showWorkerUpgrade({ forceReload = false } = {}) {
    const main = document.getElementById('main-content');
    if (!cache.workerReleases || forceReload) {
      main.innerHTML = '<div class="empty-state">正在查询 GitHub Releases、实例状态与 Worker 历史版本…</div>';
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
        <h1>一键升级与 Worker 版本</h1>
        <div class="row-actions" style="gap:8px">
          <button type="button" class="btn btn-sm go-settings-cur">三层凭据与绑定 →</button>
          <button type="button" id="worker-refresh-btn" class="btn btn-sm">刷新</button>
        </div>
      </div>

      <div class="section-card compact-meta-card">
        <div class="meta-strip">
          <div class="meta-pill-item"><span class="meta-k">站点状态</span><strong>${esc(instanceStateLabel(overview.status?.state))}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">服务端版本</span><strong>${esc(overview.status?.serverVersion || '1.0.x / 未知')}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">数据库 Schema</span><strong>${overview.status?.schemaVersion != null ? `v${esc(overview.status.schemaVersion)}` : '—'}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">L2 SETUP_SECRET</span><span class="source-pill ${overview.instance?.savedSetupSecret ? 'ok' : 'warn'}">${overview.instance?.savedSetupSecret ? '已配置' : '未配置'}</span></div>
          <div class="meta-pill-item"><span class="meta-k">L3 Cloudflare</span><span class="source-pill ${cfReady ? 'ok' : 'warn'}">${cfReady ? esc(overview.cf.workerName) : '未就绪'}</span></div>
        </div>
      </div>

      ${!cfReady ? cfRequiredBanner('一键升级向导需要先配置 L3 Cloudflare API Token 并绑定 Worker 名称（站点 503 / 待升级时也可直接配置）。') : ''}

      <div id="upgrade-task-panel"></div>
      <div id="upgrade-preflight-panel"></div>

      <div class="section-card">
        <div class="section-card-head">
          <h2>步骤 1：选择官方预构建包或导入本地离线包</h2>
          <span class="source-pill">方案 A 闭环升级</span>
        </div>

        <div class="sub-item-card" style="margin-bottom:14px">
          <div style="font-weight:600;margin-bottom:6px">方式 A：导入本地离线预构建包（<code>flaretune-server-v*.tar.gz</code>）</div>
          <div class="toolbar-row" style="gap:8px;align-items:center">
            <input type="file" id="upg-local-file" accept=".tar.gz,.tgz,application/gzip" />
            <input type="text" id="upg-local-sha" class="search-input" style="max-width:340px" placeholder="可选：粘贴期望的 64 位 SHA256 校验和" />
            <button type="button" id="upg-local-stage-btn" class="btn btn-primary btn-sm" ${cfReady ? '' : 'disabled'}>解析并体检离线包</button>
          </div>
        </div>

        <div style="font-weight:600;margin-bottom:8px">方式 B：从官方 GitHub Releases 自动拉取并校验 SHA256</div>
        ${releasesRes.releases?.length ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>版本</th><th class="num-cell">发布时间</th><th>构建产物</th><th>操作</th></tr></thead>
              <tbody>
                ${releasesRes.releases.map((r) => `
                  <tr class="no-row-click">
                    <td><strong>${esc(r.tag)}</strong></td>
                    <td class="num-cell">${esc(r.publishedAt?.slice(0, 10) || '—')}</td>
                    <td>
                      ${r.hasPrebuiltBundle
                        ? `<span class="source-pill ok">预构建包 (${formatBytes(r.bundleAsset?.size || 0)})</span>`
                        : '<span class="track-sub">源码发行</span>'}
                    </td>
                    <td class="nowrap-cell">
                      <div class="row-actions" style="gap:6px">
                        ${r.hasPrebuiltBundle
                          ? `<button type="button" class="btn btn-primary btn-sm upg-stage-release-btn" data-tag="${esc(r.tag)}" ${cfReady ? '' : 'disabled'}>拉取并体检</button>`
                          : ''}
                        <a class="btn btn-sm" href="${esc(r.htmlUrl)}" target="_blank" rel="noreferrer">发行页 ↗</a>
                      </div>
                    </td>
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
    renderPreflightPanel();
    renderUpgradeTaskPanel();

    document.getElementById('worker-refresh-btn')?.addEventListener('click', () => {
      showWorkerUpgrade({ forceReload: true }).catch((err) => toast(err.message, 'error'));
    });

    main.querySelectorAll('.upg-stage-release-btn').forEach((btn) => btn.addEventListener('click', async () => {
      const tag = btn.dataset.tag;
      btn.disabled = true;
      btn.textContent = '拉取校验中…';
      try {
        const res = await api('/api/ops/upgrade/stage-release', {
          method: 'POST',
          body: { releaseTag: tag },
        });
        cache.stagedBundleId = res.bundleId;
        cache.stagedPreflight = res.preflight;
        renderPreflightPanel();
        toast(res.preflight.canUpgrade
          ? `已拉取并校验 ${tag}，体检全部通过！`
          : `已拉取 ${tag}，请先处理体检报告中的阻断项。`, res.preflight.canUpgrade ? 'info' : 'error');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '拉取并体检';
      }
    }));

    document.getElementById('upg-local-stage-btn')?.addEventListener('click', async (e) => {
      const fileInput = document.getElementById('upg-local-file');
      const shaInput = document.getElementById('upg-local-sha');
      const file = fileInput?.files?.[0];
      if (!file) return toast('请先选择本地 .tar.gz 预构建包文件。', 'error');
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '解析校验中…';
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
        toast(res.preflight.canUpgrade
          ? `本地离线包 ${file.name} 校验并体检通过！`
          : `本地离线包已解析，请先处理体检阻断项。`, res.preflight.canUpgrade ? 'info' : 'error');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '解析并体检离线包';
      }
    });

    main.querySelectorAll('.rollback-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm(`确定将线上 Worker 100% 流量切回版本 ${btn.dataset.ver.slice(0, 12)}？`)) return;
      try {
        const res = await api('/api/ops/worker/rollback', { method: 'POST', body: { versionId: btn.dataset.ver } });
        toast(`已提交 Worker 版本回滚部署（当前状态：${instanceStateLabel(res.status?.state)}）。`);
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
    const entityLabel = (t) => (t === 'album' ? '专辑' : (t === 'artist' ? '歌手' : (t === 'artist_group' ? '总歌手' : '曲目')));
    const isAdmin = Boolean(app.getState().loggedIn);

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
            <button type="button" id="audit-recover-ext-btn" class="btn btn-primary btn-sm" ${isAdmin ? '' : 'disabled title="恢复封面需先登录 L1 管理员"'}>一键恢复缺失三方封面</button>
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
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">编辑</button>` : ''}</td>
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
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="track" data-eid="${esc(m.id)}">去替换</button>` : ''}</td>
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
                    <td>${isAdmin ? `<button type="button" class="btn btn-sm audit-edit-entity" data-etype="${esc(m.entityType)}" data-eid="${esc(m.id)}">去补传</button>` : ''}</td>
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
      toast('三方封面恢复已完成，正在自动重新巡检…');
      runStorageAudit().catch(() => {});
    },
  };
}
