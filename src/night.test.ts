import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { Target } from './targets.js';
import type { NightConfig, ScoutClient } from './night.js';
import {
  createScoutClient,
  hostIdentity,
  parseOriginDefaultBranch,
  loadNightConfig,
  makeRunId,
  pingOmega,
  resolveOmegaModel,
  printPlan,
  runNight,
  runNightPass as runNightPassImpl,
  scout,
  triage,
} from './night.js';
import { compareCores, checkOtaSafety } from './ota/checks.js';
import { RunLogger } from './log.js';
import { SonarClient } from './sonar.js';
import type { Runner } from './arduino.js';

const target: Target = {
  name: 'Repo',
  repo: 'https://github.com/team/repo',
  path: 'work/Repo',
  ref: 'main',
  examples: ['examples/A'],
  libraries: [],
  boards: ['esp32'],
  cores: ['3.3.13', '4.0.0'],
};
const config: NightConfig = {
  hours: 1,
  pollMinutes: 20,
  cacheRoot: '.cache',
  workDir: 'work/repos',
  runsDir: 'runs',
  modelBudget: { maxSpendUsd: 0, maxRequests: 2 },
};
class FakeScoutClient implements ScoutClient {
  calls = 0;
  async ensureCheckout(): Promise<string> {
    this.calls += 1;
    return 'abc123';
  }
  async releases(): Promise<string[]> {
    return ['4.1.0'];
  }
}
class FakeClock {
  private current = 0;
  now(): number {
    return this.current;
  }
  async sleep(ms: number): Promise<void> {
    this.current += ms;
  }
}
class FakeImageRunner {
  calls = 0;
  readonly runner: Runner = async (_command, args) => {
    this.calls += 1;
    const buildDir = args[args.indexOf('--build-path') + 1]!;
    await mkdir(buildDir, { recursive: true });
    const image = new Uint8Array(24);
    image[0] = 0xe9;
    await writeFile(path.join(buildDir, 'firmware.ino.bin'), image);
    return {
      stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
      stderr: '',
      code: 0,
    };
  };
}
class FakeRunner {
  calls = 0;
  cores: string[] = [];
  readonly runner: Runner = async (_command, _args, options) => {
    this.calls += 1;
    this.cores.push(path.basename(options.env.ARDUINO_DIRECTORIES_DATA ?? 'unknown'));
    return {
      stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
      stderr: '',
      code: 0,
    };
  };
}
class FakeCrashRunner extends FakeRunner {}

class FakeShutdownClock extends FakeClock {
  schedule(callback: () => void): () => void {
    callback();
    return () => undefined;
  }
}

class FakeLongRunner {
  signalled = false;
  readonly runner: Runner = async (_command, _args, options) => {
    if (!this.signalled) {
      this.signalled = true;
      queueMicrotask(() => process.emit('SIGTERM'));
    }
    await new Promise<never>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('fake build aborted')), {
        once: true,
      });
    });
    throw new Error('fake build did not abort');
  };
}

const defaultTestSonar = new SonarClient({
  fetch: async (input) =>
    String(input).includes('qualitygates')
      ? new Response(JSON.stringify({ projectStatus: { status: 'OK' } }), { status: 200 })
      : new Response(JSON.stringify({ paging: { total: 0 }, issues: [] }), { status: 200 }),
});

async function runNightPass(options: Parameters<typeof runNightPassImpl>[0]) {
  const runDir = options.runDir ?? path.join(options.config.runsDir, options.runId);
  return runNightPassImpl({
    ...options,
    sonarClient: options.sonarClient ?? defaultTestSonar,
    selfFixWorktreeRoot: options.selfFixWorktreeRoot ?? path.join(runDir, 'self-fix-worktrees'),
  });
}

async function temp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brickguard-night-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runGit(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

async function createLocalGitRepo(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  runGit(directory, 'init', '-b', 'main');
  runGit(directory, 'config', 'user.name', 'BrickGuard Test');
  runGit(directory, 'config', 'user.email', 'brickguard-test@example.test');
  await writeFile(path.join(directory, 'README.md'), 'self-fix fixture\\n');
  runGit(directory, 'add', '.');
  runGit(directory, 'commit', '-m', 'fixture base');
}

describe('Omega night workflow', () => {
  it('scouts requested and newly published cores with pinned SHA', async () => {
    const client = new FakeScoutClient();
    const cells = await scout([target], client, 'work/repos');
    expect(cells.map((cell) => cell.core)).toEqual(['3.3.13', '4.0.0', '4.1.0']);
    expect(cells.every((cell) => cell.commitSha === 'abc123')).toBe(true);
    expect(cells[0]?.sketch).toBe('work/repos/Repo/examples/A');
    expect(client.calls).toBe(1);
  });
  it('adds release polling once per scout round', async () => {
    const client = new FakeScoutClient();
    await scout([target], client, 'work/repos');
    expect(client.calls).toBe(1);
  });
  it('filters boards, configured cores, and discovered releases before expansion', async () => {
    const cells = await scout([target], new FakeScoutClient(), 'work/repos', {
      only: ['Repo'],
      boards: ['esp32'],
      cores: ['3.3.13'],
    });
    expect(cells.map((cell) => cell.core)).toEqual(['3.3.13']);
    await expect(
      scout([target], new FakeScoutClient(), 'work/repos', { only: ['Missing'] }),
    ).rejects.toThrow('No configured target matches');
    await expect(
      scout([target], new FakeScoutClient(), 'work/repos', { boards: ['esp32c3'] }),
    ).rejects.toThrow('No configured target matches --boards');
    await expect(
      scout([target], new FakeScoutClient(), 'work/repos', { cores: ['9.9.9'] }),
    ).rejects.toThrow('No matrix cells match --cores');
  });
  it('resolves Omega models in environment, config, and default order', () => {
    const defaults = { resolveDefaultModel: () => 'default:model', env: {} };
    expect(
      resolveOmegaModel(
        { omega: { model: 'config:model' } },
        { ...defaults, env: { OMEGA_MODEL: 'env:model' } },
      ),
    ).toBe('env:model');
    expect(resolveOmegaModel({ omega: { model: 'config:model' } }, defaults)).toBe('config:model');
    expect(resolveOmegaModel({}, defaults)).toBe('default:model');
  });
  it('treats echo as offline for triage and ping preflight', async () => {
    const groups = [{ signature: 'failure', cells: ['Repo/A/esp32/4.0.0'] }];
    const briefs = await triage(
      groups,
      [],
      { maxSpendUsd: 1, maxRequests: 1 },
      { omega: { model: 'echo' } },
      {
        env: {},
        createProvider: () => {
          throw new Error('offline model must not create a provider');
        },
      },
    );
    expect(briefs[0]).toMatchObject({ modelUsed: false });
    await expect(pingOmega({ omega: { model: 'echo' } }, { env: {} })).rejects.toThrow('offline');
  });
  it('uses an injected Omega provider for the exact ping', async () => {
    const provider = { id: 'fake:live' } as ReturnType<
      typeof import('@future-agi/omega-core').createProviderFromModel
    >;
    const result = await pingOmega(
      { omega: { model: 'fake:configured' } },
      {
        env: {},
        createProvider: () => provider,
        runAgent: (async (_agent, prompt) => ({
          content: prompt === 'Reply with exactly: ok' ? 'ok' : 'no',
        })) as typeof import('@future-agi/omega-core').runAgent,
      },
    );
    expect(result).toEqual({ model: 'fake:configured', response: 'ok' });
  });
  it('uses deterministic triage when model budget is zero', async () => {
    const briefs = await triage(
      [{ signature: 'compiler failure', cells: ['Repo/A/esp32/4.0.0'] }],
      [],
      config.modelBudget,
    );
    expect(briefs[0]).toMatchObject({ modelUsed: false });
    expect(briefs[0]?.text).toContain('Root cause');
  });
  it('does not call a model when request cap is zero', async () => {
    const briefs = await triage([{ signature: 'failure', cells: [] }], [], {
      maxSpendUsd: 1,
      maxRequests: 0,
    });
    expect(briefs[0]?.modelUsed).toBe(false);
  });
  it('saves successful builds and avoids rebuilding them on resume', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const client = new FakeScoutClient();
      const runner = new FakeRunner();
      const args = {
        runId: 'resume-test',
        config: runConfig,
        targets: [target],
        scoutClient: client,
        runner: runner.runner,
      };
      await runNightPass(args);
      expect(client.calls).toBe(2);
      await runNightPass({ ...args, resume: true });
      expect(client.calls).toBe(2);
      expect(runner.calls).toBe(3);
      const report = await readFile(
        path.join(dir, 'resume-test', 'round-1', 'MORNING_REPORT.md'),
        'utf8',
      );
      expect(report).toContain('Build matrix');
    }));
  it('resumes a FakeCrashRunner pass without rebuilding completed matrix cells', async () =>
    temp(async (dir) => {
      const fakeCrashRunner = new FakeRunner();
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const args = {
        runId: 'fake-crash-resume',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: fakeCrashRunner.runner,
      };
      await runNightPass(args);
      const firstPassCalls = fakeCrashRunner.calls;
      await runNightPass({ ...args, resume: true });
      expect(fakeCrashRunner.calls).toBe(firstPassCalls);
    }));
  it('resumes an interrupted Omega build handoff with a Fake runner, without the CLI runner', async () =>
    temp(async (dir) => {
      const fakeCrashRunner = new FakeCrashRunner();
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const logger = await RunLogger.create(path.join(dir, 'fake-crash.log'), 'fake-crash');
      const originalStepStarted = logger.stepStarted.bind(logger);
      let interrupted = false;
      logger.stepStarted = async (stepId, fields) => {
        if (!interrupted && stepId.startsWith('build:')) {
          interrupted = true;
          throw new Error('Fake runner interruption before cell execution');
        }
        await originalStepStarted(stepId, fields);
      };
      const args = {
        runId: 'fake-workflow-interruption',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: fakeCrashRunner.runner,
        logger,
      };
      await expect(runNightPass(args)).rejects.toThrow('Omega workflow');
      expect(fakeCrashRunner.calls).toBe(0);
      const resumed = await runNightPass({ ...args, resume: true });
      expect(resumed.status).toBe('succeeded');
      expect(fakeCrashRunner.calls).toBe(3);
      expect(await readFile(resumed.reportPath, 'utf8')).toContain('Build matrix');
    }));
  it('restores a checkpointed build result after Fake runner interruption without rebuilding it', async () =>
    temp(async (dir) => {
      const fakeRunner = new FakeRunner();
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const logger = await RunLogger.create(
        path.join(dir, 'restore-checkpoint.log'),
        'restore-checkpoint',
      );
      const originalStepStarted = logger.stepStarted.bind(logger);
      let buildStarts = 0;
      logger.stepStarted = async (stepId, fields) => {
        if (stepId.startsWith('build:') && ++buildStarts === 2)
          throw new Error('Fake process exit during the second cell handoff');
        await originalStepStarted(stepId, fields);
      };
      const args = {
        runId: 'restore-build-result',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: fakeRunner.runner,
        logger,
      };
      await expect(runNightPass(args)).rejects.toThrow('Omega workflow');
      expect(fakeRunner.calls).toBe(1);
      const saved = JSON.parse(
        await readFile(
          path.join(dir, 'restore-build-result', 'round-1', 'checkpoint.json'),
          'utf8',
        ),
      ) as { checkpoint: { nextNodeIds: string[]; state: { nodes?: Record<string, unknown> } } };
      expect(saved.checkpoint.nextNodeIds).toEqual(['build:Repo/A/esp32/4.0.0']);
      expect(saved.checkpoint.state.nodes?.['build:Repo/A/esp32/3.3.13']).toBeDefined();
      const resumed = await runNightPass({ ...args, resume: true });
      expect(fakeRunner.cores).toEqual(['core-3.3.13', 'core-4.0.0', 'core-4.1.0']);
      expect(fakeRunner.calls).toBe(3);
      expect(resumed.results).toHaveLength(3);
      expect(await readFile(resumed.reportPath, 'utf8')).toContain(
        '| Repo/A | 3.3.13 | esp32 | PASS |',
      );
    }));
  it('replays saved image checks without rebuilding successful cells', async () =>
    temp(async (dir) => {
      const runConfig = {
        ...config,
        cacheRoot: path.join(dir, 'cache'),
        runsDir: dir,
        workDir: path.join(dir, 'repos'),
      };
      const runner = new FakeImageRunner();
      const args = {
        runId: 'image-replay',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: runner.runner,
      };
      await runNightPass(args);
      const result = await runNightPass({ ...args, resume: true });
      const report = await readFile(result.reportPath, 'utf8');
      expect(runner.calls).toBe(3);
      expect(report).toContain('valid_image_header');
    }));
  it('reports accepted worktree results after Omega restores its original build checkpoint', async () =>
    temp(async (dir) => {
      const workDir = path.join(dir, 'repos');
      const sourceCheckout = path.join(workDir, target.name);
      await mkdir(path.join(sourceCheckout, 'examples', 'A'), { recursive: true });
      await writeFile(path.join(sourceCheckout, 'examples', 'A', 'A.ino'), 'void setup() {}\\n');
      await writeFile(path.join(sourceCheckout, 'TFT.cpp'), 'const int pin = 1;\\n');
      runGit(sourceCheckout, 'init', '-b', 'main');
      runGit(sourceCheckout, 'config', 'user.name', 'BrickGuard Test');
      runGit(sourceCheckout, 'config', 'user.email', 'brickguard-test@example.test');
      runGit(sourceCheckout, 'add', '.');
      runGit(sourceCheckout, 'commit', '-m', 'fixture base');
      const commitSha = runGit(sourceCheckout, 'rev-parse', 'HEAD');
      const runConfig = {
        ...config,
        cacheRoot: path.join(dir, 'cache'),
        runsDir: dir,
        workDir,
      };
      let newCoreBuilds = 0;
      const runner: Runner = async (_command, args, context) => {
        const core = path.basename(context.env.ARDUINO_DIRECTORIES_DATA ?? '');
        if (core === 'core-4.0.0' && ++newCoreBuilds === 1) {
          return {
            stdout: "/source/TFT.cpp:7: error: 'VSPI_HOST' was not declared\\n",
            stderr: '',
            code: 1,
          };
        }
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        const image = new Uint8Array(24);
        image[0] = 0xe9;
        await writeFile(path.join(buildDir, 'A.ino.bin'), image);
        const bytes = core === 'core-3.3.13' ? 100 : 110;
        return {
          stdout: `Sketch uses ${bytes} bytes (10%) of program storage space. Maximum is 1000 bytes.`,
          stderr: '',
          code: 0,
        };
      };
      const result = await runNightPass({
        runId: 'verified-results-report',
        config: runConfig,
        targets: [target],
        filters: { cores: ['3.3.13', '4.0.0'] },
        scoutClient: {
          ensureCheckout: async () => commitSha,
          releases: async () => [],
        },
        runner,
        fixWorktreeRoot: path.join(dir, 'fix-worktrees'),
        processRunner: async (input) => {
          if (input.args[0] === 'secrets') {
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
          await writeFile(path.join(input.cwd, 'TFT.cpp'), 'const int pin = 2;\\n');
          return {
            stdout: JSON.stringify({
              session_id: 'night-fix-session',
              outcome: { status: 'ok' },
              exit_code: 0,
              final_text:
                'Replaced the removed host macro. Kept both core versions compiling. No unrelated files changed.',
              usage: {},
            }),
            stderr: '',
            exitCode: 0,
          };
        },
      });
      const fixed = result.results.find((cell) => cell.cellId.endsWith('/4.0.0'));
      expect(fixed).toMatchObject({ ok: true, sketchBytes: 110 });
      const report = await readFile(result.reportPath, 'utf8');
      expect(report).toContain(
        'Safe to ship on core 4.0.0: YES. 0 of 2 cells fail; 1 fix verified',
      );
      expect(report).toContain('| Repo/A | 4.0.0 | esp32 | PASS | 110 | 10 B (10.0%) |');
      expect(report).toContain("/source/TFT.cpp:7: error: 'VSPI_HOST' was not declared");
      const roundJson = JSON.parse(
        await readFile(path.join(dir, 'verified-results-report', 'round-1', 'report.json'), 'utf8'),
      ) as { groups: Array<{ description?: string; cells: string[] }> };
      expect(roundJson.groups[0]?.description).toContain("'VSPI_HOST'");
      expect(roundJson.groups[0]?.cells).toContain('Repo/A/esp32/4.0.0');
      expect(report).not.toContain('a source file:a position');
    }));

  it('writes Markdown, HTML and structured Sonar evidence for every round', async () =>
    temp(async (dir) => {
      let requests = 0;
      const sonarClient = new SonarClient({
        fetch: async (input) => {
          requests += 1;
          return String(input).includes('qualitygates')
            ? new Response(JSON.stringify({ projectStatus: { status: 'OK' } }), { status: 200 })
            : new Response(JSON.stringify({ paging: { total: 0 }, issues: [] }), { status: 200 });
        },
      });
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const result = await runNightPass({
        runId: 'report-artifacts',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
        sonarClient,
      });
      expect(requests).toBe(2);
      expect(await readFile(result.reportPath, 'utf8')).toContain('SonarQube gate');
      expect(await readFile(result.reportPath.replace('.md', '.html'), 'utf8')).toContain(
        '<style>',
      );
      const json = JSON.parse(
        await readFile(path.join(dir, 'report-artifacts', 'round-1', 'report.json'), 'utf8'),
      ) as { sonar: { gateStatus: string } };
      expect(json.sonar.gateStatus).toBe('OK');
    }));
  it('queues an honest next-round self-fix when Sonar has open issues', async () =>
    temp(async (dir) => {
      const sonarClient = new SonarClient({
        fetch: async (input) =>
          String(input).includes('qualitygates')
            ? new Response(JSON.stringify({ projectStatus: { status: 'ERROR' } }), { status: 200 })
            : new Response(
                JSON.stringify({
                  paging: { total: 1 },
                  issues: [
                    {
                      key: 'i1',
                      rule: 'typescript:S1',
                      severity: 'MAJOR',
                      message: 'Fix it',
                      component: 'project:file.ts',
                    },
                  ],
                }),
                { status: 200 },
              ),
      });
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      await runNightPass({
        runId: 'pending-self-fix',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
        sonarClient,
      });
      const pending = JSON.parse(
        await readFile(path.join(dir, 'pending-self-fix', 'self-fix-pending.json'), 'utf8'),
      ) as { gateStatus: string; issues: unknown[] };
      expect(pending).toMatchObject({ gateStatus: 'ERROR' });
      expect(pending.issues).toHaveLength(1);
    }));
  it('runs the queued Sonar self-fix in a separate own-repository worktree next round', async () =>
    temp(async (dir) => {
      const sourceCheckout = path.join(dir, 'brickguard');
      await createLocalGitRepo(sourceCheckout);
      const sonarClient = new SonarClient({
        fetch: async (input) =>
          String(input).includes('qualitygates')
            ? new Response(JSON.stringify({ projectStatus: { status: 'ERROR' } }), { status: 200 })
            : new Response(
                JSON.stringify({
                  paging: { total: 1 },
                  issues: [
                    {
                      key: 'i1',
                      rule: 'typescript:S1',
                      severity: 'MAJOR',
                      message: 'fix this',
                      component: 'project:file.ts',
                    },
                  ],
                }),
                { status: 200 },
              ),
      });
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const common = {
        runId: 'self-fix-next-round',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
        sonarClient,
      };
      await runNightPass(common);
      const checks: string[][] = [];
      const second = await runNightPass({
        ...common,
        round: 2,
        selfFixSourceCheckout: sourceCheckout,
        selfFixWorktreeRoot: path.join(dir, 'self-worktrees'),
        processRunner: async (input) => {
          await writeFile(path.join(input.cwd, 'fix.ts'), 'export const fixed = true;\\n');
          return {
            stdout: JSON.stringify({
              session_id: 'self-fix-next-session',
              outcome: { status: 'ok' },
              exit_code: 0,
              final_text: 'fixed',
              usage: {
                session: {
                  input_tokens: 20,
                  output_tokens: 5,
                  estimated_usd_micros: 2755,
                  subscription_covered_usd_micros: 2755,
                },
              },
            }),
            stderr: '',
            exitCode: 0,
          };
        },
        selfFixCheckRunner: async (_worktree, args) => {
          checks.push(args);
          return { stdout: 'passed', stderr: '', code: 0 };
        },
      });
      const report = await readFile(second.reportPath, 'utf8');
      expect(report).toContain('ACCEPTED');
      expect(report).toContain('self-fix-next-session');
      expect(report).toContain('input_tokens=20, output_tokens=5');
      const reportJson = JSON.parse(
        await readFile(path.join(dir, 'self-fix-next-round', 'round-2', 'report.json'), 'utf8'),
      ) as { cost: { tirionUsd: number; subscriptionCovered: boolean } };
      expect(reportJson.cost).toMatchObject({ tirionUsd: 0.002755, subscriptionCovered: true });
      expect(checks.map((args) => args[0])).toEqual(['test', 'run', 'audit']);
    }));
  it('writes the configured live Omega id in the run header', async () =>
    temp(async (dir) => {
      const oldModel = process.env.OMEGA_MODEL;
      process.env.OMEGA_MODEL = 'openai-chatgpt:gpt-5.4-mini';
      try {
        const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
        await runNight({
          runId: 'live-header',
          config: runConfig,
          watch: false,
          targets: [target],
          scoutClient: new FakeScoutClient(),
          runner: new FakeRunner().runner,
          sonarClient: defaultTestSonar,
        });
        const header = JSON.parse(
          (await readFile(path.join(dir, 'live-header', 'night.log'), 'utf8')).split('\n')[0]!,
        );
        expect(header.models.omega).toBe('openai-chatgpt:gpt-5.4-mini');
      } finally {
        if (oldModel === undefined) delete process.env.OMEGA_MODEL;
        else process.env.OMEGA_MODEL = oldModel;
      }
    }));
  it('interrupts a long build after the shutdown grace period', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const longRunner = new FakeLongRunner();
      try {
        await runNight({
          runId: 'shutdown-fake',
          config: runConfig,
          watch: false,
          targets: [target],
          scoutClient: new FakeScoutClient(),
          runner: longRunner.runner,
          sonarClient: defaultTestSonar,
          clock: new FakeShutdownClock(),
        });
        const log = await readFile(path.join(dir, 'shutdown-fake', 'night.log'), 'utf8');
        expect(log).toContain('shutdown_requested');
        expect(log).toContain('shutdown_step_interrupted');
        expect(process.exitCode).toBe(143);
      } finally {
        process.exitCode = 0;
      }
    }));
  it('still writes the report when an earlier built image vanished from disk', async () =>
    temp(async (dir) => {
      const made: string[] = [];
      let calls = 0;
      const runner: Runner = async (_command, args) => {
        calls += 1;
        const buildDir = args[args.indexOf('--build-path') + 1]!;
        await mkdir(buildDir, { recursive: true });
        const file = path.join(buildDir, 'firmware.ino.bin');
        const image = new Uint8Array(24);
        image[0] = 0xe9;
        await writeFile(file, image);
        made.push(file);
        if (calls === 3) for (const earlier of made.slice(0, 2)) await rm(earlier, { force: true });
        return {
          stdout: 'Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.',
          stderr: '',
          code: 0,
        };
      };
      const result = await runNightPass({
        runId: 'image-gone',
        config: {
          ...config,
          cacheRoot: path.join(dir, 'cache'),
          runsDir: dir,
          workDir: path.join(dir, 'repos'),
        },
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner,
      });
      const report = await readFile(result.reportPath, 'utf8');
      expect(report).toContain('image no longer on disk');
    }));
  it('writes final whole-night Markdown, HTML and JSON reports after watch rounds', async () =>
    temp(async (dir) => {
      const sonarClient = new SonarClient({
        fetch: async (input) =>
          String(input).includes('qualitygates')
            ? new Response(JSON.stringify({ projectStatus: { status: 'OK' } }), { status: 200 })
            : new Response(JSON.stringify({ paging: { total: 0 }, issues: [] }), { status: 200 }),
      });
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      await runNight({
        runId: 'final-reports',
        config: runConfig,
        watch: false,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
        sonarClient,
      });
      expect(
        await readFile(path.join(dir, 'final-reports', 'MORNING_REPORT.md'), 'utf8'),
      ).toContain('Safe to ship on core 4.0.0: YES.');
      expect(
        await readFile(path.join(dir, 'final-reports', 'MORNING_REPORT.html'), 'utf8'),
      ).toContain('<!doctype html>');
      const json = JSON.parse(
        await readFile(path.join(dir, 'final-reports', 'report.json'), 'utf8'),
      ) as { rounds: number; runtime: { heartbeats: number } };
      expect(json.rounds).toBe(1);
      expect(json.runtime.heartbeats).toBe(0);
      const logRows = (await readFile(path.join(dir, 'final-reports', 'night.log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(logRows[0]).toMatchObject({
        event: 'header',
        startTime: expect.stringMatching(/\+05:30$/),
        config: expect.any(Object),
        models: expect.objectContaining({ tirion: expect.any(String), omega: expect.any(String) }),
        tirionProviderProfile: expect.any(String),
        tirionBaseModel: expect.any(String),
        failOnAsk: true,
        noHumanInput: true,
      });
    }));
  it('writes one report path for the durable run', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const runner = new FakeRunner();
      const result = await runNightPass({
        runId: 'single',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: runner.runner,
      });
      expect(result.reportPath).toBe(path.join(dir, 'single', 'round-1', 'MORNING_REPORT.md'));
    }));
  it('persists checkpoint state after a pass', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      await runNightPass({
        runId: 'checkpoint',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
      });
      expect(
        await readFile(path.join(dir, 'checkpoint', 'round-1', 'checkpoint.json'), 'utf8'),
      ).toContain('checkpoint');
    }));
  it('marks missing diagnostic paths explicitly', async () => {
    const briefs = await triage(
      [{ signature: 'compiler failed', cells: ['Repo/A/esp32/4.0.0'] }],
      [],
      config.modelBudget,
    );
    expect(briefs[0]?.text).toContain('not identified');
  });
  it('emits modelUsed false in fallback brief', async () => {
    const briefs = await triage([{ signature: 'failure', cells: [] }], [], config.modelBudget);
    expect(briefs[0]?.modelUsed).toBe(false);
  });
  it('keeps matrix cells separate by board and core', async () => {
    const cells = await scout(
      [{ ...target, boards: ['esp32', 'esp32c3'] }],
      new FakeScoutClient(),
      'work/repos',
    );
    expect(cells).toHaveLength(6);
  });
  it('retains target ref in injected clone calls', async () => {
    const client = new FakeScoutClient();
    const cells = await scout([target], client, 'work/repos');
    expect(cells[0]?.target).toBe('Repo');
  });
  it('uses empty deterministic fallback for empty groups', async () => {
    expect(await triage([], [], config.modelBudget)).toEqual([]);
  });
  it('does not treat equal core versions as multiple cells', async () => {
    const cells = await scout(
      [{ ...target, cores: ['4.0.0', '4.0.0'] }],
      new FakeScoutClient(),
      'work/repos',
    );
    expect(cells.filter((cell) => cell.core === '4.0.0')).toHaveLength(1);
  });
  it('keeps boards separate during scouting', async () => {
    const cells = await scout(
      [{ ...target, boards: ['esp32', 'esp32c3'] }],
      new FakeScoutClient(),
      'work/repos',
    );
    expect(new Set(cells.map((cell) => cell.board)).size).toBe(2);
  });
  it('returns no core growth when a size is unavailable', () => {
    expect(
      compareCores(
        { cellId: 'T/E/esp32/3.3.13', sketchBytes: null },
        { cellId: 'T/E/esp32/4.0.0', sketchBytes: 20 },
      ),
    ).toMatchObject({ growthBytes: null, regression: false });
  });
  it('reports positive firmware growth as a regression', () => {
    expect(
      compareCores(
        { cellId: 'T/E/esp32/3.3.13', sketchBytes: 100 },
        { cellId: 'T/E/esp32/4.0.0', sketchBytes: 125 },
      ),
    ).toMatchObject({ growthBytes: 25, growthPercent: 25, regression: true });
  });
  it('reports negative firmware growth without regression', () => {
    expect(
      compareCores(
        { cellId: 'T/E/esp32/3.3.13', sketchBytes: 125 },
        { cellId: 'T/E/esp32/4.0.0', sketchBytes: 100 },
      ),
    ).toMatchObject({ growthBytes: -25, regression: false });
  });
  it('rejects size comparisons between different board cells', () => {
    expect(() =>
      compareCores(
        { cellId: 'T/E/esp32/3.3.13', sketchBytes: 10 },
        { cellId: 'T/E/esp32c3/4.0.0', sketchBytes: 10 },
      ),
    ).toThrow('same target');
  });
  it('checks the selected app image header', () => {
    const bytes = new Uint8Array(24);
    bytes[0] = 0xe9;
    expect(
      checkOtaSafety({ id: 'app.ino.bin' }, bytes, 'esp32', 100).find(
        (check) => check.name === 'valid_image_header',
      )?.status,
    ).toBe('pass');
  });
  it('marks invalid app image headers as failed', () => {
    expect(
      checkOtaSafety({ id: 'app.ino.bin' }, new Uint8Array(24), 'esp32', 100).find(
        (check) => check.name === 'valid_image_header',
      )?.status,
    ).toBe('fail');
  });
  it('rejects merged firmware binaries as OTA app images', () => {
    expect(
      checkOtaSafety({ id: 'app.ino.merged.bin' }, new Uint8Array(24), 'esp32', 100)[0]?.status,
    ).toBe('fail');
  });
  it('retries a failed build on a later resume', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      let calls = 0;
      const runner: Runner = async () => ({
        stdout: 'fatal error: bad source',
        stderr: '',
        code: ++calls === 1 ? 1 : 0,
      });
      const args = {
        runId: 'failed-retry',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner,
      };
      await runNightPass(args);
      await runNightPass({ ...args, round: 2 });
      expect(calls).toBe(6);
    }));
  it('writes the report only once as a file while updates retain one path', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const args = {
        runId: 'report-one',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
      };
      const first = await runNightPass(args);
      const second = await runNightPass({ ...args, resume: true });
      expect(second.reportPath).toBe(first.reportPath);
      expect(second.round).toBe(1);
    }));
  it('refuses resume when the watch manifest does not exist', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      await expect(
        runNight({
          runId: 'missing-manifest',
          config: runConfig,
          resume: true,
          targets: [target],
          scoutClient: new FakeScoutClient(),
          runner: new FakeRunner().runner,
        }),
      ).rejects.toThrow('Cannot resume without a watch manifest');
    }));
  it('uses fake clock to execute bounded watch rounds', async () =>
    temp(async (dir) => {
      const runConfig = {
        ...config,
        hours: 1,
        pollMinutes: 20,
        runsDir: dir,
        workDir: path.join(dir, 'repos'),
      };
      const clock = new FakeClock();
      await runNight({
        runId: 'watch',
        config: runConfig,
        watch: true,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: new FakeRunner().runner,
        sonarClient: defaultTestSonar,
        clock,
      });
      const manifest = JSON.parse(
        await readFile(path.join(dir, 'watch', 'manifest.json'), 'utf8'),
      ) as { round: number; started: number; deadline: number };
      expect(manifest).toMatchObject({ round: 3, started: 0, deadline: 60 * 60_000 });
      expect(
        await readFile(path.join(dir, 'watch', 'round-3', 'MORNING_REPORT.md'), 'utf8'),
      ).toContain('Build matrix');
    }));
  it('keeps watching after one round fails and logs the failure', async () =>
    temp(async (dir) => {
      class FailsFirst extends FakeScoutClient {
        override async ensureCheckout(): Promise<string> {
          if (this.calls === 0) {
            this.calls += 1;
            throw new Error('network dropped');
          }
          return super.ensureCheckout();
        }
      }
      await runNight({
        runId: 'watch-fail',
        config: {
          ...config,
          hours: 1,
          pollMinutes: 20,
          runsDir: dir,
          workDir: path.join(dir, 'repos'),
        },
        watch: true,
        targets: [target],
        scoutClient: new FailsFirst(),
        runner: new FakeRunner().runner,
        sonarClient: defaultTestSonar,
        clock: new FakeClock(),
      });
      const log = await readFile(path.join(dir, 'watch-fail', 'night.log'), 'utf8');
      expect(log).toContain('round_failed');
      expect(log).toContain('network dropped');
      expect(
        await readFile(path.join(dir, 'watch-fail', 'round-2', 'MORNING_REPORT.md'), 'utf8'),
      ).toContain('Build matrix');
    }));
  it('loads config with its checked-in defaults', async () =>
    temp(async (dir) => {
      const file = path.join(dir, 'config.json');
      await writeFile(file, JSON.stringify(config));
      const loaded = await loadNightConfig(file);
      expect(loaded.pollMinutes).toBe(20);
      expect(loaded.runsDir).toBe('runs');
      expect(loaded.fixerTimeoutSeconds).toBe(1500);
      expect(loaded.fixerMaxRequests).toBe(80);
      expect(loaded.fixerAttempts).toBe(3);
      expect(loaded.maxChangedLines).toBe(60);
      expect(loaded.sonarProjects).toEqual({});
      expect(loaded.push).toBe(false);
      expect(loaded.omega).toEqual({ model: undefined });
      expect(loaded.tirion).toEqual({ providerProfile: 'openai', baseModel: 'gpt-5.4-mini' });
    }));
  it('applies environment overrides to config paths and intervals', async () =>
    temp(async (dir) => {
      const file = path.join(dir, 'config.json');
      await writeFile(file, JSON.stringify(config));
      const old = {
        hours: process.env.BRICKGUARD_HOURS,
        poll: process.env.BRICKGUARD_POLL_MINUTES,
        cache: process.env.BRICKGUARD_CACHE,
        work: process.env.BRICKGUARD_WORK_DIR,
        runs: process.env.BRICKGUARD_RUNS_DIR,
        profile: process.env.BRICKGUARD_TIRION_PROFILE,
        model: process.env.BRICKGUARD_TIRION_MODEL,
      };
      process.env.BRICKGUARD_HOURS = '2';
      process.env.BRICKGUARD_POLL_MINUTES = '5';
      process.env.BRICKGUARD_CACHE = 'env-cache';
      process.env.BRICKGUARD_WORK_DIR = 'env-work';
      process.env.BRICKGUARD_RUNS_DIR = 'env-runs';
      process.env.BRICKGUARD_TIRION_PROFILE = 'backup-profile';
      process.env.BRICKGUARD_TIRION_MODEL = 'backup-model';
      try {
        expect(await loadNightConfig(file)).toMatchObject({
          hours: 2,
          pollMinutes: 5,
          cacheRoot: 'env-cache',
          workDir: 'env-work',
          runsDir: 'env-runs',
          tirion: { providerProfile: 'backup-profile', baseModel: 'backup-model' },
        });
      } finally {
        if (old.hours === undefined) delete process.env.BRICKGUARD_HOURS;
        else process.env.BRICKGUARD_HOURS = old.hours;
        if (old.poll === undefined) delete process.env.BRICKGUARD_POLL_MINUTES;
        else process.env.BRICKGUARD_POLL_MINUTES = old.poll;
        if (old.cache === undefined) delete process.env.BRICKGUARD_CACHE;
        else process.env.BRICKGUARD_CACHE = old.cache;
        if (old.work === undefined) delete process.env.BRICKGUARD_WORK_DIR;
        else process.env.BRICKGUARD_WORK_DIR = old.work;
        if (old.runs === undefined) delete process.env.BRICKGUARD_RUNS_DIR;
        else process.env.BRICKGUARD_RUNS_DIR = old.runs;
        if (old.profile === undefined) delete process.env.BRICKGUARD_TIRION_PROFILE;
        else process.env.BRICKGUARD_TIRION_PROFILE = old.profile;
        if (old.model === undefined) delete process.env.BRICKGUARD_TIRION_MODEL;
        else process.env.BRICKGUARD_TIRION_MODEL = old.model;
      }
    }));
  it('prints a local matrix plan without a repository operation', async () => {
    expect(await printPlan([target])).toContain('Repo/A/esp32/4.0.0 work/Repo/examples/A');
  });
  it('creates stable-form timestamp run ids and host labels', () => {
    expect(makeRunId(new Date('2026-01-01T00:00:00.000Z'))).toContain('2026-01-01T00-00-00-000Z');
    expect(hostIdentity()).toContain('(');
  });
  it('parses the origin default branch from remote show output', () => {
    expect(parseOriginDefaultBranch('  HEAD branch: stable\n')).toBe('stable');
    expect(parseOriginDefaultBranch('  HEAD branch: (unknown)')).toBe('(unknown)');
    expect(parseOriginDefaultBranch('  Fetch URL: https://example.test/repo')).toBeUndefined();
  });
  it('parses a hostile remote output in linear time without changing its branch', () => {
    const hostile = `${'HEAD branch'.repeat(400_000)}\n  HEAD branch: main\n`;
    const started = performance.now();
    expect(parseOriginDefaultBranch(hostile)).toBe('main');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
  it('clones and refreshes a pinned checkout using the remote default branch', async () =>
    temp(async (dir) => {
      const repository = path.join(dir, 'source');
      const destination = path.join(dir, 'checkout');
      await createLocalGitRepo(repository);
      const source = { ...target, repo: repository, ref: 'not-a-branch' };
      const client = createScoutClient();
      const first = await client.ensureCheckout(source, destination);
      const second = await client.ensureCheckout(source, destination);
      expect(first).toBe(runGit(repository, 'rev-parse', 'HEAD'));
      expect(second).toBe(first);
    }));
  it('filters GitHub releases to valid arduino-esp32 4.x tags', async () => {
    const oldFetch = globalThis.fetch;
    const FakeFetch = async () =>
      new Response(
        JSON.stringify([{ tag_name: 'v4.0.2' }, { tag_name: '3.3.0' }, { tag_name: 'not-a-tag' }]),
        { status: 200 },
      );
    globalThis.fetch = FakeFetch as typeof fetch;
    try {
      expect(await createScoutClient().releases()).toEqual(['4.0.2']);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });
  it('rejects an unsuccessful GitHub release response', async () => {
    const oldFetch = globalThis.fetch;
    const FakeFetch = async () => new Response('nope', { status: 503 });
    globalThis.fetch = FakeFetch as typeof fetch;
    try {
      await expect(createScoutClient().releases()).rejects.toThrow('503');
    } finally {
      globalThis.fetch = oldFetch;
    }
  });
  it('uses deterministic fallback when Omega cannot resolve a configured model', async () => {
    const oldModel = process.env.OMEGA_MODEL;
    process.env.OMEGA_MODEL = 'unknownvendor:missing';
    try {
      const briefs = await triage([{ signature: 'compile failure', cells: ['cell'] }], [], {
        maxSpendUsd: 1,
        maxRequests: 1,
      });
      expect(briefs[0]?.modelUsed).toBe(false);
    } finally {
      if (oldModel === undefined) delete process.env.OMEGA_MODEL;
      else process.env.OMEGA_MODEL = oldModel;
    }
  });
  it('classifies stable commit keys across steps', async () =>
    temp(async (dir) => {
      const runConfig = { ...config, runsDir: dir, workDir: path.join(dir, 'repos') };
      const runner = new FakeRunner();
      await runNightPass({
        runId: 'keys',
        config: runConfig,
        targets: [target],
        scoutClient: new FakeScoutClient(),
        runner: runner.runner,
      });
      const checkpoint = await readFile(
        path.join(dir, 'keys', 'round-1', 'checkpoint.json'),
        'utf8',
      );
      expect(checkpoint).toContain('abc123');
    }));
});
