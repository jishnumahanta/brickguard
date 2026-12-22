import { mkdir, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
function timestamp(date = new Date()): string {
  const local = new Date(date.getTime() + 330 * 60_000);
  return local.toISOString().replace('Z', '+05:30');
}
export class RunLogger {
  private seq = 0;
  private started = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private constructor(
    private file: string,
    private runId: string,
  ) {}
  static async create(file: string, runId: string): Promise<RunLogger> {
    try {
      await mkdir(path.dirname(file), { recursive: true });
    } catch (error) {
      throw new Error(`Unable to create logger directory for ${file}: ${String(error)}`);
    }
    return new RunLogger(file, runId);
  }
  private async line(event: string, fields: Record<string, unknown> = {}) {
    let handle;
    try {
      handle = await open(this.file, 'a');
      await handle.write(
        JSON.stringify({ ts: timestamp(), runId: this.runId, seq: ++this.seq, event, ...fields }) +
          '\n',
      );
      await handle.sync();
    } catch (error) {
      throw new Error(`Unable to write logger event to ${this.file}: ${String(error)}`);
    } finally {
      await handle?.close();
    }
  }
  async writeHeader(
    toolVersions: Record<string, string> = {},
    gitSha = process.env.GIT_SHA ?? 'unknown',
    fields: Record<string, unknown> = {},
  ) {
    await this.line('header', {
      startTime: timestamp(),
      host: os.hostname(),
      node: process.version,
      nodeVersion: process.version,
      gitSha,
      crewGitCommitSha: gitSha,
      toolVersions,
      failOnAsk: true,
      noHumanInput: true,
      ...fields,
    });
  }
  heartbeat(everyMs: number, fields: () => Record<string, unknown> = () => ({})): () => void {
    this.timer = setInterval(() => {
      void this.line('heartbeat', fields());
    }, everyMs);
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    };
  }
  async stepStarted(stepId: string, fields: Record<string, unknown> = {}) {
    await this.line('step_started', { stepId, ...fields });
  }
  async stepFinished(stepId: string, fields: Record<string, unknown> = {}) {
    await this.line('step_finished', { stepId, ...fields });
  }
  async workflowEvent(event: string, fields: Record<string, unknown> = {}) {
    await this.line('workflow_event', { workflowEvent: event, ...fields });
  }
  async writeFooter(counters: Record<string, number> = {}) {
    if (this.timer) clearInterval(this.timer);
    await this.line('footer', {
      endTime: timestamp(),
      durationMs: Date.now() - this.started,
      counters,
    });
  }
}
