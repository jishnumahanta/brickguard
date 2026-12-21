import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCell, parseSizeLine, type Runner } from './arduino.js';
import type { Cell } from './matrix.js';

const cell: Cell = {
  id: 'Example/Demo/esp32/4.0.0',
  target: 'Example',
  example: 'examples/Demo',
  board: 'esp32',
  core: '4.0.0',
  sketch: 'work/Demo',
  libraries: ['work/lib'],
};

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-arduino-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('parseSizeLine', () => {
  it('parses normal Arduino storage output', () => {
    expect(
      parseSizeLine(
        'Sketch uses 1054356 bytes (80%) of program storage space. Maximum is 1310720 bytes.',
      ),
    ).toEqual({ sketchBytes: 1054356, maxBytes: 1310720 });
  });
  it('parses thousands separators', () => {
    expect(
      parseSizeLine(
        'Sketch uses 1,054,356 bytes (80%) of program storage space. Maximum is 1,310,720 bytes.',
      ),
    ).toEqual({ sketchBytes: 1054356, maxBytes: 1310720 });
  });
  it('returns null for unrelated output', () =>
    expect(parseSizeLine('compile complete')).toBeNull());
  it('returns null for malformed size lines', () =>
    expect(parseSizeLine('Sketch uses many bytes')).toBeNull());
});

describe('buildCell', () => {
  it('refuses to build when the requested core data directory is missing', async () =>
    withTempDir(async (dir) => {
      await expect(buildCell(cell, undefined, dir)).rejects.toThrow(
        'Arduino core data directory does not exist for 4.0.0',
      );
    }));
  it('collects sizes and chooses only the app binary', async () =>
    withTempDir(async (dir) => {
      const runner: Runner = async (_command, args) => {
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        await writeFile(path.join(buildDir, 'firmware.ino.merged.bin'), 'merged');
        await writeFile(path.join(buildDir, 'firmware.ino.bin'), 'app');
        return {
          stdout:
            'Sketch uses 1,000 bytes (10%) of program storage space. Maximum is 10,000 bytes.',
          stderr: '',
          code: 0,
        };
      };
      const result = await buildCell(cell, runner, dir);
      expect(result).toMatchObject({ ok: true, sketchBytes: 1000, maxBytes: 10000 });
      expect(result.binPath).toBe(path.join(result.buildDir, 'firmware.ino.bin'));
    }));
  it('sets isolated data and user directories per core', async () =>
    withTempDir(async (dir) => {
      let env: NodeJS.ProcessEnv = {};
      const runner: Runner = async (_command, _args, options) => {
        env = options.env;
        return { stdout: '', stderr: '', code: 0 };
      };
      await buildCell(cell, runner, dir);
      expect(env.ARDUINO_DIRECTORIES_DATA).toBe(path.join(dir, 'core-4.0.0'));
      expect(env.ARDUINO_DIRECTORIES_USER).toBe(path.join(dir, 'user-4.0.0'));
    }));
  it('returns nonzero status even when there is no output', async () =>
    withTempDir(async (dir) => {
      const runner: Runner = async () => ({ stdout: '', stderr: '', code: 7 });
      const result = await buildCell(cell, runner, dir);
      expect(result).toMatchObject({
        ok: false,
        exitCode: 7,
        errors: [],
        sketchBytes: null,
        maxBytes: null,
      });
    }));
  it('collects at most the first ten error lines including realistic compiler errors', async () =>
    withTempDir(async (dir) => {
      const lines = [
        "TFT_eSPI/Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?",
        'LibSSH-ESP32/src/libssh/libmbedcrypto.h:34:10: fatal error: mbedtls/cipher.h: No such file or directory',
        ...Array.from({ length: 12 }, (_, index) => `error: sample ${index}`),
      ];
      const runner: Runner = async () => ({ stdout: lines.join('\n'), stderr: '', code: 1 });
      const result = await buildCell(cell, runner, dir);
      expect(result.errors).toHaveLength(10);
      expect(result.errors[0]).toContain('VSPI_HOST');
      expect(result.errors[1]).toContain('mbedtls/cipher.h');
    }));
  it('retains reported output on runner errors', async () =>
    withTempDir(async (dir) => {
      const runner: Runner = async () => {
        throw Object.assign(new Error('timed out'), {
          code: 2,
          stdout: 'warning',
          stderr: 'fatal error: timeout',
        });
      };
      const result = await buildCell(cell, runner, dir);
      expect(result).toMatchObject({ ok: false, exitCode: 2 });
      expect(result.errors).toContain('fatal error: timeout');
    }));
  it('handles timeout errors without output', async () =>
    withTempDir(async (dir) => {
      const runner: Runner = async () => {
        throw new Error('Command timed out');
      };
      const result = await buildCell(cell, runner, dir);
      expect(result).toMatchObject({ ok: false, exitCode: 1, errors: [] });
    }));
  it('does not select a merged binary when it is the only file', async () =>
    withTempDir(async (dir) => {
      const runner: Runner = async (_command, args) => {
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        await writeFile(path.join(buildDir, 'only.ino.merged.bin'), 'merged');
        return { stdout: '', stderr: '', code: 0 };
      };
      expect((await buildCell(cell, runner, dir)).binPath).toBeNull();
    }));
  it('passes the configured sketch and library arguments', async () =>
    withTempDir(async (dir) => {
      let args: string[] = [];
      const runner: Runner = async (_command, received) => {
        args = received;
        return { stdout: '', stderr: '', code: 0 };
      };
      await buildCell(cell, runner, dir);
      expect(args).toContain('--clean');
      expect(args).toContain('--library');
      expect(args).toContain('work/lib');
      expect(args).toContain('work/Demo');
    }));
});
