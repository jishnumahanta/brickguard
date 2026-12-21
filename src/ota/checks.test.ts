import { describe, expect, it } from 'vitest';
import { checkOtaSafety, compareCores } from './checks.js';

function image(size: number, chipId = 0): Uint8Array {
  const bytes = new Uint8Array(size);
  if (size >= 24) {
    bytes[0] = 0xe9;
    bytes[12] = chipId;
  }
  return bytes;
}
function checkStatus(
  bytes: Uint8Array,
  board = 'esp32',
  slot = 1000,
  id?: string,
  name = 'fits_ota_slot',
) {
  return checkOtaSafety({ id }, bytes, board, slot).find((check) => check.name === name)?.status;
}

describe('checkOtaSafety', () => {
  it('accepts an image exactly at slot capacity', () =>
    expect(checkStatus(image(1000))).toBe('pass'));
  it('rejects an image one byte over slot capacity', () =>
    expect(checkStatus(image(1001))).toBe('fail'));
  it('warns only above the 85 percent headroom boundary', () => {
    expect(checkStatus(image(850), 'esp32', 1000, undefined, 'slot_headroom')).toBe('pass');
    expect(checkStatus(image(851), 'esp32', 1000, undefined, 'slot_headroom')).toBe('warn');
  });
  it('passes an exact 85 percent headroom boundary', () =>
    expect(checkStatus(image(85), 'esp32', 100, undefined, 'slot_headroom')).toBe('pass'));
  it('fails chip mismatch', () =>
    expect(checkStatus(image(24, 9), 'esp32', 1000, undefined, 'chip_matches_board')).toBe('fail'));
  it('passes matching ESP32-S3 chip id', () =>
    expect(checkStatus(image(24, 9), 'esp32s3', 1000, undefined, 'chip_matches_board')).toBe(
      'pass',
    ));
  it('rejects merged image names as app images', () => {
    expect(checkStatus(image(24), 'esp32', 1000, 'thing.ino.merged.bin', 'app_image')).toBe('fail');
  });
  it.each([0, 23])('reports too-short image of %i bytes without throwing', (size) => {
    const checks = checkOtaSafety({}, image(size), 'esp32', 100);
    expect(checks.find((check) => check.name === 'valid_image_header')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(`${size} bytes`),
    });
  });
});

describe('compareCores', () => {
  const result = (core: string, sketchBytes: number | null) => ({
    cellId: `T/E/esp32/${core}`,
    sketchBytes,
  });
  it('reports positive byte and percentage growth', () =>
    expect(compareCores(result('old', 100), result('new', 125))).toEqual({
      growthBytes: 25,
      growthPercent: 25,
      regression: true,
    }));
  it('does not flag zero or negative growth', () => {
    expect(compareCores(result('old', 100), result('new', 100)).regression).toBe(false);
    expect(compareCores(result('old', 100), result('new', 99)).regression).toBe(false);
  });
  it('reports a 100 percent growth from old size zero', () =>
    expect(compareCores(result('old', 0), result('new', 10)).growthPercent).toBe(100));
  it('reports zero percent growth when both sizes are zero', () =>
    expect(compareCores(result('old', 0), result('new', 0)).growthPercent).toBe(0));
  it('returns null deltas when either size is unavailable', () =>
    expect(compareCores(result('old', null), result('new', 20))).toEqual({
      growthBytes: null,
      growthPercent: null,
      regression: false,
    }));
  it('handles negative growth percentage', () =>
    expect(compareCores(result('old', 100), result('new', 80))).toMatchObject({
      growthPercent: -20,
      regression: false,
    }));
  it('rejects comparisons across different boards', () =>
    expect(() =>
      compareCores(
        { cellId: 'T/E/esp32/old', sketchBytes: 1 },
        { cellId: 'T/E/esp32s3/new', sketchBytes: 2 },
      ),
    ).toThrow('same target'));
});
