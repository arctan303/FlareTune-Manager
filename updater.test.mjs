import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runManagerCli } from './cli.mjs';
import { detectCliLang } from './i18n.mjs';
import { createManagerServer } from './server.mjs';
import { ManagerStore } from './store.mjs';
import { checkManagerUpdate, compareSemver, detectInstallMethod, runCliUpdate } from './updater.mjs';

test('compareSemver and detectInstallMethod classify versions and install sources', () => {
  assert.equal(compareSemver('1.1.2', '1.1.1'), 1);
  assert.equal(compareSemver('1.1.1', '1.1.1'), 0);
  assert.equal(compareSemver('1.1.0', '1.1.1'), -1);
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);

  assert.equal(detectInstallMethod('/Users/demo/.npm/_npx/12345/node_modules/flaretune-manager'), 'npx');
  assert.equal(detectInstallMethod('/usr/local/lib/node_modules/flaretune-manager'), 'npm-global');
  assert.equal(detectInstallMethod('C:\\Tools\\flaretune-manager-v1.1.1'), 'archive');
});

test('checkManagerUpdate caches results and falls back to npm when GitHub fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-upd-'));
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    if (String(url).includes('api.github.com')) {
      return new Response('rate limited', { status: 403 });
    }
    return Response.json({ version: '1.1.5' });
  };
  try {
    const first = await checkManagerUpdate({
      currentVersion: '1.1.1',
      cacheDir: dir,
      fetchImpl: mockFetch,
      moduleDir: '/usr/local/lib/node_modules/flaretune-manager',
    });
    assert.equal(first.latestVersion, '1.1.5');
    assert.equal(first.updateAvailable, true);
    assert.equal(first.source, 'npm');
    assert.equal(first.installMethod, 'npm-global');
    assert.equal(first.fromCache, false);
    assert.equal(calls, 2);

    const second = await checkManagerUpdate({
      currentVersion: '1.1.1',
      cacheDir: dir,
      fetchImpl: mockFetch,
      moduleDir: '/usr/local/lib/node_modules/flaretune-manager',
    });
    assert.equal(second.fromCache, true);
    assert.equal(second.latestVersion, '1.1.5');
    assert.equal(calls, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI supports --lang en|zh and update subcommand', async () => {
  assert.equal(detectCliLang(['--help', '--lang', 'en'], {}), 'en');
  assert.equal(detectCliLang(['--help', '--lang', 'zh'], {}), 'zh');

  let out = '';
  const codeHelp = await runManagerCli(['--help', '--lang', 'en'], {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(codeHelp, 0);
  assert.match(out, /Usage:/);
  assert.match(out, /flaretune-manager update/);

  let updOut = '';
  let spawned = false;
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-cli-upd-'));
  try {
    const codeUpd = await runCliUpdate({
      lang: 'en',
      currentVersion: '1.1.1',
      cacheDir: dir,
      moduleDir: '/usr/local/lib/node_modules/flaretune-manager',
      stdout: { write: (s) => { updOut += s; } },
      stderr: { write: () => {} },
      fetchImpl: async () => Response.json({ tag_name: 'v1.1.2', html_url: 'https://example.com/r', body: 'Fixes' }),
      spawnSyncImpl: () => { spawned = true; return { status: 0 }; },
    });
    assert.equal(codeUpd, 0);
    assert.equal(spawned, true);
    assert.match(updOut, /Update available: v1\.1\.1 → v1\.1\.2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ManagerStore.saveUiPrefs sanitizes prototype keys, clamps widths, and persists via server /api/ui/prefs & /api/self/update-check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-uiprefs-'));
  const store = new ManagerStore({ path: join(dir, 'profiles.json') });
  const mockFetch = async () => Response.json({ tag_name: 'v1.1.9', html_url: 'https://example.com/v1.1.9', body: 'Notes' });
  const { url, close } = await createManagerServer({ port: 0, store, fetchImpl: mockFetch });
  try {
    const stateRes = await fetch(`${url}/api/state`);
    const stateData = await stateRes.json();
    assert.equal(stateRes.status, 200);
    assert.deepEqual(stateData.uiPrefs, { tableColumns: {} });

    const saveRes = await fetch(`${url}/api/ui/prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        'X-Requested-With': 'FlareTuneManager',
        'X-Manager-Csrf': stateData.csrf,
      },
      body: JSON.stringify({
        tableColumns: {
          ingest: { order: ['track', 'language', '__proto__'], hidden: ['size', 'constructor'], widths: { track: 310, album: 10, __proto__: 200 } },
          __proto__: { order: ['x'], widths: { x: 100 } },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.deepEqual(saved.uiPrefs.tableColumns.ingest, {
      order: ['track', 'language'],
      hidden: ['size'],
      widths: { track: 310 },
    });
    assert.equal(Object.hasOwn(saved.uiPrefs.tableColumns, '__proto__'), false);

    // Reset table entry with null
    const resetRes = await fetch(`${url}/api/ui/prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        'X-Requested-With': 'FlareTuneManager',
        'X-Manager-Csrf': stateData.csrf,
      },
      body: JSON.stringify({ tableColumns: { ingest: null } }),
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual((await resetRes.json()).uiPrefs.tableColumns, {});

    // Verify /api/self/update-check uses store's isolated cacheDir
    const updRes = await fetch(`${url}/api/self/update-check`);
    assert.equal(updRes.status, 200);
    const upd = await updRes.json();
    assert.equal(upd.latestVersion, '1.1.9');
    assert.equal(upd.updateAvailable, true);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
