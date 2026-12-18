import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { CommandInputBudget, spawnBudgetedDownloader } from '../helpers/command-input';

it('cancels a streaming downloader when partial files exceed the shared input budget', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'command-input-'));
  const file = path.join(dir, 'video.part');
  const budget = new CommandInputBudget(dir, 32 * 1024);
  try {
    const child = spawnBudgetedDownloader(process.execPath, ['-e',
      'const fs=require("node:fs");setInterval(()=>fs.appendFileSync(process.argv[1], Buffer.alloc(4096)), 10)', file], budget);
    expect(await once(child, 'close')).toEqual([null, 'SIGKILL']);
    expect(statSync(file).size).toBeGreaterThan(32 * 1024);
    expect(() => budget.check()).toThrow('download size limit');
    expect(() => spawnBudgetedDownloader(process.execPath, [], budget)).toThrow('download size limit');
  } finally {
    budget.close();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(() => statSync(file)).toThrow();
});
