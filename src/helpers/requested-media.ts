import { execFile } from 'node:child_process';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from './logger';
import { RequestedMediaError } from '../types';

const run = promisify(execFile);
const CONVERSION_TIMEOUT_MS = 60_000;
// Accept standalone media, not manifests or playlists that can open other files.
const INPUT_FORMATS = 'mov,matroska,webm,gif,mpegts,mpeg,avi,flv,ogg,mp3,aac,wav,flac';

export async function convertRequestedMedia(
  files: ReadonlyArray<{ path: string; type: string }>,
  mode: 'gif' | 'audio',
  dir: string,
  maxBytes: number,
): Promise<{ path: string; type: 'animation' | 'audio'; size: number }> {
  const audio = mode === 'audio';
  const output = path.resolve(dir, audio ? 'audio.m4a' : 'animation.mp4');
  const streamOptions = audio
    ? ['-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '160k']
    : ['-map', '0:V:0', '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p'];
  const deadline = Date.now() + CONVERSION_TIMEOUT_MS;
  let oversized = false;
  for (const file of files) {
    if (file.type === 'photo') continue;
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    try {
      await run('ffmpeg', [
        '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file',
        '-filter_threads', '1', '-threads', '2',
        '-format_whitelist', INPUT_FORMATS, '-i', path.resolve(file.path),
        '-map_metadata', '-1', '-map_chapters', '-1',
        ...streamOptions,
        '-abort_on', 'empty_output',
        '-threads', '2', '-movflags', '+faststart', '-fs', String(maxBytes + 1), output,
      ], { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
      const { size } = await stat(output);
      if (size > maxBytes) oversized = true;
      else if (size > 0) return { path: output, type: audio ? 'audio' : 'animation', size };
    } catch (error) {
      logger.verbose(`FFmpeg failed to convert media for /${mode}:`, error);
    }
    await rm(output, { force: true });
  }
  if (oversized) throw new RequestedMediaError(`The ${audio ? 'audio' : 'animation'} exceeds Telegram’s upload size limit.`);
  if (Date.now() >= deadline) throw new RequestedMediaError('Media conversion timed out.');
  throw new RequestedMediaError(audio ? 'No audio track could be extracted from this link.' : 'No convertible video found in this link.');
}
