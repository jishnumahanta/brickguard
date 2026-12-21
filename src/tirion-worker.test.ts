import { describe, expect, it } from 'vitest';
import { runTirionTask, type TirionProcessRunner } from './tirion-worker.js';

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
});
