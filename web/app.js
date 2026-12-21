import { api, coverSrc, esc, formatDuration, setCsrf, sourceLabel, toast } from './api.js';
import { createCatalogController } from './catalog.js';
import { createOpsController } from './ops.js';
import { createSettingsController } from './settings.js';

let appState = { loggedIn: false, instances: [], cfProfiles: [], activeInstance: null, lastInstanceId: null, tasks: [] };
let currentView = 'catalog';
let taskPollTimer = null;
let autoConnectAttempted = false;
let skipAutoConnect = false;

// Theme
const savedTheme = localStorage.getItem('ft_manager_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = savedTheme;
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('ft_manager_theme', next);
}
document.getElementById('theme-toggle-btn')?.addEventListener('click', toggleTheme);

// Centered Dialog helpers
function openDialog(title, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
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
  document.getElementById('player-title').textContent = title || '未命名曲目';
  document.getElementById('player-artist').textContent = artist || '未知歌手';
  const badge = document.getElementById('player-source');
  badge.textContent = source;
  badge.className = `source-pill ${source === 'YouTube Music' ? 'youtube' : ''}`;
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
  popover.innerHTML = `
    <div class="popover-label">切换实例</div>
    ${instances.map((inst) => `
      <button type="button" class="popover-item ${inst.id === activeInstance?.id ? 'active' : ''}" data-sw-id="${esc(inst.id)}">
        <span>${esc(inst.name)}</span>
        <span class="track-sub">${inst.id === activeInstance?.id ? '当前' : '切换'}</span>
      </button>
    `).join('')}
    <div class="popover-sep"></div>
    <button type="button" class="popover-item" id="pop-open-settings">实例与凭据设置</button>
    <button type="button" class="popover-item danger" id="pop-disconnect">断开当前连接</button>
  `;
  popover.classList.remove('hidden');
  switcherBtn?.setAttribute('aria-expanded', 'true');

  popover.querySelectorAll('[data-sw-id]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.swId;
    closePopover();
    if (id !== activeInstance?.id) await switchInstance(id);
  }));
  document.getElementById('pop-open-settings')?.addEventListener('click', () => {
    closePopover();
    openSettings('current');
  });
  document.getElementById('pop-disconnect')?.addEventListener('click', async () => {
    closePopover();
    skipAutoConnect = true;
    await api('/api/disconnect', { method: 'POST' });
    catalogCtrl.reset();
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
  playRemoteTrack(track) {
    startPlayback({
      url: `/api/media/track/${encodeURIComponent(track.id)}`,
      title: track.title,
      artist: track.artist,
      source: sourceLabel(track.source),
      coverUrl: coverSrc(track.coverUrl),
    });
  },
  playLocalFile(file) {
    startPlayback({
      url: `/api/local/file/${encodeURIComponent(file.id)}/audio`,
      title: file.title,
      artist: file.artist,
      source: '本机文件',
      coverUrl: file.hasCover ? `/api/local/file/${encodeURIComponent(file.id)}/cover` : '',
    });
  },
};

const catalogCtrl = createCatalogController(appContext);
const opsCtrl = createOpsController(appContext);
const settingsCtrl = createSettingsController(appContext);

function openSettings(tab = 'current') {
  currentView = 'settings';
  closeDialog();
  document.querySelectorAll('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === 'settings'));
  settingsCtrl.showSettings(tab);
}

async function navigate(view) {
  currentView = view;
  closeDialog();
  closePopover();
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  try {
    if (view === 'catalog') await catalogCtrl.showCatalog();
    else if (view === 'ingest') catalogCtrl.showIngest();
    else if (view === 'loudness') await catalogCtrl.showLoudness();
    else if (view === 'backups') await opsCtrl.showBackups();
    else if (view === 'db-upgrade') await opsCtrl.showDbUpgrade();
    else if (view === 'worker') await opsCtrl.showWorkerUpgrade();
    else if (view === 'audit') await opsCtrl.showAudit();
    else if (view === 'health') await opsCtrl.showHealth();
    else if (view === 'tasks') await settingsCtrl.showTasks();
    else if (view === 'settings') await settingsCtrl.showSettings('current');
  } catch (err) {
    document.getElementById('main-content').innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
  }
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => navigate(btn.dataset.view));
});

async function refreshTasks() {
  if (!appState.loggedIn) return;
  try {
    const res = await api('/api/tasks');
    appState.tasks = res.tasks || [];
    const running = appState.tasks.filter((t) => t.status === 'running').length;
    const badge = document.getElementById('tasks-badge');
    badge.textContent = String(running);
    badge.classList.toggle('hidden', running === 0);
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
    <span class="tier-dot on" title="L1 曲库已连接"></span>
    <span class="tier-dot ${inst?.savedSetupSecret ? 'on' : ''}" title="L2 初始化 Key"></span>
    <span class="tier-dot ${cf?.savedApiToken ? 'on' : ''}" title="L3 Cloudflare 原生"></span>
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
    await navigate('catalog');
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
    navigate('catalog');
  } else {
    await tryAutoConnect();
  }
});
