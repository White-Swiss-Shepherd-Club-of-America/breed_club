/** Stored DNA: the core marker list, core genotypes and removal. */
import { and, asc, eq, ne, or } from "drizzle-orm";
import {
  computeFigures,
  decodeChromPos,
  METHOD_VERSION,
  pack,
  reduceCodes,
  unpack,
  type Figures,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import {
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMarkerLists,
  parentageChecks,
} from "../../db/schema.js";
import { ApiError } from "../errors.js";
import type { Env } from "../types.js";

const AUTOSOMES = 38;
const FINGERPRINT_MARKERS = 512;

/**
 * Everything about one dog's DNA lives under this R2 prefix. Pass the id as the
 * database returns it: Postgres also accepts other spellings of a UUID.
 */
export const dnaPrefix = (dogId: string) => `genetics/${dogId}/`;

export interface CoreList {
  id: string;
  chrom: Uint8Array;
  pos: Uint32Array;
}

/** A stored marker list's chromosomes and positions (never its names). */
export async function loadLocations(db: Database, listId: string): Promise<CoreList> {
  const [list] = await db
    .select({ chrom_pos: geneticMarkerLists.chrom_pos })
    .from(geneticMarkerLists)
    .where(eq(geneticMarkerLists.id, listId));
  return { id: listId, ...decodeChromPos(list.chrom_pos) };
}

/** The list every dog is compared on: the stored one with the fewest markers. */
export async function getCoreList(db: Database): Promise<CoreList | null> {
  const [list] = await db
    .select({ id: geneticMarkerLists.id })
    .from(geneticMarkerLists)
    .orderBy(
      asc(geneticMarkerLists.marker_count),
      asc(geneticMarkerLists.created_at),
      asc(geneticMarkerLists.id)
    )
    .limit(1);
  return list ? loadLocations(db, list.id) : null;
}

/** Packed codes of 512 evenly spaced autosomal markers, for spotting duplicates. */
export function makeFingerprint(codes: Uint8Array, chrom: Uint8Array): Uint8Array {
  let autosomal = 0;
  for (let i = 0; i < chrom.length; i++) if (chrom[i] <= AUTOSOMES) autosomal++;

  const sample = new Uint8Array(FINGERPRINT_MARKERS);
  for (let i = 0, seen = 0, k = 0; i < codes.length && k < FINGERPRINT_MARKERS; i++) {
    if (chrom[i] > AUTOSOMES) continue;
    if (seen === Math.floor((k * autosomal) / FINGERPRINT_MARKERS)) sample[k++] = codes[i];
    seen++;
  }
  return pack(sample);
}

export function resultValues(figures: Figures) {
  return {
    call_rate: figures.callRate,
    heterozygosity: figures.heterozygosity,
    froh: figures.froh,
    x_heterozygosity: figures.xHeterozygosity,
    y_call_rate: figures.yCallRate,
    method_version: METHOD_VERSION,
  };
}

/** A dog's core genotypes. The caller decides whether the viewer may have them. */
export async function loadGenotype(
  db: Database,
  dogId: string
): Promise<{ codes: Uint8Array; coreListId: string; hash: string } | null> {
  const [row] = await db
    .select({
      packed: dogGenotypes.core_genotypes,
      coreListId: dogGenotypes.core_list_id,
      hash: dogGenotypes.genotype_hash,
      count: geneticMarkerLists.marker_count,
    })
    .from(dogGenotypes)
    .innerJoin(geneticMarkerLists, eq(geneticMarkerLists.id, dogGenotypes.core_list_id))
    .where(eq(dogGenotypes.dog_id, dogId));
  if (!row) return null;
  return { codes: unpack(row.packed, row.count), coreListId: row.coreListId, hash: row.hash };
}

/**
 * Brings dogs up to date with the current core list: core genotypes, fingerprint
 * and figures. Returns how many were rebuilt.
 */
export async function rebuildCore(
  db: Database,
  clubId: string,
  opts: { limit?: number }
): Promise<number> {
  const core = await getCoreList(db);
  if (!core) return 0;

  const stale = db
    .select({ dogId: dogGenotypes.dog_id })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(and(eq(dogs.club_id, clubId), ne(dogGenotypes.core_list_id, core.id)))
    .$dynamic();
  const ids = await (opts.limit === undefined ? stale : stale.limit(opts.limit));

  const lists = new Map<string, CoreList>();
  let rebuilt = 0;
  for (const { dogId } of ids) {
    try {
      const [row] = await db
        .select({
          genotypes: dogGenotypes.genotypes,
          hash: dogGenotypes.genotype_hash,
          listId: dogGenotypes.marker_list_id,
          count: geneticMarkerLists.marker_count,
        })
        .from(dogGenotypes)
        .innerJoin(geneticMarkerLists, eq(geneticMarkerLists.id, dogGenotypes.marker_list_id))
        .where(eq(dogGenotypes.dog_id, dogId));
      if (!row) continue;

      let from = lists.get(row.listId);
      if (!from) lists.set(row.listId, (from = await loadLocations(db, row.listId)));
      const codes = reduceCodes(unpack(row.genotypes, row.count), from, core);
      const figures = computeFigures(codes, core.chrom, core.pos);

      await db.transaction(async (tx) => {
        // The hash check skips a dog whose file was replaced in the meantime.
        const updated = await tx
          .update(dogGenotypes)
          .set({
            core_list_id: core.id,
            core_genotypes: pack(codes),
            fingerprint: makeFingerprint(codes, core.chrom),
            updated_at: new Date(),
          })
          .where(and(eq(dogGenotypes.dog_id, dogId), eq(dogGenotypes.genotype_hash, row.hash)))
          .returning({ id: dogGenotypes.id });
        if (!updated.length) return;
        await tx
          .update(dogGeneticResults)
          .set(resultValues(figures))
          .where(eq(dogGeneticResults.dog_id, dogId));
        rebuilt++;
      });
    } catch (err) {
      console.error(`core rebuild failed for dog ${dogId}`, err);
    }
  }
  return rebuilt;
}

/**
 * Removes a dog's DNA: every R2 object first, then the rows. If storage fails
 * the rows stay, so no file is ever left that nothing points at.
 *
 * Pass the transaction that deletes the dog, so that the dog stays locked
 * against uploads until it is gone.
 */
export async function deleteDogDna(
  env: Pick<Env, "CERTIFICATES_BUCKET">,
  db: Database,
  dogId: string
): Promise<void> {
  await db.transaction(async (tx) => {
    // Uploads take the same lock, so none can slip in between files and rows.
    await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, dogId)).for("update");

    try {
      let cursor: string | undefined;
      do {
        const page = await env.CERTIFICATES_BUCKET.list({ prefix: dnaPrefix(dogId), cursor });
        const keys = page.objects.map((object) => object.key);
        if (keys.length) await env.CERTIFICATES_BUCKET.delete(keys);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    } catch (err) {
      console.error(`removing DNA files failed for dog ${dogId}`, err);
      throw new ApiError(
        500,
        "STORAGE_ERROR",
        "The DNA file could not be removed, so nothing was deleted. Try again."
      );
    }

    await tx
      .delete(parentageChecks)
      .where(or(eq(parentageChecks.dog_id, dogId), eq(parentageChecks.parent_id, dogId)));
    await tx.delete(dogGeneticResults).where(eq(dogGeneticResults.dog_id, dogId));
    await tx.delete(dogGenotypes).where(eq(dogGenotypes.dog_id, dogId));
  });
}
