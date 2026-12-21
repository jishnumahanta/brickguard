import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadTargets } from './targets.js';

interface LogRecord {
  event?: string;
  stepId?: string;
  exitCode?: number;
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

function launch(args: string[], env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ['dist/cli.js', ...args], {
    cwd: process.cwd(),
    env,
    stdio: 'ignore',
  });
}

/** Runs and verifies a kill/resume smoke test against the selected ESP32 core matrix. */
export async function plugTest(): Promise<void> {
  const cacheRoot = process.env.BRICKGUARD_CACHE;
  if (!cacheRoot)
    throw new Error('Set BRICKGUARD_CACHE to the Arduino core cache root before plug-test.');
  const runId = `plug-test-${Date.now()}`;
  const runsDir = path.resolve('runs');
  const runDir = path.join(runsDir, runId);
  const workDir = path.resolve('work');
  await mkdir(runDir, { recursive: true });
  const configured = await loadTargets();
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
  const first = launch(
    [
      'once',
      '--run-id',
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
  const startedAt = Date.now();
  let selectedCell: string | undefined;
  while (Date.now() - startedAt < 10 * 60_000) {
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
    if (selectedCell) break;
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
  const inFlightCellId = selectedCell.split(':')[1]!;
  await rm(path.join(cacheRoot, 'build', inFlightCellId.replaceAll('/', '_')), {
    recursive: true,
    force: true,
  });

  const resumed = launch(
    [
      'night',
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
  const journal = await records(path.join(runDir, 'tool-journal.jsonl'));
  const journalStepIds = journal.filter((row) => row.stepId).map((row) => row.stepId);
  const reports = (await readdir(runDir)).filter((name) => name === 'MORNING_REPORT.md');
  const checks: Array<[string, boolean, string]> = [
    ['resume exit', resumeExit === 0, `exit=${String(resumeExit)}`],
    [
      'completed cells not repeated',
      repeatedFinished.length === 0,
      repeatedFinished.join(', ') || 'none',
    ],
    [
      'completed cells journaled',
      completedBeforeKill.every((stepId) => journalStepIds.includes(stepId)),
      `${completedBeforeKill.length} before kill`,
    ],
    ['single report', reports.length === 1, `${reports.length} report file`],
    [
      'in-flight build resumed',
      finalLog.some((row) => row.event === 'step_finished' && row.stepId === selectedCell),
      selectedCell,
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
