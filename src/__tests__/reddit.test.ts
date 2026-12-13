import { describe, it, expect, vi } from "vitest";
import {
  getRedditDirectMediaUrls,
  getRedditFetchHeadersFromEnv,
  resolveRedditShareUrl,
  redditMediaCacheKey,
} from "../helpers/reddit.js";

describe("resolveRedditShareUrl", () => {
  it("returns non-share reddit URLs unchanged", async () => {
    const fetchMock = vi.fn();
    const url = "https://www.reddit.com/r/funny/comments/abc123/some_title";

    await expect(resolveRedditShareUrl(url, fetchMock as any, {})).resolves.toBe(url);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the first-party post redirect even if loading the destination would be blocked", async () => {
    const share = "https://www.reddit.com/r/funny/s/AbCdEfGhIj";
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "/r/funny/comments/abc123/some_title/?utm_source=share#fragment" },
    }));
    await expect(resolveRedditShareUrl(share, fetchMock, {}))
      .resolves.toBe("https://www.reddit.com/r/funny/comments/abc123/some_title/");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(share, expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }));
  });

  it("retries first-party resolution via old Reddit when the original host blocks a share", async () => {
    const share = "https://www.reddit.com/r/funny/s/AbCdEfGhIj";
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://www.reddit.com/gallery/abc123?utm_source=share" } }));
    await expect(resolveRedditShareUrl(share, fetchMock, {}))
      .resolves.toBe("https://www.reddit.com/comments/abc123/");
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://old.reddit.com/r/funny/s/AbCdEfGhIj", expect.objectContaining({ redirect: "manual" }));
  });

  it("does not follow a redirect outside first-party Reddit", async () => {
    const share = "https://www.reddit.com/r/funny/s/AbCdEfGhIj";
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, {
      status: 302, headers: { location: "https://example.com/other" },
    }));
    await expect(resolveRedditShareUrl(share, fetchMock, {})).resolves.toBe(share);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([share, "https://old.reddit.com/r/funny/s/AbCdEfGhIj"]);
  });

  it("falls back to original URL when fetch has no final URL", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 403 }));
    const url = "https://www.reddit.com/r/funny/s/AbCdEfGhIj";

    await expect(resolveRedditShareUrl(url, fetchMock as any, {})).resolves.toBe(url);
  });

  it("passes configured reddit user-agent to share URL fetches", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "/r/funny/comments/abc123/some_title/" },
    }));

    await resolveRedditShareUrl(
      "https://www.reddit.com/r/funny/s/AbCdEfGhIj",
      fetchMock as any,
      {
        GDL_REDDIT_USER_AGENT: "Python:mediarelaybot:v1.0 (by /u/test)",
      }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://www.reddit.com/r/funny/s/AbCdEfGhIj",
      expect.objectContaining({
        redirect: "manual",
        headers: {
          "user-agent": "Python:mediarelaybot:v1.0 (by /u/test)",
        },
      })
    );
  });
});

it("shares a versioned cache key across aliases of the same Reddit comment", () => {
  const modern = "https://www.reddit.com/r/test/comments/abc123/comment/xyz789/?context=3";
  const traditional = "https://old.reddit.com/comments/abc123/_/xyz789/";
  expect(redditMediaCacheKey(modern)).toBe(redditMediaCacheKey(traditional));
  expect(redditMediaCacheKey(modern)).not.toBe(modern);
  expect(redditMediaCacheKey(modern)).not.toBe(redditMediaCacheKey("https://www.reddit.com/comments/abc123/"));
});

describe("getRedditFetchHeadersFromEnv", () => {
  it("returns undefined without a configured user-agent", () => {
    expect(getRedditFetchHeadersFromEnv({})).toBeUndefined();
  });

  it("returns the configured user-agent", () => {
    expect(
      getRedditFetchHeadersFromEnv({
        GDL_REDDIT_USER_AGENT: "Python:mediarelaybot:v1.0 (by /u/test)",
      })
    ).toEqual({
      "user-agent": "Python:mediarelaybot:v1.0 (by /u/test)",
    });
  });
});

describe("getRedditDirectMediaUrls", () => {
  it("returns direct media URL for reddit image posts", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        headers: {
          getSetCookie: () => ["loid=test123; Path=/; Domain=.reddit.com"],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            data: {
              children: [
                {
                  data: {
                    post_hint: "image",
                    url_overridden_by_dest: "https://i.redd.it/example.jpeg",
                  },
                },
              ],
            },
          },
        ],
      });

    await expect(
      getRedditDirectMediaUrls(
        "https://www.reddit.com/r/funny/comments/abc123/some_title/",
        fetchMock as any
      )
    ).resolves.toEqual(["https://i.redd.it/example.jpeg"]);
  });

  it("returns gallery media URLs from reddit post JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        headers: {
          getSetCookie: () => ["loid=test123; Path=/; Domain=.reddit.com"],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            data: {
              children: [
                {
                  data: {
                    gallery_data: {
                      items: [{ media_id: "a" }, { media_id: "b" }],
                    },
                    media_metadata: {
                      a: { status: "valid", s: { u: "https://preview.redd.it/a.jpg?width=1&amp;format=pjpg" } },
                      b: { status: "valid", s: { mp4: "https://preview.redd.it/b.mp4" } },
                    },
                  },
                },
              ],
            },
          },
        ],
      });

    await expect(
      getRedditDirectMediaUrls(
        "https://www.reddit.com/r/funny/comments/abc123/some_title/",
        fetchMock as any
      )
    ).resolves.toEqual([
      "https://preview.redd.it/a.jpg?width=1&format=pjpg",
      "https://preview.redd.it/b.mp4",
    ]);
  });

  it.each([
    "https://www.reddit.com/r/WaterfallDump/comments/1w6b4ql/comment/p7n3qnc/",
    "https://m.reddit.com/u/WaterfallDump/comments/1w6b4ql/title.with.dot/p7n3qnc/",
  ])("returns media from the linked reddit comment instead of the parent post: %s", async url => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        headers: {
          getSetCookie: () => ["loid=test123; Path=/; Domain=.reddit.com"],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            data: {
              children: [
                {
                  kind: "t3",
                  data: {
                    post_hint: "image",
                    url_overridden_by_dest: "https://i.redd.it/parent.jpeg",
                  },
                },
              ],
            },
          },
          {
            data: {
              children: [
                {
                  kind: "t1",
                  data: {
                    id: "p7n3qnc",
                    richtext_json: {
                      document: [
                        { e: "par", c: [{ e: "img", id: "second" }] },
                        { e: "par", c: [{ e: "img", id: "first" }] },
                      ],
                    },
                    media_metadata: {
                      first: {
                        status: "valid",
                        s: { u: "https://preview.redd.it/first.jpg?x=1&amp;y=2" },
                      },
                      second: { status: "valid", s: { u: "https://preview.redd.it/second.jpg" } },
                    },
                  },
                },
              ],
            },
          },
        ],
      });

    await expect(
      getRedditDirectMediaUrls(
        url,
        fetchMock as any
      )
    ).resolves.toEqual([
      "https://preview.redd.it/second.jpg",
      "https://preview.redd.it/first.jpg?x=1&y=2",
    ]);
  });

  it("does not return parent post media when a linked comment has no media", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        headers: {
          getSetCookie: () => ["loid=test123; Path=/; Domain=.reddit.com"],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            data: {
              children: [
                {
                  kind: "t3",
                  data: {
                    post_hint: "image",
                    url_overridden_by_dest: "https://i.redd.it/parent.jpeg",
                  },
                },
              ],
            },
          },
          {
            data: {
              children: [{ kind: "t1", data: { id: "p7n3qnc" } }],
            },
          },
        ],
      });

    await expect(
      getRedditDirectMediaUrls(
        "https://www.reddit.com/r/WaterfallDump/comments/1w6b4ql/post_title/p7n3qnc/",
        fetchMock as any
      )
    ).resolves.toEqual([]);
  });
});