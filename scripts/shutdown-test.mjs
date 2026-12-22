import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const cacheRoot = process.env.BRICKGUARD_CACHE;
if (!cacheRoot) throw new Error('BRICKGUARD_CACHE must name the real Omega shutdown-test cache');

const runId = `official-shutdown-test-${process.pid}`;
const root = await mkdtemp(path.join(os.tmpdir(), 'brickguard-shutdown-'));
const runsDir = path.join(root, 'runs');
const workDir = path.join(root, 'work');
const commonArgs = [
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
  '--run-id',
  runId,
  '--no-fix',
];
const environment = { ...process.env, BRICKGUARD_SKIP_RELEASES: '1' };

function start(args) {
  return spawn(process.execPath, ['dist/cli.js', 'once', ...args], {
    cwd: process.cwd(),
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForBuild(logFile, child) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`crew exited before a build started: ${child.exitCode}`);
    try {
      const log = await readFile(logFile, 'utf8');
      if (
        log
          .split('\n')
          .some(
            (line) => line.includes('"event":"step_started"') && line.includes('"stepId":"build:'),
          )
      )
        return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for a real build step');
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`crew did not exit within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

try {
  const runDir = path.join(runsDir, runId);
  const first = start(commonArgs);
  let stdout = '';
  let stderr = '';
  first.stdout.on('data', (chunk) => (stdout += chunk));
  first.stderr.on('data', (chunk) => (stderr += chunk));
  await waitForBuild(path.join(runDir, 'night.log'), first);
  first.kill('SIGTERM');
  const stopped = await waitForExit(first, 90_000);
  if (stopped.code !== 143) throw new Error(`expected SIGTERM exit 143, got ${stopped.code}`);
  const interruptedLog = await readFile(path.join(runDir, 'night.log'), 'utf8');
  if (!/"workflowEvent":"shutdown_(step_interrupted|complete)"/.test(interruptedLog))
    throw new Error('shutdown log has no completion or interruption event');

  const resumed = start([
    '--resume',
    runId,
    ...commonArgs.filter((arg) => arg !== '--run-id' && arg !== runId),
  ]);
  const resumedOutput = await waitForExit(resumed, 90_000);
  if (resumedOutput.code !== 0) throw new Error(`resume failed with ${resumedOutput.code}`);
  const roundEntries = await readdir(runDir, { withFileTypes: true });
  const reports = roundEntries.filter(
    (entry) => entry.isDirectory() && entry.name.startsWith('round-'),
  );
  const roundReports = (
    await Promise.all(
      reports.map(async (entry) => {
        try {
          await readFile(path.join(runDir, entry.name, 'report.json'));
          return entry.name;
        } catch {
          return undefined;
        }
      }),
    )
  ).filter(Boolean);
  if (roundReports.length !== 1)
    throw new Error(`expected exactly one completed report, got ${roundReports.length}`);
  console.log(`PASS shutdown-test: exit=143 resumed=0 reports=${roundReports.length}`);
  console.log(
    `shutdown log: ${interruptedLog.match(/"workflowEvent":"shutdown_[^"]+"/)?.[0] ?? 'present'}`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
