import { describe, expect, it } from 'vitest';
import { renderReport } from './report.js';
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
  });
  it('includes needs-human entries', () =>
    expect(renderReport([], [], { needsHuman: ['Review security settings'] })).toContain(
      '- Review security settings',
    ));
  it('includes explicit skipped and retried sections', () => {
    const report = renderReport([], [], { skipped: ['manual'], retried: ['network disabled'] });
    expect(report).toContain('## Skipped or retried');
    expect(report).toContain('- Skipped: manual');
    expect(report).toContain('- Retried: network disabled');
  });
  it('renders accepted/rejected fixes and cost/runtime', () => {
    const report = renderReport([], [], {
      accepted: ['A'],
      rejected: ['B'],
      cost: '$0',
      runtime: '1s',
    });
    expect(report).toContain('Accepted: A');
    expect(report).toContain('Rejected: B');
    expect(report).toContain('Cost: $0');
    expect(report).toContain('Runtime: 1s');
  });
});
