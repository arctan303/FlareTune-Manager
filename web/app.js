import { api, coverSrc, esc, formatDuration, setCsrf, setSourceRegistry, sourceShortLabel, toast } from './api.js';
import { createCatalogController } from './catalog.js';
import { createOpsController } from './ops.js';
import { createSettingsController } from './settings.js';

let appState = {
  loggedIn: false,
  opsConnected: false,
  connectionMode: 'disconnected',
  instances: [],
  cfProfiles: [],
  activeInstance: null,
  lastInstanceId: null,
  tasks: [],
};
let currentView = 'catalog';
let taskPollTimer = null;
let autoConnectAttempted = false;
let skipAutoConnect = false;
let prevRunningTaskIds = new Set();

// Theme
const savedTheme = localStorage.getItem('ft_manager_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = savedTheme;
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('ft_manager_theme', next);
}

// Centered Dialog helpers
function openDialog(title, html, opts = {}) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  const panel = document.querySelector('#modal-backdrop .modal-panel');
  panel?.classList.toggle('modal-lg', opts.size === 'lg');
  document.getElementById('modal-backdrop').classList.remove('hidden');
}
function closeDialog() {
  document.getElementById('modal-backdrop').classList.add('hidden');
}
document.getElementById('modal-close-btn')?.addEventListener('click', closeDialog);
document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeDialog();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closePopover();
    closeDialog();
  }
});

// Mini Audio Preview Player
const audioEl = document.getElementById('audio-el');
const playerBar = document.getElementById('player-bar');
const playBtn = document.getElementById('player-play-btn');
const seekInput = document.getElementById('player-seek');
const volInput = document.getElementById('player-volume');
audioEl.volume = Number(volInput.value);

function startPlayback({ url, title, artist, source, coverUrl }) {
  playerBar.classList.remove('hidden');
  document.body.classList.add('player-open');
  document.getElementById('player-title').textContent = title || '未命名曲目';
  document.getElementById('player-artist').textContent = artist || '未知歌手';
  const badge = document.getElementById('player-source');
  badge.textContent = sourceShortLabel(source);
  badge.className = 'source-pill';
  const cover = document.getElementById('player-cover');
  if (coverUrl) { cover.src = coverUrl; cover.classList.remove('hidden'); }
  else { cover.classList.add('hidden'); }
  audioEl.src = url;
  audioEl.play().catch(() => toast('音频开始播放失败，请检查权限或文件格式。', 'error'));
}

playBtn?.addEventListener('click', () => {
  if (audioEl.paused) audioEl.play().catch(() => {});
  else audioEl.pause();
});
audioEl.addEventListener('play', () => { playBtn.textContent = '暂停'; });
audioEl.addEventListener('pause', () => { playBtn.textContent = '播放'; });
audioEl.addEventListener('timeupdate', () => {
  document.getElementById('player-current').textContent = formatDuration(audioEl.currentTime);
  if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    document.getElementById('player-duration').textContent = formatDuration(audioEl.duration);
    seekInput.value = String((audioEl.currentTime / audioEl.duration) * 100);
  }
});
seekInput?.addEventListener('input', () => {
  if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    audioEl.currentTime = (Number(seekInput.value) / 100) * audioEl.duration;
  }
});
volInput?.addEventListener('input', () => { audioEl.volume = Number(volInput.value); });
document.getElementById('player-close-btn')?.addEventListener('click', () => {
  audioEl.pause();
  audioEl.removeAttribute('src');
  playerBar.classList.add('hidden');
  document.body.classList.remove('player-open');
});

// Bottom-left Instance Switcher Popover
const popover = document.getElementById('switcher-popover');
const switcherBtn = document.getElementById('instance-switcher-btn');
function closePopover() {
  popover?.classList.add('hidden');
  switcherBtn?.setAttribute('aria-expanded', 'false');
}
function togglePopover() {
  if (!popover) return;
  const opening = popover.classList.contains('hidden');
  if (!opening) return closePopover();
  const { instances, activeInstance } = appState;
  const isDark = document.documentElement.dataset.theme === 'dark';
  popover.innerHTML = `
    <div class="popover-label">切换实例</div>
    ${instances.map((inst) => `
      <button type="button" class="popover-item ${inst.id === activeInstance?.id ? 'active' : ''}" data-sw-id="${esc(inst.id)}">
        <span>${esc(inst.name)}</span>
        <span class="track-sub">${inst.id === activeInstance?.id ? '当前' : '切换'}</span>
      </button>
    `).join('')}
    <div class="popover-sep"></div>
    ${!appState.loggedIn && appState.opsConnected ? `
      <button type="button" class="popover-item" id="pop-admin-login">
        <span>登录管理员解锁曲库</span>
        <span class="track-sub">L1</span>
      </button>
    ` : ''}
    <button type="button" class="popover-item" id="pop-toggle-theme">
      <span>外观主题</span>
      <span class="track-sub">${isDark ? '深色 → 浅色' : '浅色 → 深色'}</span>
    </button>
    <button type="button" class="popover-item danger" id="pop-disconnect">退出 / 断开当前实例</button>
  `;
  popover.classList.remove('hidden');
  switcherBtn?.setAttribute('aria-expanded', 'true');

  popover.querySelectorAll('[data-sw-id]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.swId;
    closePopover();
    if (id !== activeInstance?.id) await switchInstance(id);
  }));
  document.getElementById('pop-admin-login')?.addEventListener('click', () => {
    closePopover();
    openQuickAdminLogin();
  });
  document.getElementById('pop-toggle-theme')?.addEventListener('click', () => {
    toggleTheme();
    closePopover();
  });
  document.getElementById('pop-disconnect')?.addEventListener('click', async () => {
    closePopover();
    skipAutoConnect = true;
    await api('/api/disconnect', { method: 'POST' });
    catalogCtrl.reset();
    opsCtrl.reset();
    settingsCtrl.reset();
    await refreshState();
  });
}
switcherBtn?.addEventListener('click', (e) => { e.stopPropagation(); togglePopover(); });
document.addEventListener('click', (e) => {
  if (!popover?.contains(e.target) && e.target !== switcherBtn) closePopover();
});

async function switchInstance(instanceId, forceSwitch = false) {
  try {
    const res = await api('/api/connect', { method: 'POST', body: { instanceId, forceSwitch } });
    setCsrf(res.csrf);
    catalogCtrl.reset();
    opsCtrl.reset();
    settingsCtrl.reset();
    prevRunningTaskIds.clear();
    toast(`已切换到实例「${res.instance.name}」`);
    await refreshState();
    await navigate('catalog');
  } catch (err) {
    if (err.code === 'ACTIVE_TASKS' && confirm(`${err.message}\n是否强制中止任务并切换？`)) {
      return switchInstance(instanceId, true);
    }
    if (err.code === 'UPGRADE_REQUIRED' || err.status === 503) {
      if (confirm(`${err.message}\n是否直接进入「运维直连模式」执行一键升级、备份或回滚？`)) {
        return connectOps({ instanceId, forceSwitch: true });
      }
    }
    toast(err.message, 'error');
  }
}

async function connectOps(payload, targetView = 'worker') {
  try {
    const res = await api('/api/connect-ops', { method: 'POST', body: payload });
    setCsrf(res.csrf);
    catalogCtrl.reset();
    opsCtrl.reset();
    settingsCtrl.reset();
    prevRunningTaskIds.clear();
    toast(`已以运维直连模式连接「${res.instance.name}」`);
    await refreshState();
    await navigate(targetView);
    return true;
  } catch (err) {
    if (err.code === 'ACTIVE_TASKS' && confirm(`${err.message}\n是否强制中止任务并切换？`)) {
      return connectOps({ ...payload, forceSwitch: true }, targetView);
    }
    toast(err.message, 'error');
    return false;
  }
}

function openQuickAdminLogin() {
  const inst = appState.activeInstance;
  if (!inst) return;
  openDialog(`管理员登录：${inst.name}`, `
    <form id="quick-admin-login-form" class="form-stack">
      <div class="readonly-box">实例地址：<code>${esc(inst.baseUrl)}</code></div>
      <label class="field"><span>管理员账号</span><input name="username" value="${esc(inst.username || '')}" required /></label>
      <label class="field"><span>管理员密码（${inst.savedPassword ? '已保存，留空使用已存密码' : '必填'}）</span><input name="password" type="password" ${inst.savedPassword ? '' : 'required'} /></label>
      <label class="check-row"><input type="checkbox" name="rememberPassword" checked /><span>保存密码至本机系统凭据库</span></label>
      <div id="quick-login-error" class="form-error hidden"></div>
      <div class="form-actions">
        <button type="button" id="quick-login-cancel" class="btn">取消</button>
        <button type="submit" class="btn btn-primary">登录管理员</button>
      </div>
    </form>
  `);
  document.getElementById('quick-login-cancel')?.addEventListener('click', closeDialog);
  document.getElementById('quick-admin-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('quick-login-error');
    errEl?.classList.add('hidden');
    const fd = new FormData(e.currentTarget);
    try {
      const res = await api('/api/connect', {
        method: 'POST',
        body: {
          instanceId: inst.id,
          username: String(fd.get('username') || '').trim(),
          password: String(fd.get('password') || '') || undefined,
          rememberPassword: fd.get('rememberPassword') === 'on',
          forceSwitch: true,
        },
      });
      setCsrf(res.csrf);
      closeDialog();
      toast(`已登录管理员账号，完整曲库功能已解锁。`);
      await refreshState();
      await navigate(currentView);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    }
  });
}

const appContext = {
  getState: () => appState,
  currentView: () => currentView,
  openDialog,
  closeDialog,
  refreshState,
  refreshTasks,
  switchInstance,
  connectOps,
  openQuickAdminLogin,
  toggleTheme,
  openSettings,
  navigate,
  setHash(hash) {
    const clean = hash.startsWith('#') ? hash : `#${hash}`;
    if (location.hash !== clean) history.replaceState(null, '', clean);
  },
  editTrack(trackOrId, onSaved) {
    return catalogCtrl.openTrackEditor(trackOrId, onSaved);
  },
  editArtist(artistOrId, onSaved) {
    return catalogCtrl.openArtistEditor(artistOrId, onSaved);
  },
  editAlbum(albumOrId, onSaved) {
    return catalogCtrl.openAlbumEditor(albumOrId, onSaved);
  },
  playRemoteTrack(track) {
    const url = `/api/media/track/${encodeURIComponent(track.id)}`;
    if (audioEl.src === new URL(url, location.href).href) {
      if (audioEl.paused) audioEl.play().catch(() => toast('音频开始播放失败，请检查权限或文件格式。', 'error'));
      else audioEl.pause();
      return;
    }
    startPlayback({
      url,
      title: track.title,
      artist: track.artist,
      source: track.source || 'local',
      coverUrl: coverSrc(track.coverUrl),
    });
  },
  playLocalFile(file) {
    const url = `/api/local/file/${encodeURIComponent(file.id)}/audio`;
    if (audioEl.src === new URL(url, location.href).href) {
      if (audioEl.paused) audioEl.play().catch(() => toast('音频开始播放失败，请检查权限或文件格式。', 'error'));
      else audioEl.pause();
      return;
    }
    startPlayback({
      url,
      title: file.title,
      artist: file.artist,
      source: 'local-file',
      coverUrl: file.hasCover ? `/api/local/file/${encodeURIComponent(file.id)}/cover` : '',
    });
  },
};

const catalogCtrl = createCatalogController(appContext);
const opsCtrl = createOpsController(appContext);
const settingsCtrl = createSettingsController(appContext);

function syncSidebarActive(view) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  document.getElementById('settings-shortcut-btn')?.classList.toggle('active', view === 'settings');
  document.getElementById('sidebar-tasks-card')?.classList.toggle('active', view === 'tasks');
}

function openSettings(tab = 'current') {
  currentView = 'settings';
  closeDialog();
  closePopover();
  syncSidebarActive('settings');
  appContext.setHash(`settings/${tab}`);
  settingsCtrl.showSettings(tab);
}

function parseHashRoute() {
  const raw = (location.hash || '').replace(/^#\/?/u, '').trim();
  if (!raw) return { view: 'catalog', sub: '' };
  const [view, sub = ''] = raw.split('/');
  const valid = new Set(['catalog', 'ingest', 'db', 'worker', 'audit', 'tasks', 'settings']);
  if (valid.has(view)) return { view, sub };
  if (view === 'backups' || view === 'db-upgrade') return { view: 'db', sub: '' };
  if (view === 'health') return { view: 'audit', sub: '' };
  if (view === 'loudness') return { view: 'catalog', sub: 'loudness' };
  return { view: 'catalog', sub: '' };
}

async function navigate(view, sub = '') {
  currentView = view;
  closeDialog();
  closePopover();
  syncSidebarActive(view);
  appContext.setHash(sub ? `${view}/${sub}` : view);
  if (!appState.loggedIn && appState.opsConnected && (view === 'catalog' || view === 'ingest')) {
    const main = document.getElementById('main-content');
    main.innerHTML = `
      <div class="page-header"><h1>${view === 'ingest' ? '批量入库' : '曲库管理'}</h1></div>
      <div class="section-card">
        <div class="section-card-head">
          <h2>当前为运维直连模式（未登录 L1 管理员）</h2>
          <span class="source-pill warn">运维直连</span>
        </div>
        <p class="track-sub" style="margin:0 0 14px">
          运维直连模式可在站点 <code>503</code> / <code>upgrade_required</code> / <code>setup_required</code> / <code>recovery_required</code> 时直接完成备份、一键升级、回滚与存储巡检。
          如需管理歌曲、歌手、专辑与批量入库，请在站点就绪后登录管理员账号。
        </p>
        <div class="row-actions" style="gap:8px;flex-wrap:wrap">
          <button type="button" id="ops-mode-go-upgrade" class="btn btn-primary">前往一键升级向导 →</button>
          <button type="button" id="ops-mode-admin-login" class="btn">登录管理员解锁曲库</button>
          <button type="button" id="ops-mode-go-settings" class="btn">配置三层凭据</button>
        </div>
      </div>
    `;
    document.getElementById('ops-mode-go-upgrade')?.addEventListener('click', () => navigate('worker'));
    document.getElementById('ops-mode-admin-login')?.addEventListener('click', openQuickAdminLogin);
    document.getElementById('ops-mode-go-settings')?.addEventListener('click', () => openSettings('current'));
    return;
  }
  try {
    if (view === 'catalog') await catalogCtrl.showCatalog(sub);
    else if (view === 'ingest') catalogCtrl.showIngest();
    else if (view === 'db') await opsCtrl.showDbMaintenance();
    else if (view === 'worker') await opsCtrl.showWorkerUpgrade();
    else if (view === 'audit') await opsCtrl.showAuditAndHealth();
    else if (view === 'tasks') await settingsCtrl.showTasks();
    else if (view === 'settings') await settingsCtrl.showSettings(sub || 'current');
  } catch (err) {
    document.getElementById('main-content').innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
  }
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => navigate(btn.dataset.view));
});
document.getElementById('settings-shortcut-btn')?.addEventListener('click', () => openSettings('current'));
document.getElementById('sidebar-tasks-card')?.addEventListener('click', () => navigate('tasks'));

function updateTaskDock(tasks) {
  const card = document.getElementById('sidebar-tasks-card');
  const titleEl = document.getElementById('task-dock-title');
  const countEl = document.getElementById('task-dock-count');
  const subEl = document.getElementById('task-dock-sub');
  const trackEl = document.getElementById('task-dock-track');
  const fillEl = document.getElementById('task-dock-fill');
  if (!card) return;

  const running = tasks.filter((t) => t.status === 'running');
  const failed = tasks.filter((t) => t.status === 'failed');
  card.classList.remove('is-running', 'has-error', 'is-done', 'is-idle');

  if (running.length) {
    const active = running[0];
    const done = Number(active.done || 0);
    const total = Number(active.total || 0);
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 35;
    card.classList.add('is-running');
    titleEl.textContent = active.title || '后台任务运行中';
    countEl.textContent = total > 0 ? `${done}/${total}` : `${running.length} 进行中`;
    subEl.textContent = running.length > 1 ? `另有 ${running.length - 1} 项任务排队中` : (active.logs?.at(-1)?.message || '正在处理…');
    trackEl.classList.remove('hidden');
    fillEl.style.width = `${pct}%`;
    return;
  }

  trackEl.classList.add('hidden');
  if (failed.length) {
    const latestErr = failed[0];
    card.classList.add('has-error');
    titleEl.textContent = '任务队列异常';
    countEl.textContent = `${failed.length} 项失败`;
    subEl.textContent = latestErr.error || `${latestErr.title} 执行失败 · 点击查看`;
    return;
  }

  if (tasks.length) {
    const latest = tasks[0];
    card.classList.add('is-done');
    titleEl.textContent = '任务队列';
    countEl.textContent = '已完成';
    subEl.textContent = latest.title || '最近任务已完成';
    return;
  }

  titleEl.textContent = '任务队列';
  countEl.textContent = '空闲';
  subEl.textContent = '暂无后台任务';
  card.classList.add('is-idle');
}

async function refreshTasks() {
  if (!appState.loggedIn && !appState.opsConnected) return;
  try {
    const res = await api('/api/tasks');
    const list = res.tasks || [];
    const nowRunning = new Set(list.filter((t) => t.status === 'running').map((t) => t.id));
    const justFinished = list.filter((t) => prevRunningTaskIds.has(t.id) && t.status !== 'running');
    prevRunningTaskIds = nowRunning;

    appState.tasks = list;
    updateTaskDock(list);
    if (currentView === 'tasks') settingsCtrl.syncTasks(list);
    if (currentView === 'worker') opsCtrl.syncUpgradeTask?.(list);

    for (const task of justFinished) {
      if (task.status === 'completed') {
        toast(`后台任务已完成：${task.title}`);
        if (currentView === 'db' && ['d1-backup', 'd1-migrate', 'backup', 'db-migrate', 'site-upgrade'].includes(task.kind)) {
          opsCtrl.showDbMaintenance({ silent: true }).catch(() => {});
        } else if (currentView === 'worker' && ['site-upgrade', 'migrate-artist-photos'].includes(task.kind)) {
          opsCtrl.showWorkerUpgrade({ forceReload: true }).catch(() => {});
        } else if (currentView === 'catalog' && ['loudness-backfill', 'loudness', 'reconcile', 'ingest', 'lyrics-scrape'].includes(task.kind)) {
          catalogCtrl.refreshActiveView().catch(() => {});
        } else if (currentView === 'audit' && task.kind === 'recover-covers') {
          opsCtrl.onRecoverCompleted();
        }
      } else if (task.status === 'failed') {
        toast(`后台任务失败：${task.title}`, 'error');
        if (currentView === 'worker' && ['site-upgrade', 'migrate-artist-photos'].includes(task.kind)) {
          opsCtrl.syncUpgradeTask?.(list);
        }
      }
    }
  } catch { /* ignore polling error */ }
}

document.getElementById('gate-ops-btn')?.addEventListener('click', async () => {
  const form = document.getElementById('gate-connect-form');
  const errBox = document.getElementById('gate-error');
  errBox.classList.add('hidden');
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  const baseUrl = String(fd.get('baseUrl') || '').trim();
  const username = String(fd.get('username') || '').trim();
  if (!name || !baseUrl) {
    errBox.textContent = '运维直连模式至少需要填写「站点备注名」和「站点网址」。';
    errBox.classList.remove('hidden');
    return;
  }
  await connectOps({ name, baseUrl, username }, 'worker');
});

document.getElementById('gate-connect-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = document.getElementById('gate-error');
  errBox.classList.add('hidden');
  const fd = new FormData(e.currentTarget);
  const name = String(fd.get('name') || '').trim();
  const baseUrl = String(fd.get('baseUrl') || '').trim();
  const username = String(fd.get('username') || '').trim();
  const password = String(fd.get('password') || '');
  if (!username || !password) {
    errBox.textContent = '管理员登录需要填写用户名和密码；若站点当前不可登录，请点击左侧「仅运维 / 升级直连」。';
    errBox.classList.remove('hidden');
    return;
  }
  try {
    const res = await api('/api/connect', {
      method: 'POST',
      body: {
        name,
        baseUrl,
        username,
        password,
        rememberPassword: fd.get('rememberPassword') === 'on',
      },
    });
    setCsrf(res.csrf);
    toast(`已连接到实例「${res.instance.name}」`);
    await refreshState();
    await navigate('catalog');
  } catch (err) {
    errBox.innerHTML = `
      <div>${esc(err.message)}</div>
      <div style="margin-top:8px">
        <button type="button" id="gate-err-ops-fallback" class="btn btn-sm">进入运维直连模式（执行升级 / 备份 / 回滚）</button>
      </div>
    `;
    errBox.classList.remove('hidden');
    document.getElementById('gate-err-ops-fallback')?.addEventListener('click', () => {
      connectOps({ name, baseUrl, username }, 'worker');
    });
  }
});

async function refreshState() {
  const data = await api('/api/state');
  if (data.loggedIn) {
    try {
      const srcRes = await api('/api/catalog/sources');
      data.sources = srcRes.sources || [];
    } catch {
      data.sources = [];
    }
    setSourceRegistry(data.sources);
  } else {
    data.sources = [];
    setSourceRegistry([]);
  }
  appState = { ...appState, ...data };
  setCsrf(data.csrf);
  document.getElementById('version-badge').textContent = data.version || '1.1.0';

  const gate = document.getElementById('connect-gate');
  const shell = document.getElementById('shell');
  const isConnected = Boolean(data.loggedIn || data.opsConnected);
  if (!isConnected) {
    gate.classList.remove('hidden');
    shell.classList.add('hidden');
    clearInterval(taskPollTimer);
    taskPollTimer = null;
    const cfMap = new Map((data.cfProfiles || []).map((c) => [c.id, c]));
    const container = document.getElementById('gate-profiles');
    container.innerHTML = data.instances?.length ? data.instances.map((inst) => {
      const cf = inst.cfProfileId ? cfMap.get(inst.cfProfileId) : null;
      return `
      <div class="gate-profile-card" style="cursor:default">
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;display:flex;align-items:center;gap:6px">
            <span>${esc(inst.name)}</span>
            <span class="tier-dots">
              <span class="tier-dot ${inst.savedPassword ? 'on' : ''}" title="${inst.savedPassword ? 'L1 密码已保存' : 'L1 未保存密码'}"></span>
              <span class="tier-dot ${inst.savedSetupSecret ? 'on' : ''}" title="${inst.savedSetupSecret ? 'L2 SETUP_SECRET 已保存' : 'L2 未保存 SETUP_SECRET'}"></span>
              <span class="tier-dot ${cf?.savedApiToken ? 'on' : ''}" title="${cf?.savedApiToken ? 'L3 Cloudflare API 已就绪' : 'L3 未配置 Cloudflare'}"></span>
            </span>
          </div>
          <div class="track-sub">${esc(inst.baseUrl)}${inst.username ? ` · ${esc(inst.username)}` : ''}</div>
        </div>
        <div class="row-actions" style="gap:6px">
          <button type="button" class="btn btn-sm gate-ops-inst" data-inst-id="${esc(inst.id)}" title="免登录进入升级/备份/回滚面板">运维直连</button>
          <button type="button" class="btn btn-primary btn-sm gate-login-inst" data-inst-id="${esc(inst.id)}">${inst.savedPassword ? '一键登录' : '登录'}</button>
        </div>
      </div>`;
    }).join('') : '';
    container.querySelectorAll('.gate-login-inst').forEach((btn) => btn.addEventListener('click', () => switchInstance(btn.dataset.instId)));
    container.querySelectorAll('.gate-ops-inst').forEach((btn) => btn.addEventListener('click', () => connectOps({ instanceId: btn.dataset.instId }, 'worker')));
    return;
  }

  gate.classList.add('hidden');
  shell.classList.remove('hidden');
  const inst = data.activeInstance;
  const cf = data.cfProfiles.find((c) => c.id === inst?.cfProfileId);
  document.getElementById('active-instance-initial').textContent = (inst?.name || 'F').slice(0, 1).toUpperCase();
  document.getElementById('active-instance-name').textContent = inst?.name || '已连接实例';
  document.getElementById('active-instance-host').textContent = `${!data.loggedIn ? '[运维] ' : ''}${inst?.baseUrl?.replace(/^https?:\/\//u, '') || ''}`;
  document.getElementById('active-instance-dots').innerHTML = `
    <span class="tier-dot ${data.loggedIn ? 'on' : ''}" title="${data.loggedIn ? 'L1 管理员已登录' : 'L1 未登录（当前为运维直连模式）'}"></span>
    <span class="tier-dot ${inst?.savedSetupSecret ? 'on' : ''}" title="${inst?.savedSetupSecret ? 'L2 SETUP_SECRET 已配置' : 'L2 未配置 SETUP_SECRET'}"></span>
    <span class="tier-dot ${cf?.savedApiToken ? 'on' : ''}" title="${cf?.savedApiToken ? 'L3 Cloudflare API 已就绪' : 'L3 未配置 Cloudflare 凭据'}"></span>
  `;
  if (!taskPollTimer) {
    taskPollTimer = setInterval(refreshTasks, 2500);
    refreshTasks();
  }
}

async function tryAutoConnect() {
  if (appState.loggedIn || appState.opsConnected || autoConnectAttempted || skipAutoConnect) return false;
  autoConnectAttempted = true;
  const instances = appState.instances || [];
  let target = appState.lastInstanceId
    ? instances.find((i) => i.id === appState.lastInstanceId && i.savedPassword)
    : null;
  if (!target) {
    const withPwd = instances.filter((i) => i.savedPassword);
    if (withPwd.length === 1) target = withPwd[0];
  }
  if (!target) return false;

  const errBox = document.getElementById('gate-error');
  const profilesBox = document.getElementById('gate-profiles');
  if (profilesBox) {
    profilesBox.innerHTML = `<div class="gate-profile-card" style="justify-content:center;cursor:default"><span class="track-sub">正在自动连接到「${esc(target.name)}」…</span></div>`;
  }
  try {
    const res = await api('/api/connect', { method: 'POST', body: { instanceId: target.id } });
    setCsrf(res.csrf);
    await refreshState();
    const route = parseHashRoute();
    await navigate(route.view, route.sub);
    return true;
  } catch (err) {
    if (errBox) {
      errBox.innerHTML = `
        <div>自动连接「${esc(target.name)}」失败：${esc(err.message)}</div>
        <div style="margin-top:8px">
          <button type="button" id="gate-auto-ops-fallback" class="btn btn-sm">以运维直连模式进入「${esc(target.name)}」</button>
        </div>
      `;
      errBox.classList.remove('hidden');
      document.getElementById('gate-auto-ops-fallback')?.addEventListener('click', () => {
        connectOps({ instanceId: target.id }, 'worker');
      });
    }
    await refreshState();
    return false;
  }
}

refreshState().then(async () => {
  if (appState.loggedIn || appState.opsConnected) {
    const route = parseHashRoute();
    const targetView = (!appState.loggedIn && (route.view === 'catalog' || route.view === 'ingest')) ? 'worker' : route.view;
    navigate(targetView, route.sub);
  } else {
    await tryAutoConnect();
  }
});
