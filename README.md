# Telegram media grabber bot

Telegram bot that tries `gallery-dl` first and falls back to `yt-dlp` for media
links. For X/Twitter posts that both native extractors cannot see, it makes one
last metadata request to FxTwitter and downloads only returned `twimg.com`
media URLs. Set `FXTWITTER_FALLBACK_ENABLED=false` to disable this fallback.

For Reddit posts and share links, the bot normally tries both native extractors
before vxreddit. If gallery-dl explicitly reports a Reddit network-security block
or authentication requirement, vxreddit is tried immediately instead of waiting
for another native attempt. If vxreddit fails, yt-dlp still gets its chance; the
provider is never attempted twice for the same URL. Transient errors keep the
normal downloader order and retry behavior. The fallback requests a legacy embed
from `vxreddit.com` and downloads the returned images,
galleries (up to 10 items), or playable video. Video/audio muxing uses vxreddit's
proxy. Requests to the service and media hosts do not send account cookies.
Only approved HTTPS Reddit media hosts and the verified vxreddit video renderer
are accepted; redirects are revalidated and downloads respect Telegram size limits.
Set `VXREDDIT_FALLBACK_ENABLED=false` to disable this fallback. Successful rescues
appear as **vxReddit** in backend analytics and recent activity. Service failures
remain best-effort; they do not guarantee access to private or removed posts.

Video links from Bilibili (`bilibili.com/video/BV...`, `av...`, localized paths
such as `bilibili.com/ru/video/BV...`, and `b23.tv`) use yt-dlp. Short links are
resolved through first-party HTTPS redirects with a shared five-second deadline.
If the redirect cannot be verified, use the full video URL.

## Download commands

- `/gif <url>` sends the first convertible video as a silent Telegram animation
  (H.264 MP4), which you can save to your GIFs.
- `/audio <url>` sends the first available audio track as an M4A in Telegram’s
  audio player.

Both commands take one supported link. Pasting a link without a command still
uses the regular download behavior. The bot uses FFmpeg for conversion; it is
included in the Docker image. Conversion commands require the size-limited
tmpfs at `/run/downloader-conversions` from `docker-compose.yml`. In a custom
deployment, mount that path with a capacity of at most 384 MiB. The mount is
cleared when the container stops.

## Bilibili extractor plugin

The Docker image installs a yt-dlp plugin for localized Bilibili paths. It also
retries a canonical video through the English locale when the canonical page
contains only a JavaScript redirect. Bilibili uses estimated file sizes for
format selection and applies conservative download throttling to reduce CDN errors.

## Logging

Set `LOG_LEVEL` in the bot's `.env` or container environment:

- `info` (default): startup messages, downloader version changes, warnings and errors.
- `warn`: warnings and errors only.
- `error`: errors only.
- `verbose`: full diagnostics, including per-URL processing, cache activity,
  fallback attempts, raw downloader output and updater progress. These logs
  can contain URLs, metadata and Telegram IDs; enable only when troubleshooting.

An unset or unrecognized value uses `info`. The level does not change Telegram
replies (`VERBOSE_GROUPS`) or the admin dashboard's stored analytics. For Docker,
recreate the container after changing its environment. Errors emitted directly
by the runtime or container tools can still appear.

## Anonymous Instagram downloads

The Docker image and downloader updater install `yt-dlp[default,curl-cffi]`.
This enables browser impersonation, which yt-dlp's Instagram extractor selects
automatically for anonymous requests. No global `--impersonate` flag is needed.
Verify availability with `yt-dlp --list-impersonate-targets`.

Keep cookie settings unset to avoid making requests with a personal account.
Logged-in cookies can expose that account to challenges or bans. Anonymous
access remains subject to Instagram's restrictions and rate limits; this does
not guarantee access to photo carousels, private posts, or age-gated media.

## Reddit and Instagram authentication

Reddit and Instagram often reject anonymous downloader traffic. For Docker
deployments, export browser cookies in Netscape `cookies.txt` format, mount the
file read-only, and point the bot at the in-container path:

```env
DOWNLOADER_COOKIES_FILE=/run/secrets/downloader-cookies.txt
```

```yaml
volumes:
  - ./secrets/downloader-cookies.txt:/run/secrets/downloader-cookies.txt:ro
```

`DOWNLOADER_COOKIES_FILE` is passed to both `yt-dlp` and `gallery-dl`. If a
single file is not what you want, use service-specific files instead:

```env
INSTAGRAM_COOKIES_FILE=/run/secrets/instagram-cookies.txt
REDDIT_COOKIES_FILE=/run/secrets/reddit-cookies.txt
```

`INSTAGRAM_COOKIES_FILE` is passed to `yt-dlp` for Instagram URLs and to
`gallery-dl` as `extractor.instagram.cookies`, so both downloaders use the same
Instagram session. Per-tool overrides are still available when needed:

```env
YTDLP_COOKIES_FILE=/run/secrets/ytdlp-cookies.txt
GDL_COOKIES_FILE=/run/secrets/gallery-cookies.txt
```

At container startup, configured cookie files are copied to `/tmp` before the
bot starts. This keeps mounted secrets read-only while still letting downloaders
refresh their in-memory cookie jar and save updates on exit.

For local non-Docker runs, `YTDLP_COOKIES_FROM_BROWSER` is also supported, for
example:

```env
YTDLP_COOKIES_FROM_BROWSER=firefox:default-release
```

For Reddit, `gallery-dl` can also use OAuth:

```env
GDL_REDDIT_API=oauth
GDL_REDDIT_REFRESH_TOKEN=...
GDL_REDDIT_USER_AGENT=Python:media-grabber-bot:v1.0 (by /u/your_user)
```

The same `GDL_REDDIT_USER_AGENT` is used when the bot resolves Reddit `/s/...`
share links before handing them to the downloaders.
