#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGER_VERSION } from './core.mjs';
import { ManagerStore } from './store.mjs';
import { createManagerServer } from './server.mjs';

function helpText() {
  return `FlareTune Manager v${MANAGER_VERSION}

用法：
  flaretune-manager [start] [--port <端口>] [--no-open]
  flaretune-manager profile list
  flaretune-manager secret set <实例名或ID> --password | --setup-secret [--stdin]
  flaretune-manager secret clear <实例名或ID> --password | --setup-secret
  flaretune-manager cf list
  flaretune-manager cf set <CF档案名或ID> --api-token | --r2-access-key | --r2-secret-key [--stdin]
  flaretune-manager cf clear <CF档案名或ID> --api-token | --r2-key
  flaretune-manager --version | --help

说明：
  默认采用交互式隐藏输入（或通过 --stdin 管道读入），避免明文密钥残留在终端历史中。
`;
}

async function readSecretInput({ prompt, useStdin = false, stdin = process.stdin, stdout = process.stdout }) {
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
      rejectInput(new Error('已取消输入。'));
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

export async function runManagerCli(argv, {
  store = new ManagerStore(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  startServer = createManagerServer,
  openUrl = openBrowser,
} = {}) {
  const args = [...argv];
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(helpText());
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    stdout.write(`flaretune-manager ${MANAGER_VERSION}\n`);
    return 0;
  }

  const command = args[0] || 'start';
  if (command === 'start' || command.startsWith('--')) {
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : Number(process.env.FLARETUNE_MANAGER_PORT || 14573);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new Error('端口号无效。');
    }
    const noOpen = args.includes('--no-open');
    const { url } = await startServer({ port, store });
    stdout.write(`FlareTune Manager v${MANAGER_VERSION} 已启动：${url}\n`);
    if (!noOpen) openUrl(url);
    return 0;
  }

  if (command === 'profile' && args[1] === 'list') {
    const [instances, cfProfiles] = await Promise.all([store.listInstances(), store.listCfProfiles()]);
    if (!instances.length) {
      stdout.write('尚无已保存的实例档案。\n');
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
    if (!target || target.startsWith('--')) throw new Error('请指定实例名称或 ID。');
    const hasPassword = args.includes('--password');
    const hasSetupSecret = args.includes('--setup-secret');
    if (hasPassword === hasSetupSecret) {
      throw new Error('请指定 --password 或 --setup-secret（二选一）。');
    }
    const field = hasPassword ? 'password' : 'setupSecret';
    const label = field === 'password' ? '管理员密码' : 'SETUP_SECRET';
    if (action === 'clear') {
      const updated = await store.clearInstanceSecret(target, field);
      stdout.write(`已清除实例「${updated.name}」的${label}。\n`);
      return 0;
    }
    const value = await readSecretInput({
      prompt: `请输入实例「${target}」的新${label}：`,
      useStdin: args.includes('--stdin'),
      stdin,
      stdout,
    });
    const updated = await store.setInstanceSecret(target, field, value);
    stdout.write(`已更新实例「${updated.name}」的${label}。\n`);
    return 0;
  }

  if (command === 'cf' && args[1] === 'list') {
    const [cfProfiles, instances] = await Promise.all([store.listCfProfiles(), store.listInstances()]);
    if (!cfProfiles.length) {
      stdout.write('尚无已保存的 Cloudflare 凭据档案。\n');
      return 0;
    }
    for (const cf of cfProfiles) {
      const bound = instances.filter((i) => i.cfProfileId === cf.id).map((i) => i.name);
      const tokenFlag = cf.savedApiToken ? 'Token✓' : 'Token-';
      const r2Flag = cf.savedR2AccessKey && cf.savedR2SecretKey ? 'R2✓' : 'R2-';
      stdout.write(`${cf.name}  account=${cf.accountId}  [${tokenFlag} ${r2Flag}]  关联实例=${bound.join(',') || '无'}\n`);
    }
    return 0;
  }

  if (command === 'cf' && ['set', 'clear'].includes(args[1])) {
    const action = args[1];
    const target = args[2];
    if (!target || target.startsWith('--')) throw new Error('请指定 Cloudflare 凭据档案名称或 ID。');
    const useStdin = args.includes('--stdin');
    if (action === 'clear') {
      if (args.includes('--api-token')) {
        const updated = await store.clearCfSecret(target, 'apiToken');
        stdout.write(`已清除 CF 档案「${updated.name}」的 API Token。\n`);
        return 0;
      }
      if (args.includes('--r2-key')) {
        await store.clearCfSecret(target, 'r2AccessKeyId');
        const updated = await store.clearCfSecret(target, 'r2SecretAccessKey');
        stdout.write(`已清除 CF 档案「${updated.name}」的 R2 S3 密钥。\n`);
        return 0;
      }
      throw new Error('请指定 --api-token 或 --r2-key。');
    }
    if (args.includes('--api-token')) {
      const value = await readSecretInput({ prompt: `请输入 CF 档案「${target}」的新 API Token：`, useStdin, stdin, stdout });
      const updated = await store.setCfSecret(target, 'apiToken', value);
      stdout.write(`已更新 CF 档案「${updated.name}」的 API Token。\n`);
      return 0;
    }
    if (args.includes('--r2-access-key')) {
      const value = await readSecretInput({ prompt: `请输入 CF 档案「${target}」的 R2 Access Key ID：`, useStdin, stdin, stdout });
      const updated = await store.setCfSecret(target, 'r2AccessKeyId', value);
      stdout.write(`已更新 CF 档案「${updated.name}」的 R2 Access Key ID。\n`);
      return 0;
    }
    if (args.includes('--r2-secret-key')) {
      const value = await readSecretInput({ prompt: `请输入 CF 档案「${target}」的 R2 Secret Access Key：`, useStdin, stdin, stdout });
      const updated = await store.setCfSecret(target, 'r2SecretAccessKey', value);
      stdout.write(`已更新 CF 档案「${updated.name}」的 R2 Secret Access Key。\n`);
      return 0;
    }
    if (args.includes('--r2-key')) {
      const accessKey = await readSecretInput({ prompt: `请输入 CF 档案「${target}」的 R2 Access Key ID：`, useStdin: false, stdin, stdout });
      const secretKey = await readSecretInput({ prompt: `请输入 CF 档案「${target}」的 R2 Secret Access Key：`, useStdin: false, stdin, stdout });
      await store.setCfSecret(target, 'r2AccessKeyId', accessKey);
      const updated = await store.setCfSecret(target, 'r2SecretAccessKey', secretKey);
      stdout.write(`已更新 CF 档案「${updated.name}」的 R2 S3 密钥对。\n`);
      return 0;
    }
    throw new Error('请指定 --api-token、--r2-key、--r2-access-key 或 --r2-secret-key。');
  }

  stderr.write(`未知命令：${args.join(' ')}\n\n${helpText()}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runManagerCli(process.argv.slice(2)).then((code) => {
    if (code) process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`错误：${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
