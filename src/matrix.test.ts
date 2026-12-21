import { describe, expect, it } from 'vitest';
import { expandMatrix } from './matrix.js';
import type { Target } from './targets.js';

const target: Target = {
  name: 'Demo',
  repo: 'https://github.com/example/demo',
  path: 'work/demo',
  ref: 'main',
  examples: ['examples/One', 'examples/Two'],
  libraries: ['work/lib'],
  boards: ['esp32', 'esp32s3'],
  cores: ['3.3.13', '4.0.0'],
};

describe('expandMatrix', () => {
  it('expands all dimensions of the target', () => expect(expandMatrix([target])).toHaveLength(8));
  it('creates stable identifying fields', () => {
    expect(expandMatrix([target])[0]).toMatchObject({
      target: 'Demo',
      board: 'esp32',
      core: '3.3.13',
      libraries: ['work/lib'],
    });
  });
  it('uses the example basename in cell IDs', () =>
    expect(expandMatrix([target]).map((cell) => cell.id)).toContain('Demo/One/esp32/3.3.13'));
  it('sorts output IDs', () => {
    const ids = expandMatrix([target]).map((cell) => cell.id);
    expect(ids).toEqual([...ids].sort((left, right) => left.localeCompare(right)));
  });
  it('returns no cells for no targets', () => expect(expandMatrix([])).toEqual([]));
  it('returns no cells when any expansion dimension is empty', () =>
    expect(expandMatrix([{ ...target, boards: [] }])).toEqual([]));
  it('preserves sketch paths', () =>
    expect(expandMatrix([target])[0]?.sketch).toBe('work/demo/examples/One'));
  it('preserves the source target library list', () =>
    expect(expandMatrix([target])[0]?.libraries).toBe(target.libraries));
});
