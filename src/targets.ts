import { readFile } from 'node:fs/promises';
export interface Target {
  name: string;
  repo: string;
  path: string;
  ref: string;
  examples: string[];
  libraries: string[];
  boards: string[];
  cores: string[];
}
export async function loadTargets(
  file = process.env.BRICKGUARD_TARGETS_FILE ?? 'config/targets.json',
): Promise<Target[]> {
  const value: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(value)) throw new Error('Targets must be an array');
  const names = new Set<string>();
  for (const target of value) {
    if (!target || typeof target.name !== 'string' || target.name.trim() === '') {
      throw new Error('Invalid target configuration: target name is required');
    }
    if (
      typeof target.repo !== 'string' ||
      !/^https:\/\/github\.com\//.test(target.repo) ||
      typeof target.path !== 'string' ||
      target.path.trim() === '' ||
      typeof target.ref !== 'string' ||
      target.ref.trim() === '' ||
      !['examples', 'libraries', 'boards', 'cores'].every(
        (key) =>
          Array.isArray(target[key]) && target[key].every((item) => typeof item === 'string'),
      )
    ) {
      throw new Error('Invalid target configuration: required fields are missing or invalid');
    }
    if (names.has(target.name)) {
      throw new Error(`Invalid target configuration: duplicate target name '${target.name}'`);
    }
    names.add(target.name);
  }
  return value as Target[];
}
