import { Telegraf, Context, NarrowedContext } from "telegraf";
import { Message, Update } from "telegraf/types";
import { execYtDlp } from "./ytdlp";
import { execGalleryDl } from "./gallerydl";
import dotenv from "dotenv";
import { message } from "telegraf/filters";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { convertRequestedAnimations, convertRequestedMedia } from "./helpers/requested-media";
import { CommandInputBudget, COMMAND_MAX_GIF_ITEMS, COMMAND_MAX_FILE_SIZE, createCommandTempDir } from "./helpers/command-input";
import { isBilibiliShortUrl, isBilibiliVideoUrl, resolveBilibiliShortUrl } from "./helpers/bilibili";

import { logger } from "./helpers/logger";
import { patterns } from "./patterns";
import { truncateWithEllipsis } from "./helpers/text";
import { getGalleryDlCliOptionsFromEnv } from "./helpers/gallerydl";
import { getYtDlpCliOptionsFromEnv } from "./helpers/ytdlp-options";
import { getRedditComment, getRedditDirectMediaUrls, isRedditShareUrl, redditMediaCacheKey, resolveRedditShareUrl } from "./helpers/reddit";
import { explainDownloadFailure, isDefinitiveRedditBlock } from "./helpers/downloader-errors";
import { reactSadOnFailure } from "./helpers/reactions";
import { getFxTwitterFallback, isFxTwitterUrl } from "./helpers/fxtwitter";
import { getXOEmbedText } from "./helpers/x-oembed";
import { DownloadTrace } from "./helpers/download-attribution";
import { isTelegramServerError, withTelegramRetry } from "./helpers/telegram-retry";
import { getVxRedditFallback, downloadVxRedditMedia, isVxRedditSupported } from "./helpers/vxreddit";
import { RequestedMediaError, VideoMetadata } from "./types";
import {
  initCache,
  getCachedMedia,
  setCachedMedia,
  invalidateCachedFile,
  updateCachedCaption,
  CachedFile,
  CachedEntry,
} from "./cache";
import { initAnalytics, logEvent, trackChat } from "./analytics";
import { startServer } from "./server";

dotenv.config();

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const VERBOSE_GROUPS = process.env.VERBOSE_GROUPS === "true";
const TEMP_DIR = "./temp";
const MAX_MEDIA_GROUP = 10;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// Cache configuration
const CACHE_DB_PATH = process.env.CACHE_DB_PATH || "./data/cache.db";
const CACHE_MAX_ENTRIES = parseInt(process.env.CACHE_MAX_ENTRIES || "100000", 10);
const CACHE_EVICT_WRITES = parseInt(process.env.CACHE_EVICT_WRITES || "100", 10);

// Admin dashboard configuration
const ADMIN_PORT = parseInt(process.env.ADMIN_PORT || "49152", 10);
const ADMIN_URL = process.env.ADMIN_URL;

// Telegram file size limits
const MAX_PHOTO_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_VIDEO_SIZE = 50 * 1024 * 1024; // 50MB

// Image extensions for photo vs video detection (excluding .gif - handled separately)
const IMAGE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".bmp",
]);

// VAAPI device for hardware-accelerated encoding
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || "/dev/dri/renderD128";

if (!TOKEN) {
  logger.error(
    "Telegram bot token is not provided. Please set TELEGRAM_BOT_TOKEN in your environment variables."
  );
  process.exit(1);
}

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR);
}

const formatLog = (ctx: Context, text?: string) => {
  const userId = ctx.from?.id;
  const chatId = ctx.chat?.id;
  return `[User: ${userId}, Chat: ${chatId}] ${text ? text : ""}`;
};

const isPrivateChat = (ctx: Context): boolean => {
  return ctx.chat?.type === "private";
};

const isVerbose = (ctx: Context): boolean => {
  return isPrivateChat(ctx) || VERBOSE_GROUPS;
};

/**
 * Extract domain from a URL for analytics
 */
const extractDomain = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "unknown";
  }
};

/**
 * Get chat title for analytics logging
 */
const getChatTitle = (ctx: Context): string => {
  const chat = ctx.chat as any;
  return chat?.title || chat?.first_name || String(chat?.id || "unknown");
};

/**
 * Track chat activity for analytics
 */
const trackChatActivity = (ctx: Context): void => {
  try {
    if (ctx.chat) {
      trackChat({
        chat_id: ctx.chat.id,
        chat_title: getChatTitle(ctx),
        chat_type: ctx.chat.type,
      });
    }
  } catch (err) {
    // Non-critical, don't break message processing
  }
};

const bot = new Telegraf(TOKEN);

interface MediaFile {
  path: string;
  type: "photo" | "video" | "animation" | "audio";
  size: number;
  order?: number; // For gallery-dl: num field from metadata
  width?: number;  // Video dimensions for Telegram
  height?: number;
  thumbnailPath?: string; // Extracted thumbnail for Telegram
}

interface DownloadResult {
  files: MediaFile[];
  metadata: VideoMetadata;
  partialSuccess?: boolean;
  verifiedBeforeRecovery?: boolean;
  caption?: string;
}

interface VideoDownloadResult {
  path: string;
  metadata: VideoMetadata;
  playlistFiles?: Array<{ path: string; metadata: VideoMetadata }>;
  partialSuccess?: boolean;
}

/**
 * Determine if a file is a photo or video based on extension
 */
const getMediaType = (filePath: string): "photo" | "video" => {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) ? "photo" : "video";
};

/**
 * Create a unique temp directory for a download request
 */
const createTempDir = (): string => {
  const dirName = `dl-${Date.now()}-${Math.random().toString(36).substring(7)}`;
  const dirPath = path.join(TEMP_DIR, dirName);
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
};

/**
 * Clean up a temp directory and all its contents
 */
const cleanupTempDir = (dirPath: string) => {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch (err) {
    logger.error(`Error cleaning up temp dir ${dirPath}: ${err}`);
  }
};

/**
 * Check if a file is a GIF
 */
const isGifFile = (filePath: string): boolean => {
  return path.extname(filePath).toLowerCase() === ".gif";
};

/**
 * Convert a GIF file to MP4 video using ffmpeg
 * Uses VAAPI hardware acceleration if available, falls back to software encoding
 */
const convertGifToVideo = async (gifPath: string): Promise<string> => {
  const outputPath = gifPath.replace(/\.gif$/i, ".mp4");
  
  // Check if VAAPI device exists
  const useVaapi = fs.existsSync(VAAPI_DEVICE);
  
  return new Promise((resolve, reject) => {
    let ffmpegArgs: string[];
    
    if (useVaapi) {
      // Hardware-accelerated encoding with VAAPI
      // Scale to even dimensions (required by H.264) before hwupload
      ffmpegArgs = [
        "-i", gifPath,
        "-vaapi_device", VAAPI_DEVICE,
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=nv12,hwupload",
        "-c:v", "h264_vaapi",
        "-y", // Overwrite output
        outputPath,
      ];
    } else {
      // Software encoding fallback
      // Scale to even dimensions (required by H.264)
      ffmpegArgs = [
        "-i", gifPath,
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v", "libx264",
        "-preset", "fast",
        "-crf", "23",
        "-pix_fmt", "yuv420p",
        "-y", // Overwrite output
        outputPath,
      ];
    }
    
    logger.verbose(`Converting GIF to MP4 (${useVaapi ? "VAAPI" : "software"}): ${gifPath}`);
    
    const ffmpeg = spawn("ffmpeg", ffmpegArgs);
    let stderr = "";
    
    ffmpeg.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    
    ffmpeg.on("close", (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        logger.verbose(`GIF converted successfully: ${outputPath}`);
        resolve(outputPath);
      } else {
        logger.verbose(`ffmpeg failed with code ${code}: ${stderr}`);
        reject(new Error(`GIF conversion failed: ${stderr.slice(-200)}`));
      }
    });
    
    ffmpeg.on("error", (err) => {
      reject(new Error(`ffmpeg spawn error: ${err.message}`));
    });
  });
};

/**
 * Process media files: convert GIFs to MP4 and fill in missing video dimensions
 * Returns updated file list with converted paths and types
 */
const processMediaFiles = async (files: MediaFile[]): Promise<MediaFile[]> => {
  const processedFiles: MediaFile[] = [];
  
  for (const file of files) {
    let processedFile = { ...file };
    
    // Convert GIFs to MP4
    if (isGifFile(file.path)) {
      try {
        const mp4Path = await convertGifToVideo(file.path);
        const stats = fs.statSync(mp4Path);
        processedFile = {
          ...processedFile,
          path: mp4Path,
          type: "video",
          size: stats.size,
        };
      } catch (err) {
        logger.warn("GIF conversion failed; using original file.");
        logger.verbose(`Failed to convert GIF, using original: ${err}`);
        // Fall back to original file (will be sent as static image)
      }
    }
    
    // Fill in missing dimensions for videos using ffprobe
    if (processedFile.type === "video" && (!processedFile.width || !processedFile.height)) {
      const dimensions = await getVideoDimensions(processedFile.path);
      if (dimensions) {
        processedFile.width = dimensions.width;
        processedFile.height = dimensions.height;
      }
    }
    
    // Extract thumbnail for videos
    if (processedFile.type === "video") {
      const thumbnailPath = await extractThumbnail(processedFile.path);
      if (thumbnailPath) {
        processedFile.thumbnailPath = thumbnailPath;
      }
    }
    
    processedFiles.push(processedFile);
  }
  
  return processedFiles;
};

/**
 * Get video dimensions using ffprobe
 * Returns { width, height } or undefined if unable to determine
 */
const getVideoDimensions = (
  filePath: string
): Promise<{ width: number; height: number } | undefined> => {
  return new Promise((resolve) => {
    const ffprobe = spawn("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-of", "json",
      filePath,
    ]);

    let stdout = "";
    ffprobe.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    ffprobe.on("close", (code) => {
      if (code !== 0) {
        resolve(undefined);
        return;
      }
      try {
        const data = JSON.parse(stdout);
        const stream = data.streams?.[0];
        if (stream?.width && stream?.height) {
          resolve({ width: stream.width, height: stream.height });
        } else {
          resolve(undefined);
        }
      } catch {
        resolve(undefined);
      }
    });

    ffprobe.on("error", () => {
      resolve(undefined);
    });
  });
};

/**
 * Extract thumbnail from video using ffmpeg
 * Returns path to thumbnail or undefined if extraction fails
 */
const extractThumbnail = (videoPath: string): Promise<string | undefined> => {
  return new Promise((resolve) => {
    const thumbnailPath = videoPath.replace(/\.[^.]+$/, "_thumb.jpg");
    
    const ffmpeg = spawn("ffmpeg", [
      "-y",
      "-i", videoPath,
      "-ss", "00:00:01",  // Seek to 1 second
      "-vframes", "1",
      "-vf", "scale=320:-1",  // 320px wide, maintain aspect ratio
      "-q:v", "5",  // Quality (2-31, lower is better)
      thumbnailPath,
    ]);

    ffmpeg.on("close", (code) => {
      if (code === 0 && fs.existsSync(thumbnailPath)) {
        resolve(thumbnailPath);
      } else {
        resolve(undefined);
      }
    });

    ffmpeg.on("error", () => {
      resolve(undefined);
    });
  });
};

/**
 * Filter files by Telegram size limits
 * Returns files that are within limits and logs warnings for oversized files
 */
const filterByTelegramLimits = (
  files: MediaFile[],
  ctx: Context
): MediaFile[] => {
  return files.filter((file) => {
    const maxSize = file.type === "photo" ? MAX_PHOTO_SIZE : MAX_VIDEO_SIZE;
    if (file.size > maxSize) {
      const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
      const limitMB = (maxSize / (1024 * 1024)).toFixed(0);
      logger.verbose(
        formatLog(
          ctx,
          `Skipping ${file.path}: ${sizeMB}MB exceeds Telegram ${file.type} limit of ${limitMB}MB`
        )
      );
      return false;
    }
    return true;
  });
};

/**
 * Metadata fields from gallery-dl that we use for captions
 */
interface GalleryDlMetadata {
  title?: string;
  description?: string;
  content?: string; // Twitter tweet text
  caption?: string; // Instagram
  num?: number; // File ordering within a post
  [key: string]: any;
}

/**
 * Extract caption text from gallery-dl metadata
 * Different sites use different field names
 */
const extractCaption = (metadata: GalleryDlMetadata): string | undefined => {
  // Try common caption fields in order of preference
  const captionText = metadata.content || metadata.description || metadata.caption || metadata.title;
  
  // Only return non-empty strings
  if (captionText && typeof captionText === 'string' && captionText.trim()) {
    return captionText.trim();
  }
  return undefined;
};

/**
 * Download using gallery-dl
 * Returns files and metadata, or throws on complete failure
 */
const downloadWithGalleryDl = async (
  ctx: Context,
  url: string,
  tempDir: string,
  budget?: CommandInputBudget,
): Promise<DownloadResult> => {
  return new Promise((resolve, reject) => {
    logger.verbose(formatLog(ctx, `Attempting gallery-dl for URL: ${url}`));

    // Track files with their metadata
    interface FileWithMeta {
      path: string;
      metadata?: GalleryDlMetadata;
    }
    const filesWithMeta: FileWithMeta[] = [];
    let stderrOutput: string[] = [];
    let hadError = false;
    let pendingMetadata: GalleryDlMetadata | undefined;

    // Use config file for settings, just set output directory
    // --Print (capital P) = download AND print, after: = print after file is saved
    // --write-metadata writes .json files alongside downloads for metadata
    const galleryDl = execGalleryDl(
      [
        "-q",
        "--config",
        "/etc/gallery-dl.conf",
        ...getGalleryDlCliOptionsFromEnv(),
        "-d",
        tempDir,
        "--Print",
        "after:{_path}",
        "--write-metadata",
        ...(budget ? ["--range", `1-${budget.maxItems}`, "--filesize-max", COMMAND_MAX_FILE_SIZE, "--limit-rate", "16M"] : []),
        url,
      ],
      { timeoutMs: budget ? undefined : DOWNLOAD_TIMEOUT_MS, budget }
    );

    const timeout = setTimeout(() => {
      logger.verbose(formatLog(ctx, `gallery-dl timed out for URL: ${url}`));
      if (budget) { budget.cancel(); return; }
      galleryDl.kill("SIGTERM");
      reject(new Error("Download timed out"));
    }, DOWNLOAD_TIMEOUT_MS);

    galleryDl.on("galleryDlEvent", (eventType, eventData) => {
      logger.verbose(formatLog(ctx), `gallery-dl ${eventType}:`, eventData);

      if (eventType === "filename") {
        const filePath = eventData.trim();
        if (fs.existsSync(filePath)) {
          // Try to read metadata from .json file created by --write-metadata
          let metadata: GalleryDlMetadata | undefined;
          const metadataPath = filePath + ".json";
          if (fs.existsSync(metadataPath)) {
            try {
              const metadataContent = fs.readFileSync(metadataPath, "utf-8");
              metadata = JSON.parse(metadataContent);
            } catch {
              // JSON parse failed, proceed without metadata
            }
          }
          filesWithMeta.push({ path: filePath, metadata });
        }
      } else if (eventType === "stderr") {
        stderrOutput.push(eventData);
      }
    });

    galleryDl.on("error", (error) => {
      clearTimeout(timeout);
      logger.verbose(formatLog(ctx, `gallery-dl error: ${error}`));
      hadError = true;

      // If we got some files before the error, return partial success
      if (filesWithMeta.length > 0) {
        logger.verbose(
          formatLog(
            ctx,
            `gallery-dl partial success: ${filesWithMeta.length} files before error`
          )
        );
        resolveWithFiles(true);
      } else {
        reject(error);
      }
    });

    galleryDl.on("close", () => {
      clearTimeout(timeout);

      if (filesWithMeta.length === 0) {
        // Check stderr for common error patterns
        const noExtractor = stderrOutput.some((line) =>
          line.includes("No suitable extractor")
        );
        if (noExtractor) {
          reject(new Error("gallery-dl: No suitable extractor found"));
        } else {
          reject(new Error("gallery-dl: No files downloaded"));
        }
        return;
      }

      resolveWithFiles(hadError);
    });

    const resolveWithFiles = (isPartial: boolean) => {
      // Sort files by 'num' metadata field if available, otherwise preserve order
      const sortedFiles = [...filesWithMeta];
      const hasOrderInfo = sortedFiles.some(f => f.metadata?.num !== undefined);
      
      if (hasOrderInfo) {
        sortedFiles.sort((a, b) => {
          const numA = a.metadata?.num ?? Infinity;
          const numB = b.metadata?.num ?? Infinity;
          return numA - numB;
        });
      }
      // If no order info, preserve original order (don't sort)

      const mediaFiles: MediaFile[] = sortedFiles.map((file) => {
        const stats = fs.statSync(file.path);
        return {
          path: file.path,
          type: getMediaType(file.path),
          size: stats.size,
          order: file.metadata?.num,
        };
      });

      // Extract caption from first file's metadata
      const firstMeta = sortedFiles[0]?.metadata;
      const caption = firstMeta ? extractCaption(firstMeta) : undefined;

      logger.verbose(
        formatLog(ctx, `gallery-dl completed: ${mediaFiles.length} files${isPartial ? ' (partial)' : ''}`)
      );
      resolve({
        files: mediaFiles,
        metadata: firstMeta || {},
        partialSuccess: isPartial,
        caption,
      });
    };
  });
};

/**
 * Download video using yt-dlp (original implementation)
 * Now uses the per-request temp directory for consistency with gallery-dl
 */
const downloadVideo = async (
  ctx: Context,
  url: string,
  flags: string[],
  tempDir: string,
  budget?: CommandInputBudget,
): Promise<VideoDownloadResult> => {
  // Use per-request temp directory with unique filename
  const playlist = flags.includes("--yes-playlist");
  const outputPath = path.join(
    tempDir,
    `video-${Date.now()}-${Math.random().toString(36).substring(7)}${playlist ? '-%(autonumber)03d.%(ext)s' : ''}`
  );

  let actualOutputPath: string | undefined;
  let metadata: VideoMetadata = {};
  const playlistFiles: NonNullable<VideoDownloadResult["playlistFiles"]> = [];

  return new Promise((resolve, reject) => {
    logger.verbose(formatLog(ctx, `Downloading video from URL: ${url}`));

    const download = execYtDlp([
      ...getYtDlpCliOptionsFromEnv(process.env, url),
      url,
      "-o",
      outputPath,
      "--print",
      "before_dl:[metadata] %()j",
      "--print",
      "after_move:[filename] %(filepath)s",
      "--no-quiet",
      "--merge-output-format",
      "mp4",
      ...flags,
    ], budget);

    const timeout = setTimeout(() => {
      logger.verbose(formatLog(ctx, `Download timed out for URL: ${url}`));
      if (budget) { budget.cancel(); return; }
      download.kill("SIGTERM");
      reject(new Error("Download timed out"));
    }, DOWNLOAD_TIMEOUT_MS);

    download.on("ytDlpEvent", (eventType, eventData) => {
      logger.verbose(formatLog(ctx), eventType, eventData);

      if (eventType === "filename") {
        actualOutputPath = eventData.trim();
        if (playlist && actualOutputPath && !playlistFiles.some(file => file.path === actualOutputPath)) {
          playlistFiles.push({ path: actualOutputPath, metadata });
        }
      } else if (eventType === "metadata") {
        try {
          metadata = JSON.parse(eventData);
        } catch (err) {
          logger.verbose(formatLog(ctx, `Failed to parse metadata: ${err}`));
        }
      }
    });

    download.on("error", (error) => {
      clearTimeout(timeout);
      logger.verbose(formatLog(ctx, `Download error: ${error}`));
      // No need to clean up individual files - tempDir cleanup handles it
      if (playlistFiles.length > 0 && !budget?.signal.aborted) resolve({ ...playlistFiles[0], playlistFiles, partialSuccess: true });
      else reject(error);
    });

    download.on("close", () => {
      clearTimeout(timeout);
      if (!actualOutputPath) {
        reject(new Error("Failed to get output path from yt-dlp"));
        return;
      }
      logger.verbose(formatLog(ctx, "Download completed"));
      resolve(playlistFiles.length ? { ...playlistFiles[0], playlistFiles } : { path: actualOutputPath, metadata });
    });
  });
};

const findAllMatches = (text: string) => {
  const matches: { url: string; pattern: (typeof patterns)[0] }[] = [];

  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    const regexMatches = text.matchAll(pattern.regex);
    for (const match of regexMatches) {
      matches.push({ url: match[0], pattern });
    }
  }

  return matches.slice(0, MAX_MEDIA_GROUP);
};

const processVideo = (
  ctx: Context,
  url: string,
  pattern: (typeof patterns)[0],
  tempDir: string,
  budget?: CommandInputBudget,
): Promise<VideoDownloadResult> => {
  return downloadVideo(ctx, url, pattern.flags, tempDir, budget);
};

const formatMetadata = (
  metadata: VideoMetadata,
  pattern: (typeof patterns)[0],
  url: string
) =>
  truncateWithEllipsis(
    pattern.formatMetadata ? pattern.formatMetadata(metadata, url) : undefined,
    {
      maxLength: 250,
      ellipsis: " ...",
      preserveWords: true,
    }
  );

/**
 * Split files into album-sized chunks (max 10 per album)
 */
const chunkArray = <T>(arr: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

/**
 * Telegram message with media - union of possible response types
 */
interface TelegramMediaMessage {
  photo?: Array<{ file_id: string; width: number; height: number }>;
  video?: { file_id: string; width?: number; height?: number };
  animation?: { file_id: string; width?: number; height?: number };
  audio?: { file_id: string };
}

/**
 * Extract file_id and type from a Telegram message response
 */
const extractFileIdFromMessage = (
  msg: TelegramMediaMessage,
  fileIndex: number
): CachedFile | null => {
  if (msg.video) {
    return {
      telegram_file_id: msg.video.file_id,
      file_type: "video",
      file_order: fileIndex,
      width: msg.video.width,
      height: msg.video.height,
    };
  }
  if (msg.animation) {
    return {
      telegram_file_id: msg.animation.file_id,
      file_type: "animation",
      file_order: fileIndex,
      width: msg.animation.width,
      height: msg.animation.height,
    };
  }
  if (msg.audio) {
    return { telegram_file_id: msg.audio.file_id, file_type: "audio", file_order: fileIndex };
  }
  if (msg.photo && msg.photo.length > 0) {
    // Use largest photo (last in array)
    const largest = msg.photo[msg.photo.length - 1];
    return {
      telegram_file_id: largest.file_id,
      file_type: "photo",
      file_order: fileIndex,
      width: largest.width,
      height: largest.height,
    };
  }
  return null;
};

/**
 * Send cached media using Telegram file_ids
 * Returns true if successful, false if cache should be invalidated
 */
const retryTelegramSend = <T>(method: string, send: () => Promise<T>): Promise<T> =>
  withTelegramRetry(send, {
    rateLimit: method.startsWith("sendAnimation"),
    onRetry: (code, retry, delayMs) => {
      // Log metadata only: Telegram error objects can contain tokens and upload payloads.
      logger.warn(`${method}: Telegram ${code}; retry ${retry}/3 in ${delayMs}ms`);
    },
  });

const waitForAnimationSlot = () => new Promise(resolve => setTimeout(resolve, 1100));

const sendCachedMedia = async (
  ctx: Context,
  cached: CachedEntry,
  replyToMessageId: number,
  onInvalid?: (fileId: string) => void,
): Promise<boolean> => {
  if (cached.files.length && cached.files.every(file => file.file_type === "animation")) {
    for (const [index, file] of cached.files.entries()) {
      if (index > 0) await waitForAnimationSlot();
      try {
        await retryTelegramSend("sendAnimation (cached)", () => ctx.replyWithAnimation(file.telegram_file_id, {
          caption: index === 0 ? cached.caption : undefined,
          reply_to_message_id: replyToMessageId,
        } as any));
      } catch (error: any) {
        const description = String(error?.response?.description ?? error?.message ?? '');
        if (error?.response?.error_code === 400 && /file[_ ](id|identifier|reference)|wrong remote file/i.test(description)) {
          onInvalid?.(file.telegram_file_id);
          if (index === 0) return false;
        }
        // A lost response could already have delivered this animation: never replay the batch.
        throw error;
      }
    }
    return true;
  }
  try {
    const { files, caption } = cached;

    if (files.length === 0) return false;

    if (files.length === 1) {
      const file = files[0];
      if (file.file_type === "photo") {
        await retryTelegramSend("sendPhoto (cached)", () => ctx.replyWithPhoto(file.telegram_file_id, {
          caption,
          reply_to_message_id: replyToMessageId,
        } as any));
      } else if (file.file_type === "audio") {
        await retryTelegramSend("sendAudio (cached)", () => ctx.replyWithAudio(file.telegram_file_id, {
          caption,
          reply_to_message_id: replyToMessageId,
        } as any));
      } else {
        await retryTelegramSend("sendVideo (cached)", () => ctx.replyWithVideo(file.telegram_file_id, {
          caption,
          reply_to_message_id: replyToMessageId,
          supports_streaming: true,
        } as any));
      }
      return true;
    }


    // Multiple files - send as album(s)
    const chunks = chunkArray(files, MAX_MEDIA_GROUP);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isFirstAlbum = i === 0;

      const mediaGroup = chunk.map((file, index) => {
        const itemCaption = isFirstAlbum && index === 0 ? caption : undefined;

        if (file.file_type === "photo") {
          return {
            type: "photo" as const,
            media: file.telegram_file_id,
            caption: itemCaption,
          };
        } else {
          return {
            type: "video" as const,
            media: file.telegram_file_id,
            caption: itemCaption,
            supports_streaming: true,
          };
        }
      });

      await retryTelegramSend("sendMediaGroup (cached)", () => ctx.replyWithMediaGroup(mediaGroup, {
        reply_to_message_id: replyToMessageId,
      } as any));
    }

    return true;
  } catch (error: any) {
    // A server outage does not invalidate cached file IDs or justify a re-download.
    if (isTelegramServerError(error)) throw error;
    // File_id might be invalid (expired or from different bot)
    logger.verbose(`Cache send failed: ${error.message}`);
    return false;
  }
};

/**
 * Send media files as Telegram album(s)
 * Handles splitting into multiple albums if >10 files
 * Returns extracted file_ids for caching
 */
const sendMediaAlbum = async (
  ctx: Context,
  files: MediaFile[],
  replyToMessageId: number,
  caption?: string
): Promise<CachedFile[]> => {
  const extractedFiles: CachedFile[] = [];

  if (files.length === 0) return extractedFiles;

  // Single file - use appropriate method
  if (files.length === 1) {
    const file = files[0];
    let msg: TelegramMediaMessage;

    if (file.type === "photo") {
      msg = await retryTelegramSend("sendPhoto", () => ctx.replyWithPhoto(
        { source: file.path, filename: path.basename(file.path) },
        {
          caption,
          reply_to_message_id: replyToMessageId,
        } as any
      ));
    } else if (file.type === "audio") {
      msg = await retryTelegramSend("sendAudio", () => ctx.replyWithAudio(
        { source: file.path, filename: path.basename(file.path) },
        { caption, reply_to_message_id: replyToMessageId } as any
      ));
    } else if (file.type === "animation") {
      msg = await retryTelegramSend("sendAnimation", () => ctx.replyWithAnimation(
        { source: file.path, filename: path.basename(file.path) },
        { caption, reply_to_message_id: replyToMessageId } as any
      ));
    } else {
      msg = await retryTelegramSend("sendVideo", () => ctx.replyWithVideo(
        { source: file.path, filename: path.basename(file.path) },
        {
          caption,
          reply_to_message_id: replyToMessageId,
          supports_streaming: true,
          width: file.width,
          height: file.height,
          ...(file.thumbnailPath && { thumbnail: { source: file.thumbnailPath, filename: path.basename(file.thumbnailPath) } }),
        } as any
      ));
    }

    const extracted = extractFileIdFromMessage(msg, 0);
    if (extracted) extractedFiles.push(extracted);
    return extractedFiles;
  }

  if (files.every(file => file.type === "animation")) {
    for (const [index, file] of files.entries()) {
      if (index > 0) await waitForAnimationSlot();
      const [cached] = await sendMediaAlbum(ctx, [file], replyToMessageId, index === 0 ? caption : undefined);
      if (cached) extractedFiles.push({ ...cached, file_order: index });
    }
    return extractedFiles;
  }

  // Multiple files - send as album(s)
  const chunks = chunkArray(files, MAX_MEDIA_GROUP);
  let fileIndex = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isFirstAlbum = i === 0;

    const messages = (await retryTelegramSend("sendMediaGroup", () => {
      // File paths let Telegraf open fresh streams for every attempt, including thumbnails.
      const mediaGroup = chunk.map((file, index) => {
        const itemCaption = isFirstAlbum && index === 0 ? caption : undefined;

        if (file.type === "photo") {
          return {
            type: "photo" as const,
            media: { source: file.path, filename: path.basename(file.path) },
            caption: itemCaption,
          };
        } else {
          return {
            type: "video" as const,
            media: { source: file.path, filename: path.basename(file.path) },
            caption: itemCaption,
            supports_streaming: true,
            width: file.width,
            height: file.height,
            ...(file.thumbnailPath && { thumbnail: { source: file.thumbnailPath, filename: path.basename(file.thumbnailPath) } }),
          };
        }
      });

      return ctx.replyWithMediaGroup(mediaGroup, {
        reply_to_message_id: replyToMessageId,
      } as any);
    })) as TelegramMediaMessage[];

    // Extract file_ids from each message
    for (const msg of messages) {
      const extracted = extractFileIdFromMessage(msg, fileIndex++);
      if (extracted) extractedFiles.push(extracted);
    }
  }

  return extractedFiles;
};

const downloadDirectMediaUrls = async (
  ctx: Context,
  mediaUrls: string[],
  tempDir: string,
  budget?: CommandInputBudget,
): Promise<DownloadResult | undefined> => {
  const files: DownloadResult["files"] = [];
  let partialSuccess = Boolean(budget && mediaUrls.length > budget.maxItems);

  for (const mediaUrl of budget ? mediaUrls.slice(0, budget.maxItems) : mediaUrls) {
    try {
      const result = await downloadWithGalleryDl(ctx, mediaUrl, tempDir, budget);
      files.push(...result.files);
      partialSuccess ||= Boolean(result.partialSuccess);
    } catch (error) {
      if (!budget || budget.maxItems !== COMMAND_MAX_GIF_ITEMS || budget.signal.aborted) throw error;
      partialSuccess = true;
    }
  }

  if (files.length === 0) {
    return undefined;
  }

  return { files, metadata: {} as VideoMetadata, ...(partialSuccess && { partialSuccess }) };
};

/**
 * Process a single URL: try gallery-dl first, fall back to yt-dlp
 */
const processUrl = async (
  ctx: Context,
  url: string,
  pattern: (typeof patterns)[0],
  tempDir: string,
  trace = new DownloadTrace(),
  resolvedUrl?: string,
  mode?: "gif" | "audio",
  prepare?: (result: DownloadResult) => Promise<DownloadResult>,
  budget?: CommandInputBudget,
): Promise<DownloadResult> => {
  let preparationError: unknown;
  let bestPartial: DownloadResult | undefined;
  const canTryFallback = (): boolean => {
    try { budget?.check(); }
    catch (error) {
      if (bestPartial && budget?.signal.aborted) return false;
      throw error;
    }
    return true;
  };
  const savedPartial = () => {
    if (!bestPartial) return undefined;
    // Detect an overage that happened after the last interval tick. Only return
    // files that passed conversion and the budget check before recovery started.
    canTryFallback();
    return { ...bestPartial, verifiedBeforeRecovery: true };
  };
  const accept = (result: DownloadResult | undefined): result is DownloadResult => {
    if (!result?.files.length) return false;
    if (mode !== "gif") return true;
    if (!result.partialSuccess && (!bestPartial || result.files.length > bestPartial.files.length)) {
      trace.select(result);
      return true;
    }
    if (!bestPartial || result.files.length > bestPartial.files.length) {
      trace.select(result);
      bestPartial = { ...result, partialSuccess: true };
    }
    return false;
  };
  const ready = async <T extends DownloadResult | undefined>(result: T): Promise<T | DownloadResult> => {
    budget?.check();
    if (!result || !prepare || !result.files.length) return result;
    try {
      const prepared = await prepare(result);
      if (mode === "gif") budget?.check();
      return prepared;
    }
    catch (error) { preparationError = error; throw error; }
  };
  const normalizedUrl = resolvedUrl ?? await resolveRedditShareUrl(url);
  if (normalizedUrl !== url) {
    logger.verbose(formatLog(ctx, `Resolved Reddit share URL: ${url} -> ${normalizedUrl}`));
  }

  const comment = getRedditComment(normalizedUrl);
  const unresolvedShare = isRedditShareUrl(normalizedUrl);
  const directRedditMediaUrls = comment || unresolvedShare ? [] :
    await getRedditDirectMediaUrls(normalizedUrl, undefined, undefined, { alreadyResolved: true });
  if (directRedditMediaUrls.length > 0) {
    logger.verbose(
      formatLog(
        ctx,
        `Resolved Reddit direct media URL${directRedditMediaUrls.length > 1 ? "s" : ""}: ${directRedditMediaUrls.join(", ")}`
      )
    );

    try {
      const directResult = await trace.run("reddit-direct", async () => ready(await downloadDirectMediaUrls(ctx, directRedditMediaUrls, tempDir, budget)), result => Boolean(result?.files.length));
      if (accept(directResult)) {
        return directResult;
      }
    } catch (error: any) {
      logger.verbose(
        formatLog(ctx, `Direct Reddit media download failed for ${normalizedUrl}: ${error.message}`)
      );
    }
  }

  // At most one provider attempt per URL, whether tried early or after yt-dlp.
  let vxRedditAttempted = false;
  const tryVxReddit = async (): Promise<DownloadResult | undefined> => {
    if (!canTryFallback()) return undefined;
    if (vxRedditAttempted || process.env.VXREDDIT_FALLBACK_ENABLED === "false" || !isVxRedditSupported(normalizedUrl)) return undefined;
    vxRedditAttempted = true;
    try {
      return await trace.run("vxreddit", async () => {
        const fallback = await getVxRedditFallback(normalizedUrl);
        if (!fallback) return undefined;
        const files = await downloadVxRedditMedia(
          budget ? fallback.media.slice(0, budget.maxItems) : fallback.media,
          tempDir, budget ? { signal: budget.signal } : undefined,
        );
        return files.length ? ready({ files, metadata: {} as VideoMetadata, caption: fallback.caption }) : undefined;
      }, result => Boolean(result?.files.length));
    } catch (vxRedditError: any) {
      logger.verbose(formatLog(ctx, `vxReddit fallback failed: ${vxRedditError.message || vxRedditError}`));
      return undefined;
    }
  };

  if (comment) {
    // Generic Reddit extractors can return the parent post instead of the comment.
    try {
      const direct = await trace.run("reddit-direct", async () => {
        const urls = await getRedditDirectMediaUrls(normalizedUrl, undefined, undefined, { alreadyResolved: true });
        return urls.length ? ready(await downloadDirectMediaUrls(ctx, urls, tempDir, budget)) : undefined;
      }, result => Boolean(result?.files.length));
      if (accept(direct)) return direct;
    } catch (error) {
      logger.verbose(formatLog(ctx, `Direct Reddit comment download failed: ${error instanceof Error ? error.name : 'unknown error'}`));
    }
    const rescued = await tryVxReddit();
    if (accept(rescued)) return rescued;
    const partial = savedPartial();
    if (partial) return partial;
    throw preparationError ?? new Error("No downloadable media found in this Reddit comment.");
  }

  if (unresolvedShare) {
    // Without a permalink, generic extractors cannot distinguish a comment from its parent.
    const rescued = await tryVxReddit();
    if (accept(rescued)) return rescued;
    const partial = savedPartial();
    if (partial) return partial;
    throw preparationError ?? new Error("Could not resolve this Reddit share link. Try the full Reddit permalink.");
  }

  let galleryDlError: Error | undefined;
  const bilibiliShort = isBilibiliShortUrl(normalizedUrl);
  const bilibiliVideo = isBilibiliVideoUrl(normalizedUrl);
  const tryYtDlp = async (): Promise<DownloadResult> => {
    const downloadUrl = bilibiliShort ? await resolveBilibiliShortUrl(normalizedUrl) : normalizedUrl;
    if (bilibiliShort && !isBilibiliVideoUrl(downloadUrl)) {
      throw new Error("Could not resolve this Bilibili short link. Try the full Bilibili video URL.");
    }
    logger.verbose(formatLog(ctx, `${mode === "audio" || bilibiliShort || bilibiliVideo ? "Using" : "Falling back to"} yt-dlp for ${downloadUrl}`));
    return trace.run("yt-dlp", async () => {
      const video = await processVideo(ctx, downloadUrl, pattern, tempDir, budget);
      const files = (video.playlistFiles ?? [video]).map(({ path: videoPath, metadata }) => ({
        path: videoPath, type: getMediaType(videoPath), size: fs.statSync(videoPath).size,
        width: metadata.width, height: metadata.height,
      }));
      return ready({ files, metadata: video.metadata, partialSuccess: video.partialSuccess });
    }, result => result.files.length > 0);
  };

  let earlyYtDlpError: Error | undefined;
  if (mode === "audio") {
    try { return await tryYtDlp(); }
    catch (error) { earlyYtDlpError = error instanceof Error ? error : new Error(String(error)); }
  }

  // Bilibili videos use yt-dlp's extractor and format selection directly.
  if (!bilibiliShort && !bilibiliVideo) {
    try {
      const result = await trace.run("gallery-dl", async () => ready(await downloadWithGalleryDl(ctx, normalizedUrl, tempDir, budget)), result => result.files.length > 0);
      if (accept(result)) {
        return result;
      }
    } catch (error: any) {
      galleryDlError = error instanceof Error ? error : new Error(String(error));
      logger.verbose(
        formatLog(ctx, `gallery-dl failed for ${normalizedUrl}: ${galleryDlError.message}`)
      );
      if (isDefinitiveRedditBlock(normalizedUrl, galleryDlError.message)) {
        logger.verbose(formatLog(ctx, "Reddit access denied; trying vxReddit before another native extractor"));
        const rescued = await tryVxReddit();
        if (accept(rescued)) return rescued;
      }
    }
  }

  try {
    if (earlyYtDlpError) throw earlyYtDlpError;
    if (!canTryFallback()) return savedPartial()!;
    const result = await tryYtDlp();
    if (accept(result)) return result;
    throw new Error("yt-dlp did not return a complete animation batch");
  } catch (error: any) {
    const ytDlpError = error instanceof Error ? error : new Error(String(error));
    const preferredError = explainDownloadFailure(normalizedUrl, ytDlpError.message);

    const vxRedditRescue = await tryVxReddit();
    if (accept(vxRedditRescue)) return vxRedditRescue;

    if (canTryFallback() && process.env.FXTWITTER_FALLBACK_ENABLED !== "false" && isFxTwitterUrl(normalizedUrl)) {
      try {
        const rescued = await trace.run("fxtwitter", async () => {
          const fxTwitter = await getFxTwitterFallback(normalizedUrl, {
            apiBaseUrl: process.env.FXTWITTER_API_BASE_URL,
            signal: AbortSignal.timeout(15_000),
          });

          if (fxTwitter) {
            logger.verbose(
              formatLog(
                ctx,
                `FxTwitter resolved ${fxTwitter.mediaUrls.length} direct media URL${fxTwitter.mediaUrls.length === 1 ? "" : "s"}`
              )
            );
            const directResult = await downloadDirectMediaUrls(
              ctx,
              fxTwitter.mediaUrls,
              tempDir, budget,
            );
            if (directResult) {
              return ready({ ...directResult, caption: fxTwitter.caption });
            }
          }
          return undefined;
        }, result => Boolean(result?.files.length));
        if (accept(rescued)) return rescued;
      } catch (fxTwitterError: any) {
        logger.verbose(
          formatLog(
            ctx,
            `FxTwitter fallback failed for ${normalizedUrl}: ${fxTwitterError.message || fxTwitterError}`
          )
        );
      }
    }

    const partial = savedPartial();
    if (partial) return partial;
    if (preparationError) throw preparationError;
    if (galleryDlError) {
      const galleryHint = explainDownloadFailure(normalizedUrl, galleryDlError.message);
      if (galleryHint !== preferredError) {
        throw new Error(`${preferredError}\nFallback details: ${galleryHint}`);
      }
    }

    throw new Error(preferredError);
  }
};

/**
 * Build caption for a download result
 * Handles gallery-dl captions, yt-dlp metadata, and partial success notes
 */
const buildCaption = async (
  result: DownloadResult,
  pattern: (typeof patterns)[0],
  url: string
): Promise<string> => {
  const text = result.caption?.trim();
  const caption = text && text !== url
    ? appendCaptionLink(text, url)
    : (await enrichLinkCaption(formatMetadata(result.metadata, pattern, url), url) ?? url);
  return result.partialSuccess ? `${caption}${PARTIAL_CAPTION_SUFFIX}` : caption;
};

const PARTIAL_CAPTION_SUFFIX = "\n\n(some content could not be downloaded)";

const appendCaptionLink = (text: string, url: string): string => {
  const suffix = `\n\n${url}`;
  const truncated = truncateWithEllipsis(text, {
    maxLength: 250 - suffix.length,
    ellipsis: " ...",
    preserveWords: true,
  });
  return truncated ? `${truncated}${suffix}` : url;
};

const enrichLinkCaption = async (caption: string | undefined, url: string): Promise<string | undefined> => {
  const current = caption?.trim();
  const partial = current === url + PARTIAL_CAPTION_SUFFIX;
  if (current && current !== url && !partial) return caption;
  const text = await getXOEmbedText(url);
  if (!text) return caption;
  const enriched = appendCaptionLink(text, url);
  return partial ? enriched + PARTIAL_CAPTION_SUFFIX : enriched;
};

const MEDIA_COMMAND = /^\/(gif|audio)(?:@([A-Za-z0-9_]+))?(?=\s|$)/i;
type TextContext = NarrowedContext<Context, Update.MessageUpdate<Message.TextMessage>>;

const handleTextMessage = async (ctx: TextContext) => {
  const messageText = ctx.message.text;
  if (!messageText) return;

  const command = MEDIA_COMMAND.exec(messageText);
  if (command?.[2] && command[2].toLowerCase() !== ctx.botInfo.username.toLowerCase()) return;
  const mode = command?.[1].toLowerCase() as "gif" | "audio" | undefined;
  const input = command ? messageText.slice(command[0].length).trim() : messageText;
  const matches = findAllMatches(input);
  if (mode && (matches.length !== 1 || !input.startsWith(matches[0].url) || /\s/.test(input))) {
    await ctx.reply(`Usage: /${mode} <supported URL>`);
    return;
  }
  if (matches.length === 0) return;

  // Track chat activity for analytics
  trackChatActivity(ctx);

  let tempDir: string;
  try { tempDir = mode ? createCommandTempDir() : createTempDir(); }
  catch (error) {
    if (!(error instanceof RequestedMediaError)) throw error;
    logger.error("Media commands cannot access bounded temporary storage.");
    await ctx.reply(error.message);
    return;
  }
  const traces = matches.map(() => new DownloadTrace());

  // Keep sending typing indicator while processing (expires after 5s)
  const chatActionInterval = setInterval(() => {
    ctx.sendChatAction("typing").catch(() => {});
  }, 4000);
  try {
    await ctx.sendChatAction("typing").catch(() => {});
    if (matches.length === 1) {
      const { url, pattern } = matches[0];
      logger.verbose(formatLog(ctx, `Processing URL: ${url}`));

      // Source aliases share a cache key; ambiguous links and comments bypass legacy parent media.
      const cacheUrl = await resolveRedditShareUrl(url);
      const sourceKey = redditMediaCacheKey(cacheUrl);
      const cacheKey = mode ? `${mode}:${mode === "gif" ? "v2" : "v1"}:${sourceKey}` : sourceKey;
      const cached = getCachedMedia(cacheKey);
      if (cached && cached.files.length > 0) {
        logger.verbose(formatLog(ctx, `Cache hit for ${url}`));
        const caption = await enrichLinkCaption(cached.caption, url);
        const sent = mode === "gif"
          ? await sendCachedMedia(ctx, { ...cached, caption }, ctx.message.message_id, fileId => {
            try { invalidateCachedFile(cacheKey, fileId); }
            catch { logger.warn("Failed to invalidate a stale animation file ID."); }
          })
          : await sendCachedMedia(ctx, { ...cached, caption }, ctx.message.message_id);
        if (sent) {
          if (caption && caption !== url && caption !== cached.caption) {
            try {
              updateCachedCaption(cacheKey, cached.caption, caption);
            } catch (error: any) {
              logger.verbose(formatLog(ctx, `Cache caption update failed: ${error.message}`));
            }
          }
          return; // Cache hit successful
        }
        // Cache send failed, fall through to re-download
        logger.verbose(formatLog(ctx, `Cache invalid for ${url}, re-downloading`));
      }

      const gifTarget = mode === "gif" ? new URL(url) : undefined;
      let singleYoutubeUrl: string | undefined;
      if (gifTarget && /(^|\.)(?:youtube\.com|youtu\.be|youtube\.googleapis\.com)$/i.test(gifTarget.hostname)) {
        gifTarget.searchParams.delete('list');
        gifTarget.searchParams.delete('index');
        singleYoutubeUrl = gifTarget.toString();
      }
      const downloadPattern = mode ? {
        ...pattern,
        flags: [
          ...pattern.flags,
          ...(mode === "gif" && !singleYoutubeUrl
            ? ["--yes-playlist", "--playlist-items", `1:${COMMAND_MAX_GIF_ITEMS}`]
            : ["--no-playlist", "--playlist-items", "1"]),
          "--max-filesize", COMMAND_MAX_FILE_SIZE,
          ...(!pattern.flags.includes("--limit-rate") ? ["--limit-rate", "16M"] : []),
          ...(mode === "audio" ? ["--no-embed-thumbnail", "-f", "bestaudio/best[acodec!=none]"] : []),
        ],
      } : pattern;
      const gifMaxItems = mode === "gif" ? (singleYoutubeUrl ? 1 : COMMAND_MAX_GIF_ITEMS) : 0;
      const budget = mode ? new CommandInputBudget(tempDir, undefined, gifMaxItems || undefined) : undefined;
      let result: DownloadResult;
      try {
        result = await processUrl(ctx, url, downloadPattern, tempDir, traces[0], singleYoutubeUrl ?? cacheUrl, mode,
          mode && (async (result) => {
            if (mode === "gif") {
              const animations = await convertRequestedAnimations(result.files.slice(0, gifMaxItems), tempDir, MAX_VIDEO_SIZE, budget?.signal);
              return { ...result, files: animations.files, partialSuccess: result.partialSuccess || animations.partialSuccess || result.files.length > gifMaxItems };
            }
            return { ...result, files: [await convertRequestedMedia(result.files, mode, tempDir, MAX_VIDEO_SIZE)] };
          }), budget);
        // A recovery attempt can be cancelled after an earlier batch was converted and checked.
        if (!result.verifiedBeforeRecovery) budget?.check();
      } catch (error) {
        budget?.signal.throwIfAborted();
        throw error;
      } finally {
        budget?.close();
      }

      // Convert GIFs to MP4 for proper animation support
      const processedFiles = mode ? result.files : await processMediaFiles(result.files);

      // Filter by Telegram limits
      const validFiles = filterByTelegramLimits(processedFiles, ctx);

      if (validFiles.length === 0) {
        try {
          logEvent({ url, domain: extractDomain(url), chat_id: ctx.chat!.id,
            chat_title: getChatTitle(ctx), user_id: ctx.from!.id, success: false, file_count: 0,
            error_message: "All files exceed Telegram size limits", ...traces[0].attribution() });
        } catch (e) { /* non-critical */ }
        if (isVerbose(ctx)) {
          await ctx.reply("All files exceed Telegram size limits.");
        }
        return;
      }

      const caption = await buildCaption(result, pattern, url);
      const extractedFiles = await sendMediaAlbum(ctx, validFiles, ctx.message.message_id, caption);

      // Cache the file_ids for future requests
      if (extractedFiles.length > 0 && (mode !== "gif" || (!result.partialSuccess && extractedFiles.length === validFiles.length))) {
        try {
          setCachedMedia({
            url: cacheKey,
            files: extractedFiles,
            caption,
            metadata: result.metadata,
          });
          logger.verbose(formatLog(ctx, `Cached ${extractedFiles.length} files for ${url}`));
        } catch (cacheError: any) {
          logger.warn("Failed to save media to cache.");
          logger.verbose(formatLog(ctx, `Cache write failed: ${cacheError.message}`));
        }
      }

      // Log successful download event
      try {
        logEvent({
          url,
          domain: extractDomain(url),
          chat_id: ctx.chat!.id,
          chat_title: getChatTitle(ctx),
          user_id: ctx.from!.id,
          success: true,
          file_count: validFiles.length,
          ...traces[0].attribution(),
        });
      } catch (e) { /* non-critical */ }
    } else {
      // Multiple URLs
      logger.verbose(formatLog(ctx, `Processing ${matches.length} URLs`));

      if (isVerbose(ctx)) {
        await ctx.reply(`Processing ${matches.length} URLs...`);
      }

      const results = await Promise.allSettled(
        matches.map(({ url, pattern }, index) => processUrl(ctx, url, pattern, tempDir, traces[index]))
      );

      // Collect all successful files with their result info
      const allFiles: { 
        file: MediaFile; 
        url: string; 
        pattern: (typeof patterns)[0]; 
        result: DownloadResult;
      }[] = [];

      results.forEach((promiseResult, index) => {
        if (promiseResult.status === "fulfilled") {
          promiseResult.value.files.forEach((file) => {
            allFiles.push({
              file,
              url: matches[index].url,
              pattern: matches[index].pattern,
              result: promiseResult.value,
            });
          });
        }
      });

      // Filter by Telegram limits
      const validItems = allFiles.filter((item) => {
        const maxSize =
          item.file.type === "photo" ? MAX_PHOTO_SIZE : MAX_VIDEO_SIZE;
        if (item.file.size > maxSize) {
          const sizeMB = (item.file.size / (1024 * 1024)).toFixed(1);
          const limitMB = (maxSize / (1024 * 1024)).toFixed(0);
          logger.verbose(
            formatLog(
              ctx,
              `Skipping ${item.file.path}: ${sizeMB}MB exceeds Telegram ${item.file.type} limit of ${limitMB}MB`
            )
          );
          return false;
        }
        return true;
      });

      let deliveryError: Error | undefined;
      try {
        if (validItems.length > 0) {
          // Group files into albums
          const files = validItems.map((item) => item.file);

          // Convert GIFs to MP4 for proper animation support
          const processedFiles = await processMediaFiles(files);

          // Use first item for caption
          const firstItem = validItems[0];
          const caption = await buildCaption(
            firstItem.result,
            firstItem.pattern,
            firstItem.url
          );

          await sendMediaAlbum(ctx, processedFiles, ctx.message.message_id, caption);
        }

      } catch (error) {
        deliveryError = error instanceof Error ? error : new Error(String(error));
      }

      // Log events for each URL result
      results.forEach((promiseResult, index) => {
        try {
          const matchUrl = matches[index].url;
          if (promiseResult.status === "fulfilled") {
            const acceptedCount = deliveryError ? 0 : validItems.filter(item => item.result === promiseResult.value).length;
            logEvent({
              url: matchUrl,
              domain: extractDomain(matchUrl),
              chat_id: ctx.chat!.id,
              chat_title: getChatTitle(ctx),
              user_id: ctx.from!.id,
              success: acceptedCount > 0,
              file_count: acceptedCount,
              error_message: deliveryError?.message.substring(0, 500) ?? (acceptedCount > 0 ? undefined : "No files within Telegram size limits"),
              ...traces[index].attribution(),
            });
          } else {
            logEvent({
              url: matchUrl,
              domain: extractDomain(matchUrl),
              chat_id: ctx.chat!.id,
              chat_title: getChatTitle(ctx),
              user_id: ctx.from!.id,
              success: false,
              file_count: 0,
              error_message: String(promiseResult.reason?.message || promiseResult.reason).substring(0, 500),
              ...traces[index].attribution(),
            });
          }
        } catch (e) { /* non-critical */ }
      });

      if (deliveryError) throw deliveryError;

      // Report failures
      const failedDownloads = results
        .map((result, index) => ({ result, index }))
        .filter(
          (item): item is { result: PromiseRejectedResult; index: number } =>
            item.result.status === "rejected"
        );

      if (failedDownloads.length > 0) {
        logger.error(`Failed to download ${failedDownloads.length} of ${matches.length} URLs.`);
        await reactSadOnFailure(ctx);

        if (isPrivateChat(ctx)) {
          const errorMessages = failedDownloads
            .map(({ result, index }) => {
              const error = result.reason;
              const errorMsg = error.message || String(error);
              return `${matches[index].url}: ${errorMsg.substring(0, 100)}`;
            })
            .join("\n");

          await ctx.reply(
            `Failed to process ${failedDownloads.length} URL(s):\n${errorMessages}`
          );
        } else if (VERBOSE_GROUPS) {
          await ctx.reply(`Failed to process ${failedDownloads.length} URL(s).`);
        }
      }
    }
  } catch (error: any) {
    logger.error("Failed to process media request.");
    logger.verbose(formatLog(ctx, `Error: ${error}`));

    // Log failed download for single-URL case
    if (matches.length === 1) {
      try {
        logEvent({
          url: matches[0].url,
          domain: extractDomain(matches[0].url),
          chat_id: ctx.chat!.id,
          chat_title: getChatTitle(ctx),
          user_id: ctx.from!.id,
          success: false,
          file_count: 0,
          error_message: String(error.message || error).substring(0, 500),
          ...traces[0].attribution(),
        });
      } catch (e) { /* non-critical */ }
    }

    if (matches.length === 1) {
      await reactSadOnFailure(ctx);
    }

    if (mode) {
      await ctx.reply(error instanceof RequestedMediaError ? error.message : `Could not complete /${mode} for this link.`);
    } else if (isPrivateChat(ctx)) {
      const errorMessage = error.message || String(error);
      await ctx.reply(
        `Error processing your request:\n\`\`\`\n${errorMessage}\n\`\`\``,
        {
          parse_mode: "Markdown",
        }
      );
    } else if (VERBOSE_GROUPS) {
      await ctx.reply("Error processing your request.");
    }
  } finally {
    // Stop typing indicator
    clearInterval(chatActionInterval);
    // Clean up temp directory (contains all downloaded files)
    cleanupTempDir(tempDir);
  }
};

const registerMediaHandler = (handle: typeof handleTextMessage) => {
  const activeSenders = new Set<number>();
  bot.on(message("text"), (ctx) => {
    const command = MEDIA_COMMAND.exec(ctx.message.text);
    if (!command) return handle(ctx);
    if (command[2] && command[2].toLowerCase() !== ctx.botInfo.username.toLowerCase()) return;
    const sender = ctx.from.id;
    if (activeSenders.has(sender) || activeSenders.size >= 2) {
      return ctx.reply("The bot is busy with media conversions. Try again shortly.").then(() => {}, () => {});
    }
    activeSenders.add(sender);
    // Keep multi-minute command jobs outside Telegraf's update handler deadline.
    void handle(ctx).catch(() => logger.error("Media command handler failed."))
      .finally(() => activeSenders.delete(sender));
  });
};

registerMediaHandler(handleTextMessage);

const initializeBot = async () => {
  // Initialize cache
  try {
    initCache({
      dbPath: CACHE_DB_PATH,
      maxEntries: CACHE_MAX_ENTRIES,
      evictEveryNWrites: CACHE_EVICT_WRITES,
    });
  } catch (err) {
    logger.error("Failed to initialize cache:", err);
    // Continue without cache - it's not critical
  }

  // Initialize analytics
  try {
    initAnalytics(CACHE_DB_PATH);
  } catch (err) {
    logger.error("Failed to initialize analytics:", err);
  }

  // Start admin HTTP server
  try {
    startServer(TOKEN!, ADMIN_PORT);
  } catch (err) {
    logger.error("Failed to start admin server:", err);
  }

  await bot.launch(() => logger.info("Connected to Telegram.")).catch((err) => {
    logger.error("Error starting bot:", err);
    process.exit(1);
  });

  // Register Mini App menu button if ADMIN_URL is configured
  if (ADMIN_URL) {
    try {
      await bot.telegram.setChatMenuButton({
        menuButton: {
          type: "web_app",
          text: "Admin",
          web_app: { url: ADMIN_URL },
        },
      });
      logger.verbose(`Mini App menu button set to ${ADMIN_URL}`);
    } catch (err) {
      logger.error("Failed to set menu button:", err);
    }
  }
};

initializeBot();

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));