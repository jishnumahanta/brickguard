import { describe, expect, it } from 'vitest';
import {
  appSlotBytes,
  defaultPartitionScheme,
  defaultSlotBytes,
  parsePartitionCsv,
} from './partition.js';

describe('parsePartitionCsv', () => {
  it('ignores comments and blank lines', () =>
    expect(parsePartitionCsv('# table\n\napp,app,ota_0,0x10000,1280K # slot\n')).toHaveLength(1));
  it('parses hexadecimal offsets and sizes', () =>
    expect(parsePartitionCsv('a,app,ota_0,0x10000,0x140000')[0]).toMatchObject({
      offset: 65536,
      size: 1310720,
    }));
  it('parses decimal values', () =>
    expect(parsePartitionCsv('a,app,ota_0,65536,1310720')[0]).toMatchObject({
      offset: 65536,
      size: 1310720,
    }));
  it('parses K suffixes', () =>
    expect(parsePartitionCsv('a,app,ota_0,0,1280K')[0]?.size).toBe(1310720));
  it('parses M suffixes', () =>
    expect(parsePartitionCsv('a,app,ota_0,0,2M')[0]?.size).toBe(2097152));
  it('rejects malformed rows', () =>
    expect(() => parsePartitionCsv('too,few')).toThrow('Invalid partition row'));
  it('rejects invalid size values', () =>
    expect(() => parsePartitionCsv('a,app,ota_0,0,1G')).toThrow('Invalid size'));
  it('accepts multiple rows', () =>
    expect(parsePartitionCsv('a,data,nvs,0,1K\nb,app,factory,0x10000,2M')).toHaveLength(2));
});

describe('appSlotBytes', () => {
  it('exposes the default OTA slot size', () => expect(defaultSlotBytes).toBe(1310720));
  it('finds the smallest default OTA app slot', () =>
    expect(appSlotBytes(defaultPartitionScheme)).toBe(1310720));
  it('includes ota_0, ota_1 and factory app slots', () => {
    const csv = 'a,app,ota_0,0,2M\nb,app,ota_1,0,1500K\nc,app,factory,0,1M';
    expect(appSlotBytes(csv)).toBe(1048576);
  });
  it('ignores non-app data and other app subtypes', () =>
    expect(
      appSlotBytes([
        { name: 'n', type: 'data', subtype: 'ota_0', offset: 0, size: 4 },
        { name: 'x', type: 'app', subtype: 'test', offset: 0, size: 5 },
        { name: 'f', type: 'app', subtype: 'factory', offset: 0, size: 9 },
      ]),
    ).toBe(9));
  it('fails clearly when no app slots exist', () =>
    expect(() => appSlotBytes('n,data,nvs,0,1K')).toThrow('No OTA or factory app slots'));
});
