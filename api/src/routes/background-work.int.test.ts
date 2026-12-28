import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import app from "../index.js";
import {
  clubs,
  contacts,
  dogHealthClearances,
  dogs,
  healthCertVersions,
  healthTestTypeOrgs,
  healthTestTypes,
  litterAds,
  memberHealthStatsCache,
  members,
  organizations,
} from "../db/schema.js";
import { createTestAuth } from "../test/auth.js";
import { createTestDb, getTestDb, TEST_DATABASE_URL } from "../test/db.js";
import { hasDb } from "../test/setup.js";

/**
 * Work that goes on after the response, through the real app and middleware.
 * Fixtures are committed, as in idor.int.test.ts.
 */
describe.skipIf(!hasDb)("work after the response", () => {
  const db = getTestDb();
  const auth = createTestAuth();
  const slug = `background-${randomUUID().slice(0, 8)}`;
  const adminUser = `user_${slug}`;
  // Names the connections the app opens, so the tests can see them come and go.
  const databaseUrl = new URL(TEST_DATABASE_URL);
  databaseUrl.searchParams.set("application_name", slug);

  let clubId: string;
  let memberId: string;
  let testTypeId: string;
  let organizationId: string;
  let logged: ReturnType<typeof vi.spyOn>;

  const send = async (method: string, path: string, body?: object) => {
    const kept: Promise<unknown>[] = [];
    const res = await app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { Authorization: `Bearer ${auth.token(adminUser)}`, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      }),
      {
        DATABASE_URL: databaseUrl.href,
        CLUB_SLUG: slug,
        CLERK_SECRET_KEY: "sk_test_offline",
        CLERK_JWT_KEY: auth.publicKey,
      },
      { waitUntil: (work) => void kept.push(work), passThroughOnException: () => {}, props: {} }
    );
    const settled = async () => {
      while (kept.length > 0) await Promise.all(kept.splice(0));
    };
    return { res, settled };
  };

  const openConnections = async () => {
    const rows = await db.$client`select 1 from pg_stat_activity where application_name = ${slug}`;
    return rows.length;
  };
  const rating = async (dogId: string) =>
    (await db.select().from(dogs).where(eq(dogs.id, dogId)))[0].health_rating;

  const dogWithClearance = async (status: "pending" | "approved") => {
    const [dog] = await db
      .insert(dogs)
      .values({ club_id: clubId, registered_name: "Test Dog", status: "approved" })
      .returning();
    const [clearance] = await db
      .insert(dogHealthClearances)
      .values({
        dog_id: dog.id,
        health_test_type_id: testTypeId,
        organization_id: organizationId,
        result: "Pass",
        result_score: 90,
        test_date: "2026-03-01",
        status,
      })
      .returning();
    return { dogId: dog.id, clearanceId: clearance.id };
  };

  beforeAll(async () => {
    const [club] = await db.insert(clubs).values({ name: slug, slug, breed_name: "Test Breed" }).returning();
    clubId = club.id;
    const [contact] = await db.insert(contacts).values({ club_id: clubId, full_name: "Admin" }).returning();
    const [member] = await db
      .insert(members)
      .values({
        club_id: clubId,
        contact_id: contact.id,
        clerk_user_id: adminUser,
        tier: "admin",
        membership_status: "active",
        is_admin: true,
      })
      .returning();
    memberId = member.id;
    const [organization] = await db
      .insert(organizations)
      .values({ club_id: clubId, name: "Registry", type: "grading_body" })
      .returning();
    organizationId = organization.id;
    const [testType] = await db
      .insert(healthTestTypes)
      .values({ club_id: clubId, name: "Hips", short_name: "Hips", category: "orthopedic", result_options: ["Pass"] })
      .returning();
    testTypeId = testType.id;
  });

  afterAll(async () => {
    await db.delete(memberHealthStatsCache).where(eq(memberHealthStatsCache.member_id, memberId));
    await db.delete(litterAds).where(eq(litterAds.club_id, clubId));
    await db.delete(dogs).where(eq(dogs.club_id, clubId));
    await db.delete(healthCertVersions).where(eq(healthCertVersions.club_id, clubId));
    await db.delete(healthTestTypes).where(eq(healthTestTypes.club_id, clubId));
    await db.delete(organizations).where(eq(organizations.club_id, clubId));
    await db.delete(members).where(eq(members.club_id, clubId));
    await db.delete(contacts).where(eq(contacts.club_id, clubId));
    await db.delete(clubs).where(eq(clubs.id, clubId));
  });

  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => logged.mockRestore());

  it("saves the rating of a dog whose clearance is approved", async () => {
    const { dogId, clearanceId } = await dogWithClearance("pending");

    const { res, settled } = await send("POST", `/api/admin/clearances/${clearanceId}/approve`);
    await settled();

    expect(res.status).toBe(200);
    expect(await rating(dogId)).toMatchObject({ score: 90 });
    expect(logged).not.toHaveBeenCalled();
    expect(await openConnections()).toBe(0);
  });

  it("answers before that work is done, and only then closes the connection", async () => {
    const { dogId, clearanceId } = await dogWithClearance("pending");
    const other = createTestDb(TEST_DATABASE_URL);
    let settled!: () => Promise<void>;

    await other.transaction(async (tx) => {
      // Holds up saving the rating until this transaction ends.
      await tx.select().from(dogs).where(eq(dogs.id, dogId)).for("update");
      const sent = await send("POST", `/api/admin/clearances/${clearanceId}/approve`);
      settled = sent.settled;
      expect(sent.res.status).toBe(200);
      expect(await rating(dogId)).toBeNull();
      expect(await openConnections()).toBeGreaterThan(0);
    });
    await settled();
    await other.$client.end();

    expect(await rating(dogId)).toMatchObject({ score: 90 });
    expect(await openConnections()).toBe(0);
  });

  it("saves every dog's rating when a certification version changes", async () => {
    const [version] = await db
      .insert(healthCertVersions)
      .values({
        club_id: clubId,
        version_name: "Before",
        effective_date: "2026-01-01",
        required_test_type_ids: [testTypeId],
        category_weights: { orthopedic: 10 },
        critical_categories: [],
        score_thresholds: { red: 20, orange: 40, yellow: 60, green: 95 },
      })
      .returning();
    const all = [await dogWithClearance("approved"), await dogWithClearance("approved")];

    const { res, settled } = await send("PATCH", `/api/admin/cert-versions/${version.id}`, { version_name: "After" });
    await settled();

    expect(res.status).toBe(200);
    for (const { dogId } of all) expect(await rating(dogId)).toMatchObject({ cert_version_name: "After" });
    expect(logged).not.toHaveBeenCalled();
    expect(await openConnections()).toBe(0);
  });

  describe("when a health test changes", () => {
    /** The rating of a dog with one clearance, after the given request. */
    const ratingAfter = async (method: string, path: string, body?: object) => {
      await db.delete(healthCertVersions).where(eq(healthCertVersions.club_id, clubId));
      const { dogId } = await dogWithClearance("approved");
      const { res, settled } = await send(method, `/api/admin/health-test-types${path}`, body);
      await settled();
      expect(res.ok).toBe(true);
      expect(logged).not.toHaveBeenCalled();
      expect(await openConnections()).toBe(0);
      return rating(dogId);
    };

    it("saves every dog's rating with the new thresholds", async () => {
      const thresholds = { auto_dq: 95, poor: 96, fair: 97, good: 98 };
      expect(
        await ratingAfter("PATCH", `/${testTypeId}`, {
          grading_orgs: [{ organization_id: organizationId, thresholds }],
        })
      ).toMatchObject({ auto_dq: true });
      await db.delete(healthTestTypeOrgs).where(eq(healthTestTypeOrgs.health_test_type_id, testTypeId));
    });

    it("saves every dog's rating when a required test is added", async () => {
      expect(
        await ratingAfter("POST", "", {
          name: "Eyes",
          short_name: "Eyes",
          category: "vision",
          result_options: ["Pass"],
          is_required: true,
        })
      ).toMatchObject({ required_complete: false });
      await db.delete(healthTestTypes).where(and(eq(healthTestTypes.club_id, clubId), eq(healthTestTypes.name, "Eyes")));
    });

    it("saves every dog's rating when a test is deactivated", async () => {
      const [missing] = await db
        .insert(healthTestTypes)
        .values({
          club_id: clubId,
          name: "Spine",
          short_name: "Spine",
          category: "spine",
          is_required: true,
          result_options: ["Pass"],
        })
        .returning();
      expect(await ratingAfter("DELETE", `/${missing.id}`)).toMatchObject({ required_complete: true });
    });
  });

  it("recomputes a member's own statistics once the saved ones are an hour old", async () => {
    const ownDogs = async () => {
      const { res, settled } = await send("GET", "/api/health/my-stats");
      const { own_dogs } = (await res.json()) as { own_dogs: { total: number } };
      await settled();
      return own_dogs.total;
    };
    const [{ contact_id }] = await db.select().from(members).where(eq(members.id, memberId));
    expect(await ownDogs()).toBe(0);
    await db
      .insert(dogs)
      .values({ club_id: clubId, registered_name: "Own Dog", owner_id: contact_id, status: "approved" });

    expect(await ownDogs()).toBe(0);

    await db
      .update(memberHealthStatsCache)
      .set({ computed_at: new Date(Date.now() - 61 * 60_000) })
      .where(eq(memberHealthStatsCache.member_id, memberId));
    expect(await ownDogs()).toBe(1);
  });

  it("counts views and clicks of an ad", async () => {
    const [ad] = await db
      .insert(litterAds)
      .values({
        club_id: clubId,
        member_id: memberId,
        title: "Ad",
        status: "active",
        published_at: new Date(),
        expires_at: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const viewed = await send("GET", "/api/public/ads");
    await viewed.settled();
    const clicked = await send("POST", `/api/public/ads/${ad.id}/click`);
    await clicked.settled();

    expect(await db.select().from(litterAds).where(eq(litterAds.id, ad.id))).toEqual([
      expect.objectContaining({ impression_count: 1, click_count: 1 }),
    ]);
  });

  it.each([
    ["there is no such work", "GET", "/api/admin/cert-versions", 200],
    ["the handler throws", "POST", `/api/admin/clearances/${randomUUID()}/approve`, 404],
    ["the handler fails unexpectedly", "POST", "/api/admin/clearances/not-a-uuid/approve", 500],
  ])("closes the connection when %s", async (_, method, path, status) => {
    const { res, settled } = await send(method, path);
    await settled();
    expect(res.status).toBe(status);
    expect(await openConnections()).toBe(0);
  });
});
