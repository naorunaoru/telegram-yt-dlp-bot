import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { RequestedMediaError } from '../types';

export const COMMAND_MAX_ITEMS = 5;
export const COMMAND_MAX_GIF_ITEMS = 16;
export const COMMAND_MAX_FILE_SIZE = '64M';
export const COMMAND_TEMP_DIR = '/run/downloader-conversions';
const TMPFS_MAGIC = 0x01021994;
const MAX_STAGING_BYTES = 384 * 1024 * 1024;

export function createCommandTempDir(directory = COMMAND_TEMP_DIR): string {
  try {
    const stats = statfsSync(directory);
    if (stats.type === TMPFS_MAGIC && stats.blocks * stats.bsize <= MAX_STAGING_BYTES) {
      return mkdtempSync(path.join(directory, 'dl-'));
    }
  } catch { /* fail closed if command staging isn't mounted or is unwritable */ }
  throw new RequestedMediaError('Media commands are unavailable: the temporary storage mount is not configured.');
}

// Monitor the entire request directory, including incomplete files and earlier attempts.
export class CommandInputBudget {
  private controller = new AbortController();
  private timer: NodeJS.Timeout;
  readonly signal = this.controller.signal;

  constructor(private directory: string, private maxBytes = 160 * 1024 * 1024, readonly maxItems = COMMAND_MAX_ITEMS) {
    this.timer = setInterval(() => {
      try { this.check(); } catch { /* signaled to the active downloader */ }
    }, 100);
  }

  check(): void {
    this.signal.throwIfAborted();
    let total = 0;
    try {
      for (const entry of readdirSync(this.directory, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const status = lstatSync(path.join(entry.parentPath, entry.name), { throwIfNoEntry: false });
        if (status?.isFile()) total += status.size;
        if (total > this.maxBytes) throw new RequestedMediaError('This request exceeds the download size limit.');
      }
    } catch (error) {
      this.controller.abort(error);
      throw error;
    }
  }

  close(): void { clearInterval(this.timer); }

  cancel(): void { this.controller.abort(new RequestedMediaError('Media download timed out.')); }
}

// On Unix, yt-dlp and any merger it starts share a process group. Kill the group
// so a cancelled download cannot leave a merger writing after request cleanup.
export function spawnBudgetedDownloader(command: string, args: string[], budget: CommandInputBudget) {
  budget.check();
  const child = spawn(command, args, { detached: true });
  const stop = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
  };
  budget.signal.addEventListener('abort', stop, { once: true });
  child.once('close', () => budget.signal.removeEventListener('abort', stop));
  return child;
}
