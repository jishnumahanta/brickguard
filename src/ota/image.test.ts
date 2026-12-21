import { describe, expect, it } from 'vitest';
import { parseImage } from './image.js';

const chips = [
  [0, 'ESP32'],
  [2, 'ESP32-S2'],
  [5, 'ESP32-C3'],
  [9, 'ESP32-S3'],
  [12, 'ESP32-C2'],
  [13, 'ESP32-C6'],
  [16, 'ESP32-H2'],
] as const;
function image(chipId: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes[0] = 0xe9;
  bytes[1] = 3;
  bytes[12] = chipId & 0xff;
  bytes[13] = chipId >> 8;
  return bytes;
}

describe('parseImage', () => {
  it.each(chips)('decodes chip id %i (%s)', (chipId, chipName) => {
    expect(parseImage(image(chipId))).toEqual({ valid: true, chipId, chipName, segments: 3 });
  });
  it('keeps unknown chip ids valid but unnamed', () =>
    expect(parseImage(image(99))).toMatchObject({ valid: true, chipId: 99, chipName: null }));
  it('rejects wrong magic', () => {
    const bytes = image(0);
    bytes[0] = 0;
    expect(parseImage(bytes)).toMatchObject({ valid: false, chipId: null });
  });
  it.each([0, 1, 12, 23])('rejects a truncated %i-byte buffer', (size) => {
    expect(parseImage(new Uint8Array(size))).toMatchObject({ valid: false, chipId: null });
  });
  it('keeps segment count when magic is invalid', () =>
    expect(parseImage(new Uint8Array([0, 7]))).toMatchObject({ valid: false, segments: 7 }));
  it('returns null segment count for an empty invalid image', () =>
    expect(parseImage(new Uint8Array())).toMatchObject({ valid: false, segments: null }));
});
