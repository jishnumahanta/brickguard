import type { CellResult } from './arduino.js';
import type { FailureGroup } from './failures.js';
export function renderReport(
  results: CellResult[],
  groups: FailureGroup[] = [],
  options: {
    ota?: Array<{ cellId: string; name: string; status: string; detail: string }>;
    accepted?: string[];
    rejected?: string[];
    cost?: string;
    runtime?: string;
    needsHuman?: string[];
    skipped?: string[];
    retried?: string[];
  } = {},
): string {
  const lines = [
    '# Is my firmware safe to ship on core 4.0.0?',
    '',
    '## Build matrix',
    '',
    '| Target / example | Core | Board | Result | Image bytes | Program limit |',
    '|---|---|---|---|---:|---:|',
    ...results.map(
      (r) =>
        `| ${r.cellId.split('/').slice(0, 2).join('/')} | ${r.cellId.split('/')[3] ?? ''} | ${r.cellId.split('/')[2] ?? ''} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.sketchBytes ?? 'unknown'} | ${r.maxBytes ?? 'unknown'} |`,
    ),
    '',
    '## OTA checks',
    '',
    '| Cell | Check | Status | Detail |',
    '|---|---|---|---|',
    ...(options.ota ?? []).map((x) => `| ${x.cellId} | ${x.name} | ${x.status} | ${x.detail} |`),
    '',
    '## Failure groups',
    ...(groups.length
      ? groups.map((g) => `- ${g.signature}: ${g.cells.join(', ')}`)
      : ['- None recorded.']),
    '',
    '## Fixes accepted / rejected',
    `- Accepted: ${(options.accepted ?? []).join('; ') || 'None recorded.'}`,
    `- Rejected: ${(options.rejected ?? []).join('; ') || 'None recorded.'}`,
    '',
    '## Cost and runtime',
    `- Cost: ${options.cost ?? 'Not measured.'}`,
    `- Runtime: ${options.runtime ?? 'Not measured.'}`,
    '',
    '## Needs a human',
    ...(options.needsHuman?.length
      ? options.needsHuman.map((x) => `- ${x}`)
      : ['- None recorded.']),
    '',
    '## Skipped or retried',
    `- Skipped: ${(options.skipped ?? []).join('; ') || 'None recorded.'}`,
    `- Retried: ${(options.retried ?? []).join('; ') || 'None recorded.'}`,
  ];
  return lines.join('\n') + '\n';
}
