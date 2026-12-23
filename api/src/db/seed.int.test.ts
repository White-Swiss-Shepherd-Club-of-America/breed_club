import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { withClub, withRollback, type TestTx } from "../test/db.js";
import { hasDb } from "../test/setup.js";
import {
  clubs,
  healthConditionTypes,
  healthRatingConfigs,
  healthTestTypeOrgs,
  healthTestTypes,
  organizations,
} from "./schema.js";
import { seedClub } from "./seed.js";

async function slugOf(tx: TestTx, clubId: string) {
  const [club] = await tx.select({ slug: clubs.slug }).from(clubs).where(eq(clubs.id, clubId));
  return club.slug;
}

/** Everything the seed writes for one club, in a stable order. */
async function seededRows(tx: TestTx, clubId: string) {
  return {
    organizations: await tx
      .select()
      .from(organizations)
      .where(eq(organizations.club_id, clubId))
      .orderBy(organizations.id),
    links: await tx
      .select({ link: healthTestTypeOrgs })
      .from(healthTestTypeOrgs)
      .innerJoin(healthTestTypes, eq(healthTestTypes.id, healthTestTypeOrgs.health_test_type_id))
      .where(eq(healthTestTypes.club_id, clubId))
      .orderBy(healthTestTypeOrgs.health_test_type_id, healthTestTypeOrgs.organization_id),
    testTypes: await tx
      .select()
      .from(healthTestTypes)
      .where(eq(healthTestTypes.club_id, clubId))
      .orderBy(healthTestTypes.id),
    conditions: await tx
      .select()
      .from(healthConditionTypes)
      .where(eq(healthConditionTypes.club_id, clubId))
      .orderBy(healthConditionTypes.id),
    ratingConfigs: await tx
      .select()
      .from(healthRatingConfigs)
      .where(eq(healthRatingConfigs.club_id, clubId)),
  };
}

describe.skipIf(!hasDb)("seedClub", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it("changes nothing when run again", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      const slug = await slugOf(tx, clubAId);

      await seedClub(tx, slug);
      const first = await seededRows(tx, clubAId);
      expect(first.organizations.length).toBeGreaterThan(0);
      expect(first.links.length).toBeGreaterThan(0);

      await seedClub(tx, slug);
      expect(await seededRows(tx, clubAId)).toEqual(first);
    });
  });

  it("keeps a club's edits to a seeded organization", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      const slug = await slugOf(tx, clubAId);
      await seedClub(tx, slug);

      const edits = {
        type: "grading_body",
        country: "NZ",
        website_url: "https://edited.example.test",
        description: "Edited by the club",
        sort_order: 77,
        is_active: false,
      };
      const [{ id }] = await tx
        .update(organizations)
        .set(edits)
        .where(and(eq(organizations.club_id, clubAId), eq(organizations.name, "OFA")))
        .returning({ id: organizations.id });

      await seedClub(tx, slug);

      const rows = await tx
        .select()
        .from(organizations)
        .where(and(eq(organizations.club_id, clubAId), eq(organizations.name, "OFA")));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id, ...edits });
    });
  });

  it("keeps organizations the club added itself", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      const slug = await slugOf(tx, clubAId);
      const [own] = await tx
        .insert(organizations)
        .values({ club_id: clubAId, name: "Our Own Registry", type: "kennel_club" })
        .returning();

      await seedClub(tx, slug);
      await seedClub(tx, slug);

      const rows = await tx
        .select()
        .from(organizations)
        .where(and(eq(organizations.club_id, clubAId), eq(organizations.name, "Our Own Registry")));
      expect(rows).toEqual([own]);
    });
  });

  describe("after the club changed a test", () => {
    const seeded = async (tx: TestTx) => {
      const { clubAId } = await withClub(tx);
      const slug = await slugOf(tx, clubAId);
      await seedClub(tx, slug);
      const [hips] = await tx
        .select()
        .from(healthTestTypes)
        .where(and(eq(healthTestTypes.club_id, clubAId), eq(healthTestTypes.short_name, "Hips")));
      const [ofa] = await tx
        .select()
        .from(organizations)
        .where(and(eq(organizations.club_id, clubAId), eq(organizations.name, "OFA")));
      const link = and(
        eq(healthTestTypeOrgs.health_test_type_id, hips.id),
        eq(healthTestTypeOrgs.organization_id, ofa.id)
      );
      return { clubAId, slug, hips, link };
    };

    const expectSeedChangesNothing = async (tx: TestTx, clubId: string, slug: string) => {
      const before = await seededRows(tx, clubId);
      await seedClub(tx, slug);
      await seedClub(tx, slug);
      expect(await seededRows(tx, clubId)).toEqual(before);
    };

    it.each([
      ["scores", { result_schema: { type: "enum" as const, options: ["Good"], score_config: { score_map: { Good: 42 } } } }],
      ["confidence", { confidence: 1 }],
      ["thresholds", { thresholds: { auto_dq: 1, poor: 2, fair: 3, good: 4 } }],
      ["cleared settings", { result_schema: null, confidence: null, thresholds: null }],
    ])("keeps its %s", async (_, edit) => {
      await withRollback(async (tx) => {
        const { clubAId, slug, link } = await seeded(tx);
        await tx.update(healthTestTypeOrgs).set(edit).where(link);
        await expectSeedChangesNothing(tx, clubAId, slug);
      });
    });

    it("gives a missing link the default scores", async () => {
      await withRollback(async (tx) => {
        const { slug, link } = await seeded(tx);
        await tx.delete(healthTestTypeOrgs).where(link);

        await seedClub(tx, slug);

        const [restored] = await tx.select().from(healthTestTypeOrgs).where(link);
        expect(restored).toMatchObject({
          confidence: 4,
          thresholds: { auto_dq: 15, poor: 30, fair: 50, good: 70 },
        });
      });
    });

    it.each([
      ["short name", { short_name: "HD" }],
      ["both names", { name: "Hip Grading", short_name: "HD" }],
      ["names and description", { name: "Hip Grading", short_name: "HD", description: "Ours" }],
    ])("does not add a test again when its %s changed", async (_, edit) => {
      await withRollback(async (tx) => {
        const { clubAId, slug, hips, link } = await seeded(tx);
        await tx.update(healthTestTypes).set(edit).where(eq(healthTestTypes.id, hips.id));
        // A renamed test is the club's own, so its links are left alone too.
        await tx.delete(healthTestTypeOrgs).where(link);
        await expectSeedChangesNothing(tx, clubAId, slug);
      });
    });
  });

  it("seeds each club separately", async () => {
    await withRollback(async (tx) => {
      const { clubAId, clubBId } = await withClub(tx);
      await seedClub(tx, await slugOf(tx, clubAId));
      const clubA = await seededRows(tx, clubAId);
      expect((await seededRows(tx, clubBId)).organizations).toEqual([]);

      await seedClub(tx, await slugOf(tx, clubBId));

      const clubB = await seededRows(tx, clubBId);
      expect(clubB.organizations.map((o) => o.name).sort()).toEqual(
        clubA.organizations.map((o) => o.name).sort()
      );
      const clubBOrgIds = new Set(clubB.organizations.map((o) => o.id));
      expect(clubB.links.every(({ link }) => clubBOrgIds.has(link.organization_id))).toBe(true);
      expect(await seededRows(tx, clubAId)).toEqual(clubA);
    });
  });
});
