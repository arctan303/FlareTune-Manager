export function normalizeLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('zh')) return 'zh';
  if (s.startsWith('en')) return 'en';
  return '';
}

export function detectCliLang(argv = [], env = process.env) {
  const idx = argv.indexOf('--lang');
  if (idx >= 0 && argv[idx + 1]) {
    const explicit = normalizeLang(argv[idx + 1]);
    if (explicit) return explicit;
  }
  const fromEnv = normalizeLang(env.FLARETUNE_MANAGER_LANG)
    || normalizeLang(env.LC_ALL)
    || normalizeLang(env.LC_MESSAGES)
    || normalizeLang(env.LANG);
  if (fromEnv) return fromEnv;
  try {
    const intl = normalizeLang(Intl.DateTimeFormat().resolvedOptions().locale);
    if (intl) return intl;
  } catch { /* fallback to en */ }
  return 'en';
}

export function requestLang(request) {
  const header = String(request?.headers?.['accept-language'] || '').trim();
  if (!header) return 'zh';
  const primary = header.split(',')[0]?.split(';')[0]?.trim() || '';
  return normalizeLang(primary) === 'en' ? 'en' : 'zh';
}

export function pickLang(lang, zh, en) {
  return lang === 'en' ? en : zh;
}
