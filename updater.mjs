import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGER_VERSION } from './core.mjs';
import { pickLang } from './i18n.mjs';
import { defaultConfigDir } from './store.mjs';

const DEFAULT_MODULE_DIR = resolve(fileURLToPath(new URL('./', import.meta.url)));
const GITHUB_LATEST_URL = 'https://api.github.com/repos/arctan303/FlareTune-Manager/releases/latest';
const NPM_LATEST_URL = 'https://registry.npmjs.org/flaretune-manager/latest';
const RELEASES_PAGE_URL = 'https://github.com/arctan303/FlareTune-Manager/releases';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function parseSemver(raw) {
  const clean = String(raw || '').trim().replace(/^v/iu, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/u.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  return 0;
}

export function detectInstallMethod(moduleDir = DEFAULT_MODULE_DIR) {
  const normalized = String(moduleDir || DEFAULT_MODULE_DIR).replaceAll('\\', '/');
  if (existsSync(join(moduleDir, '.git'))) return 'git';
  if (/\/(_npx|npm-cache|pnpm-dlx|bunx)\//iu.test(normalized)) return 'npx';
  if (/\/node_modules\/flaretune-manager(\/|$)/iu.test(normalized)) return 'npm-global';
  return 'archive';
}

export function recommendedUpdateCommand(installMethod) {
  if (installMethod === 'npm-global') return 'npm install -g flaretune-manager@latest';
  if (installMethod === 'npx') return 'npx flaretune-manager@latest';
  if (installMethod === 'git') return 'git pull && npm ci';
  return '';
}

async function fetchLatestMeta(fetchImpl, currentVersion) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `FlareTune-Manager/${currentVersion}`,
  };
  try {
    const res = await fetchImpl(GITHUB_LATEST_URL, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json();
      const tag = String(data.tag_name || '').trim().replace(/^v/iu, '');
      if (parseSemver(tag)) {
        return {
          latestVersion: tag,
          releaseUrl: data.html_url || `${RELEASES_PAGE_URL}/tag/v${tag}`,
          publishedAt: data.published_at || '',
          notes: String(data.body || '').trim().slice(0, 1200),
          source: 'github',
        };
      }
    }
  } catch { /* fallback to npm registry */ }

  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json();
      const ver = String(data.version || '').trim();
      if (parseSemver(ver)) {
        return {
          latestVersion: ver,
          releaseUrl: `${RELEASES_PAGE_URL}/tag/v${ver}`,
          publishedAt: '',
          notes: '',
          source: 'npm',
        };
      }
    }
  } catch { /* offline or blocked */ }

  return null;
}

export async function checkManagerUpdate({
  currentVersion = MANAGER_VERSION,
  cacheDir = defaultConfigDir(),
  fetchImpl = fetch,
  force = false,
  moduleDir = DEFAULT_MODULE_DIR,
} = {}) {
  const installMethod = detectInstallMethod(moduleDir);
  const updateCommand = recommendedUpdateCommand(installMethod);
  const cachePath = join(cacheDir, 'update-check.json');

  if (!force) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      if (
        cached
        && cached.latestVersion
        && Number.isFinite(cached.checkedAt)
        && Date.now() - cached.checkedAt < CACHE_TTL_MS
      ) {
        return {
          currentVersion,
          latestVersion: cached.latestVersion,
          updateAvailable: compareSemver(cached.latestVersion, currentVersion) > 0,
          releaseUrl: cached.releaseUrl || RELEASES_PAGE_URL,
          publishedAt: cached.publishedAt || '',
          notes: cached.notes || '',
          source: cached.source || 'cache',
          installMethod,
          updateCommand,
          checkedAt: cached.checkedAt,
          fromCache: true,
        };
      }
    } catch { /* cache miss */ }
  }

  const meta = await fetchLatestMeta(fetchImpl, currentVersion);
  if (!meta) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: RELEASES_PAGE_URL,
      publishedAt: '',
      notes: '',
      source: 'none',
      installMethod,
      updateCommand,
      checkedAt: Date.now(),
      fromCache: false,
      offline: true,
    };
  }

  const record = {
    ...meta,
    checkedAt: Date.now(),
  };
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(record, null, 2), 'utf8');
  } catch { /* ignore cache write error */ }

  return {
    currentVersion,
    latestVersion: meta.latestVersion,
    updateAvailable: compareSemver(meta.latestVersion, currentVersion) > 0,
    releaseUrl: meta.releaseUrl,
    publishedAt: meta.publishedAt,
    notes: meta.notes,
    source: meta.source,
    installMethod,
    updateCommand,
    checkedAt: record.checkedAt,
    fromCache: false,
  };
}

export async function runCliUpdate({
  lang = 'en',
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
  spawnSyncImpl = spawnSync,
  moduleDir = DEFAULT_MODULE_DIR,
  cacheDir = defaultConfigDir(),
  currentVersion = MANAGER_VERSION,
} = {}) {
  const t = (zh, en) => pickLang(lang, zh, en);
  stdout.write(`${t('正在检查 FlareTune Manager 最新版本…', 'Checking for FlareTune Manager updates…')}\n`);
  const info = await checkManagerUpdate({ currentVersion, cacheDir, fetchImpl, force: true, moduleDir });

  if (info.offline || !info.latestVersion) {
    stderr.write(`${t(
      '无法连接更新源，请检查网络或手动访问 Releases 页面：',
      'Unable to reach update server. Check your network or visit Releases: ',
    )}${RELEASES_PAGE_URL}\n`);
    return 1;
  }

  if (!info.updateAvailable) {
    stdout.write(`${t(
      `当前已是最新版本 v${info.currentVersion}。`,
      `You are already on the latest version (v${info.currentVersion}).`,
    )}\n`);
    return 0;
  }

  stdout.write(`${t(
    `发现新版本：v${info.currentVersion} → v${info.latestVersion}`,
    `Update available: v${info.currentVersion} → v${info.latestVersion}`,
  )}\n`);

  if (info.installMethod === 'npm-global') {
    stdout.write(`${t('正在通过 npm 更新全局安装…', 'Updating global npm installation…')}\n`);
    const res = process.platform === 'win32'
      ? spawnSyncImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm install -g flaretune-manager@latest'], { stdio: 'inherit' })
      : spawnSyncImpl('npm', ['install', '-g', 'flaretune-manager@latest'], { stdio: 'inherit' });
    if (res?.status === 0) {
      stdout.write(`${t(
        `更新完成！重新运行 flaretune-manager 即可使用 v${info.latestVersion}。`,
        `Updated! Restart flaretune-manager to use v${info.latestVersion}.`,
      )}\n`);
      return 0;
    }
    stderr.write(`${t(
      '自动更新失败，请手动运行：npm install -g flaretune-manager@latest',
      'Automatic update failed. Run manually: npm install -g flaretune-manager@latest',
    )}\n`);
    return 1;
  }

  if (info.installMethod === 'npx') {
    stdout.write(`${t(
      '当前通过 npx 临时运行。下次启动请使用：\n  npx flaretune-manager@latest\n或全局安装以便随时更新：\n  npm install -g flaretune-manager',
      'Running via npx. Next time start with:\n  npx flaretune-manager@latest\nOr install globally:\n  npm install -g flaretune-manager',
    )}\n`);
    return 0;
  }

  if (info.installMethod === 'git') {
    stdout.write(`${t(
      '当前运行在源码目录中，请在仓库目录执行：\n  git pull && npm ci',
      'Running from a git checkout. Update with:\n  git pull && npm ci',
    )}\n`);
    return 0;
  }

  stdout.write(`${t(
    `当前运行在独立压缩包目录中。请下载新版解压即可（实例档案、备份与钥匙串密钥会自动保留）：\n  ${info.releaseUrl}`,
    `Running from a standalone release archive. Download and extract the new version (profiles, backups, and keychain secrets are preserved automatically):\n  ${info.releaseUrl}`,
  )}\n`);
  return 0;
}
