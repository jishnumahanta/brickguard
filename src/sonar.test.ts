import { describe, expect, it } from 'vitest';
import { SonarClient } from './sonar.js';

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('SonarQube Cloud client', () => {
  it('requests a quality gate for the exact project and branch', async () => {
    let requested = '';
    const client = new SonarClient({
      fetch: async (input) => {
        requested = String(input);
        return response({ projectStatus: { status: 'OK', conditions: [] } });
      },
    });
    expect(await client.qualityGate('owner_project', 'main')).toMatchObject({ status: 'OK' });
    expect(requested).toContain('/api/qualitygates/project_status?');
    expect(requested).toContain('projectKey=owner_project');
    expect(requested).toContain('branch=main');
  });

  it('uses the main branch when no branch is supplied', async () => {
    let requested = '';
    const client = new SonarClient({
      fetch: async (input) => {
        requested = String(input);
        return response({ projectStatus: { status: 'ERROR' } });
      },
    });
    await client.qualityGate('owner_project');
    expect(new URL(requested).searchParams.get('branch')).toBe('main');
  });

  it('encodes project keys and branch names as query parameters', async () => {
    let requested = '';
    const client = new SonarClient({
      fetch: async (input) => {
        requested = String(input);
        return response({ projectStatus: { status: 'OK' } });
      },
    });
    await client.qualityGate('owner:project', 'feature/test');
    const url = new URL(requested);
    expect(url.searchParams.get('projectKey')).toBe('owner:project');
    expect(url.searchParams.get('branch')).toBe('feature/test');
  });

  it('authenticates only when a token is configured', async () => {
    let authorization: string | null | undefined;
    const client = new SonarClient({
      token: 'secret-token',
      fetch: async (_input, init) => {
        authorization = new Headers(init?.headers).get('authorization');
        return response({ projectStatus: { status: 'OK' } });
      },
    });
    await client.qualityGate('project');
    expect(authorization).toBe(`Basic ${Buffer.from('secret-token:').toString('base64')}`);
  });

  it('reads SONAR_TOKEN from the environment when no token is supplied', async () => {
    const previous = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = 'environment-token';
    try {
      let authorization: string | null | undefined;
      const client = new SonarClient({
        fetch: async (_input, init) => {
          authorization = new Headers(init?.headers).get('authorization');
          return response({ projectStatus: { status: 'OK' } });
        },
      });
      await client.qualityGate('private');
      expect(authorization).toBe(`Basic ${Buffer.from('environment-token:').toString('base64')}`);
    } finally {
      if (previous === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = previous;
    }
  });

  it('does not add authorization for public project requests', async () => {
    let authorization: string | null | undefined;
    const client = new SonarClient({
      token: '',
      fetch: async (_input, init) => {
        authorization = new Headers(init?.headers).get('authorization');
        return response({ projectStatus: { status: 'OK' } });
      },
    });
    await client.qualityGate('public');
    expect(authorization).toBeNull();
  });

  it('accepts a custom SonarQube base URL without a doubled slash', async () => {
    let requested = '';
    const client = new SonarClient({
      baseUrl: 'https://sonar.example/',
      fetch: async (input) => {
        requested = String(input);
        return response({ projectStatus: { status: 'OK' } });
      },
    });
    await client.qualityGate('project');
    expect(requested.startsWith('https://sonar.example/api/')).toBe(true);
  });

  it('sets a bounded abort signal on Sonar requests', async () => {
    let hasTimeoutSignal = false;
    const client = new SonarClient({
      fetch: async (_input, init) => {
        hasTimeoutSignal = init?.signal instanceof AbortSignal;
        return response({ projectStatus: { status: 'OK' } });
      },
    });
    await client.qualityGate('project');
    expect(hasTimeoutSignal).toBe(true);
  });

  it('rejects failed HTTP responses with endpoint evidence', async () => {
    const client = new SonarClient({ fetch: async () => response({}, 503) });
    await expect(client.qualityGate('project')).rejects.toThrow('503');
  });

  it('rejects a response without a quality-gate status', async () => {
    const client = new SonarClient({ fetch: async () => response({ projectStatus: {} }) });
    await expect(client.qualityGate('project')).rejects.toThrow('no quality-gate status');
  });

  it('requests all open issue states and returns issue records', async () => {
    let requested = '';
    const client = new SonarClient({
      fetch: async (input) => {
        requested = String(input);
        return response({
          paging: { total: 1 },
          issues: [
            {
              key: 'i1',
              rule: 'typescript:S1',
              severity: 'MAJOR',
              message: 'Fix this',
              component: 'project:file.ts',
            },
          ],
        });
      },
    });
    expect(await client.openIssues('project')).toHaveLength(1);
    const url = new URL(requested);
    expect(url.pathname).toBe('/api/issues/search');
    expect(url.searchParams.get('statuses')).toBe('OPEN,CONFIRMED,REOPENED');
    expect(url.searchParams.get('componentKeys')).toBe('project');
  });

  it('paginates issue searches until the reported total is reached', async () => {
    const pages: number[] = [];
    const client = new SonarClient({
      fetch: async (input) => {
        const page = Number(new URL(String(input)).searchParams.get('p'));
        pages.push(page);
        return response({
          paging: { total: 101 },
          issues: Array.from({ length: page === 1 ? 100 : 1 }, (_, index) => ({
            key: `i${page}-${index}`,
            rule: 'rule',
            severity: 'MINOR',
            message: 'Issue',
            component: 'project:file.ts',
          })),
        });
      },
    });
    expect(await client.openIssues('project')).toHaveLength(101);
    expect(pages).toEqual([1, 2]);
  });

  it('drops malformed issue objects instead of inventing evidence', async () => {
    const client = new SonarClient({
      fetch: async () => response({ paging: { total: 2 }, issues: [null, { key: 'i1' }] }),
    });
    expect(await client.openIssues('project')).toEqual([]);
  });

  it('rejects issue responses without an issue array', async () => {
    const client = new SonarClient({ fetch: async () => response({}) });
    await expect(client.openIssues('project')).rejects.toThrow('no issue list');
  });

  it('stops issue pagination when the API omits a total', async () => {
    let calls = 0;
    const client = new SonarClient({
      fetch: async () => {
        calls += 1;
        return response({
          issues: [
            {
              key: 'i1',
              rule: 'rule',
              severity: 'MINOR',
              message: 'Issue',
              component: 'project:file.ts',
            },
          ],
        });
      },
    });
    expect(await client.openIssues('project')).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('returns an empty list when Sonar reports no issues', async () => {
    const client = new SonarClient({
      fetch: async () => response({ paging: { total: 0 }, issues: [] }),
    });
    expect(await client.openIssues('project')).toEqual([]);
  });

  it('combines gate and issues with a fetch timestamp', async () => {
    const client = new SonarClient({
      fetch: async (input) =>
        String(input).includes('/qualitygates/')
          ? response({ projectStatus: { status: 'OK' } })
          : response({ paging: { total: 0 }, issues: [] }),
    });
    const result = await client.projectStatus('project', 'main');
    expect(result).toMatchObject({
      projectKey: 'project',
      branch: 'main',
      gate: { status: 'OK' },
      issues: [],
    });
    expect(Number.isNaN(Date.parse(result.fetchedAt))).toBe(false);
  });
});
