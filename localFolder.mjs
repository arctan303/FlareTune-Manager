import { createHash } from 'node:crypto';
import { opendir, open, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseFile, parseStream } from 'music-metadata';
import { AUDIO_TYPES, COVER_TYPES, folderLanguage, formatIngestArtist, validMediaSignature } from './core.mjs';

const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
};

const fileId = (root, relativePath, info) => createHash('sha256')
  .update(JSON.stringify([root, relativePath, info.size, info.mtimeMs, info.dev, info.ino]))
  .digest('hex')
  .slice(0, 32);

const SCAN_LIMIT = 5000;

export class LocalFolder {
  constructor() {
    this.files = new Map();
    this.root = '';
    this.generation = 0;
  }

  invalidate() {
    this.generation += 1;
    this.files = new Map();
    this.root = '';
  }

  async scan(input, { folderLangEnabled = false, folderLangMap = null } = {}) {
    this.invalidate();
    const generation = this.generation;
    const trimmed = String(input || '').trim();
    if (!trimmed || trimmed.length > 4096 || !isAbsolute(trimmed)) {
      throw new Error('请输入本机音乐目录的绝对路径。');
    }
    const root = await realpath(resolve(trimmed));
    if (!(await stat(root)).isDirectory()) {
      throw new Error('所选路径不是文件夹。');
    }
    const next = new Map();
    const files = [];
    const walk = async (directory, depth) => {
      if (depth > 24) throw new Error('目录层级超过 24 层，请选择更具体的音乐目录。');
      const handle = await opendir(directory);
      for await (const item of handle) {
        if (generation !== this.generation) throw new Error('已被新的扫描任务取代。');
        if (item.isSymbolicLink()) continue;
        const fullPath = join(directory, item.name);
        if (item.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!item.isFile()) continue;
        const extension = extname(item.name).slice(1).toLowerCase();
        if (!AUDIO_TYPES[extension]) continue;
        const info = await stat(fullPath);
        if (!info.size) continue;
        if (files.length >= SCAN_LIMIT) {
          throw new Error(`单次扫描最多支持 ${SCAN_LIMIT} 首音频，请分目录扫描。`);
        }
        let common = {};
        let duration = 0;
        try {
          const parsed = await parseFile(fullPath, { duration: true, skipCovers: false });
          common = parsed.common || {};
          duration = Number.isFinite(parsed.format?.duration) ? Math.round(parsed.format.duration) : 0;
        } catch { /* Fallback to filename */ }
        const picture = common.picture?.find((img) => COVER_TYPES[(img.format || '').split('/')[1]]);
        const coverExt = picture?.format?.split('/')[1] || '';
        const name = basename(fullPath);
        const stem = name.slice(0, -(extension.length + 1));
        const relativePath = relative(root, fullPath).replaceAll('\\', '/');
        const displayPath = `${basename(root)}/${relativePath}`;
        const id = fileId(root, relativePath, info);
        next.set(id, {
          path: fullPath, root, size: info.size, mtimeMs: info.mtimeMs,
          dev: info.dev, ino: info.ino, extension,
        });
        files.push({
          id,
          name,
          extension,
          path: displayPath,
          size: info.size,
          lastModified: info.mtimeMs,
          title: String(common.title || stem).trim(),
          artist: formatIngestArtist(common),
          album: String(common.album || '').trim(),
          language: folderLangEnabled ? (folderLanguage(displayPath, folderLangMap) || '') : '',
          year: Number.isInteger(common.year) ? common.year : null,
          trackNumber: Number.isInteger(common.track?.no) ? common.track.no : null,
          discNumber: Number.isInteger(common.disk?.no) ? common.disk.no : null,
          duration,
          hasCover: Boolean(coverExt),
          cover: coverExt ? { extension: coverExt, size: picture.data.length } : null,
        });
      }
    };
    await walk(root, 0);
    if (generation !== this.generation) throw new Error('已被新的扫描任务取代。');
    this.root = root;
    this.files = next;
    return { path: root, files };
  }

  async get(id) {
    const file = this.files.get(id);
    if (!file) throw new Error('本地文件引用已失效，请重新扫描目录。');
    const actual = await realpath(file.path);
    if (!inside(file.root, actual)) throw new Error('文件已移出扫描目录，请重新扫描。');
    const info = await stat(actual);
    if (!info.isFile() || info.size !== file.size || info.mtimeMs !== file.mtimeMs
      || info.dev !== file.dev || info.ino !== file.ino) {
      throw new Error('文件在扫描后发生变动，请重新扫描。');
    }
    return { ...file, path: actual };
  }

  async openAudio(id, { start = 0, end } = {}) {
    const file = await this.get(id);
    const handle = await open(file.path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== file.size || info.mtimeMs !== file.mtimeMs
        || info.dev !== file.dev || info.ino !== file.ino) {
        throw new Error('文件在扫描后发生变动，请重新扫描。');
      }
      return { ...file, body: handle.createReadStream({ start, end, autoClose: true }) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async media(id, kind) {
    const file = await this.get(id);
    if (kind === 'audio') {
      const handle = await open(file.path, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== file.size || info.mtimeMs !== file.mtimeMs
          || info.dev !== file.dev || info.ino !== file.ino) {
          throw new Error('文件在扫描后发生变动，请重新扫描。');
        }
        const prefix = Buffer.alloc(16);
        await handle.read(prefix, 0, 16, 0);
        if (!validMediaSignature(prefix, file.extension)) {
          throw new Error('音频文件头与扩展名不匹配。');
        }
        return { extension: file.extension, size: file.size, body: handle.createReadStream({ autoClose: true }) };
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
    if (kind !== 'cover') throw new Error('不支持的媒体类型。');
    const opened = await this.openAudio(id);
    try {
      const parsed = await parseStream(opened.body, { mimeType: AUDIO_TYPES[file.extension], size: file.size }, { skipCovers: false });
      const picture = parsed.common.picture?.find((img) => COVER_TYPES[(img.format || '').split('/')[1]]);
      if (!picture) throw new Error('该音频不包含可用内嵌封面。');
      const extension = picture.format.split('/')[1];
      if (!validMediaSignature(picture.data, extension)) throw new Error('内嵌封面格式无效。');
      return { extension, size: picture.data.byteLength, body: picture.data };
    } finally {
      opened.body.destroy();
    }
  }
}
