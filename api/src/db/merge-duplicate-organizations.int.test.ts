import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { withClub, withRollback, type TestTx } from "../test/db.js";
import { createScratchDb, type ScratchDb } from "../test/scratch-db.js";
import { hasDb } from "../test/setup.js";
import { mergeDuplicateOrganizations } from "./merge-duplicate-organizations.js";
import {
  clubs,
  dogAuditLogs,
  dogHealthClearances,
  dogRegistrations,
  dogs,
  healthStatisticsCache,
  healthTestTypeOrgs,
  healthTestTypes,
  organizations,
  payments,
} from "./schema.js";
import { seedClub } from "./seed.js";

const UNIQUE_RULE = "0032_unique_organization_names";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

/** Three copies of a registry and a lab in club A, two in club B, and records spread over them. */
async function duplicatedClubs(tx: TestTx) {
  const { clubAId, clubBId, memberAId } = await withClub(tx);

  const orgs = (clubId: string, name: string, type: string, copies: number) =>
    tx
      .insert(organizations)
      .values(
        Array.from({ length: copies }, (_, i) => ({
          club_id: clubId,
          name,
          type,
          created_at: day(i + 1),
        }))
      )
      .returning()
      .then((rows) => rows.map((r) => r.id));

  const registry = await orgs(clubAId, "Registry One", "kennel_club", 3);
  const lab = await orgs(clubAId, "Lab One", "health_testing", 3);
  const [own] = await orgs(clubAId, "Our Own Registry", "kennel_club", 1);
  const registryB = await orgs(clubBId, "Registry One", "kennel_club", 2);

  const [hips, eyes] = await tx
    .insert(healthTestTypes)
    .values(
      ["Hips", "Eyes"].map((name) => ({
        club_id: clubAId,
        name,
        short_name: name,
        category: "other",
        result_options: ["Pass"],
      }))
    )
    .returning();
  await tx.insert(healthTestTypeOrgs).values([
    { health_test_type_id: hips.id, organization_id: lab[0], confidence: 1 },
    { health_test_type_id: hips.id, organization_id: lab[1], confidence: 2 },
    { health_test_type_id: hips.id, organization_id: lab[2], confidence: 9 },
    // Only a copy that will be removed carries this link.
    { health_test_type_id: eyes.id, organization_id: lab[1], confidence: 5 },
  ]);

  const [dog1, dog2, dogB] = await tx
    .insert(dogs)
    .values([
      { club_id: clubAId, registered_name: "Dog One" },
      { club_id: clubAId, registered_name: "Dog Two" },
      { club_id: clubBId, registered_name: "Dog B" },
    ])
    .returning();
  await tx.insert(dogRegistrations).values([
    { dog_id: dog1.id, organization_id: registry[0], registration_number: "R-1" },
    { dog_id: dog2.id, organization_id: registry[2], registration_number: "R-2" },
    { dog_id: dog2.id, organization_id: own, registration_number: "OWN-1" },
    { dog_id: dogB.id, organization_id: registryB[1], registration_number: "R-1" },
  ]);
  await tx.insert(dogHealthClearances).values(
    lab.map((organization_id, i) => ({
      dog_id: dog1.id,
      health_test_type_id: hips.id,
      organization_id,
      result: "Pass",
      test_date: `2026-02-0${i + 1}`,
      certificate_number: `C-${i + 1}`,
    }))
  );

  const [payment] = await tx
    .insert(payments)
    .values({
      club_id: clubAId,
      member_id: memberAId,
      amount_cents: 500,
      metadata: {
        resource_type: "clearance_batch_submit",
        dog_id: dog1.id,
        clearances: [{ organization_id: lab[1] }, { organization_id: lab[2] }],
      },
    })
    .returning();
  const [audit] = await tx
    .insert(dogAuditLogs)
    .values({
      club_id: clubAId,
      dog_id: dog1.id,
      member_id: memberAId,
      action: "admin_delete_clearance",
      changes: [{ field: "full_record", old: { organization_id: lab[1], result: "Pass" }, new: null }],
    })
    .returning();

  return { clubAId, clubBId, registry, lab, own, registryB, hips, eyes, dog1, dog2, payment, audit };
}

/** Every row the merge could touch, for "nothing changed" checks. */
async function snapshot(tx: TestTx) {
  return {
    organizations: await tx.select().from(organizations).orderBy(organizations.id),
    links: await tx
      .select()
      .from(healthTestTypeOrgs)
      .orderBy(healthTestTypeOrgs.health_test_type_id, healthTestTypeOrgs.organization_id),
    registrations: await tx.select().from(dogRegistrations).orderBy(dogRegistrations.id),
    clearances: await tx.select().from(dogHealthClearances).orderBy(dogHealthClearances.id),
    payments: await tx.select().from(payments).orderBy(payments.id),
    audits: await tx.select().from(dogAuditLogs).orderBy(dogAuditLogs.id),
  };
}

describe.skipIf(!hasDb)("mergeDuplicateOrganizations", () => {
  let scratch: ScratchDb;
  const rolledBack = (fn: (tx: TestTx) => Promise<void>) => withRollback(fn, scratch.db);

  beforeAll(async () => {
    scratch = await createScratchDb(UNIQUE_RULE);
  }, 60_000);
  afterAll(() => scratch?.drop());

  it("only reports in a dry run", async () => {
    await rolledBack(async (tx) => {
      const { clubAId, clubBId, registry, lab, registryB } = await duplicatedClubs(tx);
      const before = await snapshot(tx);

      const report = await mergeDuplicateOrganizations(tx, { apply: false });

      expect(await snapshot(tx)).toEqual(before);
      expect(report.applied).toBe(false);
      expect(report.problems).toEqual([]);
      expect(report.total).toBe(9);
      expect(report.groups).toEqual([
        { clubId: clubAId, name: "Lab One", keepId: lab[0], removeIds: [lab[1], lab[2]] },
        { clubId: clubAId, name: "Registry One", keepId: registry[0], removeIds: [registry[1], registry[2]] },
        { clubId: clubBId, name: "Registry One", keepId: registryB[0], removeIds: [registryB[1]] },
      ].sort((a, b) => a.clubId.localeCompare(b.clubId) || a.name.localeCompare(b.name)));
      expect(report.moved).toEqual({
        dog_registrations: 2,
        dog_health_clearances: 2,
        "payments.metadata": 1,
        "dog_audit_logs.changes": 1,
      });
      expect(report.links).toEqual({ before: 4, after: 2, differing: ["Hips / Lab One"] });
    });
  });

  it("leaves one organization per club and name and moves every record to it", async () => {
    await rolledBack(async (tx) => {
      const f = await duplicatedClubs(tx);
      const before = await snapshot(tx);

      const report = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(report.applied).toBe(true);
      const after = await snapshot(tx);
      const kept = [f.registry[0], f.lab[0], f.own, f.registryB[0]];
      expect(after.organizations).toEqual(before.organizations.filter((o) => kept.includes(o.id)));

      // Same rows, untouched except for which copy they point at.
      const keeper = new Map([
        ...f.registry.map((id) => [id, f.registry[0]] as const),
        ...f.lab.map((id) => [id, f.lab[0]] as const),
        ...f.registryB.map((id) => [id, f.registryB[0]] as const),
        [f.own, f.own] as const,
      ]);
      const moved = <T extends { organization_id: string }>(rows: T[]) =>
        rows.map((r) => ({ ...r, organization_id: keeper.get(r.organization_id) }));
      expect(after.registrations).toEqual(moved(before.registrations));
      expect(after.clearances).toEqual(moved(before.clearances));

      expect(after.payments[0].metadata).toEqual({
        resource_type: "clearance_batch_submit",
        dog_id: f.dog1.id,
        clearances: [{ organization_id: f.lab[0] }, { organization_id: f.lab[0] }],
      });
      expect(after.audits[0].changes).toEqual([
        { field: "full_record", old: { organization_id: f.lab[0], result: "Pass" }, new: null },
      ]);
    });
  });

  it("keeps every test type link, with the newest copy's settings", async () => {
    await rolledBack(async (tx) => {
      const { lab, hips, eyes } = await duplicatedClubs(tx);

      await mergeDuplicateOrganizations(tx, { apply: true });

      const links = await tx.select().from(healthTestTypeOrgs);
      expect(links).toHaveLength(2);
      expect(links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ health_test_type_id: hips.id, organization_id: lab[0], confidence: 9 }),
          expect.objectContaining({ health_test_type_id: eyes.id, organization_id: lab[0], confidence: 5 }),
        ])
      );
    });
  });

  it("drops cached statistics that list a removed copy", async () => {
    await rolledBack(async (tx) => {
      const { lab } = await duplicatedClubs(tx);
      await tx
        .insert(healthStatisticsCache)
        .values({ id: 1, data: { by_org: [{ organization: { id: lab[0] } }, { organization: { id: lab[1] } }] } });

      await mergeDuplicateOrganizations(tx, { apply: true });

      expect(await tx.select().from(healthStatisticsCache)).toEqual([]);
    });
  });

  it("finds nothing to do the second time", async () => {
    await rolledBack(async (tx) => {
      await duplicatedClubs(tx);
      await mergeDuplicateOrganizations(tx, { apply: true });
      const before = await snapshot(tx);

      const report = await mergeDuplicateOrganizations(tx, { apply: true });

      expect(report.groups).toEqual([]);
      expect(await snapshot(tx)).toEqual(before);
    });
  });

  describe("refuses to change anything", () => {
    /** Runs `arrange` on the fixture and expects one problem and no change. */
    const refused = (
      arrange: (tx: TestTx, f: Awaited<ReturnType<typeof duplicatedClubs>>) => Promise<unknown>,
      problem: RegExp
    ) =>
      rolledBack(async (tx) => {
        const fixture = await duplicatedClubs(tx);
        await arrange(tx, fixture);
        const before = await snapshot(tx);

        const report = await mergeDuplicateOrganizations(tx, { apply: true });

        expect(report.problems).toEqual([expect.stringMatching(problem)]);
        expect(report.applied).toBe(false);
        expect(await snapshot(tx)).toEqual(before);
      });

    it("when a dog is registered with two copies", () =>
      refused(
        (tx, { dog1, registry }) =>
          tx.insert(dogRegistrations).values({
            dog_id: dog1.id,
            organization_id: registry[1],
            registration_number: "R-9",
          }),
        /dog_registrations.*same dog/
      ));

    it("when two dogs share a registration number across copies", () =>
      refused(
        (tx, { dog2, registry }) =>
          tx
            .update(dogRegistrations)
            .set({ registration_number: "R-1" })
            .where(sql`${dogRegistrations.dog_id} = ${dog2.id} and ${dogRegistrations.organization_id} = ${registry[2]}`),
        /dog_registrations.*same registration number/
      ));

    it("when a dog has the same clearance with two copies", () =>
      refused(
        (tx) => tx.update(dogHealthClearances).set({ test_date: "2026-02-01" }).where(sql`certificate_number = 'C-3'`),
        /dog_health_clearances.*same dog, test and date/
      ));

    it("when an unknown column holds a copy's id", () =>
      refused(async (tx, { lab }) => {
        await tx.execute(sql`create table added_later (org uuid)`);
        await tx.execute(sql`insert into added_later values (${lab[2]})`);
      }, /added_later\.org/));

    it("when copies have different details", () =>
      refused(
        (tx, { lab }) =>
          tx.update(organizations).set({ description: "Edited" }).where(eq(organizations.id, lab[1])),
        /Lab One.*description/
      ));
  });

  it("keeps the copy it is told to when details differ", async () => {
    await rolledBack(async (tx) => {
      const { lab } = await duplicatedClubs(tx);
      await tx.update(organizations).set({ description: "Edited" }).where(eq(organizations.id, lab[1]));

      const report = await mergeDuplicateOrganizations(tx, { apply: true, keep: [lab[1]] });

      expect(report.problems).toEqual([]);
      const labs = await tx.select().from(organizations).where(eq(organizations.name, "Lab One"));
      expect(labs).toEqual([expect.objectContaining({ id: lab[1], description: "Edited" })]);
      const clearances = await tx.select().from(dogHealthClearances);
      expect(clearances.map((c) => c.organization_id)).toEqual([lab[1], lab[1], lab[1]]);
    });
  });

  it("rejects an id to keep that is not a duplicate", async () => {
    await rolledBack(async (tx) => {
      const { own } = await duplicatedClubs(tx);
      await expect(mergeDuplicateOrganizations(tx, { apply: true, keep: [own] })).rejects.toThrow(own);
    });
  });
});

describe.skipIf(!hasDb)("unique organization names migration", () => {
  it("stops on duplicates, and after a merge lets deploys seed again", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const scratch = await createScratchDb(UNIQUE_RULE);
    try {
      const { db } = scratch;
      await db.insert(clubs).values({ name: "Club", slug: "club", breed_name: "Breed" });
      const [{ id: clubId }] = await db.select().from(clubs);
      const copies = ["OFA", "OFA", "OFA", "Our Own Registry"];
      await db
        .insert(organizations)
        .values(copies.map((name) => ({ club_id: clubId, name, type: "health_testing" })));

      await expect(scratch.migrateToLatest()).rejects.toThrow(/merge-duplicate-organizations/);
      expect(await db.select().from(organizations)).toHaveLength(4);

      await mergeDuplicateOrganizations(db, { apply: true });
      await scratch.migrateToLatest();

      await seedClub(db, "club");
      const [first] = await db.select({ n: count() }).from(organizations);
      await seedClub(db, "club");
      const names = (await db.select().from(organizations)).map((o) => o.name);
      expect(names).toHaveLength(first.n);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toContain("Our Own Registry");
    } finally {
      log.mockRestore();
      await scratch.drop();
    }
  }, 60_000);
});
