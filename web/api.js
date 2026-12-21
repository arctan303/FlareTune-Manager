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
  ['yue', '粤语'],
  ['other', '其他'],
];

export function sourceLabel(source) {
  if (source === 'youtube') return 'YouTube Music';
  if (source === 'local') return '本地源';
  return source || '本地源';
}
