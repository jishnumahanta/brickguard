/** A failed build cell and its diagnostic lines. */
export interface Failure {
  cellId: string;
  errors: string[];
}
/** Cells grouped by normalized first-error signature. */
export interface FailureGroup {
  /** Stable key used only for grouping, worktree naming and retry identity. */
  signature: string;
  /** First compiler diagnostic retained for people reading a report or log. */
  description?: string;
  cells: string[];
}

/** Returns absolute diagnostic paths with a deterministic character scan. */
export function extractAbsolutePaths(error: string): string[] {
  const paths: string[] = [];
  let index = 0;
  while (index < error.length) {
    const end = absolutePathEnd(error, index);
    if (end === undefined) {
      index += 1;
      continue;
    }
    paths.push(error.slice(index, end));
    index = end;
  }
  return paths;
}

function absolutePathEnd(value: string, start: number): number | undefined {
  const startsUnixPath = value[start] === '/';
  const startsWindowsPath =
    start + 2 < value.length &&
    /^[A-Za-z]$/.test(value[start]!) &&
    value[start + 1] === ':' &&
    (value[start + 2] === '\\' || value[start + 2] === '/');
  if (!startsUnixPath && !startsWindowsPath) return undefined;
  let end = start + (startsWindowsPath ? 3 : 1);
  while (end < value.length && !/\s|:/.test(value[end]!)) end += 1;
  return end;
}

/** Removes absolute paths without a backtracking regular expression. */
function replaceAbsolutePaths(error: string): string {
  let output = '';
  let index = 0;
  while (index < error.length) {
    const end = absolutePathEnd(error, index);
    if (end === undefined) output += error[index++];
    else {
      output += '<path>';
      index = end;
    }
  }
  return output;
}

/** Removes machine-specific paths, positions, addresses, and versions from an error. */
export function normalizeError(error: string): string {
  return replaceAbsolutePaths(error)
    .replace(/\b0x[\da-f]+\b/gi, '<hex>')
    .replace(/:\d+(?::\d+)?/g, (position) => (position.includes(':', 1) ? ':<n>:<n>' : ':<n>'))
    .replace(/\b(?:v)?\d+\.\d+(?:\.\d+)?\b/g, '<version>')
    .replace(/\b\d+\b/g, '<n>')
    .trim();
}

/** Replaces a compiler diagnostic path with a path relative to the target checkout. */
export function relativeFailureDescription(error: string, targetRoot?: string): string {
  const description = error.trim();
  if (!targetRoot) return description;
  const position = findPositionColon(description);
  if (position < 0) return description;
  const sourcePath = description.slice(0, position);
  const relativePath = relativePathFromRoot(sourcePath, targetRoot);
  return relativePath ? `${relativePath}${description.slice(position)}` : description;
}

function findPositionColon(value: string): number {
  for (let index = 0; index + 1 < value.length; index += 1) {
    if (value[index] !== ':' || !/\d/.test(value[index + 1]!)) continue;
    if (index === 1 && /^[A-Za-z]$/.test(value[0]!)) continue;
    return index;
  }
  return -1;
}

function relativePathFromRoot(sourcePath: string, targetRoot: string): string | undefined {
  const windowsPath = /^[A-Za-z]:[\\/]/.test(sourcePath);
  const source = windowsPath ? sourcePath.replaceAll('/', '\\\\') : sourcePath;
  const root = windowsPath ? targetRoot.replaceAll('/', '\\\\') : targetRoot;
  if (windowsPath) {
    const normalizedSource = source.toLowerCase();
    const normalizedRoot = root.toLowerCase().replace(/[\\/]$/, '');
    if (!normalizedSource.startsWith(`${normalizedRoot}\\`) && normalizedSource !== normalizedRoot)
      return undefined;
    return source
      .slice(root.length)
      .replace(/^[\\/]+/, '')
      .replaceAll('\\\\', '/');
  }
  const normalizedRoot = root.replace(/[\\/]$/, '');
  if (!source.startsWith(`${normalizedRoot}/`) && source !== normalizedRoot) return undefined;
  return source.slice(normalizedRoot.length).replace(/^\/+/, '');
}

/** Groups failed cells by their normalized first diagnostic. */
export function groupFailures(
  failures: Failure[],
  targetRootForCell: (cellId: string) => string | undefined = () => undefined,
): FailureGroup[] {
  const groups = new Map<string, { cells: string[]; description: string }>();
  for (const failure of failures) {
    const firstError = failure.errors[0] ?? 'Unknown failure';
    const signature = normalizeError(firstError);
    const existing = groups.get(signature);
    groups.set(signature, {
      cells: [...(existing?.cells ?? []), failure.cellId],
      description:
        existing?.description ??
        relativeFailureDescription(firstError, targetRootForCell(failure.cellId)),
    });
  }
  return [...groups]
    .map(([signature, value]) => ({
      signature,
      description: value.description,
      cells: value.cells.sort((left, right) => left.localeCompare(right)),
    }))
    .sort((left, right) => left.signature.localeCompare(right.signature));
}
