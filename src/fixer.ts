import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCell, type CellResult, type Runner } from './arduino.js';
import { compareCores, checkOtaSafety } from './ota/checks.js';
import { defaultSlotBytes } from './ota/partition.js';
import {
  runTirionCommand,
  runTirionTask,
  type TirionProcessRunner,
  type TirionResult,
} from './tirion-worker.js';
import { SonarClient } from './sonar.js';
import type { Cell } from './matrix.js';
import { extractAbsolutePaths, type FailureGroup } from './failures.js';
import type { Target } from './targets.js';

const execFileAsync = promisify(execFile);

/** One named verifier decision and the evidence used to reach it. */
export interface FixCheck {
  name: string;
  status: 'pass' | 'fail' | 'skipped';
  evidence: string;
}

/** A fixer outcome and the complete verification evidence retained for reporting. */
export interface FixOutcome {
  signature: string;
  description?: string;
  signature8: string;
  status: 'accepted' | 'rejected' | 'skipped';
  detail: string;
  worktree: string | null;
  branch: string | null;
  sessionId?: string;
  usage?: unknown;
  estimatedCostUsd?: number | null;
  checks: FixCheck[];
  rejectionReasons: string[];
  proofPath?: string;
  patchPath?: string;
  pullRequestUrl?: string;
  sizeGrowth?: { bytes: number | null; percent: number | null };
  verifiedResults?: CellResult[];
  retries?: string[];
  permissionDenials?: string[];
}

/** Inputs required to repair and independently verify one eligible failure group. */
export interface FixFailureOptions {
  group: FailureGroup;
  target: Target;
  cells: Cell[];
  results: CellResult[];
  commitSha: string;
  sourceCheckout: string;
  cacheRoot: string;
  worktreeRoot?: string;
  runDir: string;
  runId: string;
  timeoutSeconds?: number;
  maxRequests?: number;
  maxAttempts?: number;
  maxChangedLines?: number;
  tirionProviderProfile?: string;
  tirionBaseModel?: string;
  sonarProject?: string;
  repairBrief?: string;
  push?: boolean;
  runner?: Runner;
  processRunner?: TirionProcessRunner;
  sonarClient?: SonarClient;
  onEvent?: (event: string, fields: Record<string, unknown>) => Promise<void>;
}

interface EligibleFailure {
  failing: Cell;
  baseline: Cell;
  failureResult: CellResult;
}

interface WorktreeVerification {
  checks: FixCheck[];
  reasons: string[];
  sizeGrowth?: FixOutcome['sizeGrowth'];
  fixedResults: CellResult[];
}

interface ReusableFixProof {
  proofPath: string;
  sessionId?: string;
  usage?: unknown;
  retries: string[];
}

/** Repairs a new-core-only failure in an isolated worktree and retains proof either way. */
export async function fixFailureGroup(options: FixFailureOptions): Promise<FixOutcome> {
  const signature8 = createHash('sha256').update(options.group.signature).digest('hex').slice(0, 8);
  const eligible = findEligibleFailures(options.group, options.cells, options.results);
  if (eligible.length === 0) {
    return outcome(
      options,
      signature8,
      'skipped',
      'No failed new-core cell has a passing baseline core.',
      [],
    );
  }
  const root = path.resolve(options.worktreeRoot ?? 'work/worktrees');
  const worktree = path.join(root, `${safeName(options.target.name)}-${signature8}`);
  const branch = `brickguard/fix-${signature8}`;
  await mkdir(root, { recursive: true });
  await ensureFixWorktree(options.sourceCheckout, worktree, branch, options.commitSha);
  await ensureBuildPathExcluded(worktree);
  const rejectionReasons: string[] = [];
  const permissionDenials: string[] = [];
  let lastResult: TirionResult | undefined;
  let checks: FixCheck[] = [];
  let sizeGrowth: FixOutcome['sizeGrowth'];
  const retries: string[] = [];
  const timeoutSeconds = options.timeoutSeconds ?? 1500;
  const maxRequests = options.maxRequests ?? 80;
  const finishReverifiedFix = async (
    verified: WorktreeVerification,
    reusableProof: ReusableFixProof,
  ): Promise<FixOutcome> => {
    const commit = await commitFix(options, worktree, branch, eligible[0]!.failing.core);
    const estimatedCostUsd = estimatedCost(reusableProof.usage);
    const proof = await persistProof(options, signature8, {
      signature: options.group.signature,
      status: 'accepted',
      branch,
      worktree,
      commit,
      sessionId: reusableProof.sessionId,
      usage: reusableProof.usage,
      retries: reusableProof.retries,
      estimatedCostUsd,
      permissionDenials: permissionDenials.length ? permissionDenials : undefined,
      checks: verified.checks,
      sizeGrowth: verified.sizeGrowth,
      reusedPriorProofPath: reusableProof.proofPath,
    });
    let pullRequestUrl: string | undefined;
    let publishWarning: string | undefined;
    if (options.push) {
      try {
        pullRequestUrl = await pushFix(options, worktree, branch, verified.checks, proof.data);
      } catch (error) {
        publishWarning = error instanceof Error ? error.message : String(error);
        await options.onEvent?.('fixer.push_failed', {
          signature: options.group.signature,
          description: options.group.description,
          error: publishWarning,
        });
      }
    }
    if (pullRequestUrl || publishWarning) {
      proof.data.pullRequestUrl = pullRequestUrl;
      proof.data.publishWarning = publishWarning;
      await writeFile(proof.proofPath, `${JSON.stringify(proof.data, null, 2)}\\n`);
    }
    return {
      signature: options.group.signature,
      description: options.group.description,
      signature8,
      status: 'accepted',
      detail: 'Previously committed fix passed all verifier checks again.',
      worktree,
      branch,
      sessionId: reusableProof.sessionId,
      retries: reusableProof.retries,
      usage: reusableProof.usage,
      estimatedCostUsd,
      checks: verified.checks,
      rejectionReasons: [],
      proofPath: proof.proofPath,
      patchPath: proof.patchPath,
      pullRequestUrl,
      sizeGrowth: verified.sizeGrowth,
      verifiedResults: verified.fixedResults,
    };
  };

  const reusableProof = await findReusableAcceptedProof(options, worktree, branch);
  if (reusableProof) {
    const verified = await verifyWorktree(options, worktree, eligible);
    checks = verified.checks;
    sizeGrowth = verified.sizeGrowth;
    if (verified.reasons.length === 0) {
      await options.onEvent?.('fixer.reverified_commit', {
        signature: options.group.signature,
        description: options.group.description,
        priorProofPath: reusableProof.proofPath,
        worktree,
      });
      return finishReverifiedFix(verified, reusableProof);
    }
    rejectionReasons.push(...verified.reasons);
  }

  let previousDiff = '';
  let previousBuildChecksPassed = false;
  for (let attempt = 1; attempt <= Math.max(1, options.maxAttempts ?? 3); attempt += 1) {
    if (attempt === 1 || !previousBuildChecksPassed)
      await resetWorktree(worktree, options.commitSha);
    const prompt = repairPrompt(
      options,
      eligible,
      rejectionReasons,
      permissionDenials,
      worktree,
      previousDiff,
    );
    try {
      lastResult = await runTirionTask({
        runId: options.runId,
        worktree,
        prompt,
        timeoutSeconds,
        maxRequests,
        maxAttempts: 1,
        providerProfile: options.tirionProviderProfile,
        baseModel: options.tirionBaseModel,
        processRunner: options.processRunner,
        sessionStorePath: path.join(options.runDir, 'subagents', 'sessions.json'),
      });
    } catch (error) {
      const workerError = error instanceof Error ? error.message : String(error);
      rejectionReasons.push(`Tirion worker failed: ${workerError}`);
      const permissionDenial = extractPermissionDenial(workerError);
      if (permissionDenial) {
        permissionDenials.push(permissionDenial);
        await options.onEvent?.('fixer.permission_denied', {
          signature: options.group.signature,
          description: options.group.description,
          attempt,
          reason: permissionDenial,
          worktree,
        });
      }
      previousDiff = await worktreeDiff(worktree, options.commitSha);
      previousBuildChecksPassed = false;
      await options.onEvent?.('fixer.worker_failed', {
        signature: options.group.signature,
        description: options.group.description,
        attempt,
        error: String(error),
        worktree,
      });
      continue;
    }
    if (lastResult.retryCount)
      retries.push(
        `Tirion connection retry ${lastResult.retryCount} time(s) for ${options.group.signature}.`,
      );
    await options.onEvent?.('fixer.session', {
      signature: options.group.signature,
      description: options.group.description,
      attempt,
      sessionId: lastResult.session_id,
      usage: lastResult.usage,
      estimatedCostUsd: estimatedCost(lastResult.usage),
      exitCode: lastResult.exit_code,
    });
    if (lastResult.exit_code !== 0) {
      const errorDetail = lastResult.error?.replace(/\s+/g, ' ').trim().slice(0, 500);
      const exitReason = `Tirion exited with code ${lastResult.exit_code}${errorDetail ? `: ${errorDetail}` : '.'}`;
      rejectionReasons.push(exitReason);
      const permissionDenial = extractPermissionDenial(errorDetail ?? '');
      if (permissionDenial) {
        permissionDenials.push(permissionDenial);
        await options.onEvent?.('fixer.permission_denied', {
          signature: options.group.signature,
          description: options.group.description,
          attempt,
          reason: permissionDenial,
          worktree,
        });
      }
      previousDiff = await worktreeDiff(worktree, options.commitSha);
      previousBuildChecksPassed = false;
      continue;
    }
    const verified = await verifyWorktree(options, worktree, eligible);
    checks = verified.checks;
    sizeGrowth = verified.sizeGrowth;
    rejectionReasons.push(...verified.reasons);
    previousDiff = await worktreeDiff(worktree, options.commitSha);
    previousBuildChecksPassed = buildChecksPassed(verified.checks);
    if (verified.reasons.length === 0) {
      const commit = await commitFix(options, worktree, branch, eligible[0]!.failing.core);
      const proof = await persistProof(options, signature8, {
        signature: options.group.signature,
        status: 'accepted',
        branch,
        worktree,
        commit,
        sessionId: lastResult.session_id,
        usage: lastResult.usage,
        retries,
        estimatedCostUsd: estimatedCost(lastResult.usage),
        permissionDenials: permissionDenials.length ? permissionDenials : undefined,
        checks,
        sizeGrowth,
      });
      let pullRequestUrl: string | undefined;
      let publishWarning: string | undefined;
      if (options.push) {
        try {
          pullRequestUrl = await pushFix(options, worktree, branch, checks, proof.data);
        } catch (error) {
          publishWarning = error instanceof Error ? error.message : String(error);
          await options.onEvent?.('fixer.push_failed', {
            signature: options.group.signature,
            description: options.group.description,
            error: publishWarning,
          });
        }
      }
      if (pullRequestUrl || publishWarning) {
        proof.data.pullRequestUrl = pullRequestUrl;
        proof.data.publishWarning = publishWarning;
        await writeFile(proof.proofPath, `${JSON.stringify(proof.data, null, 2)}\n`);
      }
      return {
        signature: options.group.signature,
        description: options.group.description,
        signature8,
        status: 'accepted',
        detail: publishWarning
          ? `Verified locally; publish failed: ${publishWarning}`
          : 'All required verifier checks passed.',
        worktree,
        branch,
        sessionId: lastResult.session_id,
        retries,
        usage: lastResult.usage,
        estimatedCostUsd: estimatedCost(lastResult.usage),
        permissionDenials: permissionDenials.length ? permissionDenials : undefined,
        checks,
        rejectionReasons: [],
        proofPath: proof.proofPath,
        patchPath: proof.patchPath,
        pullRequestUrl,
        sizeGrowth,
        verifiedResults: verified.fixedResults,
      };
    }
    await options.onEvent?.('fixer.rejected', {
      signature: options.group.signature,
      description: options.group.description,
      attempt,
      reasons: verified.reasons,
      worktree,
    });
  }

  const rejected = outcome(options, signature8, 'rejected', rejectionReasons.join(' '), checks);
  rejected.worktree = worktree;
  rejected.branch = branch;
  rejected.sessionId = lastResult?.session_id;
  rejected.usage = lastResult?.usage;
  rejected.estimatedCostUsd = lastResult ? estimatedCost(lastResult.usage) : null;
  rejected.rejectionReasons = rejectionReasons;
  rejected.permissionDenials = permissionDenials.length ? permissionDenials : undefined;
  rejected.sizeGrowth = sizeGrowth;
  rejected.retries = retries;
  await options.onEvent?.('fixer.rejected', {
    signature: options.group.signature,
    description: options.group.description,
    reasons: rejectionReasons,
    worktree,
  });
  const proof = await persistProof(options, signature8, { ...rejected });
  rejected.proofPath = proof.proofPath;
  rejected.patchPath = proof.patchPath;
  return rejected;
}

/** Resolves Sonar issues in an isolated BrickGuard worktree and verifies tests, lint and audit. */
export async function runSonarSelfFix(options: {
  runId: string;
  sourceCheckout?: string;
  checkRunner?: (
    worktree: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string; code: number }>;
  round: number;
  runDir: string;
  sonarProject: string;
  gateStatus: string;
  issues: Array<{
    rule: string;
    severity: string;
    message: string;
    component: string;
    line?: number;
  }>;
  worktreeRoot?: string;
  timeoutSeconds?: number;
  maxRequests?: number;
  maxAttempts?: number;
  tirionProviderProfile?: string;
  tirionBaseModel?: string;
  processRunner?: TirionProcessRunner;
  onEvent?: (event: string, fields: Record<string, unknown>) => Promise<void>;
}): Promise<FixOutcome> {
  const signature = `SonarQube ${options.sonarProject} quality gate ${options.gateStatus}`;
  const signature8 = `self-fix-${options.round}`;
  const sourceCheckout = path.resolve(options.sourceCheckout ?? process.cwd());
  const worktreeRoot = path.resolve(options.worktreeRoot ?? 'work/worktrees');
  const worktree = path.join(worktreeRoot, `brickguard-self-fix-${options.round}`);
  const branch = `brickguard/self-fix-${options.round}`;
  await mkdir(worktreeRoot, { recursive: true });
  await execGit(sourceCheckout, ['worktree', 'add', '-b', branch, worktree, 'HEAD']);
  const failures: string[] = [];
  const retries: string[] = [];
  const checks: FixCheck[] = [];
  let lastResult: TirionResult | undefined;
  const issueText = options.issues
    .map(
      (issue) =>
        `${issue.severity} ${issue.rule} ${issue.component}${issue.line ? `:${issue.line}` : ''}: ${issue.message}`,
    )
    .join('\n');
  for (let attempt = 1; attempt <= (options.maxAttempts ?? 2); attempt += 1) {
    if (attempt > 1 && failures.length > 0)
      retries.push(`Self-fix retried after: ${failures.join('; ')}`);
    const prompt = [
      `Fix SonarQube Cloud findings for ${options.sonarProject} on main. Gate status: ${options.gateStatus}.`,
      `Open issues:\n${issueText || '(the gate is not OK but no open issue details were returned)'}`,
      'Make the smallest code-only change. Do not edit tests, CI or lock files and do not add dependencies.',
      'After each attempt the supervisor runs the complete test suite, lint and high/critical audit gate.',
      failures.length ? `Verifier rejection reasons:\n- ${failures.join('\n- ')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    lastResult = await runTirionTask({
      runId: options.runId,
      worktree,
      prompt,
      timeoutSeconds: options.timeoutSeconds ?? 1500,
      maxRequests: options.maxRequests ?? 80,
      maxAttempts: 1,
      resumeSessionId: attempt > 1 ? lastResult?.session_id : undefined,
      providerProfile: options.tirionProviderProfile,
      baseModel: options.tirionBaseModel,
      processRunner: options.processRunner,
      sessionStorePath: path.join(options.runDir, 'subagents', 'sessions.json'),
    });
    await options.onEvent?.('sonar.self_fix.session', {
      round: options.round,
      attempt,
      sessionId: lastResult.session_id,
      usage: lastResult.usage,
      estimatedCostUsd: estimatedCost(lastResult.usage),
      exitCode: lastResult.exit_code,
    });
    checks.length = 0;
    failures.length = 0;
    if (lastResult.exit_code !== 0) failures.push(`Tirion exited with ${lastResult.exit_code}.`);
    for (const [name, args] of [
      ['tests', ['test']],
      ['lint', ['run', 'lint']],
      ['audit', ['audit', '--audit-level=high']],
    ] as const) {
      const result = await runNpmCheck(worktree, [...args], options.checkRunner);
      checks.push({ name, status: result.ok ? 'pass' : 'fail', evidence: result.detail });
      if (!result.ok) failures.push(`${name}: ${result.detail}`);
    }
    if (failures.length === 0) {
      const changed = await execGit(worktree, ['status', '--short']);
      if (!changed) {
        failures.push('Tirion made no source changes for the reported Sonar findings.');
        continue;
      }
      checks.push({ name: 'source_changes', status: 'pass', evidence: changed });
      await execGit(worktree, ['add', '--all']);
      await execGit(worktree, [
        'commit',
        '-m',
        `fix: resolve SonarQube findings in round ${options.round}`,
      ]);
      const commit = await execGit(worktree, ['rev-parse', 'HEAD']);
      const directory = path.join(options.runDir, 'fixes', signature8);
      await mkdir(directory, { recursive: true });
      const proofPath = path.join(directory, 'proof.json');
      const patchPath = path.join(directory, 'fix.patch');
      const proof = {
        signature,
        status: 'accepted',
        round: options.round,
        branch,
        worktree,
        commit,
        sessionId: lastResult.session_id,
        usage: lastResult.usage,
        estimatedCostUsd: estimatedCost(lastResult.usage),
        checks,
      };
      await writeFile(proofPath, `${JSON.stringify(proof, null, 2)}\n`);
      const patch = await execGit(worktree, ['diff', '--binary', 'HEAD^', 'HEAD']);
      await writeFile(patchPath, patch ? `${patch}\n` : '');
      return {
        signature,
        signature8,
        status: 'accepted',
        detail: 'Tests, lint and audit passed.',
        worktree,
        branch,
        sessionId: lastResult.session_id,
        usage: lastResult.usage,
        estimatedCostUsd: estimatedCost(lastResult.usage),
        checks,
        rejectionReasons: [],
        proofPath,
        patchPath,
        retries,
      };
    }
  }
  const directory = path.join(options.runDir, 'fixes', signature8);
  await mkdir(directory, { recursive: true });
  const proofPath = path.join(directory, 'proof.json');
  const patchPath = path.join(directory, 'fix.patch');
  const proof = {
    signature,
    status: 'rejected',
    round: options.round,
    branch,
    worktree,
    sessionId: lastResult?.session_id,
    usage: lastResult?.usage,
    rejectionReasons: failures,
    checks,
  };
  await writeFile(proofPath, `${JSON.stringify(proof, null, 2)}\n`);
  const patch = await execGit(worktree, ['diff', '--binary', 'HEAD']);
  await writeFile(patchPath, patch ? `${patch}\n` : '');
  return {
    signature,
    signature8,
    status: 'rejected',
    detail: failures.join(' '),
    worktree,
    branch,
    sessionId: lastResult?.session_id,
    usage: lastResult?.usage,
    estimatedCostUsd: lastResult ? estimatedCost(lastResult.usage) : null,
    checks,
    rejectionReasons: failures,
    proofPath,
    patchPath,
    retries,
  };
}

async function runNpmCheck(
  worktree: string,
  args: string[],
  runner?: (
    worktree: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string; code: number }>,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const result = runner
      ? await runner(worktree, args)
      : await execFileAsync('npm', args, {
          cwd: worktree,
          timeout: 10 * 60_000,
          maxBuffer: 20 * 1024 * 1024,
        });
    if ('code' in result && result.code !== undefined && result.code !== 0) {
      return {
        ok: false,
        detail: `exit ${result.code}: ${(result.stdout + '\\n' + result.stderr).slice(-1200)}`,
      };
    }
    const detail = `${result.stdout.trim()} ${result.stderr.trim()}`.trim();
    return { ok: true, detail: detail.slice(-1200) || `npm ${args.join(' ')} exited 0` };
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
    const detail = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}\n${failure.message}`.trim();
    return { ok: false, detail: `exit ${failure.code ?? 1}: ${detail.slice(-1200)}` };
  }
}

function findEligibleFailures(
  group: FailureGroup,
  cells: Cell[],
  results: CellResult[],
): EligibleFailure[] {
  const byId = new Map(results.map((result) => [result.cellId, result]));
  const selected: EligibleFailure[] = [];
  for (const cellId of group.cells) {
    const failing = cells.find((cell) => cell.id === cellId);
    const failureResult = byId.get(cellId);
    if (!failing || !failureResult || failureResult.ok || !/^4\./.test(failing.core)) continue;
    const baselines = cells
      .filter((candidate) => sameTargetBoard(candidate, failing) && coreMajor(candidate.core) < 4)
      .filter((candidate) => byId.get(candidate.id)?.ok)
      .sort((a, b) => compareVersion(b.core, a.core));
    const baseline = baselines[0];
    if (baseline) selected.push({ failing, baseline, failureResult });
  }
  return selected;
}

function sameTargetBoard(left: Cell, right: Cell): boolean {
  return (
    left.target === right.target && left.example === right.example && left.board === right.board
  );
}

function coreMajor(version: string): number {
  return Number(version.split('.')[0]);
}

function compareVersion(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function repairPrompt(
  options: FixFailureOptions,
  eligible: EligibleFailure[],
  rejectionReasons: string[],
  permissionDenials: string[],
  worktree: string,
  previousDiff: string,
): string {
  const first = eligible[0]!;
  const failing = mapToWorktree(first.failing, options.sourceCheckout, worktree);
  const baseline = mapToWorktree(first.baseline, options.sourceCheckout, worktree);
  const failingCommand = verificationCommand(options, failing, worktree);
  const baselineCommand = verificationCommand(options, baseline, worktree);
  const errors = eligible.flatMap(({ failureResult }) => failureResult.errors).slice(0, 10);
  const files = extractAffectedFiles(errors);
  return [
    `Repair the ${options.target.name} build for Arduino-ESP32 ${first.failing.core}.`,
    `Exact failing-core verification command (you MUST run it): ${failingCommand}`,
    `Exact baseline-core verification command (you MUST run it too): ${baselineCommand}`,
    'Run both exact commands after every change and only stop when both compile successfully. If you cannot make both commands compile, say so plainly instead of claiming success.',
    `The exact throwaway build paths are inside the worktree under ${path.join(worktree, '.brickguard-build')}. Use exactly those build paths. If a command is refused by the sandbox or permissions, do not retry it in another way and do not ask for permission: finish with your best reasoned fix and say that you could not compile. The Verifier compiles independently. Never ask for permission.`,
    permissionDenials.length
      ? `Previous Tirion permission denial (do not repeat it):\n- ${permissionDenials.join('\n- ')}`
      : '',
    `First compiler error lines:\n${errors.join('\n') || '(no compiler error lines were captured)'}`,
    `Affected files: ${files.join(', ') || '(not identified; inspect only the compiler-referenced source)'}`,
    options.repairBrief ? `Repair brief from Triage: ${options.repairBrief}` : '',
    'Hard constraints: make the smallest possible change; keep the code compiling on the OLD core too; preprocessor guards must use macros that exist on both cores, for example ESP_ARDUINO_VERSION with ESP_ARDUINO_VERSION_VAL(4, 0, 0) or ESP_ARDUINO_VERSION_MAJOR; enums such as SPI3_HOST cannot be tested with #if defined(...); do not reformat or touch unrelated files; do not edit tests or CI; do not add dependencies.',
    rejectionReasons.length
      ? `Verifier rejection reasons to address:\n- ${rejectionReasons.join('\n- ')}`
      : '',
    previousDiff ? `Previous attempt diff:\n${previousDiff}` : '',
    'At the end, explain the change in exactly 3 sentences and state plainly whether both exact verification commands compiled.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Builds the exact clean compile command that Tirion must execute before answering. */
function verificationCommand(options: FixFailureOptions, cell: Cell, worktree: string): string {
  const dataDir = path.join(options.cacheRoot, `core-${cell.core}`);
  const userDir = path.join(options.cacheRoot, `user-${cell.core}`);
  const buildPath = path.join(worktree, '.brickguard-build', cell.core);
  const libraries = [worktree, ...cell.libraries.filter((library) => library !== worktree)];
  return [
    `ARDUINO_DIRECTORIES_DATA=${shellArgument(dataDir)}`,
    `ARDUINO_DIRECTORIES_USER=${shellArgument(userDir)}`,
    'arduino-cli',
    'compile',
    '--clean',
    '-b',
    `esp32:esp32:${cell.board}`,
    ...libraries.flatMap((library) => ['--library', shellArgument(library)]),
    shellArgument(cell.sketch),
    '--build-path',
    shellArgument(buildPath),
  ].join(' ');
}

/** Quotes a prompt path only when the shell would otherwise split it. */
function shellArgument(value: string): string {
  if (!value) return "''";
  if (!/[\s'"$`]/.test(value)) return value;
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function extractAffectedFiles(lines: string[]): string[] {
  const paths = new Set<string>();
  for (const line of lines) {
    const path = extractAbsolutePaths(line)[0];
    if (path) paths.add(path);
  }
  return [...paths];
}

function safeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function findReusableAcceptedProof(
  options: FixFailureOptions,
  worktree: string,
  branch: string,
): Promise<ReusableFixProof | undefined> {
  const head = await execGit(worktree, ['rev-parse', 'HEAD']);
  if (head === options.commitSha) return undefined;
  try {
    await execGit(worktree, ['merge-base', '--is-ancestor', options.commitSha, head]);
  } catch {
    return undefined;
  }
  if (await execGit(worktree, ['status', '--porcelain'])) return undefined;

  const runsRoot = path.dirname(path.resolve(options.runDir));
  let runs;
  try {
    runs = await readdir(runsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const currentRun = path.resolve(options.runDir);
  const signature8 = createHash('sha256').update(options.group.signature).digest('hex').slice(0, 8);
  const priorRuns = runs
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => right.name.localeCompare(left.name));
  for (const run of priorRuns) {
    const runDir = path.join(runsRoot, run.name);
    if (path.resolve(runDir) === currentRun) continue;
    const proofPath = path.join(runDir, 'fixes', signature8, 'proof.json');
    try {
      const proof = JSON.parse(await readFile(proofPath, 'utf8')) as Record<string, unknown>;
      if (
        proof.status !== 'accepted' ||
        proof.signature !== options.group.signature ||
        proof.branch !== branch ||
        proof.commit !== head ||
        typeof proof.worktree !== 'string' ||
        path.resolve(proof.worktree) !== path.resolve(worktree)
      )
        continue;
      return {
        proofPath,
        ...(typeof proof.sessionId === 'string' ? { sessionId: proof.sessionId } : {}),
        ...(proof.usage === undefined ? {} : { usage: proof.usage }),
        retries: Array.isArray(proof.retries)
          ? proof.retries.filter((retry): retry is string => typeof retry === 'string')
          : [],
      };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Resets an attempt to the pinned source commit and removes untracked files. */
async function resetWorktree(worktree: string, commitSha: string): Promise<void> {
  await execGit(worktree, ['reset', '--hard', commitSha]);
  await execGit(worktree, ['clean', '-fd']);
}

/** Returns the current patch relative to the pinned source commit for the next prompt. */
async function worktreeDiff(worktree: string, commitSha: string): Promise<string> {
  return execGit(worktree, ['diff', commitSha]);
}

/** Reports whether every independent compile check passed in an attempt. */
function buildChecksPassed(checks: FixCheck[]): boolean {
  const buildChecks = checks.filter(
    (check) =>
      check.name.startsWith('new_core_build:') ||
      check.name.startsWith('baseline_build:') ||
      check.name.startsWith('previously_passing_cell:'),
  );
  return buildChecks.length > 0 && buildChecks.every((check) => check.status === 'pass');
}

async function ensureBuildPathExcluded(worktree: string): Promise<void> {
  const gitExclude = await execGit(worktree, ['rev-parse', '--git-path', 'info/exclude']);
  const excludePath = path.isAbsolute(gitExclude) ? gitExclude : path.resolve(worktree, gitExclude);
  let contents = '';
  try {
    contents = await readFile(excludePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (/^\.brickguard-build\/?$/m.test(contents)) return;
  await mkdir(path.dirname(excludePath), { recursive: true });
  const separator = contents && !contents.endsWith('\n') ? '\n' : '';
  await writeFile(excludePath, `${contents}${separator}.brickguard-build/\n`);
}

async function ensureFixWorktree(
  sourceCheckout: string,
  worktree: string,
  branch: string,
  commitSha: string,
): Promise<void> {
  try {
    await access(worktree);
    const [topLevel, currentBranch] = await Promise.all([
      execGit(worktree, ['rev-parse', '--show-toplevel']),
      execGit(worktree, ['branch', '--show-current']),
    ]);
    const [realTopLevel, realWorktree] = await Promise.all([
      realpath(topLevel),
      realpath(worktree),
    ]);
    if (realTopLevel !== realWorktree || currentBranch !== branch) {
      throw new Error(`Refusing to reuse ${worktree}: it is not the expected ${branch} worktree.`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const branchExists = Boolean(await execGit(sourceCheckout, ['branch', '--list', branch]));
  if (branchExists) {
    await execGit(sourceCheckout, ['worktree', 'add', worktree, branch]);
  } else {
    await execGit(sourceCheckout, ['worktree', 'add', '-b', branch, worktree, commitSha]);
  }
}

async function execGit(repository: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repository, ...args], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return result.stdout.trim();
}

function mapToWorktree(cell: Cell, sourceCheckout: string, worktree: string): Cell {
  const source = path.resolve(sourceCheckout);
  const replace = (value: string): string => {
    const absolute = path.resolve(value);
    const relative = path.relative(source, absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return value;
    return path.join(worktree, relative);
  };
  return { ...cell, sketch: replace(cell.sketch), libraries: cell.libraries.map(replace) };
}

async function verifyWorktree(
  options: FixFailureOptions,
  worktree: string,
  eligible: EligibleFailure[],
): Promise<WorktreeVerification> {
  const checks: FixCheck[] = [];
  const reasons: string[] = [];
  const build = async (cell: Cell): Promise<CellResult> =>
    buildCell(
      mapToWorktree(cell, options.sourceCheckout, worktree),
      options.runner,
      options.cacheRoot,
    );
  const fixedResults: CellResult[] = [];
  for (const failure of eligible) {
    const fixed = await build(failure.failing);
    fixedResults.push(fixed);
    addCheck(
      checks,
      reasons,
      `new_core_build:${failure.failing.id}`,
      fixed.ok,
      `${fixed.ok ? 'clean build passed' : 'build failed'}; exit ${fixed.exitCode}; ${fixed.errors.join(' | ')}`,
    );
  }
  const verifiedIds = new Set(eligible.map(({ failing }) => failing.id));
  for (const failure of eligible) {
    const baseline = await build(failure.baseline);
    verifiedIds.add(failure.baseline.id);
    addCheck(
      checks,
      reasons,
      `baseline_build:${failure.baseline.id}`,
      baseline.ok,
      `${baseline.ok ? 'baseline build passed' : 'baseline build failed'}; exit ${baseline.exitCode}`,
    );
  }
  const originallyPassing = options.cells.filter(
    (cell) =>
      cell.target === options.target.name &&
      options.results.some((result) => result.cellId === cell.id && result.ok) &&
      !verifiedIds.has(cell.id),
  );
  for (const cell of originallyPassing) {
    const rebuilt = await build(cell);
    addCheck(
      checks,
      reasons,
      `previously_passing_cell:${cell.id}`,
      rebuilt.ok,
      `${rebuilt.ok ? 'still builds' : 'regressed'}; exit ${rebuilt.exitCode}`,
    );
  }
  let sizeGrowth: FixOutcome['sizeGrowth'];
  const first = eligible[0]!;
  const fixed = fixedResults[0];
  const oldResult = options.results.find((result) => result.cellId === first.baseline.id);
  if (fixed?.ok && fixed.binPath) {
    const bytes = await readFile(fixed.binPath);
    const ota = checkOtaSafety({ id: fixed.binPath }, bytes, first.failing.board, defaultSlotBytes);
    const allPass = ota.every((check) => check.status === 'pass');
    addCheck(
      checks,
      reasons,
      'ota_image_safety',
      allPass,
      ota.map((check) => `${check.name}=${check.status} (${check.detail})`).join('; '),
    );
    const growth = oldResult
      ? compareCores(oldResult, fixed)
      : { growthBytes: null, growthPercent: null, regression: false };
    sizeGrowth = { bytes: growth.growthBytes, percent: growth.growthPercent };
  } else {
    addCheck(
      checks,
      reasons,
      'ota_image_safety',
      false,
      'No verified app image was produced for OTA checks.',
    );
  }
  const diff = await inspectDiff(worktree, options.maxChangedLines ?? 60, options.commitSha);
  addCheck(
    checks,
    reasons,
    'small_source_diff',
    diff.withinLimit,
    `${diff.changedLines} changed lines (limit ${options.maxChangedLines ?? 60}); ${diff.stat || 'empty diff'}`,
  );
  addCheck(
    checks,
    reasons,
    'allowed_files_only',
    diff.allowedFiles,
    diff.files.join(', ') || 'no changed files',
  );
  const secrets = diff.files.length
    ? await runTirionCommand({
        args: [
          'secrets',
          'scan',
          worktree,
          '--json',
          '--all',
          '--untracked',
          ...diff.files.flatMap((file) => ['--include', file]),
        ],
        cwd: worktree,
        timeoutMs: 60_000,
        processRunner: options.processRunner,
      })
    : null;
  const secretEvidence = secrets
    ? summarizeSecretScan(secrets)
    : { clean: false, evidence: 'no changed files were available to scan' };
  addCheck(checks, reasons, 'secrets_scan', secretEvidence.clean, secretEvidence.evidence);
  if (options.sonarProject) {
    try {
      const sonar = await (options.sonarClient ?? new SonarClient()).projectStatus(
        options.sonarProject,
        'main',
      );
      const pass = sonar.gate.status === 'OK' && sonar.issues.length === 0;
      addCheck(
        checks,
        reasons,
        'sonarqube_gate',
        pass,
        `gate=${sonar.gate.status}; open issues=${sonar.issues.length}`,
      );
    } catch (error) {
      addCheck(
        checks,
        reasons,
        'sonarqube_gate',
        false,
        `SonarQube request failed: ${String(error)}`,
      );
    }
  } else {
    checks.push({ name: 'sonarqube_gate', status: 'skipped', evidence: 'not configured, skipped' });
  }
  return { checks, reasons, sizeGrowth, fixedResults };
}

function summarizeSecretScan(result: { exitCode: number; stdout: string; stderr: string }): {
  clean: boolean;
  evidence: string;
} {
  try {
    const parsed = JSON.parse(result.stdout) as {
      data?: {
        outcome?: unknown;
        complete?: unknown;
        findings?: unknown;
        reviewed_examples?: unknown;
        scanned_files?: unknown;
        incomplete_files?: unknown;
      };
    };
    const data = parsed.data;
    const findings = Array.isArray(data?.findings) ? data.findings.length : null;
    const reviewed = Array.isArray(data?.reviewed_examples) ? data.reviewed_examples.length : null;
    const complete = data?.complete === true;
    const clean =
      result.exitCode === 0 &&
      data?.outcome === 'clean' &&
      complete &&
      findings === 0 &&
      reviewed === 0;
    const coverage = complete
      ? `complete; scanned ${data?.scanned_files ?? 'unknown'} file(s)`
      : `incomplete; ${data?.incomplete_files ?? 'unknown'} file(s) incomplete`;
    const stderr = result.stderr.trim().replace(/\s+/g, ' ').slice(0, 300);
    return {
      clean,
      evidence: `exit ${result.exitCode}; ${coverage}; findings=${findings ?? 'unknown'}; reviewed examples=${reviewed ?? 'unknown'}${stderr ? `; stderr: ${stderr}` : ''}`,
    };
  } catch {
    return {
      clean: false,
      evidence: `exit ${result.exitCode}; scanner returned invalid JSON${result.stderr ? `; stderr: ${result.stderr.trim().replace(/\s+/g, ' ').slice(0, 300)}` : ''}`,
    };
  }
}

function extractPermissionDenial(detail: string): string | undefined {
  const normalized = detail.replace(/\s+/g, ' ').trim();
  return /permission|permitted|fail-on-ask|sandbox|requested permission|allow\s*=|EACCES|EPERM/i.test(
    normalized,
  )
    ? normalized.slice(0, 1000)
    : undefined;
}

function addCheck(
  checks: FixCheck[],
  reasons: string[],
  name: string,
  passed: boolean,
  evidence: string,
): void {
  checks.push({ name, status: passed ? 'pass' : 'fail', evidence });
  if (!passed) reasons.push(`${name}: ${evidence}`);
}

function isBuildArtifact(file: string): boolean {
  return file === '.brickguard-build' || file.startsWith('.brickguard-build/');
}

async function inspectDiff(
  worktree: string,
  maximum: number,
  baseCommit: string,
): Promise<{
  changedLines: number;
  withinLimit: boolean;
  allowedFiles: boolean;
  files: string[];
  stat: string;
}> {
  await execGit(worktree, ['add', '-N', '--', '.']);
  const diffPathspec = ['.', ':(exclude).brickguard-build/**'];
  const [stat, names, numberOutput] = await Promise.all([
    execGit(worktree, ['diff', baseCommit, '--stat', '--', ...diffPathspec]),
    execGit(worktree, ['diff', baseCommit, '--name-only', '--', ...diffPathspec]),
    execGit(worktree, ['diff', baseCommit, '--numstat', '--', ...diffPathspec]),
  ]);
  const files = names ? names.split(/\r?\n/).filter((file) => file && !isBuildArtifact(file)) : [];
  const changedLines = numberOutput
    .split(/\r?\n/)
    .filter(Boolean)
    .reduce((total, row) => {
      const [added, removed] = row.split('\t');
      return total + (Number(added) || 0) + (Number(removed) || 0);
    }, 0);
  const forbidden = files.some(
    (file) =>
      file.startsWith('.github/') ||
      /(^|\/)(?:[^/]*\.(?:test|spec)\.[^/]+|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i.test(
        file,
      ),
  );
  return {
    changedLines,
    withinLimit: changedLines <= maximum,
    allowedFiles: !forbidden,
    files,
    stat,
  };
}

async function commitFix(
  options: FixFailureOptions,
  worktree: string,
  branch: string,
  core: string,
): Promise<string> {
  const workingDiff = await execGit(worktree, ['diff', 'HEAD', '--name-only']);
  const currentHead = await execGit(worktree, ['rev-parse', 'HEAD']);
  if (!workingDiff && currentHead !== options.commitSha) return currentHead;
  await execGit(worktree, ['add', '--all']);
  await execGit(worktree, ['commit', '-m', `fix(${options.target.name}): restore ${core} build`]);
  const commit = await execGit(worktree, ['rev-parse', 'HEAD']);
  if (!commit) throw new Error(`Commit did not produce a SHA for ${branch}`);
  return commit;
}

async function persistProof(
  options: FixFailureOptions,
  signature8: string,
  evidence: Record<string, unknown>,
): Promise<{ proofPath: string; patchPath: string; data: Record<string, unknown> }> {
  const directory = path.join(options.runDir, 'fixes', signature8);
  await mkdir(directory, { recursive: true });
  const proofPath = path.join(directory, 'proof.json');
  const patchPath = path.join(directory, 'fix.patch');
  const data = { ...evidence, proofPath, patchPath };
  await writeFile(proofPath, `${JSON.stringify(data, null, 2)}\n`);
  const worktree = typeof evidence.worktree === 'string' ? evidence.worktree : undefined;
  if (worktree) {
    const patch = await execGit(worktree, ['diff', '--binary', options.commitSha]);
    await writeFile(patchPath, patch ? `${patch}\n` : '');
  } else {
    await writeFile(patchPath, '');
  }
  return { proofPath, patchPath, data };
}

async function pushFix(
  options: FixFailureOptions,
  worktree: string,
  branch: string,
  checks: FixCheck[],
  proof: Record<string, unknown>,
): Promise<string> {
  const remote = await execGit(worktree, ['remote', 'get-url', 'origin']);
  const match = remote.match(/(?:github\.com[:/])([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (!match || match[1] !== 'jishnumahanta')
    throw new Error('Refusing to push: origin is not owned by jishnumahanta.');
  const repo = match[2]!;
  const defaultRef = await execGit(worktree, [
    'symbolic-ref',
    '--short',
    'refs/remotes/origin/HEAD',
  ]);
  const base = defaultRef.replace(/^origin\//, '');
  if (!base) throw new Error('Refusing to open a pull request: origin default branch is unknown.');
  await execGit(worktree, ['push', 'origin', branch]);
  const table = [
    '| Check | Status | Evidence |',
    '|---|---|---|',
    ...checks.map((check) => `| ${check.name} | ${check.status} | ${check.evidence} |`),
    `| Commit | pass | ${String(proof.commit ?? 'verified')} |`,
  ].join('\n');
  const { stdout } = await execFileAsync(
    'gh',
    [
      'pr',
      'create',
      '--draft',
      '--repo',
      `jishnumahanta/${repo}`,
      '--base',
      base,
      '--head',
      branch,
      '--body',
      table,
    ],
    { cwd: worktree, maxBuffer: 1024 * 1024 },
  );
  return stdout.trim();
}

function estimatedCost(usage: unknown): number | null {
  if (!usage || typeof usage !== 'object') return null;
  const value = usage as Record<string, unknown>;
  const session = value.session;
  if (session && typeof session === 'object') {
    const micros = (session as Record<string, unknown>).estimated_usd_micros;
    if (typeof micros === 'number' && Number.isFinite(micros)) return micros / 1_000_000;
  }
  for (const key of ['estimated_cost_usd', 'estimatedCostUsd', 'cost_usd', 'costUsd']) {
    const amount = value[key];
    if (typeof amount === 'number' && Number.isFinite(amount)) return amount;
  }
  return null;
}

function outcome(
  options: FixFailureOptions,
  signature8: string,
  status: FixOutcome['status'],
  detail: string,
  checks: FixCheck[],
): FixOutcome {
  return {
    signature: options.group.signature,
    description: options.group.description,
    signature8,
    status,
    detail,
    worktree: null,
    branch: null,
    checks,
    rejectionReasons: status === 'rejected' ? [detail] : [],
  };
}
