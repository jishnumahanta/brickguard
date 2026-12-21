import { parseImage } from './image.js';

const HEADROOM_WARN_RATIO = 0.85;
const CHIP_BY_BOARD: Readonly<Record<string, number>> = {
  esp32: 0,
  esp32s2: 2,
  esp32c3: 5,
  esp32s3: 9,
  esp32c2: 12,
  esp32c6: 13,
  esp32h2: 16,
};

/** A named result from an OTA safety check. */
export interface Check {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

/** Evaluates an image's slot size, headroom, chip compatibility, and header. */
export function checkOtaSafety(
  cell: { id?: string },
  binBytes: Uint8Array,
  board: string,
  slotBytes: number,
): Check[] {
  const image = parseImage(binBytes);
  const mergedBin = cell.id?.toLowerCase().endsWith('.ino.merged.bin') ?? false;
  const fits = binBytes.length <= slotBytes;
  const match = CHIP_BY_BOARD[board] === image.chipId;
  const checks: Check[] = [
    {
      name: 'app_image',
      status: mergedBin ? 'fail' : 'pass',
      detail: mergedBin ? 'Merged binary is not an OTA app image' : 'Candidate app image',
    },
    {
      name: 'fits_ota_slot',
      status: fits ? 'pass' : 'fail',
      detail: `${binBytes.length} / ${slotBytes} bytes`,
    },
    {
      name: 'slot_headroom',
      status: !fits ? 'fail' : binBytes.length > slotBytes * HEADROOM_WARN_RATIO ? 'warn' : 'pass',
      detail: `${((binBytes.length / slotBytes) * 100).toFixed(1)}% used`,
    },
    {
      name: 'chip_matches_board',
      status: match ? 'pass' : 'fail',
      detail: `${image.chipName ?? 'unknown'} vs ${board}`,
    },
    {
      name: 'valid_image_header',
      status: image.valid ? 'pass' : 'fail',
      detail: image.valid
        ? 'Valid ESP image header'
        : `Invalid ESP image header (${binBytes.length} bytes; need at least 24)`,
    },
  ];
  return checks;
}

/** Compares firmware sizes for the same target, example, and board. */
export function compareCores(
  oldResult: { cellId: string; sketchBytes: number | null },
  newResult: { cellId: string; sketchBytes: number | null },
): { growthBytes: number | null; growthPercent: number | null; regression: boolean } {
  if (
    oldResult.cellId.split('/').slice(0, 3).join('/') !==
    newResult.cellId.split('/').slice(0, 3).join('/')
  ) {
    throw new Error('Results must be for the same target, example, and board');
  }
  const oldBytes = oldResult.sketchBytes;
  const newBytes = newResult.sketchBytes;
  const growthBytes = oldBytes === null || newBytes === null ? null : newBytes - oldBytes;
  const growthPercent =
    growthBytes === null
      ? null
      : oldBytes === null
        ? null
        : oldBytes === 0
          ? growthBytes > 0
            ? 100
            : 0
          : (growthBytes / oldBytes) * 100;
  return { growthBytes, growthPercent, regression: growthBytes !== null && growthBytes > 0 };
}
