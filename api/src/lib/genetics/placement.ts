/**
 * Placing a dog on a diversity map, cheaply enough for a Worker request.
 *
 * A map and a marker list make an index, stored in genetic_map_indexes: all that
 * placing a dog from that list needs, in binary, so that neither the map file nor
 * the marker names are read during an upload.
 *
 * The index, little-endian: the founder matrix (9 doubles), each axis's scale for
 * missing markers (3 doubles), the number of markers n (4 bytes), then per marker
 * its position in the list (4 bytes), the counted and other codes (1 byte each),
 * the founders' mean (4-byte float) and the three weights (4-byte floats).
 */
import { and, eq, sql } from "drizzle-orm";
import { encodePair, PAIRS, type MapFile, type MarkerList } from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import { geneticMapIndexes, geneticMaps } from "../../db/schema.js";

const HEADER = 12 * 8 + 4;
const RECORD = 4 + 2 + 4 * 4;
/** A list with less than this share of the map's markers cannot place dogs. */
const MIN_AVAILABLE = 0.5;

export type Position = [number, number, number];

/** The index for dogs whose genotypes are on `list`, or nothing if it cannot place them. */
export function encodeMapIndex(file: MapFile, list: Pick<MarkerList, "names">): Uint8Array {
  const { names, counted, other, means, weights } = file.markers;
  const positions = new Map(list.names.map((name, i) => [name, i]));
  const usable = names.map((_, j) => j).filter((j) => positions.has(names[j]));
  if (usable.length < MIN_AVAILABLE * names.length) return new Uint8Array(0);

  const bytes = new Uint8Array(HEADER + usable.length * RECORD);
  const view = new DataView(bytes.buffer);
  file.founderMatrix.forEach((v, i) => view.setFloat64(i * 8, v, true));
  // Missing markers pull a dog toward the center. Make up for it, axis by axis.
  weights.forEach((axis, k) => {
    const total = axis.reduce((sum, w) => sum + w * w, 0);
    const available = usable.reduce((sum, j) => sum + axis[j] * axis[j], 0);
    view.setFloat64(72 + k * 8, available ? total / available : 1, true);
  });
  view.setUint32(96, usable.length, true);
  usable.forEach((j, i) => {
    const at = HEADER + i * RECORD;
    view.setUint32(at, positions.get(names[j])!, true);
    view.setUint8(at + 4, Number(counted[j]));
    view.setUint8(at + 5, Number(other[j]));
    view.setFloat32(at + 6, means[j], true);
    weights.forEach((axis, k) => view.setFloat32(at + 10 + k * 4, axis[j], true));
  });
  return bytes;
}

/** For counted << 4 | other: the code of one of each. */
const MIXED = new Uint8Array(5 * 16);
for (let counted = 1; counted <= 4; counted++) {
  for (let other = 1; other <= 4; other++) {
    MIXED[(counted << 4) | other] = encodePair(PAIRS[counted - 1][0], PAIRS[other - 1][0]);
  }
}

/** `codes` are a dog's genotypes on the marker list the index was made for. */
export function placeDog(codes: Uint8Array, index: Uint8Array, isFounder: boolean): Position {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  const count = view.getUint32(96, true);
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 0, at = HEADER; i < count; i++, at += RECORD) {
    const code = codes[view.getUint32(at, true)];
    const counted = view.getUint8(at + 4);
    const other = view.getUint8(at + 5);
    // Copies of the counted letter. A genotype with any other letter is missing.
    let copies: number;
    if (code === counted) copies = 2;
    else if (code === other) copies = 0;
    else if (code === MIXED[(counted << 4) | other]) copies = 1;
    else continue;
    const value = copies - view.getFloat32(at + 6, true);
    x += value * view.getFloat32(at + 10, true);
    y += value * view.getFloat32(at + 14, true);
    z += value * view.getFloat32(at + 18, true);
  }
  x *= view.getFloat64(72, true);
  y *= view.getFloat64(80, true);
  z *= view.getFloat64(88, true);
  if (!isFounder) return [x, y, z];
  const m = (i: number) => view.getFloat64(i * 8, true);
  return [0, 1, 2].map((c) => x * m(c) + y * m(3 + c) + z * m(6 + c)) as Position;
}

/**
 * The position to store for a dog being uploaded, or null if the club's map has
 * no index for its core list. Call inside a transaction that already holds the
 * dog's lock, before writing its genotypes or results.
 *
 * The share lock on the active map makes a load and this upload take turns, so
 * the upload cannot leave the dog on a map that is being replaced.
 */
export async function placeUpload(
  tx: Database,
  clubId: string,
  dog: { coreListId: string; codes: Uint8Array; hash: string }
) {
  const lockActive = () =>
    tx
      .select({
        id: geneticMaps.id,
        // Without reading the whole file.
        isFounder: sql<boolean>`jsonb_exists(${geneticMaps.contents} -> 'founderHashes', ${dog.hash})`,
      })
      .from(geneticMaps)
      .where(and(eq(geneticMaps.club_id, clubId), eq(geneticMaps.is_active, true)))
      .for("share");
  // A load that swapped maps while we waited leaves the first query with nothing:
  // the old row is no longer active, and only a new query sees the new one.
  let [map] = await lockActive();
  if (!map) [map] = await lockActive();
  if (!map) return null;

  const [index] = await tx
    .select({ data: geneticMapIndexes.data })
    .from(geneticMapIndexes)
    .where(
      and(
        eq(geneticMapIndexes.map_id, map.id),
        eq(geneticMapIndexes.marker_list_id, dog.coreListId)
      )
    );
  if (!index) {
    console.warn(
      "the active map has no index for a dog's markers: run genetics:load-map again, " +
        "or rebuild the map if that does not help"
    );
    return null;
  }
  const [x, y, z] = placeDog(dog.codes, index.data, map.isFounder);
  return { map_id: map.id, x, y, z };
}
