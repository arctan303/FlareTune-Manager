import { randomBytes } from 'node:crypto';

export const MANAGER_VERSION = '1.1.1';
export const WORKER_MAX_BYTES = 100 * 1024 * 1024;

export const AUDIO_TYPES = Object.freeze({
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wma: 'audio/x-ms-wma',
});

export const COVER_TYPES = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
});

export const LANGUAGES = Object.freeze([
  { value: '', label: '未标记' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英语' },
  { value: 'ja', label: '日语' },
  { value: 'ko', label: '韩语' },
  { value: 'instrumental', label: '纯音乐' },
  { value: 'other', label: '其他' },
]);

export const DEFAULT_FOLDER_LANG_MAP = Object.freeze({
  zh: 'zh',
  cn: 'zh',
  中文: 'zh',
  华语: 'zh',
  en: 'en',
  英语: 'en',
  欧美: 'en',
  ja: 'ja',
  jp: 'ja',
  日语: 'ja',
  ko: 'ko',
  kr: 'ko',
  韩语: 'ko',
  instrumental: 'instrumental',
  纯音乐: 'instrumental',
  bgm: 'instrumental',
  other: 'other',
  其他: 'other',
});

export function targetUrl(value) {
  const raw = String(value || '').trim();
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('实例地址必须是 HTTPS 根地址（本地调试允许 HTTP）。');
  }
  return url.origin;
}

export function mediaType(kind, extension) {
  const map = kind === 'audio' ? AUDIO_TYPES : kind === 'cover' ? COVER_TYPES : null;
  const type = map?.[String(extension || '').toLowerCase()];
  if (!type) throw new Error(`不支持的媒体格式：${extension}`);
  return type;
}

export function validMediaSignature(bytes, extension) {
  if (!bytes || bytes.length < 4) return false;
  const starts = (prefix) => prefix.every((byte, index) => bytes[index] === byte);
  const ext = String(extension || '').toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return starts([0xff, 0xd8, 0xff]);
  if (ext === 'png') return bytes.length >= 8 && starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ascii = (start, end) => Buffer.from(bytes.subarray(start, end)).toString('ascii');
  if (ext === 'webp') return bytes.length >= 12 && starts([0x52, 0x49, 0x46, 0x46]) && ascii(8, 12) === 'WEBP';
  if (ext === 'flac') return ascii(0, 4) === 'fLaC';
  if (ext === 'wav') return bytes.length >= 12 && starts([0x52, 0x49, 0x46, 0x46]) && ascii(8, 12) === 'WAVE';
  if (ext === 'ogg') return ascii(0, 4) === 'OggS';
  if (ext === 'm4a') return bytes.length >= 8 && ascii(4, 8) === 'ftyp';
  if (ext === 'aac') return bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
  if (ext === 'wma') {
    return bytes.length >= 16
      && starts([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c]);
  }
  if (ext === 'mp3') {
    if (starts([0x49, 0x44, 0x33])) return true;
    const version = (bytes[1] >> 3) & 0x03;
    const layer = (bytes[1] >> 1) & 0x03;
    const bitrate = bytes[2] >> 4;
    const sampleRate = (bytes[2] >> 2) & 0x03;
    return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0
      && version !== 1 && layer !== 0 && bitrate !== 0 && bitrate !== 15 && sampleRate !== 3;
  }
  return false;
}

export function randomMediaId() {
  return randomBytes(8).toString('hex');
}

export function folderLanguage(relativePath, mappings = DEFAULT_FOLDER_LANG_MAP) {
  if (!mappings || typeof mappings !== 'object') return '';
  const parts = String(relativePath || '').replaceAll('\\', '/').split('/');
  if (parts.length < 3) return '';
  const raw = parts[1].trim();
  const lower = raw.toLowerCase();
  return mappings[raw] || mappings[lower] || '';
}

export function formatIngestArtist(common = {}) {
  const list = Array.isArray(common?.artists)
    ? common.artists.map((value) => String(value ?? '').trim()).filter(Boolean)
    : [];
  const seen = new Set();
  const distinct = [];
  for (const name of list) {
    const key = name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
    if (!seen.has(key)) {
      seen.add(key);
      distinct.push(name);
    }
  }
  if (distinct.length > 1) return distinct.join(' / ');
  return String(common?.artist ?? '').trim() || distinct[0] || '';
}

export function normalizeIdentityText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_.,'"`()[\]{}·•/\\]+/gu, ' ')
    .trim();
}

export function compareTrackIdentity(left, right) {
  const leftTitle = normalizeIdentityText(left?.title);
  const rightTitle = normalizeIdentityText(right?.title);
  if (!leftTitle || leftTitle !== rightTitle) return '';
  const leftArtist = normalizeIdentityText(left?.artist);
  const rightArtist = normalizeIdentityText(right?.artist);
  if (leftArtist && rightArtist && leftArtist === rightArtist) return 'exact';
  if (!leftArtist || !rightArtist) return 'possible';
  if (leftArtist.includes(rightArtist) || rightArtist.includes(leftArtist)) return 'possible';
  return '';
}

export function findDuplicateTracks(candidate, catalog = []) {
  const matches = [];
  for (const track of catalog) {
    const strength = compareTrackIdentity(candidate, track);
    if (strength) matches.push({ strength, id: track.id, title: track.title, artist: track.artist, source: track.source });
  }
  return matches;
}

export function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function tracksToCsv(tracks = []) {
  const header = ['id', 'source', 'title', 'artist', 'album', 'language', 'duration', 'availability', 'trackGainDb', 'updatedAt'];
  const rows = [header.join(',')];
  for (const track of tracks) {
    const avail = typeof track.availability === 'object' ? track.availability?.status : track.availability;
    rows.push([
      track.id,
      track.source || 'local',
      track.title,
      track.artist,
      track.album,
      track.language,
      track.duration,
      avail || 'available',
      track.trackGainDb ?? track.loudness?.trackGainDb ?? '',
      track.updatedAt || '',
    ].map(csvCell).join(','));
  }
  return `${rows.join('\n')}\n`;
}
