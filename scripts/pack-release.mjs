#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, gzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));

// Standard IEEE 802.3 CRC32 table for ZIP archives
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function createTarHeader({ name, size = 0, mode = 0o644, typeFlag = '0', mtime = Math.floor(Date.now() / 1000) }) {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0, 0, nameBuf.length);
  } else {
    // Truncated fallback; PAX header precedes this block for long paths
    nameBuf.subarray(0, 100).copy(header, 0);
  }
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function createPaxBlock(fullPath) {
  const recordBody = ` path=${fullPath}\n`;
  let totalLen = recordBody.length + 1;
  while (String(totalLen).length + recordBody.length !== totalLen) {
    totalLen = String(totalLen).length + recordBody.length;
  }
  const paxData = Buffer.from(`${totalLen}${recordBody}`, 'utf8');
  const paxHeader = createTarHeader({
    name: `PaxHeaders/${fullPath.slice(-80)}`,
    size: paxData.length,
    mode: 0o644,
    typeFlag: 'x',
  });
  const padLen = (512 - (paxData.length % 512)) % 512;
  return padLen ? Buffer.concat([paxHeader, paxData, Buffer.alloc(padLen, 0)]) : Buffer.concat([paxHeader, paxData]);
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const pathBytes = Buffer.byteLength(entry.relPath, 'utf8');
    if (pathBytes > 100) {
      chunks.push(createPaxBlock(entry.relPath));
    }
    const header = createTarHeader({
      name: entry.relPath,
      size: entry.data.length,
      mode: entry.mode,
      typeFlag: '0',
      mtime: entry.mtimeSec,
    });
    chunks.push(header);
    if (entry.data.length > 0) {
      chunks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  // End-of-archive two 512-byte zero blocks
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function dosTimeDate(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return { dosTime, dosDate };
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.relPath, 'utf8');
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed, { level: 9 });
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(uncompressed);
    const { dosTime, dosDate } = dosTimeDate(new Date(entry.mtimeSec * 1000));
    const flags = 0x0800; // UTF-8 filename encoding

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix + version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((0o100000 | entry.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function collectFiles(dir, baseDir) {
  const results = [];
  const list = await readdir(dir, { withFileTypes: true });
  list.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of list) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      results.push(...await collectFiles(full, baseDir));
    } else if (item.isFile()) {
      const info = await stat(full);
      const relPath = relative(baseDir, full).replaceAll('\\', '/');
      const isExec = relPath.endsWith('/cli.mjs')
        || relPath.includes('/node_modules/.bin/')
        || (info.mode & 0o111) !== 0;
      results.push({
        relPath,
        data: await readFile(full),
        mode: isExec ? 0o755 : 0o644,
        mtimeSec: Math.floor(info.mtimeMs / 1000),
      });
    }
  }
  return results;
}

export async function packManagerRelease({ root = ROOT, outputDir = join(ROOT, 'output') } = {}) {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!version) throw new Error('package.json 缺少 version 字段。');
  const whitelist = Array.isArray(pkg.files) ? pkg.files : [];
  if (!whitelist.length) throw new Error('package.json 缺少 files 白名单。');

  const baseName = `flaretune-manager-v${version}`;
  const tempRoot = await mkdtemp(join(tmpdir(), 'ft-mgr-release-'));
  const stageDir = join(tempRoot, baseName);

  try {
    await mkdir(stageDir, { recursive: true });
    const copyItems = [...new Set([...whitelist, 'package.json', 'package-lock.json'])];
    for (const rel of copyItems) {
      const cleanRel = rel.replace(/\/+$/u, '');
      const src = join(root, cleanRel);
      const dst = join(stageDir, cleanRel);
      await mkdir(dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: true });
    }

    const install = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund'], {
        cwd: stageDir,
        stdio: 'pipe',
        encoding: 'utf8',
      })
      : spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: stageDir,
        stdio: 'pipe',
        encoding: 'utf8',
      });
    if (install.status !== 0) {
      throw new Error(`安装净生产依赖失败：${install.stderr || install.stdout || `exit ${install.status}`}`);
    }

    const entries = await collectFiles(stageDir, tempRoot);
    const leakedTest = entries.find((e) => e.relPath.startsWith(`${baseName}/`) && !e.relPath.includes('/node_modules/') && /\.test\.mjs$/iu.test(e.relPath));
    if (leakedTest) {
      throw new Error(`发现不应打包的测试文件：${leakedTest.relPath}`);
    }

    await mkdir(outputDir, { recursive: true });
    const tarGzName = `${baseName}.tar.gz`;
    const zipName = `${baseName}.zip`;
    const shaName = `${baseName}.sha256`;

    const tarGzBytes = buildTarGz(entries);
    const zipBytes = buildZip(entries);
    const tarGzSha = sha256Hex(tarGzBytes);
    const zipSha = sha256Hex(zipBytes);

    const tarGzPath = join(outputDir, tarGzName);
    const zipPath = join(outputDir, zipName);
    const shaPath = join(outputDir, shaName);

    await writeFile(tarGzPath, tarGzBytes);
    await writeFile(zipPath, zipBytes);
    await writeFile(shaPath, `${tarGzSha}  ${tarGzName}\n${zipSha}  ${zipName}\n`, 'utf8');

    return {
      version,
      filesCount: entries.length,
      tarGz: { name: tarGzName, path: tarGzPath, size: tarGzBytes.length, sha256: tarGzSha },
      zip: { name: zipName, path: zipPath, size: zipBytes.length, sha256: zipSha },
      sha256File: { name: shaName, path: shaPath },
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await packManagerRelease();
  process.stdout.write(
    `Packed FlareTune Manager v${res.version} (${res.filesCount} files):\n`
    + `  ${res.tarGz.name}  (${res.tarGz.size} bytes)  sha256=${res.tarGz.sha256}\n`
    + `  ${res.zip.name}  (${res.zip.size} bytes)  sha256=${res.zip.sha256}\n`
    + `  ${res.sha256File.name}\n`,
  );
}
