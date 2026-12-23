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
