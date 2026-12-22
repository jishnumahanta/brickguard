import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { loadNightConfig, makeRunId, printPlan, runNight, type NightFilters } from './night.js';

/** Runs BrickGuard commands without prompting or reading stdin. */
const USAGE =
  'Usage: brickguard <night|once|resume <runId>|plan> [--hours N] [--poll-minutes N] [--cache-root PATH] [--only NAMES] [--boards NAMES] [--cores VERSIONS] [--no-fix]';

/** Runs BrickGuard commands without prompting or reading stdin. */
export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command = 'night', ...flags] = args;
  if (
    command === '--help' ||
    command === '-h' ||
    !['night', 'once', 'resume', 'plan', '--plan'].includes(command)
  ) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const config = await loadNightConfig();
  if (command === 'plan' || command === '--plan') {
    console.log(await printPlan());
    return;
  }
  let runId = makeRunId();
  const watch = command === 'night' || command === 'resume';
  const filters: NightFilters = {};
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
    if (flag === '--only') filters.only = (flags[++index] ?? '').split(',').filter(Boolean);
    if (flag === '--boards') filters.boards = (flags[++index] ?? '').split(',').filter(Boolean);
    if (flag === '--cores') filters.cores = (flags[++index] ?? '').split(',').filter(Boolean);
    if (flag === '--push') config.push = true;
    if (flag === '--fixer-attempts')
      config.fixerAttempts = Number(flags[++index] ?? config.fixerAttempts ?? 2);
  }
  if (command === 'resume' && flags[0] && !flags[0].startsWith('--')) runId = flags[0]!;
  const resume = command === 'resume' || flags.includes('--resume');
  const noFix = flags.includes('--no-fix');
  await mkdir(path.join(config.runsDir, runId), { recursive: true });
  await runNight({ runId, config, watch, resume, filters, ...(noFix ? { noFix: true } : {}) });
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
