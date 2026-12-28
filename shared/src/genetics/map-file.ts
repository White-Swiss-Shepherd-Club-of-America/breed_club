/**
 * The map file: everything needed to place a dog on a diversity map. It holds no
 * dog IDs, names or genotypes, only a one-way checksum of each founder's data.
 *
 * In the Worker's bundle: keep ml-matrix out of it.
 */
import { z } from "zod";

const finite = z.number().finite();
/** 0th to 100th, never falling. */
const percentiles = z
  .array(finite)
  .length(101)
  .refine((t) => t.every((v, i) => i === 0 || v >= t[i - 1]), "Percentiles must not fall");

const markers = z
  .object({
    names: z.array(z.string().min(1).max(100)).min(1),
    /** One genotype code per marker, 1 to 4: two copies of the counted letter. */
    counted: z.string().regex(/^[1-4]+$/),
    /** The same for the other letter. */
    other: z.string().regex(/^[1-4]+$/),
    means: z.array(finite),
    weights: z.tuple([z.array(finite), z.array(finite), z.array(finite)]),
  })
  .refine(
    (m) =>
      [m.counted, m.other, m.means, ...m.weights].every((a) => a.length === m.names.length) &&
      new Set(m.names).size === m.names.length,
    "Each marker needs one name and one of everything else"
  )
  .refine((m) => [...m.counted].every((c, i) => c !== m.other[i]), "A marker needs two letters");

export const mapFileSchema = z
  .object({
    format: z.literal(1),
    /** The label and version must fit genetic_maps' columns. */
    label: z.string().min(1).max(255),
    version: z.string().min(1).max(50),
    createdAt: z.string().datetime(),
    preliminary: z.boolean(),
    founderCount: z.number().int().positive(),
    varianceShare: z.tuple([finite, finite, finite]),
    /** 9 numbers, row by row. A founder's position, as a row vector, times it. */
    founderMatrix: z.array(finite).length(9),
    markers,
    percentiles: z.object({ froh: percentiles, heterozygosity: percentiles, shared: percentiles }),
    founderHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
  })
  .refine((f) => f.founderHashes.length === f.founderCount, "One checksum per founder");

export type MapFile = z.infer<typeof mapFileSchema>;

/**
 * The 0th to 100th percentiles of some values. The pth lies at rank p/100 * (n - 1)
 * of the ordered values, counting from 0, interpolating linearly between the two
 * values either side.
 */
export function percentileTable(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  return Array.from({ length: 101 }, (_, p) => {
    const rank = (p * (sorted.length - 1)) / 100;
    const below = Math.floor(rank);
    const above = Math.min(below + 1, sorted.length - 1);
    return sorted[below] + (rank - below) * (sorted[above] - sorted[below]);
  });
}

/**
 * Where a value falls in a table of percentiles, 0 to 100: the reverse of
 * percentileTable. A value that fills several percentiles is given the middle of
 * them, and one outside the table is 0 or 100. Both sides are compared at the
 * precision of a database `real`, which is what stored figures come back with.
 */
export function percentileOf(table: number[], value: number): number {
  const v = Math.fround(value);
  const t = table.map(Math.fround);
  const first = t.findIndex((entry) => entry >= v);
  if (first < 0) return 100;
  if (t[first] === v) return (first + t.lastIndexOf(v)) / 2;
  if (first === 0) return 0;
  return first - 1 + (v - t[first - 1]) / (t[first] - t[first - 1]);
}
