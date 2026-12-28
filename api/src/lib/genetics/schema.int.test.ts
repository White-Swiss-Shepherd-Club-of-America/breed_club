import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMaps,
  geneticMarkerLists,
  parentageChecks,
} from "../../db/schema.js";
import { closeTestDb, withClub, withRollback, type TestTx } from "../../test/db.js";
import { hasDb } from "../../test/setup.js";

const BYTES = [0, 255, 16];

/** A parent and a child with DNA, figures and a parent check. */
async function seed(tx: TestTx) {
  const { clubAId, memberAId } = await withClub(tx);
  const [parent, child] = await tx
    .insert(dogs)
    .values([
      { club_id: clubAId, registered_name: "Synthetic Parent" },
      { club_id: clubAId, registered_name: "Synthetic Child" },
    ])
    .returning({ id: dogs.id });
  const bytes = Uint8Array.from(BYTES);
  const [list] = await tx
    .insert(geneticMarkerLists)
    .values({
      lab: "embark",
      checksum: `test-${child.id}`,
      marker_count: 12,
      chrom_pos: bytes,
      names: "a\nb",
    })
    .returning({ id: geneticMarkerLists.id });
  await tx.insert(dogGenotypes).values({
    dog_id: child.id,
    marker_list_id: list.id,
    genotypes: bytes,
    genotype_hash: "h1",
    core_list_id: list.id,
    core_genotypes: bytes,
    fingerprint: bytes,
    original_key: "k",
    original_hash: "o",
    uploaded_by: memberAId,
    consented_by: memberAId,
    consented_at: new Date(),
    consent_version: "v",
  });
  await tx.insert(dogGeneticResults).values({
    dog_id: child.id,
    call_rate: 1,
    heterozygosity: 0.25,
    froh: 0.5,
    method_version: 1,
  });
  await tx.insert(parentageChecks).values({
    dog_id: child.id,
    parent_id: parent.id,
    role: "sire",
    dog_hash: "h1",
    parent_hash: "h2",
    compared: 12,
    opposite_pct: 0,
    verdict: "insufficient",
  });
  return { clubId: clubAId, childId: child.id, parentId: parent.id, listId: list.id };
}

const rows = async (tx: TestTx, childId: string) => ({
  genotypes: await tx.select().from(dogGenotypes).where(eq(dogGenotypes.dog_id, childId)),
  results: await tx.select().from(dogGeneticResults).where(eq(dogGeneticResults.dog_id, childId)),
  checks: await tx.select().from(parentageChecks).where(eq(parentageChecks.dog_id, childId)),
});

describe.skipIf(!hasDb)("genetics tables", () => {
  afterAll(closeTestDb);

  it("returns stored bytes unchanged, also through a relational query", async () => {
    await withRollback(async (tx) => {
      const { childId } = await seed(tx);
      const expected = Uint8Array.from(BYTES);

      const [row] = (await rows(tx, childId)).genotypes;
      expect(row.genotypes).toStrictEqual(expected);
      expect(row.core_genotypes).toStrictEqual(expected);
      expect(row.fingerprint).toStrictEqual(expected);
      expect(row.research_consent).toBe(false);

      const nested = await tx.query.dogs.findFirst({
        where: eq(dogs.id, childId),
        with: { genotype: { with: { markerList: true } } },
      });
      expect(nested?.genotype?.genotypes).toStrictEqual(expected);
      expect(nested?.genotype?.markerList.chrom_pos).toStrictEqual(expected);
    });
  });

  it("removes a dog's genotypes, results and checks with the dog", async () => {
    await withRollback(async (tx) => {
      const { childId } = await seed(tx);
      await tx.delete(dogs).where(eq(dogs.id, childId));
      expect(await rows(tx, childId)).toEqual({ genotypes: [], results: [], checks: [] });
    });
  });

  it("removes a check when the parent is deleted, and keeps the child's DNA", async () => {
    await withRollback(async (tx) => {
      const { childId, parentId } = await seed(tx);
      await tx.delete(dogs).where(eq(dogs.id, parentId));
      const left = await rows(tx, childId);
      expect(left.checks).toEqual([]);
      expect(left.genotypes).toHaveLength(1);
      expect(left.results).toHaveLength(1);
    });
  });

  it("allows only one active map per club", async () => {
    await withRollback(async (tx) => {
      const { clubId } = await seed(tx);
      const map = {
        club_id: clubId,
        checksum: "c",
        label: "l",
        version: "v",
        is_preliminary: true,
        founder_count: 1,
        contents: {},
      };
      await tx.insert(geneticMaps).values([
        { ...map, is_active: false },
        { ...map, is_active: false },
        { ...map, is_active: true },
      ]);
      await expect(tx.insert(geneticMaps).values({ ...map, is_active: true })).rejects.toMatchObject(
        { constraint_name: "idx_genetic_maps_club_active" }
      );
    });
  });
});
