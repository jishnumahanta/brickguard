import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
import { groupFailures, type FailureGroup } from './failures.js';
import { renderReport } from './report.js';
import { RunLogger } from './log.js';

const execFileAsync = promisify(execFile);

/** Configuration for the durable BrickGuard night crew. */
export interface NightConfig {
  hours: number;
  pollMinutes: number;
  cacheRoot: string;
  workDir: string;
  runsDir: string;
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

/** Result contract reserved for the future Fixer role. */
export interface FixResult {
  group: FailureGroup;
  status: 'skipped' | 'fixed';
  detail: string;
}

/** Fixer role contract, intentionally skipped until implementation is available. */
export interface Fixer {
  fix(group: FailureGroup): Promise<FixResult>;
}

/** Result contract reserved for the future Verifier role. */
export interface VerifyResult {
  fix: FixResult;
  status: 'skipped' | 'verified';
  detail: string;
}

/** Verifier role contract, intentionally skipped until implementation is available. */
export interface Verifier {
  verify(fix: FixResult): Promise<VerifyResult>;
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
};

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
  };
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
      const match = result.stdout.match(/^\s*HEAD branch: (.+)$/m);
      if (!match?.[1] || match[1] === '(unknown)')
        throw new Error(`Unable to detect origin default branch for ${destination}`);
      return match[1];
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
  const paths = errors.flatMap((line) => line.match(/(?:[A-Za-z]:\\|\/)[^\s:]+/g) ?? []);
  return `Root cause: ${group.signature}. Affected files: ${paths.join(', ') || 'not identified in compiler output'}. Change only the failing code or configuration; preserve unrelated behavior.`;
}

/** Uses Omega's configured route, with deterministic fallback when no live provider can run. */
export async function triage(
  groups: FailureGroup[],
  results: CellResult[],
  budget: NightConfig['modelBudget'],
): Promise<RepairBrief[]> {
  let requests = 0;
  const model = process.env.OMEGA_MODEL ?? resolveDefaultBuilderModel();
  const briefs: RepairBrief[] = [];
  for (const group of groups) {
    const fallback = fallbackBrief(group, results);
    if (!model || requests >= budget.maxRequests || budget.maxSpendUsd <= 0) {
      briefs.push({ group, text: fallback, modelUsed: false });
      continue;
    }
    try {
      requests += 1;
      const provider = createProviderFromModel(model);
      const reviewer = agent({
        id: 'brickguard-triage',
        name: 'BrickGuard Triage',
        instructions:
          'Write a concise repair brief: plain-language root cause, affected files explicitly present in diagnostics, and what a fix should and should not change. Do not invent paths.',
        model: provider.id,
        tools: [],
      });
      const errors = results
        .filter((result) => group.cells.includes(result.cellId))
        .flatMap((result) => result.errors);
      const output = await runAgent(
        reviewer,
        JSON.stringify({ signature: group.signature, errors }),
        {
          providers: [provider],
          maxModelCalls: budget.maxRequests,
          spendBudget: { maxRunUsd: budget.maxSpendUsd / budget.maxRequests, mode: 'block' },
        },
      );
      const text = typeof output.content === 'string' ? output.content : fallback;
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
      model: provider?.id ?? 'echo',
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

function configuredProvider(): ReturnType<typeof createProviderFromModel> | undefined {
  const model = process.env.OMEGA_MODEL ?? resolveDefaultBuilderModel();
  if (!model) return undefined;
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
  const content = record.content ?? record.output ?? record.result;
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

function coreComparisons(results: CellResult[]) {
  const comparisons = [];
  const byBaseAndCore = new Map<string, CellResult>();
  for (const result of results) {
    const parts = result.cellId.split('/');
    const base = parts.slice(0, 3).join('/');
    const previous = byBaseAndCore.get(base);
    if (previous) comparisons.push(compareCores(previous, result));
    byBaseAndCore.set(base, result);
  }
  return comparisons;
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
  runDir?: string;
  resume?: boolean;
  logger?: RunLogger;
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
  const workflowId = workflowIdentifier(runId, round);
  const roundRunId = `${runId}-round-${round}`;
  const reportPath = path.join(roundDir, 'MORNING_REPORT.md');
  const provider =
    config.modelBudget.maxRequests > 0 && config.modelBudget.maxSpendUsd > 0
      ? configuredProvider()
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
      const result = await buildCell(cell, options.runner, config.cacheRoot);
      cellResults.set(cellId, result);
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
        const bytes = await readFile(result.binPath);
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
      const groups = groupFailures(
        results
          .filter((result) => !result.ok)
          .map((result) => ({ cellId: result.cellId, errors: result.errors })),
      );
      return asJsonValue({ results, ota, groups, handoff: 'builder -> verifier and triager' });
    },
  });
  const fixer: Fixer = {
    async fix(group) {
      return { group, status: 'skipped', detail: 'not implemented yet' };
    },
  };
  const verifier: Verifier = {
    async verify(fix) {
      return { fix, status: 'skipped', detail: 'not implemented yet' };
    },
  };
  const fixTool = tool({
    name: 'night_fixer',
    description: 'Call the Fixer interface and record unimplemented repair work as skipped.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true },
    execute: async () => {
      const groups = groupFailures(
        resultList(cellResults, plan)
          .filter((result) => !result.ok)
          .map((result) => ({ cellId: result.cellId, errors: result.errors })),
      );
      const fixes = await Promise.all(groups.map((group) => fixer.fix(group)));
      return asJsonValue({ fixes, handoff: 'fixer -> verifier' });
    },
  });
  const verifyTool = tool({
    name: 'night_verifier',
    description:
      'Call the Verifier interface and record skipped work without claiming verification.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true, readOnly: true },
    execute: async () => {
      const groups = groupFailures(
        resultList(cellResults, plan)
          .filter((result) => !result.ok)
          .map((result) => ({ cellId: result.cellId, errors: result.errors })),
      );
      const fixes = await Promise.all(groups.map((group) => fixer.fix(group)));
      const verifications = await Promise.all(fixes.map((fix) => verifier.verify(fix)));
      return asJsonValue({ verifications, handoff: 'verifier -> reporter' });
    },
  });
  const triager = agent({
    id: 'night-triager',
    name: 'Night Triage Agent',
    instructions:
      'Summarize the provided failure groups and compiler diagnostics as a cautious repair brief. Cite only supplied paths, preserve unrelated behavior, and do not claim a repair was applied.',
    model: provider?.id ?? 'brickguard-no-configured-model',
    tools: [],
  });
  const reporterTool = tool({
    name: 'night_reporter',
    description: 'Write exactly one evidence-grounded MORNING_REPORT.md for this workflow round.',
    inputSchema: { round: 'number' },
    annotations: { idempotent: true },
    mutating: true,
    execute: async () => {
      const results = resultList(cellResults, plan);
      const groups = groupFailures(
        results
          .filter((result) => !result.ok)
          .map((result) => ({ cellId: result.cellId, errors: result.errors })),
      );
      const ota: Array<{ cellId: string; name: string; status: string; detail: string }> = [];
      for (const result of results) {
        if (!result.binPath) continue;
        const cell = plan.find((candidate) => candidate.id === result.cellId);
        if (!cell) continue;
        const bytes = await readFile(result.binPath);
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
      const comparisons = coreComparisons(results);
      const report = renderReport(results, groups, {
        ota,
        cost: `Budget cap: $${config.modelBudget.maxSpendUsd}; requests: ${config.modelBudget.maxRequests}`,
        retried: comparisons.map(
          (comparison) =>
            `core growth ${comparison.growthBytes ?? 'unknown'} bytes (${comparison.growthPercent ?? 'unknown'}%)`,
        ),
        skipped: groups.map(
          (group) => `Fixer and Verifier: not implemented yet (${group.signature})`,
        ),
        rejected: triageText
          ? [triageText]
          : groups.map(
              (group) =>
                `${group.signature}: ${fallbackBrief(group, results)} (fallback available)`,
            ),
        runtime: `Omega workflow ${roundRunId}`,
        needsHuman: [],
      });
      await writeFile(`${reportPath}.tmp`, report);
      await rename(`${reportPath}.tmp`, reportPath);
      return { reportPath, results: results.length, handoff: 'reporter -> final' };
    },
  });

  const tools = new ToolRegistry();
  for (const definition of [scoutTool, buildTool, otaTool, fixTool, verifyTool, reporterTool])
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
    agentStep('triage', triager, {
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
    }),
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
        if (cellResult) cellResults.set(cellResult.cellId, cellResult);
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
  }
  try {
    const run = saved
      ? await workflowRunner.resume(
          workflow,
          { input: saved.checkpoint.state.input as Record<string, never> },
          { checkpoint: saved.checkpoint },
        )
      : await workflowRunner.run(workflow, { input: asJsonValue({ plan }) });
    if (run.status !== 'succeeded')
      throw new Error(`Omega workflow ${workflow.id} ended ${run.status}`);
    for (const step of run.steps) {
      if (!step.nodeId.startsWith('build:') || !step.output) continue;
      const result = resultFromValue(step.output);
      if (result) cellResults.set(result.cellId, result);
    }
    const results = resultList(cellResults, plan);
    return { round, workflowId, results, reportPath, status: run.status };
  } finally {
    workflowJournals.delete(workflow.id);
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
  await logger.writeHeader(
    {
      omegaCore: '1.9.0',
      omegaSdk: '1.9.0',
      omegaMemory: '1.9.0',
      arduinoCli: 'runtime',
      tirion: 'unknown',
      model: process.env.OMEGA_MODEL ?? resolveDefaultBuilderModel(),
    },
    gitSha,
  );
  const stopHeartbeat = logger.heartbeat(5 * 60_000);
  let round = manifest.round;
  let resume = options.resume ?? false;
  try {
    while (true) {
      await runNightPass({ ...options, runDir, round, resume, logger });
      resume = false;
      if (!options.watch || clock.now() >= manifest.deadline) break;
      await clock.sleep(Math.min(config.pollMinutes * 60_000, manifest.deadline - clock.now()));
      if (clock.now() >= manifest.deadline) break;
      round += 1;
      await saveJsonAtomically(manifestFile, { ...manifest, round });
    }
  } finally {
    stopHeartbeat();
    await logger.writeFooter({ rounds: round, reports: round });
  }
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
