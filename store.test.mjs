import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ManagerStore } from './store.mjs';
import { runManagerCli } from './cli.mjs';

function createMemoryVault() {
  const map = new Map();
  return {
    async get({ service, name }) { return map.get(`${service}:${name}`) ?? null; },
    async set({ service, name, value }) { map.set(`${service}:${name}`, value); },
    async delete({ service, name }) { map.delete(`${service}:${name}`); },
    dump: () => new Map(map),
  };
}

function captureStream() {
  let out = '';
  return {
    stream: { write(chunk) { out += String(chunk); return true; } },
    text: () => out,
  };
}

test('ManagerStore isolates instance credentials and shares/isolates Cloudflare profiles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-store-'));
  const vault = createMemoryVault();
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault });
  try {
    const { profile: cfMain } = await store.saveCfProfile({
      name: 'MainCF',
      accountId: '0123456789abcdef0123456789abcdef',
      apiToken: 'cf-token-main-v1',
      r2AccessKeyId: 'ak-main',
      r2SecretAccessKey: 'sk-main',
    });
    const { profile: cfOther } = await store.saveCfProfile({
      name: 'OtherCF',
      accountId: 'fedcba9876543210fedcba9876543210',
      apiToken: 'cf-token-other',
    });

    const { profile: prod } = await store.saveInstance({
      name: 'Prod',
      baseUrl: 'https://tune.example.com',
      username: 'admin',
      password: 'prod-password',
      setupSecret: 'prod-setup',
      cfProfileId: cfMain.id,
      workerName: 'tune',
    });
    const { profile: dev } = await store.saveInstance({
      name: 'Dev',
      baseUrl: 'https://tune-dev.example.com',
      username: 'devadmin',
      password: 'dev-password',
      cfProfileId: cfMain.id,
      workerName: 'tune-dev',
    });
    const { profile: friend } = await store.saveInstance({
      name: 'Friend',
      baseUrl: 'https://friend.example.com',
      username: 'root',
      password: 'friend-password',
      cfProfileId: cfOther.id,
    });

    // Instance secrets are strictly isolated
    assert.equal(await store.getInstanceSecret(prod.id, 'password'), 'prod-password');
    assert.equal(await store.getInstanceSecret(dev.id, 'password'), 'dev-password');
    assert.equal(await store.getInstanceSecret(prod.id, 'setupSecret'), 'prod-setup');
    assert.equal(await store.getInstanceSecret(dev.id, 'setupSecret'), null);

    // Updating shared CF token updates it for both Prod and Dev, while Friend stays isolated
    await store.setCfSecret('MainCF', 'apiToken', 'cf-token-main-v2');
    assert.equal(await store.getCfSecret(prod.cfProfileId, 'apiToken'), 'cf-token-main-v2');
    assert.equal(await store.getCfSecret(dev.cfProfileId, 'apiToken'), 'cf-token-main-v2');
    assert.equal(await store.getCfSecret(friend.cfProfileId, 'apiToken'), 'cf-token-other');

    // No raw secrets leaked in list output
    const serialized = JSON.stringify(await store.listInstances()) + JSON.stringify(await store.listCfProfiles());
    assert.doesNotMatch(serialized, /prod-password|dev-password|cf-token-main|sk-main/);

    // Deleting CF profile unlinks referencing instances without deleting them
    await store.removeCfProfile(cfMain.id);
    assert.equal((await store.findInstance(prod.id)).cfProfileId, null);
    assert.equal((await store.findInstance(dev.id)).cfProfileId, null);
    assert.equal((await store.findInstance(friend.id)).cfProfileId, cfOther.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI manages instance secrets and Cloudflare tokens via --stdin without leaking plaintext', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-mgr-cli-'));
  const vault = createMemoryVault();
  const store = new ManagerStore({ path: join(dir, 'profiles.json'), vault });
  try {
    const { profile: cf } = await store.saveCfProfile({
      name: 'PrimaryCF',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      apiToken: 'old-token',
    });
    const { profile: inst } = await store.saveInstance({
      name: 'Production',
      baseUrl: 'https://tune.example.com',
      username: 'admin',
      password: 'old-password',
      cfProfileId: cf.id,
    });

    // Update instance password via --stdin
    const out1 = captureStream();
    const code1 = await runManagerCli(['secret', 'set', 'Production', '--password', '--stdin'], {
      store,
      stdin: Readable.from(['new-secret-pass\n']),
      stdout: out1.stream,
      stderr: captureStream().stream,
    });
    assert.equal(code1, 0);
    assert.equal(await store.getInstanceSecret(inst.id, 'password'), 'new-secret-pass');
    assert.doesNotMatch(out1.text(), /new-secret-pass/);

    // Update setup secret via --stdin
    const code2 = await runManagerCli(['secret', 'set', 'Production', '--setup-secret', '--stdin'], {
      store,
      stdin: Readable.from(['setup-key-999\n']),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });
    assert.equal(code2, 0);
    assert.equal(await store.getInstanceSecret(inst.id, 'setupSecret'), 'setup-key-999');

    // Update CF API token via --stdin
    const code3 = await runManagerCli(['cf', 'set', 'PrimaryCF', '--api-token', '--stdin'], {
      store,
      stdin: Readable.from(['rotated-cf-token\n']),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
    });
    assert.equal(code3, 0);
    assert.equal(await store.getCfSecret(cf.id, 'apiToken'), 'rotated-cf-token');

    // profile list and cf list print readiness badges without plaintext secrets
    const listOut = captureStream();
    await runManagerCli(['profile', 'list'], { store, stdout: listOut.stream, stderr: captureStream().stream });
    assert.match(listOut.text(), /Production.*L1✓ L2✓ L3✓\(PrimaryCF\)/);
    assert.doesNotMatch(listOut.text(), /new-secret-pass|setup-key-999|rotated-cf-token/);

    // Clear setup secret
    await runManagerCli(['secret', 'clear', 'Production', '--setup-secret'], {
      store, stdout: captureStream().stream, stderr: captureStream().stream,
    });
    assert.equal(await store.getInstanceSecret(inst.id, 'setupSecret'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
