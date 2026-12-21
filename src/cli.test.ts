import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

vi.mock('./night.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./night.js')>();
  return { ...original, runNight: vi.fn(async () => undefined) };
});

import { main } from './cli.js';
import { runNight } from './night.js';

let runsDir = '';

afterEach(async () => {
  process.exitCode = 0;
  vi.mocked(runNight).mockClear();
  if (runsDir) await rm(runsDir, { recursive: true, force: true });
  runsDir = '';
});

async function temporaryRunDirectory(): Promise<string> {
  runsDir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-cli-'));
  return runsDir;
}

describe('CLI usage', () => {
  it('prints usage and exits 2 before creating a run for help or an unknown command', async () => {
    const oldError = console.error;
    const messages: string[] = [];
    console.error = (message?: unknown) => messages.push(String(message));
    try {
      for (const command of ['--help', 'nonsense']) {
        process.exitCode = 0;
        await main([command, '--runs-dir', `/tmp/brickguard-cli-${command}`]);
        expect(process.exitCode).toBe(2);
      }
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain('Usage:');
    } finally {
      console.error = oldError;
    }
  });

  it('prints the selected local plan without starting the runner', async () => {
    const oldLog = console.log;
    const messages: string[] = [];
    console.log = (message?: unknown) => messages.push(String(message));
    try {
      await main(['plan']);
      expect(messages[0]).toContain('TFT_eSPI');
      expect(runNight).not.toHaveBeenCalled();
    } finally {
      console.log = oldLog;
    }
  });

  it('parses single-run filters and overrides before handing off to night mode', async () => {
    const directory = await temporaryRunDirectory();
    await main([
      'once',
      '--run-id',
      'cli-filtered',
      '--hours',
      '2',
      '--poll-minutes',
      '5',
      '--cache-root',
      path.join(directory, 'cache'),
      '--work-dir',
      path.join(directory, 'work'),
      '--runs-dir',
      directory,
      '--only',
      'GitReleaseOTA',
      '--boards',
      'esp32,esp32s3',
      '--cores',
      '3.3.13,4.0.0',
    ]);
    expect(runNight).toHaveBeenCalledWith({
      runId: 'cli-filtered',
      watch: false,
      resume: false,
      filters: {
        only: ['GitReleaseOTA'],
        boards: ['esp32', 'esp32s3'],
        cores: ['3.3.13', '4.0.0'],
      },
      config: expect.objectContaining({
        hours: 2,
        pollMinutes: 5,
        cacheRoot: path.join(directory, 'cache'),
        workDir: path.join(directory, 'work'),
        runsDir: directory,
      }),
    });
    await access(path.join(directory, 'cli-filtered'));
  });

  it('resumes the unfinished round and keeps watch mode active', async () => {
    const directory = await temporaryRunDirectory();
    await main(['night', '--resume', 'existing-run', '--runs-dir', directory]);
    expect(runNight).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'existing-run', watch: true, resume: true }),
    );
  });

  it('keeps imports free of filesystem side effects', async () => {
    await expect(access('/tmp/brickguard-cli-nonsense')).rejects.toThrow();
  });
});
