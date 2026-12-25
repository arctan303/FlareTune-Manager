let csrfToken = '';

export function setCsrf(token) {
  csrfToken = token || '';
}

export async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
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
    const error = new Error(data.error || `请求失败（HTTP ${response.status}）`);
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function apiUpload(path, file, extraHeaders = {}) {
  const headers = {
    'X-Requested-With': 'FlareTuneManager',
    'Content-Type': file.type || 'application/octet-stream',
    ...extraHeaders,
  };
  if (csrfToken) headers['X-Manager-Csrf'] = csrfToken;
  const response = await fetch(path, { method: 'POST', headers, body: file });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `上传失败（HTTP ${response.status}）`);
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
  root.appendChild(el);
  setTimeout(() => el.remove(), 3500);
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

export function langLabel(code) {
  if (!code) return '—';
  const hit = LANG_OPTIONS.find(([v]) => v === code);
  return hit ? hit[1] : code;
}

const SOURCE_LABELS = Object.freeze({
  local: '本地源',
  youtube: 'YouTube Music',
  kugou: '酷狗音乐',
  'local-file': '本机文件',
});
const SOURCE_SHORT = Object.freeze({
  local: '本地',
  youtube: 'YT Music',
  kugou: '酷狗',
  'local-file': '本机',
});
let sourceRegistry = [];

export function setSourceRegistry(list) {
  sourceRegistry = Array.isArray(list)
    ? list.filter((s) => s && s.id).map((s) => {
      if (s.id === 'local' && (!s.label || String(s.label).toLowerCase() === 'local')) {
        return { ...s, label: SOURCE_LABELS.local };
      }
      return s;
    })
    : [];
}

export function sourceInfo(source) {
  const id = source || 'local';
  return sourceRegistry.find((s) => s.id === id) || {
    id,
    label: SOURCE_LABELS[id] || id,
    isExternal: id !== 'local',
    enabled: true,
  };
}

export function isLocalSource(source) {
  return !source || source === 'local';
}

export function sourceLabel(source) {
  const id = source || 'local';
  if (id === 'local') return SOURCE_LABELS.local;
  return sourceInfo(id).label || SOURCE_LABELS[id] || id || '本地源';
}

export function sourceShortLabel(source) {
  const id = source || 'local';
  if (SOURCE_SHORT[id]) return SOURCE_SHORT[id];
  const label = sourceInfo(id).label || id;
  return String(label).slice(0, 4);
}

export function sourceBadgeHtml(source) {
  const id = source || 'local';
  const info = sourceInfo(id);
  const disabled = info.enabled === false;
  return `<span class="source-pill${disabled ? ' is-disabled' : ''}" data-source="${esc(id)}"${disabled ? ' title="该音源已停用，曲库数据仍保留"' : ''}>${esc(sourceShortLabel(id))}</span>`;
}

const AVAILABILITY_LABELS = Object.freeze({
  source_disabled: '已停用',
  auth_expired: '授权过期',
  temporarily_unavailable: '暂不可用',
  deleted: '已删除',
});

export function availabilityLabel(status) {
  if (!status || status === 'available') return '';
  return AVAILABILITY_LABELS[status] || String(status);
}

export function coverThumbHtml({ src, id = '', attr = '', title = '点击试听', size = 'md', round = false }) {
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
  if (raw === 'ready') return '运行正常';
  if (raw === 'setup_required' || raw === 'needs_setup' || raw === 'uninitialized') return '待初始化';
  if (raw === 'upgrade_required' || raw === 'needs_migration' || raw === 'migration_required') return '需升级数据库';
  if (raw === 'recovery_required') return '需恢复/修复';
  if (raw === 'unreachable') return '无法连接';
  return String(state);
}

const LYRIC_SOURCE_LABELS = Object.freeze({
  lrclib: 'LRCLIB',
  netease: '网易云音乐',
  kugou: '酷狗音乐',
  musixmatch: 'Musixmatch',
  qq: 'QQ 音乐',
  embedded: '内嵌歌词',
  manual: '手动编辑',
});

export function lyricSourceLabel(source) {
  const raw = String(source || '').trim();
  if (!raw || /^lyric_[0-9a-f]{16,}$/iu.test(raw)) return '歌词源';
  return LYRIC_SOURCE_LABELS[raw.toLowerCase()] || raw;
}

export function taskStatusMeta(status) {
  if (status === 'running') return { label: '运行中', cls: 'running' };
  if (status === 'completed') return { label: '已完成', cls: 'ok' };
  if (status === 'failed') return { label: '失败', cls: 'danger' };
  if (status === 'cancelled') return { label: '已取消', cls: 'warn' };
  return { label: status || '未知', cls: '' };
}
