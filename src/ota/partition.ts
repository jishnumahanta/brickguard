const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB;
/** A parsed ESP partition-table entry. */
export interface Partition {
  name: string;
  type: string;
  subtype: string;
  offset: number;
  size: number;
}

function parseSize(value: string): number {
  const match = value.trim().match(/^(0x[\da-f]+|\d+)([kKmM]?)$/);
  if (!match) throw new Error(`Invalid size: ${value}`);
  const raw = match[1]!;
  const amount = /^0x/i.test(raw) ? Number.parseInt(raw.slice(2), 16) : Number(raw);
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' ? BYTES_PER_KIB : suffix === 'm' ? BYTES_PER_MIB : 1;
  return amount * multiplier;
}

/** Parses ESP partition CSV, ignoring blank lines and comments. */
export function parsePartitionCsv(csv: string): Partition[] {
  return csv.split(/\r?\n/).flatMap((rawLine) => {
    const line = rawLine.split('#')[0]!.trim();
    if (!line) return [];
    const columns = line.split(',').map((value) => value.trim());
    if (columns.length < 5) throw new Error(`Invalid partition row: ${line}`);
    return [
      {
        name: columns[0]!,
        type: columns[1]!,
        subtype: columns[2]!,
        offset: parseSize(columns[3]!),
        size: parseSize(columns[4]!),
      },
    ];
  });
}

/** Default smallest OTA app slot size in bytes. */
export const defaultSlotBytes = 1_310_720;
/** A standard dual-OTA partition layout. */
export const defaultPartitionScheme: Partition[] = [
  { name: 'otadata', type: 'data', subtype: 'ota', offset: 0xe000, size: 0x2000 },
  { name: 'app0', type: 'app', subtype: 'ota_0', offset: 0x10000, size: defaultSlotBytes },
  { name: 'app1', type: 'app', subtype: 'ota_1', offset: 0x150000, size: defaultSlotBytes },
];

/** Returns the smallest OTA or factory application slot size. */
export function appSlotBytes(scheme: Partition[] | string = defaultPartitionScheme): number {
  const partitions = typeof scheme === 'string' ? parsePartitionCsv(scheme) : scheme;
  const apps = partitions.filter(
    (partition) => partition.type === 'app' && /^(ota_\d+|factory)$/.test(partition.subtype),
  );
  if (apps.length === 0) throw new Error('No OTA or factory app slots');
  return Math.min(...apps.map((partition) => partition.size));
}
