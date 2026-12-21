import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { loadNightConfig, makeRunId, printPlan, runNight } from './night.js';

/** Runs BrickGuard commands without prompting or reading stdin. */
export async function main(args = process.argv.slice(2)): Promise<void> {
  const config = await loadNightConfig();
  const [command = 'night', ...flags] = args;
  if (command === 'plan' || command === '--plan') {
    console.log(await printPlan());
    return;
  }
  let runId = makeRunId();
  let watch = command === 'night';
  if (command === 'once') watch = false;
  if (command === 'resume') watch = false;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === '--resume') runId = flags[++index] ?? runId;
    if (flag === '--hours') config.hours = Number(flags[++index] ?? config.hours);
    if (flag === '--poll-minutes')
      config.pollMinutes = Number(flags[++index] ?? config.pollMinutes);
    if (flag === '--cache-root') config.cacheRoot = flags[++index] ?? config.cacheRoot;
    if (flag === '--work-dir') config.workDir = flags[++index] ?? config.workDir;
    if (flag === '--runs-dir') config.runsDir = flags[++index] ?? config.runsDir;
    if (flag === '--run-id') runId = flags[++index] ?? runId;
  }
  if (command === 'resume' && flags[0] && !flags[0].startsWith('--')) runId = flags[0]!;
  await mkdir(path.join(config.runsDir, runId), { recursive: true });
  await runNight({ runId, config, watch });
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href
) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
