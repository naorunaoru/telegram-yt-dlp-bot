import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as requestedMedia from '../helpers/requested-media';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'requested-media-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture(audio = true) {
  const file = path.join(dir, 'fixture.mp4');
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

  it('extracts AAC audio into an M4A without any video', async () => {
    const audio = await requestedMedia.convertRequestedMedia([fixture()], 'audio', dir, 1024 * 1024);
    expect(audio).toMatchObject({ type: 'audio', size: expect.any(Number) });
    expect(path.extname(audio.path)).toBe('.m4a');
    expect(streams(audio.path)).toEqual([{ codec_name: 'aac', codec_type: 'audio' }]);
  });

  it('reports a missing audio track on silent input', async () => {
    await expect(requestedMedia.convertRequestedMedia([fixture(false)], 'audio', dir, 1024 * 1024)).rejects.toThrow('No audio track');
  });

  it('fails clearly when an animation is over the upload limit', async () => {
    await expect(requestedMedia.convertRequestedMedia([fixture()], 'gif', dir, 100)).rejects.toThrow('size limit');
  });
});
