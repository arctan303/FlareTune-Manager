import { L, getLang } from './i18n.js';

export const ICONS = Object.freeze({
  pencil: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>',
  lyrics: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
  refresh: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>',
  columns: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>',
  plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
  download: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>',
});

let csrfToken = '';

export function setCsrf(token) {
  csrfToken = token || '';
}

function langHeader() {
  return getLang() === 'zh' ? 'zh-CN' : 'en';
}

export async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Accept-Language': langHeader() };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-Requested-With'] = 'FlareTuneManager';
    if (csrfToken) headers['X-Manager-Csrf'] = csrfToken;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || L(`请求失败（HTTP ${response.status}）`, `Request failed (HTTP ${response.status})`));
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function apiUpload(path, file, extraHeaders = {}) {
  const headers = {
    'Accept-Language': langHeader(),
    'X-Requested-With': 'FlareTuneManager',
    'Content-Type': file.type || 'application/octet-stream',
    ...extraHeaders,
  };
  if (csrfToken) headers['X-Manager-Csrf'] = csrfToken;
  const response = await fetch(path, { method: 'POST', headers, body: file });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || L(`上传失败（HTTP ${response.status}）`, `Upload failed (HTTP ${response.status})`));
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

export function coverSrc(coverUrl) {
  if (!coverUrl) return '';
  if (/^https?:\/\//iu.test(coverUrl) || coverUrl.startsWith('data:') || coverUrl.startsWith('blob:')) {
    return coverUrl;
  }
  if (coverUrl.startsWith('/media/')) {
    return `/api/media/cover?path=${encodeURIComponent(coverUrl)}`;
  }
  return coverUrl;
}

export function toast(message, kind = 'info') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  const dismiss = () => {
    if (el.dataset.leaving) return;
    el.dataset.leaving = '1';
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 170);
  };
  el.addEventListener('click', dismiss);
  root.appendChild(el);
  setTimeout(dismiss, kind === 'error' ? 4500 : 3200);
}

export async function withBusy(btn, fn, busyLabel) {
  if (!btn) return fn();
  const prevDisabled = btn.disabled;
  const prevHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-busy');
  const labelText = busyLabel || btn.textContent.trim();
  btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${esc(labelText)}</span>`;
  try {
    return await fn();
  } finally {
    btn.disabled = prevDisabled;
    btn.classList.remove('is-busy');
    btn.innerHTML = prevHtml;
  }
}

export async function withSpin(btn, fn) {
  if (!btn) return fn();
  btn.classList.add('is-spinning');
  btn.disabled = true;
  const minDelay = new Promise((r) => setTimeout(r, 280));
  try {
    return await fn();
  } finally {
    await minDelay;
    btn.classList.remove('is-spinning');
    btn.disabled = false;
  }
}

export function skeletonTableHtml(rows = 6, cols = 5) {
  const widths = ['62%', '48%', '55%', '38%', '44%', '52%'];
  return `
    <div class="table-wrap" aria-busy="true">
      <table class="data-table">
        <tbody>
          ${Array.from({ length: rows }).map((_, r) => `
            <tr class="no-row-click">
              ${Array.from({ length: cols }).map((__, c) => (
                c === 0
                  ? `<td><div class="track-cell"><span class="skeleton skeleton-thumb"></span><span class="skeleton skeleton-line" style="width:${widths[(r + c) % widths.length]}"></span></div></td>`
                  : `<td><span class="skeleton skeleton-line" style="width:${widths[(r + c) % widths.length]}"></span></td>`
              )).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>`;
}

let activeConfirmResolver = null;
export function confirmDialog({
  title = L('确认操作', 'Confirm Action'),
  message = '',
  confirmText = L('确定', 'Confirm'),
  cancelText = L('取消', 'Cancel'),
  danger = false,
} = {}) {
  const backdrop = document.getElementById('confirm-backdrop');
  if (!backdrop) return Promise.resolve(window.confirm(message));
  if (activeConfirmResolver) {
    activeConfirmResolver(false);
    activeConfirmResolver = null;
  }
  const titleEl = document.getElementById('confirm-title');
  const msgEl = document.getElementById('confirm-message');
  const okBtn = document.getElementById('confirm-ok-btn');
  const cancelBtn = document.getElementById('confirm-cancel-btn');
  const closeBtn = document.getElementById('confirm-close-btn');
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (okBtn) {
    okBtn.textContent = confirmText;
    okBtn.className = danger ? 'btn btn-danger-solid' : 'btn btn-primary';
  }
  if (cancelBtn) cancelBtn.textContent = cancelText;

  return new Promise((resolve) => {
    const finish = (result) => {
      activeConfirmResolver = null;
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
      okBtn?.removeEventListener('click', onOk);
      cancelBtn?.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKey, true);
      resolve(result);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => { if (e.target === backdrop) finish(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        finish(false);
      }
    };
    activeConfirmResolver = finish;
    okBtn?.addEventListener('click', onOk);
    cancelBtn?.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKey, true);
    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
    (danger ? cancelBtn : okBtn)?.focus();
  });
}

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 ** 3)).toFixed(2)} GB`;
}

export const LANG_OPTIONS = [
  ['', '未标记'],
  ['zh', '中文'],
  ['en', '英语'],
  ['ja', '日语'],
  ['ko', '韩语'],
  ['instrumental', '纯音乐'],
  ['other', '其他'],
];

export function getLangOptions() {
  return [
    ['', L('未标记', 'Untagged')],
    ['zh', L('中文', 'Chinese')],
    ['en', L('英语', 'English')],
    ['ja', L('日语', 'Japanese')],
    ['ko', L('韩语', 'Korean')],
    ['instrumental', L('纯音乐', 'Instrumental')],
    ['other', L('其他', 'Other')],
  ];
}

export function langLabel(code) {
  if (!code) return '—';
  const hit = getLangOptions().find(([v]) => v === code);
  return hit ? hit[1] : code;
}

const SOURCE_LABELS_ZH = Object.freeze({
  local: '本地源',
  youtube: 'YouTube Music',
  kugou: '酷狗音乐',
  'local-file': '本机文件',
});
const SOURCE_LABELS_EN = Object.freeze({
  local: 'Local',
  youtube: 'YouTube Music',
  kugou: 'KuGou Music',
  'local-file': 'Local File',
});
const SOURCE_SHORT_ZH = Object.freeze({
  local: '本地',
  youtube: 'YT Music',
  kugou: '酷狗',
  'local-file': '本机',
});
const SOURCE_SHORT_EN = Object.freeze({
  local: 'Local',
  youtube: 'YT',
  kugou: 'KuGou',
  'local-file': 'File',
});
let sourceRegistry = [];

export function setSourceRegistry(list) {
  sourceRegistry = Array.isArray(list)
    ? list.filter((s) => s && s.id).map((s) => ({ ...s }))
    : [];
}

export function sourceInfo(source) {
  const id = source || 'local';
  const labels = getLang() === 'zh' ? SOURCE_LABELS_ZH : SOURCE_LABELS_EN;
  return sourceRegistry.find((s) => s.id === id) || {
    id,
    label: labels[id] || id,
    isExternal: id !== 'local',
    enabled: true,
  };
}

export function isLocalSource(source) {
  return !source || source === 'local';
}

export function sourceLabel(source) {
  const id = source || 'local';
  const labels = getLang() === 'zh' ? SOURCE_LABELS_ZH : SOURCE_LABELS_EN;
  if (labels[id]) return labels[id];
  return sourceInfo(id).label || id || labels.local;
}

export function sourceShortLabel(source) {
  const id = source || 'local';
  const shortMap = getLang() === 'zh' ? SOURCE_SHORT_ZH : SOURCE_SHORT_EN;
  if (shortMap[id]) return shortMap[id];
  const label = sourceInfo(id).label || id;
  return String(label).slice(0, 6);
}

export function sourceBadgeHtml(source) {
  const id = source || 'local';
  const info = sourceInfo(id);
  const disabled = info.enabled === false;
  const disabledTitle = L('该音源已停用，曲库数据仍保留', 'This source is disabled; catalog data is preserved');
  return `<span class="source-pill${disabled ? ' is-disabled' : ''}" data-source="${esc(id)}"${disabled ? ` title="${esc(disabledTitle)}"` : ''}>${esc(sourceShortLabel(id))}</span>`;
}

export function availabilityLabel(status) {
  if (!status || status === 'available') return '';
  if (status === 'source_disabled') return L('已停用', 'Source disabled');
  if (status === 'auth_expired') return L('授权过期', 'Auth expired');
  if (status === 'temporarily_unavailable') return L('暂不可用', 'Temporarily unavailable');
  if (status === 'deleted') return L('已删除', 'Deleted');
  return String(status);
}

export function coverThumbHtml({ src, id = '', attr = '', title = L('点击试听', 'Click to preview'), size = 'md', round = false }) {
  const cls = ['cover-play-wrap', size === 'sm' ? 'cover-sm' : '', round ? 'round' : ''].filter(Boolean).join(' ');
  const dataAttr = attr && id ? ` ${attr}="${esc(id)}"` : '';
  const playOverlay = attr && id ? '<span class="cover-play-overlay">▶</span>' : '';
  return `
    <span class="${cls}"${dataAttr}${attr && id ? ` title="${esc(title)}"` : ''}>
      ${src ? `<img src="${esc(src)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<span class="cover-fallback">♪</span>'}
      ${playOverlay}
    </span>`;
}

export function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function instanceStateLabel(state) {
  const raw = String(state || '').trim().toLowerCase();
  if (!raw) return '—';
  if (raw === 'ready') return L('运行正常', 'Ready');
  if (raw === 'setup_required' || raw === 'needs_setup' || raw === 'uninitialized') return L('待初始化', 'Setup Required');
  if (raw === 'upgrade_required' || raw === 'needs_migration' || raw === 'migration_required') return L('需升级数据库', 'Migration Required');
  if (raw === 'recovery_required') return L('需恢复/修复', 'Recovery Required');
  if (raw === 'unreachable') return L('无法连接', 'Unreachable');
  return String(state);
}

export function lyricSourceLabel(source) {
  const raw = String(source || '').trim();
  if (!raw || /^lyric_[0-9a-f]{16,}$/iu.test(raw)) return L('歌词源', 'Lyrics Source');
  const k = raw.toLowerCase();
  if (k === 'lrclib') return 'LRCLIB';
  if (k === 'netease') return L('网易云音乐', 'NetEase Cloud Music');
  if (k === 'kugou') return L('酷狗音乐', 'KuGou Music');
  if (k === 'musixmatch') return 'Musixmatch';
  if (k === 'qq') return L('QQ 音乐', 'QQ Music');
  if (k === 'embedded') return L('内嵌歌词', 'Embedded');
  if (k === 'manual') return L('手动编辑', 'Manual');
  return raw;
}

export function taskStatusMeta(status) {
  if (status === 'running') return { label: L('运行中', 'Running'), cls: 'running' };
  if (status === 'completed') return { label: L('已完成', 'Completed'), cls: 'ok' };
  if (status === 'failed') return { label: L('失败', 'Failed'), cls: 'danger' };
  if (status === 'cancelled') return { label: L('已取消', 'Cancelled'), cls: 'warn' };
  return { label: status || L('未知', 'Unknown'), cls: '' };
}
