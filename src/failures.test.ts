import { describe, expect, it } from 'vitest';
import {
  groupFailures,
  normalizeError,
  relativeFailureDescription,
  type Failure,
} from './failures.js';

describe('normalizeError', () => {
  it('normalizes unix absolute paths', () =>
    expect(normalizeError('/tmp/build/file.c:9:2: error')).toBe('<path>:<n>:<n>: error'));
  it('normalizes windows absolute paths', () =>
    expect(normalizeError('C:\\build\\file.c:9: error')).toContain('<path>'));
  it('normalizes line and column positions', () =>
    expect(normalizeError('source.c:40:36: error')).toContain(':<n>:<n>'));
  it('normalizes hexadecimal addresses', () =>
    expect(normalizeError('address 0xdeadbeef')).toContain('<hex>'));
  it('normalizes versions', () =>
    expect(normalizeError('core 4.0.0 compiler 13.2')).toContain('<version>'));
  it('normalizes numeric diagnostic values', () =>
    expect(normalizeError('error 123')).toBe('error <n>'));
  it('trims surrounding whitespace', () => expect(normalizeError('  invalid  ')).toBe('invalid'));
  it('normalizes a hostile 50,000-character path without backtracking', () => {
    const hostile = `/${'a'.repeat(50_000)}:40:36: error`;
    const started = performance.now();
    expect(normalizeError(hostile)).toBe('<path>:<n>:<n>: error');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
  it('keeps compiler spelling while making a target path relative', () => {
    expect(
      relativeFailureDescription(
        "/tmp/repo/Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST' missing",
        '/tmp/repo',
      ),
    ).toBe("Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST' missing");
  });
});

describe('groupFailures', () => {
  it('groups same root cause across ESP32 and ESP32-S3', () => {
    const groups = groupFailures([
      { cellId: 'A/D/esp32/4.0', errors: ["/tmp/a/file.c:40:36: error: 'VSPI_HOST' missing"] },
      { cellId: 'A/D/esp32s3/4.0', errors: ["/tmp/b/file.c:40:36: error: 'VSPI_HOST' missing"] },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.cells).toEqual(['A/D/esp32/4.0', 'A/D/esp32s3/4.0']);
  });
  it('groups the same cause across two core versions', () => {
    const groups = groupFailures([
      { cellId: 'A/D/esp32/3.3.13', errors: ['core 3.3.13 error at 0x1234'] },
      { cellId: 'A/D/esp32/4.0.0', errors: ['core 4.0.0 error at 0xbeef'] },
    ]);
    expect(groups).toHaveLength(1);
  });
  it('keeps different causes separate', () => {
    expect(
      groupFailures([
        { cellId: 'a', errors: ['bad alpha'] },
        { cellId: 'b', errors: ['bad beta'] },
      ]),
    ).toHaveLength(2);
  });
  it('uses a stable fallback for empty errors', () =>
    expect(groupFailures([{ cellId: 'a', errors: [] }])[0]?.signature).toBe('Unknown failure'));
  it('sorts group signatures and cell ids', () => {
    const groups = groupFailures([
      { cellId: 'z', errors: ['z'] },
      { cellId: 'b', errors: ['a'] },
      { cellId: 'a', errors: ['z'] },
    ]);
    expect(groups.map((group) => group.signature)).toEqual(['a', 'z']);
    expect(groups[1]?.cells).toEqual(['a', 'z']);
  });
});

const sample: Failure = { cellId: 'id', errors: ['error'] };
void sample;
