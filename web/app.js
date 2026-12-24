import { api, coverSrc, esc, formatDuration, setCsrf, setSourceRegistry, sourceShortLabel, toast } from './api.js';
import { createCatalogController } from './catalog.js';
import { createOpsController } from './ops.js';
import { createSettingsController } from './settings.js';

let appState = { loggedIn: false, instances: [], cfProfiles: [], activeInstance: null, lastInstanceId: null, tasks: [] };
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
    toast(err.message, 'error');
  }
}

const appContext = {
  getState: () => appState,
  currentView: () => currentView,
  openDialog,
  closeDialog,
  refreshState,
  refreshTasks,
  switchInstance,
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
  if (!appState.loggedIn) return;
  try {
    const res = await api('/api/tasks');
    const list = res.tasks || [];
    const nowRunning = new Set(list.filter((t) => t.status === 'running').map((t) => t.id));
    const justFinished = list.filter((t) => prevRunningTaskIds.has(t.id) && t.status !== 'running');
    prevRunningTaskIds = nowRunning;

    appState.tasks = list;
    updateTaskDock(list);
    if (currentView === 'tasks') settingsCtrl.syncTasks(list);

    for (const task of justFinished) {
      if (task.status === 'completed') {
        toast(`后台任务已完成：${task.title}`);
        if (currentView === 'db' && ['d1-backup', 'd1-migrate', 'backup', 'db-migrate'].includes(task.kind)) {
          opsCtrl.showDbMaintenance({ silent: true }).catch(() => {});
        } else if (currentView === 'catalog' && ['loudness-backfill', 'loudness', 'reconcile', 'ingest', 'lyrics-scrape'].includes(task.kind)) {
          catalogCtrl.refreshActiveView().catch(() => {});
        } else if (currentView === 'audit' && task.kind === 'recover-covers') {
          opsCtrl.onRecoverCompleted();
        }
      } else if (task.status === 'failed') {
        toast(`后台任务失败：${task.title}`, 'error');
      }
    }
  } catch { /* ignore polling error */ }
}

document.getElementById('gate-connect-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = document.getElementById('gate-error');
  errBox.classList.add('hidden');
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/connect', {
      method: 'POST',
      body: {
        name: fd.get('name'),
        baseUrl: fd.get('baseUrl'),
        username: fd.get('username'),
        password: fd.get('password'),
        rememberPassword: fd.get('rememberPassword') === 'on',
      },
    });
    setCsrf(res.csrf);
    toast(`已连接到实例「${res.instance.name}」`);
    await refreshState();
    await navigate('catalog');
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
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
  if (!data.loggedIn) {
    gate.classList.remove('hidden');
    shell.classList.add('hidden');
    clearInterval(taskPollTimer);
    taskPollTimer = null;
    const container = document.getElementById('gate-profiles');
    container.innerHTML = data.instances?.length ? data.instances.map((inst) => `
      <button type="button" class="gate-profile-card" data-inst-id="${esc(inst.id)}">
        <div>
          <div style="font-weight:600">${esc(inst.name)}</div>
          <div class="track-sub">${esc(inst.baseUrl)} · ${esc(inst.username)}</div>
        </div>
        <span class="source-pill">${inst.savedPassword ? '一键连接' : '需输入密码'}</span>
      </button>
    `).join('') : '';
    container.querySelectorAll('[data-inst-id]').forEach((btn) => btn.addEventListener('click', () => switchInstance(btn.dataset.instId)));
    return;
  }

  gate.classList.add('hidden');
  shell.classList.remove('hidden');
  const inst = data.activeInstance;
  const cf = data.cfProfiles.find((c) => c.id === inst?.cfProfileId);
  document.getElementById('active-instance-initial').textContent = (inst?.name || 'F').slice(0, 1).toUpperCase();
  document.getElementById('active-instance-name').textContent = inst?.name || '已连接实例';
  document.getElementById('active-instance-host').textContent = inst?.baseUrl?.replace(/^https?:\/\//u, '') || '';
  document.getElementById('active-instance-dots').innerHTML = `
    <span class="tier-dot on" title="管理员已连接"></span>
    <span class="tier-dot ${cf?.savedApiToken ? 'on' : ''}" title="${cf?.savedApiToken ? 'Cloudflare 原生已就绪' : '未配置 Cloudflare 凭据'}"></span>
  `;
  if (!taskPollTimer) {
    taskPollTimer = setInterval(refreshTasks, 2500);
    refreshTasks();
  }
}

async function tryAutoConnect() {
  if (appState.loggedIn || autoConnectAttempted || skipAutoConnect) return false;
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
      errBox.textContent = `自动连接「${target.name}」失败：${err.message}`;
      errBox.classList.remove('hidden');
    }
    await refreshState();
    return false;
  }
}

refreshState().then(async () => {
  if (appState.loggedIn) {
    const route = parseHashRoute();
    navigate(route.view, route.sub);
  } else {
    await tryAutoConnect();
  }
});
