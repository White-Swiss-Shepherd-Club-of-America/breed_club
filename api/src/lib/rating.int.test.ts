import { describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  dogHealthClearances,
  dogs,
  healthCertVersions,
  healthRatingConfigs,
  healthTestTypeOrgs,
  healthTestTypes,
  organizations,
  type HealthRating,
} from "../db/schema.js";
import * as relations from "../db/relations.js";
import * as schema from "../db/schema.js";
import { TEST_DATABASE_URL, withClub, withRollback, type TestTx } from "../test/db.js";
import { hasDb } from "../test/setup.js";
import postgres from "postgres";
import { recomputeAllClubRatings, recomputeHealthRating } from "./rating.js";

const score_thresholds = { red: 20, orange: 40, yellow: 60, green: 95 };

/** Dogs that differ in everything a rating depends on. */
async function clubWithDogs(tx: TestTx, clubId: string, { versions }: { versions: boolean }) {
  const [org] = await tx
    .insert(organizations)
    .values({ club_id: clubId, name: "Registry", type: "grading_body" })
    .returning();
  const [hips, eyes] = await tx
    .insert(healthTestTypes)
    .values(
      ["hips", "vision"].map((category) => ({
        club_id: clubId,
        name: category,
        short_name: category,
        category,
        is_required: category === "hips",
        result_options: ["Good", "Bad"],
      }))
    )
    .returning();
  await tx.insert(healthTestTypeOrgs).values(
    [hips, eyes].map((test) => ({
      health_test_type_id: test.id,
      organization_id: org.id,
      result_schema: {
        type: "enum" as const,
        options: ["Good", "Bad"],
        score_config: { score_map: { Good: 90, Bad: 5 } },
      },
      thresholds: { auto_dq: 10, poor: 20, fair: 40, good: 80 },
    }))
  );
  await tx.insert(healthRatingConfigs).values({
    club_id: clubId,
    category_weights: { hips: 30, vision: 10 },
    critical_categories: ["hips"],
    score_thresholds,
  });
  if (versions) {
    const version = (version_name: string, effective_date: string, tests: string[], is_active = true) => ({
      club_id: clubId,
      version_name,
      effective_date,
      required_test_type_ids: tests,
      category_weights: { hips: 10, vision: 10 },
      critical_categories: ["hips"],
      score_thresholds,
      is_active,
    });
    await tx.insert(healthCertVersions).values([
      version("2024", "2024-01-01", [hips.id]),
      version("2025", "2025-01-01", [hips.id, eyes.id]),
      version("Withdrawn", "2025-06-01", [eyes.id], false),
      version("Future", "2999-01-01", [eyes.id]),
    ]);
  }

  type Clearance = [test: typeof hips, date: string, more?: Partial<typeof dogHealthClearances.$inferInsert>];
  const dog = async (name: string, clearances: Clearance[], date_of_death?: string) => {
    const [{ id }] = await tx
      .insert(dogs)
      .values({ club_id: clubId, registered_name: name, date_of_death })
      .returning();
    if (clearances.length === 0) return;
    await tx.insert(dogHealthClearances).values(
      clearances.map(([test, test_date, more]) => ({
        dog_id: id,
        health_test_type_id: test.id,
        organization_id: org.id,
        result: "Good",
        result_score: 70,
        test_date,
        status: "approved",
        ...more,
      }))
    );
  };
  await dog("untested", []);
  await dog("awaiting approval", [[hips, "2025-05-01", { status: "pending" }]]);
  await dog("with only a preliminary result", [[hips, "2025-05-01", { is_preliminary: true }]]);
  // The first version asks for hips alone.
  await dog("tested only outside its version", [[eyes, "2024-05-01"]]);
  await dog("tested before every version", [[hips, "2023-05-01"]]);
  await dog("tested under the first", [[hips, "2024-05-01"], [eyes, "2024-05-01"]]);
  await dog("tested under the second", [[hips, "2024-05-01"], [eyes, "2025-08-01"]]);
  await dog("died under the first", [[hips, "2023-05-01"], [eyes, "2025-08-01"]], "2024-08-01");
  await dog("without a saved score", [[hips, "2025-05-01", { result_score: null }]]);
  await dog("disqualified", [[hips, "2025-05-01", { result: "Bad", result_score: 5 }]]);
  await dog("newer results that do not count", [
    [hips, "2024-05-01"],
    [eyes, "2025-08-01", { status: "pending" }],
    [eyes, "2025-08-02", { is_preliminary: true }],
  ]);
}

const ratings = async (tx: TestTx, clubId: string) => {
  const rows = await tx.select().from(dogs).where(eq(dogs.club_id, clubId)).orderBy(dogs.registered_name);
  return rows.map((d) => [d.registered_name, d.health_rating && { ...d.health_rating, computed_at: undefined }]);
};

describe.skipIf(!hasDb)("rating every dog of a club", () => {
  it.each([{ versions: true }, { versions: false }])("rates each as it is rated on its own (%o)", async (setup) => {
    await withRollback(async (tx) => {
      const { clubAId, clubBId } = await withClub(tx);
      await clubWithDogs(tx, clubAId, setup);
      const [other] = await tx.insert(dogs).values({ club_id: clubBId, registered_name: "Other" }).returning();
      for (const dog of await tx.select().from(dogs).where(eq(dogs.club_id, clubAId))) {
        await recomputeHealthRating(tx, dog.id);
      }
      const expected = await ratings(tx, clubAId);
      await tx.update(dogs).set({ health_rating: null }).where(eq(dogs.club_id, clubAId));

      expect(await recomputeAllClubRatings(tx, clubAId)).toBe(expected.length);

      expect(await ratings(tx, clubAId)).toEqual(expected);
      expect(new Set(expected.map(([, rating]) => JSON.stringify(rating))).size).toBeGreaterThan(3);
      expect((await tx.select().from(dogs).where(eq(dogs.id, other.id)))[0].health_rating).toBeNull();
    });
  });

  it.each([
    { versions: true, unrated: ["awaiting approval", "tested only outside its version", "untested", "with only a preliminary result"] },
    { versions: false, unrated: ["awaiting approval", "untested", "with only a preliminary result"] },
  ])("leaves dogs without a result that counts unrated (versions: $versions)", async ({ versions, unrated }) => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      await clubWithDogs(tx, clubAId, { versions });
      // In SQL, because a stored JSON null also reads as null but is not unrated to a query.
      const unratedDogs = async () => {
        const rows = await tx
          .select()
          .from(dogs)
          .where(and(eq(dogs.club_id, clubAId), isNull(dogs.health_rating)))
          .orderBy(dogs.registered_name);
        return rows.map((d) => d.registered_name);
      };
      // What earlier releases gave them.
      const failed: HealthRating = {
        color: "red",
        score: 0,
        saturation: 0,
        computed_at: "2025-01-01T00:00:00.000Z",
        required_complete: false,
        auto_dq: false,
        category_scores: {},
        cert_version_id: null,
        cert_version_name: null,
      };
      const reset = () => tx.update(dogs).set({ health_rating: failed }).where(eq(dogs.club_id, clubAId));

      await reset();
      await recomputeAllClubRatings(tx, clubAId);
      expect(await unratedDogs()).toEqual(unrated);

      await reset();
      for (const dog of await tx.select().from(dogs).where(eq(dogs.club_id, clubAId))) {
        const rating = await recomputeHealthRating(tx, dog.id);
        expect(rating === null, dog.registered_name).toBe(unrated.includes(dog.registered_name));
      }
      expect(await unratedDogs()).toEqual(unrated);
    });
  });

  it("leaves a dog tested only for a retired test unrated", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      await clubWithDogs(tx, clubAId, { versions: false });
      await tx.update(healthTestTypes).set({ is_active: false }).where(eq(healthTestTypes.short_name, "vision"));
      const [dog] = await tx.select().from(dogs).where(eq(dogs.registered_name, "tested only outside its version"));

      expect(await recomputeHealthRating(tx, dog.id)).toBeNull();
    });
  });

  it("does nothing for a club without dogs", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      expect(await recomputeAllClubRatings(tx, clubAId)).toBe(0);
    });
  });

  // It runs after the response, where a Worker has little time left.
  it("takes no more queries for more dogs", async () => {
    let queries = 0;
    const client = postgres(TEST_DATABASE_URL, { max: 1 });
    const db = drizzle(client, { schema: { ...schema, ...relations }, logger: { logQuery: () => void queries++ } });
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      const count = async () => {
        const before = queries;
        await recomputeAllClubRatings(tx, clubAId);
        return queries - before;
      };
      const addDogs = (n: number) =>
        tx.insert(dogs).values(Array.from({ length: n }, () => ({ club_id: clubAId, registered_name: "Dog" })));

      await addDogs(1);
      const forOne = await count();
      await addDogs(20);
      expect(await count()).toBe(forOne);
    }, db);
    await client.end();
  });
});
