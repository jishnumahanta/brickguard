import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile, appendFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  agent,
  createProviderFromModel,
  resolveDefaultBuilderModel,
  runAgent,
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
/** Fixer role contract, intentionally skipped until the next project task. */
export interface Fixer {
  fix(group: FailureGroup): Promise<FixResult>;
}
/** Result contract reserved for the future Verifier role. */
export interface VerifyResult {
  fix: FixResult;
  status: 'skipped' | 'verified';
  detail: string;
}
/** Verifier role contract, intentionally skipped until the next project task. */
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

/** Saved, atomically replaced workflow checkpoint. */
interface NightState {
  completed: Record<string, unknown>;
  reports: number;
  round: number;
  activeRound?: number;
}

const realClock: NightClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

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
): Promise<PlannedCell[]> {
  const releases = process.env.BRICKGUARD_SKIP_RELEASES === '1' ? [] : await client.releases();
  const pinned: Array<Target & { cores: string[]; commitSha: string }> = [];
  for (const target of targets) {
    const destination = path.join(workDir, target.name);
    const commitSha = await client.ensureCheckout(target, destination);
    const libraries = target.libraries.map((library) =>
      library === target.path || library.startsWith(`${target.path}/`)
        ? path.join(destination, path.relative(target.path, library))
        : library,
    );
    pinned.push({
      ...target,
      path: destination,
      libraries,
      commitSha,
      cores: [...new Set([...target.cores, ...releases])].sort((left, right) =>
        left.localeCompare(right),
      ),
    });
  }
  return expandMatrix(pinned).map((cell) => ({
    ...cell,
    commitSha: pinned.find((target) => target.name === cell.target)!.commitSha,
  }));
}

async function saveState(file: string, state: NightState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
  await rename(temporary, file);
}

async function loadState(file: string): Promise<NightState> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as NightState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { completed: {}, reports: 0, round: 0 };
    throw error;
  }
}

/** Writes bounded append-only JSON journal events alongside the human-readable night log. */
async function journal(runDir: string, event: Record<string, unknown>): Promise<void> {
  await appendFile(path.join(runDir, 'tool-journal.jsonl'), `${JSON.stringify(event)}\n`);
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
    const errors = results
      .filter((result) => group.cells.includes(result.cellId))
      .flatMap((result) => result.errors);
    const fallback = `Root cause: ${group.signature}. Affected files: ${errors.flatMap((line) => line.match(/(?:[A-Za-z]:\\|\/)[^\s:]+/g) ?? []).join(', ') || 'not identified in compiler output'}. Change only the failing code or configuration; preserve unrelated behavior.`;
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
      const output = await runAgent(
        reviewer,
        JSON.stringify({ signature: group.signature, errors }),
        {
          providers: [provider],
          maxModelCalls: budget.maxRequests,
          spendBudget: {
            maxRunUsd: budget.maxSpendUsd / budget.maxRequests,
            mode: 'block',
          },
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

/** Runs one durable pass. A saved cell key prevents successful cells from being rebuilt on resume. */
export async function runNightPass(options: {
  runId: string;
  config: NightConfig;
  targets?: Target[];
  scoutClient?: ScoutClient;
  runner?: Runner;
  runDir?: string;
  state?: NightState;
  logger?: RunLogger;
}): Promise<{ state: NightState; results: CellResult[]; reportPath: string }> {
  const { runId, config } = options;
  const runDir = options.runDir ?? path.join(config.runsDir, runId);
  const state = options.state ?? (await loadState(path.join(runDir, 'checkpoint.json')));
  await mkdir(runDir, { recursive: true });
  const resumingRound = state.activeRound !== undefined;
  const round = state.activeRound ?? state.round + 1;
  state.activeRound = round;
  const targets = options.targets ?? (await loadTargets());
  const scoutStep = `scout:round-${round}`;
  const savedPlan = state.completed[scoutStep] as PlannedCell[] | undefined;
  let plan: PlannedCell[];
  if (savedPlan) {
    plan = savedPlan;
  } else {
    await options.logger?.stepStarted(scoutStep);
    plan = await scout(targets, options.scoutClient ?? createScoutClient(), config.workDir);
    state.completed[scoutStep] = plan;
    await saveState(path.join(runDir, 'checkpoint.json'), state);
    await options.logger?.stepFinished(scoutStep, { cells: plan.length });
  }
  const results: CellResult[] = [];
  const ota: Array<{ cellId: string; name: string; status: string; detail: string }> = [];
  for (const cell of plan) {
    const stepId = `build:${cell.id}:${cell.commitSha}:${cell.core}`;
    const saved = state.completed[stepId] as CellResult | undefined;
    if (saved && (saved.ok || resumingRound)) {
      results.push(saved);
      if (saved.binPath) {
        const bytes = await readFile(saved.binPath);
        for (const check of checkOtaSafety(
          { id: saved.binPath },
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
      continue;
    }
    await options.logger?.stepStarted(stepId, { cellId: cell.id });
    const result = await buildCell(cell, options.runner, config.cacheRoot);
    results.push(result);
    if (result.ok && result.binPath) {
      const bytes = await readFile(result.binPath);
      for (const check of checkOtaSafety(
        { id: result.binPath },
        bytes,
        cell.board,
        defaultSlotBytes,
      )) {
        ota.push({ cellId: cell.id, name: check.name, status: check.status, detail: check.detail });
      }
    }
    state.completed[stepId] = result;
    await journal(runDir, {
      event: 'build_finished',
      stepId,
      cellId: cell.id,
      exitCode: result.exitCode,
    });
    await saveState(path.join(runDir, 'checkpoint.json'), state);
    await options.logger?.stepFinished(stepId, { cellId: cell.id, exitCode: result.exitCode });
  }
  const comparisons = [];
  const byBaseAndCore = new Map<string, CellResult>();
  for (const result of results) {
    const parts = result.cellId.split('/');
    const base = parts.slice(0, 3).join('/');
    const old = byBaseAndCore.get(base);
    if (old) comparisons.push(compareCores(old, result));
    byBaseAndCore.set(base, result);
  }
  const groups = groupFailures(
    results
      .filter((result) => !result.ok)
      .map((result) => ({ cellId: result.cellId, errors: result.errors })),
  );
  const triageStep = `triage:round-${round}`;
  const savedBriefs = state.completed[triageStep] as RepairBrief[] | undefined;
  let briefs: RepairBrief[];
  if (savedBriefs) {
    briefs = savedBriefs;
  } else {
    await options.logger?.stepStarted(triageStep, { groups: groups.length });
    briefs = await triage(groups, results, config.modelBudget);
    state.completed[triageStep] = briefs;
    await saveState(path.join(runDir, 'checkpoint.json'), state);
    await options.logger?.stepFinished(triageStep, { groups: groups.length, exitCode: 0 });
    await journal(runDir, {
      event: 'triage_finished',
      briefs: briefs.map(({ group, text, modelUsed }) => ({ group, text, modelUsed })),
    });
  }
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
  await options.logger?.stepStarted(`fixer:round-${state.round}`);
  const fixerResults = await Promise.all(groups.map((group) => fixer.fix(group)));
  await options.logger?.stepFinished(`fixer:round-${state.round}`, {
    skipped: fixerResults.length,
  });
  await options.logger?.stepStarted(`verifier:round-${state.round}`);
  const verifyResults = await Promise.all(fixerResults.map((fix) => verifier.verify(fix)));
  await options.logger?.stepFinished(`verifier:round-${state.round}`, {
    skipped: verifyResults.length,
  });
  const report = renderReport(results, groups, {
    ota,
    cost: `Budget cap: $${config.modelBudget.maxSpendUsd}; requests: ${config.modelBudget.maxRequests}`,
    retried: comparisons.map(
      (comparison) =>
        `core growth ${comparison.growthBytes ?? 'unknown'} bytes (${comparison.growthPercent ?? 'unknown'}%)`,
    ),
    skipped: [
      ...fixerResults.map((item) => `Fixer: ${item.detail}`),
      ...verifyResults.map((item) => `Verifier: ${item.detail}`),
    ],
    rejected: briefs.map(
      (brief) =>
        `${brief.group.signature}: ${brief.text}${brief.modelUsed ? '' : ' (modelUsed: false)'}`,
    ),
    runtime: `${state.round} round(s)`,
    needsHuman: [],
  });
  const reportPath = path.join(runDir, 'MORNING_REPORT.md');
  const reporterStep = `reporter:round-${state.round}`;
  await options.logger?.stepStarted(reporterStep);
  if (state.reports === 0) {
    await writeFile(reportPath, report);
    state.reports = 1;
  } else {
    await writeFile(reportPath, report);
  }
  state.round = round;
  delete state.activeRound;
  await saveState(path.join(runDir, 'checkpoint.json'), state);
  await options.logger?.stepFinished(reporterStep, { exitCode: 0 });
  return { state, results, reportPath };
}

/** Runs once or watches until the requested duration, emitting a five-minute heartbeat. */
export async function runNight(options: {
  runId: string;
  config: NightConfig;
  watch?: boolean;
  targets?: Target[];
  scoutClient?: ScoutClient;
  runner?: Runner;
  clock?: NightClock;
}): Promise<void> {
  const { runId, config } = options;
  const runDir = path.join(config.runsDir, runId);
  await mkdir(runDir, { recursive: true });
  const state = await loadState(path.join(runDir, 'checkpoint.json'));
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
  const clock = options.clock ?? realClock;
  const started = clock.now();
  try {
    do {
      await runNightPass({ ...options, runDir, state, logger });
      if (!options.watch || clock.now() - started >= config.hours * 60 * 60_000) break;
      await clock.sleep(
        Math.min(
          config.pollMinutes * 60_000,
          Math.max(0, config.hours * 60 * 60_000 - (clock.now() - started)),
        ),
      );
    } while (clock.now() - started < config.hours * 60 * 60_000);
  } finally {
    stopHeartbeat();
    await logger.writeFooter({ rounds: state.round, reports: state.reports });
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
