import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGER_VERSION } from './core.mjs';
import { testLocalAiConnection } from './ai.mjs';
import { ManagerStore, defaultBackupsDir } from './store.mjs';
import { RemoteInstance } from './remote.mjs';
import { LocalFolder } from './localFolder.mjs';
import { TaskQueue } from './tasks.mjs';
import { handleCatalogRoutes } from './routes-catalog.mjs';
import { handleLyricsRoutes } from './routes-lyrics.mjs';
import { handleOpsRoutes } from './routes-ops.mjs';

const DEFAULT_STATIC_DIR = resolve(fileURLToPath(new URL('./web/', import.meta.url)));

const json = (res, status, value, extra = {}) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  });
  res.end(JSON.stringify(value));
  return true;
};

const readCookie = (request, key) => String(request.headers.cookie || '')
  .split(';')
  .map((part) => part.trim())
  .find((part) => part.startsWith(`${key}=`))
  ?.slice(key.length + 1);

async function readJson(request, maxBytes = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请求内容过大。');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

export async function createManagerServer({
  port = 0,
  store = new ManagerStore(),
  fetchImpl = fetch,
  staticDir = DEFAULT_STATIC_DIR,
  backupsRoot = defaultBackupsDir(),
} = {}) {
  const sessions = new Map();
  const tasks = new TaskQueue();
  const stagedBundles = new Map();
  const appCsrf = randomBytes(24).toString('base64url');

  const retireSession = async (session, token) => {
    session.localFolder.invalidate();
    tasks.cancelAll(session.instanceId);
    if (session.mode === 'admin') {
      await session.remote.logout().catch(() => {});
    }
    sessions.delete(token);
  };

  const server = createServer(async (request, response) => {
    const host = request.headers.host;
    if (!/^127\.0\.0\.1:\d+$/u.test(host || '')) {
      return json(response, 403, { error: '仅允许通过 127.0.0.1 本地访问 FlareTune Manager。' });
    }
    const origin = `http://${host}`;
    let url;
    try { url = new URL(request.url, origin); }
    catch { return json(response, 400, { error: '请求地址无效。' }); }

    const method = request.method;
    const isMutation = !['GET', 'HEAD'].includes(method);
    if (isMutation && (request.headers.origin !== origin || request.headers['x-requested-with'] !== 'FlareTuneManager')) {
      return json(response, 403, { error: '本地请求来源校验失败。' });
    }

    const token = readCookie(request, 'ft_manager');
    const session = token ? sessions.get(token) : null;
    const localCsrf = session?.csrf || appCsrf;
    if (isMutation && request.headers['x-manager-csrf'] !== localCsrf) {
      return json(response, 403, { error: '本地 CSRF 令牌无效，请刷新页面。' });
    }

    try {
      if (url.pathname === '/api/state' && method === 'GET') {
        const [instances, cfProfiles, lastInstanceId, aiConfig, ingestPrefs] = await Promise.all([
          store.listInstances(),
          store.listCfProfiles(),
          store.getLastInstanceId(),
          store.getAiConfig(),
          store.getIngestPrefs(),
        ]);
        const activeInstance = session ? instances.find((i) => i.id === session.instanceId) || null : null;
        return json(response, 200, {
          version: MANAGER_VERSION,
          csrf: localCsrf,
          loggedIn: Boolean(session && session.mode === 'admin'),
          opsConnected: Boolean(session),
          connectionMode: session ? session.mode : 'disconnected',
          account: session?.mode === 'admin' ? (session.remote.account || null) : null,
          activeInstance,
          lastInstanceId,
          hasActiveTasks: session ? tasks.hasActive(session.instanceId) : false,
          instances,
          cfProfiles,
          aiConfig,
          ingestPrefs,
        });
      }

      if (url.pathname === '/api/ai/config' && method === 'POST') {
        const result = await store.saveAiConfig(await readJson(request));
        return json(response, 200, result);
      }
      if (url.pathname === '/api/ai/test' && method === 'POST') {
        const body = await readJson(request);
        const saved = await store.getAiConfig();
        const config = {
          provider: body.provider || saved.provider,
          baseUrl: body.baseUrl !== undefined ? body.baseUrl : saved.baseUrl,
          model: body.model !== undefined ? body.model : saved.model,
        };
        const apiKey = body.apiKey ? String(body.apiKey).trim() : (saved.savedApiKey ? await store.getAiApiKey() : '');
        const result = await testLocalAiConnection({ config, apiKey, fetchImpl });
        return json(response, 200, result);
      }
      if (url.pathname === '/api/ingest/prefs' && method === 'POST') {
        const ingestPrefs = await store.saveIngestPrefs(await readJson(request));
        return json(response, 200, { ingestPrefs });
      }

      if (url.pathname === '/api/instances' && method === 'GET') {
        return json(response, 200, { instances: await store.listInstances() });
      }
      if (url.pathname === '/api/instances' && method === 'POST') {
        const result = await store.saveInstance(await readJson(request));
        return json(response, 200, result);
      }
      const instRoute = /^\/api\/instances\/([0-9a-f-]{36})$/u.exec(url.pathname);
      if (instRoute && method === 'DELETE') {
        if (session?.instanceId === instRoute[1]) {
          throw new Error('请先切换或断开当前实例，再删除此档案。');
        }
        await store.removeInstance(instRoute[1]);
        return json(response, 200, { ok: true });
      }

      if (url.pathname === '/api/cf-profiles' && method === 'GET') {
        return json(response, 200, { cfProfiles: await store.listCfProfiles() });
      }
      if (url.pathname === '/api/cf-profiles' && method === 'POST') {
        const result = await store.saveCfProfile(await readJson(request));
        return json(response, 200, result);
      }
      const cfRoute = /^\/api\/cf-profiles\/([0-9a-f-]{36})$/u.exec(url.pathname);
      if (cfRoute && method === 'DELETE') {
        await store.removeCfProfile(cfRoute[1]);
        return json(response, 200, { ok: true });
      }

      if ((url.pathname === '/api/connect-ops' || url.pathname === '/api/connect') && method === 'POST') {
        const body = await readJson(request);
        const isOpsOnly = url.pathname === '/api/connect-ops' || body.mode === 'ops';
        if (session && tasks.hasActive(session.instanceId) && !body.forceSwitch) {
          return json(response, 409, {
            error: '当前实例有正在运行的后台任务，切换将中止这些任务。',
            code: 'ACTIVE_TASKS',
          });
        }
        let target = body.instanceId ? await store.findInstance(body.instanceId) : null;
        if (body.instanceId && !target) throw new Error('实例档案不存在。');
        const baseUrl = target?.baseUrl || body.baseUrl;
        if (!baseUrl) throw new Error('请填写实例地址。');

        if (isOpsOnly) {
          const remote = new RemoteInstance(baseUrl, fetchImpl);
          const saved = await store.saveInstance({
            id: target?.id,
            name: target?.name || body.name || new URL(baseUrl).host,
            baseUrl,
            username: body.username !== undefined ? body.username : (target?.username || ''),
            allowEmptyUsername: true,
            setupSecret: body.setupSecret || undefined,
            cfProfileId: body.cfProfileId !== undefined ? body.cfProfileId : target?.cfProfileId,
            workerName: body.workerName !== undefined ? body.workerName : target?.workerName,
            d1DatabaseId: body.d1DatabaseId !== undefined ? body.d1DatabaseId : target?.d1DatabaseId,
            r2Bucket: body.r2Bucket !== undefined ? body.r2Bucket : target?.r2Bucket,
            r2Prefix: body.r2Prefix !== undefined ? body.r2Prefix : target?.r2Prefix,
          });
          await store.setLastInstanceId(saved.profile.id);
          if (session) await retireSession(session, token);
          const nextToken = randomBytes(32).toString('base64url');
          const nextCsrf = randomBytes(24).toString('base64url');
          sessions.set(nextToken, {
            instanceId: saved.profile.id,
            mode: 'ops',
            remote,
            csrf: nextCsrf,
            localFolder: new LocalFolder(),
          });
          return json(response, 200, {
            mode: 'ops',
            loggedIn: false,
            opsConnected: true,
            account: null,
            csrf: nextCsrf,
            instance: saved.profile,
            warning: saved.warning,
          }, {
            'Set-Cookie': `ft_manager=${nextToken}; HttpOnly; SameSite=Strict; Path=/`,
          });
        }

        const username = target?.username || body.username;
        const password = body.password || (target?.savedPassword ? await store.getInstanceSecret(target.id, 'password') : '');
        if (!username || !password) throw new Error('请填写实例地址、管理员账号和密码。');

        const remote = new RemoteInstance(baseUrl, fetchImpl);
        const account = await remote.login(username, password);
        const saved = await store.saveInstance({
          id: target?.id,
          name: target?.name || body.name || new URL(baseUrl).host,
          baseUrl,
          username,
          password,
          setupSecret: body.setupSecret || undefined,
          rememberPassword: body.rememberPassword !== false,
          cfProfileId: body.cfProfileId !== undefined ? body.cfProfileId : target?.cfProfileId,
        });
        await store.setLastInstanceId(saved.profile.id);
        if (session) await retireSession(session, token);
        const nextToken = randomBytes(32).toString('base64url');
        const nextCsrf = randomBytes(24).toString('base64url');
        sessions.set(nextToken, {
          instanceId: saved.profile.id,
          mode: 'admin',
          remote,
          csrf: nextCsrf,
          localFolder: new LocalFolder(),
        });
        return json(response, 200, {
          mode: 'admin',
          loggedIn: true,
          opsConnected: true,
          account,
          csrf: nextCsrf,
          instance: saved.profile,
          warning: saved.warning,
        }, {
          'Set-Cookie': `ft_manager=${nextToken}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }

      if (url.pathname === '/api/disconnect' && method === 'POST') {
        if (session) await retireSession(session, token);
        return json(response, 200, { ok: true }, {
          'Set-Cookie': 'ft_manager=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
        });
      }

      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/tasks' && method === 'GET') {
          const instanceId = session?.instanceId
            || url.searchParams.get('instanceId')
            || request.headers['x-flaretune-instance-id']
            || '';
          if (!instanceId) return json(response, 401, { error: '请先连接一个 FlareTune 实例。' });
          return json(response, 200, { tasks: tasks.list(instanceId) });
        }
        const taskCancel = /^\/api\/tasks\/([0-9a-f-]{36})\/cancel$/u.exec(url.pathname);
        if (taskCancel && method === 'POST') {
          if (!session && !url.searchParams.get('instanceId') && !request.headers['x-flaretune-instance-id']) {
            return json(response, 401, { error: '请先连接一个 FlareTune 实例。' });
          }
          tasks.cancel(taskCancel[1]);
          return json(response, 200, { ok: true });
        }

        // Decoupled Ops Channel: /api/ops/* works without L1 admin login (supports ops-only sessions or explicit instanceId)
        if (url.pathname.startsWith('/api/ops/')) {
          const handledOps = await handleOpsRoutes({
            request, response, url, session, store, tasks, json, readJson, fetchImpl, backupsRoot, stagedBundles,
          });
          if (handledOps) return;
          return json(response, 404, { error: '未知运维接口。' });
        }

        if (!session) return json(response, 401, { error: '请先连接一个 FlareTune 实例。' });
        if (session.mode !== 'admin') {
          return json(response, 401, {
            error: '当前为运维直连模式，请先使用管理员账号登录以访问曲库功能。',
            code: 'ADMIN_LOGIN_REQUIRED',
          });
        }

        const handledCatalog = await handleCatalogRoutes({
          request, response, url, session, store, tasks, json, readJson,
        });
        if (handledCatalog) return;

        const handledLyrics = await handleLyricsRoutes({
          request, response, url, session, store, tasks, fetchImpl, json, readJson,
        });
        if (handledLyrics) return;

        return json(response, 404, { error: '未知接口。' });
      }

      if (method !== 'GET') return json(response, 405, { error: '仅支持 GET 请求。' });
      if (url.pathname === '/favicon.ico') {
        response.writeHead(204);
        response.end();
        return;
      }
      const reqPath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
      const filePath = resolve(join(staticDir, reqPath.slice(1)));
      const rel = relative(staticDir, filePath);
      if (rel.startsWith(`..${sep}`) || rel === '..' || rel.startsWith(sep)) {
        return json(response, 404, { error: '页面不存在。' });
      }
      const bytes = await readFile(filePath);
      const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
      response.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: https: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
      });
      response.end(bytes);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error?.upstreamStatus === 401 ? 401
        : error?.upstreamStatus === 403 ? 403
          : error?.upstreamStatus === 404 ? 404
            : error?.upstreamStatus === 409 ? 409
              : error?.upstreamStatus === 422 ? 422
                : error?.upstreamStatus === 503 ? 503 : 400;
      return json(response, status, {
        error: error?.message || '操作失败。',
        ...(error?.code ? { code: error.code } : {}),
      });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', resolveListen);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    url,
    close: async () => {
      for (const [tok, sess] of [...sessions.entries()]) await retireSession(sess, tok);
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}
