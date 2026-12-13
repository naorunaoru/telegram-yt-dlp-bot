import { describe, it, expect, beforeEach } from "vitest";
import { patterns } from "../patterns.js";

// Helper: find first pattern that matches a URL
const findMatch = (url: string) => {
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(url)) return pattern;
  }
  return null;
};

// Helper: check no pattern matches
const expectNoMatch = (url: string) => {
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    expect(pattern.regex.test(url), `Should not match: ${url}`).toBe(false);
  }
};

// Helper: extract all matched URLs from text
const findAllMatches = (text: string) => {
  const matches: { url: string; pattern: (typeof patterns)[0] }[] = [];
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    const regexMatches = text.matchAll(pattern.regex);
    for (const match of regexMatches) {
      matches.push({ url: match[0], pattern });
    }
  }
  return matches;
};

beforeEach(() => {
  // Reset all regex lastIndex before each test
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
  }
});

it("preserves the Reddit comment ID and drops tracking parameters", () => {
  const url = "https://www.reddit.com/r/youll_be_banned/comments/1y1mcuu/comment/19syb90anb7r7";
  expect(findAllMatches(`${url}/?context=3`).map(match => match.url)).toEqual([url + "/"]);
  const dotted = 'https://m.reddit.com/u/person/comments/abc123/title.with.dot/def456/';
  expect(findAllMatches(`${dotted}?context=3`).map(match => match.url)).toEqual([dotted]);
  const alias = dotted.replace('m.reddit.com', 'www.redditmedia.com');
  expect(findAllMatches(alias).map(match => match.url)).toEqual([alias]);
  expect(findAllMatches(`See ${dotted.slice(0, -1)}.`).map(match => match.url)).toEqual([dotted.slice(0, -1)]);
});

describe("TikTok patterns", () => {
  it("matches standard video URLs", () => {
    expect(findMatch("https://www.tiktok.com/@user/video/1234567890")).not.toBeNull();
  });

  it("matches short URLs (vm.tiktok.com)", () => {
    expect(findMatch("https://vm.tiktok.com/ZMhAbCdEf/")).not.toBeNull();
  });

  it("matches short URLs (vt.tiktok.com)", () => {
    expect(findMatch("https://vt.tiktok.com/ZMhAbCdEf/")).not.toBeNull();
  });

  it("matches embed URLs", () => {
    expect(findMatch("https://www.tiktok.com/embed/1234567890")).not.toBeNull();
  });

  it("matches /t/ short URLs", () => {
    expect(findMatch("https://www.tiktok.com/t/ZMhAbCdEf/")).not.toBeNull();
  });
});

describe("Instagram patterns", () => {
  it.each([
    ["https://www.instagram.com/share/BAaCca9zVD", "https://www.instagram.com/share/BAaCca9zVD"],
    ["https://instagram.com/share/reel/BAaCca9zVD/?igsh=abc", "https://instagram.com/share/reel/BAaCca9zVD"],
    ["https://www.instagram.com/share/p/BAaCca9zVD/", "https://www.instagram.com/share/p/BAaCca9zVD"],
  ])("extracts Instagram share URL from %s", (url, expected) => {
    const matches = findAllMatches(`Watch this (${url})`);
    expect(matches).toEqual([{ url: expected, pattern: findMatch("https://www.instagram.com/reel/AbCdEfGhIjK/") }]);
  });

  it.each(["/", "?igsh=abc", "/?igsh=abc", "#fragment", ".", "/)"])(
    "extracts a bare Instagram share ID before %s",
    (suffix) => {
      const share = "https://www.instagram.com/share/BAaCca9zVD";
      expect(findAllMatches(`Watch ${share}${suffix}`).map(({ url }) => url)).toEqual([share]);
    }
  );

  it("does not truncate a longer path to a bare Instagram share URL", () => {
    expectNoMatch("https://www.instagram.com/share/BAaCca9zVD/extra");
    expectNoMatch("https://www.instagram.com/share/BAaCca9zVD.extra");
    expectNoMatch("https://www.instagram.com/share/BAaCca9zVD/(extra)");
  });

  it("does not match an empty Instagram share path", () => {
    expectNoMatch("https://www.instagram.com/share/");
    expectNoMatch("https://www.instagram.com/share/reel/");
  });

  it("matches post URLs", () => {
    expect(findMatch("https://www.instagram.com/p/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches reel URLs (mobile, singular)", () => {
    expect(findMatch("https://www.instagram.com/reel/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches reels URLs (desktop, plural)", () => {
    expect(findMatch("https://www.instagram.com/reels/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches TV URLs", () => {
    expect(findMatch("https://www.instagram.com/tv/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches ddinstagram.com proxy URLs", () => {
    expect(findMatch("https://ddinstagram.com/reel/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches URLs with username prefix", () => {
    expect(findMatch("https://www.instagram.com/someuser/reel/AbCdEfGhIjK/")).not.toBeNull();
  });

  it("matches story URLs", () => {
    expect(findMatch("https://www.instagram.com/stories/username/1234567890/")).not.toBeNull();
  });
});

describe("YouTube Shorts patterns", () => {
  it("matches shorts URLs", () => {
    expect(findMatch("https://www.youtube.com/shorts/AbCdEfGhIjK")).not.toBeNull();
  });

  it("matches shorts URLs without www", () => {
    expect(findMatch("https://youtube.com/shorts/AbCdEfGhIjK")).not.toBeNull();
  });
});

describe("YouTube patterns", () => {
  it("matches standard watch URLs", () => {
    expect(findMatch("https://www.youtube.com/watch?v=GlPgikR8PJ4")).not.toBeNull();
  });

  it("matches short youtu.be URLs", () => {
    expect(findMatch("https://youtu.be/GlPgikR8PJ4")).not.toBeNull();
  });

  it("matches mobile URLs", () => {
    expect(findMatch("https://m.youtube.com/watch?v=GlPgikR8PJ4")).not.toBeNull();
  });

  it("matches embed URLs", () => {
    expect(findMatch("https://www.youtube.com/embed/GlPgikR8PJ4")).not.toBeNull();
  });

  it("matches URLs with extra query params", () => {
    expect(findMatch("https://www.youtube.com/watch?v=GlPgikR8PJ4&t=120")).not.toBeNull();
  });

  it("matches URLs with v param not first", () => {
    expect(findMatch("https://www.youtube.com/watch?feature=share&v=GlPgikR8PJ4")).not.toBeNull();
  });

  it("does not match channel URLs", () => {
    expectNoMatch("https://www.youtube.com/channel/UCxxxxxxx");
  });

  it("does not match playlist URLs without video", () => {
    expectNoMatch("https://www.youtube.com/playlist?list=PLxxxxxxx");
  });
});

describe("Bilibili patterns", () => {
  it("matches BV video URLs", () => {
    expect(findMatch("https://www.bilibili.com/video/BV1xx411c7mD/")).not.toBeNull();
  });

  it("matches localized video URLs with query parameters", () => {
    expect(
      findMatch(
        "https://www.bilibili.com/en/video/BV1KMHQ6LEsr/?trackid=web_pegasus_0.router-web-pegasus-2479516-sm4rx.1792623678612.369&spm_id_from=333.1007.tianma.2-1-6.click"
      )
    ).not.toBeNull();
  });

  it("matches extended locale variants like zh-cn and pt_BR", () => {
    expect(findMatch("https://www.bilibili.com/zh-cn/video/BV1xx411c7mD/")).not.toBeNull();
    expect(findMatch("https://www.bilibili.com/pt_BR/video/BV1xx411c7mD/")).not.toBeNull();
  });

  it("matches av video URLs", () => {
    expect(findMatch("https://bilibili.com/video/av170001")).not.toBeNull();
  });

  it("matches b23 short URLs", () => {
    expect(findMatch("https://b23.tv/AbCdEf")).not.toBeNull();
  });

  it("extracts only the Bilibili URL when followed by text or another URL", () => {
    const text = "https://www.bilibili.com/video/BV1xx411c7mD/?p=2 and https://b23.tv/AbCdEf?share=1 done";
    expect(findAllMatches(text).map(({ url }) => url)).toEqual([
      "https://www.bilibili.com/video/BV1xx411c7mD/?p=2",
      "https://b23.tv/AbCdEf?share=1",
    ]);
  });

  it("does not match Bilibili non-video pages", () => {
    expectNoMatch("https://www.bilibili.com/");
  });

  it("filters Bilibili formats by filesize_approx, never bare filesize", () => {
    const pattern = findMatch("https://www.bilibili.com/video/BV1xx411c7mD/");
    const flags = pattern?.flags ?? [];
    const formatFlag = flags[flags.indexOf("-f") + 1] ?? "";

    // Bilibili only reports filesize_approx and has no combined formats, so a
    // bare `filesize` filter selects nothing and the download fails.
    expect(formatFlag).toContain("filesize_approx<30M");
    expect(formatFlag).not.toContain("[filesize<");
  });
});

describe("Reddit patterns", () => {
  it("matches standard post URLs", () => {
    expect(findMatch("https://www.reddit.com/r/funny/comments/abc123/some_title")).not.toBeNull();
  });

  it("matches share URLs", () => {
    expect(findMatch("https://www.reddit.com/r/funny/s/AbCdEfGhIj")).not.toBeNull();
  });

  it("matches old.reddit.com URLs", () => {
    expect(findMatch("https://old.reddit.com/r/funny/comments/abc123/some_title")).not.toBeNull();
  });

  it("matches user post URLs", () => {
    expect(findMatch("https://www.reddit.com/user/someone/comments/abc123/some_title")).not.toBeNull();
  });

  it("matches redditmedia.com URLs", () => {
    expect(findMatch("https://www.redditmedia.com/r/funny/comments/abc123/some_title")).not.toBeNull();
  });
});

describe("Twitter/X patterns", () => {
  it("matches twitter.com URLs", () => {
    expect(findMatch("https://twitter.com/user/status/1234567890")).not.toBeNull();
  });

  it("matches x.com URLs", () => {
    expect(findMatch("https://x.com/user/status/1234567890")).not.toBeNull();
  });

  it("matches fixupx.com URLs", () => {
    expect(
      findMatch("https://fixupx.com/Wild_SPb/status/2099587669063823614")
    ).not.toBeNull();
  });

  it("matches www.fixupx.com URLs", () => {
    expect(findMatch("https://www.fixupx.com/user/status/1234567890")).not.toBeNull();
  });

  it("does not match fixupx lookalike hostnames", () => {
    expectNoMatch("https://fixupx.com.evil.example/user/status/1234567890");
  });

  it("does not match profile URLs", () => {
    expectNoMatch("https://twitter.com/user");
  });
});

describe("Multiple URLs in one message", () => {
  it("finds multiple URLs from different platforms", () => {
    const text = "Check these out: https://www.youtube.com/watch?v=GlPgikR8PJ4 and https://x.com/user/status/1234567890";
    const matches = findAllMatches(text);
    expect(matches.length).toBe(2);
  });

  it("finds multiple URLs from the same platform", () => {
    const text = "https://www.youtube.com/watch?v=GlPgikR8PJ4 https://youtu.be/AbCdEfGhIjK";
    const matches = findAllMatches(text);
    expect(matches.length).toBe(2);
  });
});

describe("Pattern formatMetadata", () => {
  it("formats metadata with title", () => {
    const pattern = patterns[0]; // tiktok
    const result = pattern.formatMetadata?.({ title: "Cool video" }, "https://example.com");
    expect(result).toBe("Cool video\n\nhttps://example.com");
  });

  it("returns undefined when no title", () => {
    const pattern = patterns[0];
    const result = pattern.formatMetadata?.({}, "https://example.com");
    expect(result).toBeUndefined();
  });
});
