import { join } from 'node:path';
import { CloudflareClient, fetchGitHubReleases, listLocalBackups } from './cloudflare.mjs';
import { defaultBackupsDir } from './store.mjs';

async function resolveCloudflare(session, store, fetchImpl) {
  const inst = await store.findInstance(session.instanceId);
  if (!inst?.cfProfileId) throw new Error('当前实例尚未关联 Cloudflare 凭据档案。');
  const cf = await store.findCfProfile(inst.cfProfileId);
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
    const [status, extensions] = await Promise.all([
      session.remote.status().catch((err) => ({ state: 'unreachable', error: err.message })),
      session.remote.listExtensions().catch(() => ({ extensions: [] })),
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
        savedSetupSecret: Boolean(inst?.savedSetupSecret),
      },
      status,
      extensions: extensions.extensions || [],
      cf: cfSummary,
    });
  }

  if (path === '/api/ops/cf/discover' && method === 'POST') {
    const body = await readJson(request);
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    const workerName = String(body.workerName || instance.workerName || '').trim();
    if (!workerName) {
      const workers = await client.listWorkers();
      return json(response, 200, { workers: workers.map((w) => ({ id: w.id, modifiedOn: w.modified_on })) });
    }
    const discovered = await client.discoverWorkerBindings(workerName);
    await store.saveInstance({
      id: instance.id,
      workerName: discovered.workerName,
      d1DatabaseId: discovered.d1DatabaseId || instance.d1DatabaseId,
      r2Bucket: discovered.r2Bucket || instance.r2Bucket,
      r2Prefix: discovered.r2Prefix || instance.r2Prefix,
    });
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
    const versions = await client.listWorkerVersions(instance.workerName);
    return json(response, 200, {
      workerName: instance.workerName,
      versions: versions.map((v) => ({
        id: v.id,
        number: v.number,
        createdOn: v.metadata?.created_on || v.created_on || '',
        source: v.metadata?.source || '',
        message: v.annotations?.['workers/message'] || '',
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

  if (path === '/api/ops/audit/storage' && method === 'POST') {
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    if (!instance.d1DatabaseId || !instance.r2Bucket) {
      throw new Error('存储一致性巡检需要先配置 D1 数据库 ID 与 R2 桶名（可使用「自动发现绑定」）。');
    }
    const prefix = String(instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
    const [d1Audio, d1Cover] = await Promise.all([
      client.queryD1(instance.d1DatabaseId, "SELECT id, title, media_ref FROM tracks WHERE source = 'local' AND availability <> 'deleted' AND media_ref IS NOT NULL"),
      client.queryD1(instance.d1DatabaseId, "SELECT id, cover_ref FROM tracks WHERE source = 'local' AND availability <> 'deleted' AND cover_ref IS NOT NULL"),
    ]);
    const referenced = new Set();
    const expectedTracks = [];
    for (const row of d1Audio?.[0]?.results || []) {
      const key = `${prefix}/${row.media_ref}`;
      referenced.add(key);
      expectedTracks.push({ id: row.id, title: row.title, key });
    }
    for (const row of d1Cover?.[0]?.results || []) {
      if (row.cover_ref) referenced.add(`${prefix}/${row.cover_ref}`);
    }

    const r2Keys = new Map();
    let cursor = '';
    for (let page = 0; page < 20; page += 1) {
      const listed = await client.listR2Objects(instance.r2Bucket, { prefix: `${prefix}/`, cursor });
      for (const obj of listed.objects) {
        if (obj?.key) r2Keys.set(obj.key, { key: obj.key, size: obj.size || 0, uploaded: obj.uploaded || '' });
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }

    const orphans = [...r2Keys.values()].filter((obj) => (
      (obj.key.startsWith(`${prefix}/audio/`) || obj.key.startsWith(`${prefix}/cover/`))
      && !referenced.has(obj.key)
    ));
    const missing = expectedTracks.filter((item) => !r2Keys.has(item.key));
    const totalBytes = [...r2Keys.values()].reduce((acc, obj) => acc + (obj.size || 0), 0);
    return json(response, 200, {
      scannedObjects: r2Keys.size,
      totalBytes,
      referencedCount: referenced.size,
      orphans,
      missing,
    });
  }

  if (path === '/api/ops/audit/delete-orphans' && method === 'POST') {
    const { keys = [] } = await readJson(request);
    if (!Array.isArray(keys) || !keys.length) throw new Error('请选择要清理的孤儿对象。');
    const { instance, client } = await resolveCloudflare(session, store, fetchImpl);
    const prefix = String(instance.r2Prefix || 'media').replace(/^\/+|\/+$/gu, '');
    let deleted = 0;
    const errors = [];
    for (const key of keys) {
      if (!String(key).startsWith(`${prefix}/audio/`) && !String(key).startsWith(`${prefix}/cover/`)) {
        errors.push({ key, error: '路径不在允许清理的媒体前缀内。' });
        continue;
      }
      try {
        await client.deleteR2Object(instance.r2Bucket, key);
        deleted += 1;
      } catch (error) {
        errors.push({ key, error: error.message });
      }
    }
    return json(response, 200, { deleted, failed: errors.length, errors });
  }

  if (path === '/api/ops/setup/verify' && method === 'POST') {
    const body = await readJson(request);
    const inst = await store.findInstance(session.instanceId);
    const secret = body.setupSecret || (inst?.savedSetupSecret ? await store.getInstanceSecret(inst.id, 'setupSecret') : '');
    if (!secret) throw new Error('请输入初始化 Key（SETUP_SECRET）。');
    const result = await session.remote.verifySetup(secret);
    return json(response, 200, result);
  }

  return false;
}
