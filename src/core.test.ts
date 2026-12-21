import { describe, it, expect } from 'vitest';
import { parsePartitionCsv, appSlotBytes, defaultPartitionScheme } from './ota/partition.js';
import { parseImage } from './ota/image.js';
import { checkOtaSafety } from './ota/checks.js';
import { expandMatrix } from './matrix.js';
import { groupFailures, normalizeError } from './failures.js';
import { parseSizeLine } from './arduino.js';
import { renderReport } from './report.js';
import type { Target } from './targets.js';
describe('core modules', () => {
  it('parses partitions and default OTA slot', () => {
    expect(parsePartitionCsv('app0, app, ota_0, 0x10000, 0x140000')[0]?.size).toBe(1310720);
    expect(appSlotBytes(defaultPartitionScheme)).toBe(1310720);
  });
  it('parses all chip IDs and validates image', () => {
    for (const [id, name] of [
      [0, 'ESP32'],
      [2, 'ESP32-S2'],
      [5, 'ESP32-C3'],
      [9, 'ESP32-S3'],
      [12, 'ESP32-C2'],
      [13, 'ESP32-C6'],
      [16, 'ESP32-H2'],
    ] as const) {
      const b = new Uint8Array(24);
      b[0] = 0xe9;
      b[1] = 3;
      b[12] = id & 255;
      b[13] = id >> 8;
      expect(parseImage(b)).toMatchObject({ valid: true, chipId: id, chipName: name, segments: 3 });
    }
  });
  it('checks size and headroom', () => {
    const b = new Uint8Array(900);
    b[0] = 0xe9;
    expect(checkOtaSafety({}, b, 'esp32c3', 1000).map((x) => x.status)).toEqual([
      'pass',
      'pass',
      'warn',
      'fail',
      'pass',
    ]);
  });
  it('expands stable matrix IDs', () => {
    const t = {
      name: 'T',
      repo: 'https://github.com/a/b',
      path: 'work/T',
      ref: 'main',
      examples: ['examples/E'],
      libraries: [],
      boards: ['esp32'],
      cores: ['4.0.0', '3.3.13'],
    } satisfies Target;
    const cells = expandMatrix([t]);
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.id)).toContain('T/E/esp32/4.0.0');
  });
  it('normalizes and groups failures', () => {
    expect(normalizeError('/tmp/work/a.ts:12:3 error')).toBe('<path>:<n>:<n> error');
    expect(
      groupFailures([
        { cellId: 'a', errors: ['bad'] },
        { cellId: 'b', errors: ['bad'] },
      ])[0]?.cells,
    ).toEqual(['a', 'b']);
  });
  it('parses Arduino size output', () => {
    expect(
      parseSizeLine(
        'Sketch uses 123 bytes (1.2%) of program storage space. Maximum is 9999 bytes.',
      ),
    ).toEqual({ sketchBytes: 123, maxBytes: 9999 });
  });
  it('renders a concise report', () => {
    expect(renderReport([])).toContain('# Is my firmware safe to ship on core 4.0.0?');
  });
});
