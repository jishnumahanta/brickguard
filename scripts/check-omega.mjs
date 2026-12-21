import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/night.ts', import.meta.url), 'utf8');
const requiredNames = [
  'defineWorkflow',
  'AgentWorkflowRunner',
  'defineCrew',
  'toolStep',
  'agentStep',
];

for (const name of requiredNames) {
  assert.match(source, new RegExp(`\\b${name}\\b`), `src/night.ts must use ${name}`);
}

assert.match(
  source,
  /event\.kind\s*===\s*'workflow\.checkpointed'[\s\S]{0,500}saveOmegaCheckpoint\(/,
  'Omega checkpoints must be saved from the workflow.checkpointed event handler',
);
assert.doesNotMatch(
  source,
  /writeFile(?:Sync)?\([^\n]*checkpoint\.json/,
  'checkpoint.json must not be written directly outside the Omega checkpoint handler',
);
assert.match(source, /new FileOmegaDurableTaskJournalStore\(/);
assert.match(source, /setDefaultToolJournal\(/);
assert.match(source, /requireToolJournal\(/);
assert.match(source, /omegaDurableTaskStepIdempotencyKey\(/);

console.log('Omega workflow architecture check passed.');
