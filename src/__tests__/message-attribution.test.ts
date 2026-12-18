import { createLogger } from "../helpers/logger";
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { DownloadTrace } from '../helpers/download-attribution';
const main = readFileSync('src/main.ts', 'utf8');
const start = main.indexOf('const MEDIA_COMMAND =');
const block = main.slice(start, main.indexOf('\nconst initializeBot', start));
const code = ts.transpileModule(block, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it('runs at most two command jobs, one per sender, without awaiting them in polling', async () => {
  const bot = { on: vi.fn() };
  const work = vi.fn(async (_ctx: unknown) => {});
  const run = runInNewContext(code + '\nregisterMediaHandler;', { bot, message: () => 'text', logger: { error: vi.fn() } });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  work.mockReturnValue(pending);
  run(work);
  const handler = bot.on.mock.calls.at(-1)![1];
  const ctx = (id: number) => ({ from: { id }, message: { text: '/gif url' }, reply: vi.fn(async () => {}) });
  const first = ctx(1), sameUser = ctx(1), second = ctx(2), third = ctx(3);
  expect(handler(first)).toBeUndefined();
  await handler(sameUser);
  expect(handler(second)).toBeUndefined();
  await handler(third);
  expect(work).toHaveBeenCalledTimes(2);
  expect(sameUser.reply).toHaveBeenCalledOnce();
  expect(third.reply).toHaveBeenCalledOnce();
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(handler(third)).toBeUndefined();
  expect(work).toHaveBeenCalledTimes(3);
});
async function handle(count: number, oversized = false, deliveryFailure = false, downloadFailure = false, text = 'urls') {
  const file = { path: '/tmp/test.mp4', type: 'video', size: oversized ? 999 : 1 };
  const logEvent = vi.fn();
  const canonicalUrl = "https://www.reddit.com/comments/abc123/";
  const resolveRedditShareUrl = vi.fn(async () => canonicalUrl);
  const getCachedMedia = vi.fn(() => null);
  const setCachedMedia = vi.fn();
  const receivedUrls: unknown[] = [];
  const receivedPatterns: unknown[] = [];
  const convertRequestedMedia = vi.fn(async () => ({ ...file, type: 'animation' }));
  const replies: string[] = [];
  const output = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const context = {
    createCommandTempDir: () => '/tmp/test',
    COMMAND_MAX_FILE_SIZE: '64M',
    CommandInputBudget: class {
      signal = new AbortController().signal;
      check() {}
      close() {}
    },
    DownloadTrace, convertRequestedMedia, findAllMatches: () => Array.from({ length: count }, (_, i) => ({ url: 'https://x.com/a/status/' + i, pattern: { flags: ['--limit-rate', '1M'] } })),
    trackChatActivity: () => {}, createTempDir: () => '/tmp/test', cleanupTempDir: () => {}, setInterval: () => 1, clearInterval: () => {},
    logger: createLogger(output, {}), formatLog: (_ctx: unknown, m: string) => m,
    redditMediaCacheKey: (value: string) => value, getCachedMedia, resolveRedditShareUrl, processMediaFiles: async (files: unknown) => files,
    filterByTelegramLimits: (files: unknown[]) => oversized ? [] : files,
    processUrl: async (_ctx: unknown, _url: string, _pattern: unknown, _dir: string, trace: DownloadTrace, resolvedUrl?: string, _mode?: string, prepare?: (result: { files: Array<typeof file>; metadata: object }) => Promise<unknown>) => {
      receivedUrls.push(resolvedUrl);
      receivedPatterns.push(_pattern);
      if (downloadFailure) throw new Error(`Downloader output for ${_url}`);
      try { await trace.run('gallery-dl', async () => { throw new Error('failed'); }, Boolean); } catch {}
      const result = { files: [file], metadata: {} };
      return trace.run('fxtwitter', async () => prepare ? prepare(result) : result, Boolean);
    },
    buildCaption: () => '', sendMediaAlbum: async () => { if (deliveryFailure) throw new Error('Telegram delivery failed'); return [{telegram_file_id: "file"}]; }, setCachedMedia,
    logEvent, extractDomain: () => 'x.com', getChatTitle: () => 'Test', isVerbose: () => false,
    MAX_PHOTO_SIZE: 100, MAX_VIDEO_SIZE: 100, reactSadOnFailure: async () => {}, isPrivateChat: () => false, VERBOSE_GROUPS: false,
  };
  const handler = runInNewContext(code + '\nhandleTextMessage;', { ...context, bot: { on: () => {} }, message: () => 'text' });
  await handler({ message: { text, message_id: 1 }, chat: { id: 1 }, from: { id: 1 }, sendChatAction: async () => {}, botInfo: { username: 'testbot' }, reply: async (message: string) => replies.push(message) });
  return { events: logEvent.mock.calls.map(call => call[0]), output, canonicalUrl, resolveRedditShareUrl, getCachedMedia, setCachedMedia, receivedUrls, receivedPatterns, convertRequestedMedia, replies };
}
describe('message event attribution', () => {
  it('converts an addressed GIF command and caches it apart from regular downloads', async () => {
    const { getCachedMedia, setCachedMedia, canonicalUrl, convertRequestedMedia } = await handle(1, false, false, false, '/gif@testbot https://x.com/a/status/0');
    expect(convertRequestedMedia).toHaveBeenCalledWith(expect.any(Array), 'gif', '/tmp/test', 100);
    expect(getCachedMedia).toHaveBeenCalledWith(`gif:v1:${canonicalUrl}`);
    expect(setCachedMedia).toHaveBeenCalledWith(expect.objectContaining({ url: `gif:v1:${canonicalUrl}` }));
  });

  it('uses a separate audio cache and prefers audio-only formats in yt-dlp', async () => {
    const { getCachedMedia, canonicalUrl, receivedPatterns, convertRequestedMedia } = await handle(1, false, false, false, '/audio https://x.com/a/status/0');
    expect(getCachedMedia).toHaveBeenCalledWith(`audio:v1:${canonicalUrl}`);
    expect(receivedPatterns).toEqual([expect.objectContaining({ flags: expect.arrayContaining(['--limit-rate', '1M', '-f', 'bestaudio/best[acodec!=none]']) })]);
    expect(convertRequestedMedia).toHaveBeenCalledWith(expect.any(Array), 'audio', '/tmp/test', 100);
  });

  it('shows usage for a command without a supported link', async () => {
    const { replies, getCachedMedia } = await handle(0, false, false, false, '/audio');
    expect(replies).toEqual(['Usage: /audio <supported URL>']);
    expect(getCachedMedia).not.toHaveBeenCalled();
  });

  it('ignores a GIF command addressed to another bot', async () => {
    const { getCachedMedia } = await handle(1, false, false, false, '/gif@otherbot https://x.com/a/status/0');
    expect(getCachedMedia).not.toHaveBeenCalled();
  });

  it('resolves once and reuses the canonical target for the cache and download', async () => {
    const { canonicalUrl, resolveRedditShareUrl, getCachedMedia, setCachedMedia, receivedUrls } = await handle(1);
    expect(resolveRedditShareUrl).toHaveBeenCalledOnce();
    expect(getCachedMedia).toHaveBeenCalledWith(canonicalUrl);
    expect(setCachedMedia).toHaveBeenCalledWith(expect.objectContaining({ url: canonicalUrl }));
    expect(receivedUrls).toEqual([canonicalUrl]);
  });

  it('reports final multi-URL failures once without raw downloader output', async () => {
    const { output } = await handle(2, false, false, true);
    expect(output.error.mock.calls).toEqual([['Failed to download 2 of 2 URLs.']]);
    expect(output.log).not.toHaveBeenCalled();
  });

  it.each([1, 2])('preserves failed-delivery attribution for %i URL(s) without counting rescues', async count => {
    const { events, output } = await handle(count, false, true);
    expect(output.error).toHaveBeenCalledOnce();
    expect(events).toHaveLength(count);
    for (const event of events) expect(event).toMatchObject({ success: false, source: 'fxtwitter', file_count: 0 });
  });

  it.each([1, 2])('logs attribution separately for %i URL(s)', async count => {
    const { events } = await handle(count);
    expect(events).toHaveLength(count);
    for (const event of events) expect(event).toMatchObject({ success: true, source: 'fxtwitter', is_fallback: true, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'fxtwitter', outcome: 'success' },
    ] });
  });
  it.each([1, 2])('does not count oversized files as rescued for %i URL(s)', async count => {
    const { events } = await handle(count, true);
    expect(events).toHaveLength(count);
    expect(events.every(event => event.success === false && event.file_count === 0)).toBe(true);
  });
});