import { api, confirmDialog, coverSrc, esc, formatDuration, setCsrf, setSourceRegistry, sourceShortLabel, toast, withBusy } from './api.js';
import { L, applyStaticI18n, getLang, onLangChange, toggleLang } from './i18n.js';
import { hydrateTableColumns } from './table-columns.js';
import { createCatalogController } from './catalog.js';
import { createOpsController } from './ops.js';
import { createSettingsController } from './settings.js';

applyStaticI18n();
document.getElementById('gate-lang-btn')?.addEventListener('click', () => toggleLang());

let appState = {
  loggedIn: false,
  opsConnected: false,
  connectionMode: 'disconnected',
  instances: [],
  cfProfiles: [],
  activeInstance: null,
  lastInstanceId: null,
  tasks: [],
  updateInfo: null,
};
let currentView = 'catalog';
let lastNonSettingsView = 'catalog';
let currentSettingsTab = 'current';
let taskPollTimer = null;
let autoConnectAttempted = false;
let skipAutoConnect = false;
let prevRunningTaskIds = new Set();

// Theme & Sidebar collapse
const savedTheme = localStorage.getItem('ft_manager_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = savedTheme;
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('ft_manager_theme', next);
}

const shellEl = document.getElementById('shell');
if (localStorage.getItem('ft_manager_sidebar_collapsed') === '1') {
  shellEl?.classList.add('sidebar-collapsed');
}
document.getElementById('sidebar-collapse-btn')?.addEventListener('click', () => {
  const collapsed = shellEl?.classList.toggle('sidebar-collapsed');
  try { localStorage.setItem('ft_manager_sidebar_collapsed', collapsed ? '1' : '0'); } catch { /* ignore */ }
});

// Centered Dialog helpers
function openDialog(title, html, opts = {}) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  const backdrop = document.getElementById('modal-backdrop');
  const panel = backdrop?.querySelector('.modal-panel');
  panel?.classList.toggle('modal-lg', opts.size === 'lg');
  backdrop?.classList.add('is-open');
  backdrop?.setAttribute('aria-hidden', 'false');
}
function closeDialog() {
  const backdrop = document.getElementById('modal-backdrop');
  backdrop?.classList.remove('is-open');
  backdrop?.setAttribute('aria-hidden', 'true');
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
  playerBar.classList.add('is-open');
  playerBar.setAttribute('aria-hidden', 'false');
  document.body.classList.add('player-open');
  document.getElementById('player-title').textContent = title || L('未命名曲目', 'Untitled Track');
  document.getElementById('player-artist').textContent = artist || L('未知歌手', 'Unknown Artist');
  const badge = document.getElementById('player-source');
  badge.textContent = sourceShortLabel(source);
  badge.className = 'source-pill';
  const cover = document.getElementById('player-cover');
  if (coverUrl) { cover.src = coverUrl; cover.classList.remove('hidden'); }
  else { cover.classList.add('hidden'); }
  audioEl.src = url;
  audioEl.play().catch(() => toast(L('音频开始播放失败，请检查权限或文件格式。', 'Failed to start playback. Check permissions or audio format.'), 'error'));
}

playBtn?.addEventListener('click', () => {
  if (audioEl.paused) audioEl.play().catch(() => {});
  else audioEl.pause();
});
audioEl.addEventListener('play', () => { playBtn.textContent = L('暂停', 'Pause'); });
audioEl.addEventListener('pause', () => { playBtn.textContent = L('播放', 'Play'); });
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
  playerBar.classList.remove('is-open');
  playerBar.setAttribute('aria-hidden', 'true');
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
    <div class="popover-label">${L('切换实例', 'Switch Instance')}</div>
    ${instances.map((inst) => `
      <button type="button" class="popover-item ${inst.id === activeInstance?.id ? 'active' : ''}" data-sw-id="${esc(inst.id)}">
        <span>${esc(inst.name)}</span>
        <span class="track-sub">${inst.id === activeInstance?.id ? L('当前', 'Active') : L('切换', 'Switch')}</span>
      </button>
    `).join('')}
    <div class="popover-sep"></div>
    ${!appState.loggedIn && appState.opsConnected ? `
      <button type="button" class="popover-item" id="pop-admin-login">
        <span>${L('登录管理员解锁曲库', 'Admin Sign In')}</span>
      </button>
    ` : ''}
    <button type="button" class="popover-item" id="pop-toggle-theme">
      <span>${L('外观主题', 'Theme')}</span>
      <span class="track-sub">${isDark ? L('深色 → 浅色', 'Dark → Light') : L('浅色 → 深色', 'Light → Dark')}</span>
    </button>
    <button type="button" class="popover-item" id="pop-toggle-lang">
      <span>${L('界面语言', 'Language')}</span>
      <span class="track-sub">${getLang() === 'zh' ? '中文 → EN' : 'EN → 中文'}</span>
    </button>
    <button type="button" class="popover-item danger" id="pop-disconnect">${L('退出 / 断开当前实例', 'Disconnect Instance')}</button>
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
  document.getElementById('pop-toggle-lang')?.addEventListener('click', () => {
    closePopover();
    toggleLang();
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
    toast(L(`已切换到实例「${res.instance.name}」`, `Switched to "${res.instance.name}"`), 'success');
    await refreshState();
    await navigate('catalog');
  } catch (err) {
    if (err.code === 'ACTIVE_TASKS' && await confirmDialog({
      title: L('切换实例', 'Switch Instance'),
      message: `${err.message}\n${L('是否强制中止任务并切换？', 'Cancel active tasks and switch anyway?')}`,
      danger: true,
    })) {
      return switchInstance(instanceId, true);
    }
    if (err.code === 'UPGRADE_REQUIRED' || err.status === 503) {
      if (await confirmDialog({
        title: L('进入运维直连模式', 'Enter Ops Mode'),
        message: `${err.message}\n${L('是否直接进入「运维直连模式」执行一键升级、备份或回滚？', 'Open Ops Mode directly for upgrade, backup, or rollback?')}`,
      })) {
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
    toast(L(`已以运维直连模式连接「${res.instance.name}」`, `Connected to "${res.instance.name}" in Ops Mode`), 'success');
    await refreshState();
    await navigate(targetView);
    return true;
  } catch (err) {
    if (err.code === 'ACTIVE_TASKS' && await confirmDialog({
      title: L('切换实例', 'Switch Instance'),
      message: `${err.message}\n${L('是否强制中止任务并切换？', 'Cancel active tasks and switch anyway?')}`,
      danger: true,
    })) {
      return connectOps({ ...payload, forceSwitch: true }, targetView);
    }
    toast(err.message, 'error');
    return false;
  }
}

function openQuickAdminLogin() {
  const inst = appState.activeInstance;
  if (!inst) return;
  openDialog(L(`管理员登录：${inst.name}`, `Admin Sign In: ${inst.name}`), `
    <form id="quick-admin-login-form" class="form-stack">
      <div class="readonly-box">${L('实例地址：', 'Instance URL: ')}<code>${esc(inst.baseUrl)}</code></div>
      <label class="field"><span>${L('管理员账号', 'Admin Username')}</span><input name="username" value="${esc(inst.username || '')}" required /></label>
      <label class="field"><span>${L('管理员密码', 'Admin Password')}（${inst.savedPassword ? L('已保存，留空使用已存密码', 'saved, leave blank to reuse') : L('必填', 'required')}）</span><input name="password" type="password" ${inst.savedPassword ? '' : 'required'} /></label>
      <label class="check-row"><input type="checkbox" name="rememberPassword" checked /><span>${L('保存密码至本机系统凭据库', 'Save password in system keychain')}</span></label>
      <div id="quick-login-error" class="form-error hidden"></div>
      <div class="form-actions">
        <button type="button" id="quick-login-cancel" class="btn">${L('取消', 'Cancel')}</button>
        <button type="submit" class="btn btn-primary">${L('登录管理员', 'Sign In')}</button>
      </div>
    </form>
  `);
  document.getElementById('quick-login-cancel')?.addEventListener('click', closeDialog);
  document.getElementById('quick-admin-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('quick-login-error');
    errEl?.classList.add('hidden');
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    const fd = new FormData(e.currentTarget);
    await withBusy(submitBtn, async () => {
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
        toast(L('已登录管理员账号，完整曲库功能已解锁。', 'Signed in as admin. Full catalog unlocked.'), 'success');
        await refreshState();
        await navigate(currentView);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
      }
    });
  });
}

const appContext = {
  getState: () => appState,
  currentView: () => currentView,
  openDialog,
  closeDialog,
  confirm: confirmDialog,
  refreshState,
  refreshTasks,
  switchInstance,
  connectOps,
  openQuickAdminLogin,
  toggleTheme,
  toggleLang,
  openSettings,
  openUpdateDialog,
  syncSettingsTab(tab) {
    currentSettingsTab = tab || 'current';
    syncSidebarActive('settings', currentSettingsTab);
  },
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
      if (audioEl.paused) audioEl.play().catch(() => toast(L('音频开始播放失败，请检查权限或文件格式。', 'Failed to start playback. Check permissions or audio format.'), 'error'));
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
      if (audioEl.paused) audioEl.play().catch(() => toast(L('音频开始播放失败，请检查权限或文件格式。', 'Failed to start playback. Check permissions or audio format.'), 'error'));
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

let prevSidebarMode = 'main';
function syncSidebarActive(view, sub = '') {
  const inSettings = view === 'settings';
  const mainNav = document.getElementById('sidebar-nav-main');
  const setNav = document.getElementById('sidebar-nav-settings');
  const nextMode = inSettings ? 'settings' : 'main';
  if (mainNav && setNav) {
    mainNav.classList.toggle('hidden', inSettings);
    setNav.classList.toggle('hidden', !inSettings);
    if (prevSidebarMode !== nextMode) {
      const targetNav = inSettings ? setNav : mainNav;
      targetNav.classList.remove('sidebar-nav-enter');
      void targetNav.offsetWidth;
      targetNav.classList.add('sidebar-nav-enter');
      prevSidebarMode = nextMode;
    }
  }
  document.querySelectorAll('#sidebar-nav-main .nav-item').forEach((btn) => {
    btn.classList.toggle('active', !inSettings && btn.dataset.view === view);
  });
  const activeTab = sub || currentSettingsTab || 'current';
  document.querySelectorAll('#sidebar-nav-settings [data-settings-tab]').forEach((btn) => {
    btn.classList.toggle('active', inSettings && btn.dataset.settingsTab === activeTab);
  });
  document.getElementById('settings-shortcut-btn')?.classList.toggle('active', inSettings);
  document.getElementById('sidebar-tasks-card')?.classList.toggle('active', view === 'tasks');
}

function triggerViewEnter() {
  const main = document.getElementById('main-content');
  if (!main) return;
  main.classList.remove('view-enter');
  void main.offsetWidth;
  main.classList.add('view-enter');
}

function openSettings(tab = 'current') {
  if (currentView !== 'settings') lastNonSettingsView = currentView || 'catalog';
  currentView = 'settings';
  currentSettingsTab = tab || 'current';
  closeDialog();
  closePopover();
  document.getElementById('main-content')?.classList.remove('is-table-viewport');
  syncSidebarActive('settings', currentSettingsTab);
  appContext.setHash(`settings/${currentSettingsTab}`);
  triggerViewEnter();
  settingsCtrl.showSettings(currentSettingsTab);
}

function parseHashRoute() {
  const raw = (location.hash || '').replace(/^#\/?/u, '').trim();
  if (!raw) return { view: 'catalog', sub: '' };
  const [view, sub = ''] = raw.split('/');
  if (view === 'catalog' && sub === 'lyrics') return { view: 'enrich', sub: '' };
  const valid = new Set(['catalog', 'ingest', 'enrich', 'db', 'worker', 'audit', 'tasks', 'settings']);
  if (valid.has(view)) return { view, sub };
  if (view === 'backups' || view === 'db-upgrade') return { view: 'db', sub: '' };
  if (view === 'health') return { view: 'audit', sub: '' };
  if (view === 'loudness') return { view: 'enrich', sub: '' };
  return { view: 'catalog', sub: '' };
}

async function navigate(view, sub = '') {
  if (view !== 'settings') lastNonSettingsView = view;
  if (view === 'settings') currentSettingsTab = sub || currentSettingsTab || 'current';
  currentView = view;
  closeDialog();
  closePopover();
  syncSidebarActive(view, sub);
  appContext.setHash(sub ? `${view}/${sub}` : view);
  const useTableViewport = Boolean(appState.loggedIn && (view === 'catalog' || view === 'ingest' || view === 'enrich'));
  document.getElementById('main-content')?.classList.toggle('is-table-viewport', useTableViewport);
  triggerViewEnter();
  if (!appState.loggedIn && appState.opsConnected && (view === 'catalog' || view === 'ingest' || view === 'enrich')) {
    const main = document.getElementById('main-content');
    const opsTitle = view === 'ingest'
      ? L('批量入库', 'Batch Ingest')
      : (view === 'enrich' ? L('曲库补齐', 'Catalog Enrich') : L('曲库管理', 'Catalog'));
    main.innerHTML = `
      <div class="page-header"><h1>${opsTitle}</h1></div>
      <div class="section-card">
        <div class="section-card-head">
          <h2>${L('当前为运维直连模式（未登录管理员）', 'Ops Mode Active (Admin Not Signed In)')}</h2>
          <span class="source-pill warn">${L('运维直连', 'Ops Mode')}</span>
        </div>
        <p class="track-sub" style="margin:0 0 14px">
          ${L(
            '运维直连模式可在站点 <code>503</code> / <code>upgrade_required</code> / <code>setup_required</code> / <code>recovery_required</code> 时直接完成备份、一键升级、回滚与存储巡检。如需管理歌曲、歌手、专辑与批量入库，请在站点就绪后登录管理员账号。',
            'Ops Mode lets you run backups, one-click upgrades, rollbacks, and storage audits even when the site is in <code>503</code> / <code>upgrade_required</code> / <code>setup_required</code> / <code>recovery_required</code>. Sign in as admin once the site is ready to manage tracks, artists, albums, and batch ingest.',
          )}
        </p>
        <div class="row-actions gap-sm flex-wrap">
          <button type="button" id="ops-mode-go-upgrade" class="btn btn-primary">${L('前往一键升级向导 →', 'Open Upgrade Wizard →')}</button>
          <button type="button" id="ops-mode-admin-login" class="btn">${L('登录管理员解锁曲库', 'Admin Sign In')}</button>
          <button type="button" id="ops-mode-go-settings" class="btn">${L('配置凭据', 'Configure Credentials')}</button>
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
    else if (view === 'enrich') await catalogCtrl.showEnrich();
    else if (view === 'db') await opsCtrl.showDbMaintenance();
    else if (view === 'worker') await opsCtrl.showWorkerUpgrade();
    else if (view === 'audit') await opsCtrl.showAuditAndHealth();
    else if (view === 'tasks') await settingsCtrl.showTasks();
    else if (view === 'settings') await settingsCtrl.showSettings(sub || 'current');
  } catch (err) {
    document.getElementById('main-content').innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
  }
}

document.querySelectorAll('#sidebar-nav-main .nav-item').forEach((btn) => {
  btn.addEventListener('click', () => navigate(btn.dataset.view));
});
document.querySelectorAll('#sidebar-nav-settings [data-settings-tab]').forEach((btn) => {
  btn.addEventListener('click', () => openSettings(btn.dataset.settingsTab));
});
document.getElementById('settings-back-btn')?.addEventListener('click', () => {
  const fallback = (!appState.loggedIn && ['catalog', 'ingest', 'enrich'].includes(lastNonSettingsView))
    ? 'worker'
    : (lastNonSettingsView || 'catalog');
  navigate(fallback);
});
document.getElementById('settings-shortcut-btn')?.addEventListener('click', () => openSettings(currentSettingsTab || 'current'));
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
    titleEl.textContent = active.title || L('后台任务运行中', 'Running background task');
    countEl.textContent = total > 0 ? `${done}/${total}` : L(`${running.length} 进行中`, `${running.length} running`);
    subEl.textContent = running.length > 1
      ? L(`另有 ${running.length - 1} 项任务排队中`, `${running.length - 1} more queued`)
      : (active.logs?.at(-1)?.message || L('正在处理…', 'Working…'));
    trackEl.classList.remove('hidden');
    fillEl.style.width = `${pct}%`;
    return;
  }

  trackEl.classList.add('hidden');
  if (failed.length) {
    const latestErr = failed[0];
    card.classList.add('has-error');
    titleEl.textContent = L('任务队列异常', 'Task Error');
    countEl.textContent = L(`${failed.length} 项失败`, `${failed.length} failed`);
    subEl.textContent = latestErr.error || L(`${latestErr.title} 执行失败 · 点击查看`, `${latestErr.title} failed · click to view`);
    return;
  }

  if (tasks.length) {
    const latest = tasks[0];
    card.classList.add('is-done');
    titleEl.textContent = L('任务队列', 'Task Queue');
    countEl.textContent = L('已完成', 'Done');
    subEl.textContent = latest.title || L('最近任务已完成', 'Latest task finished');
    return;
  }

  titleEl.textContent = L('任务队列', 'Task Queue');
  countEl.textContent = L('空闲', 'Idle');
  subEl.textContent = L('暂无后台任务', 'No background tasks');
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
        toast(L(`后台任务已完成：${task.title}`, `Task completed: ${task.title}`), 'success');
        if (currentView === 'db' && ['d1-backup', 'd1-migrate', 'backup', 'db-migrate', 'site-upgrade'].includes(task.kind)) {
          opsCtrl.showDbMaintenance({ silent: true }).catch(() => {});
        } else if (currentView === 'worker' && ['site-upgrade', 'migrate-artist-photos'].includes(task.kind)) {
          opsCtrl.showWorkerUpgrade({ forceReload: true }).catch(() => {});
        } else if ((currentView === 'catalog' || currentView === 'enrich') && ['loudness-backfill', 'loudness', 'reconcile', 'ingest', 'lyrics-scrape', 'catalog-enrich', 'batch-delete', 'batch-update'].includes(task.kind)) {
          if (currentView === 'enrich') catalogCtrl.refreshEnrichView().catch(() => {});
          else catalogCtrl.refreshActiveView().catch(() => {});
        } else if (currentView === 'audit' && ['recover-covers', 'r2-clean-orphans'].includes(task.kind)) {
          opsCtrl.onRecoverCompleted();
        }
      } else if (task.status === 'failed') {
        toast(L(`后台任务失败：${task.title}`, `Task failed: ${task.title}`), 'error');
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
    errBox.textContent = L('运维直连模式至少需要填写「站点备注名」和「站点网址」。', 'Ops Mode requires at least Instance Name and Instance URL.');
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
    errBox.textContent = L(
      '管理员登录需要填写用户名和密码；若站点当前不可登录，请点击左侧「仅运维 / 升级直连」。',
      'Username and password are required for Admin Sign In. If the site cannot be signed into right now, use "Ops / Upgrade Mode".',
    );
    errBox.classList.remove('hidden');
    return;
  }
  await withBusy(document.getElementById('gate-submit-btn'), async () => {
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
      toast(L(`已连接到实例「${res.instance.name}」`, `Connected to "${res.instance.name}"`), 'success');
      await refreshState();
      await navigate('catalog');
    } catch (err) {
      errBox.innerHTML = `
        <div>${esc(err.message)}</div>
        <div style="margin-top:8px">
          <button type="button" id="gate-err-ops-fallback" class="btn btn-sm">${L('进入运维直连模式（执行升级 / 备份 / 回滚）', 'Enter Ops Mode (Upgrade / Backup / Rollback)')}</button>
        </div>
      `;
      errBox.classList.remove('hidden');
      document.getElementById('gate-err-ops-fallback')?.addEventListener('click', () => {
        connectOps({ name, baseUrl, username }, 'worker');
      });
    }
  });
});

async function refreshState() {
  const data = await api('/api/state');
  hydrateTableColumns(data.uiPrefs?.tableColumns);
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
  syncVersionBadge();

  const gate = document.getElementById('connect-gate');
  const shell = document.getElementById('shell');
  const isConnected = Boolean(data.loggedIn || data.opsConnected);
  if (!isConnected) {
    gate.classList.remove('hidden');
    shell.classList.add('hidden');
    clearInterval(taskPollTimer);
    taskPollTimer = null;
    const container = document.getElementById('gate-profiles');
    container.innerHTML = data.instances?.length ? data.instances.map((inst) => `
      <div class="gate-profile-card" style="cursor:default">
        <div style="min-width:0;flex:1">
          <div style="font-weight:600">${esc(inst.name)}</div>
          <div class="track-sub">${esc(inst.baseUrl)}${inst.username ? ` · ${esc(inst.username)}` : ''}</div>
        </div>
        <div class="row-actions gap-xs">
          <button type="button" class="btn btn-sm gate-ops-inst" data-inst-id="${esc(inst.id)}" title="${L('免登录进入升级/备份/回滚面板', 'Open upgrade, backup, and rollback tools without signing in')}">${L('运维直连', 'Ops Mode')}</button>
          <button type="button" class="btn btn-primary btn-sm gate-login-inst" data-inst-id="${esc(inst.id)}">${inst.savedPassword ? L('一键登录', 'Quick Sign In') : L('登录', 'Sign In')}</button>
        </div>
      </div>`).join('') : '';
    container.querySelectorAll('.gate-login-inst').forEach((btn) => btn.addEventListener('click', () => switchInstance(btn.dataset.instId)));
    container.querySelectorAll('.gate-ops-inst').forEach((btn) => btn.addEventListener('click', () => connectOps({ instanceId: btn.dataset.instId }, 'worker')));
    return;
  }

  gate.classList.add('hidden');
  shell.classList.remove('hidden');
  const inst = data.activeInstance;
  document.getElementById('active-instance-initial').textContent = (inst?.name || 'F').slice(0, 1).toUpperCase();
  document.getElementById('active-instance-name').textContent = inst?.name || L('已连接实例', 'Connected');
  document.getElementById('active-instance-host').textContent = `${!data.loggedIn ? L('[运维] ', '[Ops] ') : ''}${inst?.baseUrl?.replace(/^https?:\/\//u, '') || ''}`;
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
    profilesBox.innerHTML = `<div class="gate-profile-card" style="justify-content:center;cursor:default"><span class="track-sub">${L(`正在自动连接到「${esc(target.name)}」…`, `Connecting to "${esc(target.name)}"…`)}</span></div>`;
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
        <div>${L(`自动连接「${esc(target.name)}」失败：`, `Auto-connect to "${esc(target.name)}" failed: `)}${esc(err.message)}</div>
        <div style="margin-top:8px">
          <button type="button" id="gate-auto-ops-fallback" class="btn btn-sm">${L(`以运维直连模式进入「${esc(target.name)}」`, `Enter Ops Mode for "${esc(target.name)}"`)}</button>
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

onLangChange(() => {
  if (playBtn) playBtn.textContent = audioEl.paused ? L('播放', 'Play') : L('暂停', 'Pause');
  updateTaskDock(appState.tasks || []);
  refreshState().then(() => {
    if (appState.loggedIn || appState.opsConnected) {
      const route = parseHashRoute();
      navigate(currentView || route.view, route.sub);
    }
  }).catch(() => {});
});

function installMethodLabel(method) {
  if (method === 'npm-global') return L('npm 全局安装', 'Global npm install');
  if (method === 'npx') return L('npx 临时运行', 'npx');
  if (method === 'git') return L('Git 源码目录', 'Git checkout');
  return L('独立预打包压缩包', 'Standalone release archive');
}

function syncVersionBadge() {
  const badge = document.getElementById('version-badge');
  if (!badge) return;
  const ver = appState.version || '1.1.2';
  const info = appState.updateInfo;
  badge.textContent = info?.updateAvailable && info.latestVersion ? `${ver} → ${info.latestVersion}` : ver;
  badge.classList.toggle('has-update', Boolean(info?.updateAvailable));
  badge.title = info?.updateAvailable && info.latestVersion
    ? L(`发现新版本 v${info.latestVersion}，点击查看更新方式`, `Update v${info.latestVersion} available — click for instructions`)
    : L('查看版本与更新', 'Check version & updates');
}

async function checkSelfUpdate({ force = false } = {}) {
  try {
    const info = await api(`/api/self/update-check${force ? '?force=1' : ''}`);
    appState.updateInfo = info;
    syncVersionBadge();
    return info;
  } catch {
    return null;
  }
}

function openUpdateDialog() {
  const renderBody = (info) => {
    const current = info?.currentVersion || appState.version || '1.1.2';
    const latest = info?.latestVersion || '';
    const hasUpdate = Boolean(info?.updateAvailable && latest);
    const method = info?.installMethod || 'archive';
    const cliCmd = method === 'npm-global'
      ? 'flaretune-manager update'
      : (info?.updateCommand || 'npx flaretune-manager@latest');
    const releaseUrl = info?.releaseUrl || 'https://github.com/arctan303/FlareTune-Manager/releases';

    openDialog(L('版本与更新', 'Version & Updates'), `
      <div class="form-stack">
        <div class="meta-strip">
          <div class="meta-pill-item"><span class="meta-k">${L('当前版本', 'Current')}</span><strong>v${esc(current)}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">${L('最新版本', 'Latest')}</span><strong>${latest ? `v${esc(latest)}` : L('未获取', 'Unavailable')}</strong></div>
          <div class="meta-pill-item"><span class="meta-k">${L('运行方式', 'Install')}</span><span class="source-pill">${esc(installMethodLabel(method))}</span></div>
        </div>
        ${hasUpdate ? `
          <div class="notice-banner" style="margin-bottom:0">
            <div>
              <strong>${L(`发现新版本 v${latest}`, `New version v${latest} available`)}</strong>
              <div class="track-sub">${L('实例档案、本地备份与系统钥匙串中的密钥会自动保留。', 'Your profiles, local backups, and keychain secrets are preserved automatically.')}</div>
            </div>
            <a class="btn btn-sm" href="${esc(releaseUrl)}" target="_blank" rel="noreferrer">GitHub Release ↗</a>
          </div>
        ` : `
          <div class="readonly-box">
            ${info?.offline
              ? L('暂时无法连接更新源，请检查网络或直接访问 GitHub Releases。', 'Unable to reach update server. Check your network or visit GitHub Releases.')
              : L(`当前已是最新版本 v${current}。`, `You are up to date (v${current}).`)}
          </div>
        `}
        ${method !== 'archive' ? `
          <div>
            <div class="track-sub" style="margin-bottom:6px">${L('在终端运行以下命令更新：', 'Run this command in your terminal to update:')}</div>
            <div class="code-copy-row">
              <code>${esc(cliCmd)}</code>
              <button type="button" class="btn btn-sm" id="upd-copy-cmd">${L('复制', 'Copy')}</button>
            </div>
          </div>
        ` : `
          <div class="track-sub">
            ${L(
              '你正在运行独立压缩包版本：下载新版压缩包并解压替换目录即可，或改用 <code>npx flaretune-manager@latest</code> / <code>npm install -g flaretune-manager</code>。',
              'You are running a standalone archive: download and extract the new archive, or switch to <code>npx flaretune-manager@latest</code> / <code>npm install -g flaretune-manager</code>.',
            )}
          </div>
        `}
        ${info?.notes ? `
          <div>
            <div class="track-sub" style="margin-bottom:6px">${L('更新摘要', 'Release Notes')}</div>
            <div class="log-box">${esc(info.notes)}</div>
          </div>
        ` : ''}
        <div class="form-actions flex-between">
          <button type="button" id="upd-recheck-btn" class="btn btn-sm">${L('重新检查', 'Check Now')}</button>
          <div class="row-actions gap-xs">
            <a class="btn btn-sm" href="${esc(releaseUrl)}" target="_blank" rel="noreferrer">${L('查看发布页 ↗', 'Releases ↗')}</a>
            <button type="button" id="upd-close-btn" class="btn btn-primary btn-sm">${L('关闭', 'Close')}</button>
          </div>
        </div>
      </div>
    `);
    document.getElementById('upd-close-btn')?.addEventListener('click', closeDialog);
    document.getElementById('upd-copy-cmd')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cliCmd);
        toast(L('更新命令已复制到剪贴板。', 'Update command copied.'), 'success');
      } catch {
        toast(L('复制失败，请手动选中复制。', 'Copy failed. Please copy manually.'), 'error');
      }
    });
    document.getElementById('upd-recheck-btn')?.addEventListener('click', async (e) => {
      await withBusy(e.currentTarget, async () => {
        const fresh = await checkSelfUpdate({ force: true });
        renderBody(fresh || appState.updateInfo);
      }, L('检查中…', 'Checking…'));
    });
  };

  renderBody(appState.updateInfo);
  if (!appState.updateInfo) {
    checkSelfUpdate().then((info) => {
      if (info && document.getElementById('upd-recheck-btn')) renderBody(info);
    });
  }
}

document.getElementById('version-badge')?.addEventListener('click', openUpdateDialog);

refreshState().then(async () => {
  syncVersionBadge();
  checkSelfUpdate();
  if (appState.loggedIn || appState.opsConnected) {
    const route = parseHashRoute();
    const targetView = (!appState.loggedIn && ['catalog', 'ingest', 'enrich'].includes(route.view)) ? 'worker' : route.view;
    navigate(targetView, route.sub);
  } else {
    await tryAutoConnect();
  }
});
