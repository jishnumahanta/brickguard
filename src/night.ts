import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineCrew,
  defineWorkflow,
  inputStep,
  omegaDurableTaskStepIdempotencyKey,
  outputStep,
  requireToolJournal,
  resolveDefaultBuilderModel,
  runAgent,
  setDefaultToolJournal,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonValue,
  type RuntimeJournalOptions,
} from '@future-agi/omega-core';
import { loadTargets, type Target } from './targets.js';
import { expandMatrix, type Cell } from './matrix.js';
import { buildCell, type CellResult, type Runner } from './arduino.js';
import { checkOtaSafety, compareCores } from './ota/checks.js';
import { defaultSlotBytes } from './ota/partition.js';
import { extractAbsolutePaths, groupFailures, type FailureGroup } from './failures.js';
import { renderReport, renderReportHtml, type ReportFix, type ReportSonar } from './report.js';
import { RunLogger } from './log.js';
import { fixFailureGroup, runSonarSelfFix, type FixOutcome } from './fixer.js';
import { SonarClient } from './sonar.js';
import { tirionSelection, type TirionProcessRunner } from './tirion-worker.js';

const execFileAsync = promisify(execFile);

/** Configuration for the durable BrickGuard night crew. */
export interface NightConfig {
  hours: number;
  pollMinutes: number;
  cacheRoot: string;
  workDir: string;
  runsDir: string;
  fixerTimeoutSeconds?: number;
  fixerMaxRequests?: number;
  fixerAttempts?: number;
  maxChangedLines?: number;
  sonarProjects?: Record<string, string>;
  push?: boolean;
  omega?: { model?: string };
  tirion?: { providerProfile: string; baseModel: string };
  modelBudget: { maxSpendUsd: number; maxRequests: number };
}

/** Filters applied to configured targets before a workflow round is planned. */
export interface NightFilters {
  only?: string[];
  boards?: string[];
  cores?: string[];
}

/** Cell planning data with the source commit pinned by Scout. */
export interface PlannedCell extends Cell {
  commitSha: string;
}

/** Short repair advice produced by Triage. */
export interface RepairBrief {
  group: FailureGroup;
  text: string;
  modelUsed: boolean;
}

/** Injectable source control and release API used by Scout. */
export interface ScoutClient {
  ensureCheckout(target: Target, destination: string): Promise<string>;
  releases(): Promise<string[]>;
}

/** Injectable time abstraction used by watch mode. */
export interface NightClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  schedule?(callback: () => void, ms: number): () => void;
}

/** Persistent watch loop timing and next-round pointer. */
export interface NightManifest {
  round: number;
  started: number;
  deadline: number;
}

/** One completed or resumed Omega workflow round. */
export interface NightPassResult {
  round: number;
  workflowId: string;
  results: CellResult[];
  reportPath: string;
  status: AgentWorkflowRunOutput['status'];
}

const realClock: NightClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  schedule: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

const OFFLINE_MODEL = 'none (offline)';
const SHUTDOWN_GRACE_MS = 60_000;

/** Dependencies for resolving and exercising the configured Omega route. */
export interface OmegaModelDependencies {
  env?: Readonly<Record<string, string | undefined>>;
  resolveDefaultModel?: () => string | undefined;
  createProvider?: (model: string) => ReturnType<typeof createProviderFromModel>;
  runAgent?: typeof runAgent;
  runCli?: (model: string, prompt: string) => Promise<string>;
}

/** Selects Omega's model with environment, config, and SDK defaults in that order. */
export function resolveOmegaModel(
  config?: Pick<NightConfig, 'omega'>,
  dependencies: OmegaModelDependencies = {},
): string | undefined {
  const environment = dependencies.env ?? process.env;
  const configured = environment.OMEGA_MODEL ?? config?.omega?.model;
  if (configured !== undefined) return configured.trim();
  return (dependencies.resolveDefaultModel ?? resolveDefaultBuilderModel)()?.trim();
}

/** Returns whether a resolved model names a live provider rather than Omega's stand-in. */
export function isLiveOmegaModel(model: string | undefined): model is string {
  const normalized = model?.trim().toLowerCase();
  return Boolean(normalized && normalized !== 'echo' && normalized !== OFFLINE_MODEL);
}

function isCliOmegaModel(model: string): boolean {
  return model.toLowerCase().startsWith('openai-chatgpt:');
}

async function runOmegaCliPrompt(model: string, prompt: string): Promise<string> {
  try {
    const result = await execFileAsync(
      'omega',
      [
        'chat',
        '--backend',
        model.slice(0, model.indexOf(':')),
        '--model',
        model.slice(model.indexOf(':') + 1),
        '--workspace',
        process.cwd(),
        '--no-memory-blocks',
        '--no-learning',
        '--no-tui',
        '--no-onboarding',
        '--json',
        prompt,
      ],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    const parsed = JSON.parse(result.stdout) as {
      content?: unknown;
      text?: unknown;
      output?: unknown;
    };
    const text = parsed.content ?? parsed.text ?? parsed.output;
    if (typeof text !== 'string') throw new Error('Omega CLI returned no text');
    return text;
  } catch {
    throw new Error('Omega model call failed');
  }
}

async function runOmegaPrompt(
  model: string,
  prompt: string,
  dependencies: OmegaModelDependencies,
): Promise<string> {
  if (dependencies.runCli) return dependencies.runCli(model, prompt);
  if (isCliOmegaModel(model) && !dependencies.createProvider && !dependencies.runAgent)
    return runOmegaCliPrompt(model, prompt);
  const provider = (dependencies.createProvider ?? createProviderFromModel)(model);
  const output = await (dependencies.runAgent ?? runAgent)(
    {
      id: 'brickguard-omega-prompt',
      name: 'BrickGuard Omega prompt',
      instructions: 'Answer the supplied request concisely and use only supplied evidence.',
      model: provider.id,
      tools: [],
    },
    prompt,
    { providers: [provider] },
  );
  return typeof output.content === 'string' ? output.content : '';
}

/** Uses the public Omega agent seam for a deliberately tiny provider health check. */
export async function pingOmega(
  config?: Pick<NightConfig, 'omega'>,
  dependencies: OmegaModelDependencies = {},
): Promise<{ model: string; response: string }> {
  const model = resolveOmegaModel(config, dependencies);
  if (!isLiveOmegaModel(model)) throw new Error('Omega model is offline; configure a live model');
  const response = (
    dependencies.runCli
      ? await dependencies.runCli(model, 'Reply with exactly: ok')
      : isCliOmegaModel(model) && !dependencies.createProvider && !dependencies.runAgent
        ? await runOmegaCliPrompt(model, 'Reply with exactly: ok')
        : await runOmegaPrompt(model, 'Reply with exactly: ok', dependencies)
  ).trim();
  if (response !== 'ok') throw new Error('Omega ping did not return exactly ok');
  return { model, response };
}

const workflowJournals = new Map<string, RuntimeJournalOptions>();
let toolJournalDefaultsInstalled = false;

/** Reads night settings and applies environment overrides. */
export async function loadNightConfig(file = 'config/night.json'): Promise<NightConfig> {
  const config = JSON.parse(await readFile(file, 'utf8')) as NightConfig;
  return {
    ...config,
    hours: Number(process.env.BRICKGUARD_HOURS ?? config.hours),
    pollMinutes: Number(process.env.BRICKGUARD_POLL_MINUTES ?? config.pollMinutes),
    cacheRoot: process.env.BRICKGUARD_CACHE ?? config.cacheRoot,
    workDir: process.env.BRICKGUARD_WORK_DIR ?? config.workDir,
    runsDir: process.env.BRICKGUARD_RUNS_DIR ?? config.runsDir,
    fixerTimeoutSeconds: config.fixerTimeoutSeconds ?? 1500,
    fixerMaxRequests: config.fixerMaxRequests ?? 80,
    fixerAttempts: config.fixerAttempts ?? 3,
    maxChangedLines: config.maxChangedLines ?? 60,
    sonarProjects: config.sonarProjects ?? {},
    push: config.push ?? false,
    omega: { model: config.omega?.model },
    tirion: {
      providerProfile:
        process.env.BRICKGUARD_TIRION_PROFILE?.trim() || config.tirion?.providerProfile || 'openai',
      baseModel:
        process.env.BRICKGUARD_TIRION_MODEL?.trim() || config.tirion?.baseModel || 'gpt-5.4-mini',
    },
  };
}

/** Reads the advertised default-branch line without a backtracking regular expression. */
export function parseOriginDefaultBranch(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const candidate = line.trimStart();
    const prefix = 'HEAD branch: ';
    if (candidate.startsWith(prefix) && candidate.length > prefix.length) {
      return candidate.slice(prefix.length);
    }
  }
  return undefined;
}

async function resolveCheckoutRef(destination: string, requested: string): Promise<string> {
  try {
    await execFileAsync('git', [
      '-C',
      destination,
      'show-ref',
      '--verify',
      `refs/remotes/origin/${requested}`,
    ]);
    return requested;
  } catch {
    try {
      const result = await execFileAsync('git', [
        '-C',
        destination,
        'symbolic-ref',
        '--short',
        'refs/remotes/origin/HEAD',
      ]);
      return result.stdout.trim().replace(/^origin\//, '');
    } catch {
      const result = await execFileAsync('git', ['-C', destination, 'remote', 'show', 'origin']);
      const branch = parseOriginDefaultBranch(result.stdout);
      if (!branch || branch === '(unknown)')
        throw new Error(`Unable to detect origin default branch for ${destination}`);
      return branch;
    }
  }
}

/** GitHub-backed checkout and release client. */
export function createScoutClient(): ScoutClient {
  return {
    async ensureCheckout(target, destination) {
      await mkdir(path.dirname(destination), { recursive: true });
      try {
        await access(path.join(destination, '.git'));
        await execFileAsync('git', ['-C', destination, 'fetch', '--prune', 'origin']);
        const ref = await resolveCheckoutRef(destination, target.ref);
        await execFileAsync('git', ['-C', destination, 'merge', '--ff-only', `origin/${ref}`]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await execFileAsync('git', ['clone', target.repo, destination]);
        const ref = await resolveCheckoutRef(destination, target.ref);
        await execFileAsync('git', ['-C', destination, 'checkout', ref]);
      }
      const { stdout } = await execFileAsync('git', ['-C', destination, 'rev-parse', 'HEAD']);
      return stdout.trim();
    },
    async releases() {
      const response = await fetch(
        'https://api.github.com/repos/espressif/arduino-esp32/releases',
        {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'brickguard-night' },
        },
      );
      if (!response.ok) throw new Error(`GitHub releases request failed: ${response.status}`);
      const releases: unknown = await response.json();
      if (!Array.isArray(releases)) throw new Error('GitHub releases response was not an array');
      return releases.flatMap((release: { tag_name?: unknown }) =>
        typeof release.tag_name === 'string' && /^v?4\.\d+\.\d+$/.test(release.tag_name)
          ? [release.tag_name.replace(/^v/, '')]
          : [],
      );
    },
  };
}

/** Scout pins target commits and expands the requested plus published 4.x core matrix. */
export async function scout(
  targets: Target[],
  client: ScoutClient,
  workDir: string,
  filters: NightFilters = {},
): Promise<PlannedCell[]> {
  const releases = process.env.BRICKGUARD_SKIP_RELEASES === '1' ? [] : await client.releases();
  const only = filters.only ? new Set(filters.only) : undefined;
  const boards = filters.boards ? new Set(filters.boards) : undefined;
  const cores = filters.cores ? new Set(filters.cores) : undefined;
  const selected = targets
    .filter((target) => !only || only.has(target.name))
    .map((target) => ({
      ...target,
      boards: boards ? target.boards.filter((board) => boards.has(board)) : target.boards,
      cores: target.cores.filter((core) => !cores || cores.has(core)),
    }));
  if (only && selected.length === 0)
    throw new Error(`No configured target matches --only ${[...only].join(',')}`);
  if (boards && selected.every((target) => target.boards.length === 0))
    throw new Error(`No configured target matches --boards ${[...boards].join(',')}`);
  const pinned: Array<Target & { cores: string[]; commitSha: string }> = [];
  for (const target of selected) {
    const destination = path.join(workDir, target.name);
    const commitSha = await client.ensureCheckout(target, destination);
    const libraries = target.libraries.map((library) =>
      library === target.path || library.startsWith(`${target.path}/`)
        ? path.join(destination, path.relative(target.path, library))
        : library,
    );
    const newlyPublished = releases.filter((core) => !cores || cores.has(core));
    pinned.push({
      ...target,
      path: destination,
      libraries,
      commitSha,
      cores: [...new Set([...target.cores, ...newlyPublished])].sort((left, right) =>
        left.localeCompare(right),
      ),
    });
  }
  const planned = expandMatrix(pinned).map((cell) => ({
    ...cell,
    commitSha: pinned.find((target) => target.name === cell.target)!.commitSha,
  }));
  if (filters.cores && planned.length === 0)
    throw new Error(`No matrix cells match --cores ${filters.cores.join(',')}`);
  return planned;
}

async function saveJsonAtomically(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, file);
}

/** Atomically persists the last snapshot emitted by Omega's workflow.checkpointed event. */
async function saveOmegaCheckpoint(
  file: string,
  workflowRunId: string,
  checkpoint: AgentWorkflowCheckpoint,
): Promise<void> {
  await saveJsonAtomically(file, { workflowRunId, checkpoint });
}

/** Reads one checkpoint file written by Omega's checkpoint event handler. */
async function readOmegaCheckpoint(
  file: string,
): Promise<{ workflowRunId: string; checkpoint: AgentWorkflowCheckpoint } | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as {
      workflowRunId: string;
      checkpoint: AgentWorkflowCheckpoint;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Reads a watch manifest, returning a fresh deadline only when no prior run exists. */
async function readManifest(file: string): Promise<NightManifest> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as NightManifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`Cannot resume without a watch manifest: ${file}`);
  }
}

/** Converts a core or build error into a deterministic one-line repair brief. */
function fallbackBrief(group: FailureGroup, results: CellResult[]): string {
  const errors = results
    .filter((result) => group.cells.includes(result.cellId))
    .flatMap((result) => result.errors);
  const paths = errors.flatMap((line) => extractAbsolutePaths(line));
  return `Root cause: ${group.description ?? group.signature}. Affected files: ${paths.join(', ') || 'not identified in compiler output'}. Change only the failing code or configuration; preserve unrelated behavior.`;
}

/** Uses Omega's configured route, with deterministic fallback when no live provider can run. */
export async function triage(
  groups: FailureGroup[],
  results: CellResult[],
  budget: NightConfig['modelBudget'],
  config?: Pick<NightConfig, 'omega'>,
  dependencies: OmegaModelDependencies = {},
): Promise<RepairBrief[]> {
  let requests = 0;
  const model = resolveOmegaModel(config, dependencies);
  const briefs: RepairBrief[] = [];
  for (const group of groups) {
    const fallback = fallbackBrief(group, results);
    if (!model || requests >= budget.maxRequests || budget.maxSpendUsd <= 0) {
      briefs.push({ group, text: fallback, modelUsed: false });
      continue;
    }
    try {
      requests += 1;
      if (!isLiveOmegaModel(model)) {
        briefs.push({ group, text: fallback, modelUsed: false });
        continue;
      }
      const errors = results
        .filter((result) => group.cells.includes(result.cellId))
        .flatMap((result) => result.errors);
      const text = await runOmegaPrompt(
        model,
        JSON.stringify({
          instruction:
            'Write a concise repair brief: plain-language root cause, affected files explicitly present in diagnostics, and what a fix should and should not change. Do not invent paths.',
          signature: group.signature,
          errors,
        }),
        dependencies,
      );
      briefs.push({ group, text: text || fallback, modelUsed: Boolean(text) });
    } catch {
      briefs.push({ group, text: fallback, modelUsed: false });
    }
  }
  return briefs;
}

interface CrewRole {
  id: 'scout' | 'builder' | 'triager' | 'fixer' | 'verifier' | 'reporter';
  name: string;
  charter: string;
}

const CREW_ROLES: CrewRole[] = [
  {
    id: 'scout',
    name: 'Scout',
    charter: 'Pin source commits and discover supported core releases.',
  },
  {
    id: 'builder',
    name: 'Builder',
    charter: 'Build each pinned matrix cell cleanly and report compiler evidence.',
  },
  {
    id: 'triager',
    name: 'Triager',
    charter: 'Group diagnostics and recommend a minimal safe repair.',
  },
  { id: 'fixer', name: 'Fixer', charter: 'Apply only an authorized, narrowly scoped repair.' },
  {
    id: 'verifier',
    name: 'Verifier',
    charter: 'Verify any repair and preserve evidence for the report.',
  },
  {
    id: 'reporter',
    name: 'Reporter',
    charter: 'Publish one evidence-grounded report for the workflow round.',
  },
];

/** Defines the six named crew roles and their one-line charters through Omega. */
export function createNightCrew(provider?: ReturnType<typeof createProviderFromModel>) {
  const agents = CREW_ROLES.map((role) =>
    agent({
      id: role.id,
      name: role.name,
      instructions: role.charter,
      model: provider?.id ?? OFFLINE_MODEL,
      tools: [],
    }),
  );
  const app = createOmega({ agents, providers: provider ? [provider] : [] });
  return defineCrew({
    app,
    tasks: CREW_ROLES.map((role) => ({
      id: role.id,
      agent: role.id,
      description: role.charter,
      expectedOutput: `${role.name} handoff and evidence for this workflow round.`,
    })),
  });
}

function configuredProvider(
  config?: Pick<NightConfig, 'omega'>,
): ReturnType<typeof createProviderFromModel> | undefined {
  const model = resolveOmegaModel(config);
  if (!isLiveOmegaModel(model)) return undefined;
  try {
    return createProviderFromModel(model);
  } catch {
    return undefined;
  }
}

function workflowIdentifier(runId: string, round: number): string {
  const safeRunId = runId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${safeRunId}-round-${round}`;
}

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function resultFromValue(value: unknown): CellResult | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const candidate = record.content ?? record.output ?? record.result ?? value;
  if (typeof candidate === 'string') {
    try {
      return resultFromValue(JSON.parse(candidate) as unknown);
    } catch {
      return undefined;
    }
  }
  if (!candidate || typeof candidate !== 'object') return undefined;
  const result = candidate as Record<string, unknown>;
  if (typeof result.cellId !== 'string' || typeof result.ok !== 'boolean') return undefined;
  return result as unknown as CellResult;
}

function nodeOutput(state: unknown, nodeId: string): unknown {
  if (!state || typeof state !== 'object') return undefined;
  const snapshot = state as Record<string, unknown>;
  const outputs = snapshot.nodeOutputs ?? snapshot.nodes;
  if (!outputs || typeof outputs !== 'object') return undefined;
  return (outputs as Record<string, unknown>)[nodeId];
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const content = record.content ?? record.output ?? record.result ?? record.text;
  if (typeof content === 'string') return content;
  return content === undefined ? JSON.stringify(value) : extractText(content);
}

function resultsFromWorkflowState(state: unknown, cells: PlannedCell[]): Map<string, CellResult> {
  const found = new Map<string, CellResult>();
  if (!state || typeof state !== 'object') return found;
  const snapshot = state as Record<string, unknown>;
  const nodeOutputs = snapshot.nodeOutputs ?? snapshot.nodes;
  if (!nodeOutputs || typeof nodeOutputs !== 'object') return found;
  const outputs = nodeOutputs as Record<string, unknown>;
  for (const cell of cells) {
    const result = resultFromValue(outputs[`build:${cell.id}`]);
    if (result) found.set(cell.id, result);
  }
  return found;
}

function plannedCellsFromInput(input: unknown): PlannedCell[] | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const plan = (input as Record<string, unknown>).plan;
  if (!Array.isArray(plan)) return undefined;
  if (
    plan.some(
      (cell) =>
        !cell ||
        typeof cell !== 'object' ||
        typeof (cell as Record<string, unknown>).id !== 'string' ||
        typeof (cell as Record<string, unknown>).commitSha !== 'string',
    )
  ) {
    throw new Error('Omega checkpoint input contains an invalid scout plan');
  }
  return plan as PlannedCell[];
}

function resultList(results: Map<string, CellResult>, cells: PlannedCell[]): CellResult[] {
  return cells.flatMap((cell) => {
    const result = results.get(cell.id);
    return result ? [result] : [];
  });
}

function resultListWithVerifiedFixes(
  results: Map<string, CellResult>,
  cells: PlannedCell[],
  fixes: FixOutcome[],
): CellResult[] {
  const finalResults = new Map(results);
  for (const fix of fixes) {
    if (fix.status !== 'accepted') continue;
    for (const result of fix.verifiedResults ?? []) finalResults.set(result.cellId, result);
  }
  return resultList(finalResults, cells);
}

function growthForReport(results: CellResult[]): Array<{
  cellId: string;
  growthBytes: number | null;
  growthPercent: number | null;
}> {
  const growth: Array<{
    cellId: string;
    growthBytes: number | null;
    growthPercent: number | null;
  }> = [];
  for (const current of results) {
    if (!/^4\./.test(current.cellId.split('/')[3] ?? '')) continue;
    const prefix = current.cellId.split('/').slice(0, 3).join('/');
    const baseline = results
      .filter(
        (candidate) =>
          candidate.cellId.startsWith(`${prefix}/`) &&
          Number(candidate.cellId.split('/')[3]?.split('.')[0]) < 4,
      )
      .sort((left, right) =>
        compareCoreVersions(right.cellId.split('/')[3] ?? '', left.cellId.split('/')[3] ?? ''),
      )[0];
    if (!baseline) continue;
    const compared = compareCores(baseline, current);
    growth.push({
      cellId: current.cellId,
      growthBytes: compared.growthBytes,
      growthPercent: compared.growthPercent,
    });
  }
  return growth;
}

function compareCoreVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function groupsForResults(
  results: CellResult[],
  plan: PlannedCell[],
  workDir: string,
): FailureGroup[] {
  const roots = new Map(plan.map((cell) => [cell.id, path.resolve(workDir, cell.target)] as const));
  return groupFailures(
    results
      .filter((result) => !result.ok)
      .map((result) => ({ cellId: result.cellId, errors: result.errors })),
    (cellId) => roots.get(cellId),
  );
}

function splitFailureGroups(groups: FailureGroup[], cells: PlannedCell[]): FailureGroup[] {
  const split: FailureGroup[] = [];
  for (const group of groups) {
    const byTarget = new Map<string, string[]>();
    for (const cellId of group.cells) {
      const target = cells.find((cell) => cell.id === cellId)?.target;
      if (target) byTarget.set(target, [...(byTarget.get(target) ?? []), cellId]);
    }
    for (const ids of byTarget.values())
      split.push({ signature: group.signature, description: group.description, cells: ids });
  }
  return split;
}

function summarizeTokenUsage(usage: unknown): string {
  if (!usage || typeof usage !== 'object') return 'usage unavailable';
  const value = usage as Record<string, unknown>;
  const fields =
    value.session && typeof value.session === 'object'
      ? (value.session as Record<string, unknown>)
      : value;
  const tokens = [
    'input_tokens',
    'output_tokens',
    'total_tokens',
    'prompt_tokens',
    'completion_tokens',
  ].flatMap((key) => (typeof fields[key] === 'number' ? [`${key}=${fields[key]}`] : []));
  return tokens.length ? tokens.join(', ') : 'token fields unavailable';
}

function subscriptionCoverage(usages: unknown[]): boolean | null {
  const configured = process.env.TIRION_SUBSCRIPTION_COVERED?.trim().toLowerCase();
  if (configured === 'true') return true;
  if (configured === 'false') return false;
  const observed = usages.map(subscriptionCoverageFromUsage).filter((value) => value !== null);
  if (observed.includes(true)) return true;
  return observed.length ? false : null;
}

function subscriptionCoverageFromUsage(usage: unknown): boolean | null {
  if (!usage || typeof usage !== 'object') return null;
  const session = (usage as Record<string, unknown>).session;
  if (!session || typeof session !== 'object') return null;
  const coveredMicros = (session as Record<string, unknown>).subscription_covered_usd_micros;
  return typeof coveredMicros === 'number' ? coveredMicros > 0 : null;
}

function mergeSubscriptionCoverage(values: Array<boolean | null | undefined>): boolean | null {
  const known = values.filter((value): value is boolean => typeof value === 'boolean');
  if (known.includes(true)) return true;
  return known.length ? false : null;
}

function sumKnownCosts(fixes: FixOutcome[]): number | null {
  const amounts = fixes.flatMap((fix) =>
    fix.estimatedCostUsd === null || fix.estimatedCostUsd === undefined
      ? []
      : [fix.estimatedCostUsd],
  );
  return amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null;
}

function formatIst(date: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date);
}

function sonarProjectUrl(projectKey: string, branch: string): string {
  const url = new URL('https://sonarcloud.io/summary/overall');
  url.searchParams.set('id', projectKey);
  url.searchParams.set('branch', branch);
  return url.toString();
}

function ensureToolJournalDefaults(): void {
  if (toolJournalDefaultsInstalled) return;
  setDefaultToolJournal((context) =>
    context.workflowId ? workflowJournals.get(context.workflowId) : undefined,
  );
  requireToolJournal();
  toolJournalDefaultsInstalled = true;
}

/** Runs one matrix round as an Omega workflow and resumes only from an Omega checkpoint. */
export async function runNightPass(options: {
  runId: string;
  round?: number;
  config: NightConfig;
  targets?: Target[];
  filters?: NightFilters;
  scoutClient?: ScoutClient;
  runner?: Runner;
  processRunner?: TirionProcessRunner;
  sonarClient?: SonarClient;
  selfFixWorktreeRoot?: string;
  fixWorktreeRoot?: string;
  selfFixSourceCheckout?: string;
  selfFixCheckRunner?: (
    worktree: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string; code: number }>;
  noFix?: boolean;
  signal?: AbortSignal;
  drainSignal?: AbortSignal;
  runDir?: string;
  resume?: boolean;
  logger?: RunLogger;
  onProgress?: (cellsDone: number) => void;
}): Promise<NightPassResult> {
  const round = options.round ?? 1;
  const { runId, config } = options;
  const runDir = options.runDir ?? path.join(config.runsDir, runId);
  const roundDir = path.join(runDir, `round-${round}`);
  const checkpointFile = path.join(roundDir, 'checkpoint.json');
  await mkdir(roundDir, { recursive: true });
  const saved = options.resume ? await readOmegaCheckpoint(checkpointFile) : undefined;
  const restoredPlan = saved ? plannedCellsFromInput(saved.checkpoint.state.input) : undefined;
  if (saved && !restoredPlan) throw new Error('Omega checkpoint has no source-pinned Scout plan');
  const targets = options.targets ?? (await loadTargets());
  const client = options.scoutClient ?? createScoutClient();
  const plan = restoredPlan ?? (await scout(targets, client, config.workDir, options.filters));
  const cellResults = new Map<string, CellResult>();
  let triageText = '';
  let fixOutcomes: FixOutcome[] = [];
  let initialFailureGroups: FailureGroup[] | undefined;
  const reportEvents: string[] = [];
  const passStarted = Date.now();
  const pendingSelfFix = await readSelfFixPending(path.join(runDir, 'self-fix-pending.json'));
  if (round > 1 && pendingSelfFix && !options.noFix) {
    const selfFix = await runSonarSelfFix({
      runId,
      round,
      runDir,
      sonarProject: pendingSelfFix.projectKey,
      gateStatus: pendingSelfFix.gateStatus,
      issues: pendingSelfFix.issues,
      timeoutSeconds: config.fixerTimeoutSeconds ?? 1500,
      maxRequests: config.fixerMaxRequests ?? 80,
      maxAttempts: Math.max(1, config.fixerAttempts ?? 3),
      tirionProviderProfile: config.tirion?.providerProfile,
      tirionBaseModel: config.tirion?.baseModel,
      worktreeRoot: options.selfFixWorktreeRoot,
      sourceCheckout: options.selfFixSourceCheckout,
      checkRunner: options.selfFixCheckRunner,
      processRunner: options.processRunner,
      onEvent: async (event, fields) => {
        await options.logger?.workflowEvent(event, fields);
      },
    });
    fixOutcomes.push(selfFix);
    reportEvents.push(
      `${formatIst(new Date())} — SonarQube self-fix ${selfFix.status}: ${selfFix.detail}`,
    );
    if (selfFix.status === 'accepted') await unlink(path.join(runDir, 'self-fix-pending.json'));
  }
  const workflowId = workflowIdentifier(runId, round);
  const roundRunId = `${runId}-round-${round}`;
  const reportPath = path.join(roundDir, 'MORNING_REPORT.md');
  const htmlReportPath = path.join(roundDir, 'MORNING_REPORT.html');
  const jsonReportPath = path.join(roundDir, 'report.json');
  const provider =
    config.modelBudget.maxRequests > 0 && config.modelBudget.maxSpendUsd > 0
      ? configuredProvider(config)
      : undefined;
  const crew = createNightCrew(provider);
  void crew;
  await options.logger?.workflowEvent('crew.declared', {
    workflowId,
    roles: CREW_ROLES.map(({ id, charter }) => ({ id, charter })),
  });

  const scoutTool = tool({
    name: 'night_scout_plan',
    description: 'Refresh source checkouts and hand the pinned matrix plan to Builder.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true, readOnly: true },
    execute: async () => {
      const discovered = await scout(targets, client, config.workDir, options.filters);
      const samePlan =
        discovered.length === plan.length &&
        discovered.every((cell, index) => JSON.stringify(cell) === JSON.stringify(plan[index]));
      if (!samePlan)
        throw new Error('Scout source plan changed after the workflow graph was created');
      return asJsonValue({ cells: discovered, handoff: 'scout -> builder' });
    },
  });
  const buildTool = tool({
    name: 'night_build_cell',
    description: 'Cleanly compile one source-pinned Arduino matrix cell.',
    inputSchema: {
      cellId: 'string',
      commitSha: 'string',
      core: 'string',
      operationKey: 'string',
    },
    annotations: { idempotent: true },
    mutating: true,
    execute: async (input) => {
      const { cellId, commitSha, core } = input;
      if (typeof cellId !== 'string' || typeof commitSha !== 'string' || typeof core !== 'string')
        throw new Error('Builder received invalid cell arguments');
      const cell = plan.find((candidate) => candidate.id === cellId);
      if (!cell || cell.commitSha !== commitSha || cell.core !== core)
        throw new Error(`Builder received an unpinned cell handoff for ${cellId}`);
      const result = await buildCell(cell, options.runner, config.cacheRoot, options.signal);
      cellResults.set(cellId, result);
      options.onProgress?.(cellResults.size);
      return asJsonValue(result);
    },
  });
  const otaTool = tool({
    name: 'night_ota_checks',
    description: 'Run OTA image and partition checks over every Builder result.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true, readOnly: true },
    execute: async () => {
      const results = resultList(cellResults, plan);
      const ota: Array<{ cellId: string; name: string; status: string; detail: string }> = [];
      for (const result of results) {
        if (!result.binPath) continue;
        const cell = plan.find((candidate) => candidate.id === result.cellId);
        if (!cell) continue;
        let bytes: Buffer;
        try {
          bytes = await readFile(result.binPath);
        } catch {
          ota.push({
            cellId: cell.id,
            name: 'image_available',
            status: 'warn',
            detail: `image no longer on disk: ${result.binPath}`,
          });
          continue;
        }
        for (const check of checkOtaSafety(
          { id: result.binPath },
          bytes,
          cell.board,
          defaultSlotBytes,
        )) {
          ota.push({
            cellId: cell.id,
            name: check.name,
            status: check.status,
            detail: check.detail,
          });
        }
      }
      const groups = groupsForResults(results, plan, config.workDir);
      initialFailureGroups = groups;
      return asJsonValue({ results, ota, groups, handoff: 'builder -> verifier and triager' });
    },
  });
  const fixTool = tool({
    name: 'night_fixer',
    description: 'Repair eligible new-core-only failures in isolated target worktrees.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true },
    execute: async () => {
      if (options.noFix) return asJsonValue({ fixes: [], handoff: 'fixer disabled for this run' });
      const groups = splitFailureGroups(
        groupsForResults(resultList(cellResults, plan), plan, config.workDir),
        plan,
      );
      fixOutcomes = fixOutcomes.filter((fix) => fix.signature8.startsWith('self-fix-'));
      for (const group of groups) {
        const target = targets.find((candidate) =>
          group.cells.some(
            (cellId) => plan.find((cell) => cell.id === cellId)?.target === candidate.name,
          ),
        );
        const firstCell = plan.find((cell) => cell.id === group.cells[0]);
        if (!target || !firstCell) continue;
        const outcome = await fixFailureGroup({
          group,
          target,
          cells: plan.filter((cell) => cell.target === target.name),
          results: resultList(cellResults, plan),
          commitSha: firstCell.commitSha,
          sourceCheckout: path.resolve(config.workDir, target.name),
          cacheRoot: config.cacheRoot,
          runDir,
          runId,
          timeoutSeconds: config.fixerTimeoutSeconds ?? 1500,
          maxRequests: config.fixerMaxRequests ?? 80,
          maxAttempts: Math.max(1, config.fixerAttempts ?? 3),
          maxChangedLines: config.maxChangedLines ?? 60,
          tirionProviderProfile: config.tirion?.providerProfile,
          tirionBaseModel: config.tirion?.baseModel,
          worktreeRoot: options.fixWorktreeRoot,
          sonarProject: config.sonarProjects?.[target.name],
          repairBrief: triageText,
          push: config.push ?? false,
          runner: options.runner,
          processRunner: options.processRunner,
          sonarClient: options.sonarClient,
          onEvent: async (event, fields) => {
            await options.logger?.workflowEvent(event, fields);
          },
        });
        fixOutcomes.push(outcome);
        if (outcome.status === 'accepted') {
          for (const result of outcome.verifiedResults ?? [])
            cellResults.set(result.cellId, result);
          reportEvents.push(
            `${formatIst(new Date())} — Verified a fix for ${target.name} on ${firstCell.core}.`,
          );
        } else if (outcome.status === 'rejected') {
          reportEvents.push(
            `${formatIst(new Date())} — Rejected a fix for ${target.name}: ${outcome.rejectionReasons.join('; ')}.`,
          );
        } else {
          reportEvents.push(
            `${formatIst(new Date())} — No safe baseline fix was eligible for ${target.name}.`,
          );
        }
      }
      return asJsonValue({ fixes: fixOutcomes, handoff: 'fixer -> verifier' });
    },
  });
  const verifyTool = tool({
    name: 'night_verifier',
    description:
      'Report the named evidence checks produced by independent build and safety verification.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true, readOnly: true },
    execute: async () => {
      const verifications = fixOutcomes.map((fix) => ({
        signature: fix.signature,
        description: fix.description,
        status: fix.status === 'accepted' ? 'verified' : fix.status,
        checks: fix.checks,
        rejectionReasons: fix.rejectionReasons,
        proofPath: fix.proofPath,
      }));
      return asJsonValue({ verifications, handoff: 'verifier -> reporter' });
    },
  });
  const triager = agent({
    id: 'night-triager',
    name: 'Night Triage Agent',
    instructions:
      'Summarize the provided failure groups and compiler diagnostics as a cautious repair brief. Cite only supplied paths, preserve unrelated behavior, and do not claim a repair was applied.',
    model: provider?.id ?? OFFLINE_MODEL,
    tools: [],
  });
  const triageTool = tool({
    name: 'night_triage',
    description: 'Produce a live Omega repair brief or a deterministic offline fallback.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true, readOnly: true },
    execute: async () => {
      const results = resultList(cellResults, plan);
      const groups = initialFailureGroups ?? groupsForResults(results, plan, config.workDir);
      const model = resolveOmegaModel(config);
      if (
        !isLiveOmegaModel(model) ||
        config.modelBudget.maxRequests <= 0 ||
        config.modelBudget.maxSpendUsd <= 0
      ) {
        return asJsonValue({
          text: groups.map((group) => fallbackBrief(group, results)).join('\n'),
          modelUsed: false,
        });
      }
      try {
        const text = await runOmegaPrompt(model, JSON.stringify({ groups, results }), {});
        return asJsonValue({
          text: text || groups.map((group) => fallbackBrief(group, results)).join('\n'),
          modelUsed: Boolean(text),
        });
      } catch {
        return asJsonValue({
          text: groups.map((group) => fallbackBrief(group, results)).join('\n'),
          modelUsed: false,
        });
      }
    },
  });
  const reporterTool = tool({
    name: 'night_reporter',
    description: 'Write exactly one evidence-grounded MORNING_REPORT.md for this workflow round.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true },
    mutating: true,
    execute: async () => {
      const results = resultListWithVerifiedFixes(cellResults, plan, fixOutcomes);
      const groups = initialFailureGroups ?? groupsForResults(results, plan, config.workDir);
      const ota: Array<{ cellId: string; name: string; status: string; detail: string }> = [];
      for (const result of results) {
        if (!result.binPath) continue;
        const cell = plan.find((candidate) => candidate.id === result.cellId);
        if (!cell) continue;
        let bytes: Buffer;
        try {
          bytes = await readFile(result.binPath);
        } catch {
          ota.push({
            cellId: cell.id,
            name: 'image_available',
            status: 'warn',
            detail: `image no longer on disk: ${result.binPath}`,
          });
          continue;
        }
        for (const check of checkOtaSafety(
          { id: result.binPath },
          bytes,
          cell.board,
          defaultSlotBytes,
        )) {
          ota.push({
            cellId: cell.id,
            name: check.name,
            status: check.status,
            detail: check.detail,
          });
        }
      }
      let sonar: ReportSonar;
      try {
        const status = await (options.sonarClient ?? new SonarClient()).projectStatus(
          'jishnumahanta_brickguard',
          'main',
        );
        sonar = {
          projectKey: status.projectKey,
          branch: status.branch,
          gateStatus: status.gate.status,
          issueCount: status.issues.length,
          issues: status.issues.map((issue) => ({
            key: issue.key,
            rule: issue.rule,
            severity: issue.severity,
            message: issue.message,
            line: issue.line,
          })),
          url: sonarProjectUrl(status.projectKey, status.branch),
        };
      } catch (error) {
        sonar = {
          projectKey: 'jishnumahanta_brickguard',
          branch: 'main',
          gateStatus: 'unavailable',
          issueCount: 0,
          url: sonarProjectUrl('jishnumahanta_brickguard', 'main'),
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const pendingFile = path.join(runDir, 'self-fix-pending.json');
      if (!sonar.error && (sonar.gateStatus !== 'OK' || sonar.issueCount > 0)) {
        await saveJsonAtomically(pendingFile, {
          projectKey: sonar.projectKey,
          gateStatus: sonar.gateStatus,
          issues: sonar.issues ?? [],
          createdRound: round,
        });
      } else if (sonar.gateStatus === 'OK' && sonar.issueCount === 0) {
        await unlinkIfPresent(pendingFile);
      }
      reportEvents.push(
        `${formatIst(new Date())} — Builder completed ${results.filter((result) => result.ok).length} pass(es) and ${results.filter((result) => !result.ok).length} failure(s).`,
      );
      reportEvents.push(
        `${formatIst(new Date())} — BrickGuard SonarQube gate ${sonar.gateStatus}; ${sonar.issueCount} open issue(s).`,
      );
      const coreGrowth = growthForReport(results);
      const tirionUsd = sumKnownCosts(fixOutcomes);
      const reportFixes: ReportFix[] = fixOutcomes.map((fix) => ({
        signature: fix.signature,
        description: fix.description,
        status: fix.status,
        detail: fix.detail,
        sessionId: fix.sessionId,
        tokenUsage: summarizeTokenUsage(fix.usage),
        branch: fix.branch,
        proofPath: fix.proofPath,
        patchPath: fix.patchPath,
        pullRequestUrl: fix.pullRequestUrl,
        checks: fix.checks,
        rejectionReasons: fix.rejectionReasons,
        retries: fix.retries,
        estimatedCostUsd: fix.estimatedCostUsd,
      }));
      const ended = Date.now();
      const reportData = {
        runId,
        round,
        workflowId,
        startedAt: new Date(passStarted).toISOString(),
        endedAt: new Date(ended).toISOString(),
        results,
        groups,
        ota,
        coreGrowth,
        fixes: reportFixes,
        triageBrief: triageText || undefined,
        sonar,
        cost: {
          tirionUsd,
          omegaUsd: null,
          subscriptionCovered: subscriptionCoverage(fixOutcomes.map((fix) => fix.usage)),
          modelUsage: `${fixOutcomes.filter((fix) => fix.sessionId).length} Tirion session(s): ${fixOutcomes.map((fix) => summarizeTokenUsage(fix.usage)).join('; ') || 'no worker usage'}; Omega model calls: ${provider ? 1 : 0} (token counts not reported by Omega)`,
        },
        runtime: {
          startedAt: new Date(passStarted).toISOString(),
          endedAt: new Date(ended).toISOString(),
          rounds: 1,
          heartbeats: 0,
        },
        events: [
          `${formatIst(new Date(passStarted))} — Round ${round} started; Scout pinned ${plan.length} matrix cell(s).`,
          ...reportEvents,
          `${formatIst(new Date(ended))} — Round ${round} report completed.`,
        ],
      };
      const report = renderReport(results, groups, {
        ota,
        fixes: reportFixes,
        coreGrowth,
        cost: reportData.cost,
        runtime: reportData.runtime,
        events: reportData.events,
        skipped: fixOutcomes.flatMap((fix) =>
          fix.checks
            .filter((check) => check.status === 'skipped')
            .map((check) => `${check.name}: ${check.evidence}`),
        ),
        retries: fixOutcomes.flatMap((fix) => fix.retries ?? []),
        sonar,
        round,
      });
      await writeFile(`${reportPath}.tmp`, report);
      await rename(`${reportPath}.tmp`, reportPath);
      await writeFile(`${htmlReportPath}.tmp`, renderReportHtml(report));
      await rename(`${htmlReportPath}.tmp`, htmlReportPath);
      await saveJsonAtomically(jsonReportPath, reportData);
      return { reportPath, results: results.length, handoff: 'reporter -> final' };
    },
  });

  const tools = new ToolRegistry();
  for (const definition of [
    scoutTool,
    buildTool,
    otaTool,
    triageTool,
    fixTool,
    verifyTool,
    reporterTool,
  ])
    tools.register(definition);
  const steps = [
    inputStep(),
    toolStep('scout', scoutTool, { arguments: { round } }),
    ...plan.map((cell) =>
      toolStep(`build:${cell.id}`, buildTool, {
        arguments: {
          cellId: cell.id,
          commitSha: cell.commitSha,
          core: cell.core,
          operationKey: omegaDurableTaskStepIdempotencyKey({
            taskId: runId,
            epochId: `round-${round}`,
            stepId: `build:${cell.id}:${cell.commitSha}:${cell.core}`,
          }),
        },
      }),
    ),
    toolStep('ota_checks', otaTool, { arguments: { round } }),
    provider
      ? agentStep('triage', triager, {
          inputFrom: 'nodes.ota_checks',
          onError: () => ({
            update: {
              content: JSON.stringify(
                resultList(cellResults, plan).map((result) => ({
                  cellId: result.cellId,
                  text: fallbackBrief(
                    { signature: result.errors[0] ?? 'Build passed', cells: [result.cellId] },
                    [result],
                  ),
                  modelUsed: false,
                })),
              ),
            },
          }),
        })
      : toolStep('triage', triageTool, { arguments: { round } }),
    toolStep('fix', fixTool, { arguments: { round } }),
    toolStep('verify', verifyTool, { arguments: { round } }),
    toolStep('report', reporterTool, { arguments: { round } }),
    outputStep('final', { inputFrom: 'nodes.report' }),
  ];
  const workflow = defineWorkflow({
    id: workflowId,
    name: `BrickGuard night round ${round}`,
    description: 'Scout -> Builder -> OTA -> Triage -> Fixer -> Verifier -> Reporter.',
    metadata: { runId, round, roles: CREW_ROLES.map((role) => role.id) },
    steps,
  }).workflow;
  const journalStore = new FileOmegaDurableTaskJournalStore(
    path.join(roundDir, 'tool-journal.jsonl'),
  );
  workflowJournals.set(workflow.id, { store: journalStore, runId: roundRunId });
  ensureToolJournalDefaults();

  const checkpointHandler = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    const nodeId = event.nodeId;
    if (event.kind === 'workflow.step.started' && nodeId) {
      await options.logger?.stepStarted(nodeId, { workflowId, role: roleForNode(nodeId) });
    }
    if (event.kind === 'workflow.step.finished' && nodeId) {
      await options.logger?.stepFinished(nodeId, { workflowId, role: roleForNode(nodeId) });
      if (nodeId.startsWith('build:') && event.step?.output) {
        const cellResult = resultFromValue(event.step.output);
        if (cellResult) {
          cellResults.set(cellResult.cellId, cellResult);
          options.onProgress?.(cellResults.size);
        }
      }
      if (nodeId === 'triage' && event.step?.output) {
        triageText = extractText(event.step.output);
      }
    }
    if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
      await saveOmegaCheckpoint(checkpointFile, event.workflowRunId, event.checkpoint);
      for (const [cellId, result] of resultsFromWorkflowState(event.checkpoint.state, plan))
        cellResults.set(cellId, result);
      const priorTriage = nodeOutput(event.checkpoint.state, 'triage');
      if (priorTriage) triageText = extractText(priorTriage);
    }
    await options.logger?.workflowEvent(event.kind, {
      workflowId,
      nodeId,
      role: nodeId ? roleForNode(nodeId) : undefined,
      superstep: event.superstep,
      nextNodeIds: event.nextNodeIds,
      ...(event.kind === 'workflow.checkpointed' && event.checkpoint
        ? { checkpointPhase: event.checkpoint.phase }
        : {}),
    });
    if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
      await options.logger?.workflowEvent('workflow.handoff', {
        workflowId,
        completedNodeIds: event.checkpoint.completedNodeIds,
        nextNodeIds: event.checkpoint.nextNodeIds,
      });
    }
  };
  const providers = new ProviderRegistry();
  if (provider) providers.register(provider);
  const runtime = new OmegaRuntime({
    tools,
    providers,
    maxModelCalls: config.modelBudget.maxRequests,
    ...(config.modelBudget.maxSpendUsd > 0
      ? { spendBudget: { maxRunUsd: config.modelBudget.maxSpendUsd, mode: 'block' as const } }
      : {}),
  });
  const workflowRunner = new AgentWorkflowRunner({
    runtime,
    agents: [triager.spec],
    onEvent: checkpointHandler,
  });
  if (saved) {
    for (const [cellId, result] of resultsFromWorkflowState(saved.checkpoint.state, plan))
      cellResults.set(cellId, result);
    options.onProgress?.(cellResults.size);
  }
  try {
    const runInput = {
      input: saved
        ? (saved.checkpoint.state.input as Record<string, never>)
        : asJsonValue({ plan }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.drainSignal ? { drain: options.drainSignal } : {}),
    };
    const run = saved
      ? await workflowRunner.resume(workflow, runInput, { checkpoint: saved.checkpoint })
      : await workflowRunner.run(workflow, runInput);
    if (run.status !== 'succeeded')
      throw new Error(`Omega workflow ${workflow.id} ended ${run.status}`);
    for (const step of run.steps) {
      if (!step.nodeId.startsWith('build:') || !step.output) continue;
      const result = resultFromValue(step.output);
      if (result) cellResults.set(result.cellId, result);
    }
    const results = resultListWithVerifiedFixes(cellResults, plan, fixOutcomes);
    return { round, workflowId, results, reportPath, status: run.status };
  } finally {
    workflowJournals.delete(workflow.id);
  }
}

async function installedToolVersion(command: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync(command, args, { timeout: 10_000 });
    return result.stdout.trim() || result.stderr.trim() || 'unknown';
  } catch {
    return 'unavailable';
  }
}

async function installedPackageVersion(packageName: string): Promise<string> {
  try {
    const packageFile = path.join('node_modules', packageName, 'package.json');
    const packageJson = JSON.parse(await readFile(packageFile, 'utf8')) as { version?: unknown };
    return typeof packageJson.version === 'string' ? packageJson.version : 'unknown';
  } catch {
    return 'unavailable';
  }
}

function roleForNode(nodeId: string): string {
  if (nodeId === 'input' || nodeId === 'scout') return 'scout';
  if (nodeId.startsWith('build:')) return 'builder';
  if (nodeId === 'ota_checks') return 'verifier';
  if (nodeId === 'triage') return 'triager';
  if (nodeId === 'fix') return 'fixer';
  if (nodeId === 'verify') return 'verifier';
  if (nodeId === 'report') return 'reporter';
  return 'workflow';
}

/** Runs once or watches until the deadline, emitting a five-minute heartbeat. */
export async function runNight(options: {
  runId: string;
  config: NightConfig;
  watch?: boolean;
  resume?: boolean;
  filters?: NightFilters;
  targets?: Target[];
  scoutClient?: ScoutClient;
  runner?: Runner;
  processRunner?: TirionProcessRunner;
  sonarClient?: SonarClient;
  selfFixWorktreeRoot?: string;
  noFix?: boolean;
  clock?: NightClock;
}): Promise<void> {
  const { runId, config } = options;
  const runDir = path.join(config.runsDir, runId);
  const manifestFile = path.join(runDir, 'manifest.json');
  await mkdir(runDir, { recursive: true });
  const clock = options.clock ?? realClock;
  const manifest = options.resume
    ? await readManifest(manifestFile)
    : { round: 1, started: clock.now(), deadline: clock.now() + config.hours * 60 * 60_000 };
  await saveJsonAtomically(manifestFile, manifest);
  const logger = await RunLogger.create(path.join(runDir, 'night.log'), runId);
  let gitSha = 'unknown';
  try {
    gitSha = (await execFileAsync('git', ['rev-parse', 'HEAD'])).stdout.trim();
  } catch {
    // A source archive may have no Git metadata.
  }
  const tirion = tirionSelection(config.tirion);
  const omegaModel = resolveOmegaModel(config);
  const advertisedOmegaModel = isLiveOmegaModel(omegaModel) ? omegaModel : OFFLINE_MODEL;
  let completedCells = 0;
  await logger.writeHeader(
    {
      tirion: await installedToolVersion('tirion', ['--version']),
      omega: await installedToolVersion('omega', ['--version']),
      omegaCore: await installedPackageVersion('@future-agi/omega-core'),
      omegaSdk: await installedPackageVersion('@future-agi/omega-sdk'),
      omegaMemory: await installedPackageVersion('@future-agi/omega-memory'),
      arduinoCli: await installedToolVersion('arduino-cli', ['version']),
    },
    gitSha,
    {
      config: { ...config },
      models: { tirion: tirion.baseModel, omega: advertisedOmegaModel },
      tirionProviderProfile: tirion.providerProfile,
      tirionBaseModel: tirion.baseModel,
    },
  );
  let round = manifest.round;
  const stopHeartbeat = logger.heartbeat(5 * 60_000, () => ({
    cellsDone: completedCells,
    round,
  }));
  let resume = options.resume ?? false;
  let stopRequested = false;
  let stopReason: NodeJS.Signals | undefined;
  let shutdownInterrupted = false;
  let shutdownForced = false;
  let activePass:
    | {
        abort: AbortController;
        drain: AbortController;
        cancelGrace: () => void;
        finished: boolean;
        forced: boolean;
      }
    | undefined;
  let resolveSignal: (signal: NodeJS.Signals) => void = () => undefined;
  const signalReceived = new Promise<NodeJS.Signals>((resolve) => {
    resolveSignal = resolve;
  });
  const signalExitCode = (signal: NodeJS.Signals): 130 | 143 => (signal === 'SIGINT' ? 130 : 143);
  const onSignal = (signal: NodeJS.Signals): void => {
    process.exitCode = signalExitCode(signal);
    if (stopRequested) {
      activePass?.abort.abort(new Error(`Shutdown interrupted by ${signal}`));
      return;
    }
    stopRequested = true;
    stopReason = signal;
    resolveSignal(signal);
    const pass = activePass;
    if (pass) {
      pass.drain.abort();
      pass.cancelGrace = (clock.schedule ?? realClock.schedule)!(() => {
        if (pass.finished) return;
        pass.forced = true;
        shutdownForced = true;
        pass.abort.abort(new Error('Shutdown grace period expired'));
      }, SHUTDOWN_GRACE_MS);
    }
    void logger.workflowEvent('shutdown_requested', { signal, round }).catch(() => undefined);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  try {
    while (true) {
      const passControl = {
        abort: new AbortController(),
        drain: new AbortController(),
        cancelGrace: () => undefined,
        finished: false,
        forced: false,
      };
      activePass = passControl;
      let pass: NightPassResult;
      try {
        pass = await runNightPass({
          ...options,
          runDir,
          round,
          resume,
          logger,
          noFix: options.noFix,
          signal: passControl.abort.signal,
          drainSignal: passControl.drain.signal,
          onProgress: (cellsDone) => {
            completedCells = cellsDone;
          },
        });
      } catch (error) {
        if (!stopRequested) {
          if (!options.watch) throw error;
          await logger.workflowEvent('round_failed', {
            round,
            error: error instanceof Error ? error.message : String(error),
            willRetryInMinutes: config.pollMinutes,
          });
          pass = { round, workflowId: '', results: [], reportPath: '', status: 'failed' };
        } else {
          shutdownInterrupted = true;
          await logger.workflowEvent('shutdown_step_interrupted', {
            signal: stopReason,
            error: error instanceof Error ? error.message : String(error),
            resumeCommand: `bash scripts/official-resume.sh ${runId}`,
          });
          break;
        }
      } finally {
        passControl.finished = true;
        passControl.cancelGrace();
        if (activePass === passControl) activePass = undefined;
      }
      completedCells = pass.results.length;
      resume = false;
      if (stopRequested || !options.watch || clock.now() >= manifest.deadline) break;
      const sleep = clock.sleep(
        Math.min(config.pollMinutes * 60_000, manifest.deadline - clock.now()),
      );
      await Promise.race([sleep, signalReceived]);
      if (stopRequested || clock.now() >= manifest.deadline) break;
      round += 1;
      await saveJsonAtomically(manifestFile, { ...manifest, round });
    }
    if (stopReason && !shutdownInterrupted)
      await logger.workflowEvent('shutdown_complete', {
        signal: stopReason,
        finishedCurrentStep: !shutdownForced,
        resumeCommand: `bash scripts/official-resume.sh ${runId}`,
      });
    await writeFinalNightReports(runDir, runId, manifest.started, clock.now(), round);
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    stopHeartbeat();
    await logger.writeFooter({ rounds: round, reports: round });
  }
}

interface SelfFixPending {
  projectKey: string;
  gateStatus: string;
  issues: Array<{
    rule: string;
    severity: string;
    message: string;
    component: string;
    line?: number;
  }>;
}

async function readSelfFixPending(file: string): Promise<SelfFixPending | undefined> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<SelfFixPending>;
    if (
      typeof value.projectKey !== 'string' ||
      typeof value.gateStatus !== 'string' ||
      !Array.isArray(value.issues)
    )
      return undefined;
    return value as SelfFixPending;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

interface RoundReportRecord {
  results?: CellResult[];
  groups?: FailureGroup[];
  ota?: Array<{ cellId: string; name: string; status: string; detail: string }>;
  coreGrowth?: Array<{ cellId: string; growthBytes: number | null; growthPercent: number | null }>;
  fixes?: ReportFix[];
  cost?: {
    tirionUsd?: number | null;
    omegaUsd?: number | null;
    subscriptionCovered?: boolean | null;
    modelUsage?: string;
  };
  events?: string[];
  sonar?: ReportSonar;
}

async function writeFinalNightReports(
  runDir: string,
  runId: string,
  started: number,
  ended: number,
  rounds: number,
): Promise<void> {
  const records: RoundReportRecord[] = [];
  for (let round = 1; round <= rounds; round += 1) {
    try {
      records.push(
        JSON.parse(
          await readFile(path.join(runDir, `round-${round}`, 'report.json'), 'utf8'),
        ) as RoundReportRecord,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const resultMap = new Map<string, CellResult>();
  for (const record of records)
    for (const result of record.results ?? []) resultMap.set(result.cellId, result);
  const groupMap = new Map<string, FailureGroup>();
  for (const record of records) {
    for (const group of record.groups ?? []) {
      const previous = groupMap.get(group.signature);
      groupMap.set(group.signature, {
        signature: group.signature,
        cells: [...new Set([...(previous?.cells ?? []), ...group.cells])],
      });
    }
  }
  const latest = records.at(-1);
  const fixes = records.flatMap((record) => record.fixes ?? []);
  const costs = records.flatMap((record) =>
    record.cost?.tirionUsd === null || record.cost?.tirionUsd === undefined
      ? []
      : [record.cost.tirionUsd],
  );
  let heartbeats = 0;
  try {
    const lines = (await readFile(path.join(runDir, 'night.log'), 'utf8')).split(/\r?\n/);
    heartbeats = lines.filter((line) => line.includes('"event":"heartbeat"')).length;
  } catch {
    heartbeats = 0;
  }
  const results = [...resultMap.values()];
  const reportData = {
    runId,
    startedAt: new Date(started).toISOString(),
    endedAt: new Date(ended).toISOString(),
    rounds,
    results,
    groups: [...groupMap.values()],
    ota: latest?.ota ?? [],
    coreGrowth: latest?.coreGrowth ?? growthForReport(results),
    fixes,
    sonar: latest?.sonar,
    cost: {
      tirionUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
      omegaUsd: null,
      subscriptionCovered: mergeSubscriptionCoverage(
        records.map((record) => record.cost?.subscriptionCovered),
      ),
      modelUsage:
        records
          .map((record) => record.cost?.modelUsage)
          .filter(Boolean)
          .join('; ') || 'not measured',
    },
    runtime: {
      startedAt: new Date(started).toISOString(),
      endedAt: new Date(ended).toISOString(),
      rounds,
      heartbeats,
    },
    events: records.flatMap((record) => record.events ?? []),
  };
  const options = {
    ota: reportData.ota,
    fixes,
    coreGrowth: reportData.coreGrowth,
    cost: reportData.cost,
    runtime: reportData.runtime,
    events: reportData.events,
    sonar: reportData.sonar,
    round: rounds,
    skipped: fixes.flatMap((fix) =>
      (fix.checks ?? [])
        .filter((check) => check.status === 'skipped')
        .map((check) => `${check.name}: ${check.evidence}`),
    ),
  };
  const markdown = renderReport(results, [...groupMap.values()], options);
  await writeFile(path.join(runDir, 'MORNING_REPORT.md'), markdown);
  await writeFile(path.join(runDir, 'MORNING_REPORT.html'), renderReportHtml(markdown));
  await saveJsonAtomically(path.join(runDir, 'report.json'), reportData);
}

/** Prints the configured matrix without cloning or building repositories. */
export async function printPlan(targets?: Target[]): Promise<string> {
  const cells = expandMatrix(targets ?? (await loadTargets()));
  return cells.map((cell) => `${cell.id} ${cell.sketch}`).join('\n');
}

/** Creates a timestamp-based run id for CLI invocations. */
export function makeRunId(now = new Date()): string {
  return `night-${now.toISOString().replaceAll(/[^0-9TZ]/g, '-')}`;
}

/** Returns this host's short platform identity for status output. */
export function hostIdentity(): string {
  return `${os.hostname()} (${os.platform()})`;
}
