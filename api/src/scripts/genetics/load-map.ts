/**
 * Loads a map file, makes it the club's active map and places every dog on it.
 *
 * Usage: DATABASE_URL=... CLUB_SLUG=... tsx src/scripts/genetics/load-map.ts map.json
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import {
  computeFigures,
  mapFileSchema,
  METHOD_VERSION,
  unpack,
  type MapFile,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import {
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMapIndexes,
  geneticMaps,
  geneticMarkerLists,
} from "../../db/schema.js";
import { sha256 } from "../../lib/genetics/check-upload.js";
import { encodeMapIndex, placeDog } from "../../lib/genetics/placement.js";
import { getCoreList, loadLocations, resultValues } from "../../lib/genetics/store.js";
import { asScript } from "./command.js";

/** Stores the file if it is new, and makes it the club's only active map. */
async function activate(tx: Database, clubId: string, file: MapFile) {
  const checksum = await sha256(new TextEncoder().encode(JSON.stringify(file)));
  // Uploads take a share lock on the active row, so they wait here or we wait for them.
  await tx
    .select({ id: geneticMaps.id })
    .from(geneticMaps)
    .where(eq(geneticMaps.club_id, clubId))
    .orderBy(geneticMaps.id)
    .for("no key update");
  const [stored] = await tx
    .select({ id: geneticMaps.id, active: geneticMaps.is_active })
    .from(geneticMaps)
    .where(and(eq(geneticMaps.club_id, clubId), eq(geneticMaps.checksum, checksum)));
  if (stored?.active) return { mapId: stored.id, changed: false };

  await tx
    .update(geneticMaps)
    .set({ is_active: false })
    .where(and(eq(geneticMaps.club_id, clubId), eq(geneticMaps.is_active, true)));
  if (stored) {
    await tx.update(geneticMaps).set({ is_active: true }).where(eq(geneticMaps.id, stored.id));
    return { mapId: stored.id, changed: true };
  }
  const [added] = await tx
    .insert(geneticMaps)
    .values({
      club_id: clubId,
      checksum,
      label: file.label,
      version: file.version,
      is_preliminary: file.preliminary,
      is_active: true,
      founder_count: file.founderCount,
      contents: file,
    })
    .returning({ id: geneticMaps.id });
  return { mapId: added.id, changed: true };
}

/** The map's index for every core list in use, adding those that are missing. */
async function indexes(tx: Database, clubId: string, mapId: string, file: MapFile) {
  const stored = await tx
    .select({ listId: geneticMapIndexes.marker_list_id, data: geneticMapIndexes.data })
    .from(geneticMapIndexes)
    .where(eq(geneticMapIndexes.map_id, mapId));
  const found = new Map(stored.map((i) => [i.listId, i.data]));

  const inUse = await tx
    .selectDistinct({ listId: dogGenotypes.core_list_id })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(eq(dogs.club_id, clubId));
  // The current core list too, so that the next upload is placed.
  const core = await getCoreList(tx);
  const wanted = new Set([...inUse.map((l) => l.listId), ...(core ? [core.id] : [])]);
  const missing = [...wanted].filter((id) => !found.has(id));
  if (!missing.length) return found;

  const lists = await tx
    .select({ id: geneticMarkerLists.id, names: geneticMarkerLists.names })
    .from(geneticMarkerLists)
    .where(inArray(geneticMarkerLists.id, missing));
  for (const list of lists) {
    const data = encodeMapIndex(file, { names: list.names.split("\n") });
    if (!data.length) continue;
    await tx.insert(geneticMapIndexes).values({ map_id: mapId, marker_list_id: list.id, data });
    found.set(list.id, data);
  }
  return found;
}

/**
 * Share-locks the genotypes of the club's dogs until the load commits, which
 * holds off a replaced file or a core rebuild. Returns whose they are.
 *
 * A statement of its own, joining only on dog_id, which never changes. After
 * waiting for another transaction, Postgres rechecks a row against the rows it
 * was first joined to: a join on core_list_id would silently drop a dog whose
 * core list a rebuild had just changed. In dog order, so loads cannot deadlock.
 */
async function lockGenotypes(tx: Database, clubId: string): Promise<string[]> {
  const rows = await tx
    .select({ dogId: dogGenotypes.dog_id })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(eq(dogs.club_id, clubId))
    .orderBy(dogGenotypes.dog_id)
    .for("share", { of: dogGenotypes });
  return rows.map((r) => r.dogId);
}

/**
 * Places the dogs that are not on this map, and brings figures from an older
 * method up to date. Returns how many dogs were given a position.
 */
async function placeDogs(tx: Database, clubId: string, mapId: string, file: MapFile) {
  const locked = await lockGenotypes(tx, clubId);
  // Read only now, in new statements, so as to see what a rebuild we waited for
  // committed: its core lists need indexes, and its dogs have new core genotypes.
  const byList = await indexes(tx, clubId, mapId, file);
  const rows = await tx
    .select({
      dogId: dogGenotypes.dog_id,
      packed: dogGenotypes.core_genotypes,
      listId: dogGenotypes.core_list_id,
      hash: dogGenotypes.genotype_hash,
      count: geneticMarkerLists.marker_count,
      methodVersion: dogGeneticResults.method_version,
    })
    .from(dogGenotypes)
    .innerJoin(dogGeneticResults, eq(dogGeneticResults.dog_id, dogGenotypes.dog_id))
    .innerJoin(geneticMarkerLists, eq(geneticMarkerLists.id, dogGenotypes.core_list_id))
    .where(
      and(
        inArray(dogGenotypes.dog_id, locked),
        or(
          isNull(dogGeneticResults.map_id),
          ne(dogGeneticResults.map_id, mapId),
          ne(dogGeneticResults.method_version, METHOD_VERSION)
        )
      )
    );

  const founders = new Set(file.founderHashes);
  const locations = new Map<string, Awaited<ReturnType<typeof loadLocations>>>();
  let placed = 0;
  for (const row of rows) {
    const codes = unpack(row.packed, row.count);
    const index = byList.get(row.listId);
    const [x, y, z] = index ? placeDog(codes, index, founders.has(row.hash)) : [null, null, null];
    let figures = {};
    if (row.methodVersion !== METHOD_VERSION) {
      let list = locations.get(row.listId);
      if (!list) locations.set(row.listId, (list = await loadLocations(tx, row.listId)));
      figures = resultValues(computeFigures(codes, list.chrom, list.pos));
    }
    // One update per dog: a second would recheck its foreign keys, which locks
    // the dog, and an upload holding that lock is waiting for this load.
    await tx
      .update(dogGeneticResults)
      .set({ ...figures, map_id: index ? mapId : null, x, y, z })
      .where(eq(dogGeneticResults.dog_id, row.dogId));
    if (index) placed++;
  }
  return placed;
}

/**
 * Loading a file again changes nothing, except that dogs still waiting for a
 * position are placed. All in one transaction.
 */
export async function loadMapFile(
  db: Database,
  clubId: string,
  file: MapFile
): Promise<{ changed: boolean; placed: number }> {
  const checked = mapFileSchema.parse(file);
  return db.transaction(async (tx) => {
    const { mapId, changed } = await activate(tx, clubId, checked);
    return { changed, placed: await placeDogs(tx, clubId, mapId, checked) };
  });
}

export async function readMapFile(path: string): Promise<MapFile> {
  return mapFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

asScript(import.meta.url, async ([path, ...rest], { db, clubId, cwd, log }) => {
  if (!path || rest.length) throw new Error("Usage: genetics:load-map -- map.json");
  const { changed, placed } = await loadMapFile(db, clubId, await readMapFile(resolve(cwd, path)));
  log(`${changed ? "Loaded the map" : "That map is already active"}; placed ${placed} dogs.`);
});
