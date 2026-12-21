const ESP_IMAGE_MAGIC = 0xe9;
const CHIP_ID_OFFSET = 12;
const IMAGE_HEADER_BYTES = 24;
const CHIPS: Readonly<Record<number, string>> = {
  0: 'ESP32',
  2: 'ESP32-S2',
  5: 'ESP32-C3',
  9: 'ESP32-S3',
  12: 'ESP32-C2',
  13: 'ESP32-C6',
  16: 'ESP32-H2',
};

/** Decodes the fixed header fields used to validate an ESP image. */
export function parseImage(bytes: Uint8Array): {
  valid: boolean;
  chipId: number | null;
  chipName: string | null;
  segments: number | null;
} {
  const valid = bytes.length >= IMAGE_HEADER_BYTES && bytes[0] === ESP_IMAGE_MAGIC;
  if (!valid)
    return {
      valid: false,
      chipId: null,
      chipName: null,
      segments: bytes.length > 1 ? bytes[1]! : null,
    };
  const chipId = bytes[CHIP_ID_OFFSET]! | (bytes[CHIP_ID_OFFSET + 1]! << 8);
  return { valid: true, chipId, chipName: CHIPS[chipId] ?? null, segments: bytes[1]! };
}
