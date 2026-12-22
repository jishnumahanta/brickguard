import type { CellResult } from './arduino.js';
import type { FailureGroup } from './failures.js';

/** A fix summary written without exposing raw worker-result JSON in Markdown. */
export interface ReportFix {
  /** Internal grouping key; the description is what reports show to people. */
  signature: string;
  description?: string;
  status: 'accepted' | 'rejected' | 'skipped';
  detail: string;
  sessionId?: string;
  tokenUsage?: string;
  branch?: string | null;
  proofPath?: string;
  patchPath?: string;
  pullRequestUrl?: string;
  checks?: Array<{ name: string; status: string; evidence: string }>;
  rejectionReasons?: string[];
  retries?: string[];
  estimatedCostUsd?: number | null;
}

/** SonarQube evidence for BrickGuard itself or an explicit retrieval failure. */
export interface ReportSonar {
  projectKey: string;
  branch: string;
  gateStatus: string;
  issueCount: number;
  issues?: Array<{ key: string; rule: string; severity: string; message: string; line?: number }>;
  url: string;
  error?: string;
}

/** Facts and event summaries rendered into each round's morning report. */
export interface ReportOptions {
  ota?: Array<{ cellId: string; name: string; status: string; detail: string }>;
  fixes?: ReportFix[];
  coreGrowth?: Array<{ cellId: string; growthBytes: number | null; growthPercent: number | null }>;
  cost?:
    | string
    | {
        tirionUsd: number | null;
        omegaUsd: number | null;
        subscriptionCovered: boolean | null;
        modelUsage: string;
      };
  runtime?: string | { startedAt: string; endedAt: string; rounds: number; heartbeats: number };
  accepted?: string[];
  rejected?: string[];
  needsHuman?: string[];
  retried?: string[];
  events?: string[];
  retries?: string[];
  skipped?: string[];
  sonar?: ReportSonar;
  round?: number;
}

/** Renders the evidence-grounded Markdown morning report for a workflow round. */
export function renderReport(
  results: CellResult[],
  groups: FailureGroup[] = [],
  options: ReportOptions = {},
): string {
  const failedCount = results.filter((result) => !result.ok).length;
  const accepted = (options.fixes ?? []).filter((fix) => fix.status === 'accepted');
  const rejected = (options.fixes ?? []).filter((fix) => fix.status === 'rejected');
  const acceptedCount = accepted.length + (options.accepted?.length ?? 0);
  const needsCount =
    rejected.length +
    (options.rejected?.length ?? 0) +
    (options.fixes ?? []).filter((fix) => fix.pullRequestUrl).length;
  const verdict = failedCount === 0 ? 'YES' : 'NO';
  const growthByCell = new Map((options.coreGrowth ?? []).map((growth) => [growth.cellId, growth]));
  const lines = [
    `Safe to ship on core 4.0.0: ${verdict}. ${failedCount} of ${results.length} cells fail; ${acceptedCount} fix${acceptedCount === 1 ? '' : 'es'} verified, ${needsCount} needs you.`,
    '',
    '# BrickGuard morning report',
    '',
    `Round: ${options.round ?? 1}`,
    '',
    '## What happened last night',
    ...(options.events?.length
      ? options.events.map((event) => `- ${event}`)
      : ['- No timed workflow events were recorded.']),
    '',
    '## Build matrix',
    '',
    '| Target / example | Core | Board | Result | Image bytes | Growth vs baseline |',
    '|---|---|---|---|---:|---:|',
    ...results.map((result) => {
      const parts = result.cellId.split('/');
      const growth = growthByCell.get(result.cellId);
      const growthText =
        growth?.growthBytes === null || growth?.growthBytes === undefined
          ? 'not available'
          : `${growth.growthBytes} B (${growth.growthPercent?.toFixed(1) ?? 'unknown'}%)`;
      return `| ${parts.slice(0, 2).join('/')} | ${parts[3] ?? ''} | ${parts[2] ?? ''} | ${result.ok ? 'PASS' : 'FAIL'} | ${result.sketchBytes ?? 'unknown'} | ${growthText} |`;
    }),
    '',
    '## OTA checks',
    '',
    '| Cell | Check | Status | Detail |',
    '|---|---|---|---|',
    ...(options.ota ?? []).map(
      (item) => `| ${item.cellId} | ${item.name} | ${item.status} | ${item.detail} |`,
    ),
    ...((options.ota ?? []).length
      ? []
      : ['| — | — | skipped | No built app images were available. |']),
    '',
    '## Failure groups',
    ...(groups.length
      ? groups.map(
          (group) =>
            `- ${group.description ?? plainFailure(group.signature)}: ${group.cells.join(', ')}`,
        )
      : ['- None recorded.']),
    '',
    '## Fixes and proof',
    ...(options.fixes?.length ? options.fixes.flatMap(renderFix) : ['- No repair was attempted.']),
    ...(options.accepted ?? []).map((item) => `- **ACCEPTED.** ${item}`),
    ...(options.rejected ?? []).map((item) => `- **REJECTED.** ${item}`),
    '',
    '## Needs you',
    ...needsYou(options.fixes ?? []),
    ...(options.needsHuman ?? []).map((item) => `- [ ] ${item}`),
    '',
    '## Cost and runtime',
    `- Cost: ${typeof options.cost === 'string' ? options.cost : `Tirion ${formatMoney(options.cost?.tirionUsd)}; Omega cost not measured by Omega; subscription-covered: ${formatSubscriptionCoverage(options.cost?.subscriptionCovered)}`}.`,
    `- Model usage: ${typeof options.cost === 'string' ? 'not separately measured' : (options.cost?.modelUsage ?? 'not measured')}.`,
    `- Runtime: ${typeof options.runtime === 'string' ? options.runtime : `${options.runtime?.startedAt ?? 'unknown'} to ${options.runtime?.endedAt ?? 'unknown'}; ${options.runtime?.rounds ?? 1} round(s); ${options.runtime?.heartbeats ?? 0} heartbeats`}.`,
    '',
    '## Things that went wrong',
    ...thingsWentWrong(options),
    '',
    '## SonarQube gate',
    sonarLine(options.sonar),
  ];
  return `${lines.join('\n')}\n`;
}

/** Converts a complete morning report to a responsive, dependency-free HTML document. */
export function renderReportHtml(markdown: string, title = 'BrickGuard morning report'): string {
  const body = markdownToHtml(markdown);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;font:16px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{margin:0;background:#f4f7fa;color:#17212b}main{max-width:1100px;margin:auto;padding:clamp(1rem,4vw,3rem)}h1,h2{line-height:1.2;color:#124e78}h2{margin-top:2.2rem;border-bottom:1px solid #cbd5df;padding-bottom:.4rem}table{width:100%;border-collapse:collapse;display:block;overflow-x:auto;margin:1rem 0}th,td{border:1px solid #cbd5df;padding:.55rem .7rem;text-align:left;vertical-align:top}th{background:#e7f0f7}code{overflow-wrap:anywhere}a{color:#075c9c}li{margin:.35rem 0}@media(max-width:600px){main{padding:1rem}table{font-size:.86rem}th,td{padding:.4rem}}
</style>
</head>
<body><main>${body}</main></body>
</html>\n`;
}

function renderFix(fix: ReportFix): string[] {
  const checkSummary = fix.checks?.length
    ? fix.checks.map((check) => `${check.name}: ${check.status} (${check.evidence})`).join('; ')
    : 'No named checks were recorded.';
  return [
    `- **${fix.status.toUpperCase()} — ${fix.description ?? plainFailure(fix.signature)}.** ${fix.detail}`,
    `  - Checks: ${checkSummary}`,
    `  - Session: ${fix.sessionId ?? 'not recorded'}; token usage: ${fix.tokenUsage ?? 'not available'}; branch: ${fix.branch ?? 'not created'}; PR: ${fix.pullRequestUrl ?? 'not pushed'}.`,
    `  - Proof: ${fix.proofPath ?? 'not written'}; patch: ${fix.patchPath ?? 'not written'}.`,
  ];
}

function needsYou(fixes: ReportFix[]): string[] {
  const tasks: string[] = [];
  for (const fix of fixes) {
    if (fix.pullRequestUrl)
      tasks.push(`- [ ] Approve or request changes on ${fix.pullRequestUrl}.`);
    if (fix.status === 'rejected')
      tasks.push(
        `- [ ] Review rejected fix ${fix.description ?? plainFailure(fix.signature)}: ${fix.rejectionReasons?.join('; ') || fix.detail}.`,
      );
  }
  return tasks.length ? tasks : ['- [ ] No human action is currently requested.'];
}

function thingsWentWrong(options: ReportOptions): string[] {
  const entries = [
    ...[
      ...(options.retries ?? []),
      ...(options.retried ?? []),
      ...(options.fixes ?? []).flatMap((fix) => fix.retries ?? []),
    ].map((retry) => `- Retry: ${retry}`),
    ...(options.fixes ?? [])
      .filter((fix) => fix.status === 'rejected')
      .map(
        (fix) =>
          `- Rejected fix ${fix.description ?? plainFailure(fix.signature)}: ${fix.rejectionReasons?.join('; ') || fix.detail}`,
      ),
    ...(options.skipped ?? []).map((item) => `- Skipped check: ${item}`),
  ];
  return entries.length
    ? entries
    : ['- No retries, rejected fixes, or skipped checks were recorded.'];
}

function sonarLine(sonar?: ReportSonar): string {
  if (!sonar) return 'SonarQube gate status was unavailable; no pass is claimed.';
  if (sonar.error) return `SonarQube could not be checked: ${sonar.error}. No pass is claimed.`;
  const gate = `[${sonar.projectKey} (${sonar.branch}): ${sonar.gateStatus}; ${sonar.issueCount} open issue(s)](${sonar.url}).`;
  const issues = sonar.issues?.length
    ? sonar.issues
        .map(
          (issue) =>
            `- ${issue.severity} ${issue.rule} (${issue.key}${issue.line ? `:${issue.line}` : ''}): ${issue.message}`,
        )
        .join('\n')
    : '- No open issues were returned.';
  return `${gate}\n${issues}`;
}

function plainFailure(signature: string): string {
  return signature
    .replace(/^<path>(?::<n>)+:\s*/, '')
    .replaceAll('<path>', 'a source file')
    .replaceAll('<n>', 'a position')
    .replaceAll('<version>', 'a core version')
    .replaceAll('`', '')
    .trim();
}

function formatMoney(value?: number | null): string {
  return value === null || value === undefined ? 'not available' : `$${value.toFixed(4)}`;
}

function formatSubscriptionCoverage(value?: boolean | null): string {
  return value === true ? 'yes' : value === false ? 'no' : 'unknown';
}

function markdownToHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const html: string[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index]!;
    if (line.startsWith('|')) {
      const rows: string[][] = [];
      while (index < lines.length && lines[index]!.startsWith('|')) {
        const values = lines[index]!.slice(1, -1)
          .split('|')
          .map((value) => value.trim());
        if (!values.every(isTableSeparator)) rows.push(values);
        index += 1;
      }
      html.push(renderTable(rows));
      continue;
    }
    const heading = parseHeading(line);
    if (heading) {
      html.push(`<h${heading.level}>${inlineMarkup(heading.text)}</h${heading.level}>`);
      index += 1;
      continue;
    }
    if (line.startsWith('- ')) {
      const items: string[] = [];
      while (index < lines.length && lines[index]!.startsWith('- ')) {
        items.push(`<li>${inlineMarkup(lines[index]!.slice(2))}</li>`);
        index += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (!line.trim()) {
      index += 1;
      continue;
    }
    html.push(`<p>${inlineMarkup(line)}</p>`);
    index += 1;
  }
  return html.join('\n');
}

function parseHeading(line: string): { level: number; text: string } | undefined {
  let level = 0;
  while (level < line.length && line[level] === '#') level += 1;
  if (level === 0 || level > 3 || !isMarkdownWhitespace(line[level] ?? '')) return undefined;
  let textStart = level;
  while (textStart < line.length && isMarkdownWhitespace(line[textStart]!)) textStart += 1;
  return textStart < line.length ? { level, text: line.slice(textStart) } : undefined;
}

function isMarkdownWhitespace(value: string): boolean {
  return value.length > 0 && value.trim().length === 0;
}

function renderTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  const [header, ...body] = rows;
  return `<table><thead><tr>${header!.map((cell) => `<th>${inlineMarkup(cell)}</th>`).join('')}</tr></thead><tbody>${body.map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkup(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function isTableSeparator(value: string): boolean {
  let candidate = value.trim();
  if (candidate.startsWith(':')) candidate = candidate.slice(1);
  if (candidate.endsWith(':')) candidate = candidate.slice(0, -1);
  return candidate.length >= 3 && [...candidate].every((character) => character === '-');
}

function inlineMarkup(value: string): string {
  const escaped = escapeHtml(value);
  return renderLinks(escaped)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

/** Converts only complete HTTPS Markdown links, scanning each character once. */
function renderLinks(value: string): string {
  const rendered: string[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf('[', cursor);
    if (open < 0) {
      rendered.push(value.slice(cursor));
      break;
    }
    const labelEnd = value.indexOf('](', open + 1);
    const urlEnd = labelEnd < 0 ? -1 : value.indexOf(')', labelEnd + 2);
    const urlStart = labelEnd + 2;
    const url = urlEnd < 0 ? '' : value.slice(urlStart, urlEnd);
    if (labelEnd < 0 || urlEnd < 0) {
      rendered.push(value.slice(cursor));
      break;
    }
    if (!url.startsWith('https://')) {
      rendered.push(value.slice(cursor, open + 1));
      cursor = open + 1;
      continue;
    }
    rendered.push(value.slice(cursor, open));
    rendered.push(`<a href="${url}" rel="noreferrer">${value.slice(open + 1, labelEnd)}</a>`);
    cursor = urlEnd + 1;
  }
  return rendered.join('');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
