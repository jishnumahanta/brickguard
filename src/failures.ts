/** A failed build cell and its diagnostic lines. */
export interface Failure {
  cellId: string;
  errors: string[];
}
/** Cells grouped by normalized first-error signature. */
export interface FailureGroup {
  signature: string;
  cells: string[];
}

/** Removes machine-specific paths, positions, addresses, and versions from an error. */
export function normalizeError(error: string): string {
  return error
    .replace(/(?:[A-Za-z]:\\|\/)[^\s:]+(?:[\\/][^\s:]*)*/g, '<path>')
    .replace(/\b0x[\da-f]+\b/gi, '<hex>')
    .replace(/:\d+(?::\d+)?/g, (position) => (position.includes(':', 1) ? ':<n>:<n>' : ':<n>'))
    .replace(/\b(?:v)?\d+\.\d+(?:\.\d+)?\b/g, '<version>')
    .replace(/\b\d+\b/g, '<n>')
    .trim();
}

/** Groups failed cells by their normalized first diagnostic. */
export function groupFailures(failures: Failure[]): FailureGroup[] {
  const groups = new Map<string, string[]>();
  for (const failure of failures) {
    const signature = normalizeError(failure.errors[0] ?? 'Unknown failure');
    groups.set(signature, [...(groups.get(signature) ?? []), failure.cellId]);
  }
  return [...groups]
    .map(([signature, cells]) => ({
      signature,
      cells: cells.sort((left, right) => left.localeCompare(right)),
    }))
    .sort((left, right) => left.signature.localeCompare(right.signature));
}
