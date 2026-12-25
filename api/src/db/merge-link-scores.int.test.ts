import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { recomputeHealthRating } from "../lib/rating.js";
import { withClub, withRollback, type TestTx } from "../test/db.js";
import { createScratchDb, type ScratchDb } from "../test/scratch-db.js";
import { hasDb } from "../test/setup.js";
import { describeReport, mergeDuplicateOrganizations } from "./merge-duplicate-organizations.js";
import { dogHealthClearances, dogs, healthTestTypeOrgs, healthTestTypes, organizations } from "./schema.js";

/** The seed's scores for hips graded by this organization, as each release wrote them. */
const options = ["Excellent", "Good", "Fair", "Borderline", "Mild", "Moderate", "Severe"];
const score_map = { Excellent: 100, Good: 90, Fair: 70, Borderline: 50, Mild: 30, Moderate: 15, Severe: 0 };
const NOTHING = { result_schema: null, confidence: null, thresholds: null };
const OPTIONS_ONLY = { ...NOTHING, result_schema: { type: "enum" as const, options } };
const NO_THRESHOLDS = {
  result_schema: { type: "enum" as const, options, score_config: { score_map } },
  confidence: 4,
  thresholds: null,
};
const CURRENT = { ...NO_THRESHOLDS, thresholds: { auto_dq: 15, poor: 30, fair: 50, good: 70 } };

const edited = (fair: number) => ({
  ...NO_THRESHOLDS,
  result_schema: { type: "enum" as const, options, score_config: { score_map: { ...score_map, Fair: fair } } },
});

type Scores = Pick<typeof healthTestTypeOrgs.$inferInsert, "result_schema" | "confidence" | "thresholds">;

/** One hips test and one copy of OFA per entry of `copies`, oldest first, linked with those scores. */
async function hipsWithCopies(tx: TestTx, copies: Scores[], test: { name?: string; short_name?: string; description?: string } = {}) {
  const { clubAId } = await withClub(tx);
  const orgs = await tx
    .insert(organizations)
    .values(
      copies.map((_, i) => ({
        club_id: clubAId,
        name: "OFA",
        type: "health_testing",
        created_at: new Date(Date.UTC(2026, 1, i + 1)),
      }))
    )
    .returning();
  const ids = orgs.map((o) => o.id);
  const [hips] = await tx
    .insert(healthTestTypes)
    .values({
      club_id: clubAId,
      name: "Hip Dysplasia",
      short_name: "Hips",
      category: "orthopedic",
      rating_category: "hips",
      result_options: options,
      is_required: true,
      created_at: new Date(Date.UTC(2026, 1, 1)),
      ...test,
    })
    .returning();
  await tx.insert(healthTestTypeOrgs).values(
    copies.map((scores, i) => ({ health_test_type_id: hips.id, organization_id: ids[i], ...scores }))
  );

  let day = 1;
  /** A dog with one approved clearance from the given copy, rated as the app would. */
  const dogTested = async (name: string, copy: number, result: keyof typeof score_map) => {
    const [dog] = await tx.insert(dogs).values({ club_id: clubAId, registered_name: name }).returning();
    await tx.insert(dogHealthClearances).values({
      dog_id: dog.id,
      health_test_type_id: hips.id,
      organization_id: ids[copy],
      result,
      result_score: score_map[result],
      test_date: `2026-03-${String(day++).padStart(2, "0")}`,
      status: "approved",
    });
    await recomputeHealthRating(tx, dog.id);
    return dog.id;
  };
  const rating = async (dogId: string) =>
    (await tx.select().from(dogs).where(eq(dogs.id, dogId)))[0].health_rating;

  return { clubId: clubAId, hips, ids, dogTested, rating };
}

const keptScores = async (tx: TestTx) => {
  const links = await tx.select().from(healthTestTypeOrgs);
  return links.map(({ result_schema, confidence, thresholds }) => ({ result_schema, confidence, thresholds }));
};

describe.skipIf(!hasDb)("scores of links that are merged", () => {
  let scratch: ScratchDb;
  const rolledBack = (fn: (tx: TestTx) => Promise<void>) => withRollback(fn, scratch.db);

  beforeAll(async () => {
    scratch = await createScratchDb("0032_unique_organization_names");
  }, 60_000);
  afterAll(() => scratch?.drop());

  it.each([
    ["oldest", [edited(65), NO_THRESHOLDS, CURRENT, CURRENT]],
    ["middle", [OPTIONS_ONLY, NO_THRESHOLDS, edited(65), CURRENT]],
    ["newest", [NOTHING, CURRENT, CURRENT, edited(65)]],
  ])("keeps the club's edit when it is on the %s copy", async (_, copies) => {
    await rolledBack(async (tx) => {
      await hipsWithCopies(tx, copies);

      const report = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(report.problems).toEqual([]);
      expect(await keptScores(tx)).toEqual([edited(65)]);
    });
  });

  it("keeps the current default when copies hold defaults of different releases", async () => {
    await rolledBack(async (tx) => {
      await hipsWithCopies(tx, [OPTIONS_ONLY, CURRENT, NO_THRESHOLDS]);
      await mergeDuplicateOrganizations(tx, { apply: true });
      expect(await keptScores(tx)).toEqual([CURRENT]);
    });
  });

  it("recognizes defaults on a test the club renamed", async () => {
    await rolledBack(async (tx) => {
      await hipsWithCopies(tx, [edited(65), CURRENT], { short_name: "HD" });
      const report = await mergeDuplicateOrganizations(tx, { apply: true });
      expect(report.applied).toBe(true);
      expect(await keptScores(tx)).toEqual([edited(65)]);
    });
  });

  it("changes nothing while two different edits are left to choose from", async () => {
    await rolledBack(async (tx) => {
      const { hips, ids } = await hipsWithCopies(tx, [edited(65), CURRENT, edited(60)]);

      const refused = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(refused.applied).toBe(false);
      expect(refused.problems).toEqual([expect.stringMatching(/Hips.*OFA/)]);
      expect(await tx.select().from(organizations)).toHaveLength(3);
      expect(await keptScores(tx)).toHaveLength(3);

      await mergeDuplicateOrganizations(tx, { apply: true, scores: [`${hips.id}:${ids[2]}`] });
      expect(await keptScores(tx)).toEqual([edited(60)]);
    });
  });

  it("does not guess for a test the seed never had", async () => {
    await rolledBack(async (tx) => {
      await hipsWithCopies(tx, [edited(65), CURRENT], { name: "Gait", short_name: "Gait" });
      const report = await mergeDuplicateOrganizations(tx, { apply: true });
      expect(report.applied).toBe(false);
      expect(report.problems).toEqual([expect.stringMatching(/Gait.*OFA/)]);
    });
  });

  it("lets a choice replace the proposed version", async () => {
    await rolledBack(async (tx) => {
      const { hips, ids } = await hipsWithCopies(tx, [edited(65), CURRENT]);
      await mergeDuplicateOrganizations(tx, { apply: true, scores: [`${hips.id}:${ids[1]}`] });
      expect(await keptScores(tx)).toEqual([CURRENT]);
    });
  });

  it("rejects a choice that names no differing link", async () => {
    await rolledBack(async (tx) => {
      const { hips, ids } = await hipsWithCopies(tx, [CURRENT, CURRENT]);
      const choice = `${hips.id}:${ids[0]}`;
      await expect(mergeDuplicateOrganizations(tx, { apply: false, scores: [choice] })).rejects.toThrow(choice);
    });
  });

  it("adds default thresholds to the club's scores only when asked to", async () => {
    await rolledBack(async (tx) => {
      await hipsWithCopies(tx, [edited(65), CURRENT]);
      await mergeDuplicateOrganizations(tx, { apply: true, defaultThresholds: true });
      expect(await keptScores(tx)).toEqual([{ ...edited(65), thresholds: CURRENT.thresholds }]);
    });
  });

  it("says in the dry run what differs, what is kept and which clearances use it", async () => {
    await rolledBack(async (tx) => {
      const { ids, dogTested } = await hipsWithCopies(tx, [edited(65), CURRENT, CURRENT]);
      await dogTested("Dog One", 0, "Good");
      await dogTested("Dog Two", 2, "Good");
      await dogTested("Dog Three", 2, "Fair");

      const report = await mergeDuplicateOrganizations(tx, { apply: false });

      expect(report.differingLinks).toEqual([
        expect.objectContaining({
          test: "Hip Dysplasia (Hips)",
          organization: "OFA",
          keep: 0,
          versions: [
            expect.objectContaining({ isDefault: false, copies: [{ id: ids[0], added: "2026-02-01", clearances: 1 }] }),
            expect.objectContaining({
              isDefault: true,
              copies: [
                { id: ids[1], added: "2026-02-02", clearances: 0 },
                { id: ids[2], added: "2026-02-03", clearances: 2 },
              ],
            }),
          ],
        }),
      ]);
      const text = describeReport(report);
      expect(text).toContain("Fair 65");
      expect(text).toContain("Fair 70");
    });
  });

  it("lists every dog whose rating changes, and saves only those", async () => {
    await rolledBack(async (tx) => {
      const { ids, dogTested, rating } = await hipsWithCopies(tx, [edited(65), CURRENT]);
      // 15 is an automatic fail under the default thresholds; the club's copy has none.
      const changes = await dogTested("Dog One", 1, "Moderate");
      const same = await dogTested("Dog Two", 0, "Moderate");
      const alsoSame = await dogTested("Dog Three", 1, "Excellent");
      const [sameBefore, alsoSameBefore] = [await rating(same), await rating(alsoSame)];
      expect(await rating(changes)).toMatchObject({ score: 0, auto_dq: true });

      const dryRun = await mergeDuplicateOrganizations(tx, { apply: false });
      expect(dryRun.ratingChanges).toEqual([
        {
          dogId: changes,
          name: "Dog One",
          before: expect.objectContaining({ color: "red", score: 0, auto_dq: true }),
          after: expect.objectContaining({ color: "red", score: 15, auto_dq: false }),
        },
      ]);
      expect(await rating(changes)).toMatchObject({ score: 0 });

      await mergeDuplicateOrganizations(tx, { apply: true });
      expect(await rating(changes)).toMatchObject({ score: 15, auto_dq: false });
      expect(await rating(same)).toEqual(sameBefore);
      expect(await rating(alsoSame)).toEqual(alsoSameBefore);
      const [org] = await tx.select().from(organizations);
      expect(org.id).toBe(ids[0]);
    });
  });

  it("leaves a dog without a result that counts unrated", async () => {
    await rolledBack(async (tx) => {
      const { hips, dogTested, rating } = await hipsWithCopies(tx, [edited(65), CURRENT]);
      await tx.update(healthTestTypes).set({ is_active: false }).where(eq(healthTestTypes.id, hips.id));
      const dog = await dogTested("Dog One", 1, "Moderate");

      const report = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(report.problems).toEqual([]);
      expect(report.ratingChanges).toEqual([]);
      expect(await rating(dog)).toBeNull();
    });
  });

  it("lists tests that look like the same one, without merging them", async () => {
    await rolledBack(async (tx) => {
      const { clubId, hips, dogTested } = await hipsWithCopies(tx, [CURRENT, CURRENT], { short_name: "HD" });
      await dogTested("Dog One", 0, "Good");
      const [again] = await tx
        .insert(healthTestTypes)
        .values([
          { club_id: clubId, name: "Hip Dysplasia", short_name: "Hips", category: "orthopedic", result_options: options },
          { club_id: clubId, name: "Coat", short_name: "Coat", category: "other", result_options: options },
        ])
        .returning();

      const report = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(report.similarTests).toEqual([
        [
          expect.objectContaining({ id: hips.id, name: "Hip Dysplasia", shortName: "HD", clearances: 1 }),
          expect.objectContaining({ id: again.id, name: "Hip Dysplasia", shortName: "Hips", clearances: 0 }),
        ],
      ]);
      expect(await tx.select().from(healthTestTypes)).toHaveLength(3);
    });
  });
});
