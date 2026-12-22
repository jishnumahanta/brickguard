import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Cell } from './matrix.js';
export interface CellResult {
  cellId: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  errors: string[];
  sketchBytes: number | null;
  maxBytes: number | null;
  buildDir: string;
  binPath: string | null;
}
export type Runner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string; code: number }>;
const defaultRunner: Runner = async (command, args, options) => {
  const r = await promisify(execFile)(command, args, {
    env: options.env,
    signal: options.signal,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { stdout: r.stdout, stderr: r.stderr, code: 0 };
};
/** Parses Arduino CLI program-storage usage output, including grouped digits. */
export function parseSizeLine(text: string): { sketchBytes: number; maxBytes: number } | null {
  const match = text.match(
    /Sketch uses ([\d,]+) bytes \([\d.]+%\) of program storage space\. Maximum is ([\d,]+) bytes\./,
  );
  if (!match) return null;
  return {
    sketchBytes: Number(match[1]!.replaceAll(',', '')),
    maxBytes: Number(match[2]!.replaceAll(',', '')),
  };
}
export async function buildCell(
  cell: Cell,
  runner: Runner = defaultRunner,
  cacheRoot = process.env.BRICKGUARD_CACHE ?? '/Volumes/MacStorage/Coding/brickguard-cache',
  signal?: AbortSignal,
): Promise<CellResult> {
  const dataDir = path.join(cacheRoot, `core-${cell.core}`);
  if (runner === defaultRunner) {
    try {
      await access(dataDir);
    } catch {
      throw new Error(`Arduino core data directory does not exist for ${cell.core}: ${dataDir}`);
    }
  }
  const buildDir = path.resolve(cacheRoot, 'build', cell.id.replaceAll('/', '_'));
  const started = Date.now();
  const args = [
    'compile',
    '--clean',
    '-b',
    `esp32:esp32:${cell.board}`,
    ...cell.libraries.flatMap((l) => ['--library', l]),
    cell.sketch,
    '--build-path',
    buildDir,
  ];
  let out = '';
  let code = 1;
  try {
    const r = await runner('arduino-cli', args, {
      env: {
        ...process.env,
        ARDUINO_DIRECTORIES_DATA: path.join(cacheRoot, `core-${cell.core}`),
        ARDUINO_DIRECTORIES_USER: path.join(cacheRoot, `user-${cell.core}`),
      },
      signal,
    });
    out = r.stdout + '\n' + r.stderr;
    code = r.code;
  } catch (e) {
    if (signal?.aborted) throw e;
    const failure = e as Error & { code?: number; stdout?: string; stderr?: string };
    out = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}\n${failure.message}`;
    code = typeof failure.code === 'number' ? failure.code : 1;
  }
  let bins: string[] = [];
  try {
    bins = (await readdir(buildDir)).filter(
      (f) => f.endsWith('.ino.bin') && !f.endsWith('.merged.bin'),
    );
  } catch {}
  const size = parseSizeLine(out);
  return {
    cellId: cell.id,
    ok: code === 0,
    exitCode: code,
    durationMs: Date.now() - started,
    errors: out
      .split(/\r?\n/)
      .filter((x) => /error/i.test(x))
      .slice(0, 10),
    sketchBytes: size?.sketchBytes ?? null,
    maxBytes: size?.maxBytes ?? null,
    buildDir,
    binPath: bins[0] ? path.join(buildDir, bins[0]) : null,
  };
}
