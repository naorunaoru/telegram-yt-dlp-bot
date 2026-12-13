import { describe, expect, it, vi } from "vitest";
import { resolveBilibiliShortUrl } from "../helpers/bilibili";

const share = "https://b23.tv/BV1YGp163Epg";
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe("resolveBilibiliShortUrl", () => {
  it.each(["https://www.bilibili.com/ru/video/BV1YGp163Epg/?p=2", "https://www.youtube.com/watch?v=GlPgikR8PJ4"])("leaves non-short URL %s alone", async (url) => {
    const fetchMock = vi.fn();
    await expect(resolveBilibiliShortUrl(url, fetchMock)).resolves.toBe(url);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows a relative first-party hop and returns the video URL without fetching it", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(redirect("/next"))
      .mockResolvedValueOnce(redirect("https://www.bilibili.com/zh-Hans/video/BV1YGp163Epg/?utm_source=share&p=2#fragment"));
    await expect(resolveBilibiliShortUrl(share, fetchMock))
      .resolves.toBe("https://www.bilibili.com/zh-Hans/video/BV1YGp163Epg/?p=2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, share, expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://b23.tv/next", expect.objectContaining({ signal: fetchMock.mock.calls[0][1].signal }));
  });

  it.each([
    "https://example.com/video/BV1YGp163Epg/",
    "https://www.bilibili.com.example.com/video/BV1YGp163Epg/",
    "http://www.bilibili.com/video/BV1YGp163Epg/",
    "https://www.bilibili.com:8443/video/BV1YGp163Epg/",
    "https://user@www.bilibili.com/video/BV1YGp163Epg/",
  ])("rejects %s without sending a second request", async (target) => {
    const fetchMock = vi.fn().mockResolvedValue(redirect(target));
    await expect(resolveBilibiliShortUrl(share, fetchMock)).resolves.toBe(share);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("bounds redirect chains", async () => {
    let next = 0;
    const fetchMock = vi.fn(async () => redirect(`/hop${++next}`));
    await expect(resolveBilibiliShortUrl(share, fetchMock)).resolves.toBe(share);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("falls back when the deadline aborts the request", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    await expect(resolveBilibiliShortUrl(share, fetchMock)).resolves.toBe(share);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
