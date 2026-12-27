import { createHash, randomBytes } from 'node:crypto';
import { MANAGER_VERSION } from './core.mjs';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { S3Client, CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

const CF_API = 'https://api.cloudflare.com/client/v4';

export const FULL_KEEP_BINDINGS = Object.freeze([
  'd1',
  'r2_bucket',
  'kv_namespace',
  'durable_object_namespace',
  'plain_text',
  'secret_text',
  'assets',
]);

const ASSET_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
});

export function assetContentType(assetPath) {
  const ext = extname(String(assetPath || '')).toLowerCase();
  return ASSET_MIME_TYPES[ext] || 'application/octet-stream';
}

export function computeWorkerAssetHash(bytes, assetPath) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const ext = extname(String(assetPath || '')).replace(/^\./u, '').toLowerCase();
  const base64 = buf.toString('base64');
  return createHash('sha256').update(base64).update(ext).digest('hex').slice(0, 32);
}

function encodeR2Key(key) {
  return String(key || '').split('/').map(encodeURIComponent).join('/');
}

export class CloudflareApiError extends Error {
  constructor(message, { status = 0, errors = [] } = {}) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (Array.isArray(value)) {
    const hex = Buffer.from(value).toString('hex');
    return `X'${hex}'`;
  }
  return `'${String(value).replaceAll("'", "''")}'`;
}

export class CloudflareClient {
  constructor({ accountId, apiToken, fetchImpl = fetch } = {}) {
    if (!/^[0-9a-f]{32}$/i.test(String(accountId || '').trim())) {
      throw new Error('Cloudflare Account ID 无效。');
    }
    if (!String(apiToken || '').trim()) {
      throw new Error('请先配置 Cloudflare API Token。');
    }
    this.accountId = String(accountId).trim().toLowerCase();
    this.apiToken = String(apiToken).trim();
    this.fetch = fetchImpl;
  }

  async request(path, options = {}) {
    const response = await this.fetch(`${CF_API}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        Accept: 'application/json',
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; }
    catch { /* non-json */ }
    if (!response.ok || parsed?.success === false) {
      const msg = parsed?.errors?.map((e) => e.message).filter(Boolean).join('; ')
        || `Cloudflare API 返回 HTTP ${response.status}`;
      throw new CloudflareApiError(msg, { status: response.status, errors: parsed?.errors || [] });
    }
    return parsed?.result ?? parsed;
  }

  async verifyToken() {
    return this.request('/user/tokens/verify');
  }

  async listWorkers() {
    const result = await this.request(`/accounts/${this.accountId}/workers/scripts`);
    return Array.isArray(result) ? result : [];
  }

  async getWorkerSettings(workerName) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name) throw new Error('请指定 Worker 名称。');
    return this.request(`/accounts/${this.accountId}/workers/scripts/${name}/settings`);
  }

  async discoverWorkerBindings(workerName) {
    const settings = await this.getWorkerSettings(workerName);
    const bindings = Array.isArray(settings?.bindings) ? settings.bindings : [];
    const byType = {
      d1: [],
      r2_bucket: [],
      kv_namespace: [],
      durable_object_namespace: [],
      plain_text: [],
      secret_text: [],
      assets: [],
      other: [],
    };
    for (const b of bindings) {
      if (!b || typeof b !== 'object') continue;
      const type = String(b.type || '').trim();
      if (Object.hasOwn(byType, type)) byType[type].push(b);
      else byType.other.push(b);
    }
    if (!byType.assets.length && settings?.assets) {
      byType.assets.push({ type: 'assets', name: settings.assets.binding || 'ASSETS', config: settings.assets.config || settings.assets });
    }
    const d1 = byType.d1.find((b) => b.name === 'DB') || byType.d1[0];
    const r2 = byType.r2_bucket.find((b) => b.name === 'MEDIA_BUCKET') || byType.r2_bucket[0];
    const prefix = byType.plain_text.find((b) => b.name === 'MEDIA_PREFIX');
    return {
      workerName,
      d1DatabaseId: d1?.id || '',
      r2Bucket: r2?.bucket_name || '',
      r2Prefix: prefix?.text || 'media',
      compatibilityDate: settings?.compatibility_date || '',
      compatibilityFlags: Array.isArray(settings?.compatibility_flags) ? settings.compatibility_flags : [],
      bindings,
      bindingsByType: byType,
    };
  }

  async listWorkerVersions(workerName, { perPage = 10 } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name) throw new Error('请指定 Worker 名称。');
    const result = await this.request(`/accounts/${this.accountId}/workers/scripts/${name}/versions?per_page=${perPage}`);
    return Array.isArray(result?.items) ? result.items : (Array.isArray(result) ? result : []);
  }

  async listWorkerDeployments(workerName) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name) throw new Error('请指定 Worker 名称。');
    const result = await this.request(`/accounts/${this.accountId}/workers/scripts/${name}/deployments`);
    return Array.isArray(result?.deployments) ? result.deployments : (Array.isArray(result) ? result : []);
  }

  async deployWorkerVersion(workerName, versionId, { message = 'FlareTune Manager deployment' } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    return this.request(`/accounts/${this.accountId}/workers/scripts/${name}/deployments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategy: 'percentage',
        versions: [{ version_id: versionId, percentage: 100 }],
        annotations: { 'workers/message': message },
      }),
    });
  }

  async uploadWorkerAssets(workerName, files = [], { onProgress, signal } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name) throw new Error('请指定 Worker 名称。');
    const manifest = {};
    const byHash = new Map();
    for (const file of files) {
      const normalizedPath = String(file.path || '').startsWith('/') ? String(file.path) : `/${String(file.path || '').replace(/^\/+/u, '')}`;
      const bytes = Buffer.isBuffer(file.bytes) ? file.bytes : Buffer.from(file.bytes);
      const hash = computeWorkerAssetHash(bytes, normalizedPath);
      manifest[normalizedPath] = { hash, size: bytes.length };
      if (!byHash.has(hash)) {
        byHash.set(hash, {
          hash,
          path: normalizedPath,
          bytes,
          contentType: file.contentType || assetContentType(normalizedPath),
        });
      }
    }
    onProgress?.({ stage: 'session', totalFiles: files.length });
    const session = await this.request(`/accounts/${this.accountId}/workers/scripts/${name}/assets-upload-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest }),
      signal,
    });
    const buckets = Array.isArray(session?.buckets) ? session.buckets : [];
    const uploadBuckets = buckets.filter((b) => Array.isArray(b) && b.length > 0);
    const uploadJwt = session?.jwt || '';
    if (!uploadJwt) throw new Error('Cloudflare Assets Upload Session 未返回有效上传令牌。');
    if (!uploadBuckets.length) {
      onProgress?.({ stage: 'complete', uploadedBuckets: 0, totalBuckets: 0, uploadedFiles: 0, totalFiles: files.length });
      return { jwt: uploadJwt, uploadedFiles: 0, totalFiles: files.length, buckets: 0 };
    }
    let completionJwt = '';
    let uploadedFiles = 0;
    for (let i = 0; i < uploadBuckets.length; i += 1) {
      signal?.throwIfAborted();
      const bucket = uploadBuckets[i];
      const form = new FormData();
      for (const hash of bucket) {
        const entry = byHash.get(hash);
        if (!entry) throw new Error(`Assets 上传批次引用了未知哈希：${hash}`);
        form.append(hash, new Blob([entry.bytes.toString('base64')], { type: entry.contentType }), hash);
        uploadedFiles += 1;
      }
      onProgress?.({ stage: 'upload-bucket', bucketIndex: i + 1, totalBuckets: uploadBuckets.length, uploadedFiles, totalFiles: files.length });
      const res = await this.fetch(`${CF_API}/accounts/${this.accountId}/workers/assets/upload?base64=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uploadJwt}`,
          Accept: 'application/json',
        },
        body: form,
        signal,
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* non-json */ }
      if (!res.ok || parsed?.success === false) {
        const msg = parsed?.errors?.map((e) => e.message).filter(Boolean).join('; ')
          || `上传静态资源批次 ${i + 1}/${uploadBuckets.length} 失败（HTTP ${res.status}）`;
        throw new CloudflareApiError(msg, { status: res.status, errors: parsed?.errors || [] });
      }
      if (parsed?.result?.jwt) completionJwt = parsed.result.jwt;
    }
    if (!completionJwt) {
      throw new Error('Cloudflare Assets 批次上传完成但未返回 completion JWT，已中止部署。');
    }
    onProgress?.({ stage: 'complete', uploadedBuckets: uploadBuckets.length, totalBuckets: uploadBuckets.length, uploadedFiles, totalFiles: files.length });
    return { jwt: completionJwt, uploadedFiles, totalFiles: files.length, buckets: uploadBuckets.length };
  }

  async uploadWorkerScript(workerName, {
    mainModule = 'worker.js',
    scriptContent,
    wasmModules = [],
    compatibilityDate = '2026-09-23',
    compatibilityFlags = [],
    assets = null,
    preserveBindings = true,
    keepBindings = FULL_KEEP_BINDINGS,
    signal,
  } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name || !scriptContent) throw new Error('缺少 Worker 名称或脚本内容。');
    const metadata = {
      main_module: mainModule,
      compatibility_date: compatibilityDate,
      ...(Array.isArray(compatibilityFlags) && compatibilityFlags.length ? { compatibility_flags: compatibilityFlags } : {}),
      ...(assets?.jwt ? {
        assets: {
          jwt: assets.jwt,
          ...(assets.config ? { config: assets.config } : {}),
        },
      } : {}),
      ...(preserveBindings ? { keep_bindings: [...keepBindings] } : {}),
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
    form.append(mainModule, new Blob([scriptContent], { type: 'application/javascript+module' }), mainModule);
    for (const mod of wasmModules) {
      if (!mod?.name || !mod?.bytes) continue;
      form.append(mod.name, new Blob([mod.bytes], { type: 'application/wasm' }), mod.name);
    }
    return this.request(`/accounts/${this.accountId}/workers/scripts/${name}`, {
      method: 'PUT',
      body: form,
      signal,
    });
  }

  async listD1Databases() {
    const result = await this.request(`/accounts/${this.accountId}/d1/database`);
    return Array.isArray(result) ? result : [];
  }

  async queryD1(databaseId, sql, params = []) {
    const id = encodeURIComponent(String(databaseId || '').trim());
    if (!id) throw new Error('请先配置 D1 数据库 ID。');
    return this.request(`/accounts/${this.accountId}/d1/database/${id}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
  }

  async exportD1LogicalSql(databaseId, { outputDir, label = 'backup', onProgress, signal } = {}) {
    onProgress?.({ status: 'logical-schema', attempt: 1 });
    const schemaRes = await this.queryD1(
      databaseId,
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 WHEN 'view' THEN 4 ELSE 5 END, name",
    );
    const items = schemaRes?.[0]?.results || [];
    const ftsTables = new Set(
      items
        .filter((r) => r.type === 'table' && /^CREATE\s+VIRTUAL\s+TABLE/iu.test(String(r.sql || '').trim()))
        .map((r) => r.name),
    );
    const isFtsShadow = (name) => {
      for (const fts of ftsTables) {
        if (name.startsWith(`${fts}_`) && ['_data', '_idx', '_content', '_docsize', '_config'].some((sfx) => name === `${fts}${sfx}`)) {
          return true;
        }
      }
      return false;
    };

    await mkdir(outputDir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\..+/u, '');
    const safeLabel = String(label || 'backup').replace(/[^a-zA-Z0-9_-]/gu, '-').slice(0, 40);
    const filename = `${safeLabel}_${stamp}.sql`;
    const filePath = join(outputDir, filename);
    const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;

    const hash = createHash('sha256');
    let byteSize = 0;
    const stream = createWriteStream(tempPath, { mode: 0o600 });
    const writeLine = async (line = '') => {
      const chunk = Buffer.from(`${line}\n`, 'utf8');
      hash.update(chunk);
      byteSize += chunk.length;
      if (!stream.write(chunk)) {
        await new Promise((resolveDrain, rejectDrain) => {
          stream.once('drain', resolveDrain);
          stream.once('error', rejectDrain);
        });
      }
    };

    const dataTables = [];
    let totalRows = 0;
    try {
      await writeLine('-- FlareTune Manager Logical D1 SQL Backup (FTS5-compatible, D1 import ready)');
      await writeLine(`-- Database ID: ${databaseId}`);
      await writeLine(`-- Exported At: ${new Date().toISOString()}`);
      await writeLine('PRAGMA foreign_keys=OFF;');
      await writeLine('');

      for (const row of items) {
        if (row.type === 'table') {
          if (isFtsShadow(row.name)) continue;
          await writeLine(`${row.sql};`);
          if (!ftsTables.has(row.name)) {
            dataTables.push({ name: row.name, withoutRowid: /\bWITHOUT\s+ROWID\b/iu.test(String(row.sql || '')) });
          }
        }
      }
      await writeLine('');

      const pageSize = 500;
      for (let idx = 0; idx < dataTables.length; idx += 1) {
        signal?.throwIfAborted();
        const { name: tbl, withoutRowid } = dataTables[idx];
        onProgress?.({ status: `logical-table:${tbl} (${idx + 1}/${dataTables.length})`, attempt: idx + 1 });

        let pkCols = [];
        if (withoutRowid) {
          const infoRes = await this.queryD1(databaseId, `PRAGMA table_info(${quoteIdent(tbl)})`).catch(() => null);
          pkCols = (infoRes?.[0]?.results || [])
            .filter((c) => Number(c.pk) > 0)
            .sort((a, b) => Number(a.pk) - Number(b.pk))
            .map((c) => c.name);
        }

        let cursorMode = withoutRowid ? (pkCols.length ? 'pk' : 'offset') : 'rowid';
        let lastRowid = null;
        let lastPkVals = null;
        let offset = 0;

        while (true) {
          signal?.throwIfAborted();
          let rows = [];
          if (cursorMode === 'rowid') {
            try {
              const sql = lastRowid === null
                ? `SELECT rowid AS __ft_rowid__, * FROM ${quoteIdent(tbl)} ORDER BY rowid ASC LIMIT ${pageSize}`
                : `SELECT rowid AS __ft_rowid__, * FROM ${quoteIdent(tbl)} WHERE rowid > ? ORDER BY rowid ASC LIMIT ${pageSize}`;
              const pageRes = await this.queryD1(databaseId, sql, lastRowid === null ? [] : [lastRowid]);
              rows = pageRes?.[0]?.results || [];
            } catch (err) {
              if (/no such column:\s*rowid/iu.test(String(err?.message || ''))) {
                const infoRes = await this.queryD1(databaseId, `PRAGMA table_info(${quoteIdent(tbl)})`).catch(() => null);
                pkCols = (infoRes?.[0]?.results || [])
                  .filter((c) => Number(c.pk) > 0)
                  .sort((a, b) => Number(a.pk) - Number(b.pk))
                  .map((c) => c.name);
                cursorMode = pkCols.length ? 'pk' : 'offset';
                continue;
              }
              throw err;
            }
          } else if (cursorMode === 'pk') {
            const orderSql = pkCols.map((c) => `${quoteIdent(c)} ASC`).join(', ');
            let sql;
            let params = [];
            if (lastPkVals === null) {
              sql = `SELECT * FROM ${quoteIdent(tbl)} ORDER BY ${orderSql} LIMIT ${pageSize}`;
            } else if (pkCols.length === 1) {
              sql = `SELECT * FROM ${quoteIdent(tbl)} WHERE ${quoteIdent(pkCols[0])} > ? ORDER BY ${orderSql} LIMIT ${pageSize}`;
              params = [lastPkVals[0]];
            } else {
              const lhs = `(${pkCols.map(quoteIdent).join(', ')})`;
              const rhs = `(${pkCols.map(() => '?').join(', ')})`;
              sql = `SELECT * FROM ${quoteIdent(tbl)} WHERE ${lhs} > ${rhs} ORDER BY ${orderSql} LIMIT ${pageSize}`;
              params = lastPkVals;
            }
            const pageRes = await this.queryD1(databaseId, sql, params);
            rows = pageRes?.[0]?.results || [];
          } else {
            const pageRes = await this.queryD1(databaseId, `SELECT * FROM ${quoteIdent(tbl)} LIMIT ${pageSize} OFFSET ${offset}`);
            rows = pageRes?.[0]?.results || [];
          }

          if (!rows.length) break;
          const cols = Object.keys(rows[0]).filter((c) => c !== '__ft_rowid__');
          const colSql = cols.map(quoteIdent).join(', ');
          for (const r of rows) {
            const vals = cols.map((c) => sqlLiteral(r[c])).join(', ');
            await writeLine(`INSERT INTO ${quoteIdent(tbl)} (${colSql}) VALUES (${vals});`);
          }
          totalRows += rows.length;
          if (rows.length < pageSize) break;
          if (cursorMode === 'rowid') {
            const nextRowid = rows[rows.length - 1].__ft_rowid__;
            if (nextRowid === undefined || nextRowid === null || nextRowid === lastRowid) break;
            lastRowid = nextRowid;
          } else if (cursorMode === 'pk') {
            lastPkVals = pkCols.map((c) => rows[rows.length - 1][c]);
          } else {
            offset += pageSize;
          }
        }
      }
      await writeLine('');

      for (const row of items) {
        if (row.type !== 'table' && !isFtsShadow(row.tbl_name || '') && !isFtsShadow(row.name || '')) {
          await writeLine(`${row.sql};`);
        }
      }
      for (const fts of ftsTables) {
        await writeLine(`INSERT INTO ${quoteIdent(fts)}(${quoteIdent(fts)}) VALUES('rebuild');`);
      }
      await writeLine('PRAGMA foreign_keys=ON;');

      await new Promise((resolveEnd, rejectEnd) => {
        stream.once('error', rejectEnd);
        stream.end(resolveEnd);
      });
      await rename(tempPath, filePath);
      const writtenStat = await stat(filePath);
      if (writtenStat.size !== byteSize) {
        throw new Error(`D1 备份文件大小校验失败（期望 ${byteSize}，实际 ${writtenStat.size}）。`);
      }
      const sha256 = hash.digest('hex');
      return {
        filename,
        filePath,
        size: byteSize,
        sha256,
        createdAt: new Date().toISOString(),
        mode: 'logical-fts5',
        tables: dataTables.length,
        rows: totalRows,
      };
    } catch (err) {
      stream.destroy();
      await unlink(tempPath).catch(() => {});
      throw err;
    }
  }

  async exportD1Sql(databaseId, { outputDir, label = 'backup', onProgress, signal } = {}) {
    const id = encodeURIComponent(String(databaseId || '').trim());
    if (!id) throw new Error('请先配置 D1 数据库 ID。');
    let bookmark = null;
    let signedUrl = '';
    try {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        signal?.throwIfAborted();
        const body = { output_format: 'polling', ...(bookmark ? { current_bookmark: bookmark } : {}) };
        const res = await this.request(`/accounts/${this.accountId}/d1/database/${id}/export`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
        onProgress?.({ status: res.status || 'active', attempt: attempt + 1 });
        if (res.status === 'complete' && res.result?.signed_url) {
          signedUrl = res.result.signed_url;
          break;
        }
        if (res.status === 'error') {
          throw new Error(res.error || 'D1 导出失败。');
        }
        bookmark = res.at_bookmark || bookmark;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (err) {
      if (/virtual tables|fts5/iu.test(String(err?.message || ''))) {
        onProgress?.({ status: '检测到 FTS5 虚拟表，自动切换为全量逻辑 SQL 导出', attempt: 1 });
        return this.exportD1LogicalSql(databaseId, { outputDir, label, onProgress, signal });
      }
      throw err;
    }
    if (!signedUrl) throw new Error('D1 导出超时，请稍后重试。');
    const download = await this.fetch(signedUrl, { signal });
    if (!download.ok) throw new Error(`下载 D1 备份文件失败（HTTP ${download.status}）。`);
    const sqlBytes = Buffer.from(await download.arrayBuffer());
    const sha256 = createHash('sha256').update(sqlBytes).digest('hex');
    await mkdir(outputDir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\..+/u, '');
    const safeLabel = String(label || 'backup').replace(/[^a-zA-Z0-9_-]/gu, '-').slice(0, 40);
    const filename = `${safeLabel}_${stamp}.sql`;
    const filePath = join(outputDir, filename);
    await writeFile(filePath, sqlBytes, { mode: 0o600 });
    return { filename, filePath, size: sqlBytes.length, sha256, createdAt: new Date().toISOString() };
  }

  async listR2Buckets() {
    const result = await this.request(`/accounts/${this.accountId}/r2/buckets`);
    return Array.isArray(result?.buckets) ? result.buckets : (Array.isArray(result) ? result : []);
  }

  async listR2Objects(bucket, { prefix = '', cursor = '', perPage = 1000 } = {}) {
    const b = encodeURIComponent(String(bucket || '').trim());
    if (!b) throw new Error('请先配置 R2 桶名称。');
    const params = new URLSearchParams({ per_page: String(perPage) });
    if (prefix) params.set('prefix', prefix);
    if (cursor) params.set('cursor', cursor);
    const response = await this.fetch(`${CF_API}/accounts/${this.accountId}/r2/buckets/${b}/objects?${params}`, {
      headers: { Authorization: `Bearer ${this.apiToken}`, Accept: 'application/json' },
    });
    const parsed = await response.json();
    if (!response.ok || parsed?.success === false) {
      throw new CloudflareApiError(parsed?.errors?.[0]?.message || `列出 R2 对象失败（HTTP ${response.status}）`, { status: response.status });
    }
    return {
      objects: Array.isArray(parsed.result) ? parsed.result : [],
      truncated: Boolean(parsed.result_info?.is_truncated),
      cursor: parsed.result_info?.cursor || '',
    };
  }

  async getR2Object(bucket, key, { signal } = {}) {
    const b = encodeURIComponent(String(bucket || '').trim());
    if (!b) throw new Error('请先配置 R2 桶名称。');
    const encodedKey = encodeR2Key(key);
    const response = await this.fetch(`${CF_API}/accounts/${this.accountId}/r2/buckets/${b}/objects/${encodedKey}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.apiToken}` },
      signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* non-json */ }
      const msg = parsed?.errors?.map((e) => e.message).filter(Boolean).join('; ')
        || `读取 R2 对象失败（HTTP ${response.status}）`;
      throw new CloudflareApiError(msg, { status: response.status, errors: parsed?.errors || [] });
    }
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      etag: response.headers.get('etag') || '',
    };
  }

  async putR2Object(bucket, key, body, contentType = 'application/octet-stream', { signal } = {}) {
    const b = encodeURIComponent(String(bucket || '').trim());
    if (!b) throw new Error('请先配置 R2 桶名称。');
    const encodedKey = encodeR2Key(key);
    const response = await this.fetch(`${CF_API}/accounts/${this.accountId}/r2/buckets/${b}/objects/${encodedKey}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': contentType || 'application/octet-stream',
      },
      body,
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* non-json */ }
      const msg = parsed?.errors?.map((e) => e.message).filter(Boolean).join('; ')
        || `写入 R2 对象失败（HTTP ${response.status}）`;
      throw new CloudflareApiError(msg, { status: response.status, errors: parsed?.errors || [] });
    }
    return { ok: true, key };
  }

  async deleteR2Object(bucket, key) {
    const b = encodeURIComponent(String(bucket || '').trim());
    const encodedKey = encodeR2Key(key);
    return this.request(`/accounts/${this.accountId}/r2/buckets/${b}/objects/${encodedKey}`, { method: 'DELETE' });
  }
}

export async function listLocalBackups(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
      const fullPath = join(dir, entry.name);
      const info = await stat(fullPath);
      files.push({ filename: entry.name, filePath: fullPath, size: info.size, updatedAt: info.mtime.toISOString() });
    }
    files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return files;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createR2DirectClient({ accountId, bucket, prefix = 'media', accessKeyId, secretAccessKey, jurisdiction = 'default' }) {
  if (!/^[0-9a-f]{32}$/i.test(accountId || '') || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 直传需要有效的 Account ID、桶名与 R2 S3 Access Key / Secret Key。');
  }
  const host = jurisdiction === 'default' ? accountId : `${accountId}.${jurisdiction}`;
  return {
    bucket,
    prefix: String(prefix || 'media').replace(/^\/+|\/+$/gu, ''),
    client: new S3Client({
      region: 'auto',
      endpoint: `https://${host}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    }),
  };
}

export async function uploadDirectToR2(r2, { kind, id, extension, contentType, length, body }, { MultipartUpload = Upload } = {}) {
  const Key = `${r2.prefix}/${kind}/${id}.${extension}`;
  const params = { Bucket: r2.bucket, Key, Body: body, ContentType: contentType };
  if (length <= 100_000_000) {
    await r2.client.send(new PutObjectCommand({ ...params, ContentLength: length, IfNoneMatch: '*' }));
  } else {
    const exists = await r2.client.send(new HeadObjectCommand({ Bucket: r2.bucket, Key }))
      .then(() => true, (err) => (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404 ? false : Promise.reject(err)));
    if (exists) throw new Error('目标媒体对象已存在，请重试。');
    const tempKey = `${r2.prefix}/_manager_tmp/${randomBytes(16).toString('hex')}.part`;
    try {
      const upload = new MultipartUpload({
        client: r2.client,
        params: { ...params, Key: tempKey },
        queueSize: 2,
        partSize: 8 * 1024 * 1024,
        leavePartsOnError: false,
      });
      await upload.done();
      const copy = new CopyObjectCommand({
        Bucket: r2.bucket,
        Key,
        CopySource: `${r2.bucket}/${tempKey}`,
        MetadataDirective: 'COPY',
      });
      copy.middlewareStack.add((next) => async (args) => {
        args.request.headers['cf-copy-destination-if-none-match'] = '*';
        return next(args);
      }, { name: 'r2DestinationMustBeAbsent', step: 'build' });
      await r2.client.send(copy);
    } finally {
      await r2.client.send(new DeleteObjectCommand({ Bucket: r2.bucket, Key: tempKey })).catch(() => {});
    }
  }
  return { path: `${kind}/${id}.${extension}`, size: length };
}

export async function fetchGitHubReleases({ repo = 'arctan303/FlareTune', limit = 10, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=${limit}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': `FlareTune-Manager/${MANAGER_VERSION}` },
  });
  if (!response.ok) throw new Error(`拉取 GitHub Releases 失败（HTTP ${response.status}）。`);
  const list = await response.json();
  return (Array.isArray(list) ? list : []).map((rel) => ({
    tag: rel.tag_name,
    name: rel.name || rel.tag_name,
    publishedAt: rel.published_at,
    prerelease: Boolean(rel.prerelease),
    htmlUrl: rel.html_url,
    assets: (rel.assets || []).map((a) => ({
      name: a.name,
      size: a.size,
      downloadUrl: a.browser_download_url,
    })),
  }));
}
