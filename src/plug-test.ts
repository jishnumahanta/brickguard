import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadTargets, type Target } from './targets.js';

export interface PlugTestChild {
  exitCode: number | null;
  kill(signal: 'SIGKILL'): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface PlugTestDependencies {
  launch?: (args: string[], env: NodeJS.ProcessEnv) => PlugTestChild | Promise<PlugTestChild>;
  loadTargets?: () => Promise<Target[]>;
  runsDir?: string;
  workDir?: string;
  timeoutMs?: number;
}

interface LogRecord {
  event?: string;
  stepId?: string;
  exitCode?: number;
  status?: string;
  input?: { workflowNodeId?: string; nodeId?: string };
  metadata?: { workflowNodeId?: string };
}

interface PlugTestReport {
  results?: Array<{ cellId: string; ok: boolean }>;
  groups?: Array<{ signature: string; cells: string[] }>;
  fixes?: Array<{ status: string; checks?: Array<{ status: string }> }>;
}

function journalNodeId(record: LogRecord): string | undefined {
  return record.input?.workflowNodeId ?? record.input?.nodeId ?? record.metadata?.workflowNodeId;
}

async function records(file: string): Promise<LogRecord[]> {
  try {
    return (await readFile(file, 'utf8'))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogRecord);
  } catch {
    return [];
  }
}

function launch(args: string[], env: NodeJS.ProcessEnv): PlugTestChild {
  return spawn(process.execPath, ['dist/cli.js', ...args], {
    cwd: process.cwd(),
    env,
    stdio: 'ignore',
  }) as unknown as PlugTestChild;
}

/** Runs and verifies a kill/resume smoke test against the selected ESP32 core matrix. */
export async function plugTest(dependencies: PlugTestDependencies = {}): Promise<void> {
  const cacheRoot = process.env.BRICKGUARD_CACHE;
  if (!cacheRoot)
    throw new Error('Set BRICKGUARD_CACHE to the Arduino core cache root before plug-test.');
  const runId = `plug-test-${Date.now()}`;
  const runsDir = dependencies.runsDir ?? path.resolve('runs');
  const runDir = path.join(runsDir, runId);
  const roundDir = path.join(runDir, 'round-1');
  const workDir = dependencies.workDir ?? path.resolve('work');
  await mkdir(runDir, { recursive: true });
  const configured = await (dependencies.loadTargets ?? loadTargets)();
  const tft = configured.find((target) => target.name === 'TFT_eSPI');
  if (!tft) throw new Error('config/targets.json has no TFT_eSPI target.');
  const testTarget = {
    ...tft,
    path: path.join(workDir, 'TFT_eSPI'),
    libraries: [path.join(workDir, 'TFT_eSPI')],
    boards: ['esp32'],
    cores: ['3.3.13', '4.0.0'],
    examples: ['examples/Generic/Animated_Eyes_1'],
  };
  const targetFile = path.join(runDir, 'targets.json');
  await writeFile(targetFile, `${JSON.stringify([testTarget], null, 2)}\n`);
  const env = {
    ...process.env,
    BRICKGUARD_CACHE: cacheRoot,
    BRICKGUARD_TARGETS_FILE: targetFile,
    BRICKGUARD_SKIP_RELEASES: '1',
    BRICKGUARD_RUNS_DIR: runsDir,
    BRICKGUARD_WORK_DIR: workDir,
  };
  const logFile = path.join(runDir, 'night.log');
  const launchProcess = dependencies.launch ?? launch;
  const first = await launchProcess(
    [
      'once',
      '--run-id',
      runId,
      '--only',
      'TFT_eSPI',
      '--boards',
      'esp32',
      '--cores',
      '3.3.13,4.0.0',
      '--cache-root',
      cacheRoot,
      '--runs-dir',
      runsDir,
      '--work-dir',
      workDir,
    ],
    env,
  );
  const startedAt = Date.now();
  const timeoutMs = dependencies.timeoutMs ?? 10 * 60_000;
  let selectedCell: string | undefined;
  while (Date.now() - startedAt < timeoutMs) {
    const log = await records(logFile);
    const finished = new Set(
      log.filter((row) => row.event === 'step_finished').map((row) => row.stepId),
    );
    const completedBuildExists = log.some(
      (row) => row.event === 'step_finished' && row.stepId?.startsWith('build:'),
    );
    selectedCell = completedBuildExists
      ? log.find(
          (row) =>
            row.event === 'step_started' &&
            row.stepId?.startsWith('build:') &&
            !finished.has(row.stepId),
        )?.stepId
      : undefined;
    if (selectedCell) {
      const journalStarted = (await records(path.join(roundDir, 'tool-journal.jsonl'))).some(
        (row) => row.status === 'started' && journalNodeId(row) === selectedCell,
      );
      if (journalStarted) break;
      selectedCell = undefined;
    }
    if (first.exitCode !== null)
      throw new Error(`Initial run exited before a build started (code ${first.exitCode}).`);
    await delay(100);
  }
  if (!selectedCell) {
    first.kill('SIGKILL');
    throw new Error('Timed out waiting for the first build step to start.');
  }
  const beforeKill = await records(logFile);
  const completedBeforeKill = beforeKill
    .filter((row) => row.event === 'step_finished' && row.stepId?.startsWith('build:'))
    .map((row) => row.stepId!);
  first.kill('SIGKILL');
  await new Promise<void>((resolve) => first.once('exit', () => resolve()));
  const resumed = await launchProcess(
    [
      'once',
      '--resume',
      runId,
      '--cache-root',
      cacheRoot,
      '--runs-dir',
      runsDir,
      '--work-dir',
      workDir,
    ],
    env,
  );
  const resumeExit = await new Promise<number | null>((resolve) =>
    resumed.once('exit', (code) => resolve(code)),
  );
  const finalLog = await records(logFile);
  const repeatedFinished = completedBeforeKill.filter(
    (stepId) =>
      finalLog.filter((row) => row.event === 'step_started' && row.stepId === stepId).length > 1,
  );
  const journal = await records(path.join(roundDir, 'tool-journal.jsonl'));
  const journalNodeIds = journal
    .map(journalNodeId)
    .filter((stepId): stepId is string => Boolean(stepId));
  const reports = (await readdir(roundDir)).filter((name) => name === 'MORNING_REPORT.md');
  const report = await readFile(path.join(roundDir, 'MORNING_REPORT.md'), 'utf8').catch(() => '');
  const reportData = JSON.parse(
    await readFile(path.join(runDir, 'report.json'), 'utf8'),
  ) as PlugTestReport;
  const newCoreCellId = 'TFT_eSPI/Animated_Eyes_1/esp32/4.0.0';
  const newCoreResult = reportData.results?.find((result) => result.cellId === newCoreCellId);
  const initialFailureRecorded = reportData.groups?.some(
    (group) => group.signature.includes('VSPI_HOST') && group.cells.includes(newCoreCellId),
  );
  const acceptedFixes = reportData.fixes?.filter((fix) => fix.status === 'accepted') ?? [];
  const acceptedChecksPassed = acceptedFixes.every(
    (fix) =>
      Boolean(fix.checks?.length) &&
      fix.checks!.every((check) => check.status === 'pass' || check.status === 'skipped'),
  );
  const finalFixOutcomeMatches = acceptedFixes.length
    ? newCoreResult?.ok === true && acceptedChecksPassed
    : newCoreResult?.ok === false;
  const checks: Array<[string, boolean, string]> = [
    ['resume exit', resumeExit === 0, `exit=${String(resumeExit)}`],
    [
      'completed cells not repeated',
      repeatedFinished.length === 0,
      repeatedFinished.join(', ') || 'none',
    ],
    [
      'completed cells journaled',
      completedBeforeKill.every((stepId) => journalNodeIds.includes(stepId)),
      `${completedBeforeKill.length} before kill; ${journal.length} Omega journal entries`,
    ],
    ['single report', reports.length === 1, `${reports.length} report file`],
    [
      'in-flight build journaled and resumed',
      journalNodeIds.includes(selectedCell) &&
        finalLog.some((row) => row.event === 'step_finished' && row.stepId === selectedCell),
      selectedCell,
    ],
    [
      'TFT 3.3.13 builds',
      report.includes('| TFT_eSPI/Animated_Eyes_1 | 3.3.13 | esp32 | PASS |'),
      '3.3.13 PASS',
    ],
    [
      'TFT 4.0.0 failure and resolution are recorded',
      Boolean(
        initialFailureRecorded && finalFixOutcomeMatches && report.includes('## Failure groups'),
      ),
      `initial VSPI_HOST group=${Boolean(initialFailureRecorded)}; final 4.0.0=${newCoreResult?.ok ? 'PASS' : 'FAIL'}; accepted fix=${acceptedFixes.length > 0}`,
    ],
    [
      'report includes OTA evidence and image sizes',
      report.includes('## OTA checks') &&
        report.includes('Image bytes') &&
        report.includes('fits_ota_slot'),
      'OTA and image size rows',
    ],
  ];
  console.log('Check                         Result  Details');
  for (const [label, passed, detail] of checks)
    console.log(`${label.padEnd(29)} ${passed ? 'PASS' : 'FAIL'}    ${detail}`);
  await appendFile(
    path.join(runDir, 'plug-test-result.txt'),
    `${checks.map(([label, passed]) => `${passed ? 'PASS' : 'FAIL'} ${label}`).join('\n')}\n`,
  );
  if (checks.some(([, passed]) => !passed)) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href
) {
  void plugTest().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
