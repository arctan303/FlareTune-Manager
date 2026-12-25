import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { FULL_KEEP_BINDINGS, assetContentType } from './cloudflare.mjs';

const MAX_TAR_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_POLL_ATTEMPTS = 15;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readTarString(buf, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.subarray(start, end).toString('utf8');
}

function readTarOctal(buf, start, length) {
  const first = buf[start];
  // GNU base-256 binary size encoding
  if ((first & 0x80) !== 0) {
    let val = 0n;
    for (let i = start + 1; i < start + length; i += 1) {
      val = (val << 8n) | BigInt(buf[i]);
    }
    return Number(val);
  }
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePaxRecords(buf) {
  const records = {};
  const text = buf.toString('utf8');
  let i = 0;
  while (i < text.length) {
    const space = text.indexOf(' ', i);
    if (space < 0) break;
    const len = parseInt(text.slice(i, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const entry = text.slice(space + 1, i + len - 1);
    const eq = entry.indexOf('=');
    if (eq > 0) {
      records[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    i += len;
  }
  return records;
}

export function sanitizeArchivePath(rawPath) {
  let cleaned = String(rawPath || '').replaceAll('\\', '/').trim();
  if (!cleaned) throw new Error('归档包含空路径条目。');
  if (cleaned.includes('\0')) throw new Error('归档路径包含非法空字节。');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (cleaned.startsWith('/') || /^[A-Za-z]:/u.test(cleaned)) {
    throw new Error(`检测到不安全的绝对路径条目：${rawPath}`);
  }
  const parts = cleaned.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (!parts.length) return '';
  if (parts.some((seg) => seg === '..')) {
    throw new Error(`检测到路径穿越攻击条目：${rawPath}`);
  }
  return parts.join('/');
}

/**
 * Pure-Node hardened .tar.gz parser supporting USTAR, GNU LongName, and PAX headers.
 * Strictly blocks path traversal, absolute paths, symlinks, and hardlinks.
 */
export function parseTarGz(gzipBytes, { maxUncompressedBytes = MAX_TAR_UNCOMPRESSED_BYTES } = {}) {
  if (!gzipBytes || !gzipBytes.length) {
    throw new Error('升级包文件为空。');
  }
  let tar;
  try {
    tar = gunzipSync(gzipBytes, { maxOutputLength: maxUncompressedBytes });
  } catch (err) {
    throw new Error(`无法解压 .tar.gz 升级包：${err.message}`);
  }

  const rawFiles = new Map();
  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextLongName = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    let size = readTarOctal(header, 124, 12);

    const dataStart = offset + 512;
    if (nextPax?.size !== undefined) {
      const paxSize = Number(nextPax.size);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error('升级包 .tar 结构损坏或被截断。');
    }
    const data = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === 'L') {
      nextLongName = data.toString('utf8').replace(/\0+$/u, '');
      continue;
    }
    if (typeFlag === 'x') {
      nextPax = parsePaxRecords(data);
      continue;
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(data) };
      continue;
    }

    const fullPathRaw = nextPax?.path
      || nextLongName
      || globalPax.path
      || (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    nextPax = null;
    nextLongName = null;

    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`升级包包含不安全的链接条目：${fullPathRaw}`);
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`升级包包含不支持的特殊设备条目：${fullPathRaw}`);
    }
    if (typeFlag === '5') {
      // Directory entry - validate path safety then skip
      sanitizeArchivePath(fullPathRaw);
      continue;
    }
    if (typeFlag === '0' || typeFlag === '\0') {
      const safePath = sanitizeArchivePath(fullPathRaw);
      if (!safePath) continue;
      // Copy slice out of the big tar buffer so GC can release tar if needed
      rawFiles.set(safePath, Buffer.from(data));
    }
  }

  if (!rawFiles.size) {
    throw new Error('升级包内没有任何有效文件。');
  }

  // Support both flat root (manifest.json at root) and single wrapper directory (<dir>/manifest.json)
  if (!rawFiles.has('manifest.json')) {
    const keys = [...rawFiles.keys()];
    const firstSeg = keys[0].split('/')[0];
    if (firstSeg && keys.every((k) => k.startsWith(`${firstSeg}/`)) && rawFiles.has(`${firstSeg}/manifest.json`)) {
      const stripped = new Map();
      const prefix = `${firstSeg}/`;
      for (const [k, v] of rawFiles.entries()) {
        stripped.set(k.slice(prefix.length), v);
      }
      return stripped;
    }
  }

  return rawFiles;
}

export function parseSha256Text(text, targetFilename = '') {
  const lines = String(text || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error('SHA256 校验文件内容为空。');
  const entries = [];
  for (const line of lines) {
    const m = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/iu.exec(line);
    if (m) entries.push({ hash: m[1].toLowerCase(), filename: (m[2] || '').trim() });
  }
  if (!entries.length) throw new Error('SHA256 校验文件格式无效。');
  if (targetFilename) {
    const hit = entries.find((e) => e.filename === targetFilename || e.filename.endsWith(`/${targetFilename}`));
    if (hit) return hit.hash;
  }
  return entries[0].hash;
}

export function parseAndVerifyUpgradeBundle(tarGzBytes, { expectedSha256 = '', sourceLabel = '本地离线包' } = {}) {
  const buf = Buffer.isBuffer(tarGzBytes) ? tarGzBytes : Buffer.from(tarGzBytes);
  const actualBundleSha = sha256Hex(buf);
  if (expectedSha256) {
    const normExpected = String(expectedSha256).trim().toLowerCase();
    if (actualBundleSha !== normExpected) {
      throw new Error(`升级包 SHA256 校验失败（期望 ${normExpected.slice(0, 12)}…，实际 ${actualBundleSha.slice(0, 12)}…）。`);
    }
  }

  const files = parseTarGz(buf);
  const manifestBuf = files.get('manifest.json');
  if (!manifestBuf) {
    throw new Error('升级包根目录缺少 manifest.json，不是有效的 FlareTune 预构建包。');
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (err) {
    throw new Error(`manifest.json 解析失败：${err.message}`);
  }

  if (!manifest || typeof manifest !== 'object' || !manifest.version) {
    throw new Error('manifest.json 缺少 version 字段。');
  }

  const mainModule = String(manifest.mainModule || manifest.worker?.path || 'worker.js').trim();
  const workerPath = sanitizeArchivePath(manifest.worker?.path || mainModule);
  const workerBytes = files.get(workerPath);
  if (!workerBytes || !workerBytes.length) {
    throw new Error(`升级包缺少 Worker 主模块：${workerPath}`);
  }
  if (manifest.worker?.sha256) {
    const workerSha = sha256Hex(workerBytes);
    if (workerSha !== String(manifest.worker.sha256).toLowerCase()) {
      throw new Error(`Worker 主模块 (${workerPath}) SHA256 校验失败。`);
    }
  }

  const wasmModules = [];
  for (const mod of Array.isArray(manifest.wasmModules) ? manifest.wasmModules : []) {
    const modPath = sanitizeArchivePath(mod.path || mod.name);
    const modBytes = files.get(modPath);
    if (!modBytes || !modBytes.length) {
      throw new Error(`升级包缺少 Wasm 模块：${modPath}`);
    }
    const modSha = sha256Hex(modBytes);
    if (mod.sha256 && modSha !== String(mod.sha256).toLowerCase()) {
      throw new Error(`Wasm 模块 (${modPath}) SHA256 校验失败。`);
    }
    wasmModules.push({
      name: String(mod.name || modPath).trim(),
      path: modPath,
      bytes: modBytes,
      sha256: modSha,
      size: modBytes.length,
    });
  }

  const assetFiles = [];
  let assetsHeadersText = '';
  let assetsRedirectsText = '';
  const ROOT_ASSET_META_FILES = new Set(['.assetsignore', '_headers', '_redirects']);
  const recordAssetEntry = (rel, assetBytes, assetSha) => {
    if (ROOT_ASSET_META_FILES.has(rel)) {
      if (rel === '_headers') assetsHeadersText = assetBytes.toString('utf8');
      if (rel === '_redirects') assetsRedirectsText = assetBytes.toString('utf8');
      return;
    }
    assetFiles.push({
      path: `/${rel}`,
      relPath: rel,
      bytes: assetBytes,
      size: assetBytes.length,
      sha256: assetSha,
      contentType: assetContentType(rel),
    });
  };
  const assetsMeta = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets : null;
  if (assetsMeta) {
    const assetsDir = sanitizeArchivePath(assetsMeta.dir || 'dist');
    const listedFiles = Array.isArray(assetsMeta.files) ? assetsMeta.files : [];
    if (listedFiles.length) {
      for (const item of listedFiles) {
        const rel = sanitizeArchivePath(item.path);
        const fullKey = assetsDir ? `${assetsDir}/${rel}` : rel;
        const assetBytes = files.get(fullKey);
        if (!assetBytes) {
          throw new Error(`升级包缺少静态资源：${fullKey}`);
        }
        const assetSha = sha256Hex(assetBytes);
        if (item.sha256 && assetSha !== String(item.sha256).toLowerCase()) {
          throw new Error(`静态资源 (${fullKey}) SHA256 校验失败。`);
        }
        recordAssetEntry(rel, assetBytes, assetSha);
      }
    } else if (assetsDir) {
      const prefix = `${assetsDir}/`;
      for (const [k, v] of files.entries()) {
        if (k.startsWith(prefix)) {
          const rel = k.slice(prefix.length);
          recordAssetEntry(rel, v, sha256Hex(v));
        }
      }
    }
  }

  return {
    bundleSha256: actualBundleSha,
    checksumVerified: Boolean(expectedSha256),
    size: buf.length,
    sourceLabel,
    manifest,
    mainModule,
    workerBytes,
    wasmModules,
    assetFiles,
    assetsConfig: assetsMeta ? {
      ...(assetsMeta.htmlHandling ? { html_handling: assetsMeta.htmlHandling } : {}),
      ...(assetsMeta.notFoundHandling ? { not_found_handling: assetsMeta.notFoundHandling } : {}),
      ...(Array.isArray(assetsMeta.runWorkerFirst) ? { run_worker_first: assetsMeta.runWorkerFirst } : {}),
      ...(assetsHeadersText ? { _headers: assetsHeadersText } : {}),
      ...(assetsRedirectsText ? { _redirects: assetsRedirectsText } : {}),
    } : null,
    filesCount: files.size,
  };
}

export function findReleaseBundleAssets(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const bundleAsset = assets.find((a) => /^flaretune-server-.*\.tar\.gz$/iu.test(a.name))
    || assets.find((a) => /worker|bundle|server/iu.test(a.name) && a.name.endsWith('.tar.gz'))
    || assets.find((a) => a.name.endsWith('.tar.gz'));
  if (!bundleAsset) return { bundleAsset: null, shaAsset: null };
  const baseName = bundleAsset.name.replace(/\.tar\.gz$/iu, '');
  const shaAsset = assets.find((a) => a.name === `${baseName}.sha256` || a.name === `${bundleAsset.name}.sha256`)
    || assets.find((a) => a.name.endsWith('.sha256'));
  return { bundleAsset, shaAsset };
}

export async function downloadAndVerifyReleaseBundle({
  release,
  bundleUrl,
  shaUrl,
  bundleName = '',
  fetchImpl = fetch,
  signal,
} = {}) {
  let targetBundleUrl = bundleUrl;
  let targetShaUrl = shaUrl;
  let targetBundleName = bundleName;
  if (release) {
    const found = findReleaseBundleAssets(release);
    if (!found.bundleAsset) {
      throw new Error(`发行版 ${release.tag || ''} 不包含可部署的 .tar.gz 预构建包。`);
    }
    targetBundleUrl = found.bundleAsset.downloadUrl;
    targetBundleName = found.bundleAsset.name;
    targetShaUrl = found.shaAsset?.downloadUrl || '';
  }
  if (!targetBundleUrl) throw new Error('缺少预构建包下载地址。');

  let expectedSha256 = '';
  if (targetShaUrl) {
    const shaRes = await fetchImpl(targetShaUrl, {
      headers: { 'User-Agent': 'FlareTune-Manager/1.1.0' },
      signal,
    });
    if (!shaRes.ok) {
      throw new Error(`下载 SHA256 校验文件失败（HTTP ${shaRes.status}）。`);
    }
    expectedSha256 = parseSha256Text(await shaRes.text(), targetBundleName);
  }

  const bundleRes = await fetchImpl(targetBundleUrl, {
    headers: { 'User-Agent': 'FlareTune-Manager/1.1.0' },
    signal,
  });
  if (!bundleRes.ok) {
    throw new Error(`下载预构建包失败（HTTP ${bundleRes.status}）。`);
  }
  const bytes = Buffer.from(await bundleRes.arrayBuffer());
  return parseAndVerifyUpgradeBundle(bytes, {
    expectedSha256,
    sourceLabel: targetBundleName || release?.tag || 'GitHub Release',
  });
}

export function checkBindingsCompatibility(discovered, manifest) {
  const bindings = Array.isArray(discovered?.bindings) ? discovered.bindings : [];
  const matchBinding = (spec) => {
    const found = bindings.find((b) => b.type === spec.type && b.name === spec.name);
    if (!found) return { ...spec, present: false, actual: null };
    const classMismatch = spec.className && found.class_name && found.class_name !== spec.className;
    return {
      ...spec,
      present: true,
      classMismatch: Boolean(classMismatch),
      actual: found,
    };
  };

  const requiredSpecs = Array.isArray(manifest?.requiredBindings) ? manifest.requiredBindings : [];
  const optionalSpecs = Array.isArray(manifest?.optionalBindings) ? manifest.optionalBindings : [];

  const requiredChecks = requiredSpecs.map(matchBinding);
  const optionalChecks = optionalSpecs.map(matchBinding);
  const missingRequired = requiredChecks.filter((c) => !c.present);
  const missingOptional = optionalChecks.filter((c) => !c.present);

  return {
    ok: missingRequired.length === 0,
    requiredChecks,
    optionalChecks,
    missingRequired,
    missingOptional,
  };
}

export async function getActiveWorkerVersionId(client, workerName) {
  const [deployments, versions] = await Promise.all([
    client.listWorkerDeployments(workerName).catch(() => []),
    client.listWorkerVersions(workerName, { perPage: 5 }).catch(() => []),
  ]);
  const latestVersions = Array.isArray(deployments?.[0]?.versions) ? deployments[0].versions : [];
  const active = latestVersions
    .filter((entry) => entry?.version_id && Number(entry?.percentage ?? 0) > 0)
    .sort((a, b) => Number(b.percentage || 0) - Number(a.percentage || 0));
  if (active.length) return active[0].version_id;
  return versions?.[0]?.id || null;
}

export async function scanLegacyArtistPhotos(client, databaseId) {
  if (!databaseId) return [];
  const res = await client.queryD1(
    databaseId,
    "SELECT id, name, metadata_json FROM artists WHERE metadata_json LIKE '%artistPhotos%'",
  );
  const rows = res?.[0]?.results || [];
  const legacy = [];
  for (const row of rows) {
    let parsed = null;
    try { parsed = JSON.parse(String(row.metadata_json || '')); } catch { continue; }
    const ref = parsed?.artistPhotos?.photo?.ref;
    if (typeof ref === 'string' && ref.trim() && ref.trim() !== 'current') {
      legacy.push({
        id: row.id,
        name: row.name || row.id,
        ref: ref.trim(),
        revision: Number(parsed?.artistPhotos?.revision) || 0,
        parsed,
      });
    }
  }
  return legacy;
}

/**
 * Losslessly migrate 1.0.4 legacy R2 artist photos (<prefix>/artist-photos/<id>/<ref>)
 * to v1.1.0 fixed key (<prefix>/artist-photos/<id>) and update D1 metadata_json photo.ref = 'current'.
 * If the old R2 object is missing, checks if the target fixed key already exists (idempotent retry);
 * otherwise clears photo so v1.1.0 can cleanly auto-match.
 */
export async function migrateLegacyArtistPhotos({
  client,
  databaseId,
  r2Bucket,
  r2Prefix = 'media',
  onProgress,
  signal,
}) {
  const prefix = String(r2Prefix || 'media').replace(/^\/+|\/+$/gu, '') || 'media';
  const legacyRows = await scanLegacyArtistPhotos(client, databaseId);
  const summary = {
    total: legacyRows.length,
    migrated: 0,
    clearedMissing: 0,
    failed: 0,
    errors: [],
  };
  if (!legacyRows.length) return summary;
  if (!r2Bucket) {
    throw new Error(`发现 ${legacyRows.length} 条旧版歌手写真记录，但尚未配置 R2 桶名称，无法无损搬迁。`);
  }

  for (let i = 0; i < legacyRows.length; i += 1) {
    signal?.throwIfAborted();
    const item = legacyRows[i];
    const oldKey = `${prefix}/artist-photos/${item.id}/${item.ref}`;
    const newKey = `${prefix}/artist-photos/${item.id}`;
    const now = new Date().toISOString();
    try {
      const oldObj = await client.getR2Object(r2Bucket, oldKey, { signal });
      const nextMeta = structuredClone(item.parsed);
      nextMeta.artistPhotos = nextMeta.artistPhotos || {};
      const nextRevision = (Number(nextMeta.artistPhotos.revision) || 0) + 1;

      if (oldObj && oldObj.bytes?.length) {
        await client.putR2Object(r2Bucket, newKey, oldObj.bytes, oldObj.contentType || 'image/jpeg', { signal });
        nextMeta.artistPhotos.photo = {
          ...(nextMeta.artistPhotos.photo || {}),
          ref: 'current',
        };
        nextMeta.artistPhotos.revision = nextRevision;
        await client.queryD1(
          databaseId,
          'UPDATE artists SET metadata_json = ?, updated_at = ? WHERE id = ?',
          [JSON.stringify(nextMeta), now, item.id],
        );
        summary.migrated += 1;
        onProgress?.({ index: i + 1, total: legacyRows.length, action: 'migrated', artist: item.name, id: item.id });
      } else {
        // Idempotent retry check: maybe fixed key was already written before an interrupted D1 update
        const alreadyNew = await client.getR2Object(r2Bucket, newKey, { signal });
        if (alreadyNew && alreadyNew.bytes?.length) {
          nextMeta.artistPhotos.photo = {
            ...(nextMeta.artistPhotos.photo || {}),
            ref: 'current',
          };
          nextMeta.artistPhotos.revision = nextRevision;
          await client.queryD1(
            databaseId,
            'UPDATE artists SET metadata_json = ?, updated_at = ? WHERE id = ?',
            [JSON.stringify(nextMeta), now, item.id],
          );
          summary.migrated += 1;
          onProgress?.({ index: i + 1, total: legacyRows.length, action: 'migrated', artist: item.name, id: item.id });
        } else {
          nextMeta.artistPhotos.photo = null;
          delete nextMeta.artistPhotos.retryAfter;
          delete nextMeta.artistPhotos.autoMatchVersion;
          nextMeta.artistPhotos.revision = nextRevision;
          await client.queryD1(
            databaseId,
            'UPDATE artists SET metadata_json = ?, updated_at = ? WHERE id = ?',
            [JSON.stringify(nextMeta), now, item.id],
          );
          summary.clearedMissing += 1;
          onProgress?.({ index: i + 1, total: legacyRows.length, action: 'cleared', artist: item.name, id: item.id });
        }
      }
    } catch (err) {
      summary.failed += 1;
      summary.errors.push({ id: item.id, name: item.name, error: err.message });
      onProgress?.({ index: i + 1, total: legacyRows.length, action: 'failed', artist: item.name, id: item.id, error: err.message });
    }
  }

  return summary;
}

export async function runUpgradePreflight({
  instance,
  client,
  remote,
  bundle,
  hasSetupSecret = false,
}) {
  const blockers = [];
  const warnings = [];
  const manifest = bundle.manifest;

  const remoteStatus = await remote.status().catch((err) => ({
    state: 'unreachable',
    error: err.message,
  }));
  const remoteHealth = await remote.health().catch((err) => ({
    ok: false,
    error: err.message,
  }));

  const workerName = String(instance?.workerName || '').trim();
  if (!workerName) {
    blockers.push('当前实例尚未配置 Worker 名称，请在设置中选择或自动发现 Worker。');
  }

  let discovered = null;
  let bindingsCheck = null;
  let activeVersionId = null;
  if (workerName) {
    try {
      discovered = await client.discoverWorkerBindings(workerName);
      bindingsCheck = checkBindingsCompatibility(discovered, manifest);
      for (const m of bindingsCheck.missingRequired) {
        blockers.push(`线上 Worker 缺少必需绑定：${m.name}（类型：${m.type}）`);
      }
      for (const m of bindingsCheck.missingOptional) {
        warnings.push(`线上 Worker 缺少可选绑定：${m.name}（类型：${m.type}），相关外源或扩展可能不可用。`);
      }
      for (const c of [...bindingsCheck.requiredChecks, ...bindingsCheck.optionalChecks]) {
        if (c.classMismatch) {
          warnings.push(`绑定 ${c.name} 的 Durable Object 类名与清单不一致（线上：${c.actual?.class_name}，清单：${c.className}）。`);
        }
      }
    } catch (err) {
      blockers.push(`无法读取 Worker「${workerName}」的线上绑定配置：${err.message}`);
    }
    activeVersionId = await getActiveWorkerVersionId(client, workerName).catch(() => null);
  }

  const d1DatabaseId = discovered?.d1DatabaseId || instance?.d1DatabaseId || '';
  const r2Bucket = discovered?.r2Bucket || instance?.r2Bucket || '';
  const r2Prefix = discovered?.r2Prefix || instance?.r2Prefix || 'media';

  if (!d1DatabaseId) {
    blockers.push('未发现或配置 D1 数据库 ID，无法执行升级前强制备份。');
  }

  let legacyPhotosCount = 0;
  let legacyPhotosSample = [];
  if (d1DatabaseId) {
    try {
      const legacy = await scanLegacyArtistPhotos(client, d1DatabaseId);
      legacyPhotosCount = legacy.length;
      legacyPhotosSample = legacy.slice(0, 5).map((item) => ({ id: item.id, name: item.name, ref: item.ref }));
      if (legacyPhotosCount > 0 && !r2Bucket) {
        blockers.push(`检测到 ${legacyPhotosCount} 条旧版歌手写真需要搬迁，但未配置 R2 桶名称。`);
      }
    } catch (err) {
      warnings.push(`未能预扫描旧版歌手写真（${err.message}），升级时将继续尝试检测。`);
    }
  }

  const targetSchema = Number(manifest.schemaVersion || 0);
  const currentSchema = remoteStatus?.schemaVersion != null ? Number(remoteStatus.schemaVersion) : null;
  const needsDbMigration = currentSchema === null
    || (targetSchema > 0 && currentSchema < targetSchema)
    || remoteStatus?.state === 'upgrade_required';

  if (!hasSetupSecret) {
    if (needsDbMigration) {
      blockers.push('当前实例尚未配置 L2 SETUP_SECRET，无法在部署后调用服务端跨代数据库迁移接口（/api/instance/upgrade/step）。请在「设置 → 当前实例与密钥」填写 SETUP_SECRET。');
    } else {
      warnings.push('尚未配置 L2 SETUP_SECRET；如部署后触发数据库迁移步骤将无法自动执行。');
    }
  }

  if (!bundle.checksumVerified) {
    warnings.push('当前升级包未提供 .sha256 校验文件，仅校验了包内 manifest.json 文件摘要。');
  }

  return {
    canUpgrade: blockers.length === 0,
    blockers,
    warnings,
    needsDbMigration,
    hasSetupSecret,
    activeVersionId,
    d1DatabaseId,
    r2Bucket,
    r2Prefix,
    legacyPhotosCount,
    legacyPhotosSample,
    remoteStatus,
    remoteHealth,
    discovered,
    bindingsCheck,
    bundleSummary: {
      sourceLabel: bundle.sourceLabel,
      version: manifest.version,
      requiredDbVersion: manifest.requiredDbVersion || '',
      schemaVersion: manifest.schemaVersion ?? null,
      minClientVersion: manifest.minClientVersion || '',
      upgradeFrom: Array.isArray(manifest.upgradeFrom) ? manifest.upgradeFrom : [],
      compatibilityDate: manifest.compatibilityDate || '',
      compatibilityFlags: Array.isArray(manifest.compatibilityFlags) ? manifest.compatibilityFlags : [],
      mainModule: bundle.mainModule,
      wasmCount: bundle.wasmModules.length,
      wasmModules: bundle.wasmModules.map((m) => ({ name: m.name, size: m.size, sha256: m.sha256 })),
      assetsCount: bundle.assetFiles.length,
      bundleSha256: bundle.bundleSha256,
      checksumVerified: bundle.checksumVerified,
      size: bundle.size,
    },
  };
}

async function sleep(ms, signal) {
  if (ms <= 0) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason || new Error('已取消升级任务。'));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function executeClosedLoopUpgrade({
  instance,
  client,
  remote,
  bundle,
  setupSecret,
  backupsRoot,
  onLog = () => {},
  onProgress = () => {},
  signal,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxPollAttempts = DEFAULT_MAX_POLL_ATTEMPTS,
}) {
  const manifest = bundle.manifest;
  const steps = [
    { id: 'preflight', label: '升级前体检与绑定校验', status: 'pending' },
    { id: 'backup', label: '强制导出 FTS5 兼容 D1 备份', status: 'pending' },
    { id: 'migrate_photos', label: '无损搬迁旧版 R2 歌手写真', status: 'pending' },
    { id: 'deploy_worker', label: '上传静态资源与 Worker/Wasm', status: 'pending' },
    { id: 'migrate_db', label: '分步执行服务端数据库迁移', status: 'pending' },
    { id: 'verify_health', label: '升级后健康与状态验活', status: 'pending' },
  ];
  const markStep = (id, status, detail = '') => {
    const item = steps.find((s) => s.id === id);
    if (item) {
      item.status = status;
      if (detail) item.detail = detail;
    }
  };

  let backup = null;
  let previousVersionId = null;
  let workerName = String(instance?.workerName || '').trim();
  let photoMigration = null;
  let assetsUpload = null;
  let deployResult = null;
  const dbMigrationSteps = [];
  let finalCounts = null;
  let finalStatus = null;
  let finalHealth = null;

  const buildResult = () => ({
    targetVersion: manifest.version,
    workerName,
    previousVersionId,
    backup,
    photoMigration,
    assetsUpload,
    deployResult,
    dbMigrationSteps,
    counts: finalCounts,
    status: finalStatus,
    health: finalHealth,
    steps,
  });

  try {
    // Stage 1: Preflight
    signal?.throwIfAborted();
    markStep('preflight', 'running');
    onLog(`步骤 1/6：升级前体检（目标版本 v${manifest.version}）...`);
    const preflight = await runUpgradePreflight({
      instance,
      client,
      remote,
      bundle,
      hasSetupSecret: Boolean(String(setupSecret || '').trim()),
    });
    if (!preflight.canUpgrade) {
      throw new Error(`升级前体检未通过：\n- ${preflight.blockers.join('\n- ')}`);
    }
    const d1DatabaseId = preflight.d1DatabaseId;
    const r2Bucket = preflight.r2Bucket;
    const r2Prefix = preflight.r2Prefix;
    previousVersionId = preflight.activeVersionId;
    markStep('preflight', 'completed', `绑定全部满足${previousVersionId ? `，原活跃版本 ${previousVersionId.slice(0, 12)}` : ''}`);
    onLog(`体检通过：必需绑定完整，发现 ${preflight.legacyPhotosCount} 条待搬迁旧歌手写真。`);
    onProgress({ done: 1, total: 6 });

    // Stage 2: Mandatory D1 backup (cannot be skipped)
    signal?.throwIfAborted();
    markStep('backup', 'running');
    onLog('步骤 2/6：强制导出 FTS5 兼容 D1 数据库备份（不可跳过）...');
    const outputDir = join(backupsRoot, instance.id);
    backup = await client.exportD1Sql(d1DatabaseId, {
      outputDir,
      label: `${instance.name}-pre-v${manifest.version}`,
      signal,
      onProgress: ({ status }) => onLog(`  D1 备份进度：${status}`),
    });
    if (!backup?.filePath || !backup?.sha256) {
      throw new Error('强制 D1 备份未生成有效校验和或本地文件，已中止升级。');
    }
    markStep('backup', 'completed', `${backup.filename} (${backup.size} bytes, sha256=${backup.sha256.slice(0, 12)}…)`);
    onLog(`强制 D1 备份完成：${backup.filePath}（sha256: ${backup.sha256}）`);
    onProgress({ done: 2, total: 6 });

    // Stage 3: Lossless R2 legacy artist photo migration
    signal?.throwIfAborted();
    markStep('migrate_photos', 'running');
    onLog('步骤 3/6：扫描并无损搬迁旧版 R2 歌手写真...');
    photoMigration = await migrateLegacyArtistPhotos({
      client,
      databaseId: d1DatabaseId,
      r2Bucket,
      r2Prefix,
      signal,
      onProgress: ({ index, total, action, artist, error }) => {
        if (action === 'migrated') onLog(`  [${index}/${total}] 已无损搬迁写真：${artist}`);
        else if (action === 'cleared') onLog(`  [${index}/${total}] 旧 R2 写真已缺失，已安全重置待重抓：${artist}`);
        else onLog(`  [${index}/${total}] 搬迁失败 [${artist}]：${error}`);
      },
    });
    if (photoMigration.failed > 0) {
      throw new Error(`老歌手写真搬迁存在 ${photoMigration.failed} 条失败，请重试后再升级。`);
    }
    markStep(
      'migrate_photos',
      'completed',
      photoMigration.total
        ? `共 ${photoMigration.total} 条：无损搬迁 ${photoMigration.migrated}，重置缺失 ${photoMigration.clearedMissing}`
        : '无需搬迁（无旧格式写真）',
    );
    onLog(`歌手写真搬迁完成：共 ${photoMigration.total} 条（搬迁 ${photoMigration.migrated}，重置缺失 ${photoMigration.clearedMissing}）。`);
    onProgress({ done: 3, total: 6 });

    // Stage 4: Record rollback version + Assets Upload Session + Worker/Wasm Multipart
    signal?.throwIfAborted();
    markStep('deploy_worker', 'running');
    if (!previousVersionId) {
      previousVersionId = await getActiveWorkerVersionId(client, workerName).catch(() => null);
    }
    onLog(`步骤 4/6：记录回滚版本（${previousVersionId ? previousVersionId.slice(0, 12) : '无历史版本'}），上传静态资源（${bundle.assetFiles.length} 个）...`);
    if (bundle.assetFiles.length) {
      assetsUpload = await client.uploadWorkerAssets(workerName, bundle.assetFiles, {
        signal,
        onProgress: ({ stage, bucketIndex, totalBuckets, uploadedFiles, totalFiles }) => {
          if (stage === 'upload-bucket') {
            onLog(`  上传静态资源批次 ${bucketIndex}/${totalBuckets}（${uploadedFiles}/${totalFiles}）...`);
          }
        },
      });
      onLog(`静态资源上传完成（新传 ${assetsUpload.uploadedFiles}/${assetsUpload.totalFiles} 个文件）。`);
    }

    onLog(`正在上传 Worker 主模块 (${bundle.mainModule}) 与 ${bundle.wasmModules.length} 个 Wasm 模块（显式保留全部 ${FULL_KEEP_BINDINGS.length} 类绑定）...`);
    deployResult = await client.uploadWorkerScript(workerName, {
      mainModule: bundle.mainModule,
      scriptContent: bundle.workerBytes,
      wasmModules: bundle.wasmModules,
      compatibilityDate: manifest.compatibilityDate || '2026-09-23',
      compatibilityFlags: Array.isArray(manifest.compatibilityFlags) ? manifest.compatibilityFlags : [],
      assets: assetsUpload?.jwt ? { jwt: assetsUpload.jwt, config: bundle.assetsConfig } : null,
      preserveBindings: true,
      keepBindings: FULL_KEEP_BINDINGS,
      signal,
    });
    markStep('deploy_worker', 'completed', `已部署 v${manifest.version}${previousVersionId ? `（回滚锚点 ${previousVersionId.slice(0, 12)}）` : ''}`);
    onLog(`Worker v${manifest.version} 部署完成。`);
    onProgress({ done: 4, total: 6 });

    // Stage 5: Server SETUP_SECRET step-by-step DB migration
    signal?.throwIfAborted();
    markStep('migrate_db', 'running');
    onLog('步骤 5/6：等待新版本 Worker 生效并执行服务端分步数据库迁移...');
    let liveStatus = null;
    for (let i = 0; i < maxPollAttempts; i += 1) {
      signal?.throwIfAborted();
      liveStatus = await remote.status().catch(() => null);
      if (liveStatus && (liveStatus.serverVersion === manifest.version || liveStatus.state === 'upgrade_required' || liveStatus.state === 'ready')) {
        break;
      }
      await sleep(pollIntervalMs, signal);
    }

    if (String(setupSecret || '').trim()) {
      const upStatus = await remote.upgradeStatus(setupSecret);
      finalCounts = upStatus?.counts || null;
      if (upStatus?.alreadyUpgraded || upStatus?.completed) {
        onLog(`服务端数据库已是最新结构（schema v${upStatus.schemaVersion ?? manifest.schemaVersion}），无需重复迁移。`);
        markStep('migrate_db', 'completed', '已是最新结构');
      } else {
        const pendingSteps = Array.isArray(upStatus?.steps)
          ? upStatus.steps.filter((s) => s.status !== 'done').map((s) => s.id)
          : [];
        const maxSteps = Math.max(pendingSteps.length + 2, 8);
        for (let iter = 0; iter < maxSteps; iter += 1) {
          signal?.throwIfAborted();
          const stepId = pendingSteps[iter];
          onLog(`  执行迁移步骤${stepId ? `：${stepId}` : ''}...`);
          const stepRes = await remote.upgradeStep(setupSecret, stepId ? { step: stepId } : {});
          dbMigrationSteps.push({
            step: stepRes?.step || stepId || `step-${iter + 1}`,
            details: stepRes?.details || null,
            counts: stepRes?.counts || null,
            state: stepRes?.state || '',
          });
          if (stepRes?.counts) finalCounts = stepRes.counts;
          onLog(`  步骤完成：${stepRes?.step || stepId || 'ok'}${stepRes?.counts ? `（曲目 ${stepRes.counts.tracks ?? '-'}，账号 ${stepRes.counts.accounts ?? '-'}，歌单 ${stepRes.counts.member_playlists ?? '-'}，歌词 ${stepRes.counts.lyric_records ?? '-'}，总歌手 ${stepRes.counts.artist_groups ?? '-'}）` : ''}`);
          if (stepRes?.completed || stepRes?.alreadyUpgraded || !stepRes?.nextStep) {
            break;
          }
        }
        markStep('migrate_db', 'completed', `已完成 ${dbMigrationSteps.length} 步迁移`);
      }
    } else if (liveStatus?.state === 'upgrade_required') {
      throw new Error('新版 Worker 已部署并进入 upgrade_required 状态，但未配置 L2 SETUP_SECRET 无法自动完成迁移。');
    } else {
      markStep('migrate_db', 'completed', '无需迁移');
    }
    onProgress({ done: 5, total: 6 });

    // Stage 6: Post-upgrade health & status verification
    signal?.throwIfAborted();
    markStep('verify_health', 'running');
    onLog('步骤 6/6：轮询 /api/instance/status 与 /api/health 验证站点就绪...');
    let verified = false;
    for (let attempt = 1; attempt <= maxPollAttempts; attempt += 1) {
      signal?.throwIfAborted();
      finalStatus = await remote.status().catch((err) => ({ state: 'unreachable', error: err.message }));
      finalHealth = await remote.health().catch((err) => ({ ok: false, error: err.message }));
      const schemaOk = !manifest.schemaVersion
        || Number(finalStatus?.schemaVersion || 0) >= Number(manifest.schemaVersion);
      const healthOk = finalHealth && finalHealth.ok !== false && finalHealth.state !== 'recovery_required' && !finalHealth.error;
      if (finalStatus?.state === 'ready' && schemaOk && healthOk) {
        verified = true;
        break;
      }
      onLog(`  第 ${attempt}/${maxPollAttempts} 次探活：state=${finalStatus?.state || 'unknown'}，schema=v${finalStatus?.schemaVersion ?? '?'}...`);
      await sleep(pollIntervalMs, signal);
    }
    if (!verified) {
      throw new Error(`升级后验活未通过（当前状态：${finalStatus?.state || 'unreachable'}，schema=v${finalStatus?.schemaVersion ?? '?'}）。请立即检查日志或一键回滚至原版本。`);
    }
    markStep('verify_health', 'completed', `运行正常（v${finalStatus?.serverVersion || manifest.version} / schema v${finalStatus?.schemaVersion}）`);
    onLog(`升级全部完成！当前站点运行正常（v${finalStatus?.serverVersion || manifest.version}，schema v${finalStatus?.schemaVersion}）。`);
    onProgress({ done: 6, total: 6, succeeded: 1 });

    return buildResult();
  } catch (err) {
    for (const s of steps) {
      if (s.status === 'running') {
        s.status = 'failed';
        s.detail = err.message;
      }
    }
    err.upgradeContext = buildResult();
    throw err;
  }
}
