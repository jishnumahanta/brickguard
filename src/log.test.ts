import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import { RunLogger } from './log.js';
it('writes sequenced +05:30 JSONL and syncs via logger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-'));
  try {
    const file = path.join(dir, 'run.jsonl');
    const log = await RunLogger.create(file, 'run');
    await log.writeHeader({ cli: 'test' }, 'commit-sha', {
      config: { hours: 7 },
      models: { tirion: 'gpt-5.4-mini', omega: 'omega-model' },
      tirionProviderProfile: 'openai',
      tirionBaseModel: 'gpt-5.4-mini',
    });
    await log.stepStarted('compile');
    await log.writeFooter({ pass: 1 });
    const rows = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    expect(rows.map((x) => x.seq)).toEqual([1, 2, 3]);
    expect(rows[0].ts).toMatch(/\+05:30$/);
    expect(rows[0].noHumanInput).toBe(true);
    expect(rows[0]).toMatchObject({
      gitSha: 'commit-sha',
      crewGitCommitSha: 'commit-sha',
      nodeVersion: expect.any(String),
      config: { hours: 7 },
      models: { tirion: 'gpt-5.4-mini', omega: 'omega-model' },
      tirionProviderProfile: 'openai',
      tirionBaseModel: 'gpt-5.4-mini',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('creates parent directories and writes one JSON object per line', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-log-'));
  try {
    const file = path.join(dir, 'nested', 'deep', 'run.jsonl');
    const logger = await RunLogger.create(file, 'id');
    await logger.stepStarted('build');
    await logger.stepFinished('build');
    const rows = (await readFile(file, 'utf8')).trim().split('\n');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => JSON.parse(row).event)).toEqual(['step_started', 'step_finished']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('writes header and footer content with increasing sequence numbers', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-log-'));
  try {
    const file = path.join(dir, 'run.jsonl');
    const logger = await RunLogger.create(file, 'run');
    await logger.writeHeader({ cli: '1.0' });
    await logger.writeFooter({ pass: 1 });
    const rows = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({
      event: 'header',
      toolVersions: { cli: '1.0' },
      failOnAsk: true,
    });
    expect(rows[1]).toMatchObject({ event: 'footer', counters: { pass: 1 } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('stops heartbeat cleanly without leaving later heartbeat records', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-log-'));
  try {
    const file = path.join(dir, 'run.jsonl');
    const logger = await RunLogger.create(file, 'run');
    const stop = logger.heartbeat(5, () => ({ cellsDone: 4, round: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const before = await readFile(file, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(await readFile(file, 'utf8')).toBe(before);
    const heartbeat = before
      .split('\n')
      .filter((line) => line.includes('heartbeat'))
      .map((line) => JSON.parse(line));
    expect(heartbeat.length).toBeGreaterThan(0);
    expect(heartbeat[0]).toMatchObject({ cellsDone: 4, round: 2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('reports an unwritable logger directory clearly', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-log-'));
  try {
    const blocker = path.join(dir, 'file');
    await writeFile(blocker, 'not a directory');
    await expect(RunLogger.create(path.join(blocker, 'run.jsonl'), 'run')).rejects.toThrow(
      'Unable to create logger directory',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('writes ISO timestamps with the +05:30 offset', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-log-'));
  try {
    const file = path.join(dir, 'run.jsonl');
    await (await RunLogger.create(file, 'run')).stepStarted('step');
    const row = JSON.parse((await readFile(file, 'utf8')).trim());
    expect(row.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+05:30$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
