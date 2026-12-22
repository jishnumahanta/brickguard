import { spawnSync } from 'node:child_process';

const timestamp = new Date().toISOString().replaceAll(/[^0-9TZ]/g, '-');
const runId = `demo-${timestamp}`;
const args = [
  'dist/cli.js',
  'once',
  '--run-id',
  runId,
  '--only',
  'TFT_eSPI',
  '--boards',
  'esp32',
  '--cores',
  '3.3.13,4.0.0',
  '--fixer-attempts',
  '1',
];

console.log(`Starting real BrickGuard demo run ${runId}.`);
console.log(
  'This run uses the configured Arduino CLI, Tirion, and SonarQube APIs; no fake runners are installed.',
);
const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env });
if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
