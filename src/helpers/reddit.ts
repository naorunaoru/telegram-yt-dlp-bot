const REDDIT_SHARE_URL_RE = /^https?:\/\/(?:(?:www|old|m)\.)?reddit(?:media)?\.com\/(?:(?:r|u|user)\/[^/]+\/)?s\/[a-z0-9]+\/?(?:[?#].*)?$/i;
const REDDIT_POST_URL_RE = /^https?:\/\/(?:(?:www|old|m)\.)?reddit(?:media)?\.com\/(?:(?:r|u|user)\/[^/]+\/)?comments\/[a-z0-9]+(?:\/[^/?#]+)?\/?(?:[?#].*)?$/i;

export const isRedditShareUrl = (url: string): boolean => REDDIT_SHARE_URL_RE.test(url);

const REDDIT_BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

const stripTrackingParams = (url: string): string => {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
};

const trimToUndefined = (value?: string): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const getCookieHeader = (response: Response): string => {
  const setCookies = response.headers.getSetCookie?.() || [];
  return setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
};

const decodeHtmlEntities = (value: string): string => value.replace(/&amp;/g, "&");

export const getRedditFetchHeadersFromEnv = (
  env: Record<string, string | undefined> = process.env
): Record<string, string> | undefined => {
  const userAgent = trimToUndefined(env.GDL_REDDIT_USER_AGENT);
  return userAgent ? { "user-agent": userAgent } : undefined;
};

type RedditPostData = {
  post_hint?: string;
  url?: string;
  url_overridden_by_dest?: string;
  gallery_data?: {
    items?: { media_id?: string }[];
  };
  media_metadata?: Record<
    string,
    {
      status?: string;
      m?: string;
      s?: {
        u?: string;
        gif?: string;
        mp4?: string;
      };
    }
  >;
};

type RedditCommentData = Pick<RedditPostData, "media_metadata"> & {
  id?: string;
  name?: string;
  richtext_json?: unknown;
};

export const getRedditComment = (url: string): { prefix: string; postId: string; commentId: string } | undefined => {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || !/^(?:(?:www|old|m)\.)?reddit(?:media)?\.com$/.test(parsed.hostname) ||
        parsed.username || parsed.password || parsed.port) return;
    const match = /^(\/(?:(?:r|u|user)\/[^/]+\/)?)comments\/([a-z0-9]+)\/[^/]+\/([a-z0-9]+)\/?$/i.exec(parsed.pathname);
    if (match) return { prefix: match[1], postId: match[2], commentId: match[3] };
  } catch {
    return undefined;
  }
};

// Older entries may contain the parent post's media for a comment or share link.
export const redditMediaCacheKey = (url: string): string => {
  const comment = getRedditComment(url);
  if (comment) return `reddit-target:v2:comment:${comment.postId}:${comment.commentId}`;
  return isRedditShareUrl(url) ? `reddit-target:v2:${url}` : url;
};

const collectRichtextMediaIds = (value: unknown, ids: string[] = []): string[] => {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRichtextMediaIds(item, ids);
    }
    return ids;
  }

  if (!value || typeof value !== "object") {
    return ids;
  }

  const record = value as Record<string, unknown>;
  if (
    (record.e === "img" || record.e === "gif" || record.e === "video") &&
    typeof record.id === "string"
  ) {
    ids.push(record.id);
  }

  for (const child of Object.values(record)) {
    collectRichtextMediaIds(child, ids);
  }
  return ids;
};

const getMediaMetadataUrls = (
  mediaMetadata: RedditPostData["media_metadata"],
  preferredIds: string[] = []
): string[] => {
  if (!mediaMetadata) {
    return [];
  }

  const orderedIds = Array.from(new Set([...preferredIds, ...Object.keys(mediaMetadata)]));

  return orderedIds
    .map((id) => mediaMetadata[id])
    .filter((item) => Boolean(item && typeof item === "object" && item.status === "valid"))
    .map((item) => item.s?.u || item.s?.gif || item.s?.mp4)
    .filter((item): item is string => Boolean(item))
    .map(decodeHtmlEntities);
};

const findRedditComment = (value: unknown, commentId: string): RedditCommentData | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const result = findRedditComment(item, commentId);
      if (result) {
        return result;
      }
    }
    return undefined;
  }

  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const comment = record.data as Record<string, unknown> | undefined;
  if (
    record.kind === "t1" &&
    comment &&
    (comment.id === commentId || comment.name === `t1_${commentId}`)
  ) {
    return comment as RedditCommentData;
  }

  for (const child of Object.values(record)) {
    const result = findRedditComment(child, commentId);
    if (result) {
      return result;
    }
  }
  return undefined;
};

const isFirstPartyReddit = (url: URL): boolean =>
  url.protocol === "https:" && /^(?:(?:www|old|m)\.)?reddit(?:media)?\.com$/.test(url.hostname) &&
  !url.username && !url.password && !url.port;

/** Resolve only first-party redirects; stop as soon as Reddit reveals the permalink. */
export const resolveRedditShareUrl = async (
  url: string,
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env
): Promise<string> => {
  if (!isRedditShareUrl(url)) return url;

  const original = new URL(url);
  original.protocol = "https:";
  if (!isFirstPartyReddit(original)) return url;
  const alternate = new URL(original);
  alternate.hostname = original.hostname === "old.reddit.com" ? "www.reddit.com" : "old.reddit.com";
  const headers = getRedditFetchHeadersFromEnv(env);
  const visited = new Set<string>();

  for (const candidate of [original, alternate]) {
    const signal = AbortSignal.timeout(3_000);
    try {
      let current = candidate;
      for (let hop = 0; hop < 3 && !visited.has(current.href); hop++) {
        visited.add(current.href);
        const response = await fetchImpl(current.href, { redirect: "manual", signal, ...(headers ? { headers } : {}) });
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
        const next = new URL(location, current);
        if (!isFirstPartyReddit(next)) break;
        if (getRedditComment(next.href) || REDDIT_POST_URL_RE.test(next.href)) return stripTrackingParams(next.href);
        const gallery = /^\/gallery\/([a-z0-9]+)\/?$/i.exec(next.pathname);
        if (gallery) return `https://www.reddit.com/comments/${gallery[1]}/`;
        current = next;
      }
    } catch {
      // Try the other first-party host before treating the share as unresolved.
    }
  }
  return url;
};

/**
 * Fetch direct Reddit-hosted media URLs for public image/gallery posts.
 * Uses the same anonymous-session trick as newer yt-dlp: first obtain a loid
 * cookie from old.reddit.com, then request the post JSON with a browser-like UA.
 */
export const getRedditDirectMediaUrls = async (
  url: string,
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
  options: { alreadyResolved?: boolean } = {}
): Promise<string[]> => {
  const canonicalUrl = options.alreadyResolved ? url : await resolveRedditShareUrl(url, fetchImpl, env);
  const commentTarget = getRedditComment(canonicalUrl);
  if (!commentTarget && !REDDIT_POST_URL_RE.test(canonicalUrl)) {
    return [];
  }

  try {
    const sessionResponse = await fetchImpl("https://old.reddit.com/", {
      headers: {
        "user-agent": REDDIT_BROWSER_UA,
      },
    });

    const cookieHeader = getCookieHeader(sessionResponse);
    if (!cookieHeader) {
      return [];
    }

    const parsed = new URL(commentTarget
      ? `https://www.reddit.com/comments/${commentTarget.postId}/comment/${commentTarget.commentId}/`
      : canonicalUrl);
    parsed.search = "";
    parsed.hash = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") + "/.json";

    const jsonResponse = await fetchImpl(parsed.toString(), {
      headers: {
        "user-agent": REDDIT_BROWSER_UA,
        cookie: cookieHeader,
      },
    });

    if (!jsonResponse.ok) {
      return [];
    }

    const data = (await jsonResponse.json()) as any[];

    const commentId = commentTarget?.commentId;
    if (commentId) {
      const comment = findRedditComment(data, commentId);
      if (!comment) {
        return [];
      }

      return getMediaMetadataUrls(
        comment.media_metadata,
        collectRichtextMediaIds(comment.richtext_json)
      );
    }

    const post = data?.[0]?.data?.children?.[0]?.data as RedditPostData | undefined;
    if (!post) {
      return [];
    }

    if (post.post_hint === "image") {
      const directUrl = post.url_overridden_by_dest || post.url;
      return directUrl ? [directUrl] : [];
    }

    if (post.gallery_data?.items?.length && post.media_metadata) {
      const urls = getMediaMetadataUrls(
        post.media_metadata,
        post.gallery_data.items
          .map((item) => item.media_id)
          .filter((item): item is string => Boolean(item))
      );

      if (urls.length > 0) {
        return urls;
      }
    }
  } catch {
    // Best-effort Reddit shortcut only; normal extractor flow can still run.
  }

  return [];
};