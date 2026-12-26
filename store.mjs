import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { secrets } from 'just-secrets';
import { DEFAULT_FOLDER_LANG_MAP, targetUrl } from './core.mjs';
import { DEFAULT_AI_CONFIG } from './ai.mjs';

const VAULT_SERVICE = 'FlareTune.manager';
const STORE_VERSION = 1;

export function defaultConfigDir() {
  if (process.env.FLARETUNE_MANAGER_DIR) return process.env.FLARETUNE_MANAGER_DIR;
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'FlareTune', 'manager');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'FlareTune', 'manager');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'flaretune', 'manager');
}

export function defaultStorePath() {
  return join(defaultConfigDir(), 'profiles.json');
}

export function defaultBackupsDir() {
  return join(defaultConfigDir(), 'backups');
}

const vaultKey = (scope, id, field) => `${scope}:${id}:${field}`;

function emptyStore() {
  return {
    version: STORE_VERSION,
    lastInstanceId: null,
    instances: [],
    cfProfiles: [],
    aiConfig: { ...DEFAULT_AI_CONFIG },
    ingestPrefs: { folderLangEnabled: false, folderLangMap: { ...DEFAULT_FOLDER_LANG_MAP } },
    uiPrefs: { tableColumns: {} },
  };
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object') return emptyStore();
  return {
    version: STORE_VERSION,
    lastInstanceId: typeof raw.lastInstanceId === 'string' ? raw.lastInstanceId : null,
    instances: Array.isArray(raw.instances) ? raw.instances.filter((item) => item && typeof item.id === 'string') : [],
    cfProfiles: Array.isArray(raw.cfProfiles) ? raw.cfProfiles.filter((item) => item && typeof item.id === 'string') : [],
    aiConfig: raw.aiConfig && typeof raw.aiConfig === 'object'
      ? { ...DEFAULT_AI_CONFIG, ...raw.aiConfig }
      : { ...DEFAULT_AI_CONFIG },
    ingestPrefs: raw.ingestPrefs && typeof raw.ingestPrefs === 'object'
      ? {
        folderLangEnabled: Boolean(raw.ingestPrefs.folderLangEnabled),
        folderLangMap: raw.ingestPrefs.folderLangMap && typeof raw.ingestPrefs.folderLangMap === 'object'
          ? raw.ingestPrefs.folderLangMap
          : { ...DEFAULT_FOLDER_LANG_MAP },
      }
      : { folderLangEnabled: false, folderLangMap: { ...DEFAULT_FOLDER_LANG_MAP } },
    uiPrefs: raw.uiPrefs && typeof raw.uiPrefs === 'object'
      ? {
        tableColumns: raw.uiPrefs.tableColumns && typeof raw.uiPrefs.tableColumns === 'object'
          ? raw.uiPrefs.tableColumns
          : {},
      }
      : { tableColumns: {} },
  };
}

export class ManagerStore {
  constructor({ path = defaultStorePath(), vault = secrets } = {}) {
    this.path = path;
    this.vault = vault;
  }

  async load() {
    try {
      return normalizeStore(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return emptyStore();
      throw error;
    }
  }

  async persist(data) {
    await mkdir(dirname(this.path), { recursive: true });
    const tempPath = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(tempPath, JSON.stringify(normalizeStore(data), null, 2), { mode: 0o600 });
    await rename(tempPath, this.path);
  }

  async getUiPrefs() {
    return (await this.load()).uiPrefs;
  }

  async saveUiPrefs(patch = {}) {
    const SAFE_KEY = /^[a-z0-9_-]{1,64}$/iu;
    const isSafeKey = (k) => typeof k === 'string' && SAFE_KEY.test(k) && !['__proto__', 'constructor', 'prototype'].includes(k.toLowerCase());
    const data = await this.load();
    const prev = data.uiPrefs?.tableColumns || {};
    const incoming = patch.tableColumns && typeof patch.tableColumns === 'object' ? patch.tableColumns : {};
    const nextTables = Object.create(null);
    for (const [k, v] of Object.entries(prev)) {
      if (isSafeKey(k)) nextTables[k] = v;
    }
    for (const [key, val] of Object.entries(incoming)) {
      if (!isSafeKey(key)) continue;
      if (val === null) {
        delete nextTables[key];
      } else if (val && typeof val === 'object') {
        if (!Object.hasOwn(nextTables, key) && Object.keys(nextTables).length >= 32) continue;
        const order = Array.isArray(val.order) ? val.order.filter(isSafeKey).slice(0, 24) : undefined;
        const hidden = Array.isArray(val.hidden) ? val.hidden.filter(isSafeKey).slice(0, 24) : undefined;
        const widths = Object.create(null);
        if (val.widths && typeof val.widths === 'object') {
          let count = 0;
          for (const [ck, cw] of Object.entries(val.widths)) {
            if (count >= 32) break;
            const n = Number(cw);
            if (isSafeKey(ck) && Number.isFinite(n) && n >= 48 && n <= 1200) {
              widths[ck] = Math.round(n);
              count += 1;
            }
          }
        }
        nextTables[key] = {
          ...(order ? { order } : {}),
          ...(hidden ? { hidden } : {}),
          widths: { ...widths },
        };
      }
    }
    data.uiPrefs = { tableColumns: { ...nextTables } };
    await this.persist(data);
    return data.uiPrefs;
  }

  async listInstances() {
    return (await this.load()).instances;
  }

  async listCfProfiles() {
    return (await this.load()).cfProfiles;
  }

  async getLastInstanceId() {
    return (await this.load()).lastInstanceId || null;
  }

  async setLastInstanceId(instanceId) {
    const data = await this.load();
    data.lastInstanceId = instanceId || null;
    await this.persist(data);
  }

  async findInstance(idOrName) {
    const needle = String(idOrName || '').trim();
    if (!needle) return null;
    const { instances } = await this.load();
    return instances.find((item) => item.id === needle)
      || instances.find((item) => item.name.toLowerCase() === needle.toLowerCase())
      || null;
  }

  async findCfProfile(idOrName) {
    const needle = String(idOrName || '').trim();
    if (!needle) return null;
    const { cfProfiles } = await this.load();
    return cfProfiles.find((item) => item.id === needle)
      || cfProfiles.find((item) => item.name.toLowerCase() === needle.toLowerCase())
      || null;
  }

  async getInstanceSecret(instanceId, field) {
    if (!['password', 'setupSecret'].includes(field)) throw new Error(`不支持的实例密钥类型：${field}`);
    return this.vault.get({ service: VAULT_SERVICE, name: vaultKey('inst', instanceId, field) });
  }

  async setInstanceSecret(idOrName, field, value) {
    if (!['password', 'setupSecret'].includes(field)) throw new Error(`不支持的实例密钥类型：${field}`);
    const secret = String(value || '');
    if (!secret) throw new Error('密钥内容不能为空。');
    const data = await this.load();
    const target = data.instances.find((item) => item.id === idOrName)
      || data.instances.find((item) => item.name.toLowerCase() === String(idOrName || '').trim().toLowerCase());
    if (!target) throw new Error(`未找到实例档案：${idOrName}`);
    await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('inst', target.id, field), value: secret });
    if (field === 'password') target.savedPassword = true;
    if (field === 'setupSecret') target.savedSetupSecret = true;
    target.updatedAt = new Date().toISOString();
    await this.persist(data);
    return target;
  }

  async clearInstanceSecret(idOrName, field) {
    if (!['password', 'setupSecret'].includes(field)) throw new Error(`不支持的实例密钥类型：${field}`);
    const data = await this.load();
    const target = data.instances.find((item) => item.id === idOrName)
      || data.instances.find((item) => item.name.toLowerCase() === String(idOrName || '').trim().toLowerCase());
    if (!target) throw new Error(`未找到实例档案：${idOrName}`);
    await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('inst', target.id, field) }).catch(() => {});
    if (field === 'password') target.savedPassword = false;
    if (field === 'setupSecret') target.savedSetupSecret = false;
    target.updatedAt = new Date().toISOString();
    await this.persist(data);
    return target;
  }

  async saveInstance(input) {
    const data = await this.load();
    const existing = input.id ? data.instances.find((item) => item.id === input.id) : null;
    if (input.id && !existing) throw new Error('实例档案不存在。');
    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 60);
    const username = String(input.username ?? existing?.username ?? '').trim().slice(0, 100);
    const baseUrl = targetUrl(input.baseUrl ?? existing?.baseUrl ?? '');
    if (!name) throw new Error('请填写实例名称。');
    if (!username && !input.allowEmptyUsername && !existing?.id) {
      throw new Error('请填写实例名称和管理员用户名。');
    }
    const duplicateName = data.instances.find((item) => item.id !== existing?.id && item.name.toLowerCase() === name.toLowerCase());
    if (duplicateName) throw new Error(`实例名称“${name}”已存在，请换一个名称。`);

    const cfProfileId = input.cfProfileId === undefined ? (existing?.cfProfileId || null) : (input.cfProfileId || null);
    if (cfProfileId && !data.cfProfiles.some((item) => item.id === cfProfileId)) {
      throw new Error('关联的 Cloudflare 凭据档案不存在。');
    }

    const id = existing?.id || randomUUID();
    const profile = {
      id,
      name,
      baseUrl,
      username,
      savedPassword: existing?.savedPassword || false,
      savedSetupSecret: existing?.savedSetupSecret || false,
      cfProfileId,
      workerName: String(input.workerName ?? existing?.workerName ?? '').trim().slice(0, 120),
      d1DatabaseId: String(input.d1DatabaseId ?? existing?.d1DatabaseId ?? '').trim().slice(0, 80),
      r2Bucket: String(input.r2Bucket ?? existing?.r2Bucket ?? '').trim().slice(0, 80),
      r2Prefix: String(input.r2Prefix ?? existing?.r2Prefix ?? 'media').trim().slice(0, 120) || 'media',
      updatedAt: new Date().toISOString(),
    };

    const warnings = [];
    if (input.password && input.rememberPassword !== false) {
      try {
        await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'password'), value: input.password });
        profile.savedPassword = true;
      } catch {
        warnings.push('系统凭据库不可用，管理员密码未持久保存。');
      }
    } else if (input.rememberPassword === false && existing?.savedPassword) {
      await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'password') }).catch(() => {});
      profile.savedPassword = false;
    }

    if (input.clearSetupSecret) {
      await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'setupSecret') }).catch(() => {});
      profile.savedSetupSecret = false;
    } else if (input.setupSecret) {
      try {
        await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'setupSecret'), value: String(input.setupSecret).trim() });
        profile.savedSetupSecret = true;
      } catch {
        warnings.push('系统凭据库不可用，SETUP_SECRET 未持久保存。');
      }
    }

    data.instances = data.instances.filter((item) => item.id !== id);
    data.instances.push(profile);
    await this.persist(data);
    return { profile, warning: warnings.join(' ') };
  }

  async removeInstance(id) {
    const data = await this.load();
    const target = data.instances.find((item) => item.id === id);
    if (!target) throw new Error('实例档案不存在。');
    if (target.savedPassword) await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'password') }).catch(() => {});
    await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('inst', id, 'setupSecret') }).catch(() => {});
    data.instances = data.instances.filter((item) => item.id !== id);
    await this.persist(data);
    return target;
  }

  async getCfSecret(cfId, field) {
    if (!['apiToken', 'r2AccessKeyId', 'r2SecretAccessKey'].includes(field)) {
      throw new Error(`不支持的 Cloudflare 密钥类型：${field}`);
    }
    return this.vault.get({ service: VAULT_SERVICE, name: vaultKey('cf', cfId, field) });
  }

  async setCfSecret(idOrName, field, value) {
    if (!['apiToken', 'r2AccessKeyId', 'r2SecretAccessKey'].includes(field)) {
      throw new Error(`不支持的 Cloudflare 密钥类型：${field}`);
    }
    const secret = String(value || '').trim();
    if (!secret) throw new Error('密钥内容不能为空。');
    const data = await this.load();
    const target = data.cfProfiles.find((item) => item.id === idOrName)
      || data.cfProfiles.find((item) => item.name.toLowerCase() === String(idOrName || '').trim().toLowerCase());
    if (!target) throw new Error(`未找到 Cloudflare 凭据档案：${idOrName}`);
    await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('cf', target.id, field), value: secret });
    if (field === 'apiToken') target.savedApiToken = true;
    if (field === 'r2AccessKeyId') target.savedR2AccessKey = true;
    if (field === 'r2SecretAccessKey') target.savedR2SecretKey = true;
    target.updatedAt = new Date().toISOString();
    await this.persist(data);
    return target;
  }

  async clearCfSecret(idOrName, field) {
    if (!['apiToken', 'r2AccessKeyId', 'r2SecretAccessKey'].includes(field)) {
      throw new Error(`不支持的 Cloudflare 密钥类型：${field}`);
    }
    const data = await this.load();
    const target = data.cfProfiles.find((item) => item.id === idOrName)
      || data.cfProfiles.find((item) => item.name.toLowerCase() === String(idOrName || '').trim().toLowerCase());
    if (!target) throw new Error(`未找到 Cloudflare 凭据档案：${idOrName}`);
    await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('cf', target.id, field) }).catch(() => {});
    if (field === 'apiToken') target.savedApiToken = false;
    if (field === 'r2AccessKeyId') target.savedR2AccessKey = false;
    if (field === 'r2SecretAccessKey') target.savedR2SecretKey = false;
    target.updatedAt = new Date().toISOString();
    await this.persist(data);
    return target;
  }

  async saveCfProfile(input) {
    const data = await this.load();
    const existing = input.id ? data.cfProfiles.find((item) => item.id === input.id) : null;
    if (input.id && !existing) throw new Error('Cloudflare 凭据档案不存在。');
    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 60);
    const accountId = String(input.accountId ?? existing?.accountId ?? '').trim().toLowerCase();
    const r2Jurisdiction = String(input.r2Jurisdiction ?? existing?.r2Jurisdiction ?? 'default').trim();
    if (!name) throw new Error('请填写 Cloudflare 凭据档案名称。');
    if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('Cloudflare Account ID 必须是 32 位十六进制字符。');
    if (!['default', 'eu', 'us', 'fedramp'].includes(r2Jurisdiction)) throw new Error('R2 区域配置无效。');
    const duplicateName = data.cfProfiles.find((item) => item.id !== existing?.id && item.name.toLowerCase() === name.toLowerCase());
    if (duplicateName) throw new Error(`Cloudflare 档案名称“${name}”已存在。`);

    const id = existing?.id || randomUUID();
    const profile = {
      id,
      name,
      accountId,
      r2Jurisdiction,
      savedApiToken: existing?.savedApiToken || false,
      savedR2AccessKey: existing?.savedR2AccessKey || false,
      savedR2SecretKey: existing?.savedR2SecretKey || false,
      updatedAt: new Date().toISOString(),
    };

    const warnings = [];
    const writeSecret = async (field, flag, val) => {
      try {
        await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('cf', id, field), value: val });
        profile[flag] = true;
      } catch {
        warnings.push(`系统凭据库不可用，${field} 未保存。`);
      }
    };
    if (input.apiToken) await writeSecret('apiToken', 'savedApiToken', String(input.apiToken).trim());
    if (input.r2AccessKeyId) await writeSecret('r2AccessKeyId', 'savedR2AccessKey', String(input.r2AccessKeyId).trim());
    if (input.r2SecretAccessKey) await writeSecret('r2SecretAccessKey', 'savedR2SecretKey', String(input.r2SecretAccessKey).trim());

    data.cfProfiles = data.cfProfiles.filter((item) => item.id !== id);
    data.cfProfiles.push(profile);
    await this.persist(data);
    return { profile, warning: warnings.join(' ') };
  }

  async removeCfProfile(id) {
    const data = await this.load();
    const target = data.cfProfiles.find((item) => item.id === id);
    if (!target) throw new Error('Cloudflare 凭据档案不存在。');
    for (const field of ['apiToken', 'r2AccessKeyId', 'r2SecretAccessKey']) {
      await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('cf', id, field) }).catch(() => {});
    }
    data.cfProfiles = data.cfProfiles.filter((item) => item.id !== id);
    for (const inst of data.instances) {
      if (inst.cfProfileId === id) inst.cfProfileId = null;
    }
    await this.persist(data);
    return target;
  }

  async getAiConfig() {
    const data = await this.load();
    return data.aiConfig || { ...DEFAULT_AI_CONFIG };
  }

  async getAiApiKey() {
    return this.vault.get({ service: VAULT_SERVICE, name: vaultKey('ai', 'default', 'apiKey') });
  }

  async saveAiConfig(input = {}) {
    const data = await this.load();
    const existing = data.aiConfig || { ...DEFAULT_AI_CONFIG };
    const provider = ['openai', 'gemini', 'ollama'].includes(input.provider) ? input.provider : existing.provider;
    const baseUrl = String(input.baseUrl ?? existing.baseUrl ?? '').trim().slice(0, 300);
    const model = String(input.model ?? existing.model ?? '').trim().slice(0, 120);
    const next = {
      provider,
      baseUrl,
      model,
      savedApiKey: Boolean(existing.savedApiKey),
      updatedAt: new Date().toISOString(),
    };
    const warnings = [];
    if (input.clearApiKey) {
      await this.vault.delete({ service: VAULT_SERVICE, name: vaultKey('ai', 'default', 'apiKey') }).catch(() => {});
      next.savedApiKey = false;
    } else if (input.apiKey) {
      const secret = String(input.apiKey).trim();
      try {
        await this.vault.set({ service: VAULT_SERVICE, name: vaultKey('ai', 'default', 'apiKey'), value: secret });
        next.savedApiKey = true;
      } catch {
        warnings.push('系统凭据库不可用，AI API Key 未持久保存。');
      }
    }
    data.aiConfig = next;
    await this.persist(data);
    return { aiConfig: next, warning: warnings.join(' ') };
  }

  async getIngestPrefs() {
    const data = await this.load();
    return data.ingestPrefs || { folderLangEnabled: false, folderLangMap: { ...DEFAULT_FOLDER_LANG_MAP } };
  }

  async saveIngestPrefs(input = {}) {
    const data = await this.load();
    const existing = data.ingestPrefs || { folderLangEnabled: false, folderLangMap: { ...DEFAULT_FOLDER_LANG_MAP } };
    const cleanMap = {};
    if (input.folderLangMap && typeof input.folderLangMap === 'object') {
      for (const [k, v] of Object.entries(input.folderLangMap)) {
        const key = String(k || '').trim();
        const val = String(v || '').trim();
        if (key && ['zh', 'en', 'ja', 'ko', 'instrumental', 'other'].includes(val)) {
          cleanMap[key] = val;
        }
      }
    }
    data.ingestPrefs = {
      folderLangEnabled: input.folderLangEnabled !== undefined ? Boolean(input.folderLangEnabled) : existing.folderLangEnabled,
      folderLangMap: input.folderLangMap ? cleanMap : existing.folderLangMap,
    };
    await this.persist(data);
    return data.ingestPrefs;
  }
}
