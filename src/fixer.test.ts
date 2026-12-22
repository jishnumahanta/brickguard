import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Runner, CellResult } from './arduino.js';
import type { Cell } from './matrix.js';
import type { Target } from './targets.js';
import { fixFailureGroup, runSonarSelfFix, type FixFailureOptions } from './fixer.js';
import type { TirionProcessRunner } from './tirion-worker.js';
import { SonarClient } from './sonar.js';

const execFileAsync = promisify(execFile);

function cleanScanResult(): { stdout: string; stderr: string; exitCode: number } {
  return {
    stdout: JSON.stringify({
      data: {
        outcome: 'clean',
        complete: true,
        findings: [],
        reviewed_examples: [],
        scanned_files: 1,
      },
    }),
    stderr: '',
    exitCode: 0,
  };
}
const target: Target = {
  name: 'TFT_eSPI',
  repo: 'https://github.com/jishnumahanta/TFT_eSPI',
  path: 'ignored',
  ref: 'main',
  examples: ['examples/Demo'],
  libraries: [],
  boards: ['esp32'],
  cores: ['3.3.13', '4.0.0'],
};
const oldCell: Cell = {
  id: 'TFT_eSPI/Demo/esp32/3.3.13',
  target: 'TFT_eSPI',
  example: 'examples/Demo',
  board: 'esp32',
  core: '3.3.13',
  sketch: '',
  libraries: [],
};
const newCell: Cell = { ...oldCell, id: 'TFT_eSPI/Demo/esp32/4.0.0', core: '4.0.0' };
const oldResult: CellResult = {
  cellId: oldCell.id,
  ok: true,
  exitCode: 0,
  durationMs: 1,
  errors: [],
  sketchBytes: 100,
  maxBytes: 1000,
  buildDir: '',
  binPath: null,
};
const newFailure: CellResult = {
  ...oldResult,
  cellId: newCell.id,
  ok: false,
  exitCode: 1,
  errors: ["TFT_eSPI.cpp:7: error: 'VSPI_HOST' was not declared"],
  sketchBytes: null,
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args]);
  return result.stdout.trim();
}

async function withRepo(
  run: (options: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'brickguard-fixer-'));
  try {
    await run(await fixture(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fixture(
  root: string,
  overrides: {
    runner?: Runner;
    worker?: TirionProcessRunner;
    sonarClient?: SonarClient;
    maxChangedLines?: number;
    sonarProject?: string;
  } = {},
): Promise<{
  root: string;
  sourceCheckout: string;
  commitSha: string;
  runner: Runner;
  worker: TirionProcessRunner;
  options: FixFailureOptions;
}> {
  const sourceCheckout = path.join(root, 'repo');
  await mkdir(path.join(sourceCheckout, 'examples', 'Demo'), { recursive: true });
  await writeFile(path.join(sourceCheckout, 'examples', 'Demo', 'Demo.ino'), 'void setup() {}\n');
  await writeFile(path.join(sourceCheckout, 'TFT.cpp'), 'const int pin = 1;\n');
  await git(root, 'init', sourceCheckout);
  await git(sourceCheckout, 'config', 'user.name', 'Test Author');
  await git(sourceCheckout, 'config', 'user.email', 'test@example.test');
  await git(sourceCheckout, 'add', '.');
  await git(sourceCheckout, 'commit', '-m', 'base target');
  const commitSha = await git(sourceCheckout, 'rev-parse', 'HEAD');
  const runner: Runner =
    overrides.runner ??
    (async (_command, args) => {
      const buildDir = args[args.indexOf('--build-path') + 1]!;
      await mkdir(buildDir, { recursive: true });
      const image = new Uint8Array(24);
      image[0] = 0xe9;
      image[1] = 3;
      image[12] = 0;
      await writeFile(path.join(buildDir, 'app.ino.bin'), image);
      return {
        stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
        stderr: '',
        code: 0,
      };
    });
  const worker: TirionProcessRunner =
    overrides.worker ??
    (async (input) => {
      if (input.args[0] === 'secrets') {
        expect(input.args).toEqual([
          'secrets',
          'scan',
          input.cwd,
          '--json',
          '--all',
          '--untracked',
          '--include',
          'TFT.cpp',
        ]);
        return {
          stdout: JSON.stringify({
            data: {
              outcome: 'clean',
              complete: true,
              findings: [],
              reviewed_examples: [],
              scanned_files: 1,
            },
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      await writeFile(
        path.join(input.cwd, 'TFT.cpp'),
        'const int pin = 2; // compatible with both cores\n',
      );
      await mkdir(path.join(input.cwd, '.brickguard-build', '4.0.0'), { recursive: true });
      await writeFile(path.join(input.cwd, '.brickguard-build', '4.0.0', 'compile.log'), 'ignored');
      return {
        stdout: JSON.stringify({
          session_id: 'session-fixer-test',
          outcome: { status: 'ok' },
          exit_code: 0,
          final_text: 'Updated TFT.cpp. Kept the old core behavior. Added version-safe access.',
          usage: {
            session: {
              input_tokens: 100,
              output_tokens: 10,
              estimated_usd_micros: 2755,
              subscription_covered_usd_micros: 2755,
            },
          },
        }),
        stderr: '',
        exitCode: 0,
      };
    });
  return {
    root,
    sourceCheckout,
    commitSha,
    runner,
    worker,
    options: {
      group: { signature: "'VSPI_HOST' was not declared", cells: [newCell.id] },
      target,
      cells: [oldCell, newCell],
      results: [oldResult, newFailure],
      commitSha,
      sourceCheckout,
      cacheRoot: path.join(root, 'cache'),
      worktreeRoot: path.join(root, 'worktrees'),
      runDir: path.join(root, 'runs', 'run-test'),
      runId: 'run-test',
      runner,
      processRunner: worker,
      maxChangedLines: overrides.maxChangedLines ?? 60,
      sonarProject: overrides.sonarProject,
      sonarClient: overrides.sonarClient,
    },
  };
}

describe('isolated fixer and verifier', () => {
  it('commits a verified repair in a separate worktree and writes proof plus patch', async () => {
    await withRepo(async ({ options, sourceCheckout, root }) => {
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('accepted');
      expect(outcome.estimatedCostUsd).toBe(0.002755);
      expect(outcome.branch).toMatch(/^brickguard\/fix-[a-f0-9]{8}$/);
      expect(outcome.sessionId).toBe('session-fixer-test');
      expect(outcome.checks.map((check) => check.name)).toContain(
        'new_core_build:TFT_eSPI/Demo/esp32/4.0.0',
      );
      expect(outcome.checks.find((check) => check.name === 'secrets_scan')?.status).toBe('pass');
      expect(outcome.checks.find((check) => check.name === 'small_source_diff')?.status).toBe(
        'pass',
      );
      expect(outcome.checks.find((check) => check.name === 'allowed_files_only')?.status).toBe(
        'pass',
      );
      const excludePath = path.resolve(
        outcome.worktree!,
        await git(outcome.worktree!, 'rev-parse', '--git-path', 'info/exclude'),
      );
      expect(await readFile(excludePath, 'utf8')).toContain('.brickguard-build/');
      expect(await readFile(outcome.patchPath!, 'utf8')).not.toContain('.brickguard-build');
      expect(outcome.checks.find((check) => check.name === 'sonarqube_gate')?.status).toBe(
        'skipped',
      );
      expect(outcome.proofPath).toBe(
        path.join(root, 'runs', 'run-test', 'fixes', outcome.signature8, 'proof.json'),
      );
      expect((await readFile(outcome.patchPath!, 'utf8')).length).toBeGreaterThan(0);
      expect(await git(sourceCheckout, 'rev-parse', 'HEAD')).toBe(options.commitSha);
      expect(await git(outcome.worktree!, 'log', '-1', '--format=%s')).toContain(
        'restore 4.0.0 build',
      );
      const proof = JSON.parse(await readFile(outcome.proofPath!, 'utf8')) as {
        checks: Array<{ name: string }>;
      };
      expect(proof.checks.map((check) => check.name)).toContain('ota_image_safety');
    });
  });

  it('skips a failure when no passing baseline core exists', async () => {
    await withRepo(async ({ options }) => {
      options.results = [newFailure];
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('skipped');
      expect(outcome.worktree).toBeNull();
      expect(outcome.detail).toContain('No failed new-core cell');
    });
  });

  it('keeps a rejected worktree and proof when the secrets scan finds a credential', async () => {
    await withRepo(async ({ options, root }) => {
      let repairs = 0;
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets')
          return {
            stdout: JSON.stringify({
              data: {
                outcome: 'findings',
                complete: true,
                findings: [{ path: 'TFT.cpp', rule: 'token', location: 'line 1' }],
                reviewed_examples: [],
                scanned_files: 1,
              },
            }),
            stderr: '',
            exitCode: 1,
          };
        repairs += 1;
        await writeFile(path.join(input.cwd, 'TFT.cpp'), `const int pin = ${repairs};\n`);
        return {
          stdout: JSON.stringify({
            session_id: `session-${repairs}`,
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(repairs).toBe(3);
      expect(outcome.rejectionReasons.join(' ')).toContain('secrets_scan');
      expect(outcome.worktree).toBeTruthy();
      expect(outcome.proofPath).toContain(path.join(root, 'runs', 'run-test', 'fixes'));
      const proofText = await readFile(outcome.proofPath!, 'utf8');
      expect(proofText).toContain('rejectionReasons');
      expect(proofText).toContain('findings=1');
      expect(proofText).not.toContain('correction_digest');
    });
  });

  it('records supervised worker startup errors and keeps the rejected worktree', async () => {
    await withRepo(async ({ options }) => {
      options.maxAttempts = 1;
      const events: string[] = [];
      options.processRunner = async () => {
        throw new Error('Tirion launch failed');
      };
      options.onEvent = async (event) => {
        events.push(event);
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.rejectionReasons.join(' ')).toContain('Tirion worker failed');
      expect(events).toContain('fixer.worker_failed');
      expect(outcome.worktree).toBeTruthy();
    });
  });

  it('reuses a retained clean worktree for a later verified attempt', async () => {
    await withRepo(async ({ options, root, worker }) => {
      options.maxAttempts = 1;
      options.processRunner = async () => {
        throw new Error('Tirion launch failed');
      };
      const first = await fixFailureGroup(options);
      expect(first.status).toBe('rejected');
      expect(first.worktree).toBeTruthy();
      const retainedWorktree = first.worktree;
      const retainedBranch = first.branch;

      options.runId = 'retry-run';
      options.runDir = path.join(root, 'runs', 'retry-run');
      options.processRunner = worker;
      const second = await fixFailureGroup(options);
      expect(second.status).toBe('accepted');
      expect(second.worktree).toBe(retainedWorktree);
      expect(second.branch).toBe(retainedBranch);
    });
  });

  it('reuses a retained worktree addressed through a symlink', async () => {
    await withRepo(async ({ options, root }) => {
      const realWorktreeRoot = path.join(root, 'real-worktrees');
      const linkedWorktreeRoot = path.join(root, 'linked-worktrees');
      await mkdir(realWorktreeRoot);
      await symlink(realWorktreeRoot, linkedWorktreeRoot);
      options.worktreeRoot = linkedWorktreeRoot;

      const first = await fixFailureGroup(options);
      expect(first.status).toBe('accepted');

      options.runId = 'symlink-retry-run';
      options.runDir = path.join(root, 'runs', 'symlink-retry-run');
      const second = await fixFailureGroup(options);

      expect(second.status).toBe('accepted');
      expect(second.worktree).toBe(first.worktree);
      expect(second.branch).toBe(first.branch);
    });
  });

  it('re-verifies a retained committed fix without creating a duplicate commit', async () => {
    await withRepo(async ({ options, worker }) => {
      let workerCalls = 0;
      options.processRunner = async (input) => {
        if (input.args[0] !== 'secrets') workerCalls += 1;
        return worker(input);
      };
      const first = await fixFailureGroup(options);
      expect(first.status).toBe('accepted');
      const originalHead = await git(first.worktree!, 'rev-parse', 'HEAD');

      options.runId = 'reverify-run';
      options.runDir = path.join(path.dirname(options.runDir), 'reverify-run');
      const second = await fixFailureGroup(options);

      expect(second.status).toBe('accepted');
      expect(second.detail).toContain('passed all verifier checks again');
      expect(workerCalls).toBe(1);
      expect(await git(second.worktree!, 'rev-parse', 'HEAD')).toBe(originalHead);
      const proof = JSON.parse(await readFile(second.proofPath!, 'utf8')) as {
        reusedPriorProofPath?: string;
      };
      expect(proof.reusedPriorProofPath).toContain(path.join('run-test', 'fixes'));
      expect(await readFile(second.patchPath!, 'utf8')).toContain('TFT.cpp');
    });
  });

  it('keeps a local verified commit when push is refused for another origin owner', async () => {
    await withRepo(async ({ options, sourceCheckout }) => {
      await git(
        sourceCheckout,
        'remote',
        'add',
        'origin',
        'https://github.com/someone-else/TFT_eSPI.git',
      );
      options.push = true;
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('accepted');
      expect(outcome.pullRequestUrl).toBeUndefined();
      expect(outcome.detail).toContain('origin is not owned by jishnumahanta');
      expect(await git(outcome.worktree!, 'log', '-1', '--format=%s')).toContain(
        'restore 4.0.0 build',
      );
    });
  });

  it('honors the one-attempt cap for the real demo path', async () => {
    await withRepo(async ({ options }) => {
      options.maxAttempts = 1;
      let repairs = 0;
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets')
          return { stdout: 'Finding: exposed key', stderr: '', exitCode: 0 };
        repairs += 1;
        await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\\n');
        return {
          stdout: JSON.stringify({
            session_id: 'one-attempt',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(repairs).toBe(1);
    });
  });

  it('rejects a worker task that returns a nonzero result without claiming verification', async () => {
    await withRepo(async ({ options }) => {
      options.maxAttempts = 1;
      options.processRunner = async () => ({
        stdout: JSON.stringify({
          session_id: 'failed-session',
          outcome: { status: 'failed' },
          exit_code: 2,
          final_text: 'failed',
          error: 'Permission denied by fail-on-ask.',
          usage: {},
        }),
        stderr: 'worker failed',
        exitCode: 2,
      });
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.rejectionReasons).toContain(
        'Tirion exited with code 2: Permission denied by fail-on-ask.',
      );
      expect(outcome.checks).toEqual([]);
    });
  });

  it('records permission denials and feeds the exact reason into the next attempt', async () => {
    await withRepo(async ({ options, root }) => {
      options.maxAttempts = 2;
      const prompts: string[] = [];
      const events: string[] = [];
      let workerCalls = 0;
      options.onEvent = async (event) => {
        events.push(event);
      };
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        workerCalls += 1;
        prompts.push(input.args[input.args.indexOf('--prompt') + 1] ?? '');
        if (workerCalls === 1)
          return {
            stdout: JSON.stringify({
              session_id: 'permission-denied',
              outcome: { status: 'failed' },
              exit_code: 1,
              final_text: '',
              error: 'non-interactive prompt requested permission allow = ["Edit(/outside)"]',
              usage: {},
            }),
            stderr: '',
            exitCode: 1,
          };
        await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\n');
        return {
          stdout: JSON.stringify({
            session_id: 'permission-recovered',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('accepted');
      expect(outcome.permissionDenials).toEqual([
        'non-interactive prompt requested permission allow = ["Edit(/outside)"]',
      ]);
      expect(prompts[1]).toContain('Previous Tirion permission denial (do not repeat it)');
      expect(prompts[1]).toContain('allow = ["Edit(/outside)"]');
      expect(events).toContain('fixer.permission_denied');
      const proof = JSON.parse(await readFile(outcome.proofPath!, 'utf8')) as {
        permissionDenials?: string[];
      };
      expect(proof.permissionDenials).toEqual(outcome.permissionDenials);
      expect(outcome.proofPath).toContain(path.join(root, 'runs', 'run-test', 'fixes'));
    });
  });

  it('reports and rejects regression on the passing baseline core', async () => {
    await withRepo(async ({ options }) => {
      options.runner = async (_command, args, context) => {
        if (context.env.ARDUINO_DIRECTORIES_DATA?.endsWith('core-3.3.13'))
          return { stdout: 'error: old core regression', stderr: '', code: 1 };
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        const image = new Uint8Array(24);
        image[0] = 0xe9;
        await writeFile(path.join(buildDir, 'app.ino.bin'), image);
        return {
          stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
          stderr: '',
          code: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.checks.find((check) => check.name.startsWith('baseline_build:'))?.status).toBe(
        'fail',
      );
    });
  });

  it('rejects a diff over the configured changed-line budget', async () => {
    await withRepo(async ({ options }) => {
      options.maxChangedLines = 2;
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        await writeFile(
          path.join(input.cwd, 'TFT.cpp'),
          Array.from({ length: 8 }, (_, index) => `const int p${index} = ${index};`).join('\n'),
        );
        return {
          stdout: JSON.stringify({
            session_id: 'long-diff',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.checks.find((check) => check.name === 'small_source_diff')?.status).toBe(
        'fail',
      );
    });
  });

  it('rejects edits to test files even when all builds pass', async () => {
    await withRepo(async ({ options }) => {
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        await writeFile(path.join(input.cwd, 'new.test.ts'), 'it("new", () => {});\n');
        return {
          stdout: JSON.stringify({
            session_id: 'test-edit',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.checks.find((check) => check.name === 'allowed_files_only')?.status).toBe(
        'fail',
      );
    });
  });

  it('rejects SonarQube failures when the target has a configured mapping', async () => {
    await withRepo(async ({ options }) => {
      options.sonarProject = 'owner_project';
      options.sonarClient = new SonarClient({
        fetch: async (input) =>
          String(input).includes('qualitygates')
            ? new Response(JSON.stringify({ projectStatus: { status: 'ERROR' } }), { status: 200 })
            : new Response(JSON.stringify({ paging: { total: 0 }, issues: [] }), { status: 200 }),
      });
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('rejected');
      expect(outcome.checks.find((check) => check.name === 'sonarqube_gate')).toMatchObject({
        status: 'fail',
      });
    });
  });

  it('accepts a Sonar self-fix only after real named test, lint and audit checks pass', async () => {
    await withRepo(async ({ options, sourceCheckout, root }) => {
      const commands: string[][] = [];
      const selfFix = await runSonarSelfFix({
        runId: 'run-test',
        round: 2,
        runDir: options.runDir,
        worktreeRoot: path.join(root, 'self-worktrees'),
        sourceCheckout,
        sonarProject: 'jishnumahanta_brickguard',
        gateStatus: 'ERROR',
        issues: [
          {
            rule: 'typescript:S1',
            severity: 'MAJOR',
            message: 'unsafe input',
            component: 'src/a.ts',
            line: 4,
          },
        ],
        processRunner: async (input) => {
          await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\n');
          return {
            stdout: JSON.stringify({
              session_id: 'self-session',
              outcome: { status: 'ok' },
              exit_code: 0,
              final_text: 'done',
              usage: { input_tokens: 12 },
            }),
            stderr: '',
            exitCode: 0,
          };
        },
        checkRunner: async (_worktree, args) => {
          commands.push(args);
          return { stdout: `${args.join(' ')} passed`, stderr: '', code: 0 };
        },
      });
      expect(selfFix.status).toBe('accepted');
      expect(selfFix.branch).toBe('brickguard/self-fix-2');
      expect(selfFix.checks.map((check) => check.name)).toEqual([
        'tests',
        'lint',
        'audit',
        'source_changes',
      ]);
      expect(commands).toEqual([['test'], ['run', 'lint'], ['audit', '--audit-level=high']]);
      expect(await readFile(selfFix.patchPath!, 'utf8')).toContain('TFT.cpp');
      expect(await git(sourceCheckout, 'rev-parse', 'HEAD')).toBe(options.commitSha);
      expect(selfFix.proofPath).toContain(
        path.join(root, 'runs', 'run-test', 'fixes', 'self-fix-2'),
      );
    });
  });

  it('resumes the same Sonar worker session with test failures on the next repair attempt', async () => {
    await withRepo(async ({ options, sourceCheckout, root }) => {
      let workerCalls = 0;
      let checkCalls = 0;
      options.processRunner = async (input) => {
        workerCalls += 1;
        if (workerCalls === 2) expect(input.args).toContain('self-fix-session');
        await writeFile(path.join(input.cwd, 'TFT.cpp'), `const int pin = ${workerCalls};\n`);
        return {
          stdout: JSON.stringify({
            session_id: 'self-fix-session',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const selfFix = await runSonarSelfFix({
        runId: 'run-test',
        round: 3,
        runDir: options.runDir,
        worktreeRoot: path.join(root, 'self-worktrees'),
        sourceCheckout,
        sonarProject: 'project',
        gateStatus: 'ERROR',
        issues: [],
        processRunner: options.processRunner,
        checkRunner: async () => {
          checkCalls += 1;
          return {
            stdout: '',
            stderr: checkCalls === 1 ? 'test failure' : '',
            code: checkCalls === 1 ? 1 : 0,
          };
        },
      });
      expect(selfFix.status).toBe('accepted');
      expect(workerCalls).toBe(2);
      expect(checkCalls).toBe(6);
    });
  });

  it('preserves a failed Sonar self-fix worktree and reports the failed audit gate', async () => {
    await withRepo(async ({ options, sourceCheckout, root }) => {
      const selfFix = await runSonarSelfFix({
        runId: 'run-test',
        round: 4,
        runDir: options.runDir,
        worktreeRoot: path.join(root, 'self-worktrees'),
        sourceCheckout,
        sonarProject: 'project',
        gateStatus: 'ERROR',
        issues: [],
        processRunner: async (input) => {
          await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\n');
          return {
            stdout: JSON.stringify({
              session_id: 'self-fail',
              outcome: { status: 'ok' },
              exit_code: 0,
              final_text: 'done',
              usage: {},
            }),
            stderr: '',
            exitCode: 0,
          };
        },
        checkRunner: async (_worktree, args) => ({
          stdout: args[0] ?? '',
          stderr: 'audit rejected',
          code: args[0] === 'audit' ? 1 : 0,
        }),
      });
      expect(selfFix.status).toBe('rejected');
      expect(selfFix.worktree).toBeTruthy();
      expect(selfFix.checks.find((check) => check.name === 'audit')?.status).toBe('fail');
      expect(await readFile(selfFix.proofPath!, 'utf8')).toContain('rejectionReasons');
    });
  });

  it('retries a provider-disconnect exit 75 once inside the worker attempt', async () => {
    await withRepo(async ({ options }) => {
      let workerCalls = 0;
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        workerCalls += 1;
        if (workerCalls === 1)
          return {
            stdout: JSON.stringify({
              session_id: 'disconnect',
              outcome: { status: 'failed' },
              exit_code: 75,
              final_text: '',
              usage: {},
            }),
            stderr: '',
            exitCode: 75,
          };
        await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\n');
        return {
          stdout: JSON.stringify({
            session_id: 'connected',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('accepted');
      expect(workerCalls).toBe(2);
      expect(outcome.sessionId).toBe('connected');
    });
  });

  it('records the exact supervised build prompt constraints and uses the worktree as cwd', async () => {
    await withRepo(async ({ options, sourceCheckout }) => {
      let prompt = '';
      let worktree = '';
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        worktree = input.cwd;
        prompt = input.args[input.args.indexOf('--prompt') + 1] ?? '';
        expect(input.cwd).not.toBe(sourceCheckout);
        expect(input.args).toEqual([
          '--prompt',
          prompt,
          '--cd',
          input.cwd,
          '--mode',
          'build',
          '--access',
          'workspace',
          '--shell-sandbox',
          'external',
          '--format',
          'result-json',
          '--prompt-permission-mode',
          'fail-on-ask',
          '--timeout',
          '1500',
          '--max-model-requests',
          '80',
          '--build-provider-profile',
          'openai',
          '--build-base-model',
          'gpt-5.6-luna',
        ]);
        expect(input.args).toContain('--mode');
        expect(input.args).toContain('build');
        expect(input.args).toContain('--access');
        expect(input.args).toContain('workspace');
        expect(input.args).toContain('fail-on-ask');
        await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\n');
        return {
          stdout: JSON.stringify({
            session_id: 'prompt-check',
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      await fixFailureGroup(options);
      expect(prompt).toContain('arduino-cli compile --clean');
      expect(prompt).toContain('Exact baseline-core verification command');
      expect(prompt).toContain(
        'ARDUINO_DIRECTORIES_DATA=' + path.join(options.cacheRoot, 'core-3.3.13'),
      );
      expect(prompt).toContain(path.join(worktree, '.brickguard-build', '4.0.0'));
      expect(prompt).toContain(path.join(worktree, '.brickguard-build', '3.3.13'));
      expect(prompt).not.toContain(path.join(path.dirname(worktree), '.tirion-build'));
      expect(prompt).toContain(`--library ${worktree}`);
      expect(prompt).toContain('VSPI_HOST');
      expect(prompt).toContain('keep the code compiling on the OLD core too');
      expect(prompt).toContain('ESP_ARDUINO_VERSION_VAL(4, 0, 0)');
      expect(prompt).toContain('enums such as SPI3_HOST cannot be tested with #if defined');
      expect(prompt).toContain('exactly 3 sentences');
      expect(prompt).toContain('MUST run it too');
      expect(prompt).not.toContain('do not run any build command');
    });
  });

  it('resets a failed build attempt and sends its rejection plus diff to the next prompt', async () => {
    await withRepo(async ({ options }) => {
      options.maxAttempts = 2;
      let workerCalls = 0;
      const prompts: string[] = [];
      options.processRunner = async (input) => {
        if (input.args[0] === 'secrets') return cleanScanResult();
        workerCalls += 1;
        prompts.push(input.args[input.args.indexOf('--prompt') + 1] ?? '');
        if (workerCalls === 2)
          expect(await readFile(path.join(input.cwd, 'TFT.cpp'), 'utf8')).toBe(
            'const int pin = 1;\n',
          );
        await writeFile(
          path.join(input.cwd, 'TFT.cpp'),
          workerCalls === 1 ? '#if defined(SPI3_HOST)\n' : 'const int pin = 2;\n',
        );
        return {
          stdout: JSON.stringify({
            session_id: `reliability-${workerCalls}`,
            outcome: { status: 'ok' },
            exit_code: 0,
            final_text: 'done',
            usage: {},
          }),
          stderr: '',
          exitCode: 0,
        };
      };
      options.runner = async (_command, args, context) => {
        const failedBuild =
          workerCalls === 1 && context.env.ARDUINO_DIRECTORIES_DATA?.endsWith('core-4.0.0');
        if (failedBuild) return { stdout: 'error: SPI3_HOST is not a macro', stderr: '', code: 1 };
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        const image = new Uint8Array(24);
        image[0] = 0xe9;
        image[1] = 3;
        image[12] = 0;
        await writeFile(path.join(buildDir, 'app.ino.bin'), image);
        return {
          stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
          stderr: '',
          code: 0,
        };
      };
      const outcome = await fixFailureGroup(options);
      expect(outcome.status).toBe('accepted');
      expect(workerCalls).toBe(2);
      expect(prompts[1]).toContain('Verifier rejection reasons to address');
      expect(prompts[1]).toContain('Previous attempt diff:');
      expect(prompts[1]).toContain('#if defined(SPI3_HOST)');
    });
  });
});
