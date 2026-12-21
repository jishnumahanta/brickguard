import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTargets } from './targets.js';

async function withConfig(contents: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-targets-'));
  const file = path.join(dir, 'targets.json');
  try {
    await writeFile(file, contents);
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('loadTargets', () => {
  it('loads the checked-in config and expands the three seeded targets', async () => {
    const targets = await loadTargets();
    expect(targets.map((target) => target.name)).toEqual([
      'TFT_eSPI',
      'LibSSH-ESP32',
      'GitReleaseOTA',
    ]);
  });
  it('rejects a non-array config', async () =>
    withConfig('{}', async (file) =>
      expect(loadTargets(file)).rejects.toThrow('Targets must be an array'),
    ));
  it('rejects invalid JSON clearly', async () =>
    withConfig('[', async (file) => expect(loadTargets(file)).rejects.toThrow()));
  it('rejects null target entries', async () =>
    withConfig('[null]', async (file) =>
      expect(loadTargets(file)).rejects.toThrow('Invalid target configuration'),
    ));
  it('rejects missing required scalar fields', async () =>
    withConfig('[{"name":"A"}]', async (file) =>
      expect(loadTargets(file)).rejects.toThrow('Invalid target configuration'),
    ));
  it('rejects missing list fields', async () =>
    withConfig(
      '[{"name":"A","repo":"https://github.com/a/b","path":"p","ref":"main"}]',
      async (file) => expect(loadTargets(file)).rejects.toThrow('Invalid target configuration'),
    ));
  it('rejects unknown non-GitHub board URLs', async () =>
    withConfig(
      '[{"name":"A","repo":"https://example.com/a","path":"p","ref":"main","examples":[],"libraries":[],"boards":[],"cores":[]}]',
      async (file) => expect(loadTargets(file)).rejects.toThrow('Invalid target configuration'),
    ));
  it('rejects duplicate names with a useful error', async () => {
    const target = {
      name: 'A',
      repo: 'https://github.com/a/b',
      path: 'p',
      ref: 'main',
      examples: [],
      libraries: [],
      boards: [],
      cores: [],
    };
    await withConfig(JSON.stringify([target, target]), async (file) =>
      expect(loadTargets(file)).rejects.toThrow(/duplicate.*A/i),
    );
  });
  it('rejects blank names', async () => {
    const target = {
      name: ' ',
      repo: 'https://github.com/a/b',
      path: 'p',
      ref: 'main',
      examples: [],
      libraries: [],
      boards: [],
      cores: [],
    };
    await withConfig(JSON.stringify([target]), async (file) =>
      expect(loadTargets(file)).rejects.toThrow(/name/i),
    );
  });
  it('loads a valid minimal config', async () => {
    const target = {
      name: 'A',
      repo: 'https://github.com/a/b',
      path: 'p',
      ref: 'main',
      examples: [],
      libraries: [],
      boards: [],
      cores: [],
    };
    await withConfig(JSON.stringify([target]), async (file) =>
      expect((await loadTargets(file))[0]?.name).toBe('A'),
    );
  });
});
