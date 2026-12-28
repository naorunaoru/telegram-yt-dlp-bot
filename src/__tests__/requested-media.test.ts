import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as requestedMedia from '../helpers/requested-media';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'requested-media-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function fixture(audio = true, name = 'fixture') {
  const file = path.join(dir, `${name}.mp4`);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=15',
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440'] : []), '-t', '1', '-pix_fmt', 'yuv420p',
    '-c:v', 'libx264', file]);
  return { path: file, type: 'video', size: statSync(file).size };
}

function streams(file: string) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,pix_fmt', '-of', 'json', file], { encoding: 'utf8' })).streams;
}

describe('real FFmpeg command output', () => {
  it('creates a silent H.264 MP4 that Telegram can send as animation', async () => {
    const video = fixture();
    const gif = await requestedMedia.convertRequestedMedia([video], 'gif', dir, 1024 * 1024);
    expect(gif).toMatchObject({ type: 'animation', size: expect.any(Number) });
    expect(path.extname(gif.path)).toBe('.mp4');
    expect(streams(gif.path)).toEqual([{ codec_name: 'h264', codec_type: 'video', pix_fmt: 'yuv420p' }]);
  });

  it('converts every video in order, ignoring photos and retaining separate files', async () => {
    const result = await requestedMedia.convertRequestedAnimations([
      fixture(true, 'first'), { path: '/not-a-video.jpg', type: 'photo' }, fixture(false, 'second'),
    ], dir, 1024 * 1024);
    expect(result.partialSuccess).toBe(false);
    expect(result.files.map(file => path.basename(file.path))).toEqual(['animation-1.mp4', 'animation-2.mp4']);
    for (const file of result.files) {
      expect(file.type).toBe('animation');
      expect(streams(file.path)).toEqual([{ codec_name: 'h264', codec_type: 'video', pix_fmt: 'yuv420p' }]);
    }
  });

  it('extracts AAC audio into an M4A without any video', async () => {
    const audio = await requestedMedia.convertRequestedMedia([fixture()], 'audio', dir, 1024 * 1024);
    expect(audio).toMatchObject({ type: 'audio', size: expect.any(Number) });
    expect(path.extname(audio.path)).toBe('.m4a');
    expect(streams(audio.path)).toEqual([{ codec_name: 'aac', codec_type: 'audio' }]);
  });

  it('tries VAAPI first and produces a CPU-encoded animation if the GPU attempt fails', async () => {
    const video = fixture();
    const ffmpeg = execFileSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).trim();
    const device = path.join(dir, 'fake-render-node');
    const attempts = path.join(dir, 'attempts');
    writeFileSync(device, '');
    writeFileSync(path.join(dir, 'ffmpeg'), `#!/bin/sh
case " $* " in
  *' h264_vaapi '*) printf 'vaapi\n' >> "$TEST_ENCODING_ATTEMPTS"; exit 1 ;;
  *' libx264 '*) printf 'cpu\n' >> "$TEST_ENCODING_ATTEMPTS" ;;
esac
exec "$TEST_FFMPEG" "$@"
`, { mode: 0o700 });
    vi.stubEnv('GIF_VAAPI_DEVICE', device);
    vi.stubEnv('TEST_ENCODING_ATTEMPTS', attempts);
    vi.stubEnv('TEST_FFMPEG', ffmpeg);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    const result = await requestedMedia.convertRequestedAnimations([video], dir, 1024 * 1024);
    expect(readFileSync(attempts, 'utf8')).toBe('vaapi\ncpu\n');
    expect(streams(result.files[0].path)).toEqual([{ codec_name: 'h264', codec_type: 'video', pix_fmt: 'yuv420p' }]);
  });

  it('reports a missing audio track on silent input', async () => {
    await expect(requestedMedia.convertRequestedMedia([fixture(false)], 'audio', dir, 1024 * 1024)).rejects.toThrow('No audio track');
  });

  it('fails clearly when an animation is over the upload limit', async () => {
    await expect(requestedMedia.convertRequestedMedia([fixture()], 'gif', dir, 100)).rejects.toThrow('size limit');
  });
});
