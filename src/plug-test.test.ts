import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { plugTest, type PlugTestChild } from './plug-test.js';
import type { Target } from './targets.js';

class FakePlugTestChild extends EventEmitter implements PlugTestChild {
  exitCode: number | null = null;

  constructor(private readonly completionCode?: number) {
    super();
    if (completionCode !== undefined) setTimeout(() => this.finish(completionCode, 'SIGTERM'), 0);
  }

  kill(signal: 'SIGKILL'): boolean {
    setTimeout(() => this.finish(null, signal), 0);
    return true;
  }

  private finish(code: number | null, signal: string): void {
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

const target: Target = {
  name: 'TFT_eSPI',
  repo: 'https://github.com/team/TFT_eSPI',
  path: 'work/TFT_eSPI',
  ref: 'main',
  examples: ['examples/Generic/Animated_Eyes_1'],
  libraries: ['work/TFT_eSPI'],
  boards: ['esp32'],
  cores: ['3.3.13', '4.0.0'],
};

let temporaryDirectory = '';
let originalCache: string | undefined;
let originalExitCode = process.exitCode;

afterEach(async () => {
  process.exitCode = originalExitCode;
  if (originalCache === undefined) delete process.env.BRICKGUARD_CACHE;
  else process.env.BRICKGUARD_CACHE = originalCache;
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = '';
});

async function temporaryDirectoryForTest(): Promise<string> {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'brickguard-plug-test-'));
  originalCache = process.env.BRICKGUARD_CACHE;
  originalExitCode = process.exitCode;
  process.env.BRICKGUARD_CACHE = path.join(temporaryDirectory, 'cache');
  return temporaryDirectory;
}

describe('real plug-test orchestration', () => {
  it.each([false, true])(
    'kills and resumes a journaled in-flight build (accepted fix: %s)',
    async (acceptedFix) => {
      const directory = await temporaryDirectoryForTest();
      const runsDir = path.join(directory, 'runs');

      const completed = 'build:TFT_eSPI/Animated_Eyes_1/esp32/3.3.13';
      const inFlight = 'build:TFT_eSPI/Animated_Eyes_1/esp32/4.0.0';
      const oldLog = console.log;
      console.log = () => undefined;
      try {
        await plugTest({
          runsDir,
          workDir: path.join(directory, 'work'),
          timeoutMs: 2_000,
          loadTargets: async () => [target],
          launch: async (args) => {
            const runIndex = args.indexOf('--run-id');
            const selectedRun = runIndex >= 0 ? args[runIndex + 1]! : args[2]!;
            const selectedRound = path.join(runsDir, selectedRun, 'round-1');
            const selectedLog = path.join(runsDir, selectedRun, 'night.log');
            if (args[0] === 'once' && !args.includes('--resume')) {
              await mkdir(selectedRound, { recursive: true });
              await writeFile(
                selectedLog,
                [
                  { event: 'step_started', stepId: completed },
                  { event: 'step_finished', stepId: completed },
                  { event: 'step_started', stepId: inFlight },
                ]
                  .map((record) => JSON.stringify(record))
                  .join('\n') + '\n',
              );
              const journal = [
                { status: 'succeeded', input: { nodeId: completed } },
                { status: 'started', input: { nodeId: inFlight } },
              ];
              await writeFile(
                path.join(selectedRound, 'tool-journal.jsonl'),
                journal.map((record) => JSON.stringify(record)).join('\n') + '\n',
              );
              return new FakePlugTestChild();
            }
            await writeFile(
              selectedLog,
              `${JSON.stringify({ event: 'step_finished', stepId: inFlight })}\n`,
              { flag: 'a' },
            );
            await writeFile(
              path.join(selectedRound, 'MORNING_REPORT.md'),
              [
                '| TFT_eSPI/Animated_Eyes_1 | 3.3.13 | esp32 | PASS | 100 | 1000 |',
                acceptedFix
                  ? '| TFT_eSPI/Animated_Eyes_1 | 4.0.0 | esp32 | PASS | 110 | 1000 |'
                  : '| TFT_eSPI/Animated_Eyes_1 | 4.0.0 | esp32 | FAIL | unknown | unknown |',
                '## Failure groups',
                "- 'VSPI_HOST' was not declared in this scope",
                '## OTA checks',
                '| cell | fits_ota_slot | pass | 24 bytes |',
                '',
              ].join('\n'),
            );
            await writeFile(
              path.join(runsDir, selectedRun, 'report.json'),
              JSON.stringify({
                results: [
                  { cellId: 'TFT_eSPI/Animated_Eyes_1/esp32/3.3.13', ok: true },
                  { cellId: inFlight.slice('build:'.length), ok: acceptedFix },
                ],
                groups: [
                  {
                    signature: "<path>:<n>:<n>: error: 'VSPI_HOST' was not declared",
                    cells: [inFlight.slice('build:'.length)],
                  },
                ],
                fixes: acceptedFix ? [{ status: 'accepted', checks: [{ status: 'pass' }] }] : [],
              }),
            );
            return new FakePlugTestChild(0);
          },
        });
        const runFolders = await readdir(runsDir);
        const runDir = path.join(runsDir, runFolders[0]!);
        expect(await readFile(path.join(runDir, 'plug-test-result.txt'), 'utf8')).toContain(
          'PASS in-flight build journaled and resumed',
        );
        const result = await readFile(path.join(runDir, 'plug-test-result.txt'), 'utf8');
        expect(result).toContain('PASS in-flight build journaled and resumed');
        expect(result).toContain('PASS TFT 4.0.0 failure and resolution are recorded');
        expect(await readFile(path.join(runDir, 'night.log'), 'utf8')).toContain(inFlight);
      } finally {
        console.log = oldLog;
      }
    },
  );

  it('reports when the real process exits before any build starts', async () => {
    const directory = await temporaryDirectoryForTest();
    await expect(
      plugTest({
        runsDir: path.join(directory, 'runs'),
        workDir: path.join(directory, 'work'),
        timeoutMs: 1_000,
        loadTargets: async () => [target],
        launch: async () => new FakePlugTestChild(2),
      }),
    ).rejects.toThrow('Initial run exited before a build started (code 2).');
  });

  it('requires an explicit Arduino cache path before launching child processes', async () => {
    const directory = await temporaryDirectoryForTest();
    delete process.env.BRICKGUARD_CACHE;
    await expect(
      plugTest({ runsDir: path.join(directory, 'runs'), launch: () => new FakePlugTestChild() }),
    ).rejects.toThrow('Set BRICKGUARD_CACHE');
  });
});
