/** Stored DNA: the core marker list, core genotypes and removal. */
import { and, asc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import {
  computeFigures,
  CONSISTENT_BELOW,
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
export const FINGERPRINT_MARKERS = 512;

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

/** Only a list's chromosomes: the first byte per marker of chrom_pos, a fifth of it. */
export async function loadChromosomes(db: Database, listId: string): Promise<Uint8Array> {
  const { chrom_pos, marker_count } = geneticMarkerLists;
  const [list] = await db
    .select({
      chrom: sql`substring(${chrom_pos} from 1 for ${marker_count})`.mapWith(chrom_pos),
    })
    .from(geneticMarkerLists)
    .where(eq(geneticMarkerLists.id, listId));
  return list.chrom;
}

/**
 * The list every dog is compared on: the one with the fewest markers that some
 * dog's DNA is on. Lists nobody uses are ignored, so deleting a bad file also
 * undoes its effect on the others. `replacing` leaves out the dog whose file is
 * about to be replaced.
 */
export async function getCoreList(db: Database, replacing?: string): Promise<CoreList | null> {
  const inUse = db
    .select({ id: dogGenotypes.marker_list_id })
    .from(dogGenotypes)
    .where(replacing ? ne(dogGenotypes.dog_id, replacing) : undefined);
  const [list] = await db
    .select({ id: geneticMarkerLists.id })
    .from(geneticMarkerLists)
    .where(inArray(geneticMarkerLists.id, inUse))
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
    // Longest waiting first; a failure sends a dog to the back of the queue.
    .orderBy(asc(dogGenotypes.updated_at), asc(dogGenotypes.dog_id))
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
        // Parent checks lock the dogs they compare, so none can store a result made
        // from the old core genotypes after the delete below.
        await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, dogId)).for("update");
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
        // Too few markers on the old list may be enough on this one, and the
        // unchanged hashes would otherwise keep the old verdict current.
        await tx
          .delete(parentageChecks)
          .where(
            and(
              eq(parentageChecks.verdict, "insufficient"),
              or(eq(parentageChecks.dog_id, dogId), eq(parentageChecks.parent_id, dogId))
            )
          );
        await tx
          .update(dogGeneticResults)
          .set(resultValues(figures))
          .where(eq(dogGeneticResults.dog_id, dogId));
        rebuilt++;
      });
    } catch (err) {
      console.error(`core rebuild failed for dog ${dogId}`, err);
      await db
        .update(dogGenotypes)
        .set({ updated_at: new Date() })
        .where(eq(dogGenotypes.dog_id, dogId));
    }
  }
  return rebuilt;
}

/** Deletes the files stored for a dog, all of them or all but `keep`. */
export async function deleteDnaFiles(
  env: Pick<Env, "CERTIFICATES_BUCKET">,
  dogId: string,
  keep?: string
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.CERTIFICATES_BUCKET.list({ prefix: dnaPrefix(dogId), cursor });
    const keys = page.objects.map((object) => object.key).filter((key) => key !== keep);
    if (keys.length) await env.CERTIFICATES_BUCKET.delete(keys);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * The other parent's check of each pup carries a trio figure made from this dog's
 * DNA, which goes with it. A check flagged only because of that figure goes too,
 * to be computed again.
 */
async function forgetTrio(
  tx: Database,
  removed: (typeof parentageChecks.$inferSelect)[],
  dogId: string
) {
  for (const check of removed) {
    if (check.parent_id !== dogId || check.trio_pct === null) continue;
    const madeWithIt = and(
      eq(parentageChecks.dog_id, check.dog_id),
      eq(parentageChecks.trio_pct, check.trio_pct)
    );
    await tx
      .delete(parentageChecks)
      .where(
        and(
          madeWithIt,
          eq(parentageChecks.verdict, "unclear"),
          lt(parentageChecks.opposite_pct, CONSISTENT_BELOW)
        )
      );
    await tx.update(parentageChecks).set({ trio_pct: null }).where(madeWithIt);
  }
}

/**
 * Removes a dog's DNA: the rows, then whatever `alsoDelete` does, and the R2
 * objects last, just before the commit. A failure at any step rolls the database
 * back with the files still there, so a refused or failed deletion loses nothing.
 *
 * `alsoDelete` runs while the dog is locked, so what it is told cannot change
 * under it: the dog as it is now, and whether it had DNA. Throwing refuses the
 * deletion.
 */
export async function deleteDogDna(
  env: Pick<Env, "CERTIFICATES_BUCKET">,
  db: Database,
  dogId: string,
  alsoDelete?: (
    tx: Database,
    dog: { owner_id: string | null } | undefined,
    hadDna: boolean
  ) => Promise<void>
): Promise<void> {
  await db.transaction(async (tx) => {
    // Uploads and changes of owner take the same lock.
    const [dog] = await tx
      .select({ owner_id: dogs.owner_id })
      .from(dogs)
      .where(eq(dogs.id, dogId))
      .for("update");

    const checks = await tx
      .delete(parentageChecks)
      .where(or(eq(parentageChecks.dog_id, dogId), eq(parentageChecks.parent_id, dogId)))
      .returning();
    await forgetTrio(tx, checks, dogId);
    // Genotypes before results, the order uploads and rebuilds write them in.
    const removed = await tx
      .delete(dogGenotypes)
      .where(eq(dogGenotypes.dog_id, dogId))
      .returning({ id: dogGenotypes.id });
    await tx.delete(dogGeneticResults).where(eq(dogGeneticResults.dog_id, dogId));
    await alsoDelete?.(tx, dog, removed.length > 0);

    try {
      await deleteDnaFiles(env, dogId);
    } catch (err) {
      console.error(`removing DNA files failed for dog ${dogId}`, err);
      throw new ApiError(
        500,
        "STORAGE_ERROR",
        "The DNA file could not be removed, so nothing was deleted. Try again."
      );
    }
  });
}
