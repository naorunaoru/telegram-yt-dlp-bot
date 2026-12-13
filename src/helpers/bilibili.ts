const VIDEO_PATH = /^\/(?:[a-z]{2}(?:[_-][a-z0-9]+)?\/)?video\/(?:BV\w+|av\d+)\/?$/i;
const SHARE_PATH = /^\/[\w-]+\/?$/;
const VIDEO_HOSTS = new Set(["bilibili.com", "www.bilibili.com", "m.bilibili.com"]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

const parseUrl = (value: string): URL | undefined => {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.port) return url;
  } catch { /* not a URL */ }
};

export const isBilibiliShortUrl = (value: string): boolean => {
  const url = parseUrl(value);
  return !!url && url.hostname === "b23.tv" && SHARE_PATH.test(url.pathname);
};

export const isBilibiliVideoUrl = (value: string): boolean => {
  const url = parseUrl(value);
  return !!url && VIDEO_HOSTS.has(url.hostname) && VIDEO_PATH.test(url.pathname);
};

/** Resolve a bounded chain of first-party HTTPS redirects without fetching the video page. */
export const resolveBilibiliShortUrl = async (
  value: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> => {
  if (!isBilibiliShortUrl(value)) return value;
  let current = new URL(value);
  current.protocol = "https:";
  current.hash = "";
  const signal = AbortSignal.timeout(5_000);
  const visited = new Set<string>();

  try {
    for (let hop = 0; hop < 3 && !visited.has(current.href); hop++) {
      visited.add(current.href);
      const response = await fetchImpl(current.href, {
        redirect: "manual", signal, headers: { "user-agent": BROWSER_UA },
      });
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!REDIRECT_STATUS.has(response.status) || !location) break;
      const next = new URL(location, current);
      if (next.protocol !== "https:" || next.username || next.password || next.port ||
          !(next.hostname === "b23.tv" || VIDEO_HOSTS.has(next.hostname))) break;
      if (isBilibiliVideoUrl(next.href)) {
        // yt-dlp's extractor uses the desktop host. Keep only the video part selector.
        if (next.hostname === "m.bilibili.com") next.hostname = "www.bilibili.com";
        const part = next.searchParams.get("p");
        next.search = "";
        if (part && /^\d+$/.test(part)) next.searchParams.set("p", part);
        next.hash = "";
        return next.href;
      }
      next.hash = "";
      current = next;
    }
  } catch { /* unavailable or timed out */ }
  return value;
};
