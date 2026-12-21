import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { S3Client, CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

const CF_API = 'https://api.cloudflare.com/client/v4';

export class CloudflareApiError extends Error {
  constructor(message, { status = 0, errors = [] } = {}) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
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
    const d1 = bindings.find((b) => b.type === 'd1' && b.name === 'DB') || bindings.find((b) => b.type === 'd1');
    const r2 = bindings.find((b) => b.type === 'r2_bucket' && b.name === 'MEDIA_BUCKET')
      || bindings.find((b) => b.type === 'r2_bucket');
    const prefix = bindings.find((b) => b.type === 'plain_text' && b.name === 'MEDIA_PREFIX');
    return {
      workerName,
      d1DatabaseId: d1?.id || '',
      r2Bucket: r2?.bucket_name || '',
      r2Prefix: prefix?.text || 'media',
      bindings,
    };
  }

  async listWorkerVersions(workerName, { perPage = 10 } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name) throw new Error('请指定 Worker 名称。');
    const result = await this.request(`/accounts/${this.accountId}/workers/scripts/${name}/versions?per_page=${perPage}`);
    return Array.isArray(result?.items) ? result.items : (Array.isArray(result) ? result : []);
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

  async uploadWorkerScript(workerName, { mainModule = 'index.js', scriptContent, compatibilityDate = '2025-05-01', compatibilityFlags = ['nodejs_compat'], preserveBindings = true } = {}) {
    const name = encodeURIComponent(String(workerName || '').trim());
    if (!name || !scriptContent) throw new Error('缺少 Worker 名称或脚本内容。');
    const metadata = {
      main_module: mainModule,
      compatibility_date: compatibilityDate,
      compatibility_flags: compatibilityFlags,
      ...(preserveBindings ? { keep_bindings: ['d1', 'r2_bucket', 'plain_text', 'secret_text', 'kv_namespace', 'assets'] } : {}),
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
    form.append(mainModule, new Blob([scriptContent], { type: 'application/javascript+module' }), mainModule);
    return this.request(`/accounts/${this.accountId}/workers/scripts/${name}`, {
      method: 'PUT',
      body: form,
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

  async exportD1Sql(databaseId, { outputDir, label = 'backup', onProgress, signal } = {}) {
    const id = encodeURIComponent(String(databaseId || '').trim());
    if (!id) throw new Error('请先配置 D1 数据库 ID。');
    let bookmark = null;
    let signedUrl = '';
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

  async deleteR2Object(bucket, key) {
    const b = encodeURIComponent(String(bucket || '').trim());
    const encodedKey = String(key || '').split('/').map(encodeURIComponent).join('/');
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
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'FlareTune-Manager/1.1.0' },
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
