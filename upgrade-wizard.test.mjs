import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { CloudflareClient, FULL_KEEP_BINDINGS } from './cloudflare.mjs';
import { createManagerServer } from './server.mjs';
import { ManagerStore } from './store.mjs';
import {
  migrateLegacyArtistPhotos,
  parseAndVerifyUpgradeBundle,
  parseTarGz,
  sha256Hex,
} from './upgrade.mjs';

function createMemoryVault() {
  const map = new Map();
  return {
    async get({ service, name }) { return map.get(`${service}:${name}`) ?? null; },
    async set({ service, name, value }) { map.set(`${service}:${name}`, value); },
    async delete({ service, name }) { map.delete(`${service}:${name}`); },
  };
}

function makeTarHeader({ name, size = 0, typeFlag = '0' }) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(100, Buffer.byteLength(name, 'utf8')));
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTestTarGz(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    parts.push(makeTarHeader({ name: entry.name, size: entry.typeFlag === '2' ? 0 : data.length, typeFlag: entry.typeFlag || '0' }));
    if (entry.typeFlag !== '2' && data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

function createServerV11Bundle({ tamperAsset = false } = {}) {
  const workerBytes = Buffer.from('import wasm from "./quickjs-release.wasm"; export default { fetch() { return new Response("ok"); } };\n');
  const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const indexHtml = Buffer.from('<!doctype html><html><body>FlareTune 1.1.0</body></html>\n');
  const appJs = Buffer.from('console.log("flaretune-1.1.0");\n');
  const headersRule = Buffer.from('/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n/\n  Cache-Control: no-cache, must-revalidate\n');
  const assetsIgnore = Buffer.from('_headers\n.assetsignore\n');
  const manifest = {
    manifestVersion: 1,
    version: '1.1.0',
    requiredDbVersion: '1.1.0',
    schemaVersion: 2,
    minClientVersion: '1.1.0',
    upgradeFrom: ['1.0.4'],
    compatibilityDate: '2026-09-23',
    compatibilityFlags: [],
    mainModule: 'worker.js',
    worker: { path: 'worker.js', size: workerBytes.length, sha256: sha256Hex(workerBytes) },
    wasmModules: [
      { name: 'quickjs-release.wasm', path: 'quickjs-release.wasm', size: wasmBytes.length, sha256: sha256Hex(wasmBytes) },
    ],
    assets: {
      dir: 'dist',
      binding: 'ASSETS',
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api', '/api/*', '/auth', '/auth/*', '/media', '/media/*', '/rest', '/rest/*'],
      count: 4,
      files: [
        { path: 'index.html', size: indexHtml.length, sha256: sha256Hex(indexHtml) },
        { path: 'assets/app.js', size: appJs.length, sha256: tamperAsset ? '0'.repeat(64) : sha256Hex(appJs) },
        { path: '_headers', size: headersRule.length, sha256: sha256Hex(headersRule) },
        { path: '.assetsignore', size: assetsIgnore.length, sha256: sha256Hex(assetsIgnore) },
      ],
    },
    requiredBindings: [
      { type: 'd1', name: 'DB' },
      { type: 'r2_bucket', name: 'MEDIA_BUCKET' },
      { type: 'secret_text', name: 'SETUP_SECRET' },
    ],
    optionalBindings: [
      { type: 'plain_text', name: 'MEDIA_PREFIX', default: 'media' },
      { type: 'kv_namespace', name: 'YTM_KV' },
      { type: 'durable_object_namespace', name: 'YTM_MEDIA_RUNTIME', className: 'YouTubeMediaRuntime' },
    ],
    durableObjects: [
      { name: 'YTM_MEDIA_RUNTIME', className: 'YouTubeMediaRuntime', sqlite: true, migrationTag: 'ytm-media-v1' },
    ],
  };
  const tarGz = buildTestTarGz([
    { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
    { name: 'worker.js', data: workerBytes },
    { name: 'quickjs-release.wasm', data: wasmBytes },
    { name: 'dist/index.html', data: indexHtml },
    { name: 'dist/assets/app.js', data: appJs },
    { name: 'dist/_headers', data: headersRule },
    { name: 'dist/.assetsignore', data: assetsIgnore },
  ]);
  const bundleSha = sha256Hex(tarGz);
  return { tarGz, bundleSha, manifest, headersText: headersRule.toString('utf8') };
}

test('parseTarGz blocks path traversal, absolute paths, and symlinks, and parseAndVerifyUpgradeBundle verifies sha256', () => {
  const traversalTar = buildTestTarGz([{ name: '../evil.js', data: 'bad' }]);
  assert.throws(() => parseTarGz(traversalTar), /路径穿越/);

  const absTar = buildTestTarGz([{ name: '/etc/passwd', data: 'bad' }]);
  assert.throws(() => parseTarGz(absTar), /绝对路径/);

  const symlinkTar = buildTestTarGz([{ name: 'manifest.json', typeFlag: '2', data: '' }]);
  assert.throws(() => parseTarGz(symlinkTar), /不安全的链接/);

  const valid = createServerV11Bundle();
  const parsed = parseAndVerifyUpgradeBundle(valid.tarGz, { expectedSha256: valid.bundleSha, sourceLabel: 'test.tar.gz' });
  assert.equal(parsed.manifest.version, '1.1.0');
  assert.equal(parsed.wasmModules.length, 1);
  assert.equal(parsed.assetFiles.length, 2);
  assert.ok(!parsed.assetFiles.some((f) => f.path === '/_headers' || f.path === '/.assetsignore'));
  assert.equal(parsed.assetsConfig._headers, valid.headersText);
  assert.equal(parsed.checksumVerified, true);

  assert.throws(
    () => parseAndVerifyUpgradeBundle(valid.tarGz, { expectedSha256: 'f'.repeat(64) }),
    /SHA256 校验失败/,
  );

  const tampered = createServerV11Bundle({ tamperAsset: true });
  assert.throws(
    () => parseAndVerifyUpgradeBundle(tampered.tarGz),
    /静态资源.*SHA256 校验失败/,
  );
});

test('exportD1LogicalSql avoids BEGIN/COMMIT, uses rowid cursor pagination, and verifies sha256', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-d1-backup-'));
  const queries = [];
  const rows = Array.from({ length: 650 }, (_, idx) => ({
    __ft_rowid__: idx + 1,
    id: `trk_${idx + 1}`,
    title: `Song ${idx + 1}`,
  }));

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    if (url.pathname.endsWith('/export')) {
      return Response.json({ success: false, errors: [{ message: 'D1 export does not support virtual tables (fts5)' }] }, { status: 400 });
    }
    if (url.pathname.endsWith('/query')) {
      const body = JSON.parse(init.body || '{}');
      queries.push({ sql: body.sql, params: body.params });
      if (body.sql.includes('FROM sqlite_schema')) {
        return Response.json({
          success: true,
          result: [{
            results: [
              { type: 'table', name: 'tracks', tbl_name: 'tracks', sql: 'CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT)' },
              { type: 'table', name: 'tracks_fts', tbl_name: 'tracks_fts', sql: 'CREATE VIRTUAL TABLE tracks_fts USING fts5(title)' },
              { type: 'table', name: 'tracks_fts_data', tbl_name: 'tracks_fts_data', sql: 'CREATE TABLE tracks_fts_data(id INTEGER PRIMARY KEY, block BLOB)' },
              { type: 'trigger', name: 'trg_tracks_ai', tbl_name: 'tracks', sql: 'CREATE TRIGGER trg_tracks_ai AFTER INSERT ON tracks BEGIN SELECT 1; END' },
            ],
          }],
        });
      }
      if (body.sql.includes('FROM "tracks"')) {
        assert.doesNotMatch(body.sql, /\bOFFSET\b/iu);
        assert.match(body.sql, /rowid AS __ft_rowid__/u);
        const after = body.params?.length ? Number(body.params[0]) : 0;
        const page = rows.filter((r) => r.__ft_rowid__ > after).slice(0, 500);
        return Response.json({ success: true, result: [{ results: page }] });
      }
    }
    return Response.json({ success: false, errors: [{ message: 'Unhandled' }] }, { status: 404 });
  };

  try {
    const client = new CloudflareClient({
      accountId: '0123456789abcdef0123456789abcdef',
      apiToken: 'cf-tok',
      fetchImpl: mockFetch,
    });
    const backup = await client.exportD1Sql('db-123', { outputDir: dir, label: 'prod' });
    assert.equal(backup.mode, 'logical-fts5');
    assert.equal(backup.rows, 650);

    const content = await readFile(backup.filePath, 'utf8');
    assert.doesNotMatch(content, /BEGIN TRANSACTION;/u);
    assert.doesNotMatch(content, /COMMIT;/u);
    assert.match(content, /PRAGMA foreign_keys=OFF;/u);
    assert.match(content, /INSERT INTO "tracks" \("id", "title"\) VALUES \('trk_1', 'Song 1'\);/u);
    assert.match(content, /INSERT INTO "tracks" \("id", "title"\) VALUES \('trk_650', 'Song 650'\);/u);
    assert.doesNotMatch(content, /tracks_fts_data/u);
    assert.match(content, /INSERT INTO "tracks_fts"\("tracks_fts"\) VALUES\('rebuild'\);/u);
    assert.equal(createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex'), backup.sha256);

    const trackQueries = queries.filter((q) => q.sql.includes('FROM "tracks"'));
    assert.equal(trackQueries.length, 2);
    assert.deepEqual(trackQueries[1].params, [500]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('uploadWorkerAssets filters empty buckets and rejects missing completion JWT', async () => {
  const files = [{ path: '/index.html', bytes: Buffer.from('<h1>ok</h1>') }];

  // Case 1: buckets = [[]] -> returns session JWT immediately without calling /assets/upload
  let uploadCalled = false;
  const clientEmpty = new CloudflareClient({
    accountId: '0123456789abcdef0123456789abcdef',
    apiToken: 'cf-tok',
    fetchImpl: async (inputUrl) => {
      const url = new URL(String(inputUrl));
      if (url.pathname.endsWith('/assets-upload-session')) {
        return Response.json({ success: true, result: { jwt: 'immediate-completion-jwt', buckets: [[]] } });
      }
      uploadCalled = true;
      return Response.json({ success: false }, { status: 500 });
    },
  });
  const emptyRes = await clientEmpty.uploadWorkerAssets('tune', files);
  assert.equal(emptyRes.jwt, 'immediate-completion-jwt');
  assert.equal(emptyRes.buckets, 0);
  assert.equal(uploadCalled, false);

  // Case 2: non-empty bucket uploaded, server omits result.jwt -> MUST throw (never reuse upload JWT)
  const clientMissingCompletion = new CloudflareClient({
    accountId: '0123456789abcdef0123456789abcdef',
    apiToken: 'cf-tok',
    fetchImpl: async (inputUrl, init = {}) => {
      const url = new URL(String(inputUrl));
      if (url.pathname.endsWith('/assets-upload-session')) {
        const body = JSON.parse(init.body || '{}');
        const hash = Object.values(body.manifest)[0].hash;
        return Response.json({ success: true, result: { jwt: 'upload-only-jwt', buckets: [[hash]] } });
      }
      if (url.pathname.endsWith('/workers/assets/upload')) {
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: false }, { status: 404 });
    },
  });
  await assert.rejects(
    () => clientMissingCompletion.uploadWorkerAssets('tune', files),
    /未返回 completion JWT/,
  );
});

test('migrateLegacyArtistPhotos copies legacy R2 photos, clears missing ones, and is idempotent', async () => {
  const r2Store = new Map([
    ['media/artist-photos/art_1/old-uuid.jpg', { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), contentType: 'image/jpeg' }],
  ]);
  const d1Artists = new Map([
    ['art_1', { id: 'art_1', name: '周杰伦', metadata_json: JSON.stringify({ artistPhotos: { revision: 3, photo: { ref: 'old-uuid.jpg', source: 'manual' } } }) }],
    ['art_2', { id: 'art_2', name: 'Missing Photo', metadata_json: JSON.stringify({ artistPhotos: { revision: 1, retryAfter: '2099-01-01', autoMatchVersion: 1, photo: { ref: 'gone.png' } } }) }],
    ['art_3', { id: 'art_3', name: 'Already Current', metadata_json: JSON.stringify({ artistPhotos: { revision: 5, photo: { ref: 'current' } } }) }],
  ]);

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();
    if (url.pathname.endsWith('/query')) {
      const { sql, params } = JSON.parse(init.body || '{}');
      if (sql.startsWith('SELECT id, name, metadata_json FROM artists')) {
        return Response.json({ success: true, result: [{ results: [...d1Artists.values()] }] });
      }
      if (sql.startsWith('UPDATE artists SET metadata_json = ?')) {
        const [meta, , id] = params;
        const row = d1Artists.get(id);
        row.metadata_json = meta;
        return Response.json({ success: true, result: [{ meta: { changes: 1 } }] });
      }
    }
    if (url.pathname.includes('/r2/buckets/media-bucket/objects/')) {
      const key = decodeURIComponent(url.pathname.split('/objects/')[1]);
      if (method === 'GET') {
        const hit = r2Store.get(key);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(hit.bytes, { status: 200, headers: { 'Content-Type': hit.contentType } });
      }
      if (method === 'PUT') {
        const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
        const ct = init.headers?.['Content-Type'] || init.headers?.['content-type'] || 'application/octet-stream';
        r2Store.set(key, { bytes, contentType: ct });
        return new Response('', { status: 200 });
      }
    }
    return Response.json({ success: false, errors: [{ message: `Unhandled ${url.pathname}` }] }, { status: 404 });
  };

  const client = new CloudflareClient({
    accountId: '0123456789abcdef0123456789abcdef',
    apiToken: 'cf-tok',
    fetchImpl: mockFetch,
  });

  const first = await migrateLegacyArtistPhotos({
    client, databaseId: 'd1-1', r2Bucket: 'media-bucket', r2Prefix: 'media',
  });
  assert.equal(first.total, 2);
  assert.equal(first.migrated, 1);
  assert.equal(first.clearedMissing, 1);
  assert.equal(first.failed, 0);

  // Verify fixed key written with preserved Content-Type
  const copied = r2Store.get('media/artist-photos/art_1');
  assert.ok(copied);
  assert.equal(copied.contentType, 'image/jpeg');
  assert.deepEqual(copied.bytes, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));

  const art1Meta = JSON.parse(d1Artists.get('art_1').metadata_json);
  assert.equal(art1Meta.artistPhotos.photo.ref, 'current');
  assert.equal(art1Meta.artistPhotos.revision, 4);

  const art2Meta = JSON.parse(d1Artists.get('art_2').metadata_json);
  assert.equal(art2Meta.artistPhotos.photo, null);
  assert.equal(art2Meta.artistPhotos.retryAfter, undefined);
  assert.equal(art2Meta.artistPhotos.autoMatchVersion, undefined);
  assert.equal(art2Meta.artistPhotos.revision, 2);

  // Second run is strictly idempotent (0 legacy rows left)
  const second = await migrateLegacyArtistPhotos({
    client, databaseId: 'd1-1', r2Bucket: 'media-bucket', r2Prefix: 'media',
  });
  assert.equal(second.total, 0);
  assert.equal(second.migrated, 0);
});

test('Decoupled ops mode, Scheme A end-to-end upgrade wizard, rollback on failure, external track edit & KuGou cover recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-scheme-a-'));
  const backupsDir = join(dir, 'backups');
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault: createMemoryVault() });
  const { tarGz, bundleSha } = createServerV11Bundle();

  let serverState = 'upgrade_required';
  let serverVersion = '1.0.4';
  let schemaVersion = 1;
  let failMigrationStep = false;
  const migrationStepsOrder = ['schema_and_groups', 'backfill_media_refs', 'clear_unmigrated_legacy_photos', 'drop_csrf_column', 'finalize_version'];
  const completedSteps = new Set();
  const recorded = {
    assetUploadSession: null,
    assetBucketUploads: [],
    workerUploadMetadata: null,
    workerUploadParts: [],
    migrationStepCalls: [],
    rollbacks: [],
    externalTrackUpdates: [],
    kugouCoverUpdates: [],
  };
  let missingSecretBinding = false;

  const r2Store = new Map([
    ['media/artist-photos/art_legacy/abc.jpg', { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]), contentType: 'image/jpeg' }],
  ]);
  const d1Artists = new Map([
    ['art_legacy', { id: 'art_legacy', name: 'Legacy Singer', metadata_json: JSON.stringify({ artistPhotos: { revision: 2, photo: { ref: 'abc.jpg' } } }) }],
  ]);

  const mockFetch = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl));
    const method = (init.method || 'GET').toUpperCase();

    // GitHub Releases & asset downloads
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases')) {
      return Response.json([{
        tag_name: 'v1.1.0',
        name: 'v1.1.0',
        published_at: '2026-12-26T00:00:00Z',
        prerelease: false,
        html_url: 'https://github.com/arctan303/FlareTune/releases/tag/v1.1.0',
        assets: [
          { name: 'flaretune-server-v1.1.0.tar.gz', size: tarGz.length, browser_download_url: 'https://dl.example.com/flaretune-server-v1.1.0.tar.gz' },
          { name: 'flaretune-server-v1.1.0.sha256', size: 100, browser_download_url: 'https://dl.example.com/flaretune-server-v1.1.0.sha256' },
        ],
      }]);
    }
    if (url.hostname === 'dl.example.com') {
      if (url.pathname.endsWith('.sha256')) {
        return new Response(`${bundleSha}  flaretune-server-v1.1.0.tar.gz\n`, { status: 200 });
      }
      return new Response(tarGz, { status: 200 });
    }

    // Cloudflare API mocks
    if (url.hostname === 'api.cloudflare.com') {
      if (url.pathname.endsWith('/workers/scripts/tune/settings')) {
        const bindings = [
          { type: 'd1', name: 'DB', id: 'd1-prod-uuid' },
          { type: 'r2_bucket', name: 'MEDIA_BUCKET', bucket_name: 'tune-r2' },
          { type: 'plain_text', name: 'MEDIA_PREFIX', text: 'media' },
          { type: 'kv_namespace', name: 'YTM_KV', namespace_id: 'kv-1' },
          { type: 'durable_object_namespace', name: 'YTM_MEDIA_RUNTIME', class_name: 'YouTubeMediaRuntime' },
          { type: 'assets', name: 'ASSETS' },
          ...(missingSecretBinding ? [] : [{ type: 'secret_text', name: 'SETUP_SECRET' }]),
        ];
        return Response.json({
          success: true,
          result: { compatibility_date: '2026-09-23', compatibility_flags: [], bindings },
        });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/deployments') && method === 'GET') {
        return Response.json({
          success: true,
          result: { deployments: [{ versions: [{ version_id: 'ver-104-anchor', percentage: 100 }] }] },
        });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/versions')) {
        return Response.json({
          success: true,
          result: { items: [{ id: 'ver-104-anchor', number: 4, metadata: { created_on: '2026-12-20T00:00:00Z' } }] },
        });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/deployments') && method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        recorded.rollbacks.push(body.versions?.[0]?.version_id);
        return Response.json({ success: true, result: { id: 'dep-rb', versions: body.versions } });
      }
      if (url.pathname.endsWith('/workers/scripts/tune/assets-upload-session') && method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        recorded.assetUploadSession = body;
        const hashes = Object.values(body.manifest).map((m) => m.hash);
        return Response.json({
          success: true,
          result: { jwt: 'upload-session-jwt', buckets: [hashes] },
        });
      }
      if (url.pathname.endsWith('/workers/assets/upload') && method === 'POST') {
        assert.equal(url.searchParams.get('base64'), 'true');
        assert.equal(init.headers?.Authorization, 'Bearer upload-session-jwt');
        const keys = [];
        for (const [k] of init.body.entries()) keys.push(k);
        recorded.assetBucketUploads.push(keys);
        return Response.json({ success: true, result: { jwt: 'assets-completion-jwt' } });
      }
      if (url.pathname.endsWith('/workers/scripts/tune') && method === 'PUT') {
        const form = init.body;
        const partNames = [];
        for (const [name, value] of form.entries()) {
          partNames.push({ name, type: value.type });
          if (name === 'metadata') {
            recorded.workerUploadMetadata = JSON.parse(await value.text());
          }
        }
        recorded.workerUploadParts = partNames;
        serverVersion = '1.1.0';
        serverState = 'upgrade_required';
        return Response.json({ success: true, result: { id: 'tune' } });
      }
      if (url.pathname.endsWith('/d1/database/d1-prod-uuid/export')) {
        return Response.json({ success: true, result: { status: 'complete', result: { signed_url: 'https://r2-export.example.com/dump.sql' } } });
      }
      if (url.pathname.endsWith('/d1/database/d1-prod-uuid/query')) {
        const { sql, params } = JSON.parse(init.body || '{}');
        if (sql.includes('FROM artists WHERE metadata_json LIKE')) {
          return Response.json({ success: true, result: [{ results: [...d1Artists.values()] }] });
        }
        if (sql.startsWith('UPDATE artists SET metadata_json = ?')) {
          const [meta, , id] = params;
          if (d1Artists.has(id)) d1Artists.get(id).metadata_json = meta;
          return Response.json({ success: true, result: [{ meta: { changes: 1 } }] });
        }
        if (sql.startsWith('UPDATE albums SET cover_ref =') || sql.startsWith('UPDATE tracks SET cover_ref =')) {
          recorded.kugouCoverUpdates.push({ sql, params });
          return Response.json({ success: true, result: [{ meta: { changes: 1 } }] });
        }
        return Response.json({ success: true, result: [{ results: [] }] });
      }
      if (url.pathname.includes('/r2/buckets/tune-r2/objects/')) {
        const key = decodeURIComponent(url.pathname.split('/objects/')[1]);
        if (method === 'GET') {
          const hit = r2Store.get(key);
          if (!hit) return new Response('Not Found', { status: 404 });
          return new Response(hit.bytes, { status: 200, headers: { 'Content-Type': hit.contentType } });
        }
        if (method === 'PUT') {
          const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
          r2Store.set(key, { bytes, contentType: init.headers?.['Content-Type'] || 'image/jpeg' });
          return new Response('', { status: 200 });
        }
      }
      return Response.json({ success: false, errors: [{ message: `Unhandled CF ${url.pathname}` }] }, { status: 404 });
    }

    if (url.hostname === 'r2-export.example.com') {
      return new Response('PRAGMA foreign_keys=OFF;\nCREATE TABLE ft_instance (schema_version INT);\n', { status: 200 });
    }

    // Upstream KuGou cover image
    if (url.hostname === 'kugou-img.example.com') {
      return new Response(Buffer.alloc(1024, 0xaa), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    }

    // Remote FlareTune Server mocks
    if (url.pathname === '/api/instance/status') {
      return Response.json({
        ok: true,
        data: {
          state: serverState,
          schemaVersion,
          targetVersion: 2,
          serverVersion,
          requiredDbVersion: '1.1.0',
          minClientVersion: '1.1.0',
        },
      });
    }
    if (url.pathname === '/api/health') {
      return Response.json({
        ok: true,
        data: { state: serverState, schemaVersion, targetVersion: 2, serverVersion },
      });
    }
    if (url.pathname === '/api/instance/upgrade/status' && method === 'GET') {
      const secret = init.headers?.['X-FlareTune-Setup-Secret'];
      if (secret !== 'super-setup-secret') {
        return Response.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid setup secret' } }, { status: 401 });
      }
      const steps = migrationStepsOrder.map((id) => ({ id, status: completedSteps.has(id) ? 'done' : 'pending' }));
      const next = steps.find((s) => s.status === 'pending')?.id || null;
      return Response.json({
        ok: true,
        data: {
          state: serverState,
          alreadyUpgraded: !next,
          completed: !next,
          serverVersion,
          requiredDbVersion: '1.1.0',
          schemaVersion,
          targetVersion: 2,
          nextStep: next,
          steps,
          counts: { accounts: 2, tracks: 42, member_playlists: 3, lyric_records: 15, artist_groups: 4 },
        },
      });
    }
    if (url.pathname === '/api/instance/upgrade/step' && method === 'POST') {
      const secret = init.headers?.['X-FlareTune-Setup-Secret'];
      if (secret !== 'super-setup-secret') {
        return Response.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid setup secret' } }, { status: 401 });
      }
      if (failMigrationStep) {
        return Response.json({ ok: false, error: { code: 'MIGRATION_FAILED', message: 'Simulated migration error' } }, { status: 500 });
      }
      const body = JSON.parse(init.body || '{}');
      const nextPending = migrationStepsOrder.find((id) => !completedSteps.has(id));
      const stepId = body.step || nextPending;
      recorded.migrationStepCalls.push(stepId);
      if (stepId) completedSteps.add(stepId);
      if (stepId === 'finalize_version') {
        schemaVersion = 2;
        serverState = 'ready';
      }
      const steps = migrationStepsOrder.map((id) => ({ id, status: completedSteps.has(id) ? 'done' : 'pending' }));
      const next = steps.find((s) => s.status === 'pending')?.id || null;
      return Response.json({
        ok: true,
        data: {
          step: stepId,
          alreadyUpgraded: false,
          completed: !next,
          state: serverState,
          schemaVersion,
          targetVersion: 2,
          serverVersion,
          requiredDbVersion: '1.1.0',
          nextStep: next,
          steps,
          counts: { accounts: 2, tracks: 42, member_playlists: 3, lyric_records: 15, artist_groups: 4 },
        },
      });
    }
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      if (serverState === 'upgrade_required') {
        return Response.json({
          ok: false,
          error: { code: 'UPGRADE_REQUIRED', message: 'Instance requires database upgrade', serverVersion: '1.1.0', requiredDbVersion: '1.1.0' },
          message: 'Instance requires database upgrade',
        }, { status: 503 });
      }
      return new Response(JSON.stringify({
        ok: true,
        data: { authenticated: true, user: { accountId: 'acc_admin', username: 'admin', role: 'admin' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'ft_session=tok; Path=/' } });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') return Response.json({ ok: true, data: {} });
    if (url.pathname === '/api/admin/catalog/tracks/trk_kugou_999' && method === 'PUT') {
      const payload = JSON.parse(init.body || '{}');
      recorded.externalTrackUpdates.push(payload);
      return Response.json({ ok: true, data: { id: 'trk_kugou_999', source: 'kugou', ...payload } });
    }
    if (url.pathname === '/api/albums/alb_kugou_1' && method === 'GET') {
      return Response.json({ ok: true, data: { album: { id: 'alb_kugou_1', coverUrl: 'https://kugou-img.example.com/alb1.jpg' } } });
    }
    if (url.pathname === '/api/tracks/trk_kugou_999' && method === 'GET') {
      return Response.json({ ok: true, data: { track: { id: 'trk_kugou_999', coverUrl: 'https://kugou-img.example.com/trk999.jpg' } } });
    }
    if (url.pathname.startsWith('/api/admin/catalog/media/cover/') && method === 'PUT') {
      const rel = url.pathname.split('/api/admin/catalog/media/')[1];
      return Response.json({ ok: true, data: { path: rel } });
    }
    return Response.json({ ok: false, error: 'NOT_FOUND', path: url.pathname }, { status: 404 });
  };

  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mockFetch, backupsRoot: backupsDir });

  try {
    const initState = await (await fetch(`${url}/api/state`)).json();
    let csrf = initState.csrf;
    let cookie = '';
    const req = async (method, path, body, extraHeaders = {}) => {
      const isRaw = Buffer.isBuffer(body);
      const res = await fetch(`${url}${path}`, {
        method,
        headers: {
          ...(method !== 'GET' ? {
            Origin: url,
            'X-Requested-With': 'FlareTuneManager',
            'X-Manager-Csrf': csrf,
          } : {}),
          ...(body !== undefined && !isRaw ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...extraHeaders,
        },
        body: body !== undefined ? (isRaw ? body : JSON.stringify(body)) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const data = await res.json();
      if (data.csrf) csrf = data.csrf;
      return { status: res.status, data };
    };

    // 1. Setup CF profile
    const cf = await req('POST', '/api/cf-profiles', {
      name: 'ProdCF',
      accountId: '0123456789abcdef0123456789abcdef',
      apiToken: 'cf-live-token',
    });
    assert.equal(cf.status, 200);

    // 2. L1 admin login fails with 503 while instance is upgrade_required
    const failedLogin = await req('POST', '/api/connect', {
      name: 'MyTune',
      baseUrl: 'https://tune.example.com',
      username: 'admin',
      password: 'pw',
      cfProfileId: cf.data.profile.id,
    });
    assert.equal(failedLogin.status, 503);
    assert.equal(failedLogin.data.code, 'UPGRADE_REQUIRED');

    // 3. Decoupled ops-only connection succeeds WITHOUT L1 admin login!
    const opsConn = await req('POST', '/api/connect-ops', {
      name: 'MyTune',
      baseUrl: 'https://tune.example.com',
      cfProfileId: cf.data.profile.id,
      workerName: 'tune',
      setupSecret: 'super-setup-secret',
    });
    assert.equal(opsConn.status, 200);
    assert.equal(opsConn.data.mode, 'ops');
    assert.equal(opsConn.data.loggedIn, false);
    assert.equal(opsConn.data.opsConnected, true);
    assert.equal(opsConn.data.instance.savedSetupSecret, true);

    // Catalog route blocked in ops-only mode, but ops routes work!
    const catBlocked = await req('GET', '/api/catalog/tracks');
    assert.equal(catBlocked.status, 401);
    assert.equal(catBlocked.data.code, 'ADMIN_LOGIN_REQUIRED');

    const overview = await req('GET', '/api/ops/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.data.status.state, 'upgrade_required');
    assert.equal(overview.data.instance.savedSetupSecret, true);

    // 4. Preflight blocks when a required binding is missing
    missingSecretBinding = true;
    const blockedStage = await req('POST', '/api/ops/upgrade/stage-release', { releaseTag: 'v1.1.0' });
    assert.equal(blockedStage.status, 200);
    assert.equal(blockedStage.data.preflight.canUpgrade, false);
    assert.ok(blockedStage.data.preflight.blockers.some((b) => b.includes('SETUP_SECRET')));
    missingSecretBinding = false;

    // 5. Stage local offline .tar.gz bundle & verify full preflight passes
    const stagedUpload = await req('POST', '/api/ops/upgrade/stage-upload', tarGz, {
      'Content-Type': 'application/gzip',
      'X-Bundle-Name': 'flaretune-server-v1.1.0.tar.gz',
      'X-Bundle-Sha256': bundleSha,
    });
    assert.equal(stagedUpload.status, 200);
    assert.equal(stagedUpload.data.preflight.canUpgrade, true);
    assert.equal(stagedUpload.data.preflight.legacyPhotosCount, 1);
    assert.equal(stagedUpload.data.preflight.activeVersionId, 'ver-104-anchor');
    const bundleId = stagedUpload.data.bundleId;

    // 6. Test failure mid-upgrade preserves rollback version + local backup path
    failMigrationStep = true;
    const failRun = await req('POST', '/api/ops/upgrade/run', { bundleId, pollIntervalMs: 0, maxPollAttempts: 2 });
    assert.equal(failRun.status, 202);
    let failedTask = null;
    for (let i = 0; i < 40; i += 1) {
      const list = (await req('GET', '/api/tasks')).data.tasks;
      const t = list.find((x) => x.id === failRun.data.task.id);
      if (t && t.status !== 'running') { failedTask = t; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(failedTask?.status, 'failed');
    assert.equal(failedTask?.result?.previousVersionId, 'ver-104-anchor');
    assert.ok(failedTask?.result?.backup?.filePath?.endsWith('.sql'));
    assert.ok(failedTask?.result?.backup?.sha256);

    // One-click rollback succeeds
    const rb = await req('POST', '/api/ops/worker/rollback', { versionId: failedTask.result.previousVersionId });
    assert.equal(rb.status, 200);
    assert.deepEqual(recorded.rollbacks, ['ver-104-anchor']);

    // 7. Run complete closed-loop Scheme A upgrade to success!
    failMigrationStep = false;
    const okRun = await req('POST', '/api/ops/upgrade/run', { bundleId, pollIntervalMs: 0, maxPollAttempts: 3 });
    assert.equal(okRun.status, 202);
    let okTask = null;
    for (let i = 0; i < 40; i += 1) {
      const list = (await req('GET', '/api/tasks')).data.tasks;
      const t = list.find((x) => x.id === okRun.data.task.id);
      if (t && t.status !== 'running') { okTask = t; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(okTask?.status, 'completed');
    assert.equal(okTask?.result?.status?.state, 'ready');
    assert.equal(okTask?.result?.status?.schemaVersion, 2);
    assert.deepEqual(recorded.migrationStepCalls, migrationStepsOrder);

    // Verify Assets Upload Session + Worker/Wasm Multipart + FULL keep_bindings (including DO & Secrets!)
    assert.ok(recorded.assetUploadSession?.manifest?.['/index.html']);
    assert.ok(recorded.assetUploadSession?.manifest?.['/assets/app.js']);
    assert.equal(recorded.assetUploadSession?.manifest?.['/_headers'], undefined);
    assert.equal(recorded.assetUploadSession?.manifest?.['/.assetsignore'], undefined);
    assert.equal(recorded.workerUploadMetadata.main_module, 'worker.js');
    assert.equal(recorded.workerUploadMetadata.compatibility_date, '2026-09-23');
    assert.equal(recorded.workerUploadMetadata.assets.jwt, 'assets-completion-jwt');
    assert.match(recorded.workerUploadMetadata.assets.config._headers, /Cache-Control: public, max-age=31536000, immutable/);
    assert.deepEqual(recorded.workerUploadMetadata.assets.config.run_worker_first, ['/api', '/api/*', '/auth', '/auth/*', '/media', '/media/*', '/rest', '/rest/*']);
    assert.deepEqual(recorded.workerUploadMetadata.keep_bindings, [...FULL_KEEP_BINDINGS]);
    assert.ok(recorded.workerUploadParts.some((p) => p.name === 'worker.js' && p.type === 'application/javascript+module'));
    assert.ok(recorded.workerUploadParts.some((p) => p.name === 'quickjs-release.wasm' && p.type === 'application/wasm'));

    // Verify legacy artist photo was migrated to fixed R2 key
    assert.ok(r2Store.has('media/artist-photos/art_legacy'));
    assert.equal(JSON.parse(d1Artists.get('art_legacy').metadata_json).artistPhotos.photo.ref, 'current');

    // 8. Now site is ready -> L1 admin login succeeds, external track edit & KuGou cover recovery work!
    const adminLogin = await req('POST', '/api/connect', {
      instanceId: opsConn.data.instance.id,
      username: 'admin',
      password: 'pw',
      forceSwitch: true,
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.loggedIn, true);

    // Legacy Drift #1: External track allows artistIds/artistCredits/artist/albumId/album
    const extEdit = await req('PUT', '/api/catalog/tracks/trk_kugou_999', {
      title: 'KuGou Song',
      artistIds: ['art_loc_1', 'art_kugou_2'],
      albumId: 'alb_loc_1',
      language: 'zh',
      expectedUpdatedAt: '2026-12-26T00:00:00.000Z',
    });
    assert.equal(extEdit.status, 200);
    assert.deepEqual(recorded.externalTrackUpdates[0].artistIds, ['art_loc_1', 'art_kugou_2']);
    assert.equal(recorded.externalTrackUpdates[0].albumId, 'alb_loc_1');

    // Legacy Drift #2: Missing external cover recovery supports KuGou!
    const recover = await req('POST', '/api/ops/audit/recover-external-covers', {
      items: [
        { entityType: 'album', id: 'alb_kugou_1', source: 'kugou', sourceId: 'kg_alb_1', title: 'KuGou Album', key: 'media/cover/old1.jpg' },
        { entityType: 'track', id: 'trk_kugou_999', source: 'kugou', sourceId: 'kg_trk_999', title: 'KuGou Song', key: 'media/cover/old2.jpg' },
      ],
    });
    assert.equal(recover.status, 202);
    let recTask = null;
    for (let i = 0; i < 40; i += 1) {
      const list = (await req('GET', '/api/tasks')).data.tasks;
      const t = list.find((x) => x.id === recover.data.task.id);
      if (t && t.status !== 'running') { recTask = t; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(recTask?.status, 'completed');
    assert.equal(recTask?.result?.succeeded, 2);
    assert.equal(recTask?.result?.failed, 0);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
