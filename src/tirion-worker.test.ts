import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandSubagentRunner } from '@future-agi/omega-core';
import {
  resultFromSubagent,
  runTirionCommand,
  runTirionTask,
  runTirionPingCli,
  tirionPing,
  type TirionExecFileRunner,
  type TirionProcessRunner,
  type TirionSupervisorAdapter,
} from './tirion-worker.js';

class FakeTirionProcessRunner {
  calls: Array<{
    command: string;
    args: readonly string[];
    env: Record<string, string>;
    timeoutMs: number;
  }> = [];
  codes = [75, 0];
  runner: TirionProcessRunner = async (input) => {
    this.calls.push(input);
    const exitCode = this.codes.shift() ?? 0;
    return {
      stdout: JSON.stringify({
        session_id: 'session-x',
        outcome: { status: 'ok' },
        exit_code: exitCode,
        final_text: 'ok',
        usage: {},
      }),
      stderr: '',
      exitCode,
    };
  };
}

class FakeSupervisor implements TirionSupervisorAdapter {
  starts: Array<{ id: string; status: string; result?: { stdout: string } }> = [];
  waits: Array<{ id: string; status: string; result?: { stdout: string }; error?: string }> = [];
  calls = 0;
  disposed = false;

  async start() {
    this.calls += 1;
    return this.starts.shift() as Awaited<ReturnType<TirionSupervisorAdapter['start']>>;
  }

  async wait() {
    return this.waits.shift() as Awaited<ReturnType<TirionSupervisorAdapter['wait']>>;
  }

  dispose(): void {
    this.disposed = true;
  }
}

function resultJson(exitCode: number): string {
  return JSON.stringify({
    session_id: 'session-y',
    outcome: { status: 'ok' },
    exit_code: exitCode,
    final_text: 'completed',
    usage: {},
  });
}

describe('supervised Tirion worker', () => {
  it('runs the default Tirion subprocess path for clean, failed and ping results', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'brickguard-default-tirion-'));
    const executable = path.join(directory, 'tirion');
    const originalPath = process.env.PATH;
    const originalLog = console.log;
    try {
      process.env.PATH = directory;
      await writeFile(
        executable,
        `#!/bin/sh
printf 'No secrets found.\\n'
`,
      );
      await chmod(executable, 0o755);
      const clean = await runTirionCommand({ args: ['secrets', 'scan'], cwd: directory });
      expect(clean).toMatchObject({ stdout: 'No secrets found.\n', exitCode: 0 });

      const output = JSON.stringify({
        session_id: 'default-session',
        outcome: { status: 'ok' },
        exit_code: 0,
        final_text: 'ok',
        usage: {},
      });
      await writeFile(
        executable,
        `#!/bin/sh
printf '%s\\n' '${output}'
`,
      );
      console.log = () => undefined;
      expect(await tirionPing(directory)).toBe('default-session');

      await writeFile(
        executable,
        `#!/bin/sh
printf 'scan failed\\n'
exit 1
`,
      );
      const failed = await runTirionCommand({ args: ['secrets', 'scan'], cwd: directory });
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).toContain('scan failed');
    } finally {
      process.env.PATH = originalPath;
      console.log = originalLog;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('runs an injected Tirion subcommand with bounded paths and environment', async () => {
    const result = await runTirionCommand({
      args: ['secrets', 'scan', '/tmp/worktree'],
      cwd: '/tmp/worktree',
      timeoutMs: 12_000,
      processRunner: async (input) => {
        expect(input.command).toBe('tirion');
        expect(input.args).toEqual(['secrets', 'scan', '/tmp/worktree']);
        expect(input.cwd).toBe('/tmp/worktree');
        expect(input.timeoutMs).toBe(12_000);
        expect(Object.keys(input.env).sort()).toEqual(['HOME', 'PATH']);
        return { stdout: 'No secrets found', stderr: '', exitCode: 0 };
      },
    });
    expect(result).toEqual({ stdout: 'No secrets found', stderr: '', exitCode: 0 });
  });

  it('passes an explicit Omega home without inheriting the rest of the environment', async () => {
    const previousOmegaHome = process.env.OMEGA_HOME;
    try {
      process.env.OMEGA_HOME = '/tmp/brickguard-omega-test';
      const command = await runTirionCommand({
        args: ['secrets', 'scan'],
        cwd: '/tmp/worktree',
        processRunner: async (input) => {
          expect(Object.keys(input.env).sort()).toEqual(['HOME', 'OMEGA_HOME', 'PATH']);
          expect(input.env.OMEGA_HOME).toBe('/tmp/brickguard-omega-test');
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      });
      expect(command.exitCode).toBe(0);

      const fake = new FakeTirionProcessRunner();
      fake.codes = [0];
      await runTirionTask({
        runId: 'omega-home',
        worktree: '/tmp/worktree',
        prompt: 'repair',
        processRunner: fake.runner,
        maxAttempts: 0,
      });
      expect(fake.calls[0]?.env.OMEGA_HOME).toBe('/tmp/brickguard-omega-test');
      expect(Object.keys(fake.calls[0]?.env ?? {}).sort()).toEqual(['HOME', 'OMEGA_HOME', 'PATH']);
    } finally {
      if (previousOmegaHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = previousOmegaHome;
    }
  });

  it('uses the default subcommand timeout when none is provided', async () => {
    await runTirionCommand({
      args: ['secrets', 'scan', '/tmp/worktree'],
      cwd: '/tmp/worktree',
      processRunner: async (input) => {
        expect(input.timeoutMs).toBe(60_000);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
  });

  it('preserves a nonzero injected process result for secret-scan rejection', async () => {
    const result = await runTirionCommand({
      args: ['secrets', 'scan', '/tmp/worktree'],
      cwd: '/tmp/worktree',
      processRunner: async () => ({ stdout: 'credential found', stderr: '', exitCode: 1 }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('credential found');
  });

  it('retries provider disconnects twice at most and passes only PATH and HOME by default', async () => {
    const fake = new FakeTirionProcessRunner();
    const result = await runTirionTask({
      runId: 'fake-run',
      worktree: '/tmp/repo',
      prompt: 'repair',
      processRunner: fake.runner,
    });
    expect(result.session_id).toBe('session-x');
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.command).toBe('tirion');
    expect(fake.calls[0]?.args).toContain('--prompt-permission-mode');
    expect(fake.calls[0]?.args).toContain('--build-provider-profile');
    expect(fake.calls[0]?.args).toContain('--build-base-model');
    expect(Object.keys(fake.calls[0]?.env ?? {}).sort()).toEqual(['HOME', 'PATH']);
  });

  it('passes the configured timeout and request cap to the headless Tirion CLI', async () => {
    const fake = new FakeTirionProcessRunner();
    fake.codes = [0];
    await runTirionTask({
      runId: 'budget-options',
      worktree: '/tmp/repo',
      prompt: 'repair',
      timeoutSeconds: 77,
      maxRequests: 12,
      processRunner: fake.runner,
      maxAttempts: 0,
    });
    const args = fake.calls[0]?.args ?? [];
    expect(args.slice(args.indexOf('--timeout'), args.indexOf('--timeout') + 2)).toEqual([
      '--timeout',
      '77',
    ]);
    expect(
      args.slice(args.indexOf('--max-model-requests'), args.indexOf('--max-model-requests') + 2),
    ).toEqual(['--max-model-requests', '12']);
    expect(fake.calls[0]?.timeoutMs).toBe(77_000);
    expect(fake.calls[0]?.args).toContain('--build-provider-profile');
    expect(fake.calls[0]?.args).toContain('--build-base-model');
  });

  it('does not pass a shell sandbox override to Tirion command lines', async () => {
    const fake = new FakeTirionProcessRunner();
    fake.codes = [0];
    await runTirionTask({
      runId: 'no-shell-sandbox',
      worktree: '/tmp/worktree',
      prompt: 'repair',
      processRunner: fake.runner,
      maxAttempts: 0,
    });
    expect(fake.calls[0]?.args).not.toContain('--shell-sandbox');

    await tirionPing('/tmp/worktree', async (input) => {
      expect(input.args).not.toContain('--shell-sandbox');
      return { stdout: resultJson(0), stderr: '', exitCode: 0 };
    });
  });

  it('passes the configured provider profile and base model on the exact prompt call', async () => {
    const fake = new FakeTirionProcessRunner();
    fake.codes = [0];
    await runTirionTask({
      runId: 'explicit-route',
      worktree: '/tmp/worktree',
      prompt: 'repair',
      timeoutSeconds: 77,
      maxRequests: 12,
      providerProfile: 'backup-profile',
      baseModel: 'backup-model',
      processRunner: fake.runner,
      maxAttempts: 0,
    });
    expect(fake.calls[0]?.args).toEqual([
      '--prompt',
      'repair',
      '--cd',
      '/tmp/worktree',
      '--mode',
      'build',
      '--access',
      'workspace',
      '--format',
      'result-json',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--timeout',
      '77',
      '--max-model-requests',
      '12',
      '--build-provider-profile',
      'backup-profile',
      '--build-base-model',
      'backup-model',
    ]);
  });

  it('resumes a prior session for a verifier follow-up task', async () => {
    const fake = new FakeTirionProcessRunner();
    fake.codes = [0];
    await runTirionTask({
      runId: 'resume-followup',
      worktree: '/tmp/repo',
      prompt: 'address verifier rejection',
      resumeSessionId: 'session-previous',
      processRunner: fake.runner,
      maxAttempts: 0,
    });
    expect(fake.calls[0]?.args.slice(0, 2)).toEqual(['--resume', 'session-previous']);
  });

  it('runs the Omega supervisor path, retries a queued provider disconnect and disposes it', async () => {
    const supervisor = new FakeSupervisor();
    supervisor.starts = [
      { id: 'queued', status: 'queued' },
      { id: 'done', status: 'completed', result: { stdout: resultJson(0) } },
    ];
    supervisor.waits = [{ id: 'queued', status: 'completed', result: { stdout: resultJson(75) } }];
    const result = await runTirionTask({
      runId: 'fake-supervisor-run',
      worktree: '/tmp/repo',
      prompt: 'repair',
      supervisor,
      sandbox: {} as never,
      maxAttempts: 1,
    });
    expect(result.session_id).toBe('session-y');
    expect(supervisor.calls).toBe(2);
    expect(supervisor.disposed).toBe(true);
  });

  it('returns a capped retry result and disposes when the supervisor has no session output', async () => {
    const supervisor = new FakeSupervisor();
    supervisor.starts = [{ id: 'done', status: 'completed', result: { stdout: resultJson(75) } }];
    const result = await runTirionTask({
      runId: 'fake-capped-run',
      worktree: '/tmp/repo',
      prompt: 'repair',
      supervisor,
      sandbox: {} as never,
      maxAttempts: 0,
    });
    expect(result.exit_code).toBe(75);
    expect(supervisor.disposed).toBe(true);

    const failed = new FakeSupervisor();
    failed.starts = [{ id: 'failed', status: 'failed' }];
    await expect(
      runTirionTask({
        runId: 'fake-failed-run',
        worktree: '/tmp/repo',
        prompt: 'repair',
        supervisor: failed,
        sandbox: {} as never,
      }),
    ).rejects.toThrow('ended: failed');
    expect(failed.disposed).toBe(true);
  });

  it('fails closed on invalid process result JSON and provider exhaustion', async () => {
    const invalid: TirionProcessRunner = async () => ({ stdout: '{', stderr: '', exitCode: 1 });
    await expect(
      runTirionTask({
        runId: 'bad-json',
        worktree: '/tmp/repo',
        prompt: 'repair',
        processRunner: invalid,
      }),
    ).rejects.toThrow();
    const disconnect: TirionProcessRunner = async () => ({
      stdout: resultJson(75),
      stderr: '',
      exitCode: 75,
    });
    const exhausted = await runTirionTask({
      runId: 'disconnect',
      worktree: '/tmp/repo',
      prompt: 'repair',
      processRunner: disconnect,
      maxAttempts: 1,
    });
    expect(exhausted.exit_code).toBe(75);
    await expect(
      runTirionTask({
        runId: 'invalid-attempt-cap',
        worktree: '/tmp/repo',
        prompt: 'repair',
        processRunner: disconnect,
        maxAttempts: -1,
      }),
    ).rejects.toThrow('provider connection failed after retries');
  });

  it('validates subagent result data and performs an injectable read-only ping', async () => {
    expect(resultFromSubagent({ stdout: resultJson(0) } as never).session_id).toBe('session-y');
    expect(() => resultFromSubagent({ stdout: '{' } as never)).toThrow();
    expect(
      resultFromSubagent({
        stdout: JSON.stringify({
          schema_version: 1,
          outcome: { status: 'failed' },
          exit_code: 1,
          error: 'non-interactive prompt requested permission allow = ["Edit(/outside)"]',
        }),
      } as never),
    ).toMatchObject({ session_id: 'unavailable', exit_code: 1 });
    const missingFields: TirionProcessRunner = async () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
    });
    await expect(
      runTirionTask({
        runId: 'missing-fields',
        worktree: '/tmp/repo',
        prompt: 'repair',
        processRunner: missingFields,
      }),
    ).rejects.toThrow('missing outcome or exit_code');
    const oldLog = console.log;
    const messages: string[] = [];
    console.log = (message?: unknown) => messages.push(String(message));
    try {
      const session = await tirionPing('/tmp/repo', async (input) => {
        expect(input.command).toBe('tirion');
        expect(input.args).toEqual([
          '--prompt',
          'Reply with exactly: ok',
          '--cd',
          '/tmp/repo',
          '--mode',
          'ask',
          '--access',
          'workspace',
          '--format',
          'result-json',
          '--prompt-permission-mode',
          'fail-on-ask',
          '--timeout',
          '60',
          '--max-model-requests',
          '1',
          '--build-provider-profile',
          'openai',
          '--build-base-model',
          'gpt-5.6-luna',
        ]);
        expect(input.timeoutMs).toBe(65_000);
        return { stdout: resultJson(0), stderr: '', exitCode: 0 };
      });
      expect(session).toBe('session-y');
      expect(messages).toEqual(['session_id: session-y']);
      const execFile: TirionExecFileRunner = async (command, args, options) => {
        expect(command).toBe('tirion');
        expect(args).toContain('--format');
        expect(options.timeout).toBe(65_000);
        return { stdout: resultJson(0), stderr: '' };
      };
      expect(await tirionPing('/tmp/repo', undefined, execFile)).toBe('session-y');
    } finally {
      console.log = oldLog;
    }
  });

  it('maps ping entrypoint failures to exit status 1 without leaking exception values', async () => {
    const oldExitCode = process.exitCode;
    const oldError = console.error;
    const messages: string[] = [];
    console.error = (message?: unknown) => messages.push(String(message));
    try {
      await runTirionPingCli(async () => 'session-y');
      expect(process.exitCode).toBe(oldExitCode);
      await runTirionPingCli(async () => {
        throw new Error('ping failed');
      });
      expect(process.exitCode).toBe(1);
      expect(messages).toEqual(['ping failed']);
    } finally {
      console.error = oldError;
      process.exitCode = oldExitCode;
    }
  });

  it('runs the actual supervisor with an injected Fake Omega command runner', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'brickguard-worker-'));
    const output = resultJson(0);
    const commandRunner = {
      defaultTimeoutMs: 300_000,
      previewChars: 1000,
      run: async () => ({
        id: 'fake-command-run',
        profileId: 'tirion-worker',
        profileName: 'Fake Tirion command',
        runtime: 'custom',
        status: 'succeeded',
        command: 'tirion',
        args: [],
        cwd: directory,
        startedAt: new Date(0).toISOString(),
        endedAt: new Date(1).toISOString(),
        durationMs: 1,
        exitCode: 0,
        stdout: output,
        stderr: '',
        timedOut: false,
        cancelled: false,
        timeoutMs: 300_000,
        summary: 'fake completion',
        evidence: {
          commandLine: [],
          sandboxMode: 'local',
          taskPreview: '',
          stdoutPreview: output,
          stderrPreview: '',
          stdoutBytes: output.length,
          stderrBytes: 0,
        },
      }),
    } as unknown as CommandSubagentRunner;
    const oldOmegaHome = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = path.join(directory, 'omega-home');
    try {
      const result = await runTirionTask({
        runId: 'supervised-fake-command',
        worktree: directory,
        prompt: 'repair',
        commandRunner,
        sessionStorePath: path.join(directory, 'sessions.json'),
      });
      expect(result.session_id).toBe('session-y');
    } finally {
      if (oldOmegaHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = oldOmegaHome;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
