import path from 'node:path';
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentRunResult,
} from '@future-agi/omega-core';

/** JSON result returned by Tirion's `result-json` output mode. */
export interface TirionResult {
  session_id: string;
  outcome: { status: string };
  exit_code: number;
  final_text: string;
  usage: unknown;
}

/** The injectable execution seam used by tests; production calls Omega's command runner. */
export type TirionProcessRunner = (input: {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

/** Injectable supervisor contract for tests that must not spawn a real Tirion process. */
export type TirionSupervisorAdapter = Pick<SubagentSupervisor, 'start' | 'wait' | 'dispose'>;

/** Exec-file seam for testing the default `tirion ping` command without launching it. */
export type TirionExecFileRunner = (
  command: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

function parseResult(stdout: string): TirionResult {
  const result: unknown = JSON.parse(stdout);
  if (!result || typeof result !== 'object') throw new Error('Tirion returned invalid result JSON');
  const value = result as Partial<TirionResult>;
  if (!value.session_id || !value.outcome || typeof value.exit_code !== 'number') {
    throw new Error('Tirion result is missing session_id, outcome, or exit_code');
  }
  return value as TirionResult;
}

/** Runs a supervised Tirion CLI task with its child environment restricted to PATH and HOME. */
export async function runTirionTask(options: {
  runId: string;
  worktree: string;
  prompt: string;
  timeoutSeconds?: number;
  maxRequests?: number;
  maxAttempts?: number;
  processRunner?: TirionProcessRunner;
  supervisor?: TirionSupervisorAdapter;
  sandbox?: LocalSandbox;
  commandRunner?: CommandSubagentRunner;
  sessionStorePath?: string;
}): Promise<TirionResult> {
  const timeoutSeconds = options.timeoutSeconds ?? 300;
  const maxRequests = options.maxRequests ?? 8;
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  const profile = createShellSubagentProfile({
    id: 'tirion-worker',
    name: 'Tirion supervised coding worker',
    command: 'tirion',
    args: [
      '--prompt',
      options.prompt,
      '--cd',
      path.resolve(options.worktree),
      '--mode',
      'build',
      '--access',
      'workspace',
      '--format',
      'result-json',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--timeout',
      String(timeoutSeconds),
      '--max-model-requests',
      String(maxRequests),
    ],
    env,
    timeoutMs: timeoutSeconds * 1000,
  });
  if (options.processRunner) {
    for (let attempt = 0; attempt <= (options.maxAttempts ?? 2); attempt += 1) {
      const result = await options.processRunner({
        command: 'tirion',
        args: profile.args ?? [],
        cwd: path.resolve(options.worktree),
        env,
        timeoutMs: timeoutSeconds * 1000,
      });
      const parsed = parseResult(result.stdout);
      if (parsed.exit_code === 75 && attempt < (options.maxAttempts ?? 2)) continue;
      return parsed;
    }
    throw new Error('Tirion provider connection failed after retries');
  }
  const runner =
    options.commandRunner ?? new CommandSubagentRunner({ defaultTimeoutMs: timeoutSeconds * 1000 });
  const supervisor =
    options.supervisor ??
    new SubagentSupervisor({
      runner,
      store: new FileSubagentSessionStore(
        options.sessionStorePath ?? path.join('runs', options.runId, 'subagents', 'sessions.json'),
      ),
      maxConcurrent: 1,
      maxDepth: 1,
    });
  const sandbox =
    options.sandbox ??
    new LocalSandbox({
      mode: 'local',
      root: path.resolve(options.worktree),
      inheritEnv: false,
      env,
    });
  try {
    for (let attempt = 0; attempt <= (options.maxAttempts ?? 2); attempt += 1) {
      const session = await supervisor.start({
        task: options.prompt,
        profile,
        sandbox,
        cwd: path.resolve(options.worktree),
        env,
        traceValueFree: true,
        parent: { runId: options.runId, agentId: 'fixer' },
      });
      const done =
        session.status === 'queued' || session.status === 'running'
          ? await supervisor.wait(session.id)
          : session;
      if (!done.result)
        throw new Error(`Tirion session ${done.id} ended: ${done.error ?? done.status}`);
      const parsed = parseResult(done.result.stdout);
      if (parsed.exit_code === 75 && attempt < (options.maxAttempts ?? 2)) continue;
      return parsed;
    }
    throw new Error('Tirion provider connection failed after retries');
  } finally {
    supervisor.dispose();
  }
}

/** Maps an Omega command result into the JSON fields expected from a Tirion process. */
export function resultFromSubagent(result: SubagentRunResult): TirionResult {
  return parseResult(result.stdout);
}

/** Executes a read-only Tirion ping and returns its JSON session id. */
export async function tirionPing(
  repo = process.cwd(),
  processRunner?: TirionProcessRunner,
  execFileRunner?: TirionExecFileRunner,
): Promise<string> {
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  const args = [
    '--prompt',
    'Reply with exactly: ok',
    '--cd',
    repo,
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
  ];
  let stdout: string;
  if (processRunner) {
    const run = await processRunner({
      command: 'tirion',
      args,
      cwd: path.resolve(repo),
      env,
      timeoutMs: 65_000,
    });
    stdout = run.stdout;
  } else if (execFileRunner) {
    const run = await execFileRunner('tirion', args, { env, timeout: 65_000 });
    stdout = run.stdout;
  } else {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = await promisify(execFile)('tirion', args, { env, timeout: 65_000 });
    stdout = run.stdout;
  }
  const result = parseResult(stdout);
  console.log(`session_id: ${result.session_id}`);
  return result.session_id;
}

/** Runs the ping CLI entrypoint and converts failures to a non-zero process status. */
export async function runTirionPingCli(ping: () => Promise<string> = tirionPing): Promise<void> {
  try {
    await ping();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href
) {
  void runTirionPingCli();
}
