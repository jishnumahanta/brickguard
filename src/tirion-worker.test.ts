import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandSubagentRunner } from '@future-agi/omega-core';
import {
  resultFromSubagent,
  runTirionTask,
  runTirionPingCli,
  tirionPing,
  type TirionExecFileRunner,
  type TirionProcessRunner,
  type TirionSupervisorAdapter,
} from './tirion-worker.js';

class FakeTirionProcessRunner {
  calls: Array<{ command: string; args: readonly string[]; env: Record<string, string> }> = [];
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
  it('retries provider disconnects twice at most and passes only PATH and HOME', async () => {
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
    expect(Object.keys(fake.calls[0]?.env ?? {}).sort()).toEqual(['HOME', 'PATH']);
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
    ).rejects.toThrow('missing session_id');
    const oldLog = console.log;
    const messages: string[] = [];
    console.log = (message?: unknown) => messages.push(String(message));
    try {
      const session = await tirionPing('/tmp/repo', async (input) => {
        expect(input.command).toBe('tirion');
        expect(input.args).toContain('ask');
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
