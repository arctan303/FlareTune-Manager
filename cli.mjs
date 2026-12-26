#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGER_VERSION } from './core.mjs';
import { detectCliLang, pickLang } from './i18n.mjs';
import { ManagerStore } from './store.mjs';
import { createManagerServer } from './server.mjs';
import { runCliUpdate } from './updater.mjs';

function helpText(lang) {
  if (lang === 'en') {
    return `FlareTune Manager v${MANAGER_VERSION}

Usage:
  flaretune-manager [start] [--port <port>] [--no-open]
  flaretune-manager update
  flaretune-manager profile list
  flaretune-manager secret set <name-or-id> --password | --setup-secret [--stdin]
  flaretune-manager secret clear <name-or-id> --password | --setup-secret
  flaretune-manager cf list
  flaretune-manager cf set <cf-name-or-id> --api-token | --r2-access-key | --r2-secret-key [--stdin]
  flaretune-manager cf clear <cf-name-or-id> --api-token | --r2-key
  flaretune-manager --version | --help [--lang en|zh]

Notes:
  Secrets are read with hidden interactive input (or via --stdin) to avoid leaking plaintext into shell history.
`;
  }
  return `FlareTune Manager v${MANAGER_VERSION}

用法：
  flaretune-manager [start] [--port <端口>] [--no-open]
  flaretune-manager update
  flaretune-manager profile list
  flaretune-manager secret set <实例名或ID> --password | --setup-secret [--stdin]
  flaretune-manager secret clear <实例名或ID> --password | --setup-secret
  flaretune-manager cf list
  flaretune-manager cf set <CF档案名或ID> --api-token | --r2-access-key | --r2-secret-key [--stdin]
  flaretune-manager cf clear <CF档案名或ID> --api-token | --r2-key
  flaretune-manager --version | --help [--lang zh|en]

说明：
  默认采用交互式隐藏输入（或通过 --stdin 管道读入），避免明文密钥残留在终端历史中。
`;
}

async function readSecretInput({ prompt, useStdin = false, stdin = process.stdin, stdout = process.stdout, lang = 'zh' }) {
  if (useStdin || !stdin.isTTY) {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
  }
  return new Promise((resolveInput, rejectInput) => {
    const rl = createInterface({ input: stdin, output: stdout, terminal: true });
    rl._writeToOutput = (text) => {
      if (text.startsWith(prompt)) stdout.write(prompt);
    };
    rl.question(prompt, (answer) => {
      stdout.write('\n');
      rl.close();
      resolveInput(answer);
    });
    rl.on('SIGINT', () => {
      stdout.write('\n');
      rl.close();
      rejectInput(new Error(pickLang(lang, '已取消输入。', 'Input cancelled.')));
    });
  });
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* URL is already printed */ }
}

function stripLangFlag(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--lang') {
      i += 1;
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

export async function runManagerCli(argv, {
  store = new ManagerStore(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  startServer = createManagerServer,
  openUrl = openBrowser,
  updateRunner = runCliUpdate,
  lang: forcedLang,
} = {}) {
  const lang = forcedLang || detectCliLang(argv);
  const t = (zh, en) => pickLang(lang, zh, en);
  const args = stripLangFlag(argv);

  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(helpText(lang));
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    stdout.write(`flaretune-manager ${MANAGER_VERSION}\n`);
    return 0;
  }

  const command = args[0] || 'start';
  if (command === 'update') {
    return updateRunner({ lang, stdout, stderr });
  }

  if (command === 'start' || command.startsWith('--')) {
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : Number(process.env.FLARETUNE_MANAGER_PORT || 14573);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new Error(t('端口号无效。', 'Invalid port number.'));
    }
    const noOpen = args.includes('--no-open');
    const { url } = await startServer({ port, store });
    stdout.write(`${t(`FlareTune Manager v${MANAGER_VERSION} 已启动：${url}`, `FlareTune Manager v${MANAGER_VERSION} listening on ${url}`)}\n`);
    if (!noOpen) openUrl(url);
    return 0;
  }

  if (command === 'profile' && args[1] === 'list') {
    const [instances, cfProfiles] = await Promise.all([store.listInstances(), store.listCfProfiles()]);
    if (!instances.length) {
      stdout.write(`${t('尚无已保存的实例档案。', 'No saved instance profiles yet.')}\n`);
      return 0;
    }
    const cfMap = new Map(cfProfiles.map((c) => [c.id, c]));
    for (const inst of instances) {
      const cf = inst.cfProfileId ? cfMap.get(inst.cfProfileId) : null;
      const flags = [
        inst.savedPassword ? 'Admin✓' : 'Admin-',
        cf?.savedApiToken ? `CF✓(${cf.name})` : 'CF-',
        inst.savedSetupSecret ? 'Setup✓' : 'Setup-',
      ].join(' ');
      stdout.write(`${inst.name}  ${inst.baseUrl}  user=${inst.username || '-'}  [${flags}]\n`);
    }
    return 0;
  }

  if (command === 'secret' && ['set', 'clear'].includes(args[1])) {
    const action = args[1];
    const target = args[2];
    if (!target || target.startsWith('--')) {
      throw new Error(t('请指定实例名称或 ID。', 'Please specify an instance name or ID.'));
    }
    const hasPassword = args.includes('--password');
    const hasSetupSecret = args.includes('--setup-secret');
    if (hasPassword === hasSetupSecret) {
      throw new Error(t('请指定 --password 或 --setup-secret（二选一）。', 'Specify either --password or --setup-secret.'));
    }
    const field = hasPassword ? 'password' : 'setupSecret';
    const label = field === 'password' ? t('管理员密码', 'admin password') : 'SETUP_SECRET';
    if (action === 'clear') {
      const updated = await store.clearInstanceSecret(target, field);
      stdout.write(`${t(`已清除实例「${updated.name}」的${label}。`, `Cleared ${label} for instance "${updated.name}".`)}\n`);
      return 0;
    }
    const value = await readSecretInput({
      prompt: t(`请输入实例「${target}」的新${label}：`, `Enter new ${label} for instance "${target}": `),
      useStdin: args.includes('--stdin'),
      stdin,
      stdout,
      lang,
    });
    const updated = await store.setInstanceSecret(target, field, value);
    stdout.write(`${t(`已更新实例「${updated.name}」的${label}。`, `Updated ${label} for instance "${updated.name}".`)}\n`);
    return 0;
  }

  if (command === 'cf' && args[1] === 'list') {
    const [cfProfiles, instances] = await Promise.all([store.listCfProfiles(), store.listInstances()]);
    if (!cfProfiles.length) {
      stdout.write(`${t('尚无已保存的 Cloudflare 凭据档案。', 'No saved Cloudflare credential profiles yet.')}\n`);
      return 0;
    }
    for (const cf of cfProfiles) {
      const bound = instances.filter((i) => i.cfProfileId === cf.id).map((i) => i.name);
      const tokenFlag = cf.savedApiToken ? 'Token✓' : 'Token-';
      const r2Flag = cf.savedR2AccessKey && cf.savedR2SecretKey ? 'R2✓' : 'R2-';
      const boundLabel = t(`关联实例=${bound.join(',') || '无'}`, `instances=${bound.join(',') || 'none'}`);
      stdout.write(`${cf.name}  account=${cf.accountId}  [${tokenFlag} ${r2Flag}]  ${boundLabel}\n`);
    }
    return 0;
  }

  if (command === 'cf' && ['set', 'clear'].includes(args[1])) {
    const action = args[1];
    const target = args[2];
    if (!target || target.startsWith('--')) {
      throw new Error(t('请指定 Cloudflare 凭据档案名称或 ID。', 'Please specify a Cloudflare profile name or ID.'));
    }
    const useStdin = args.includes('--stdin');
    if (action === 'clear') {
      if (args.includes('--api-token')) {
        const updated = await store.clearCfSecret(target, 'apiToken');
        stdout.write(`${t(`已清除 CF 档案「${updated.name}」的 API Token。`, `Cleared API Token for CF profile "${updated.name}".`)}\n`);
        return 0;
      }
      if (args.includes('--r2-key')) {
        await store.clearCfSecret(target, 'r2AccessKeyId');
        const updated = await store.clearCfSecret(target, 'r2SecretAccessKey');
        stdout.write(`${t(`已清除 CF 档案「${updated.name}」的 R2 S3 密钥。`, `Cleared R2 S3 keys for CF profile "${updated.name}".`)}\n`);
        return 0;
      }
      throw new Error(t('请指定 --api-token 或 --r2-key。', 'Specify --api-token or --r2-key.'));
    }
    if (args.includes('--api-token')) {
      const value = await readSecretInput({
        prompt: t(`请输入 CF 档案「${target}」的新 API Token：`, `Enter new API Token for CF profile "${target}": `),
        useStdin,
        stdin,
        stdout,
        lang,
      });
      const updated = await store.setCfSecret(target, 'apiToken', value);
      stdout.write(`${t(`已更新 CF 档案「${updated.name}」的 API Token。`, `Updated API Token for CF profile "${updated.name}".`)}\n`);
      return 0;
    }
    if (args.includes('--r2-access-key')) {
      const value = await readSecretInput({
        prompt: t(`请输入 CF 档案「${target}」的 R2 Access Key ID：`, `Enter R2 Access Key ID for CF profile "${target}": `),
        useStdin,
        stdin,
        stdout,
        lang,
      });
      const updated = await store.setCfSecret(target, 'r2AccessKeyId', value);
      stdout.write(`${t(`已更新 CF 档案「${updated.name}」的 R2 Access Key ID。`, `Updated R2 Access Key ID for CF profile "${updated.name}".`)}\n`);
      return 0;
    }
    if (args.includes('--r2-secret-key')) {
      const value = await readSecretInput({
        prompt: t(`请输入 CF 档案「${target}」的 R2 Secret Access Key：`, `Enter R2 Secret Access Key for CF profile "${target}": `),
        useStdin,
        stdin,
        stdout,
        lang,
      });
      const updated = await store.setCfSecret(target, 'r2SecretAccessKey', value);
      stdout.write(`${t(`已更新 CF 档案「${updated.name}」的 R2 Secret Access Key。`, `Updated R2 Secret Access Key for CF profile "${updated.name}".`)}\n`);
      return 0;
    }
    if (args.includes('--r2-key')) {
      const accessKey = await readSecretInput({
        prompt: t(`请输入 CF 档案「${target}」的 R2 Access Key ID：`, `Enter R2 Access Key ID for CF profile "${target}": `),
        useStdin: false,
        stdin,
        stdout,
        lang,
      });
      const secretKey = await readSecretInput({
        prompt: t(`请输入 CF 档案「${target}」的 R2 Secret Access Key：`, `Enter R2 Secret Access Key for CF profile "${target}": `),
        useStdin: false,
        stdin,
        stdout,
        lang,
      });
      await store.setCfSecret(target, 'r2AccessKeyId', accessKey);
      const updated = await store.setCfSecret(target, 'r2SecretAccessKey', secretKey);
      stdout.write(`${t(`已更新 CF 档案「${updated.name}」的 R2 S3 密钥对。`, `Updated R2 S3 key pair for CF profile "${updated.name}".`)}\n`);
      return 0;
    }
    throw new Error(t(
      '请指定 --api-token、--r2-key、--r2-access-key 或 --r2-secret-key。',
      'Specify --api-token, --r2-key, --r2-access-key, or --r2-secret-key.',
    ));
  }

  stderr.write(`${t(`未知命令：${args.join(' ')}`, `Unknown command: ${args.join(' ')}`)}\n\n${helpText(lang)}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runManagerCli(process.argv.slice(2)).then((code) => {
    if (code) process.exitCode = code;
  }).catch((error) => {
    const lang = detectCliLang(process.argv.slice(2));
    process.stderr.write(`${pickLang(lang, '错误：', 'Error: ')}${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
