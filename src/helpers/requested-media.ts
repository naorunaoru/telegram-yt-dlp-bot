import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from './logger';
import { RequestedMediaError } from '../types';

const run = promisify(execFile);
const CONVERSION_TIMEOUT_MS = 60_000;
const VAAPI_TIMEOUT_MS = 20_000;
const PAD_EVEN = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
// Accept standalone media, not manifests or playlists that can open other files.
const INPUT_FORMATS = 'mov,matroska,webm,gif,mpegts,mpeg,avi,flv,ogg,mp3,aac,wav,flac';
type Input = { path: string; type: string };
type Converted<T extends 'animation' | 'audio'> = { path: string; type: T; size: number };

async function convert<T extends 'animation' | 'audio'>(
  files: ReadonlyArray<Input>, type: T, dir: string, maxBytes: number,
  multiple: boolean, signal?: AbortSignal,
): Promise<{ files: Converted<T>[]; partialSuccess: boolean }> {
  const audio = type === 'audio';
  const cpuOptions = audio
    ? ['-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '160k']
    : ['-map', '0:V:0', '-an', '-vf', PAD_EVEN,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p'];
  const device = process.env.GIF_VAAPI_DEVICE ?? '/dev/dri/renderD128';
  let useVaapi = !audio && device !== 'off' && existsSync(device);
  const vaapiOptions = ['-map', '0:V:0', '-an', '-vf', `${PAD_EVEN},format=nv12,hwupload`,
    '-c:v', 'h264_vaapi', '-qp', '23'];
  const deadline = Date.now() + CONVERSION_TIMEOUT_MS;
  const eligible = files.filter(file => file.type !== 'photo');
  const converted: Converted<T>[] = [];
  let oversized = false;
  for (const [index, file] of eligible.entries()) {
    const output = path.resolve(dir, audio ? 'audio.m4a' : multiple ? `animation-${index + 1}.mp4` : 'animation.mp4');
    for (const hardware of useVaapi ? [true, false] : [false]) {
      signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const timeout = hardware ? Math.max(1, Math.min(Math.floor(remaining / 2), VAAPI_TIMEOUT_MS)) : remaining;
      try {
        await run('ffmpeg', [
          '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file',
          '-filter_threads', '1', '-threads', '2',
          ...(hardware ? ['-vaapi_device', device] : []),
          '-format_whitelist', INPUT_FORMATS, '-i', path.resolve(file.path),
          '-map_metadata', '-1', '-map_chapters', '-1',
          ...(hardware ? vaapiOptions : cpuOptions),
          '-abort_on', 'empty_output',
          '-threads', '2', '-movflags', '+faststart', '-fs', String(maxBytes + 1), output,
        ], { timeout, signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
        const { size } = await stat(output);
        if (size > maxBytes) oversized = true;
        else if (size > 0) {
          converted.push({ path: output, type, size });
          if (!multiple) return { files: converted, partialSuccess: false };
          break;
        }
      } catch (error) {
        // Do not repeatedly pay for an unavailable device within the same request.
        if (hardware) useVaapi = false;
        logger.verbose(`FFmpeg ${hardware ? 'VAAPI' : 'software'} conversion failed for /${audio ? 'audio' : 'gif'}:`, error);
      }
      await rm(output, { force: true });
    }
    if (Date.now() >= deadline) break;
  }
  signal?.throwIfAborted();
  if (converted.length) return { files: converted, partialSuccess: multiple && converted.length < eligible.length };
  if (oversized) throw new RequestedMediaError(`The ${audio ? 'audio' : 'animation'} exceeds Telegram’s upload size limit.`);
  if (Date.now() >= deadline) throw new RequestedMediaError('Media conversion timed out.');
  throw new RequestedMediaError(audio ? 'No audio track could be extracted from this link.' : 'No convertible video found in this link.');
}

export async function convertRequestedMedia(
  files: ReadonlyArray<Input>, mode: 'gif' | 'audio', dir: string, maxBytes: number,
): Promise<Converted<'animation' | 'audio'>> {
  return (await convert(files, mode === 'audio' ? 'audio' : 'animation', dir, maxBytes, false)).files[0];
}

export async function convertRequestedAnimations(
  files: ReadonlyArray<Input>, dir: string, maxBytes: number, signal?: AbortSignal,
): Promise<{ files: Converted<'animation'>[]; partialSuccess: boolean }> {
  return convert(files, 'animation', await mkdtemp(path.join(dir, 'animations-')), maxBytes, true, signal);
}
