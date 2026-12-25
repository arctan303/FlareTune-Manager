import { join } from 'node:path';
import { randomMediaId } from './core.mjs';
import { CloudflareClient, fetchGitHubReleases, listLocalBackups } from './cloudflare.mjs';
import { cropSquareJpeg } from './loudness.mjs';
import { defaultBackupsDir } from './store.mjs';

async function resolveCloudflare(session, store, fetchImpl, overrideCfProfileId = null) {
  const inst = await store.findInstance(session.instanceId);
  const cfProfileId = overrideCfProfileId || inst?.cfProfileId;
  if (!cfProfileId) throw new Error('当前实例尚未关联 Cloudflare 凭据档案。');
  const cf = await store.findCfProfile(cfProfileId);
  if (!cf?.savedApiToken) throw new Error('关联的 Cloudflare 档案尚未配置 API Token。');
  const apiToken = await store.getCfSecret(cf.id, 'apiToken');
  if (!apiToken) throw new Error('无法读取 Cloudflare API Token，请重新配置。');
  return {
    instance: inst,
    cfProfile: cf,
    client: new CloudflareClient({ accountId: cf.accountId, apiToken, fetchImpl }),
  };
}

export async function handleOpsRoutes({
  request, response, url, session, store, tasks, json, readJson, fetchImpl = fetch, backupsRoot = defaultBackupsDir(),
}) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/ops/overview' && method === 'GET') {
    const inst = await store.findInstance(session.instanceId);
    const [status, extensions, sources] = await Promise.all([
      session.remote.status().catch((err) => ({ state: 'unreachable', error: err.message })),
      session.remote.listExtensions().catch(() => ({ extensions: [] })),
      session.remote.listSources().catch(() => ({ sources: [] })),
    ]);
    let cfSummary = { linked: false };
    if (inst?.cfProfileId) {
      const cf = await store.findCfProfile(inst.cfProfileId);
      cfSummary = {
        linked: true,
        profileName: cf?.name || '',
        accountId: cf?.accountId || '',
        hasApiToken: Boolean(cf?.savedApiToken),
        hasR2Direct: Boolean(cf?.savedR2AccessKey && cf?.savedR2SecretKey),
        workerName: inst.workerName || '',
        d1DatabaseId: inst.d1DatabaseId || '',
        r2Bucket: inst.r2Bucket || '',
        r2Prefix: inst.r2Prefix || 'media',
      };
    }
    return json(response, 200, {
      instance: {
        id: inst?.id,
        name: inst?.name,
        baseUrl: inst?.baseUrl,
      },
      status,
      extensions: extensions.extensions || [],
      sources: sources.sources || [],
      cf: cfSummary,
    });
  }

  if (path === '/api/ops/cf/test-permissions' && method === 'POST') {
    const body = await readJson(request);
    let client;
    let hasR2S3 = false;
    if (body.accountId && body.apiToken) {
      client = new CloudflareClient({ accountId: body.accountId, apiToken: body.apiToken, fetchImpl });
      hasR2S3 = Boolean(body.r2AccessKeyId && body.r2SecretAccessKey);
    } else {
      const resolved = await resolveCloudflare(session, store, fetchImpl, body.cfProfileId || null);
      client = resolved.client;
      hasR2S3 = Boolean(resolved.cfProfile?.savedR2AccessKey && resolved.cfProfile?.savedR2SecretKey);
    }
    const probe = async (key, label, fn) => {
      try {
        const detail = await fn();
        return { key, label, ok: true, detail };
      } catch (err) {
        return { key, label, ok: false, detail: err.message };
      }
    };
    const checks = await Promise.all([
      probe('token', 'API Token 有效性', async () => {
        const res = await client.verifyToken();
        return `状态：${res?.status || 'active'}`;
      }),
      probe('workers', 'Workers 脚本权限', async () => {
        const list = await client.listWorkers();
        return `正常（发现 ${list.length} 个 Worker）`;
      }),
      probe('d1', 'D1 数据库权限', async () => {
        const list = await client.listD1Databases();
        return `正常（发现 ${list.length} 个 D1 数据库）`;
      }),
      probe('r2', 'R2 存储权限', async () => {
        const list = await client.listR2Buckets();
        return `正常（发现 ${list.length} 个 R2 桶）`;
      }),
    ]);
    checks.push({
      key: 'r2s3',
      label: 'R2 S3 直传密钥（>100MB 可选）',
      ok: hasR2S3,
      detail: hasR2S3 ? '已配置' : '未配置（仅 >100MB 音频直传需要）',
      optional: true,
    });
    return json(response, 200, { ok: checks.filter((c) => !c.optional).every((c) => c.ok), checks });
  }

  if (path === '/api/ops/cf/discover' && method === 'POST') {
    const body = await readJson(request);
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl, body.cfProfileId || null);
    if (body.listOnly) {
      const [workersRes, d1Res, r2Res] = await Promise.allSettled([
        client.listWorkers(),
        client.listD1Databases(),
        client.listR2Buckets(),
      ]);
      const workers = workersRes.status === 'fulfilled'
        ? workersRes.value.map((w) => ({ id: w.id, modifiedOn: w.modified_on }))
        : [];
      const d1Databases = d1Res.status === 'fulfilled'
        ? d1Res.value.map((d) => ({ id: d.uuid || d.id, name: d.name }))
        : [];
      const r2Buckets = r2Res.status === 'fulfilled'
        ? r2Res.value.map((b) => ({ name: b.name }))
        : [];
      return json(response, 200, {
        workers,
        d1Databases,
        r2Buckets,
        errors: {
          workers: workersRes.status === 'rejected' ? workersRes.reason?.message : null,
          d1: d1Res.status === 'rejected' ? d1Res.reason?.message : null,
          r2: r2Res.status === 'rejected' ? r2Res.reason?.message : null,
        },
      });
    }
    const workerName = String(body.workerName || instance?.workerName || '').trim();
    if (!workerName) {
      const workers = await client.listWorkers();
      return json(response, 200, { workers: workers.map((w) => ({ id: w.id, modifiedOn: w.modified_on })) });
    }
    const discovered = await client.discoverWorkerBindings(workerName);
    if (body.persist !== false && instance?.id) {
      await store.saveInstance({
        id: instance.id,
        cfProfileId: body.cfProfileId || instance.cfProfileId,
        workerName: discovered.workerName,
        d1DatabaseId: discovered.d1DatabaseId || instance.d1DatabaseId,
        r2Bucket: discovered.r2Bucket || instance.r2Bucket,
        r2Prefix: discovered.r2Prefix || instance.r2Prefix,
      });
    }
    return json(response, 200, discovered);
  }

  if (path === '/api/ops/backups' && method === 'GET') {
    const dir = join(backupsRoot, session.instanceId);
    return json(response, 200, { directory: dir, backups: await listLocalBackups(dir) });
  }

  if (path === '/api/ops/backups' && method === 'POST') {
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId) throw new Error('请先通过「自动发现绑定」或手动填写 D1 数据库 ID。');
    const dir = join(backupsRoot, instance.id);
    const task = tasks.start({
      instanceId: instance.id,
      kind: 'd1-backup',
      title: `D1 数据库备份（${instance.name}）`,
      total: 1,
    }, async (ctx) => {
      ctx.log('开始触发 Cloudflare D1 导出...');
      const backup = await client.exportD1Sql(instance.d1DatabaseId, {
        outputDir: dir,
        label: instance.name,
        signal: ctx.signal,
        onProgress: ({ status, attempt }) => ctx.log(`导出状态：${status}（第 ${attempt} 次轮询）`),
      });
      ctx.progress({ done: 1, succeeded: 1 });
      ctx.log(`备份完成：${backup.filename}（${backup.size} bytes）`);
      return backup;
    });
    return json(response, 202, { task });
  }

  if (path === '/api/ops/db/inspect' && method === 'GET') {
    const [status, cfRes] = await Promise.all([
      session.remote.status().catch(() => null),
      resolveCloudflare(session, store, fetchImpl).catch(() => null),
    ]);
    let tables = [];
    let trackCount = null;
    if (cfRes?.instance?.d1DatabaseId) {
      const [schemaRes, countRes] = await Promise.all([
        cfRes.client.queryD1(cfRes.instance.d1DatabaseId, "SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name"),
        cfRes.client.queryD1(cfRes.instance.d1DatabaseId, 'SELECT COUNT(*) AS total FROM tracks WHERE availability <> ?', ['deleted']).catch(() => null),
      ]);
      tables = schemaRes?.[0]?.results || [];
      trackCount = countRes?.[0]?.results?.[0]?.total ?? null;
    }
    return json(response, 200, {
      status,
      d1DirectAvailable: Boolean(cfRes?.instance?.d1DatabaseId),
      tableCount: tables.length,
      tables: tables.slice(0, 60),
      trackCount,
    });
  }

  if (path === '/api/ops/db/run-sql' && method === 'POST') {
    const { sql, autoBackup = true } = await readJson(request);
    if (!String(sql || '').trim()) throw new Error('迁移 SQL 不能为空。');
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId) throw new Error('请先配置 D1 数据库 ID。');
    const dir = join(backupsRoot, instance.id);
    const task = tasks.start({
      instanceId: instance.id,
      kind: 'd1-migrate',
      title: `D1 迁移执行（${instance.name}）`,
      total: autoBackup ? 2 : 1,
    }, async (ctx) => {
      let backup = null;
      if (autoBackup) {
        ctx.log('步骤 1/2：升级前自动备份 D1 数据库...');
        backup = await client.exportD1Sql(instance.d1DatabaseId, {
          outputDir: dir,
          label: `${instance.name}-pre-migrate`,
          signal: ctx.signal,
        });
        ctx.progress({ done: 1 });
        ctx.log(`自动备份已保存：${backup.filename}`);
      }
      ctx.log('执行 SQL 迁移...');
      const result = await client.queryD1(instance.d1DatabaseId, sql);
      ctx.progress({ done: autoBackup ? 2 : 1, succeeded: 1 });
      ctx.log('SQL 执行完成，请核对实例状态。');
      return { backup, result };
    });
    return json(response, 202, { task });
  }

  if (path === '/api/ops/releases' && method === 'GET') {
    const releases = await fetchGitHubReleases({ fetchImpl });
    return json(response, 200, { releases });
  }

  if (path === '/api/ops/worker/versions' && method === 'GET') {
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.workerName) throw new Error('请先填写或自动发现 Worker 名称。');
    const [versions, deployments] = await Promise.all([
      client.listWorkerVersions(instance.workerName),
      client.listWorkerDeployments(instance.workerName).catch(() => []),
    ]);
    let activeVersionId = null;
    const latestVersions = Array.isArray(deployments?.[0]?.versions) ? deployments[0].versions : [];
    const activeCandidates = latestVersions
      .filter((entry) => entry?.version_id && Number(entry?.percentage ?? 0) > 0)
      .sort((a, b) => Number(b.percentage || 0) - Number(a.percentage || 0));
    if (activeCandidates.length) {
      activeVersionId = activeCandidates[0].version_id;
    }
    return json(response, 200, {
      workerName: instance.workerName,
      activeVersionId,
      versions: versions.map((v) => ({
        id: v.id,
        number: v.number,
        createdOn: v.metadata?.created_on || v.created_on || '',
        source: v.metadata?.source || '',
        message: v.annotations?.['workers/message'] || '',
        active: Boolean(activeVersionId && v.id === activeVersionId),
      })),
    });
  }

  if (path === '/api/ops/worker/rollback' && method === 'POST') {
    const { versionId } = await readJson(request);
    if (!versionId) throw new Error('请指定要回滚的 Worker 版本 ID。');
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.workerName) throw new Error('请先配置 Worker 名称。');
    const deployment = await client.deployWorkerVersion(instance.workerName, versionId, {
      message: `Rollback via FlareTune Manager to ${versionId}`,
    });
    return json(response, 200, { deployment });
  }

async function collectReferencedMediaKeys(client, databaseId, prefix) {
  const referenced = new Set();
  const expectedTracks = [];
  const expectedCovers = [];
  const addRef = (raw) => {
    const val = String(raw || '').trim().replace(/^\/+/u, '');
    if (!val || /^https?:\/\//iu.test(val) || val.startsWith('media/')) {
      if (val.startsWith(`${prefix}/`)) referenced.add(val);
      return null;
    }
    if (val.startsWith('audio/') || val.startsWith('cover/')) {
      const full = `${prefix}/${val}`;
      referenced.add(full);
      return full;
    }
    return null;
  };
  const scanJsonRefs = (rawJson) => {
    if (!rawJson || typeof rawJson !== 'string') return;
    const matches = rawJson.match(/(?:audio|cover)\/[A-Za-z0-9._-]+/gu);
    if (matches) {
      for (const m of matches) referenced.add(`${prefix}/${m}`);
    }
  };

  const addArtistPhotoRef = (row, entityType) => {
    const rawJson = String(row?.metadata_json || '');
    if (!rawJson.includes('artistPhotos')) return;
    let parsed = null;
    try { parsed = JSON.parse(rawJson); } catch { return; }
    if (parsed?.artistPhotos?.photo?.ref === 'current' && row.id) {
      const key = `${prefix}/artist-photos/${row.id}`;
      referenced.add(key);
      expectedCovers.push({
        entityType,
        id: row.id,
        source: entityType === 'artist_group' ? 'group' : (row.source || 'local'),
        sourceId: entityType === 'artist_group' ? '' : (row.source_id || ''),
        title: row.name || row.id,
        key,
      });
    }
  };

  const [tracksRes, albumsRes, artistsRes] = await Promise.all([
    client.queryD1(databaseId, 'SELECT id, source, source_id, title, media_ref, cover_ref, metadata_json FROM tracks'),
    client.queryD1(databaseId, "SELECT id, source, source_id, title, cover_ref, metadata_json FROM albums WHERE cover_ref IS NOT NULL OR metadata_json LIKE '%cover/%'"),
    client.queryD1(databaseId, "SELECT id, source, source_id, name, cover_ref, metadata_json FROM artists WHERE cover_ref IS NOT NULL OR metadata_json LIKE '%cover/%' OR metadata_json LIKE '%artistPhotos%'"),
  ]);

  for (const row of tracksRes?.[0]?.results || []) {
    if (row.media_ref) {
      const key = addRef(row.media_ref);
      if (key && row.source === 'local') {
        expectedTracks.push({ id: row.id, title: row.title, key });
      }
    }
    if (row.cover_ref) {
      const key = addRef(row.cover_ref);
      if (key) {
        expectedCovers.push({
          entityType: 'track',
          id: row.id,
          source: row.source || 'local',
          sourceId: row.source_id || '',
          title: row.title || row.id,
          key,
        });
      }
    }
    scanJsonRefs(row.metadata_json);
  }
  for (const row of albumsRes?.[0]?.results || []) {
    if (row.cover_ref) {
      const key = addRef(row.cover_ref);
      if (key) {
        expectedCovers.push({
          entityType: 'album',
          id: row.id,
          source: row.source || 'local',
          sourceId: row.source_id || '',
          title: row.title || row.id,
          key,
        });
      }
    }
    scanJsonRefs(row.metadata_json);
  }
  for (const row of artistsRes?.[0]?.results || []) {
    if (row.cover_ref) {
      const key = addRef(row.cover_ref);
      if (key) {
        expectedCovers.push({
          entityType: 'artist',
          id: row.id,
          source: row.source || 'local',
          sourceId: row.source_id || '',
          title: row.name || row.id,
          key,
        });
      }
    }
    addArtistPhotoRef(row, 'artist');
    scanJsonRefs(row.metadata_json);
  }

  try {
    const groupsRes = await client.queryD1(databaseId, "SELECT id, name, metadata_json FROM artist_groups WHERE metadata_json LIKE '%cover/%' OR metadata_json LIKE '%artistPhotos%'");
    for (const row of groupsRes?.[0]?.results || []) {
      addArtistPhotoRef(row, 'artist_group');
      scanJsonRefs(row.metadata_json);
    }
  } catch (err) {
    if (!/no such table/iu.test(String(err?.message || ''))) throw err;
  }

  try {
    const receipts = await client.queryD1(databaseId, 'SELECT media_ref, cover_ref FROM catalog_upload_receipts');
    for (const row of receipts?.[0]?.results || []) {
      if (row.media_ref) addRef(row.media_ref);
      if (row.cover_ref) addRef(row.cover_ref);
    }
  } catch { /* table may not exist on older schema */ }

  return { referenced, expectedTracks, expectedCovers };
}

  if (path === '/api/ops/audit/storage' && method === 'POST') {
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId || !instance.r2Bucket) {
      throw new Error('存储一致性巡检需要先配置 D1 数据库 ID 与 R2 桶名（可使用「自动发现绑定」）。');
    }
    const prefix = String(instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
    const { referenced, expectedTracks, expectedCovers } = await collectReferencedMediaKeys(client, instance.d1DatabaseId, prefix);

    const r2Keys = new Map();
    let cursor = '';
    for (let page = 0; page < 200; page += 1) {
      const listed = await client.listR2Objects(instance.r2Bucket, { prefix: `${prefix}/`, cursor });
      for (const obj of listed.objects) {
        if (obj?.key) r2Keys.set(obj.key, { key: obj.key, size: obj.size || 0, uploaded: obj.uploaded || '' });
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }

    const isAuditableKey = (key) => (
      key.startsWith(`${prefix}/audio/`)
      || key.startsWith(`${prefix}/cover/`)
      || key.startsWith(`${prefix}/artist-photos/`)
    );
    const orphans = [...r2Keys.values()].filter((obj) => isAuditableKey(obj.key) && !referenced.has(obj.key));
    const missing = expectedTracks.filter((item) => !r2Keys.has(item.key));
    const missingCovers = expectedCovers.filter((item) => !r2Keys.has(item.key));
    const missingLocalCovers = missingCovers.filter((item) => item.source === 'local');
    const missingExternalCovers = missingCovers.filter((item) => item.source !== 'local');
    const totalBytes = [...r2Keys.values()].reduce((acc, obj) => acc + (obj.size || 0), 0);
    return json(response, 200, {
      scannedObjects: r2Keys.size,
      totalBytes,
      referencedCount: referenced.size,
      orphans,
      missing,
      missingLocalCovers,
      missingExternalCovers,
    });
  }

async function fetchOfficialProxyCover(session, coverUrl, signal) {
  if (!coverUrl || !String(coverUrl).startsWith('/media/covers/')) return null;
  const res = await session.remote.fetchCover(coverUrl);
  if (!res.ok) return null;
  const ct = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const ext = ct === 'image/png' ? 'png' : ct === 'image/webp' ? 'webp' : 'jpg';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length <= 512) return null;
  // If the proxied upstream URL is a 4:3 ytimg thumbnail, crop off black bars into 1:1
  const isYtimg43 = /i\.ytimg\.com.*\/(?:sd|hq)default\.jpg/iu.test(decodeURIComponent(coverUrl));
  const isYtimg169 = /i\.ytimg\.com.*\/maxresdefault\.jpg/iu.test(decodeURIComponent(coverUrl));
  const finalBuf = (isYtimg43 || isYtimg169)
    ? await cropSquareJpeg(buf, { letterboxed43: isYtimg43, signal })
    : buf;
  return {
    bytes: finalBuf,
    ext: (isYtimg43 || isYtimg169) ? 'jpg' : ext,
    contentType: (isYtimg43 || isYtimg169) ? 'image/jpeg' : ct,
  };
}

async function downloadCleanYtThumb(videoId, { fetchImpl, signal }) {
  for (const [variant, letterboxed43] of [['maxresdefault.jpg', false], ['sddefault.jpg', true], ['hqdefault.jpg', true]]) {
    const res = await fetchImpl(`https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${variant}`, { signal });
    if (res.ok) {
      const raw = Buffer.from(await res.arrayBuffer());
      if (raw.length > 2048) {
        const cropped = await cropSquareJpeg(raw, { letterboxed43, signal });
        return { bytes: cropped, ext: 'jpg', contentType: 'image/jpeg' };
      }
    }
  }
  return null;
}

async function fetchAndUploadCleanYouTubeCover({ session, fetchImpl, signal, albumId, trackId, videoId }) {
  // 1. Prefer official 1:1 album artwork via instance YouTube source
  if (albumId) {
    try {
      const pub = await session.remote.getAlbumPublic(albumId);
      const url = pub?.album?.coverUrl || pub?.coverUrl || '';
      const img = await fetchOfficialProxyCover(session, url, signal);
      if (img) {
        const up = await session.remote.uploadMediaWorker('cover', randomMediaId(), img.ext, img.contentType, img.bytes.length, img.bytes, signal);
        return up.path;
      }
    } catch { /* try track */ }
  }
  // 2. Try official track artwork via instance YouTube source
  if (trackId) {
    try {
      const pub = await session.remote.getTrackPublic(trackId);
      const url = pub?.track?.coverUrl || pub?.coverUrl || '';
      const img = await fetchOfficialProxyCover(session, url, signal);
      if (img) {
        const up = await session.remote.uploadMediaWorker('cover', randomMediaId(), img.ext, img.contentType, img.bytes.length, img.bytes, signal);
        return up.path;
      }
    } catch { /* fallback to ytimg + FFmpeg square crop */ }
  }
  // 3. Fallback to YouTube thumbnail with FFmpeg black-bar removal & 1:1 square crop
  if (videoId) {
    const img = await downloadCleanYtThumb(videoId, { fetchImpl, signal });
    if (img) {
      const up = await session.remote.uploadMediaWorker('cover', randomMediaId(), img.ext, img.contentType, img.bytes.length, img.bytes, signal);
      return up.path;
    }
  }
  return null;
}

  if (path === '/api/ops/audit/recover-external-covers' && method === 'POST') {
    const body = await readJson(request);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw new Error('没有需要恢复的三方源封面。');
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId) throw new Error('请先配置 D1 数据库 ID。');

    const task = tasks.start({
      instanceId: instance.id,
      kind: 'recover-covers',
      title: `恢复缺失三方源封面（${items.length} 项）`,
      total: items.length,
    }, async (ctx) => {
      let done = 0;
      let succeeded = 0;
      let failed = 0;
      const repairedByOldKey = new Map();
      const repairedByAlbumId = new Map();

      // Lookup track -> album_id so tracks can reuse clean 1:1 official album artwork
      const trackAlbumMap = new Map();
      try {
        const rows = await client.queryD1(instance.d1DatabaseId, "SELECT id, album_id FROM tracks WHERE source = 'youtube' AND album_id IS NOT NULL");
        for (const r of rows?.[0]?.results || []) trackAlbumMap.set(r.id, r.album_id);
      } catch { /* ignore */ }

      // Process albums first so tracks can reuse official 1:1 album artwork
      const ordered = [
        ...items.filter((i) => i.entityType === 'album'),
        ...items.filter((i) => i.entityType === 'track'),
        ...items.filter((i) => i.entityType !== 'album' && i.entityType !== 'track'),
      ];
      for (const item of ordered) {
        ctx.signal.throwIfAborted();
        try {
          const now = new Date().toISOString();
          if (item.entityType === 'album' && item.source === 'youtube') {
            await client.queryD1(
              instance.d1DatabaseId,
              'UPDATE albums SET cover_ref = NULL, updated_at = ? WHERE id = ?',
              [now, item.id],
            );
            const newCoverRef = await fetchAndUploadCleanYouTubeCover({
              session, fetchImpl, signal: ctx.signal, albumId: item.id,
            });
            if (newCoverRef) {
              await client.queryD1(
                instance.d1DatabaseId,
                'UPDATE albums SET cover_ref = ?, updated_at = ? WHERE id = ?',
                [newCoverRef, now, item.id],
              );
              repairedByAlbumId.set(item.id, newCoverRef);
              if (item.key) repairedByOldKey.set(item.key, newCoverRef);
            }
            succeeded += 1;
            ctx.log(`已恢复专辑高清封面：${item.title}`);
          } else if (item.entityType === 'track' && item.source === 'youtube') {
            const albumId = trackAlbumMap.get(item.id) || '';
            let newCoverRef = (albumId && repairedByAlbumId.get(albumId)) || repairedByOldKey.get(item.key);
            if (!newCoverRef) {
              await client.queryD1(
                instance.d1DatabaseId,
                'UPDATE tracks SET cover_ref = NULL, updated_at = ? WHERE id = ?',
                [now, item.id],
              );
              newCoverRef = await fetchAndUploadCleanYouTubeCover({
                session, fetchImpl, signal: ctx.signal, albumId, trackId: item.id, videoId: item.sourceId,
              });
              if (!newCoverRef) throw new Error('未能获取到可用封面');
              if (albumId) repairedByAlbumId.set(albumId, newCoverRef);
              if (item.key) repairedByOldKey.set(item.key, newCoverRef);
            }
            await client.queryD1(
              instance.d1DatabaseId,
              'UPDATE tracks SET cover_ref = ?, updated_at = ? WHERE id = ?',
              [newCoverRef, now, item.id],
            );
            succeeded += 1;
            ctx.log(`已恢复曲目高清封面：${item.title}`);
          } else if (item.entityType === 'artist' && item.source === 'youtube') {
            await client.queryD1(
              instance.d1DatabaseId,
              'UPDATE artists SET cover_ref = NULL, updated_at = ? WHERE id = ?',
              [now, item.id],
            );
            await session.remote.getArtistPublic(item.id).catch(() => {});
            succeeded += 1;
            ctx.log(`已触发歌手封面重建：${item.title}`);
          } else {
            throw new Error('暂不支持自动恢复该来源类型');
          }
        } catch (err) {
          failed += 1;
          ctx.log(`失败 [${item.title}]：${err.message}`);
        }
        done += 1;
        ctx.progress({ done, succeeded, failed });
      }
      return { done, succeeded, failed };
    });
    return json(response, 202, { task });
  }

  if (path === '/api/ops/audit/delete-orphans' && method === 'POST') {
    const { keys = [] } = await readJson(request);
    if (!Array.isArray(keys) || !keys.length) throw new Error('请选择要清理的孤儿对象。');
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId || !instance.r2Bucket) {
      throw new Error('缺少 D1 或 R2 配置，为防止误删已中止清理。');
    }
    const prefix = String(instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
    const { referenced } = await collectReferencedMediaKeys(client, instance.d1DatabaseId, prefix);
    let deleted = 0;
    const errors = [];
    for (const key of keys) {
      const k = String(key);
      if (!k.startsWith(`${prefix}/audio/`) && !k.startsWith(`${prefix}/cover/`) && !k.startsWith(`${prefix}/artist-photos/`)) {
        errors.push({ key: k, error: '路径不在允许清理的媒体前缀内。' });
        continue;
      }
      if (referenced.has(k)) {
        errors.push({ key: k, error: '该对象当前仍被数据库引用，已拦截删除。' });
        continue;
      }
      try {
        await client.deleteR2Object(instance.r2Bucket, k);
        deleted += 1;
      } catch (error) {
        errors.push({ key: k, error: error.message });
      }
    }
    return json(response, 200, { deleted, failed: errors.length, errors });
  }

  return false;
}
