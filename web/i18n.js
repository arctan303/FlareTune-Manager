const STORAGE_KEY = 'ft_manager_lang';

function detectInitialLang() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* ignore storage errors */ }
  const nav = String(navigator.language || navigator.languages?.[0] || 'en').toLowerCase();
  return nav.startsWith('zh') ? 'zh' : 'en';
}

let currentLang = detectInitialLang();
const listeners = new Set();

export function getLang() {
  return currentLang;
}

export function isZh() {
  return currentLang === 'zh';
}

export function L(zh, en) {
  return currentLang === 'zh' ? zh : en;
}

export function setLang(next) {
  const normalized = next === 'zh' ? 'zh' : 'en';
  currentLang = normalized;
  try { localStorage.setItem(STORAGE_KEY, normalized); } catch { /* ignore */ }
  document.documentElement.lang = normalized === 'zh' ? 'zh-CN' : 'en';
  applyStaticI18n();
  for (const fn of listeners) {
    try { fn(normalized); } catch { /* ignore */ }
  }
}

export function toggleLang() {
  setLang(currentLang === 'zh' ? 'en' : 'zh');
}

export function onLangChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const STATIC_STRINGS = {
  'gate.headline': ['本地曲库管理与站点维护', 'Local Catalog & Site Maintenance'],
  'gate.sub': [
    '在本机整理歌曲、歌手、专辑与歌词，支持本地文件夹批量入库、本机 AI 整理与 Cloudflare 备份维护。',
    'Organize tracks, artists, albums, and lyrics locally, with batch folder ingest, local AI tagging, and Cloudflare backup & upgrade tools.',
  ],
  'gate.cardTitle': ['连接实例', 'Connect Instance'],
  'gate.nameLabel': ['站点备注名', 'Instance Name'],
  'gate.namePlaceholder': ['例如：我的音乐站 / 开发站', 'e.g. Production / Staging'],
  'gate.urlLabel': ['站点网址', 'Instance URL'],
  'gate.userLabel': ['管理员账号（仅运维直连可留空）', 'Admin Username (optional for Ops mode)'],
  'gate.passLabel': ['管理员密码（仅运维直连可留空）', 'Admin Password (optional for Ops mode)'],
  'gate.remember': ['将密码安全保存至本机系统凭据库', 'Save password securely in system keychain'],
  'gate.opsBtn': ['仅运维 / 升级直连', 'Ops / Upgrade Mode'],
  'gate.opsTitle': [
    '站点 503 / 待升级 / 未初始化时可直接进入备份、升级与回滚面板',
    'Open backup, upgrade, and rollback tools directly when the site is 503, uninitialized, or needs migration',
  ],
  'gate.submitBtn': ['管理员登录', 'Admin Sign In'],
  'nav.aria': ['主导航', 'Main navigation'],
  'nav.catalogGroup': ['曲库', 'Catalog'],
  'nav.catalog': ['曲库管理', 'Catalog'],
  'nav.ingest': ['批量入库', 'Batch Ingest'],
  'nav.enrich': ['曲库补齐', 'Catalog Enrich'],
  'nav.opsGroup': ['维护', 'Maintenance'],
  'nav.db': ['数据库维护', 'Database'],
  'nav.worker': ['一键升级与版本', 'Upgrade & Versions'],
  'nav.audit': ['巡检与状态', 'Audit & Status'],
  'nav.back': ['返回', 'Back'],
  'nav.collapse': ['折叠 / 展开侧边栏', 'Toggle sidebar'],
  'nav.settingsInstGroup': ['实例与凭据', 'Instance & Credentials'],
  'nav.settingsLocalGroup': ['本地与偏好', 'Local & Preferences'],
  'nav.setCurrent': ['当前实例', 'Current Instance'],
  'nav.setCf': ['Cloudflare 凭据', 'Cloudflare Credentials'],
  'nav.setInstances': ['多实例管理', 'Instances'],
  'nav.setAi': ['本机 AI 服务', 'Local AI Service'],
  'nav.setLocal': ['常规与环境', 'General & Environment'],
  'dock.title': ['任务队列', 'Task Queue'],
  'dock.idle': ['空闲', 'Idle'],
  'dock.empty': ['暂无后台任务', 'No background tasks'],
  'dock.aria': ['打开后台任务队列', 'Open background task queue'],
  'settings.label': ['设置', 'Settings'],
  'version.title': ['查看版本与更新', 'Check version & updates'],
  'modal.close': ['关闭弹窗', 'Close dialog'],
  'confirm.cancel': ['取消', 'Cancel'],
  'confirm.ok': ['确定', 'Confirm'],
  'player.aria': ['试听播放器', 'Preview player'],
  'player.play': ['播放', 'Play'],
  'player.pause': ['暂停', 'Pause'],
  'player.seek': ['播放进度', 'Playback progress'],
  'player.volume': ['音量', 'Volume'],
  'player.close': ['关闭试听条', 'Close player'],
  'lang.toggle': ['EN', '中文'],
};

export function tStatic(key) {
  const pair = STATIC_STRINGS[key];
  if (!pair) return key;
  return currentLang === 'zh' ? pair[0] : pair[1];
}

export function applyStaticI18n(root = document) {
  document.documentElement.lang = currentLang === 'zh' ? 'zh-CN' : 'en';
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = tStatic(el.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = tStatic(el.dataset.i18nPlaceholder);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    el.title = tStatic(el.dataset.i18nTitle);
  });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    el.setAttribute('aria-label', tStatic(el.dataset.i18nAria));
  });
}
