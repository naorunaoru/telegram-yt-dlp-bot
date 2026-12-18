import { createLogger } from "../helpers/logger";
import { isBilibiliShortUrl, isBilibiliVideoUrl } from '../helpers/bilibili';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { DownloadTrace } from '../helpers/download-attribution';
import { isDefinitiveRedditBlock } from '../helpers/downloader-errors';
import { isVxRedditSupported } from '../helpers/vxreddit';
import { getRedditComment, isRedditShareUrl } from '../helpers/reddit';

const main = readFileSync('src/main.ts', 'utf8');
const code = ts.transpileModule(main.slice(main.indexOf('const processUrl = async'), main.indexOf('/**\n * Build caption')), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function pipeline(overrides: Record<string, unknown> = {}) {
  const context = {
    isDefinitiveRedditBlock, isVxRedditSupported, getVxRedditFallback: vi.fn(async () => undefined), downloadVxRedditMedia: vi.fn(async () => []),
    DownloadTrace, getRedditComment, isRedditShareUrl, isFxTwitterUrl: (url: string) => url.includes('x.com/'),
    resolveRedditShareUrl: async (url: string) => url,
    isBilibiliShortUrl, isBilibiliVideoUrl, resolveBilibiliShortUrl: async (url: string) => url,
    getRedditDirectMediaUrls: async () => [],
    downloadWithGalleryDl: vi.fn(async () => { throw new Error('gallery failed'); }),
    processVideo: vi.fn(async () => { throw new Error('yt failed'); }),
    getFxTwitterFallback: vi.fn(async () => ({ mediaUrls: ['https://video.twimg.com/video.mp4'] })),
    downloadDirectMediaUrls: vi.fn(async () => ({ files: ['file'], metadata: {} })),
    explainDownloadFailure: (_url: string, message: string) => message,
    formatLog: (_ctx: unknown, message: string) => message,
    console: { log: () => {} }, process: { env: {} }, AbortSignal,
    fs: { statSync: () => ({ size: 100 }) }, getMediaType: () => 'video',
    ...overrides,
  };
  Object.assign(context, { logger: createLogger(context.console as Console, context.process.env) });
  const run = runInNewContext(code + '\nprocessUrl;', context);
  return { run, context };
}

describe('real processUrl attribution wiring', () => {
  it.each([true, false])('does not run parent-post extractors on unresolved share links (mirror succeeds: %s)', async rescued => {
    const share = 'https://www.reddit.com/r/youll_be_banned/s/Bd5rDiyc6b';
    const photo = { path: '/tmp/comment.jpg', type: 'photo', size: 100 };
    const { run, context } = pipeline({
      downloadWithGalleryDl: vi.fn(async () => ({ files: ['parent'], metadata: {} })),
      getVxRedditFallback: vi.fn(async () => rescued ? { media: [{ url: 'https://preview.redd.it/photo.jpeg', type: 'photo' }] } : undefined),
      downloadVxRedditMedia: async () => [photo],
    });
    const result = run({}, share, {}, '/tmp', new DownloadTrace());
    if (rescued) await expect(result).resolves.toMatchObject({ files: [photo] });
    else await expect(result).rejects.toThrow('Could not resolve');
    expect(context.getVxRedditFallback).toHaveBeenCalledWith(share);
    expect(context.downloadWithGalleryDl).not.toHaveBeenCalled();
    expect(context.processVideo).not.toHaveBeenCalled();
  });

  it('tries the exact Reddit comment directly, then via vxreddit, without risking parent media', async () => {
    const comment = 'https://www.reddit.com/r/youll_be_banned/comments/1y1mcuu/comment/19syb90anb7r7/';
    const getRedditDirectMediaUrls = vi.fn(async () => []);
    const getVxRedditFallback = vi.fn(async () => ({ media: [{ url: 'https://preview.redd.it/photo.jpeg', type: 'photo' }] }));
    const photo = { path: '/tmp/comment.jpg', type: 'photo', size: 100 };
    const { run, context } = pipeline({ getRedditDirectMediaUrls, getVxRedditFallback, downloadVxRedditMedia: async () => [photo] });
    const trace = new DownloadTrace();
    expect((await run({}, comment, {}, '/tmp', trace)).files).toEqual([photo]);
    expect(getRedditDirectMediaUrls).toHaveBeenCalledWith(comment, undefined, undefined, { alreadyResolved: true });
    expect(getVxRedditFallback).toHaveBeenCalledWith(comment);
    expect(context.downloadWithGalleryDl).not.toHaveBeenCalled();
    expect(context.processVideo).not.toHaveBeenCalled();
    expect(trace.attribution()).toEqual({ source: 'vxreddit', is_fallback: true, attempts: [
      { source: 'reddit-direct', outcome: 'empty' }, { source: 'vxreddit', outcome: 'success' },
    ] });
  });

  it('prefers yt-dlp for audio and falls back when a backend has no usable track', async () => {
    const processVideo = vi.fn(async () => ({ path: '/tmp/silent.mp4', metadata: {} }));
    const downloadWithGalleryDl = vi.fn(async () => ({ files: [{ path: '/tmp/sound.mp4' }], metadata: {} }));
    const { run } = pipeline({ processVideo, downloadWithGalleryDl });
    const prepare = async (result: { files: Array<{ path: string }> }) => {
      if (result.files[0].path.includes('silent')) throw new Error('No audio track');
      return { ...result, files: [{ path: '/tmp/audio.m4a' }] };
    };
    const trace = new DownloadTrace();
    const url = 'https://x.com/a/status/123';
    const result = await run({}, url, {}, '/tmp', trace, url, 'audio', prepare);
    expect(result.files).toEqual([{ path: '/tmp/audio.m4a' }]);
    expect(processVideo.mock.invocationCallOrder[0]).toBeLessThan(downloadWithGalleryDl.mock.invocationCallOrder[0]);
  });

  it('does not log a recovered backend failure at the default level', async () => {
    const output = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { run } = pipeline({
      console: output,
      processVideo: async () => ({ path: '/tmp/video.mp4', metadata: {} }),
    });
    await run({}, 'https://example.com/video', {}, '/tmp', new DownloadTrace());
    expect(output.log).not.toHaveBeenCalled();
    expect(output.warn).not.toHaveBeenCalled();
    expect(output.error).not.toHaveBeenCalled();
  });

  it('restores fallback diagnostics in verbose mode', async () => {
    const output = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { run } = pipeline({
      console: output,
      process: { env: { LOG_LEVEL: 'verbose' } },
      processVideo: async () => ({ path: '/tmp/video.mp4', metadata: {} }),
    });
    await run({}, 'https://example.com/video', {}, '/tmp', new DownloadTrace());
    expect(output.log).toHaveBeenCalledWith(expect.stringContaining('gallery-dl failed'));
    expect(output.log).toHaveBeenCalledWith('Falling back to yt-dlp for https://example.com/video');
  });

  it('still runs yt-dlp if the early provider request fails', async () => {
    const { run } = pipeline({
      downloadWithGalleryDl: async () => { throw new Error('Login required'); },
      getVxRedditFallback: vi.fn(async () => { throw new Error('Provider unavailable'); }),
      processVideo: async () => ({ path: '/tmp/video.mp4', metadata: {} }),
    });
    const trace = new DownloadTrace();
    await run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', trace);
    expect(trace.attribution()).toMatchObject({ source: 'yt-dlp', is_fallback: true, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'vxreddit', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'success' },
    ] });
  });
  it('does not repeat an empty early provider attempt after yt-dlp also fails', async () => {
    const { run, context } = pipeline({ downloadWithGalleryDl: async () => { throw new Error('blocked by network security'); } });
    const trace = new DownloadTrace();
    await expect(run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', trace)).rejects.toThrow();
    expect(context.getVxRedditFallback).toHaveBeenCalledTimes(1);
    expect(trace.attribution().attempts).toEqual([
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'vxreddit', outcome: 'empty' }, { source: 'yt-dlp', outcome: 'failed' },
    ]);
  });
  it('keeps yt-dlp ahead of the provider on a transient timeout', async () => {
    const { run, context } = pipeline({
      downloadWithGalleryDl: async () => { throw new Error('HTTP timeout; retry exhausted'); },
      processVideo: vi.fn(async () => ({ path: '/tmp/video.mp4', metadata: {} })),
    });
    await run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', new DownloadTrace());
    expect(context.processVideo).toHaveBeenCalledOnce();
    expect(context.getVxRedditFallback).not.toHaveBeenCalled();
  });
  it('does not bypass the provider opt-out even for a definitive block', async () => {
    const { run, context } = pipeline({
      downloadWithGalleryDl: async () => { throw new Error('blocked by network security'); },
      process: { env: { VXREDDIT_FALLBACK_ENABLED: 'false' } },
    });
    await expect(run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', new DownloadTrace())).rejects.toThrow();
    expect(context.processVideo).toHaveBeenCalledOnce();
    expect(context.getVxRedditFallback).not.toHaveBeenCalled();
  });

  it('goes directly to vxreddit after a definitive Reddit block instead of launching yt-dlp', async () => {
    const { run, context } = pipeline({
      downloadWithGalleryDl: async () => { throw new Error('[reddit][error] "You have been blocked by network security."'); },
      getVxRedditFallback: vi.fn(async () => ({ media: [{ url: 'https://i.redd.it/a.jpg', type: 'photo' }] })),
      downloadVxRedditMedia: vi.fn(async () => [{ path: '/tmp/a.jpg', type: 'photo', size: 100 }]),
    });
    const trace = new DownloadTrace();
    await run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', trace);
    expect(context.processVideo).not.toHaveBeenCalled();
    expect(trace.attribution()).toMatchObject({ source: 'vxreddit', is_fallback: true, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'vxreddit', outcome: 'success' },
    ] });
  });

  it('does not call vxreddit when yt-dlp succeeds on a Reddit post', async () => {
    const { run, context } = pipeline({ processVideo: async () => ({ path: '/tmp/video.mp4', metadata: {} }) });
    await run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', new DownloadTrace());
    expect(context.getVxRedditFallback).not.toHaveBeenCalled();
  });
  it('honors the opt-out switch without attempting vxreddit', async () => {
    const { run, context } = pipeline({ process: { env: { VXREDDIT_FALLBACK_ENABLED: 'false' } } });
    const trace = new DownloadTrace();
    await expect(run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', trace)).rejects.toThrow();
    expect(context.getVxRedditFallback).not.toHaveBeenCalled();
    expect(trace.attribution().attempts?.map(a => a.source)).toEqual(['gallery-dl', 'yt-dlp']);
  });
  it('keeps failed vxreddit media retrieval in analytics without recording a rescue', async () => {
    const { run } = pipeline({
      getVxRedditFallback: async () => ({ media: [{ url: 'https://i.redd.it/a.jpg', type: 'photo' }] }),
      downloadVxRedditMedia: async () => { throw new Error('media request failed'); },
    });
    const trace = new DownloadTrace();
    await expect(run({}, 'https://www.reddit.com/comments/1xxj8ga/', {}, '/tmp', trace)).rejects.toThrow();
    expect(trace.attribution()).toMatchObject({ source: null, is_fallback: false, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'failed' }, { source: 'vxreddit', outcome: 'failed' },
    ] });
  });

  it('rescues the reported Reddit post via vxreddit only after both downloaders fail', async () => {
    const { run, context } = pipeline({
      getVxRedditFallback: vi.fn(async () => ({ media: [{ url: 'https://i.redd.it/l5kwze2vfx1i1.jpeg', type: 'photo' }], caption: 'Post' })),
      downloadVxRedditMedia: vi.fn(async () => [{ path: '/tmp/image.jpg', type: 'photo', size: 164385 }]),
    });
    const trace = new DownloadTrace();
    const result = await run({}, 'https://www.reddit.com/r/AutoTuga/comments/1xxj8ga/title/', {}, '/tmp', trace);
    expect(result.caption).toBe('Post');
    expect(context.processVideo).toHaveBeenCalled();
    expect(trace.attribution()).toMatchObject({ source: 'vxreddit', is_fallback: true, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'failed' }, { source: 'vxreddit', outcome: 'success' },
    ] });
  });

  it('attributes the primary downloader without invoking fallbacks', async () => {
    const { run, context } = pipeline({ downloadWithGalleryDl: async () => ({ files: ['file'], metadata: {} }) });
    const trace = new DownloadTrace();
    await run({}, 'https://x.com/test/status/123', {}, '/tmp', trace);
    expect(trace.attribution()).toEqual({ source: 'gallery-dl', is_fallback: false, attempts: [{ source: 'gallery-dl', outcome: 'success' }] });
    expect(context.processVideo).not.toHaveBeenCalled();
  });
  it('does not try an X-only provider for an unrelated domain', async () => {
    const { run, context } = pipeline();
    const trace = new DownloadTrace();
    await expect(run({}, 'https://example.com/video', {}, '/tmp', trace)).rejects.toThrow();
    expect(context.getFxTwitterFallback).not.toHaveBeenCalled();
    expect(trace.attribution()).toMatchObject({ source: null, is_fallback: false, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'failed' },
    ] });
  });
  it('tracks direct Reddit retrieval as its own backend', async () => {
    const { run } = pipeline({ getRedditDirectMediaUrls: async () => ['https://i.redd.it/test.jpg'] });
    const trace = new DownloadTrace();
    await run({}, 'https://reddit.com/r/test/comments/123', {}, '/tmp', trace);
    expect(trace.attribution()).toEqual({ source: 'reddit-direct', is_fallback: false, attempts: [{ source: 'reddit-direct', outcome: 'success' }] });
  });
  it('counts a successful yt-dlp attempt after gallery-dl fails', async () => {
    const { run } = pipeline({ processVideo: async () => ({ path: '/tmp/file.mp4', metadata: {} }) });
    const trace = new DownloadTrace();
    await run({}, 'https://example.com/video', {}, '/tmp', trace);
    expect(trace.attribution()).toMatchObject({ source: 'yt-dlp', is_fallback: true });
  });
  it('records failed third-party media retrieval as a failed attempt, not a rescue', async () => {
    const { run } = pipeline({ downloadDirectMediaUrls: async () => { throw new Error('media fetch failed'); } });
    const trace = new DownloadTrace();
    await expect(run({}, 'https://x.com/test/status/123', {}, '/tmp', trace)).rejects.toThrow();
    expect(trace.attribution()).toMatchObject({ source: null, is_fallback: false, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'failed' }, { source: 'fxtwitter', outcome: 'failed' },
    ] });
  });

  it('records the FxTwitter rescue after both local downloaders fail', async () => {
    const { run } = pipeline();
    const trace = new DownloadTrace();
    await run({}, 'https://x.com/test/status/123', {}, '/tmp', trace);
    expect(trace.attribution()).toMatchObject({ source: 'fxtwitter', is_fallback: true, attempts: [
      { source: 'gallery-dl', outcome: 'failed' }, { source: 'yt-dlp', outcome: 'failed' }, { source: 'fxtwitter', outcome: 'success' },
    ] });
  });
});

describe('Bilibili routing in processUrl', () => {
  it('attributes a resolved Bilibili short link to yt-dlp without trying gallery-dl', async () => {
    const target = 'https://www.bilibili.com/zh-Hans/video/BV1YGp163Epg/?p=2';
    const { run, context } = pipeline({
      resolveBilibiliShortUrl: vi.fn(async () => target),
      processVideo: vi.fn(async () => ({ path: '/tmp/video.mp4', metadata: {} })),
    });
    const trace = new DownloadTrace();
    await run({}, 'https://b23.tv/BV1YGp163Epg', {}, '/tmp', trace);
    expect(context.downloadWithGalleryDl).not.toHaveBeenCalled();
    expect(context.processVideo).toHaveBeenCalledWith({}, target, {}, '/tmp', undefined);
    expect(trace.attribution()).toMatchObject({ source: 'yt-dlp', is_fallback: false });
  });

  it('does not pass an unresolved short redirect to a generic downloader', async () => {
    const { run, context } = pipeline();
    await expect(run({}, 'https://b23.tv/BV1YGp163Epg', {}, '/tmp', new DownloadTrace())).rejects.toThrow('full Bilibili video URL');
    expect(context.downloadWithGalleryDl).not.toHaveBeenCalled();
    expect(context.processVideo).not.toHaveBeenCalled();
  });
});