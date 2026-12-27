import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const TARGET_LUFS = -18;
const ANALYSIS_TIMEOUT_MS = 300_000;
const exec = promisify(execFile);

export const defaultFfmpegPath = () => process.env.FLARETUNE_FFMPEG || 'ffmpeg';

const ffmpegCheckCache = new Map();

export async function checkFfmpeg(ffmpeg = defaultFfmpegPath(), { force = false } = {}) {
  const key = String(ffmpeg || 'ffmpeg');
  const cached = !force ? ffmpegCheckCache.get(key) : null;
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  try {
    const { stdout } = await exec(ffmpeg, ['-version'], { windowsHide: true, timeout: 5000 });
    const value = { available: true, version: String(stdout || '').split(/\r?\n/u)[0] || 'ffmpeg' };
    ffmpegCheckCache.set(key, { value, expiresAt: Date.now() + 10 * 60_000 });
    return value;
  } catch {
    const value = { available: false, version: '' };
    ffmpegCheckCache.set(key, { value, expiresAt: Date.now() + 30_000 });
    return value;
  }
}

export function parseEbur128(stderr) {
  const idx = stderr.lastIndexOf('Summary:');
  const summary = idx >= 0 ? stderr.slice(idx) : stderr;
  const integrated = Number(summary.match(/Integrated loudness:\s+I:\s+(-?[\d.]+)\s+LUFS/u)?.[1]);
  const peak = Number(summary.match(/True peak:\s+Peak:\s+(-?[\d.]+)\s+dBFS/u)?.[1]);
  if (!Number.isFinite(integrated) || integrated <= -70 || !Number.isFinite(peak)) {
    return { failureReason: 'no_loudness' };
  }
  return {
    trackGainDb: Number((TARGET_LUFS - integrated).toFixed(2)),
    trackPeak: Number((10 ** (peak / 20)).toFixed(6)),
  };
}

export async function measureAudioFile(filePath, { ffmpeg = defaultFfmpegPath(), signal, timeout = ANALYSIS_TIMEOUT_MS } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const child = spawn(ffmpeg, [
    '-nostdin', '-hide_banner', '-xerror', '-i', filePath,
    '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, signal: combined });

  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-8192);
  });

  const result = await new Promise((resolve) => {
    let error = null;
    child.on('error', (err) => { error = err; });
    child.once('close', (code) => resolve({ code, error }));
  });

  signal?.throwIfAborted();
  if (deadline.aborted) return { failureReason: 'analysis_timeout' };
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('未检测到 FFmpeg。请先安装 FFmpeg 或设置环境变量 FLARETUNE_FFMPEG。', { cause: result.error });
    }
    throw result.error;
  }
  if (result.code !== 0) return { failureReason: 'invalid_audio' };
  return parseEbur128(stderr);
}

export async function measureRemoteTrack(remote, track, { ffmpeg = defaultFfmpegPath(), signal } = {}) {
  const response = await remote.streamTrackMedia(track.id);
  if (!response.ok || !response.body) {
    throw new Error(`无法读取音频流（HTTP ${response.status}）`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'ft-manager-loudness-'));
  const ext = String(track.mediaRef || '').split('.').pop() || 'audio';
  const tempFile = join(dir, `track.${ext}`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tempFile), { signal });
    return await measureAudioFile(tempFile, { ffmpeg, signal });
  } finally {
    await rm(tempFile, { force: true }).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}

/**
 * Crop a YouTube thumbnail (4:3 letterboxed sddefault/hqdefault or 16:9 maxresdefault)
 * into a clean 1:1 square JPEG without black bars using FFmpeg.
 */
export async function cropSquareJpeg(inputBuffer, { letterboxed43 = false, ffmpeg = defaultFfmpegPath(), signal } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ft-manager-cover-'));
  const inFile = join(dir, 'in.jpg');
  const outFile = join(dir, 'out.jpg');
  const { writeFile, readFile } = await import('node:fs/promises');
  try {
    await writeFile(inFile, inputBuffer);
    // 4:3 YouTube thumbs (640x480 / 480x360) have 12.5% black bars top & bottom (active height = ih*3/4).
    const vf = letterboxed43
      ? 'crop=min(iw\\,ih*3/4):min(iw\\,ih*3/4):(iw-ow)/2:(ih-oh)/2'
      : 'crop=min(iw\\,ih):min(iw\\,ih):(iw-ow)/2:(ih-oh)/2';
    await exec(ffmpeg, [
      '-nostdin', '-hide_banner', '-y', '-i', inFile,
      '-vf', vf, '-q:v', '2', outFile,
    ], { windowsHide: true, timeout: 15000, signal });
    const out = await readFile(outFile);
    return out.length > 512 ? out : inputBuffer;
  } catch {
    return inputBuffer;
  } finally {
    await rm(inFile, { force: true }).catch(() => {});
    await rm(outFile, { force: true }).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}
