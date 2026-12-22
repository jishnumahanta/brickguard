import { describe, expect, it } from 'vitest';
import { renderReport, renderReportHtml } from './report.js';
import type { CellResult } from './arduino.js';

const passing: CellResult = {
  cellId: 'T/Demo/esp32/4.0.0',
  ok: true,
  exitCode: 0,
  durationMs: 1,
  errors: [],
  sketchBytes: 100,
  maxBytes: 1000,
  buildDir: '/tmp/build',
  binPath: '/tmp/build/Demo.ino.bin',
};
const failing: CellResult = {
  ...passing,
  cellId: 'T/Demo/esp32s3/4.0.0',
  ok: false,
  exitCode: 1,
  errors: ['bad'],
};

describe('renderReport', () => {
  it('includes build matrix pass and fail cells', () => {
    const report = renderReport([passing, failing]);
    expect(report).toContain('| T/Demo | 4.0.0 | esp32 | PASS |');
    expect(report).toContain('| T/Demo | 4.0.0 | esp32s3 | FAIL |');
  });
  it('renders OTA table records', () =>
    expect(
      renderReport([], [], { ota: [{ cellId: 'x', name: 'fit', status: 'pass', detail: 'ok' }] }),
    ).toContain('| x | fit | pass | ok |'));
  it('renders failure groups or the no-failure fallback', () => {
    expect(renderReport([], [{ signature: 'missing header', cells: ['x', 'y'] }])).toContain(
      '- missing header: x, y',
    );
    expect(renderReport([])).toContain('- None recorded.');
    expect(
      renderReport(
        [],
        [{ signature: "<path>:<n>:<n>: error: 'VSPI_HOST' was not declared", cells: ['x'] }],
      ),
    ).toContain("- error: 'VSPI_HOST' was not declared: x");
  });
  it('includes needs-human entries', () =>
    expect(renderReport([], [], { needsHuman: ['Review security settings'] })).toContain(
      '- [ ] Review security settings',
    ));
  it('includes explicit skipped and retried sections', () => {
    const report = renderReport([], [], { skipped: ['manual'], retried: ['network disabled'] });
    expect(report).toContain('## Things that went wrong');
    expect(report).toContain('- Skipped check: manual');
    expect(report).toContain('- Retry: network disabled');
  });
  it('renders accepted/rejected fixes and cost/runtime', () => {
    const report = renderReport([], [], {
      accepted: ['A'],
      rejected: ['B'],
      cost: '$0',
      runtime: '1s',
    });
    expect(report).toContain('**ACCEPTED.** A');
    expect(report).toContain('**REJECTED.** B');
    expect(report).toContain('Cost: $0');
    expect(report).toContain('Runtime: 1s');
  });

  it('computes a no-ship verdict from failed matrix facts and verified repairs', () => {
    const report = renderReport([passing, failing], [], {
      accepted: ['Verified fix'],
      rejected: ['Needs review'],
    });
    expect(report.split('\n')[0]).toBe(
      'Safe to ship on core 4.0.0: NO. 1 of 2 cells fail; 1 fix verified, 1 needs you.',
    );
  });

  it('calls out the safe-to-ship verdict when every matrix cell passes', () => {
    expect(renderReport([passing]).split('\n')[0]).toContain(
      'Safe to ship on core 4.0.0: YES. 0 of 1 cells fail',
    );
  });

  it('shows image growth with cell-level evidence', () => {
    const report = renderReport([passing], [], {
      coreGrowth: [{ cellId: passing.cellId, growthBytes: 25, growthPercent: 25 }],
    });
    expect(report).toContain('25 B (25.0%)');
  });

  it('includes named checks, session, token usage and proof paths for fixes', () => {
    const report = renderReport([], [], {
      fixes: [
        {
          signature: 'missing symbol',
          status: 'accepted',
          detail: 'verified',
          sessionId: 'session-1',
          tokenUsage: 'total_tokens=10',
          branch: 'brickguard/fix-a1b2c3d4',
          proofPath: 'runs/x/proof.json',
          patchPath: 'runs/x/fix.patch',
          checks: [{ name: 'new_core_build', status: 'pass', evidence: 'clean' }],
        },
      ],
    });
    expect(report).toContain('new_core_build: pass (clean)');
    expect(report).toContain('session-1');
    expect(report).toContain('total_tokens=10');
    expect(report).toContain('runs/x/fix.patch');
  });

  it('includes Sonar gate link and open issues rather than implying a pass', () => {
    const report = renderReport([], [], {
      sonar: {
        projectKey: 'project',
        branch: 'main',
        gateStatus: 'ERROR',
        issueCount: 1,
        url: 'https://sonarcloud.io/summary/overall?id=project',
        issues: [
          { key: 'i1', rule: 'typescript:S1', severity: 'MAJOR', message: 'Fix unsafe input' },
        ],
      },
    });
    expect(report).toContain('[project (main): ERROR; 1 open issue(s)]');
    expect(report).toContain('typescript:S1');
    expect(report).toContain('Fix unsafe input');
  });

  it('states explicitly that an unavailable Sonar gate is not a pass', () => {
    expect(
      renderReport([], [], {
        sonar: {
          projectKey: 'project',
          branch: 'main',
          gateStatus: 'unavailable',
          issueCount: 0,
          url: 'https://sonarcloud.io/summary/overall',
          error: 'network unavailable',
        },
      }),
    ).toContain('No pass is claimed');
  });

  it('renders standalone mobile-friendly HTML with inline CSS only', () => {
    const html = renderReportHtml(renderReport([passing]));
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain('<style>');
    expect(html).toContain('<table>');
    expect(html).not.toContain('<script');
  });

  it('escapes report content before converting it to HTML', () => {
    const html = renderReportHtml(
      renderReport([], [], { events: ['<img src=x onerror=alert(1)>'] }),
    );
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
  });

  it('reports unmeasured Omega cost and unknown subscription coverage honestly', () => {
    const report = renderReport([], [], {
      cost: {
        tirionUsd: null,
        omegaUsd: null,
        subscriptionCovered: null,
        modelUsage: 'Omega model calls: 0 (token counts not reported by Omega)',
      },
    });
    expect(report).toContain('Omega cost not measured by Omega');
    expect(report).toContain('subscription-covered: unknown');
    expect(report).toContain('Omega model calls: 0 (token counts not reported by Omega)');
  });

  it('renders local runtime and model-cost details', () => {
    const report = renderReport([], [], {
      cost: {
        tirionUsd: 0.25,
        omegaUsd: 0.1,
        subscriptionCovered: true,
        modelUsage: 'total_tokens=120',
      },
      runtime: { startedAt: 'start', endedAt: 'end', rounds: 4, heartbeats: 2 },
    });
    expect(report).toContain('$0.2500');
    expect(report).toContain('subscription-covered: yes');
    expect(report).toContain('4 round(s); 2 heartbeats');
  });

  it('shows a relative compiler diagnostic and affected cells while grouping stays internal', () => {
    const report = renderReport(
      [],
      [
        {
          signature: '<path>:<n>:<n>: error: <n>',
          description:
            "Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?",
          cells: ['Repo/TFT/esp32/4.0.0', 'Repo/TFT/esp32s3/4.0.0'],
        },
      ],
    );
    expect(report).toContain("Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST'");
    expect(report).toContain('Repo/TFT/esp32/4.0.0, Repo/TFT/esp32s3/4.0.0');
    expect(report).not.toContain('a source file:a position');
  });

  it('renders hostile 50,000-character Markdown in linear time', () => {
    const hostile = '-'.repeat(50_000);
    const started = performance.now();
    const html = renderReportHtml(`| value |\n|${hostile}|\n| ${hostile} |`);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(html).toContain('<table>');
  });

  it('renders a hostile heading without super-linear backtracking', () => {
    const hostile = `#${' '.repeat(50_000)}heading`;
    const started = performance.now();
    const html = renderReportHtml(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(html).toContain('<h1>heading</h1>');
  });

  it('does not print raw JSON objects into the Markdown report', () => {
    const report = renderReport([], [], { events: ['Round ran cleanly'] });
    expect(report).not.toContain('{"');
    expect(report).toContain('Round ran cleanly');
  });
});
