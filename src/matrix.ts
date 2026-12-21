import type { Target } from './targets.js';
export interface Cell {
  id: string;
  target: string;
  example: string;
  board: string;
  core: string;
  sketch: string;
  libraries: string[];
}
export function expandMatrix(targets: Target[]): Cell[] {
  return targets
    .flatMap((t) =>
      t.examples.flatMap((e) =>
        t.boards.flatMap((b) =>
          t.cores.map((c) => ({
            id: `${t.name}/${e.split('/').pop()}/${b}/${c}`,
            target: t.name,
            example: e,
            board: b,
            core: c,
            sketch: `${t.path}/${e}`,
            libraries: t.libraries,
          })),
        ),
      ),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
}
