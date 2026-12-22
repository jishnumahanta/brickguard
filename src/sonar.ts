/** Minimal public SonarQube Cloud Web API client used by BrickGuard reports. */
export interface SonarGateStatus {
  status: string;
  conditions?: Array<{ status?: string; metricKey?: string; actualValue?: string }>;
}

/** A single open SonarQube issue returned by the issues search API. */
export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  message: string;
  component: string;
  line?: number;
}

/** Gate and open-issue evidence for one project branch. */
export interface SonarProjectStatus {
  projectKey: string;
  branch: string;
  gate: SonarGateStatus;
  issues: SonarIssue[];
  fetchedAt: string;
}

type SonarFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Options for an injectable SonarQube Cloud client. */
export interface SonarClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: SonarFetch;
}

/** Fetches public SonarQube Cloud project gates and open issues. */
export class SonarClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetcher: SonarFetch;

  /** Creates a client; public projects need no token. */
  constructor(options: SonarClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
    this.token = options.token ?? process.env.SONAR_TOKEN;
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  /** Reads one branch's quality-gate status. */
  async qualityGate(projectKey: string, branch = 'main'): Promise<SonarGateStatus> {
    const url = this.endpoint('/api/qualitygates/project_status');
    url.searchParams.set('projectKey', projectKey);
    url.searchParams.set('branch', branch);
    const value = await this.getJson(url);
    const status = (value as { projectStatus?: { status?: unknown } }).projectStatus;
    if (!status || typeof status.status !== 'string') {
      throw new Error(`SonarQube returned no quality-gate status for ${projectKey}@${branch}`);
    }
    return status as SonarGateStatus;
  }

  /** Reads all currently open issues for a project, paging through API results. */
  async openIssues(projectKey: string, branch = 'main'): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    const pageSize = 100;
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (issues.length < total) {
      const url = this.endpoint('/api/issues/search');
      url.searchParams.set('componentKeys', projectKey);
      url.searchParams.set('branch', branch);
      url.searchParams.set('statuses', 'OPEN,CONFIRMED,REOPENED');
      url.searchParams.set('ps', String(pageSize));
      url.searchParams.set('p', String(page));
      const value = (await this.getJson(url)) as {
        issues?: unknown;
        paging?: { total?: unknown };
      };
      if (!Array.isArray(value.issues))
        throw new Error(`SonarQube returned no issue list for ${projectKey}`);
      const received = value.issues.filter((issue): issue is SonarIssue => isSonarIssue(issue));
      issues.push(...received);
      const reportedTotal = value.paging?.total;
      total =
        typeof reportedTotal === 'number' && Number.isFinite(reportedTotal)
          ? reportedTotal
          : issues.length;
      if (received.length === 0 || page >= 100) break;
      page += 1;
    }
    return issues;
  }

  /** Reads gate and issues together into a timestamped report record. */
  async projectStatus(projectKey: string, branch = 'main'): Promise<SonarProjectStatus> {
    const [gate, issues] = await Promise.all([
      this.qualityGate(projectKey, branch),
      this.openIssues(projectKey, branch),
    ]);
    return { projectKey, branch, gate, issues, fetchedAt: new Date().toISOString() };
  }

  private endpoint(endpoint: string): URL {
    return new URL(endpoint, `${this.baseUrl}/`);
  }

  private async getJson(url: URL): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token)
      headers.authorization = `Basic ${Buffer.from(`${this.token}:`).toString('base64')}`;
    const response = await this.fetcher(url, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(`SonarQube request failed: ${response.status} ${url.pathname}`);
    return response.json() as Promise<unknown>;
  }
}

function isSonarIssue(value: unknown): value is SonarIssue {
  if (!value || typeof value !== 'object') return false;
  const issue = value as Partial<SonarIssue>;
  return (
    typeof issue.key === 'string' &&
    typeof issue.rule === 'string' &&
    typeof issue.severity === 'string' &&
    typeof issue.message === 'string' &&
    typeof issue.component === 'string'
  );
}
