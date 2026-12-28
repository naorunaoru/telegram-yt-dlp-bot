import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { closeCache, getCachedMedia, initCache, invalidateCachedFile, setCachedMedia, updateCachedCaption } from '../cache';
import { DownloadTrace } from '../helpers/download-attribution';
import { convertRequestedAnimations } from '../helpers/requested-media';
import { isTelegramServerError, withTelegramRetry } from '../helpers/telegram-retry';

const main = readFileSync('src/main.ts', 'utf8');
const delivery = main.slice(main.indexOf('const chunkArray ='), main.indexOf('const downloadDirectMediaUrls ='));
const handler = main.slice(main.indexOf('const MEDIA_COMMAND ='), main.indexOf('const registerMediaHandler ='));
const code = ts.transpileModule(`${delivery}\n${handler}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it('persists distinct regular and GIF entries and replays every animation ID after reopening SQLite', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gif-cache-replay-'));
  const dbPath = path.join(dir, 'cache.db');
  const post = 'https://x.com/example/status/1234567890';
  try {
    const inputs = [0, 1].map(index => {
      const file = path.join(dir, `clip-${index}.mp4`);
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${96 + index * 2}x64:rate=15`, '-frames:v', '3', '-c:v', 'libx264', file]);
      return { path: file, type: 'video', size: statSync(file).size };
    });
    const convert = vi.fn(convertRequestedAnimations);
    type FixtureResult = { files: typeof inputs; metadata: Record<string, never> };
    const processUrl = vi.fn(async (_ctx, _url, _pattern, _dir, _trace, _resolvedUrl, mode, prepare?: (input: FixtureResult) => Promise<unknown>) => {
      const result = { files: mode === 'gif' ? inputs : inputs.slice(0, 1), metadata: {} };
      return prepare ? prepare(result) : result;
    });
    let nextAnimation = 0;
    const replyWithAnimation = vi.fn(async (input: string | { source: string }) => ({
      animation: { file_id: typeof input === 'string' ? input : `animation-${++nextAnimation}` },
    }));
    const replyWithVideo = vi.fn(async (_input: string | { source: string }) => ({ video: { file_id: 'regular-video' } }));
    const reply = vi.fn();
    const run = runInNewContext(code + '\nhandleTextMessage;', {
      URL, path, withTelegramRetry, isTelegramServerError, setTimeout: (callback: () => void) => callback(),
      MAX_MEDIA_GROUP: 10, MAX_VIDEO_SIZE: 50 * 1024 * 1024, COMMAND_MAX_GIF_ITEMS: 16, COMMAND_MAX_FILE_SIZE: '64M',
      CommandInputBudget: class {
        signal = new AbortController().signal;
        check() {}
        close() {}
      },
      DownloadTrace, createCommandTempDir: () => dir, createTempDir: () => dir, cleanupTempDir: () => {},
      findAllMatches: () => [{ url: post, pattern: { flags: [] } }],
      resolveRedditShareUrl: async (url: string) => url, redditMediaCacheKey: (url: string) => url,
      initCache, getCachedMedia, setCachedMedia, updateCachedCaption, invalidateCachedFile, processUrl,
      convertRequestedAnimations: convert,
      processMediaFiles: async (files: unknown) => files, filterByTelegramLimits: (files: unknown) => files,
      enrichLinkCaption: async (caption: string) => caption, buildCaption: async () => 'fixture',
      trackChatActivity: () => {}, setInterval: () => 1, clearInterval: () => {}, formatLog: () => '',
      logger: { verbose() {}, warn() {}, error() {} }, logEvent() {}, reactSadOnFailure: async () => {}, isVerbose: () => false,
    });
    const request = (text: string, message_id: number) => run({ message: { text, message_id },
      chat: { id: 1 }, from: { id: 2 }, sendChatAction: async () => {}, botInfo: { username: 'testbot' },
      reply, replyWithAnimation, replyWithVideo,
    });
    initCache({ dbPath });
    await request(post, 1);
    await request(`/gif ${post}`, 2);
    expect(processUrl).toHaveBeenCalledTimes(2);
    expect(convert).toHaveBeenCalledOnce();
    expect(replyWithAnimation.mock.calls.every(([input]) => typeof input === 'object')).toBe(true);
    closeCache();
    initCache({ dbPath });
    const regular = getCachedMedia(post);
    const gif = getCachedMedia(`gif:v2:${post}`);
    expect(regular?.files).toMatchObject([{ telegram_file_id: 'regular-video', file_type: 'video', file_order: 0 }]);
    expect(gif?.files).toMatchObject([
      { telegram_file_id: 'animation-1', file_type: 'animation', file_order: 0 },
      { telegram_file_id: 'animation-2', file_type: 'animation', file_order: 1 },
    ]);
    await request(`/gif ${post}`, 3);
    await request(post, 4);
    expect(replyWithAnimation.mock.calls.slice(2).map(([input]) => input)).toEqual(['animation-1', 'animation-2']);
    expect(replyWithVideo.mock.calls.slice(1).map(call => call[0])).toEqual(['regular-video']);
    expect(processUrl).toHaveBeenCalledTimes(2);
    expect(convert).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
  } finally {
    closeCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
